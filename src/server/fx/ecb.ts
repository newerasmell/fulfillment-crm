import { z } from "zod";
import { logger } from "@/lib/logger";
import { systemDb, withSystemTransaction } from "@/server/db/client";
import { recordEcbRun } from "./health";

/**
 * ECB euro foreign exchange reference rates (owner request 2026-12-09: EUR totals on Наложен платеж). Public,
 * read-only, no key: https://www.ecb.europa.eu/stats/eurofxref/. The worker runs `syncEcbRates` daily after the ECB
 * publishes (queue fx.ecbRates); the first run on an empty table also loads the last 90 days so older dates have a
 * rate. A failure only logs a warning: the stored rates stay and the UI never sees an error.
 */

export const ECB_DAILY_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";
export const ECB_HIST_90D_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml";
const FETCH_TIMEOUT_MS = 20_000;
/** The 90-day file is ~70 KB; anything far larger is not the ECB file. */
const MAX_BYTES = 2_000_000;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const RATE = /^\d{1,9}(\.\d{1,10})?$/;
/** One `<Cube currency rate/>` entry. Checked one by one: a bad entry is dropped and logged, not fatal. */
export const EcbRate = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  rate: z
    .string()
    .regex(RATE)
    .refine((r) => Number(r) > 0, "rate must be positive"),
});
export const EcbDay = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  rates: z.array(EcbRate).min(1),
});
export const EcbRates = z.array(EcbDay).min(1);
export type EcbDay = z.infer<typeof EcbDay>;

/**
 * Short reason codes: the only failure text that is stored (ApiWatchSource.lastError) or put in an alert. The full
 * message (a proxy error can carry a URL with credentials) goes to the log only, as `detail`.
 */
export type EcbErrorCode = "timeout" | `HTTP ${number}` | "network" | "too_large" | "unexpected_shape";

export class EcbError extends Error {
  constructor(
    readonly code: EcbErrorCode,
    readonly detail?: string,
  ) {
    super(code);
    this.name = "EcbError";
  }
}

/** Attributes of one start tag, single or double quoted. */
function attributes(tag: string) {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*(?:'([^']*)'|"([^"]*)")/g))
    out[m[1]!] = m[2] ?? m[3] ?? "";
  return out;
}

/**
 * Parses the ECB eurofxref XML (daily or history) without an XML library: the format is a flat list of
 * `<Cube time="…">` days, each holding `<Cube currency="…" rate="…"/>` entries (attribute order and quotes vary
 * between the files). The result is Zod-validated; anything else throws EcbError.
 */
export function parseEcbXml(xml: string): EcbDay[] {
  if (!/<gesmes:Envelope\b/.test(xml) || !xml.includes("eurofxref"))
    throw new EcbError("unexpected_shape", "no eurofxref envelope");
  const days: { date: string; rates: { currency: string; rate: string }[] }[] = [];
  for (const m of xml.matchAll(/<Cube\b([^>]*?)\/?>/g)) {
    const a = attributes(m[1] ?? "");
    if (a.time !== undefined) days.push({ date: a.time.trim(), rates: [] });
    else if (a.currency !== undefined || a.rate !== undefined) {
      const day = days[days.length - 1];
      if (!day) throw new EcbError("unexpected_shape", "rate outside a dated Cube");
      day.rates.push({ currency: (a.currency ?? "").trim().toUpperCase(), rate: (a.rate ?? "").trim() });
    }
  }
  // Entry by entry: one malformed rate must not cost every other currency its rate. A day left with no valid rate
  // (or a malformed date) still fails the whole file below.
  for (const day of days) {
    const valid = day.rates.filter((r) => EcbRate.safeParse(r).success);
    if (valid.length < day.rates.length) {
      const dropped = day.rates.filter((r) => !valid.includes(r));
      logger.warn(
        {
          date: day.date.slice(0, 20),
          dropped: dropped.length,
          sample: dropped.slice(0, 3).map((r) => `${r.currency.slice(0, 8)}=${r.rate.slice(0, 20)}`),
        },
        "ecb: invalid rate entries dropped",
      );
    }
    day.rates = valid;
  }
  const parsed = EcbRates.safeParse(days);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new EcbError("unexpected_shape", `${issue?.path.join(".")} ${issue?.message}`.slice(0, 200));
  }
  return parsed.data;
}

/**
 * Reads the body up to MAX_BYTES: a declared Content-Length above it is refused before reading, and otherwise the
 * stream is counted and cancelled as soon as it passes the cap (no unbounded buffering of a wrong or hostile body).
 */
