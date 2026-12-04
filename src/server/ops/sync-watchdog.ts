import { logger } from "@/lib/logger";
import { scrubText } from "@/lib/scrub";
import { accountDb, systemDb, withAccountTransaction } from "@/server/db/client";
import { EuVendorIds } from "@/server/eushipments/connection";
import type { FhbSyncJob } from "@/server/fhb/jobs";
import { QUEUES } from "@/server/jobs/queues";
import { SYNC_STALE_KIND } from "./kinds";

export { SYNC_STALE_KIND };

/**
 * Sync watchdog (self-healing layer 1, owner 2026-12-04: a stopped warehouse sync went unnoticed for days).
 * Every 15 min, for every enabled warehouse connection with credentials:
 *  - a periodic read sync with no success for STALE_MS (2 h) is "stale" and is queued again (GET/list only —
 *    never a vendor write), unless it ran in the last 30 min or fails on its credentials;
 *  - one that is still stale at ALERT_MS (2.5 h, i.e. after the re-queues had their chance) raises ONE CRITICAL
 *    alert per connection naming the syncs, since when, and the error CODE only (the title reaches Telegram /
 *    email; details stay in the body); the worker sends it right away (dispatchNotifications);
 *  - the open alert follows the outage: its text is updated every pass; a sync that stops later replaces it with
 *    a new alert (notified again); once every sync is fresh it resolves itself (auto_resolve note), and one that
 *    breaks again within an hour reopens instead of paging again;
 *  - a person who resolves the alert silences those syncs until they recover ("Потвърди" silences it as well).
 * Stuck pg-boss jobs need nothing here: the worker's supervisor fails an ACTIVE job after its expireInSeconds
 * (≤ 1 h for every sync queue), well before STALE_MS. Known gap: the watchdog runs in the worker, so a worker that
 * is down entirely is not reported by it.
 */

export const STALE_MS = 2 * 3600_000;
export const ALERT_MS = 2.5 * 3600_000;
const RECENT_RUN_MS = 30 * 60_000;
const REOPEN_MS = 3600_000;
/** After a worker (re)start the periodic syncs need a moment to catch up before anything pages. */
export const WARMUP_MS = 45 * 60_000;

/** FHB resources refreshed by fhb.reconcile every 30 min (carriers are daily, not watched). */
export const FHB_WATCHED = ["products", "stock", "movements", "orders", "rma", "returns", "cod"] as const;

/** euShipments kinds refreshed by eushipments.tick every 15 min, with the queue that runs each. */
export const EU_WATCHED = {
  products: QUEUES.eushipmentsSyncProducts.name,
  stock: QUEUES.eushipmentsSyncStock.name,
  orders: QUEUES.eushipmentsPollOrders.name,
  bookings: QUEUES.eushipmentsPollBookings.name,
} as const;

/** Bulgarian names for the alert (decision 2026-12-04: the owner reads these on the phone, in Bulgarian). */
const LABEL: Record<string, string> = {
  products: "продукти",
  stock: "наличности",
  movements: "движения",
  orders: "поръчки",
  rma: "RMA",
  returns: "връщания",
  cod: "наложени платежи",
  bookings: "заявки",
};

export interface SyncRow {
  resource: string;
  lastOkAt: Date | null;
  lastRunAt: Date | null;
  lastError: string | null;
}

export interface StaleSync extends SyncRow {
  /** Since when it has not succeeded (lastOkAt, or the connection's creation when it never has). */
  since: Date;
}

/** Watched resources with no success for longer than `afterMs` (a missing state row counts from `createdAt`). */
export function staleSyncs(
  watched: readonly string[],
  rows: readonly SyncRow[],
  createdAt: Date,
  now: Date,
  afterMs: number = STALE_MS,
): StaleSync[] {
  const out: StaleSync[] = [];
  for (const resource of watched) {
    const row = rows.find((r) => r.resource === resource) ?? {
      resource,
      lastOkAt: null,
      lastRunAt: null,
      lastError: null,
    };
    const since = row.lastOkAt ?? createdAt;
    if (now.getTime() - since.getTime() > afterMs) out.push({ ...row, since });
  }
  return out;
}

const CODE = /^[A-Za-z_][A-Za-z0-9_]*(?::[A-Za-z0-9_]+)*$/;

