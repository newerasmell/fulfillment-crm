import { describe, expect, it, vi } from "vitest";
import { SCOPE_TYPES } from "@/components/shell/scope";
import { systemDb } from "@/server/db/client";
import { upsertFxRates } from "@/server/fx/ecb";
import { loadLatestFxRates } from "@/server/fx/rates";

// Pass-through spy, so one test can make the ECB rate load fail; every other test reads the real table.
vi.mock("@/server/fx/rates", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/fx/rates")>();
  return { ...real, loadLatestFxRates: vi.fn(real.loadLatestFxRates) };
});
import {
  codByCurrency,
  homeDashboard,
  recentOrders,
  isUnknownTimeZoneError,
  shipmentsByDay,
  windowStats,
  type DashCtx,
} from "./dashboard";
import {
  addDays,
  change,
  formatChange,
  isoWeekday,
  lastDays,
  parsePeriod,
  periodWindows,
  signed,
  todayWindows,
} from "./periods";

// Synthetic data only; every DB test works in its own account and filters by it (the test DB is shared).

const TZ = "Europe/Sofia";
const iso = (d: Date) => d.toISOString();

describe("periods (pure)", () => {
  it("23:30 Sofia time on day D is day D (not the UTC day), and yesterday is cut at the same time", () => {
    // 2026-12-09 23:30 Sofia (EET, UTC+2) = 21:30 UTC, still 9 Dec in UTC; 2026-12-10 00:30 Sofia = 9 Dec 22:30 UTC.
    const late = todayWindows(new Date("2026-12-09T21:30:00Z"), TZ);
    expect(late.today.from).toBe("2026-12-09");
    expect(iso(late.today.start)).toBe("2026-12-08T22:00:00.000Z");
    expect(iso(late.yesterday.start)).toBe("2026-12-07T22:00:00.000Z");
    expect(iso(late.yesterday.end)).toBe("2026-12-08T21:30:00.000Z");
    const afterMidnight = todayWindows(new Date("2026-12-09T22:30:00Z"), TZ);
    expect(afterMidnight.today.from).toBe("2026-12-10");
    expect(iso(afterMidnight.today.start)).toBe("2026-12-09T22:00:00.000Z");
    // 00:30 → yesterday is compared from 00:00 to 00:30 only.
    expect(iso(afterMidnight.yesterday.end)).toBe("2026-12-08T22:30:00.000Z");
  });

  it("is DST-safe: the day after the October change is 25 h long, yesterday cut by wall clock", () => {
    // 2026-10-26 10:00 Sofia (EET) = 08:00 UTC; 25 Oct had 25 hours (03:00 EEST → 02:00 EET).
    const w = todayWindows(new Date("2026-10-26T08:00:00Z"), TZ);
    expect(iso(w.today.start)).toBe("2026-10-25T22:00:00.000Z");
    expect(iso(w.yesterday.start)).toBe("2026-10-24T21:00:00.000Z");
    // 25 Oct 10:00 Sofia was already EET (UTC+2) → 08:00 UTC.
    expect(iso(w.yesterday.end)).toBe("2026-10-25T08:00:00.000Z");
    // Spring: 2026-03-29 is 23 h; 30 Mar 10:00 EEST = 07:00 UTC, 29 Mar 10:00 EEST = 07:00 UTC.
    const s = todayWindows(new Date("2026-03-30T07:00:00Z"), TZ);
    expect(iso(s.yesterday.start)).toBe("2026-03-28T22:00:00.000Z");
    expect(iso(s.yesterday.end)).toBe("2026-03-29T07:00:00.000Z");
  });

  it("other time zones follow Account.timezone", () => {
    const w = todayWindows(new Date("2026-12-09T03:00:00Z"), "America/New_York");
    expect(w.today.from).toBe("2026-12-08");
    expect(iso(w.today.start)).toBe("2026-12-08T05:00:00.000Z");
  });

  it("presets: weeks start on Monday; previous period = same span a week / month earlier, or the n days before", () => {
    const now = new Date("2026-12-09T10:00:00Z"); // Wednesday, 12:00 Sofia
    expect(isoWeekday("2026-12-09")).toBe(3);
    expect(isoWeekday("2026-12-13")).toBe(7);
    const tw = periodWindows("thisWeek", now, TZ);
    expect([tw.current.from, tw.current.to, tw.current.days]).toEqual(["2026-12-07", "2026-12-09", 3]);
    expect([tw.previous.from, tw.previous.to]).toEqual(["2026-11-30", "2026-12-02"]);
    expect(tw.cutAtNow).toBe(true);
    expect(iso(tw.current.end)).toBe(iso(now));
    // Previous period ends on its last day at the same wall-clock time (12:00 Sofia on 2 Dec).
    expect(iso(tw.previous.end)).toBe("2026-12-02T10:00:00.000Z");
    const lw = periodWindows("lastWeek", now, TZ);
    expect([lw.current.from, lw.current.to, lw.previous.from, lw.previous.to]).toEqual([
      "2026-11-30",
      "2026-12-06",
      "2026-11-23",
      "2026-11-29",
    ]);
    expect(lw.cutAtNow).toBe(false);
    expect(iso(lw.current.end)).toBe("2026-12-06T22:00:00.000Z");
    expect(iso(lw.previous.end)).toBe("2026-11-29T22:00:00.000Z");
    expect(periodWindows("last7", now, TZ).current).toMatchObject({ from: "2026-12-03", to: "2026-12-09" });
    expect(periodWindows("last30", now, TZ).current).toMatchObject({ from: "2026-11-10", days: 30 });
    const tm = periodWindows("thisMonth", now, TZ);
    expect([tm.current.from, tm.previous.from, tm.previous.to]).toEqual([
      "2026-12-01",
      "2026-11-01",
      "2026-11-09",
    ]);
    expect(iso(tm.previous.end)).toBe("2026-11-09T10:00:00.000Z");
    // 31 March → February is clamped to its own end (whole days, no time cut).
    const mar = periodWindows("thisMonth", new Date("2026-03-31T08:00:00Z"), TZ);
    expect([mar.previous.from, mar.previous.to, mar.previous.days]).toEqual(["2026-02-01", "2026-02-28", 28]);
    const lm = periodWindows("lastMonth", now, TZ);
    expect([lm.current.from, lm.current.to, lm.current.days]).toEqual(["2026-11-01", "2026-11-30", 30]);
    expect([lm.previous.from, lm.previous.to, lm.previous.days]).toEqual(["2026-10-01", "2026-10-31", 31]);
    expect(parsePeriod("lastWeek")).toBe("lastWeek");
    expect(parsePeriod("nope")).toBe("last7");
    expect(parsePeriod(undefined)).toBe("last7");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(lastDays(now, TZ, 3)).toEqual(["2026-12-07", "2026-12-08", "2026-12-09"]);
  });

  it("change: percentages, signs and previous = 0", () => {
    expect(change(11, 9)).toEqual({ direction: "up", diff: 2, pct: 22 });
    expect(formatChange(change(11, 9))).toBe("+22% (+2)");
    expect(formatChange(change(468, 585))).toBe("−20% (−117)");
    expect(change(3, 0)).toEqual({ direction: "up", diff: 3, pct: null });
    expect(formatChange(change(3, 0))).toBe("+3");
    expect(change(0, 0)).toEqual({ direction: "same", diff: 0, pct: 0 });
    expect(formatChange(change(5, 5))).toBe("0% (0)");
    expect(signed(-4)).toBe("−4");
  });
});