async function readCapped(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new EcbError("too_large");
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let bytes = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new EcbError("too_large");
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

const networkError = (err: unknown) => {
  const e = err as Error;
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return new EcbError("timeout");
  return new EcbError("network", String(e?.message).slice(0, 300));
};

export async function fetchEcb(
  url: string,
  fetchImpl: FetchLike = fetch,
  opts: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<EcbDay[]> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      headers: { Accept: "application/xml, text/xml" },
      // Covers the body too: fetch aborts a stalled download when the signal fires.
      signal: AbortSignal.timeout(opts.timeoutMs ?? FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    throw networkError(err);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new EcbError(`HTTP ${res.status}`);
  }
  let text: string;
  try {
    text = await readCapped(res, opts.maxBytes ?? MAX_BYTES);
  } catch (err) {
    if (err instanceof EcbError) throw err;
    throw networkError(err);
  }
  return parseEcbXml(text);
}

/**
 * Idempotent upsert of (date, currency) → perEur. A row is written only when it is new or the ECB changed the rate
 * (a correction); re-running with the same data changes nothing. Returns the number of rows inserted or changed.
 */
export async function upsertFxRates(days: readonly EcbDay[], now = new Date()): Promise<number> {
  // One row per (date, currency): the daily file repeats the newest day of the history file, and Postgres refuses
  // an ON CONFLICT DO UPDATE that touches the same row twice in one statement. The later entry wins.
  const unique = new Map<string, { date: string; currency: string; rate: string }>();
  for (const d of days)
    for (const r of d.rates) unique.set(`${d.date}:${r.currency}`, { date: d.date, ...r });
  const dates: string[] = [];
  const currencies: string[] = [];
  const rates: string[] = [];
  for (const r of unique.values()) {
    dates.push(r.date);
    currencies.push(r.currency);
    rates.push(r.rate);
  }
  if (!dates.length) return 0;
  return withSystemTransaction(
    (tx) => tx.$executeRaw`
      INSERT INTO "FxRate" ("id", "date", "currency", "perEur", "fetchedAt")
      SELECT gen_random_uuid()::text, d, c, r, ${now}
      FROM unnest(${dates}::date[], ${currencies}::text[], ${rates}::numeric[]) AS x(d, c, r)
      ON CONFLICT ("date", "currency") DO UPDATE
        SET "perEur" = EXCLUDED."perEur", "fetchedAt" = EXCLUDED."fetchedAt"
        WHERE "FxRate"."perEur" IS DISTINCT FROM EXCLUDED."perEur"`,
  );
}

export type EcbSyncResult =
  | { ok: true; days: number; changed: number; latest: string; history: boolean }
  | { ok: false; error: string };

/** True when no rate is stored yet (the first run also loads the 90-day history). */
export async function fxRatesEmpty() {
  return (await systemDb().fxRate.findFirst({ select: { id: true } })) === null;
}

/**
 * One scheduled run. Never throws: a failure is logged as a warning and the stored rates stay as they are. Every run
 * is recorded (src/server/fx/health.ts), which alerts once per 24 h when the rates go stale or keep failing.
 */
export async function syncEcbRates(
  opts: { fetchImpl?: FetchLike; now?: () => Date; timeoutMs?: number } = {},
): Promise<EcbSyncResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? (() => new Date());
  const fetchOpts = { timeoutMs: opts.timeoutMs };
  let result: EcbSyncResult;
  try {
    const history = await fxRatesEmpty();
    const days = [...(history ? await fetchEcb(ECB_HIST_90D_URL, fetchImpl, fetchOpts) : [])];
    days.push(...(await fetchEcb(ECB_DAILY_URL, fetchImpl, fetchOpts)));
    const changed = await upsertFxRates(days, now());
    const latest = days.map((d) => d.date).sort()[days.length - 1]!;
    logger.info({ days: days.length, changed, latest, history }, "ecb rates synced");
    result = { ok: true, days: days.length, changed, latest, history };
  } catch (err) {
    // Only the code is returned and stored; the detail is for the log.
    const error = err instanceof EcbError ? err.code : "error";
    const detail = err instanceof EcbError ? err.detail : String((err as Error)?.message).slice(0, 300);
    logger.warn({ error, detail }, "ecb rates fetch failed; keeping the stored rates");
    result = { ok: false, error };
  }
  try {
    await recordEcbRun(result.ok ? { ok: true } : { ok: false, error: result.error }, now());
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "ecb run could not be recorded");
  }
  return result;
}
