import { z } from "zod";
import type { LiveMode, OutboundStatus, Prisma } from "@/generated/prisma/client";
import type { Actor } from "@/server/accounts";
import { DomainError } from "@/server/accounts";
import { recordAudit } from "@/server/audit";
import { assertCan } from "@/server/auth/rbac";
import {
  accountDb,
  isUniqueViolation,
  systemDb,
  withAccountTransaction,
  withSystemTransaction,
} from "@/server/db/client";
import { logger } from "@/lib/logger";
import { paymentUnclear } from "@/server/checks/order-checks";
import { transition } from "@/server/pipeline";
import { shopifyPaymentOf } from "@/server/shopify/payment-facts";
import { scrubText } from "@/lib/scrub";
import { evaluateGate, isRaise } from "./gate";
import { NotSentError, type OutboundCall, type OutboundTransport, type TransportResolver } from "./transport";

/**
 * Outbox: every vendor write is a row in OutboundRequest, created idempotently and sent by the worker.
 * Duplicate-shipment safety (CLAUDE.md):
 *  - (connectionId, idempotencyKey) is unique, so the same write cannot be queued twice;
 *  - a request is claimed under a row lock and marked SENDING before the call, so a crash mid-call leaves
 *    evidence instead of a silent retry;
 *  - an unknown outcome (timeout/5xx) is resolved by reading back at the vendor before any retry, and
 *    becomes UNCERTAIN + an operator task when no read-back exists. UNCERTAIN is never retried automatically (an OWNER/ADMIN may
 *    ask for a lookup at the warehouse: recheck.ts).
 * Transports must time out well below STALE_SENDING_MS.
 */

export const MAX_ATTEMPTS = 5;
export const STALE_SENDING_MS = 10 * 60_000;
/** lastError of a request whose worker stopped inside the vendor call (deploy / restart): outcome unknown. */
export const WORKER_STOPPED = "worker stopped during the vendor call";
/** Inside lastError of a request left UNCERTAIN because its read-back could not decide (`<send error>; read-back failed: …`). */
export const READBACK_FAILED = "; read-back failed: ";
const backoffMs = (attempt: number) => Math.min(60 * 60_000, 30_000 * 2 ** Math.max(0, attempt - 1));

/** Statuses the sender may (re)evaluate. Everything else is terminal or in flight. */
const PROCESSABLE = new Set<OutboundStatus>(["PENDING", "PAUSED", "AWAITING_CONFIRMATION"]);
/** An existing row in one of these states may be re-armed by a new enqueue (nothing was created at the vendor). */
const REARMABLE = new Set<OutboundStatus>(["DRY_RUN_RECORDED", "REFUSED", "FAILED"]);

export const globalOutboxPaused = () => process.env.OUTBOX_PAUSED === "1";

export interface EnqueueInput {
  accountId: string;
  connectionId: string;
  operation: string;
  idempotencyKey: string;
  payload: Prisma.InputJsonValue;
  fulfillmentId?: string | null;
  createdById?: string | null;
}

/**
 * Queues a vendor write inside the caller's account transaction (so it commits together with the state
 * change that caused it). Returns the existing request when the same key was queued before.
 * A concurrent enqueue of the same key fails with a unique violation (P2002): retry the transaction.
 */
export async function enqueueOutboundInTx(tx: Prisma.TransactionClient, input: EnqueueInput) {
  const existing = await tx.outboundRequest.findUnique({
    where: {
      connectionId_idempotencyKey: { connectionId: input.connectionId, idempotencyKey: input.idempotencyKey },
    },
  });
  if (existing && !REARMABLE.has(existing.status)) return { request: existing, created: false };
  if (existing) {
    // Conditional on the status AT WRITE TIME: Postgres re-checks the WHERE on the latest row version, so if
    // a concurrent re-arm already moved the row on (and the sender may be sending it), this updates nothing.
    const rearmed = await tx.outboundRequest.updateMany({
      where: { id: existing.id, status: { in: [...REARMABLE] } },
      data: {
        payload: input.payload,
        status: "PENDING",
        attempts: 0,
        evaluatedMode: null,
        lastError: null,
        lastResponse: undefined,
        lockedAt: null,
        nextAttemptAt: null,
        confirmedAt: null,
        confirmedById: null,
        createdById: input.createdById ?? existing.createdById,
      },
    });
    const request = await tx.outboundRequest.findUniqueOrThrow({ where: { id: existing.id } });
    return { request, created: rearmed.count === 1 };
  }
  const request = await tx.outboundRequest.create({
    data: {
      accountId: input.accountId,
      connectionId: input.connectionId,
      operation: input.operation,
      idempotencyKey: input.idempotencyKey,
      payload: input.payload,
      fulfillmentId: input.fulfillmentId ?? null,
      createdById: input.createdById ?? null,
    },
  });
  return { request, created: true };
}

