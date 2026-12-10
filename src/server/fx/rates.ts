import { logger } from "@/lib/logger";
import { systemDb } from "@/server/db/client";
import { EMPTY_FX_RATES, fxRatesFrom, type FxRates } from "./convert";

/**
 * Reading the stored ECB rates. FxRate is global reference data (no accountId, no RLS), so it is read with systemDb()
 * like the other global tables; nothing account-specific is read here, so calling it from an account's page is safe.
 * Never throws: without rates the callers show "no rate" for the currencies concerned.
 */

/** Days before the newest reference date still searched for a currency missing on that date. */
const LATEST_WINDOW_DAYS = 31;

/** The latest stored rate of every currency (for the totals). */
export async function loadLatestFxRates(): Promise<FxRates> {
  try {
    const db = systemDb();
    const newest = await db.fxRate.findFirst({ orderBy: { date: "desc" }, select: { date: true } });
    if (!newest) return EMPTY_FX_RATES;
    const since = new Date(newest.date.getTime() - LATEST_WINDOW_DAYS * 86_400_000);
    const rows = await db.fxRate.findMany({
      where: { date: { gte: since } },
      select: { date: true, currency: true, perEur: true },
    });
    return fxRatesFrom(rows);
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "fx rates could not be read");
    return EMPTY_FX_RATES;
  }
}

/** Every stored rate in [from, to] plus the last one before `from` per currency (for per-date conversion). */
export async function loadFxRates(range: { from: Date; to: Date }): Promise<FxRates> {
  try {
    const db = systemDb();
    const lookback = new Date(range.from.getTime() - LATEST_WINDOW_DAYS * 86_400_000);
    const rows = await db.fxRate.findMany({
      where: { date: { gte: lookback, lte: range.to } },
      select: { date: true, currency: true, perEur: true },
    });
    return fxRatesFrom(rows);
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "fx rates could not be read");
    return EMPTY_FX_RATES;
  }
}