/**
 * The machine code of a recorded error ("db_error:P2028:Order", "auth_failed", "connection:unauthorized"), never
 * the vendor's free text: the title goes to Telegram / email and must not carry customer data.
 */
export function errorCode(error: string | null): string | null {
  if (!error) return null;
  const tokens = error.trim().split(/:\s+|\s+/);
  const first = (tokens[0] ?? "").replace(/:$/, "");
  if (!CODE.test(first)) return "грешка";
  if (first === "connection") {
    const second = (tokens[1] ?? "").replace(/:$/, "");
    return CODE.test(second) ? `connection:${second}` : "connection";
  }
  return first;
}

const stamp = (d: Date | null) => (d ? d.toISOString().replace("T", " ").slice(0, 16) + " UTC" : "никога");

export function staleTitle(connectionName: string, stale: readonly StaleSync[], now: Date): string {
  const names = stale.map((s) => LABEL[s.resource] ?? s.resource).join(", ");
  const ok = stale.filter((s) => s.lastOkAt).map((s) => s.lastOkAt!.getTime());
  const when = ok.length
    ? `от ${Math.max(1, Math.floor((now.getTime() - Math.min(...ok)) / 3600_000))} ч.`
    : "— никога не е минала успешно";
  const code = errorCode(stale.find((s) => s.lastError)?.lastError ?? null);
  return `${connectionName}: синхронизацията е спряла (${names}) ${when}${code ? ` · ${code}` : ""}`;
}

const RESOURCES_PREFIX = "resources: ";
const FRESH_NOTE = "every sync is fresh again";

function staleBody(stale: readonly StaleSync[]): string {
  const lines = stale.map(
    (s) =>
      `• ${LABEL[s.resource] ?? s.resource} (${s.resource}): последно успешно ${stamp(s.lastOkAt)}, ` +
      `последен опит ${stamp(s.lastRunAt)}${s.lastError ? `, грешка: ${scrubText(s.lastError).slice(0, 300)}` : ""}`,
  );
  return [
    // First line: which syncs this alert is about (read back by the watchdog; keep it first).
    `${RESOURCES_PREFIX}${stale.map((s) => s.resource).join(",")}`,
    ...lines,
    "",
    "Пазачът пуска тези синхронизации наново на всеки 15 мин. (само четене от склада).",
    "„Последен опит“ отдавна → задачата не тръгва (опашка/worker); пресен опит с грешка → вижте грешката и " +
      "„Системни задачи“. Сигналът се затваря сам, когато всичко се синхронизира.",
  ].join("\n");
}

function resourcesOf(body: string | null): Set<string> {
  const first = (body ?? "").split("\n")[0] ?? "";
  return new Set(first.startsWith(RESOURCES_PREFIX) ? first.slice(RESOURCES_PREFIX.length).split(",") : []);
}

const connectionAlert = (connectionId: string) => ({
  kind: SYNC_STALE_KIND,
  entityType: "FulfillmentConnection",
  entityId: connectionId,
});

async function autoResolve(accountId: string, alertId: string, now: Date, note: string): Promise<boolean> {
  return withAccountTransaction(accountId, async (tx) => {
    const res = await tx.alert.updateMany({
      where: { id: alertId, status: { not: "RESOLVED" } },
      data: { status: "RESOLVED", resolvedAt: now },
    });
    if (res.count !== 1) return false;
    // Same timestamp as resolvedAt: "who closed it last" compares the two (lastClosedByWatchdog).
    await tx.alertNote.create({ data: { accountId, alertId, action: "auto_resolve", note, createdAt: now } });
    return true;
  });
}

async function resolveFresh(accountId: string, connectionId: string, now: Date): Promise<number> {
  const open = await accountDb(accountId).alert.findMany({
    where: { ...connectionAlert(connectionId), status: { not: "RESOLVED" } },
    select: { id: true },
  });
  let n = 0;
  for (const a of open) if (await autoResolve(accountId, a.id, now, FRESH_NOTE)) n++;
  return n;
}

/**
 * Raises, updates, replaces or reopens the connection's alert for `stale` (all past ALERT_MS). Returns "raised"
 * when a NEW alert was created (it will be notified).
 */