/** Standalone, idempotent enqueue: a lost race on the unique key is retried once and finds the winner. */
export async function enqueueOutbound(input: EnqueueInput) {
  try {
    return await withAccountTransaction(input.accountId, (tx) => enqueueOutboundInTx(tx, input));
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    return withAccountTransaction(input.accountId, (tx) => enqueueOutboundInTx(tx, input));
  }
}

const startOfUtcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

type Plan =
  | { kind: "skip" }
  | { kind: "done"; status: OutboundStatus }
  | {
      kind: "send";
      accountId: string;
      createdById: string | null;
      confirmedById: string | null;
      mode: LiveMode;
      attempts: number;
      transport: OutboundTransport;
      call: OutboundCall;
    };

async function createUncertainTask(accountId: string, requestId: string, operation: string, detail: string) {
  await systemDb().alert.create({
    data: {
      accountId,
      kind: "outbox_uncertain",
      isTask: true,
      severity: "CRITICAL",
      title: `Unknown result of ${operation} — check at the warehouse before doing anything`,
      body: detail.slice(0, 2000),
      entityType: "OutboundRequest",
      entityId: requestId,
    },
  });
}

/** Resolves the open "unknown result" tasks of one request (scoped by account), with a note. */
export async function resolveUncertainTasks(
  accountId: string,
  requestId: string,
  note: string,
  now = new Date(),
) {
  const db = systemDb();
  const open = await db.alert.findMany({
    where: {
      accountId,
      entityType: "OutboundRequest",
      entityId: requestId,
      kind: "outbox_uncertain",
      status: { not: "RESOLVED" },
    },
    select: { id: true },
  });
  for (const a of open) {
    const moved = await db.alert.updateMany({
      where: { id: a.id, accountId, status: { not: "RESOLVED" } },
      data: { status: "RESOLVED", resolvedAt: now },
    });
    if (moved.count === 1)
      await db.alertNote.create({ data: { accountId, alertId: a.id, action: "auto_resolve", note } });
  }
}

/** Create-order operations that hand a shipment (and its COD) to a warehouse. */
const CREATE_ORDER_OPS = new Set(["fhb.order.create", "eushipments.createOrder"]);

async function createOrderPaymentUnclear(
  tx: Prisma.TransactionClient,
  req: { accountId: string; operation: string; fulfillmentId: string | null },
) {
  if (!CREATE_ORDER_OPS.has(req.operation) || !req.fulfillmentId) return null;
  const f = await tx.fulfillment.findFirst({
    where: { id: req.fulfillmentId, accountId: req.accountId },
    select: {
      order: {
        select: {
          source: true,
          paymentMethod: true,
          currency: true,
          raw: true,
          codOverride: { select: { id: true } },
        },
      },
    },
  });
  // A person's manual COD (OrderCodOverride) decides the payment instead of Shopify's facts.
  if (!f || f.order.source !== "SHOPIFY" || f.order.codOverride) return null;
  return paymentUnclear({
    paymentMethod: f.order.paymentMethod,
    currency: f.order.currency,
    shopifyPayment: shopifyPaymentOf(f.order.raw),
  });
}

async function failUnclearPayment(
  tx: Prisma.TransactionClient,
  req: { accountId: string; fulfillmentId: string | null },
  unclear: { bg: string; en: string },
) {
  const f = await tx.fulfillment.findFirst({ where: { id: req.fulfillmentId!, accountId: req.accountId } });
  if (!f) return;
  if (["QUEUED", "SUBMITTING"].includes(f.status))
    await tx.fulfillment.update({ where: { id: f.id }, data: { status: "SUBMIT_FAILED" } });
  await transition(tx, {
    orderId: f.orderId,
    to: "SUBMIT_FAILED",
    cause: "submit_failed",
    actor: { kind: "system" },
    source: "outbox.payment_guard",
    reason: "payment_unclear",
    mode: "follow",
  });
  await tx.alert.create({
    data: {
      accountId: req.accountId,
      kind: "order_payment_unclear",
      isTask: true,
      severity: "CRITICAL",
      title: `Not sent: ${f.externalId} is prepaid in the CRM but money is still owed in Shopify`,
      body: unclear.en,
      entityType: "Order",
      entityId: f.orderId,
    },
  });
}

