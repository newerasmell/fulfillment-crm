import { logger } from "@/lib/logger";
import { raiseAlert } from "@/server/api-watcher/safety";
import { accountDb, systemDb } from "@/server/db/client";

/**
 * Health of the ECB rates sync, the same way the API watcher tracks its sources (docs/wave-1-notes.md): consecutive
 * failures are counted in the global ApiWatchSource row `ECB_FX` (not one of the watcher screen's sources, so it is
 * not listed there), and a WARNING goes to every account (group) when the newest stored rate is more than
 * STALE_WORKING_DAYS working days old or FAILURE_ALERT_AFTER runs in a row failed — at most one new alert per 24 h
 * per account; while one is open it is updated in place when the reason changes. The ECB rates are global, so every
 * group is told. Only short reason codes are stored and shown (never a raw error message).
 */

export const ECB_SOURCE_ID = "ECB_FX";
export const FX_ALERT_KIND = "fx.ecb_stale";
/** Two runs a day (16:31 and 18:31 Berlin): 4 failures in a row ≈ two days without a successful fetch. */
export const FAILURE_ALERT_AFTER = 4;
/** The ECB publishes on TARGET working days; more than 3 weekdays without a newer rate means something is wrong. */
export const STALE_WORKING_DAYS = 3;
const DAY = 86_400_000;

const utcDay = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());

/** Weekdays strictly after `newest` and strictly before `now`'s date (today's rate may not be published yet). */
export function workingDaysSince(newest: Date, now: Date): number {
  let n = 0;
  for (let t = utcDay(newest) + DAY; t < utcDay(now); t += DAY) {
    const wd = new Date(t).getUTCDay();
    if (wd !== 0 && wd !== 6) n++;
  }
  return n;
}

/** Stored failure reasons are short codes only (src/server/fx/ecb.ts EcbErrorCode); anything else becomes "error". */
const REASON = /^(timeout|HTTP \d{3}|network|too_large|unexpected_shape|error)$/;
export const reasonCode = (error: string) => (REASON.test(error) ? error : "error");

export async function recordEcbRun(run: { ok: true } | { ok: false; error: string }, now: Date) {
  const db = systemDb();
  const reason = run.ok ? null : reasonCode(run.error);
  const row = await db.apiWatchSource.upsert({
    where: { id: ECB_SOURCE_ID },
    create: run.ok
      ? { id: ECB_SOURCE_ID, lastCheckedAt: now, lastOkAt: now, failures: 0 }
      : { id: ECB_SOURCE_ID, lastCheckedAt: now, lastError: reason, failures: 1 },
    update: run.ok
      ? { lastCheckedAt: now, lastOkAt: now, lastError: null, failures: 0 }
      : { lastCheckedAt: now, lastError: reason, failures: { increment: 1 } },
  });
  const newest = await db.fxRate.findFirst({ orderBy: { date: "desc" }, select: { date: true } });
  const staleDays = newest ? workingDaysSince(newest.date, now) : null;
  const stale = staleDays !== null && staleDays > STALE_WORKING_DAYS;
  const failing = row.failures >= FAILURE_ALERT_AFTER;
  if (!stale && !failing) return { alerted: 0, failures: row.failures, staleDays };
  const newestText = newest ? newest.date.toISOString().slice(0, 10) : "none";
  // The title names the reason only (stale since …, or the failure code), so it changes exactly when the reason does;
  // the counts that change on every run are in the body.
  const alerted = await alertEveryAccount(now, {
    kind: FX_ALERT_KIND,
    severity: "WARNING",
    title: stale
      ? `ECB exchange rates are stale: newest rate ${newestText}`
      : `ECB exchange rates could not be fetched (${row.lastError ?? "error"})`,
    body:
      `The EUR totals on Наложен платеж use the newest stored ECB rate (${newestText}, ` +
      `${staleDays ?? "?"} working days old). ` +
      `Last error: ${row.lastError ?? "none"}. Failures in a row: ${row.failures}. ` +
      "Source: https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml (queue fx.ecbRates).",
    entityType: "ApiWatchSource",
    entityId: ECB_SOURCE_ID,
  });
  if (alerted) logger.warn({ alerted, failures: row.failures, staleDays }, "ecb rates alert raised");
  return { alerted, failures: row.failures, staleDays };
}

/**
 * Per account (group): an open alert of this kind is updated in place when its reason (title) changed, else left
 * alone; without an open one, a new alert is created unless one was created in the last 24 h.
 */
async function alertEveryAccount(now: Date, a: Parameters<typeof raiseAlert>[1]) {
  const since = new Date(now.getTime() - DAY);
  const accounts = await systemDb().account.findMany({ select: { id: true } });
  let changed = 0;
  for (const { id } of accounts) {
    const db = accountDb(id);
    const where = { kind: a.kind, entityType: a.entityType, entityId: a.entityId };
    const open = await db.alert.findFirst({
      where: { ...where, status: { not: "RESOLVED" } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, title: true },
    });
    if (open) {
      if (open.title === a.title) continue;
      await db.alert.update({
        where: { id: open.id },
        data: { title: a.title.slice(0, 300), body: a.body?.slice(0, 20_000) ?? null },
      });
      changed++;
      continue;
    }
    const recent = await db.alert.findFirst({
      where: { ...where, createdAt: { gte: since } },
      select: { id: true },
    });
    if (recent) continue;
    if (await raiseAlert(id, a)) changed++;
  }
  return changed;
}
