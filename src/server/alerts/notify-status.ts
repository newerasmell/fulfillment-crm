import { DomainError } from "@/server/accounts";
import { accountDb } from "@/server/db/client";
import { redactBotToken } from "./notify";
import { SYNC_STALE_KIND } from "@/server/ops/kinds";

/**
 * What "Системни задачи" shows about self-healing layer 1 (owner 2026-12-04): whether phone/email notifications
 * actually go out (read from what the worker recorded — the web service may not even have the worker's env), and
 * which warehouse syncs the watchdog currently reports as stopped.
 */

export const NOTIFY_CHANNELS = ["telegram", "email"] as const;
export const NOTIFY_TEST_KIND = "notify.test";

export interface ChannelStatus {
  channel: (typeof NOTIFY_CHANNELS)[number];
  lastSentAt: Date | null;
  lastFailedAt: Date | null;
  lastError: string | null;
}

export async function notificationStatus(accountId: string): Promise<ChannelStatus[]> {
  const db = accountDb(accountId);
  return Promise.all(
    NOTIFY_CHANNELS.map(async (channel) => {
      const [sent, failed] = await Promise.all([
        db.alertNotification.findFirst({
          where: { channel, status: "SENT" },
          orderBy: { sentAt: "desc" },
          select: { sentAt: true },
        }),
        db.alertNotification.findFirst({
          where: { channel, status: "FAILED" },
          orderBy: { createdAt: "desc" },
          select: { createdAt: true, error: true },
        }),
      ]);
      // A failure older than the last success is history, not the current state.
      const current = failed && (!sent?.sentAt || failed.createdAt > sent.sentAt) ? failed : null;
      return {
        channel,
        lastSentAt: sent?.sentAt ?? null,
        lastFailedAt: current?.createdAt ?? null,
        lastError: current?.error ? redactBotToken(current.error) : null,
      };
    }),
  );
}

/** Open "sync stopped" alerts of this account (the watchdog raises and closes them). */
export function openSyncAlerts(accountId: string) {
  return accountDb(accountId).alert.findMany({
    where: { kind: SYNC_STALE_KIND, status: { not: "RESOLVED" } },
    orderBy: { createdAt: "desc" },
    select: { id: true, title: true, createdAt: true },
    take: 20,
  });
}

/**
 * A CRITICAL test alert: the worker's next alerts sweep (≤10 min) sends it on every configured channel. An earlier
 * open test alert is closed first, so each click produces a new message.
 */
export async function createTestNotification(accountId: string, userId: string, now: Date = new Date()) {
  const db = accountDb(accountId);
  // One per minute: every test is a real message in the shared chat.
  const last = await db.alert.findFirst({
    where: { kind: NOTIFY_TEST_KIND, createdAt: { gte: new Date(now.getTime() - 60_000) } },
    select: { id: true },
  });
  if (last) throw new DomainError("too_soon");
  const open = await db.alert.findMany({
    where: { kind: NOTIFY_TEST_KIND, status: { not: "RESOLVED" } },
    select: { id: true },
  });
  for (const a of open) {
    const res = await db.alert.updateMany({
      where: { id: a.id, status: { not: "RESOLVED" } },
      data: { status: "RESOLVED", resolvedAt: now },
    });
    if (res.count === 1)
      await db.alertNote.create({
        data: { accountId, alertId: a.id, userId, action: "auto_resolve", note: "replaced by a new test" },
      });
  }
  return db.alert.create({
    data: {
      accountId,
      createdAt: now,
      kind: NOTIFY_TEST_KIND,
      severity: "CRITICAL",
      title: "Пробно известие от CRM — каналът работи. Можете да затворите този сигнал.",
    },
    select: { id: true },
  });
}