/**
 * The order was cancelled in Shopify (support-bot question 2026-12-08: a customer cancels, the order is cancelled in
 * Shopify, and the approved order must not reach the warehouse afterwards). Checked at the last line before a
 * create-order, like the payment guard: also for a request queued before the cancel (CANARY waiting for a click, a
 * DRY_RUN backlog sent later).
 */
async function createOrderShopifyCancelled(
  tx: Prisma.TransactionClient,
  req: { accountId: string; operation: string; fulfillmentId: string | null },
) {
  if (!CREATE_ORDER_OPS.has(req.operation) || !req.fulfillmentId) return false;
  const f = await tx.fulfillment.findFirst({
    where: { id: req.fulfillmentId, accountId: req.accountId },
    select: { order: { select: { cancelledAt: true } } },
  });
  return !!f?.order.cancelledAt;
}

async function failShopifyCancelled(
  tx: Prisma.TransactionClient,
  req: { accountId: string; fulfillmentId: string | null },
) {
  const f = await tx.fulfillment.findFirst({ where: { id: req.fulfillmentId!, accountId: req.accountId } });
  if (!f) return;
  // The order row next (after the request locks): the sender and a stop on one order, or two stops, take turns, so
  // one task is opened, not two.
  await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${f.orderId} AND "accountId" = ${req.accountId} FOR NO KEY UPDATE`;
  await tx.fulfillment.updateMany({
    where: { id: f.id, accountId: req.accountId, status: { in: ["QUEUED", "SUBMITTING"] } },
    data: { status: "SUBMIT_FAILED" },
  });
  await transition(tx, {
    orderId: f.orderId,
    to: "SUBMIT_FAILED",
    cause: "submit_failed",
    actor: { kind: "system" },
    source: "outbox.shopify_cancelled_guard",
    reason: "shopify_cancelled",
    mode: "follow",
  });
  // One task for one cancel: the import's „cancelled in Shopify after approval — check the warehouse“ task, when
  // open, is told the answer (nothing reached the warehouse); else a task of its own.
  const note =
    `Не е изпратена към склада: ${f.externalId} е анулирана в Shopify, нищо не е тръгнало към склада. ` +
    "Анулирайте поръчката и в CRM (бутон „Анулирай“), после приключете задачата.";
  const open = await tx.alert.findFirst({
    where: {
      accountId: req.accountId,
      kind: { in: ["shopify_cancelled_after_approval", "order_shopify_cancelled_not_sent"] },
      entityType: "Order",
      entityId: f.orderId,
      status: { not: "RESOLVED" },
    },
    select: { id: true, body: true },
  });
  if (open) {
    if (!(open.body ?? "").includes(note))
      await tx.alert.update({
        where: { id: open.id },
        data: { body: `${note}${open.body ? `\n\n${open.body}` : ""}`.slice(0, 2000) },
      });
    return;
  }
  await tx.alert.create({
    data: {
      accountId: req.accountId,
      kind: "order_shopify_cancelled_not_sent",
      isTask: true,
      severity: "WARNING",
      title: `Не е изпратена към склада: ${f.externalId} е анулирана в Shopify`,
      body: note,
      entityType: "Order",
      entityId: f.orderId,
    },
  });
}

/** A create-order in one of these may be at the warehouse (or is being sent): never touched here. */
const CREATE_IN_FLIGHT = new Set<OutboundStatus>(["SENDING", "SENT", "UNCERTAIN"]);

/**
 * „Изпрати“ on an order cancelled in Shopify whose shipment is still QUEUED (a DRY_RUN backlog, a refused or failed
 * create-order): the create requests that never reached the warehouse are refused and the shipment stops the same
 * way as at send time, so it does not hold stock or the order forever. A request that may be at the warehouse
 * (sending, sent, unknown result) is left alone — a person decides. Returns whether something was stopped.
 */
export async function stopShopifyCancelledShipments(accountId: string, orderId: string): Promise<boolean> {
  return withSystemTransaction(async (tx) => {
    const order = await tx.order.findFirst({
      where: { id: orderId, accountId },
      select: { cancelledAt: true },
    });
    if (!order?.cancelledAt) return false;
    // Every create request of the order's queued shipments locked at once, in one order, before any write: the
    // sender holds one request and then the order row, so taking them one shipment at a time could deadlock.
    const reqs = await tx.$queryRaw<{ id: string; status: OutboundStatus; fulfillmentId: string }[]>`
      SELECT r.id, r.status, r."fulfillmentId" FROM "OutboundRequest" r
      JOIN "Fulfillment" f ON f.id = r."fulfillmentId" AND f."accountId" = r."accountId"
      WHERE r."accountId" = ${accountId} AND f."orderId" = ${orderId} AND f.status = 'QUEUED'
        AND r.operation IN ('fhb.order.create', 'eushipments.createOrder')
      ORDER BY r.id
      FOR UPDATE OF r`;
    const shipments = await tx.fulfillment.findMany({
      where: { accountId, orderId, status: "QUEUED" },
      select: { id: true },
      orderBy: { id: "asc" },
    });
    let stopped = false;
    for (const f of shipments) {
      const mine = reqs.filter((r) => r.fulfillmentId === f.id);
      if (mine.some((r) => CREATE_IN_FLIGHT.has(r.status))) continue;
      // A DRY_RUN_RECORDED one too, on purpose: the backlog must never re-arm it for a cancelled order.
      await tx.outboundRequest.updateMany({
        where: { id: { in: mine.map((r) => r.id) }, accountId, status: { notIn: [...CREATE_IN_FLIGHT] } },
        data: { status: "REFUSED", lastError: "shopify_cancelled", nextAttemptAt: null },
      });
      await failShopifyCancelled(tx, { accountId, fulfillmentId: f.id });
      stopped = true;
    }
    return stopped;
  });
}

/**
 * Processes one outbound request: evaluates the liveMode gate with the connection's CURRENT mode and,
 * if allowed, sends it. Safe to call concurrently and repeatedly (row locks + status machine).
 */
export async function processOutbound(
  id: string,
  resolveTransport: TransportResolver,
  now: Date = new Date(),
): Promise<OutboundStatus | "skipped"> {
  const plan: Plan = await withSystemTransaction(async (tx) => {
    // Lock order everywhere: connection row, then request row (kill switch and mode changes lock the
    // connection first too), so these transactions cannot deadlock each other.
    // Unlocked read is safe: OutboundRequest.connectionId is never updated (checked again below).
    const head = await tx.outboundRequest.findUnique({ where: { id }, select: { connectionId: true } });
    if (!head) return { kind: "skip" };
    // Serialises evaluations per connection: the CANARY cap below sees every concurrent claim, and a mode
    // change or kill switch cannot interleave with an evaluation. NO KEY UPDATE lets inserts referencing
    // the connection (new outbox rows) proceed.
    await tx.$queryRaw`SELECT id FROM "FulfillmentConnection" WHERE id = ${head.connectionId} FOR NO KEY UPDATE`;
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "OutboundRequest" WHERE id = ${id} FOR UPDATE SKIP LOCKED`;
    if (locked.length === 0) return { kind: "skip" };
    const req = await tx.outboundRequest.findUniqueOrThrow({ where: { id } });
    if (req.connectionId !== head.connectionId) return { kind: "skip" };
    if (!PROCESSABLE.has(req.status)) return { kind: "skip" };
    if (req.nextAttemptAt && req.nextAttemptAt > now) return { kind: "skip" };

    const connection = await tx.fulfillmentConnection.findUniqueOrThrow({
      where: { id: req.connectionId },
      select: { id: true, type: true, liveMode: true, enabled: true, canaryDailyCap: true },
    });
    const account = await tx.account.findUniqueOrThrow({
      where: { id: req.accountId },
      select: { outboxPaused: true },
    });
    const transport = resolveTransport(connection);
    const mode = connection.liveMode;
    // Everything that may have reached the vendor today counts: in flight, sent, or unknown outcome.
    const canarySentToday =
      mode === "CANARY"
        ? await tx.outboundRequest.count({
            where: {
              connectionId: req.connectionId,
              evaluatedMode: "CANARY",
              status: { in: ["SENDING", "SENT", "UNCERTAIN"] },
              lockedAt: { gte: startOfUtcDay(now) },
            },
          })
        : 0;
    const decision = evaluateGate({
      mode,
      connectionEnabled: connection.enabled,
      accountPaused: account.outboxPaused,
      globalPaused: globalOutboxPaused(),
      confirmed: !!req.confirmedAt,
      canarySentToday,
      canaryDailyCap: connection.canaryDailyCap,
      supportsTestMode: transport?.supportsTestMode?.(req.operation) ?? false,
    });

    const finish = async (
      status: OutboundStatus,
      lastError: string | null = null,
      nextAttemptAt: Date | null = null,
    ) => {
      await tx.outboundRequest.update({
        where: { id },
        data: { status, evaluatedMode: mode, lastError, nextAttemptAt },
      });
      return { kind: "done" as const, status };
    };

    // Last line before a warehouse gets a create-order: a Shopify order recorded PREPAID with money still owed (an
    // unknown custom COD method) is never sent — even one queued before the order checks knew this rule.
    if (
      decision.action === "send" ||
      decision.action === "send_test_mode" ||
      decision.action === "record_dry_run"
    ) {
      if (await createOrderShopifyCancelled(tx, req)) {
        await failShopifyCancelled(tx, req);
        return finish("REFUSED", "shopify_cancelled");
      }
      const unclear = await createOrderPaymentUnclear(tx, req);
      if (unclear) {
        await failUnclearPayment(tx, req, unclear);
        return finish("REFUSED", "payment_unclear");
      }
    }

    switch (decision.action) {
      case "pause":
        return finish("PAUSED", decision.reason);
      case "refuse":
        return finish("REFUSED", decision.reason);
      case "record_dry_run":
        return finish("DRY_RUN_RECORDED");
      case "await_confirmation":
        // Cap reached: nothing can change before the next UTC day, so the sweep leaves it alone until then.
        return finish(
          "AWAITING_CONFIRMATION",
          decision.reason,
          decision.reason === "daily_cap_reached"
            ? new Date(startOfUtcDay(now).getTime() + 24 * 3600_000)
            : null,
        );
      case "send":
      case "send_test_mode": {
        if (!transport) {
          await tx.outboundRequest.update({
            where: { id },
            data: {
              status: "PENDING",
              evaluatedMode: mode,
              lastError: "no_transport",
              nextAttemptAt: new Date(now.getTime() + 5 * 60_000),
            },
          });
          return { kind: "done", status: "PENDING" };
        }
        const attempts = req.attempts + 1;
        await tx.outboundRequest.update({
          where: { id },
          data: { status: "SENDING", evaluatedMode: mode, attempts, lockedAt: now, lastError: null },
        });
        return {
          kind: "send",
          accountId: req.accountId,
          createdById: req.createdById,
          confirmedById: req.confirmedById,
          mode,
          attempts,
          transport,
          call: {
            operation: req.operation,
            idempotencyKey: req.idempotencyKey,
            payload: req.payload,
            testMode: decision.action === "send_test_mode",
          },
        };
      }
    }
  });

  if (plan.kind === "skip") return "skipped";
  if (plan.kind === "done") return plan.status;
  return send(id, plan, now);
}