let seq = 0;
async function setup() {
  const n = `${Date.now()}-${++seq}`;
  const sys = systemDb();
  const account = await sys.account.create({ data: { name: `Dashboard ${n}` } });
  const accountId = account.id;
  const coA = await sys.company.create({ data: { accountId, name: "Фирма А" } });
  const coB = await sys.company.create({ data: { accountId, name: "Фирма Б" } });
  const store = await sys.store.create({
    data: {
      accountId,
      companyId: coA.id,
      domain: `d-${n}.example`,
      code: "DA",
      name: "Магазин А",
      currency: "EUR",
    },
  });
  const fhb = await sys.fulfillmentConnection.create({
    data: { accountId, companyId: coA.id, name: "FHB тест", type: "FHB_V3" },
  });
  const eu = await sys.fulfillmentConnection.create({
    data: { accountId, companyId: coB.id, name: "euShipments тест", type: "EUSHIPMENTS" },
  });
  const joy = await sys.fulfillmentConnection.create({
    data: { accountId, companyId: coA.id, name: "FHB Joy тест", type: "FHB_JOY" },
  });
  const ctx: DashCtx = { accountId, companyScope: null, activeCompanyId: null, lineCompanyIds: null };
  let k = 0;
  const order = async (o: {
    company?: string;
    placed: Date;
    status?: "IMPORTED" | "CANCELLED" | "AWAITING_TAG" | "QTY_HOLD" | "SHIPPED" | "ACCEPTED";
    country?: string;
    qty?: number;
    /** Several lines (quantities); default one line of `qty`. */
    lines?: number[];
    cod?: { amount: number; currency: string };
  }) => {
    const created = await sys.order.create({
      data: {
        accountId,
        companyId: o.company ?? coA.id,
        storeId: store.id,
        source: "SHOPIFY",
        number: `#D-${n}-${++k}`,
        currency: "EUR",
        subtotal: 10,
        total: 10,
        paymentMethod: o.cod ? "COD" : "PREPAID",
        codAmount: o.cod ? o.cod.amount : null,
        codLocalAmount: o.cod ? o.cod.amount : null,
        codLocalCurrency: o.cod ? o.cod.currency : null,
        placedAt: o.placed,
        status: o.status ?? "IMPORTED",
        countryCode: o.country ?? "BG",
      },
    });
    const lineIds: string[] = [];
    for (const quantity of o.lines ?? [o.qty ?? 1]) {
      const l = await sys.orderLine.create({
        data: { accountId, orderId: created.id, title: "Синтетичен продукт", quantity, unitPrice: 10 },
      });
      lineIds.push(l.id);
    }
    return { ...created, lineIds };
  };
  const ship = async (
    orderId: string,
    connectionId: string,
    f: {
      status?: "ACCEPTED" | "SHIPPED" | "CANCELLED" | "SUBMIT_FAILED";
      submitted?: Date;
      shipped?: Date;
      carrier?: string;
      /** FulfillmentLine rows: [orderLineId, quantity]. */
      lines?: [string, number][];
    },
  ) => {
    const created = await sys.fulfillment.create({
      data: {
        accountId,
        orderId,
        connectionId,
        externalId: `D-${n}-${++k}`,
        status: f.status ?? "ACCEPTED",
        carrier: f.carrier ?? null,
        submittedAt: f.submitted ?? null,
        shippedAt: f.shipped ?? null,
      },
    });
    for (const [orderLineId, quantity] of f.lines ?? [])
      await sys.fulfillmentLine.create({
        data: { accountId, fulfillmentId: created.id, orderLineId, quantity },
      });
    return created;
  };
  return { accountId, ctx, coA, coB, fhb, eu, joy, order, ship };
}

