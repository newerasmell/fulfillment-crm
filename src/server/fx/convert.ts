/**
 * EUR conversion with ECB reference rates (owner request 2026-12-09: one EUR total over every currency on
 * Наложен платеж; the home dashboard's COD table can use the same helpers). Pure: no database, no clock — the rates
 * come in as an argument (src/server/fx/rates.ts loads them), so it runs anywhere and is trivially testable.
 *
 * Rules:
 *  - EUR passes through unchanged.
 *  - BGN uses the fixed conversion rate 1.95583 (Bulgaria adopted the euro on 2026-01-01).
 *  - Any other currency uses the latest ECB rate on or before the date asked for (the latest available when no date
 *    is given). A currency without such a rate is reported as missing — never guessed.
 */

/** Irrevocably fixed BGN per EUR (Council Regulation on Bulgaria's adoption of the euro, from 2026-01-01). */
export const BGN_PER_EUR = 1.95583;

export interface FxRatePoint {
  /** ECB reference date, YYYY-MM-DD. */
  date: string;
  /** Units of the currency per 1 EUR. */
  perEur: number;
}

/** Rates per currency (upper-case ISO code), each list sorted by date ascending. */
export type FxRates = ReadonlyMap<string, readonly FxRatePoint[]>;

export const EMPTY_FX_RATES: FxRates = new Map();

const isoDate = (d: Date | string) => (typeof d === "string" ? d.slice(0, 10) : d.toISOString().slice(0, 10));
const code = (currency: string) => currency.trim().toUpperCase();
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Builds FxRates from stored rows (any order; Prisma Decimal, string or number rates). */
export function fxRatesFrom(
  rows: readonly {
    date: Date | string;
    currency: string;
    perEur: number | string | { toString(): string };
  }[],
): FxRates {
  const out = new Map<string, FxRatePoint[]>();
  for (const r of rows) {
    const perEur = Number(typeof r.perEur === "number" ? r.perEur : r.perEur.toString());
    if (!Number.isFinite(perEur) || perEur <= 0) continue;
    const c = code(r.currency);
    const list = out.get(c) ?? [];
    list.push({ date: isoDate(r.date), perEur });
    out.set(c, list);
  }
  for (const list of out.values()) list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return out;
}

/** The rate used for `currency` on `on` (latest when omitted), or null when there is none. */
export function rateFor(currency: string, rates: FxRates, on?: Date | string): FxRatePoint | null {
  const c = code(currency);
  if (c === "EUR") return { date: on ? isoDate(on) : "", perEur: 1 };
  if (c === "BGN") return { date: "", perEur: BGN_PER_EUR };
  const list = rates.get(c);
  if (!list?.length) return null;
  if (on === undefined) return list[list.length - 1]!;
  const day = isoDate(on);
  for (let i = list.length - 1; i >= 0; i--) if (list[i]!.date <= day) return list[i]!;
  return null;
}

export type EurConversion =
  | {
      ok: true;
      /** Amount in EUR, rounded to cents. */
      eur: number;
      perEur: number;
      /** ECB reference date of the rate; null for EUR and BGN (no market rate involved). */
      rateDate: string | null;
    }
  | { ok: false; currency: string };

/**
 * `amount` of `currency` in EUR. With `on`, the latest rate on or before that date (e.g. the delivery date); without
 * it, the latest available rate (used for the COD totals).
 */
export function toEur(amount: number, currency: string, rates: FxRates, on?: Date | string): EurConversion {
  const c = code(currency);
  if (c === "EUR") return { ok: true, eur: round2(amount), perEur: 1, rateDate: null };
  const rate = rateFor(c, rates, on);
  if (!rate) return { ok: false, currency: c || currency };
  return { ok: true, eur: round2(amount / rate.perEur), perEur: rate.perEur, rateDate: rate.date || null };
}

export interface EurTotals<K extends string> {
  /** Each money column summed in EUR over the currencies that could be converted. */
  sums: Record<K, number>;
  /** Shipments (or rows) over every currency, converted or not. */
  count: number;
  /** Shipments whose amounts are in `sums` (all but those of missing currencies and of the no-currency bucket). */
  convertedCount: number;
  /** Currencies left out of `sums` because no rate exists (sorted; ISO codes only). */
  missing: string[];
  /** True when the no-currency bucket ("—": no expected COD, e.g. prepaid) holds money left out of `sums`. */
  noCurrency: boolean;
  /** Oldest ECB reference date among the rates used (the hint "по курс на ЕЦБ от …"); null if none was needed. */
  rateDate: string | null;
  /** True when at least one non-EUR currency was converted. */
  converted: boolean;
  /** True when at least one row with money is in `sums` (false: every amount was left out, the sums mean nothing). */
  included: boolean;
}

/** An ISO 4217-shaped code; anything else (the COD board's "—" bucket) is "no currency", not a missing rate. */
export const isCurrencyCode = (currency: string) => /^[A-Z]{3}$/.test(code(currency));

/**
 * Sums per-currency totals (e.g. the COD board's Totals rows) into EUR, column by column. Rows whose money columns
 * are all zero never count as missing. A row without a currency code (the "—" bucket) is never a missing currency:
 * its money is left out and flagged with `noCurrency`.
 */
export function eurTotals<K extends string>(
  rows: readonly ({ currency: string; count?: number } & Record<K, number>)[],
  keys: readonly K[],
  rates: FxRates,
  on?: Date | string,
): EurTotals<K> {
  const cents = Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
  const missing = new Set<string>();
  let count = 0;
  let convertedCount = 0;
  let noCurrency = false;
  let included = false;
  let rateDate: string | null = null;
  let converted = false;
  for (const row of rows) {
    const n = row.count ?? 0;
    count += n;
    if (keys.every((k) => !row[k])) {
      convertedCount += n;
      continue;
    }
    const c = code(row.currency);
    if (!isCurrencyCode(c)) {
      noCurrency = true;
      continue;
    }
    const parts = keys.map((k) => [k, toEur(row[k], c, rates, on)] as const);
    const first = parts[0]?.[1];
    if (!first || !first.ok) {
      missing.add(c);
      continue;
    }
    convertedCount += n;
    included = true;
    for (const [k, v] of parts) if (v.ok) cents[k] += Math.round(v.eur * 100);
    if (c !== "EUR") converted = true;
    if (first.rateDate && (!rateDate || first.rateDate < rateDate)) rateDate = first.rateDate;
  }
  const sums = Object.fromEntries(keys.map((k) => [k, cents[k] / 100])) as Record<K, number>;
  return {
    sums,
    count,
    convertedCount,
    missing: [...missing].sort(),
    noCurrency,
    rateDate,
    converted,
    included,
  };
}