async function upsertAlert(
  accountId: string,
  connectionId: string,
  connectionName: string,
  stale: StaleSync[],
  now: Date,
): Promise<"raised" | "updated" | "silenced"> {
  const db = accountDb(accountId);
  const where = connectionAlert(connectionId);
  const text = () => ({
    title: staleTitle(connectionName, stale, now).slice(0, 300),
    body: staleBody(stale),
  });

  const open = await db.alert.findFirst({
    where: { ...where, status: { not: "RESOLVED" } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, body: true },
  });
  if (open) {
    const known = resourcesOf(open.body);
    if (stale.every((s) => known.has(s.resource))) {
      // Same outage (or part of it recovered): keep the alert, keep its status (an acknowledged one stays so).
      await db.alert.update({ where: { id: open.id }, data: text() });
      return "updated";
    }
    // Another sync stopped as well: a new alert, so the phone hears about it.
    await autoResolve(accountId, open.id, now, "superseded: another sync stopped");
  } else {
    const closed = await db.alert.findMany({
      where: { ...where, status: "RESOLVED" },
      orderBy: { resolvedAt: "desc" },
      select: {
        id: true,
        body: true,
        resolvedAt: true,
        notes: { where: { action: "auto_resolve" }, select: { note: true, createdAt: true } },
      },
      take: 20,
    });
    // The note of the LAST closing (an alert can be reopened and closed again, by the watchdog or a person).
    const lastAuto = (a: (typeof closed)[number]) =>
      a.notes.find((n) => !!a.resolvedAt && n.createdAt.getTime() >= a.resolvedAt.getTime());
    // Closed by a person during this outage: those syncs stay silent until they recover.
    const silenced = (s: StaleSync) =>
      closed.some(
        (a) => a.resolvedAt && a.resolvedAt >= s.since && !lastAuto(a) && resourcesOf(a.body).has(s.resource),
      );
    if (stale.every(silenced)) return "silenced";
    // It broke again shortly after recovering by itself: reopen that alert instead of paging again.
    const recent = closed.find(
      (a) =>
        a.resolvedAt &&
        now.getTime() - a.resolvedAt.getTime() < REOPEN_MS &&
        lastAuto(a)?.note === FRESH_NOTE,
    );
    if (
      recent &&
      closed[0]?.id === recent.id &&
      stale.every((s) => resourcesOf(recent.body).has(s.resource))
    ) {
      await db.alert.update({
        where: { id: recent.id },
        data: { ...text(), status: "OPEN", resolvedAt: null },
      });
      return "updated";
    }
  }
  await db.alert.create({ data: { accountId, ...where, severity: "CRITICAL", ...text() } });
  return "raised";
}

export interface WatchdogResult {
  connections: number;
  stale: number;
  raised: number;
  resolved: number;
  requeued: number;
}

type Conn = { accountId: string; connectionId: string };

/**
 * One watchdog pass. `send` queues a read sync (FHB resource or euShipments kind) for a connection and returns the
 * job id (null when the stately queue already holds one); a parameter, so tests never start a vendor call.
 */