async function send(id: string, plan: Extract<Plan, { kind: "send" }>, now: Date): Promise<OutboundStatus> {
  const db = systemDb();
  const { call, transport } = plan;
  const json = (v: unknown) =>
    v === undefined ? undefined : (JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue);
  // Every production write is logged with request reference, response, user(s) and mode (INTEGRATION_NOTES §6).
  const audit = (action: string, after: Record<string, unknown>) =>
    recordAudit({
      accountId: plan.accountId,
      userId: plan.confirmedById ?? plan.createdById,
      action,
      entityType: "OutboundRequest",
      entityId: id,
      after: {
        operation: call.operation,
        idempotencyKey: call.idempotencyKey,
        mode: plan.mode,
        testMode: call.testMode,
        createdById: plan.createdById,
        confirmedById: plan.confirmedById,
        ...after,
      },
    });

  /**
   * Writes the outcome only while the row is still SENDING. If the sweep already declared it UNCERTAIN
   * (the call took too long), the late result goes to the audit log for the operator instead.
   */
  const finalize = async (data: Prisma.OutboundRequestUpdateManyMutationInput, status: OutboundStatus) => {
    // Fenced by this attempt: a late answer of an older attempt (a worker that was declared stopped, then the
    // request re-sent after a check at the warehouse) never overwrites the newer one.
    const res = await db.outboundRequest.updateMany({
      where: { id, status: "SENDING", attempts: plan.attempts },
      data: { ...data, status },
    });
    if (res.count === 1) {
      // Sent after all (e.g. after "Провери в склада"): an open "unknown result" task of it is done.
      if (status === "SENT") await resolveUncertainTasks(plan.accountId, id, "sent to the warehouse");
      return status;
    }
    const current = await db.outboundRequest.findUniqueOrThrow({ where: { id }, select: { status: true } });
    await audit("outbox.late_result", { wouldBe: status, lastError: data.lastError ?? null });
    // Tell the operator working the UNCERTAIN task what the vendor finally answered.
    await db.alert.updateMany({
      where: {
        entityType: "OutboundRequest",
        entityId: id,
        kind: "outbox_uncertain",
        status: { not: "RESOLVED" },
      },
      data: { body: `Late vendor result after the request was marked uncertain: ${status}` },
    });
    return current.status;
  };

  let result;
  try {
    result = await transport.send(call);
  } catch (err) {
    const detail = scrubText(err instanceof Error ? err.message : String(err));
    logger.warn({ requestId: id, operation: call.operation, err: detail }, "outbound send outcome unknown");
    if (err instanceof NotSentError && plan.attempts >= MAX_ATTEMPTS) {
      // Never left, but still failing: given up visibly (as any request after MAX_ATTEMPTS).
      const status = await finalize({ lastError: `max attempts (not sent): ${detail}` }, "FAILED");
      if (status === "FAILED") await audit("outbox.failed", { error: detail, notSent: true });
      return status;
    }
    if (call.testMode || err instanceof NotSentError) {
      // Validate-only call, or the transport knows the call never left: nothing can have been created, a plain
      // retry is safe.
      return finalize(
        { lastError: detail, nextAttemptAt: new Date(now.getTime() + backoffMs(plan.attempts)) },
        "PENDING",
      );
    }
    if (!transport.readBack) {
      const status = await finalize({ lastError: detail }, "UNCERTAIN");
      if (status === "UNCERTAIN") {
        await createUncertainTask(plan.accountId, id, call.operation, `${detail} (no read-back available)`);
        await audit("outbox.uncertain", { error: detail });
      }
      return status;
    }
    let found;
    try {
      found = await transport.readBack(call);
    } catch (readErr) {
      const rd = scrubText(readErr instanceof Error ? readErr.message : String(readErr));
      const status = await finalize({ lastError: `${detail}${READBACK_FAILED}${rd}` }, "UNCERTAIN");
      if (status === "UNCERTAIN") {
        await createUncertainTask(plan.accountId, id, call.operation, `${detail}${READBACK_FAILED}${rd}`);
        await audit("outbox.uncertain", { error: detail, readBackError: rd });
      }
      return status;
    }
    if (found.found) {
      const status = await finalize(
        {
          sentAt: now,
          lastResponse: json(found.response),
          lastError: `recovered by read-back after: ${detail}`,
        },
        "SENT",
      );
      if (status === "SENT")
        await audit("outbox.sent", { recoveredByReadBack: true, response: found.response ?? null });
      return status;
    }
    // Confirmed not created at the vendor: retry later, or give up visibly.
    if (plan.attempts >= MAX_ATTEMPTS) {
      const status = await finalize({ lastError: `max attempts: ${detail}` }, "FAILED");
      if (status === "FAILED") await audit("outbox.failed", { error: detail });
      return status;
    }
    return finalize(
      { lastError: detail, nextAttemptAt: new Date(now.getTime() + backoffMs(plan.attempts)) },
      "PENDING",
    );
  }

  if (result.outcome === "accepted") {
    const status = await finalize(
      { lastResponse: json(result.response), ...(call.testMode ? {} : { sentAt: now }) },
      call.testMode ? "DRY_RUN_RECORDED" : "SENT",
    );
    if (status === "SENT" || status === "DRY_RUN_RECORDED") {
      await audit(call.testMode ? "outbox.test_validated" : "outbox.sent", {
        response: result.response ?? null,
      });
    }
    return status;
  }
  const error = scrubText(result.error ?? "rejected");
  const status = await finalize({ lastResponse: json(result.response), lastError: error }, "FAILED");
  if (status === "FAILED") await audit("outbox.rejected", { error, response: result.response ?? null });
  return status;
}

