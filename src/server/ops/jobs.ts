import type { PgBoss } from "pg-boss";
import { logger } from "@/lib/logger";
import { dispatchNotifications, providersFromEnv } from "@/server/alerts/notify";
import { enqueueEu } from "@/server/eushipments/jobs";
import { enqueueFhb } from "@/server/fhb/jobs";
import { QUEUES } from "@/server/jobs/queues";
import { runSyncWatchdog } from "./sync-watchdog";

const EU_SEND = {
  products: enqueueEu.syncProducts,
  stock: enqueueEu.syncStock,
  orders: enqueueEu.pollOrders,
  bookings: enqueueEu.pollBookings,
} as const;

export async function registerOpsWorkers(boss: PgBoss, opts: { pollingIntervalSeconds: number }) {
  await boss.work(QUEUES.opsSyncWatchdog.name, opts, async () => {
    const r = await runSyncWatchdog({
      fhb: (d) => enqueueFhb.sync(boss, d),
      eu: (kind, d) => EU_SEND[kind](boss, d),
      euTest: (d) => enqueueEu.testConnection(boss, d),
    });
    // A new CRITICAL goes to the phone now, not at the next alerts sweep.
    const n = r.raised ? await dispatchNotifications(providersFromEnv()) : null;
    if (r.stale || r.resolved) logger.info({ ...r, sent: n?.sent ?? 0 }, "sync watchdog");
  });
}