describe("dashboard on the database", () => {
  // Now: Wednesday 2026-12-09 12:00 Sofia (10:00 UTC).
  const NOW = new Date("2026-12-09T10:00:00Z");
  const day = todayWindows(NOW, TZ);

  it("today: Sofia day (23:30 local on D-1 is yesterday), statuses, units, countries, warehouses and scope", async () => {
    const s = await setup();
    const t = (h: number) => new Date(Date.UTC(2026, 11, 9, h - 2)); // Sofia hour h on 9 Dec
    const a = await s.order({ placed: t(1), qty: 2, country: "BG" });
    const b = await s.order({ placed: t(9), status: "AWAITING_TAG", country: "RO" });
    await s.order({ placed: t(10), status: "QTY_HOLD", qty: 5, country: "RO" });
    await s.order({ placed: t(11), status: "CANCELLED", qty: 9, country: "HU" }); // never counted
    const c = await s.order({ company: s.coB.id, placed: t(11), qty: 3, country: "GR" });
    // 8 Dec 23:30 Sofia = 21:30 UTC on 8 Dec — yesterday in Sofia (the old setHours/UTC code got this wrong
    // on a UTC server only after midnight UTC; here it must be "yesterday" and inside yesterday's cut).
    const lateYesterday = await s.order({ placed: new Date("2026-12-08T21:30:00Z"), country: "BG" });
    // Yesterday after 12:00 Sofia: outside the "up to the same time" cut.
    await s.order({ placed: new Date("2026-12-08T11:00:00Z"), country: "BG" });
    await s.order({ placed: new Date("2026-12-08T08:00:00Z"), country: "BG" }); // yesterday 10:00, inside the cut

    // Shipments: a (company A) at FHB, c (company B) at euShipments; one cancelled one never counts.
    await s.ship(a.id, s.fhb.id, { submitted: t(2), shipped: t(8), status: "SHIPPED", carrier: "GLS" });
    await s.ship(c.id, s.eu.id, { submitted: t(11), carrier: "Speedy" });
    await s.ship(b.id, s.eu.id, { submitted: t(10), status: "CANCELLED", carrier: "Other" });
    await s.ship(lateYesterday.id, s.fhb.id, {
      submitted: new Date("2026-12-08T21:45:00Z"),
      shipped: t(3),
      carrier: "gls",
    });

    const all = await windowStats(s.ctx, day.today);
    expect(all).toEqual({
      orders: 4,
      awaitingTag: 1,
      qtyHold: 1,
      units: 2 + 1 + 5 + 3,
      countries: 3,
      shipments: 2,
      shipped: 2,
      couriers: 2, // gls (case-insensitive) + speedy; the cancelled shipment's carrier is not counted
    });
    const y = await windowStats(s.ctx, day.yesterday);
    expect(y.orders).toBe(1); // 10:00 only (23:30 is after the 12:00 cut; 13:00 too)
    expect((await windowStats(s.ctx, { start: day.yesterday.start, end: day.today.start })).orders).toBe(3);

    // FHB only: orders with a live FHB shipment; orders not at any warehouse are left out.
    const fhb = await windowStats({ ...s.ctx, connectionTypes: SCOPE_TYPES.fhb }, day.today);
    expect(fhb).toMatchObject({
      orders: 1,
      awaitingTag: 0,
      qtyHold: 0,
      units: 2,
      countries: 1,
      shipments: 1,
      shipped: 2,
    });
    const eu = await windowStats({ ...s.ctx, connectionTypes: SCOPE_TYPES.eu }, day.today);
    // b's only euShipments shipment is cancelled → b is not "at euShipments".
    expect(eu).toMatchObject({ orders: 1, units: 3, countries: 1, shipments: 1, shipped: 0, couriers: 1 });

    // Company scope (sidebar company / member scope): company B only.
    const onlyB = await windowStats({ ...s.ctx, activeCompanyId: s.coB.id }, day.today);
    expect(onlyB).toMatchObject({ orders: 1, units: 3, shipments: 1 });
    const memberA = await windowStats({ ...s.ctx, companyScope: [s.coA.id] }, day.today);
    expect(memberA).toMatchObject({ orders: 3, shipments: 1 });
    expect(await windowStats({ ...s.ctx, lineCompanyIds: [] }, day.today)).toMatchObject({ orders: 0 });

    // Another account sees none of it.
    const other = await setup();
    expect((await windowStats(other.ctx, day.today)).orders).toBe(0);
  });

  it("COD by currency of shipments handed today vs yesterday up to the same time, whole units for HUF", async () => {
    const s = await setup();
    const o1 = await s.order({
      placed: new Date("2026-12-09T06:00:00Z"),
      cod: { amount: 20.5, currency: "EUR" },
    });
    const o2 = await s.order({
      placed: new Date("2026-12-09T06:00:00Z"),
      cod: { amount: 4999.6, currency: "HUF" },
    });
    const o3 = await s.order({
      placed: new Date("2026-12-08T06:00:00Z"),
      cod: { amount: 10, currency: "EUR" },
    });
    const o4 = await s.order({
      placed: new Date("2026-12-08T06:00:00Z"),
      cod: { amount: 7, currency: "EUR" },
    });
    const o5 = await s.order({ placed: new Date("2026-12-09T06:00:00Z") }); // prepaid
    await s.ship(o1.id, s.fhb.id, { submitted: new Date("2026-12-09T07:00:00Z") });
    await s.ship(o2.id, s.eu.id, { submitted: new Date("2026-12-09T08:00:00Z") });
    await s.ship(o3.id, s.fhb.id, { submitted: new Date("2026-12-08T07:00:00Z") });
    await s.ship(o4.id, s.fhb.id, { submitted: new Date("2026-12-08T15:00:00Z") }); // after the cut
    await s.ship(o5.id, s.fhb.id, { submitted: new Date("2026-12-09T07:00:00Z") });
    expect(await codByCurrency(s.ctx, day.today, day.yesterday)).toEqual([
      { currency: "EUR", today: 20.5, yesterday: 10 },
      { currency: "HUF", today: 5000, yesterday: 0 },
    ]);
    expect(
      await codByCurrency({ ...s.ctx, connectionTypes: SCOPE_TYPES.eu }, day.today, day.yesterday),
    ).toEqual([{ currency: "HUF", today: 5000, yesterday: 0 }]);
  });

  it("COD „Общо в EUR“: Днес and Вчера over every currency with the latest ECB rate; BGN fixed; no rate is named", async () => {
    // Synthetic rates (FxRate is global: this test owns the table while it runs).
    await systemDb().fxRate.deleteMany({});
    await upsertFxRates([
      { date: "2026-12-07", rates: [{ currency: "HUF", rate: "500" }] },
      { date: "2026-12-08", rates: [{ currency: "HUF", rate: "400" }] },
    ]);
    const s = await setup();
    const shipCod = async (amount: number, currency: string, submitted: string) => {
      const o = await s.order({ placed: new Date(submitted), cod: { amount, currency } });
      await s.ship(o.id, s.fhb.id, { submitted: new Date(submitted) });
    };
    await shipCod(20.5, "EUR", "2026-12-09T07:00:00Z");
    await shipCod(5000, "HUF", "2026-12-09T07:00:00Z");
    await shipCod(100, "PLN", "2026-12-09T07:00:00Z");
    await shipCod(10, "EUR", "2026-12-08T07:00:00Z");
    await shipCod(19.56, "BGN", "2026-12-08T07:00:00Z");
    const d = await homeDashboard(s.ctx, { period: "last7", now: NOW, timeZone: TZ });
    // Today 20.50 + 5000 / 400 = 33.00 (PLN left out); yesterday 10 + 19.56 / 1.95583 = 20.00.
    expect(d.codEur).toMatchObject({
      sums: { today: 33, yesterday: 20 },
      missing: ["PLN"],
      noCurrency: false,
      rateDate: "2026-12-08",
      converted: true,
    });
    // EUR only: nothing to convert (the page hides the row).
    const eurOnly = await setup();
    const o = await eurOnly.order({ placed: NOW, cod: { amount: 12, currency: "EUR" } });
    await eurOnly.ship(o.id, eurOnly.fhb.id, { submitted: new Date("2026-12-09T07:00:00Z") });
    const e = await homeDashboard(eurOnly.ctx, { period: "last7", now: NOW, timeZone: TZ });
    expect(e.codEur).toMatchObject({ sums: { today: 12, yesterday: 0 }, converted: false, missing: [] });
    // Another account's shipments are not in it.
    const other = await setup();
    expect((await homeDashboard(other.ctx, { period: "last7", now: NOW, timeZone: TZ })).codEur.sums).toEqual(
      {
        today: 0,
        yesterday: 0,
      },
    );
  });

  it("COD „Общо в EUR“: a failed rate load still renders; EUR and BGN stay summed, the rest is named; currencies upper-cased", async () => {
    await systemDb().fxRate.deleteMany({});
    await upsertFxRates([{ date: "2026-12-08", rates: [{ currency: "HUF", rate: "400" }] }]);
    const s = await setup();
    const shipCod = async (amount: number, currency: string) => {
      const o = await s.order({ placed: new Date("2026-12-09T06:00:00Z"), cod: { amount, currency } });
      await s.ship(o.id, s.fhb.id, { submitted: new Date("2026-12-09T07:00:00Z") });
    };
    await shipCod(10, "EUR");
    await shipCod(5, "eur"); // same currency as EUR: one row
    await shipCod(19.56, "BGN");
    await shipCod(4000, "HUF");
    const load = vi.mocked(loadLatestFxRates);
    load.mockClear();
    load.mockRejectedValueOnce(new Error("database unavailable"));
    const d = await homeDashboard(s.ctx, { period: "last7", now: NOW, timeZone: TZ });
    expect(load).toHaveBeenCalledTimes(1);
    expect(d.cod.map((c) => c.currency)).toEqual(["BGN", "EUR", "HUF"]);
    expect(d.cod.find((c) => c.currency === "EUR")?.today).toBe(15);
    expect(d.codEur).toMatchObject({ sums: { today: 25, yesterday: 0 }, missing: ["HUF"], included: true });
    // Next load works again: HUF is converted with the stored rate.
    expect((await homeDashboard(s.ctx, { period: "last7", now: NOW, timeZone: TZ })).codEur).toMatchObject({
      sums: { today: 35 },
      missing: [],
    });

    // EUR / BGN only: no rate is needed, so none is loaded.
    const plain = await setup();
    const o = await plain.order({
      placed: new Date("2026-12-09T06:00:00Z"),
      cod: { amount: 19.56, currency: "BGN" },
    });
    await plain.ship(o.id, plain.fhb.id, { submitted: new Date("2026-12-09T07:00:00Z") });
    load.mockClear();
    const p = await homeDashboard(plain.ctx, { period: "last7", now: NOW, timeZone: TZ });
    expect(load).not.toHaveBeenCalled();
    expect(p.codEur.sums.today).toBe(10);
  });

  it("chart: shipments per Sofia day and warehouse type; period comparison; recent orders by placedAt", async () => {
    const s = await setup();
    const o = await s.order({ placed: new Date("2026-12-01T10:00:00Z") });
    const oB = await s.order({ placed: new Date("2026-12-01T09:00:00Z") });
    const o2 = await s.order({ company: s.coB.id, placed: new Date("2026-12-09T09:00:00Z") });
    // 23:30 Sofia on 7 Dec = 21:30 UTC → day 7 Dec; 00:30 Sofia on 8 Dec = 22:30 UTC 7 Dec → day 8 Dec.
    await s.ship(o.id, s.fhb.id, { submitted: new Date("2026-12-07T21:30:00Z") });
    await s.ship(oB.id, s.fhb.id, { submitted: new Date("2026-12-07T22:30:00Z") });
    await s.ship(o2.id, s.eu.id, { submitted: new Date("2026-12-08T10:00:00Z") });
    await s.ship(o2.id, s.eu.id, { submitted: new Date("2026-12-08T11:00:00Z"), status: "CANCELLED" });
    const days = lastDays(NOW, TZ, 30);
    const start = new Date("2026-11-09T22:00:00Z");
    const chart = await shipmentsByDay(s.ctx, days, start, NOW, TZ);
    expect(chart).toHaveLength(30);
    expect(chart.find((d) => d.day === "2026-12-07")).toEqual({ day: "2026-12-07", fhb: 1, eu: 0, total: 1 });
    expect(chart.find((d) => d.day === "2026-12-08")).toEqual({ day: "2026-12-08", fhb: 1, eu: 1, total: 2 });
    expect(chart.reduce((a, d) => a + d.total, 0)).toBe(3);
    const euOnly = await shipmentsByDay({ ...s.ctx, connectionTypes: SCOPE_TYPES.eu }, days, start, NOW, TZ);
    expect(euOnly.reduce((a, d) => a + d.total, 0)).toBe(1);

    const recent = await recentOrders(s.ctx);
    expect(recent.map((r) => r.id)).toEqual([o2.id, o.id, oB.id]);
    expect((await recentOrders({ ...s.ctx, connectionTypes: SCOPE_TYPES.fhb })).map((r) => r.id)).toEqual([
      o.id,
      oB.id,
    ]);

    const d = await homeDashboard(s.ctx, { period: "lastWeek", now: NOW });
    expect(d.timeZone).toBe(TZ);
    expect(d.period.current.from).toBe("2026-11-30");
    expect(d.current).toMatchObject({ orders: 2, shipments: 0 });
    expect(d.today).toMatchObject({ orders: 1 });
    expect(d.chart).toHaveLength(30);
  });

  it("one active shipment per order (DB guard): a rerouted order counts at its live warehouse only; scoped units are the shipment's lines; COD once per order", async () => {
    const s = await setup();
    const placed = new Date("2026-12-09T06:00:00Z");
    // Two lines (2 + 3 units); the euShipments shipment carries only the 3-unit line (a partial shipment).
    const o = await s.order({ placed, lines: [2, 3], cod: { amount: 30, currency: "EUR" } });
    // First tried at FHB and refused (SUBMIT_FAILED, contrived submittedAt), then sent to euShipments.
    await s.ship(o.id, s.fhb.id, { status: "SUBMIT_FAILED", submitted: new Date("2026-12-09T06:30:00Z") });
    await s.ship(o.id, s.eu.id, {
      submitted: new Date("2026-12-09T07:00:00Z"),
      lines: [[o.lineIds[1]!, 3]],
    });
    // A live FHB shipment AND a live euShipments shipment of one order cannot exist: the DB refuses the second one.
    await expect(s.ship(o.id, s.fhb.id, { submitted: new Date("2026-12-09T07:30:00Z") })).rejects.toThrow(
      /crm_two_active_shipments/,
    );

    expect(await windowStats(s.ctx, day.today)).toMatchObject({ orders: 1, units: 5 });
    const eu = await windowStats({ ...s.ctx, connectionTypes: SCOPE_TYPES.eu }, day.today);
    expect(eu).toMatchObject({ orders: 1, units: 3, shipments: 1 });
    const fhb = await windowStats({ ...s.ctx, connectionTypes: SCOPE_TYPES.fhb }, day.today);
    // Not "at FHB" (its FHB shipment failed), and the failed one is no Товарителница either.
    expect(fhb).toMatchObject({ orders: 0, units: 0, shipments: 0 });
    expect((await windowStats(s.ctx, day.today)).shipments).toBe(1);
    expect((await recentOrders({ ...s.ctx, connectionTypes: SCOPE_TYPES.fhb })).map((r) => r.id)).toEqual([]);
    expect((await recentOrders({ ...s.ctx, connectionTypes: SCOPE_TYPES.eu })).map((r) => r.id)).toEqual([
      o.id,
    ]);
    // The order's COD is counted once (only its live shipment counts).
    expect(await codByCurrency(s.ctx, day.today, day.yesterday)).toEqual([
      { currency: "EUR", today: 30, yesterday: 0 },
    ]);
  });

  it("COD, chart and recent orders: other account, company / member scope, empty product line", async () => {
    const s = await setup();
    const a = await s.order({
      placed: new Date("2026-12-09T06:00:00Z"),
      cod: { amount: 10, currency: "EUR" },
    });
    const b = await s.order({
      company: s.coB.id,
      placed: new Date("2026-12-09T07:00:00Z"),
      cod: { amount: 50, currency: "RON" },
    });
    await s.ship(a.id, s.fhb.id, { submitted: new Date("2026-12-09T06:30:00Z") });
    await s.ship(b.id, s.eu.id, { submitted: new Date("2026-12-09T07:30:00Z") });
    const days = lastDays(NOW, TZ, 30);
    const start = new Date("2026-11-09T22:00:00Z");
    const sum = (c: { total: number }[]) => c.reduce((x, d) => x + d.total, 0);
    const scopes: [string, DashCtx, { cod: string[]; chart: number; recent: string[] }][] = [
      ["all", s.ctx, { cod: ["EUR", "RON"], chart: 2, recent: [b.id, a.id] }],
      ["company A", { ...s.ctx, activeCompanyId: s.coA.id }, { cod: ["EUR"], chart: 1, recent: [a.id] }],
      ["member of B", { ...s.ctx, companyScope: [s.coB.id] }, { cod: ["RON"], chart: 1, recent: [b.id] }],
      ["line of A", { ...s.ctx, lineCompanyIds: [s.coA.id] }, { cod: ["EUR"], chart: 1, recent: [a.id] }],
      ["empty line", { ...s.ctx, lineCompanyIds: [] }, { cod: [], chart: 0, recent: [] }],
    ];
    for (const [name, ctx, want] of scopes) {
      const cod = await codByCurrency(ctx, day.today, day.yesterday);
      expect(
        cod.map((c) => c.currency),
        name,
      ).toEqual(want.cod);
      expect(sum(await shipmentsByDay(ctx, days, start, NOW, TZ)), name).toBe(want.chart);
      expect(
        (await recentOrders(ctx)).map((r) => r.id),
        name,
      ).toEqual(want.recent);
    }
    const other = await setup();
    expect(await codByCurrency(other.ctx, day.today, day.yesterday)).toEqual([]);
    expect(sum(await shipmentsByDay(other.ctx, days, start, NOW, TZ))).toBe(0);
    expect(await recentOrders(other.ctx)).toEqual([]);
    expect(
      await windowStats({ ...other.ctx, accountId: s.accountId, companyScope: [other.coA.id] }, day.today),
    ).toMatchObject({
      orders: 0,
    });
  });

  it("FHB Joy shipments are part of the FHB series and the FHB scope", async () => {
    const s = await setup();
    const o = await s.order({ placed: new Date("2026-12-09T06:00:00Z") });
    await s.ship(o.id, s.joy.id, { submitted: new Date("2026-12-09T06:30:00Z") });
    const days = lastDays(NOW, TZ, 30);
    const start = new Date("2026-11-09T22:00:00Z");
    const all = await shipmentsByDay(s.ctx, days, start, NOW, TZ);
    expect(all.at(-1)).toEqual({ day: "2026-12-09", fhb: 1, eu: 0, total: 1 });
    const fhb = await shipmentsByDay({ ...s.ctx, connectionTypes: SCOPE_TYPES.fhb }, days, start, NOW, TZ);
    expect(fhb.at(-1)).toMatchObject({ fhb: 1, total: 1 });
    expect(await windowStats({ ...s.ctx, connectionTypes: SCOPE_TYPES.fhb }, day.today)).toMatchObject({
      orders: 1,
      shipments: 1,
    });
    const eu = await shipmentsByDay({ ...s.ctx, connectionTypes: SCOPE_TYPES.eu }, days, start, NOW, TZ);
    expect(eu.at(-1)).toMatchObject({ total: 0 });
  });

  it("a time zone Postgres does not know falls back to the default zone", async () => {
    const s = await setup();
    // Known to Intl (ICU), not to Postgres' tz data (old aliases such as Asia/Calcutta are the same case).
    const odd = "US/Pacific-New";
    // Postgres only converts (and fails) when there is a row to bucket.
    const o = await s.order({ placed: new Date("2026-12-09T06:00:00Z") });
    await s.ship(o.id, s.fhb.id, { submitted: new Date("2026-12-09T06:30:00Z") });
    expect(() => new Intl.DateTimeFormat("en", { timeZone: odd })).not.toThrow();
    const days = lastDays(NOW, TZ, 30);
    const err = await shipmentsByDay(s.ctx, days, new Date("2026-11-09T22:00:00Z"), NOW, odd).catch((e) => e);
    expect(isUnknownTimeZoneError(err)).toBe(true);
    const d = await homeDashboard(s.ctx, { period: "last7", now: NOW, timeZone: odd });
    expect(d.timeZone).toBe("Europe/Sofia");
    expect(d.chart).toHaveLength(30);
    expect(d.chart.at(-1)).toMatchObject({ day: "2026-12-09", total: 1 });
  });

  it("one rule for inactive shipments: a cancelled / failed shipment is no Товарителница, not Изпратена, no courier", async () => {
    const s = await setup();
    const t = (h: number) => new Date(Date.UTC(2026, 11, 9, h - 2)); // Sofia hour h on 9 Dec
    const a = await s.order({ placed: t(1) });
    const b = await s.order({ placed: t(2) });
    const c = await s.order({ placed: t(3) });
    // Shipped earlier today, then cancelled (annulled AWB) / a failed one with stale dates: neither counts.
    await s.ship(a.id, s.fhb.id, { status: "CANCELLED", submitted: t(1), shipped: t(4), carrier: "DPD" });
    await s.ship(b.id, s.fhb.id, {
      status: "SUBMIT_FAILED",
      submitted: t(2),
      shipped: t(5),
      carrier: "Econt",
    });
    await s.ship(c.id, s.fhb.id, { status: "SHIPPED", submitted: t(3), shipped: t(6), carrier: "GLS" });
    expect(await windowStats(s.ctx, day.today)).toMatchObject({
      orders: 3,
      shipments: 1,
      shipped: 1,
      couriers: 1,
    });
  });

  it("an empty warehouse scope (connectionTypes: []) shows nothing and runs no query", async () => {
    const s = await setup();
    const o = await s.order({
      placed: new Date("2026-12-09T06:00:00Z"),
      cod: { amount: 5, currency: "EUR" },
    });
    await s.ship(o.id, s.fhb.id, { submitted: new Date("2026-12-09T06:30:00Z") });
    const none: DashCtx = { ...s.ctx, connectionTypes: [] };
    const days = lastDays(NOW, TZ, 30);
    expect(await windowStats(none, day.today)).toEqual({
      orders: 0,
      awaitingTag: 0,
      qtyHold: 0,
      units: 0,
      countries: 0,
      shipments: 0,
      shipped: 0,
      couriers: 0,
    });
    expect(await codByCurrency(none, day.today, day.yesterday)).toEqual([]);
    expect(
      (await shipmentsByDay(none, days, new Date("2026-11-09T22:00:00Z"), NOW, TZ)).every(
        (d) => d.total === 0,
      ),
    ).toBe(true);
    expect(await recentOrders(none)).toEqual([]);
    const d = await homeDashboard(none, { period: "last7", now: NOW, timeZone: TZ });
    expect([d.today.orders, d.current.orders, d.cod.length, d.recent.length]).toEqual([0, 0, 0, 0]);
    // The same account with every warehouse sees it.
    expect((await windowStats(s.ctx, day.today)).orders).toBe(1);
  });

  it("isUnknownTimeZoneError only matches Postgres' unknown-zone refusal", () => {
    expect(
      isUnknownTimeZoneError(new Error('Raw query failed. Message: `time zone "X/Y" not recognized`')),
    ).toBe(true);
    expect(isUnknownTimeZoneError({ message: "boom", meta: { code: "22023" } })).toBe(true);
    expect(isUnknownTimeZoneError(new Error("canceling statement due to statement timeout"))).toBe(false);
    expect(isUnknownTimeZoneError(new Error("invalid input for timezone offset"))).toBe(false);
    expect(isUnknownTimeZoneError(new RangeError("Invalid time zone specified: X"))).toBe(false);
  });
});