/**
 * Requests the sweep should hand to the sender now; also turns crashed SENDING rows into UNCERTAIN tasks.
 * New work (PENDING) is fetched first with its own limit, so re-picked rows can never crowd it out. Re-picks:
 * confirmed CANARY rows whose cap day has passed, and PAUSED rows once neither the global nor their account's
 * pause is on (evaluated once, then they move on). HELD rows (kill switch) are never picked: an OWNER
 * releases them explicitly.
 */
export async function sweepOutbox(
  now: Date = new Date(),
  limit = 200,
  repickLimit = 50,
): Promise<{ id: string; accountId: string }[]> {
  const db = systemDb();
  const stale = await db.outboundRequest.findMany({
    where: { status: "SENDING", lockedAt: { lt: new Date(now.getTime() - STALE_SENDING_MS) } },
    select: { id: true, accountId: true, operation: true },
  });
  for (const s of stale) {
    const moved = await db.outboundRequest.updateMany({
      where: { id: s.id, status: "SENDING" },
      data: { status: "UNCERTAIN", lastError: WORKER_STOPPED },
    });
    if (moved.count === 1) await createUncertainTask(s.accountId, s.id, s.operation, WORKER_STOPPED);
  }
  const due = { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] };
  const fresh = await db.outboundRequest.findMany({
    where: { status: "PENDING", ...due },
    select: { id: true, accountId: true },
    orderBy: { createdAt: "asc" },
    take: limit,
  });
  const repicks = await db.outboundRequest.findMany({
    where: {
      OR: [
        { status: "AWAITING_CONFIRMATION", confirmedAt: { not: null }, nextAttemptAt: { lte: now } },
        ...(globalOutboxPaused()
          ? []
          : [{ status: "PAUSED" as const, connection: { account: { outboxPaused: false } } }]),
      ],
    },
    select: { id: true, accountId: true },
    orderBy: { updatedAt: "asc" },
    take: repickLimit,
  });
  return [...fresh, ...repicks];
}

