import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { accountDb, systemDb } from "@/server/db/client";
import { createBoss, ensureQueues } from "@/server/jobs/boss";
import { QUEUES } from "@/server/jobs/queues";
import { BGN_PER_EUR, eurTotals, fxRatesFrom, toEur } from "./convert";
import {
  ECB_DAILY_URL,
  ECB_HIST_90D_URL,
  EcbError,
  parseEcbXml,
  syncEcbRates,
  upsertFxRates,
  fetchEcb,
  type FetchLike,
} from "./ecb";
import { ECB_SOURCE_ID, FX_ALERT_KIND, recordEcbRun, workingDaysSince } from "./health";
import { loadFxRates, loadLatestFxRates } from "./rates";

// Recorded from the public ECB files on 2026-12-09 (the 90-day file trimmed to its newest three days).
const fixture = (name: string) => readFileSync(path.join(import.meta.dirname, "__fixtures__", name), "utf8");
const DAILY = fixture("eurofxref-daily.xml");
const HIST = fixture("eurofxref-hist-90d.xml");

describe("parseEcbXml (recorded fixtures)", () => {
  it("reads the daily file (single quotes, indented)", () => {
    const days = parseEcbXml(DAILY);
    expect(days).toHaveLength(1);
    expect(days[0]!.date).toBe("2026-12-09");
    expect(days[0]!.rates.length).toBeGreaterThanOrEqual(25);
    expect(days[0]!.rates).toEqual(
      expect.arrayContaining([
        { currency: "CZK", rate: "24.453" },
        { currency: "HUF", rate: "368.08" },
        { currency: "PLN", rate: "4.4498" },
      ]),
    );
  });

  it("reads the history file (double quotes, one line, several days)", () => {
    const days = parseEcbXml(HIST);
    expect(days.map((d) => d.date)).toEqual(["2026-12-09", "2026-12-08", "2026-12-07"]);
    for (const d of days) expect(d.rates.find((r) => r.currency === "HUF")).toBeTruthy();
  });

  it("accepts any attribute order and unknown currencies; rejects what is not the ECB format", () => {
    const xml = `<gesmes:Envelope xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref"><Cube>
      <Cube time="2026-12-01"><Cube rate="2.5" currency="XYZ"/></Cube></Cube></gesmes:Envelope>`;
    expect(parseEcbXml(xml)).toEqual([{ date: "2026-12-01", rates: [{ currency: "XYZ", rate: "2.5" }] }]);
    expect(() => parseEcbXml("<html>maintenance</html>")).toThrow(EcbError);
    expect(() => parseEcbXml(xml.replace('rate="2.5"', 'rate="-1"'))).toThrow(/unexpected_shape/);
    expect(() => parseEcbXml(xml.replace('rate="2.5"', 'rate="abc"'))).toThrow(/unexpected_shape/);
    expect(() => parseEcbXml(xml.replace("2026-12-01", "yesterday"))).toThrow(/unexpected_shape/);
    expect(() => parseEcbXml(xml.replace(/<Cube rate[^>]*\/>/, ""))).toThrow(/unexpected_shape/);
  });

  it("drops a bad rate entry and keeps the rest of the day", () => {
    const xml = `<gesmes:Envelope xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref"><Cube>
      <Cube time="2026-12-01"><Cube currency="CZK" rate="25"/><Cube currency="HUF" rate="n/a"/>
      <Cube currency="??" rate="1"/></Cube>
      <Cube time="2026-11-30"><Cube currency="PLN" rate="4.3"/></Cube></Cube></gesmes:Envelope>`;
    expect(parseEcbXml(xml)).toEqual([
      { date: "2026-12-01", rates: [{ currency: "CZK", rate: "25" }] },
      { date: "2026-11-30", rates: [{ currency: "PLN", rate: "4.3" }] },
    ]);
  });
});