export async function runSyncWatchdog(
  send: {
    fhb: (d: FhbSyncJob) => Promise<string | null>;
    eu: (kind: keyof typeof EU_WATCHED, d: Conn) => Promise<string | null>;
    euTest: (d: Conn) => Promise<string | null>;
  },
  now: Date = new Date(),
  opts: {
    /** Limit the pass to one account (tests; the worker watches every account). */
    accountId?: string;
    /** When the worker started; nothing pages during WARMUP_MS after a (re)start. */
    workerStartedAt?: Date;
  } = {},
): Promise<WatchdogResult> {
  const r: WatchdogResult = { connections: 0, stale: 0, raised: 0, resolved: 0, requeued: 0 };
  const watchedIds = new Set<string>();
  const startedAt = opts.workerStartedAt ?? new Date(Date.now() - process.uptime() * 1000);
  const warmingUp = now.getTime() - startedAt.getTime() < WARMUP_MS;
  const ranRecently = (s: SyncRow) => !!s.lastRunAt && now.getTime() - s.lastRunAt.getTime() < RECENT_RUN_MS;
  const requeue = async (id: Promise<string | null>) => {
    if (await id) r.requeued++;
  };

  const conns = await systemDb().fulfillmentConnection.findMany({
    where: {
      ...(opts.accountId ? { accountId: opts.accountId } : {}),
      type: { in: ["FHB_V3", "EUSHIPMENTS"] },
      enabled: true,
      credentialId: { not: null },
    },
    select: {
      id: true,
      accountId: true,
      name: true,
      type: true,
      createdAt: true,
      vendorIds: true,
      fhbSyncStates: { select: { resource: true, lastOkAt: true, lastRunAt: true, lastError: true } },
      eushipmentsSyncs: { select: { kind: true, lastOkAt: true, lastStartedAt: true, lastError: true } },
    },
    orderBy: { id: "asc" },
  });

  for (const c of conns) {
    watchedIds.add(c.id); // also on an error below: its open alert must not be closed as an orphan
    try {
      let stale: StaleSync[];
      const d = { accountId: c.accountId, connectionId: c.id };
      if (c.type === "FHB_V3") {
        stale = staleSyncs(FHB_WATCHED, c.fhbSyncStates, c.createdAt, now);
        for (const s of stale) {
          // Wrong credentials fail every run: re-queuing only adds failed logins (fhb.reconcile still retries).
          if (ranRecently(s) || s.lastError?.startsWith("auth_failed")) continue;
          await requeue(send.fhb({ ...d, resource: s.resource as FhbSyncJob["resource"] }));
        }
      } else {
        const test = c.eushipmentsSyncs.find((s) => s.kind === "connection");
        const everPolled = c.eushipmentsSyncs.some((s) => s.kind !== "connection" && s.lastOkAt);
        // A connection that never worked (no vendor ids, never tested or polled) is not watched: an alarm would
        // only be noise during setup. One that worked once stays watched (e.g. after a bad token was pasted).
        if (!EuVendorIds.safeParse(c.vendorIds).success || (!test?.lastOkAt && !everPolled)) {
          watchedIds.delete(c.id);
          continue;
        }
        const testError = test?.lastError ?? (test?.lastOkAt ? null : "not_tested");
        // A failing connection test stops every poll (usableEuConnections). Re-test (one GET) every 30 min, so a
        // single bad answer does not stop polling until the daily test.
        if (
          testError &&
          (!test?.lastStartedAt || now.getTime() - test.lastStartedAt.getTime() > RECENT_RUN_MS)
        )
          await requeue(send.euTest(d));
        const rows: SyncRow[] = c.eushipmentsSyncs.map((s) => ({
          resource: s.kind,
          lastOkAt: s.lastOkAt,
          lastRunAt: s.lastStartedAt,
          lastError: s.lastError,
        }));
        stale = staleSyncs(Object.keys(EU_WATCHED), rows, c.createdAt, now).map((s) => ({
          ...s,
          lastError: s.lastError ?? (testError ? `connection: ${testError}` : null),
        }));
        if (!testError)
          for (const s of stale)
            if (!ranRecently(s)) await requeue(send.eu(s.resource as keyof typeof EU_WATCHED, d));
      }
      r.connections++;
      r.stale += stale.length;

      if (stale.length === 0) {
        r.resolved += await resolveFresh(c.accountId, c.id, now);
        continue;
      }
      // Page only for syncs the re-queues could not fix (ALERT_MS), and not right after a worker restart.
      const alertable = stale.filter((s) => now.getTime() - s.since.getTime() > ALERT_MS);
      if (!alertable.length || warmingUp) continue;
      if ((await upsertAlert(c.accountId, c.id, c.name, alertable, now)) === "raised") r.raised++;
    } catch (err) {
      // One broken connection never stops the watchdog for the others.
      logger.error(
        { connectionId: c.id, err: scrubText(String((err as Error)?.message ?? err)) },
        "watchdog failed",
      );
    }
  }

  // Alerts of connections no longer watched (disabled, credentials removed, deleted) close themselves.
  const orphans = await systemDb().alert.findMany({
    where: {
      ...(opts.accountId ? { accountId: opts.accountId } : {}),
      kind: SYNC_STALE_KIND,
      status: { not: "RESOLVED" },
    },
    select: { accountId: true, entityId: true },
  });
  for (const o of orphans) {
    if (o.entityId && !watchedIds.has(o.entityId))
      r.resolved += await resolveFresh(o.accountId, o.entityId, now);
  }
  return r;
}