/** CANARY: an operator confirms one exact request after seeing its payload. */
export async function confirmCanary(actor: Actor, requestId: string) {
  assertCan(actor.role, "outbox.confirmCanary");
  const updated = await withAccountTransaction(actor.accountId, async (tx, { lockForUpdate }) => {
    const head = await tx.outboundRequest.findUnique({
      where: { id: requestId },
      select: { connectionId: true },
    });
    if (!head) throw new DomainError("not_found");
    // Same lock order as the sender and the kill switch (connection, then request): a kill switch either
    // finished before this (the row is HELD → not confirmable) or waits until this commits (and then holds it).
    await lockForUpdate("FulfillmentConnection", head.connectionId);
    const req = await tx.outboundRequest.findUniqueOrThrow({
      where: { id: requestId },
      include: { connection: { select: { liveMode: true } } },
    });
    if (req.status !== "AWAITING_CONFIRMATION" || req.connection.liveMode !== "CANARY") {
      throw new DomainError("not_confirmable");
    }
    const res = await tx.outboundRequest.updateMany({
      where: { id: requestId, status: "AWAITING_CONFIRMATION" },
      data: { confirmedAt: new Date(), confirmedById: actor.userId, status: "PENDING", nextAttemptAt: null },
    });
    if (res.count !== 1) throw new DomainError("not_confirmable");
    return tx.outboundRequest.findUniqueOrThrow({ where: { id: requestId } });
  });
  await recordAudit({
    accountId: actor.accountId,
    userId: actor.userId,
    action: "outbox.canary_confirm",
    entityType: "OutboundRequest",
    entityId: requestId,
    ip: actor.ip,
    userAgent: actor.userAgent,
  });
  return updated;
}