describe("toEur / eurTotals (pure)", () => {
  const rates = fxRatesFrom([
    { date: "2026-12-07", currency: "HUF", perEur: "400" },
    { date: "2026-12-09", currency: "HUF", perEur: 380 },
    { date: new Date("2026-12-08T00:00:00Z"), currency: "czk", perEur: { toString: () => "25" } },
  ]);

  it("EUR passes through, others use the latest rate (or the latest on or before a date)", () => {
    expect(toEur(12.345, "EUR", rates)).toEqual({ ok: true, eur: 12.35, perEur: 1, rateDate: null });
    expect(toEur(3800, "HUF", rates)).toMatchObject({ ok: true, eur: 10, rateDate: "2026-12-09" });
    expect(toEur(4000, "HUF", rates, "2026-12-08")).toMatchObject({
      ok: true,
      eur: 10,
      rateDate: "2026-12-07",
    });
    expect(toEur(4000, "HUF", rates, new Date("2026-12-07T15:00:00Z"))).toMatchObject({ eur: 10 });
    expect(toEur(250, "CZK", rates)).toMatchObject({ ok: true, eur: 10 });
  });

  it("reports a missing currency instead of guessing (also before the first rate)", () => {
    expect(toEur(10, "PLN", rates)).toEqual({ ok: false, currency: "PLN" });
    expect(toEur(10, "HUF", rates, "2026-12-01")).toEqual({ ok: false, currency: "HUF" });
    expect(toEur(10, "—", rates)).toMatchObject({ ok: false });
  });

  it("BGN uses the fixed 1.95583 (euro since 2026-01-01), whatever is stored", () => {
    const withBgn = fxRatesFrom([{ date: "2025-12-31", currency: "BGN", perEur: 1.9 }]);
    expect(toEur(195.58, "BGN", withBgn)).toEqual({
      ok: true,
      eur: 100,
      perEur: BGN_PER_EUR,
      rateDate: null,
    });
    expect(toEur(19.56, "bgn", new Map())).toMatchObject({ ok: true, eur: 10 });
  });

  it("sums per-currency rows column by column; missing currencies are named, zero rows are not", () => {
    const keys = ["expected", "outstanding"] as const;
    const t = eurTotals(
      [
        { currency: "EUR", expected: 25.5, outstanding: 10.1, count: 2 },
        { currency: "HUF", expected: 3800, outstanding: 1900, count: 1 },
        { currency: "PLN", expected: 50, outstanding: 50, count: 1 },
        { currency: "—", expected: 0, outstanding: 0, count: 1 },
      ],
      keys,
      rates,
    );
    expect(t).toEqual({
      sums: { expected: 35.5, outstanding: 15.1 },
      count: 5,
      convertedCount: 4,
      missing: ["PLN"],
      noCurrency: false,
      rateDate: "2026-12-09",
      converted: true,
      included: true,
    });
    expect(eurTotals([{ currency: "EUR", expected: 1, outstanding: 1 }], keys, rates)).toMatchObject({
      converted: false,
      rateDate: null,
      missing: [],
    });
    // The no-currency bucket with money is left out and flagged, never named as a missing currency.
    expect(
      eurTotals(
        [
          { currency: "EUR", expected: 10, outstanding: 0, count: 1 },
          { currency: "—", expected: 0, outstanding: 15, count: 2 },
        ],
        keys,
        rates,
      ),
    ).toMatchObject({
      sums: { expected: 10, outstanding: 0 },
      count: 3,
      convertedCount: 1,
      missing: [],
      noCurrency: true,
    });
  });
});

