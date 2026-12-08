"use server";

import { revalidatePath } from "next/cache";
import { DomainError } from "@/server/accounts";
import { recordAudit } from "@/server/audit";
import { can } from "@/server/auth/rbac";
import { requireAccountContext } from "@/server/auth/session";
import { webBoss } from "@/server/jobs/boss";
import { redriveDeadLetter } from "@/server/jobs/dead-letters";
import { createTestNotification } from "@/server/alerts/notify-status";

export async function redriveAction(jobId: string) {
  const ctx = await requireAccountContext();
  if (!can(ctx.role, "jobs.admin")) return;
  if (await redriveDeadLetter(await webBoss(), ctx.accountId, jobId)) {
    await recordAudit({
      accountId: ctx.accountId,
      userId: ctx.user.id,
      action: "jobs.redrive",
      entityType: "Job",
      entityId: jobId,
    });
  }
  revalidatePath("/settings/jobs");
}

/** "Изпрати пробно известие": a CRITICAL test alert the worker sends to Telegram / email within 10 min. */
export async function testNotificationAction() {
  const ctx = await requireAccountContext();
  if (!can(ctx.role, "jobs.admin")) return;
  let a;
  try {
    a = await createTestNotification(ctx.accountId, ctx.user.id);
  } catch (err) {
    if (err instanceof DomainError) return; // too_soon: the previous test is still on its way
    throw err;
  }
  await recordAudit({
    accountId: ctx.accountId,
    userId: ctx.user.id,
    action: "alerts.test_notification",
    entityType: "Alert",
    entityId: a.id,
    ip: ctx.ip,
    userAgent: ctx.userAgent,
  });
  revalidatePath("/settings/jobs");
}