const OPEN_STATUSES: OutboundStatus[] = ["PENDING", "PAUSED", "AWAITING_CONFIRMATION"];

/** Lock conflicts worth one retry: deadlock (40P01 / P2034) or an interactive transaction that timed out (P2028). */
const isRetryableLockError = (err: unknown) =>
  (err instanceof Error && /40P01|deadlock/i.test(err.message)) ||
  (typeof err === "object" &&
    err !== null &&
    ["P2034", "P2028"].includes((err as { code?: string }).code ?? ""));

/**
 * Kill switch: every connection of the account back to READ_ONLY, the outbox paused, and every request
 * still waiting to go out is HELD (its CANARY confirmation cleared). Nothing is dropped and nothing leaves
 * by itself afterwards: an OWNER releases held requests explicitly (`releaseHeldRequests`).
 */
export async function killSwitch(actor: Actor) {
  assertCan(actor.role, "outbox.killSwitch");
  const run = () =>
    withAccountTransaction(
      actor.accountId,
      async (tx, { lockForUpdate }) => {
        await lockForUpdate("FulfillmentConnection");
        const connections = await tx.fulfillmentConnection.findMany({ select: { id: true, liveMode: true } });
        await tx.fulfillmentConnection.updateMany({ data: { liveMode: "READ_ONLY" } });
        const held = await tx.outboundRequest.updateMany({
          where: { status: { in: OPEN_STATUSES } },
          data: {
            status: "HELD",
            lastError: "kill_switch",
            confirmedAt: null,
            confirmedById: null,
            nextAttemptAt: null,
          },
        });
        await tx.account.update({
          where: { id: actor.accountId },
          data: { outboxPaused: true, killSwitchAt: new Date() },
        });
        return { connections, held: held.count };
      },
      { timeout: 15_000, maxWait: 10_000 },
    ); // may wait behind running evaluations
  let result;
  try {
    result = await run();
  } catch (err) {
    if (!isRetryableLockError(err)) throw err;
    result = await run(); // the emergency stop must not fail on a lock conflict
  }
  await recordAudit({
    accountId: actor.accountId,
    userId: actor.userId,
    action: "outbox.kill_switch",
    entityType: "Account",
    entityId: actor.accountId,
    before: { connections: result.connections },
    after: { liveMode: "READ_ONLY", outboxPaused: true, heldRequests: result.held },
    ip: actor.ip,
    userAgent: actor.userAgent,
  });
  return { held: result.held };
}