describe("fetchEcb limits (mocked transport)", () => {
  const xmlResponse = (body: BodyInit, headers: Record<string, string> = {}) =>
    new Response(body, { status: 200, headers: { "content-type": "text/xml", ...headers } });

  it("refuses a declared Content-Length over the cap without reading the body", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(1024));
      },
    });
    await expect(
      fetchEcb(ECB_DAILY_URL, async () => xmlResponse(body, { "content-length": "5000000" })),
    ).rejects.toThrow(/too_large/);
    expect(pulled).toBeLessThanOrEqual(1); // at most the stream's initial pull; never read by us
  });

  it("cancels a body without Content-Length as soon as it passes the cap", async () => {
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(1000)); // endless
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(fetchEcb(ECB_DAILY_URL, async () => xmlResponse(body), { maxBytes: 4500 })).rejects.toThrow(
      /too_large/,
    );
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(10);
    // Under the cap the same path reads the whole file.
    await expect(fetchEcb(ECB_DAILY_URL, async () => xmlResponse(DAILY))).resolves.toHaveLength(1);
  });

  it("gives up after the timeout", async () => {
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const started = Date.now();
    await expect(fetchEcb(ECB_DAILY_URL, hanging, { timeoutMs: 50 })).rejects.toThrow(/^timeout$/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

const fakeFetch = (files: Record<string, string | Error | number>) => {
  const calls: string[] = [];
  const impl: FetchLike = async (url) => {
    calls.push(url);
    const f = files[url];
    if (f instanceof Error) throw f;
    if (typeof f === "number") return new Response("err", { status: f });
    if (f === undefined) return new Response("not found", { status: 404 });
    return new Response(f, { status: 200, headers: { "content-type": "text/xml" } });
  };
  return { impl, calls };
};

describe("ECB rates in the database", () => {
  // Fixed clock on the fixture's day, so the recorded runs never look stale.
  const now = () => new Date("2026-12-09T18:00:00Z");
  beforeEach(async () => {
    await systemDb().fxRate.deleteMany({});
    await systemDb().apiWatchSource.deleteMany({ where: { id: ECB_SOURCE_ID } });
  });

  it("upsert is idempotent and takes ECB corrections; duplicates inside one batch are fine", async () => {
    const days = parseEcbXml(HIST);
    const n = days.reduce((s, d) => s + d.rates.length, 0);
    expect(await upsertFxRates([...days, ...parseEcbXml(DAILY)])).toBe(n);
    expect(await systemDb().fxRate.count()).toBe(n);
    expect(await upsertFxRates(days)).toBe(0);
    expect(await upsertFxRates([{ date: "2026-12-09", rates: [{ currency: "HUF", rate: "370" }] }])).toBe(1);
    expect(await systemDb().fxRate.count()).toBe(n);
    const latest = await loadLatestFxRates();
    expect(toEur(3700, "HUF", latest)).toMatchObject({ eur: 10, rateDate: "2026-12-09" });
    const ranged = await loadFxRates({ from: new Date("2026-12-08"), to: new Date("2026-12-08") });
    expect(toEur(1, "HUF", ranged, "2026-12-08")).toMatchObject({ ok: true, rateDate: "2026-12-08" });
  });

  it("first run loads the 90-day history, later runs only the daily file", async () => {
    const f = fakeFetch({ [ECB_HIST_90D_URL]: HIST, [ECB_DAILY_URL]: DAILY });
    const first = await syncEcbRates({ fetchImpl: f.impl, now });
    expect(first).toMatchObject({ ok: true, history: true, latest: "2026-12-09" });
    expect(f.calls).toEqual([ECB_HIST_90D_URL, ECB_DAILY_URL]);
    const second = await syncEcbRates({ fetchImpl: f.impl, now });
    expect(second).toMatchObject({ ok: true, history: false, changed: 0 });
    expect(f.calls.slice(2)).toEqual([ECB_DAILY_URL]);
  });

  it("a failed fetch never throws and keeps the stored rates", async () => {
    await upsertFxRates(parseEcbXml(DAILY));
    const before = await systemDb().fxRate.count();
    for (const failure of [500, new Error("socket hang up"), "<html>maintenance</html>"]) {
      const r = await syncEcbRates({ fetchImpl: fakeFetch({ [ECB_DAILY_URL]: failure }).impl, now });
      expect(r.ok).toBe(false);
    }
    expect(await systemDb().fxRate.count()).toBe(before);
    expect((await loadLatestFxRates()).get("CZK")?.at(-1)).toEqual({ date: "2026-12-09", perEur: 24.453 });
  });
});

describe("ECB sync health alert", () => {
  beforeEach(async () => {
    await systemDb().fxRate.deleteMany({});
    await systemDb().apiWatchSource.deleteMany({ where: { id: ECB_SOURCE_ID } });
  });
  const alertsOf = (accountId: string) =>
    accountDb(accountId).alert.findMany({
      where: { kind: FX_ALERT_KIND },
      select: { title: true, severity: true },
    });

  it("counts working days only", () => {
    // Friday 2026-12-04 → Wednesday 2026-12-09: Mon, Tue in between (today not yet due).
    expect(workingDaysSince(new Date("2026-12-04"), new Date("2026-12-09T18:00:00Z"))).toBe(2);
    expect(workingDaysSince(new Date("2026-12-09"), new Date("2026-12-09T18:00:00Z"))).toBe(0);
    expect(workingDaysSince(new Date("2026-12-01"), new Date("2026-12-09T18:00:00Z"))).toBe(5);
  });

  it("alerts every group once per 24 h when the newest rate is over 3 working days old", async () => {
    const account = await systemDb().account.create({ data: { name: "FX stale (synthetic)" } });
    const now = new Date();
    const old = new Date(now.getTime() - 10 * 86_400_000).toISOString().slice(0, 10);
    await upsertFxRates([{ date: old, rates: [{ currency: "CZK", rate: "25" }] }]);
    const r = await recordEcbRun({ ok: true }, now);
    expect(r.staleDays).toBeGreaterThan(3);
    expect(r.alerted).toBeGreaterThanOrEqual(1);
    expect(await alertsOf(account.id)).toEqual([
      { title: expect.stringContaining(`newest rate ${old}`), severity: "WARNING" },
    ]);
    // Still stale on the next runs: no second alert within 24 h, even once the first one is resolved.
    await recordEcbRun({ ok: true }, now);
    await accountDb(account.id).alert.updateMany({
      where: { kind: FX_ALERT_KIND },
      data: { status: "RESOLVED" },
    });
    await recordEcbRun({ ok: false, error: "HTTP 503" }, now);
    expect(await alertsOf(account.id)).toHaveLength(1);
  });

  it("alerts after 4 failed runs in a row while the rates are still fresh; a success resets the count", async () => {
    const account = await systemDb().account.create({ data: { name: "FX failing (synthetic)" } });
    const now = new Date();
    await upsertFxRates([{ date: now.toISOString().slice(0, 10), rates: [{ currency: "CZK", rate: "25" }] }]);
    for (let i = 0; i < 3; i++) await recordEcbRun({ ok: false, error: "timeout" }, now);
    await recordEcbRun({ ok: true }, now);
    for (let i = 0; i < 3; i++) await recordEcbRun({ ok: false, error: "timeout" }, now);
    expect(await alertsOf(account.id)).toHaveLength(0);
    expect((await recordEcbRun({ ok: false, error: "timeout" }, now)).failures).toBe(4);
    expect(await alertsOf(account.id)).toEqual([
      { title: "ECB exchange rates could not be fetched (timeout)", severity: "WARNING" },
    ]);
    // Same reason on the next run: untouched. Another reason while it is open: the same alert is updated in place.
    await recordEcbRun({ ok: false, error: "timeout" }, now);
    await recordEcbRun({ ok: false, error: "HTTP 503" }, now);
    const [updated] = await accountDb(account.id).alert.findMany({
      where: { kind: FX_ALERT_KIND },
      select: { title: true, body: true, status: true },
    });
    expect(updated).toMatchObject({
      title: "ECB exchange rates could not be fetched (HTTP 503)",
      status: "OPEN",
    });
    expect(updated!.body).toContain("Failures in a row: 6");
    expect(await alertsOf(account.id)).toHaveLength(1);
  });

  it("stores and shows only a short reason code, never the raw error (it may carry a URL with credentials)", async () => {
    const account = await systemDb().account.create({ data: { name: "FX leak (synthetic)" } });
    await upsertFxRates([
      { date: new Date().toISOString().slice(0, 10), rates: [{ currency: "CZK", rate: "25" }] },
    ]);
    const secretUrl = "http://user:s3cr3t-token@proxy.example:8080/ecb";
    const failing: FetchLike = async () => {
      throw new Error(`connect ECONNREFUSED via ${secretUrl}`);
    };
    for (let i = 0; i < 4; i++) {
      const r = await syncEcbRates({ fetchImpl: failing });
      expect(r).toEqual({ ok: false, error: "network" });
    }
    const row = await systemDb().apiWatchSource.findUnique({ where: { id: ECB_SOURCE_ID } });
    expect(row).toMatchObject({ lastError: "network", failures: 4 });
    const alerts = await accountDb(account.id).alert.findMany({
      where: { kind: FX_ALERT_KIND },
      select: { title: true, body: true },
    });
    expect(alerts).toHaveLength(1);
    expect(JSON.stringify(alerts)).not.toMatch(/s3cr3t|proxy\.example|ECONNREFUSED/);
    // A caller passing free text is reduced to "error".
    await recordEcbRun({ ok: false, error: `boom ${secretUrl}` }, new Date());
    expect((await systemDb().apiWatchSource.findUnique({ where: { id: ECB_SOURCE_ID } }))?.lastError).toBe(
      "error",
    );
  });
});

describe("fx.ecbRates schedule", () => {
  it("runs daily at 16:31 and 18:31 Europe/Berlin", async () => {
    const boss = createBoss({ worker: true });
    boss.on("error", () => undefined);
    await boss.start();
    try {
      await ensureQueues(boss, [QUEUES.fxEcbRates]);
      const [s] = await boss.getSchedules(QUEUES.fxEcbRates.name);
      expect(s).toMatchObject({ cron: "31 16,18 * * *", timezone: "Europe/Berlin" });
      expect((await boss.getQueue(QUEUES.fxEcbRates.name))?.policy).toBe("stately");
    } finally {
      await boss.stop({ graceful: false });
    }
  });
});