/** Lifts the pause. HELD requests stay held; PAUSED ones are re-evaluated by the sweep. */
export async function resumeOutbox(actor: Actor) {
  assertCan(actor.role, "outbox.killSwitch");
  await accountDb(actor.accountId).account.update({
    where: { id: actor.accountId },
    data: { outboxPaused: false },
  });
  await recordAudit({
    accountId: actor.accountId,
    userId: actor.userId,
    action: "outbox.resume",
    entityType: "Account",
    entityId: actor.accountId,
    ip: actor.ip,
    userAgent: actor.userAgent,
  });
}

export async function countHeldRequests(accountId: string) {
  return accountDb(accountId).outboundRequest.count({ where: { status: "HELD" } });
}

/**
 * OWNER decision after a kill switch: held requests go back to the queue and are evaluated against each
 * connection's CURRENT mode (READ_ONLY refuses them, CANARY asks for a fresh confirmation, LIVE sends).
 */
export async function releaseHeldRequests(actor: Actor) {
  assertCan(actor.role, "outbox.killSwitch");
  const res = await accountDb(actor.accountId).outboundRequest.updateMany({
    where: { status: "HELD" },
    data: { status: "PENDING", lastError: null, nextAttemptAt: null },
  });
  await recordAudit({
    accountId: actor.accountId,
    userId: actor.userId,
    action: "outbox.release_held",
    entityType: "Account",
    entityId: actor.accountId,
    after: { released: res.count },
    ip: actor.ip,
    userAgent: actor.userAgent,
  });
  return res.count;
}

const LiveModeSchema = z.enum(["READ_ONLY", "DRY_RUN", "CANARY", "LIVE"]);

/** Only an OWNER can raise a connection's mode; lowering is allowed to admins. Always audited. */
export async function setConnectionMode(actor: Actor, connectionId: string, rawMode: LiveMode) {
  const mode = LiveModeSchema.parse(rawMode);
  const result = await withAccountTransaction(actor.accountId, async (tx, { lockForUpdate }) => {
    // Locked read: a concurrent kill switch cannot interleave, so "is this a raise?" is decided on the
    // current mode, not a stale one.
    await lockForUpdate("FulfillmentConnection", connectionId);
    const c = await tx.fulfillmentConnection.findUnique({ where: { id: connectionId } });
    if (!c) throw new DomainError("not_found");
    assertCan(actor.role, isRaise(c.liveMode, mode) ? "connections.raiseMode" : "connections.manage");
    const updated = await tx.fulfillmentConnection.update({
      where: { id: connectionId },
      data: { liveMode: mode },
    });
    if (c.liveMode === "CANARY" && mode !== "CANARY") {
      // Requests waiting for a CANARY click (or for tomorrow's cap) would otherwise wait forever: they go
      // back to the queue and are evaluated under the new mode. Confirmations do not carry over.
      await tx.outboundRequest.updateMany({
        where: { connectionId, status: "AWAITING_CONFIRMATION" },
        data: {
          status: "PENDING",
          nextAttemptAt: null,
          confirmedAt: null,
          confirmedById: null,
          lastError: null,
        },
      });
    }
    return { before: c.liveMode, after: updated.liveMode };
  });
  await recordAudit({
    accountId: actor.accountId,
    userId: actor.userId,
    action: "connection.mode_change",
    entityType: "FulfillmentConnection",
    entityId: connectionId,
    before: { liveMode: result.before },
    after: { liveMode: result.after },
    ip: actor.ip,
    userAgent: actor.userAgent,
  });
  return result;
}
