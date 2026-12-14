import { z } from "zod";
import type { OutboundStatus } from "@/generated/prisma/client";
import { CANCEL_OPERATIONS } from "@/server/override/cancel-effects";
import { logger } from "@/lib/logger";
import { scrubText } from "@/lib/scrub";
import { DomainError } from "@/server/accounts";
import { recordAudit } from "@/server/audit";
import { assertCan } from "@/server/auth/rbac";
import { accountDb, isUniqueViolation, withAccountTransaction } from "@/server/db/client";
import type { ScopedActor } from "@/server/stores";
import { POLLED_STATUSES } from "./read";
import { effectiveReference, VENDOR_REFERENCE_STATUSES } from "./reference";

/**
 * "Номерът в склада е сменен" (owner approval 2026-12-14). Someone renamed an order's reference in the euShipments
 * cabinet; orders-history can only be asked BY reference, so the CRM never found the shipment again (it stayed
 * ACCEPTED, raised stuck/blocked tasks and missed the delivery). An OWNER / ADMIN records the reference the warehouse
 * uses now; every lookup by reference then uses it (effectiveReference). Nothing is sent to euShipments here and
 * externalId, idempotency keys and create-order stay as they are: recording a reference never resends the order.
 */

/** What the warehouse may call it: 1–64 characters of A–Z a–z 0–9 . _ - / (an empty value clears it). */
export const VENDOR_REFERENCE_RE = /^[A-Za-z0-9._\-/]{1,64}$/;

export const SetVendorReferenceInput = z.object({
  fulfillmentId: z.string().min(1).max(64),
  /** null or "" (after trim) = clear: the warehouse uses our externalId again. */
  reference: z
    .string()
    .trim()
    .max(64)
    .nullable()
    .transform((v) => (v ? v : null))
    .refine((v) => v === null || VENDOR_REFERENCE_RE.test(v), { message: "reference_invalid" }),
  reason: z
    .string()
    .trim()
    .max(500)
    .optional()
    .transform((v) => v || null),
});

/**
 * A cancel at the warehouse on its way or with an unknown outcome: it addresses the old reference, and its
 * read-back / "not found" confirmation must keep meaning the same order. No reference change until it settles.
 */
const CANCEL_UNSETTLED: OutboundStatus[] = [
  "PENDING",
  "PAUSED",
  "AWAITING_CONFIRMATION",
  "HELD",
  "SENDING",
  "UNCERTAIN",
];

export interface SetVendorReferenceDeps {
  /** Queues the one-shipment orders-history poll (the worker asks euShipments; never the web). */
  enqueuePoll?: (job: { accountId: string; connectionId: string; fulfillmentId: string }) => Promise<unknown>;
}

/**
 * Records (or clears) the reference euShipments uses now for one shipment. Refusals (DomainError codes):
 * not_found (other account / company scope), not_eushipments (FHB and others: out of scope), status_not_allowed
 * (not ACCEPTED or later: QUEUED, SUBMITTING, SUBMIT_FAILED, UNKNOWN, CANCELLED …), cancel_in_flight (a cancel at
 * the warehouse is on its way or UNCERTAIN), reference_invalid, reference_unchanged (equals the current effective reference),
 * reference_taken (another shipment of the connection has it as externalId or vendorReference).
 */
export async function setVendorReference(
  actor: ScopedActor,
  fulfillmentId: string,
  reference: string | null,
  reason?: string | null,
  deps: SetVendorReferenceDeps = {},
) {
  assertCan(actor.role, "connections.manage");
  const parsed = SetVendorReferenceInput.safeParse({ fulfillmentId, reference, reason: reason ?? undefined });
  if (!parsed.success) throw new DomainError("reference_invalid");
  const input = parsed.data;

  const db = accountDb(actor.accountId);
  const head = await db.fulfillment.findUnique({
    where: { id: input.fulfillmentId },
    select: { connectionId: true, orderId: true, order: { select: { companyId: true } } },
  });
  if (
    !head ||
    (actor.companyScope && (!head.order.companyId || !actor.companyScope.includes(head.order.companyId)))
  )
    throw new DomainError("not_found");

  let result;
  try {
    result = await withAccountTransaction(actor.accountId, async (tx, { lockKey, lockForUpdate }) => {
      // One change per connection at a time: the externalId half of the clash check has no index behind it.
      await lockKey(`eushipments:vendor-reference:${head.connectionId}`);
      // The poller's lock for this shipment (applyOrderHistory, tracking writes): never mid-way through its answer.
      await lockKey(`eushipments:fulfillment:${input.fulfillmentId}`);
      // The order row lock every cancel path holds while it reads the reference and queues the delete: a change and a
      // cancel are strictly one after the other, so a delete never carries a reference that is no longer current.
      await lockForUpdate("Order", head.orderId);
      const f = await tx.fulfillment.findUniqueOrThrow({
        where: { id: input.fulfillmentId },
        select: {
          id: true,
          orderId: true,
          connectionId: true,
          externalId: true,
          vendorReference: true,
          status: true,
          connection: { select: { type: true } },
        },
      });
      if (f.connection.type !== "EUSHIPMENTS") throw new DomainError("not_eushipments");
      // Setting needs a shipment the warehouse has; clearing works in any status (a cancelled shipment's reference must
      // be releasable, else it could block another shipment for good).
      if (
        input.reference !== null &&
        input.reference !== f.externalId &&
        !VENDOR_REFERENCE_STATUSES.has(f.status)
      )
        throw new DomainError("status_not_allowed");
      const cancel = await tx.outboundRequest.count({
        where: {
          fulfillmentId: f.id,
          operation: { in: [...CANCEL_OPERATIONS] },
          status: { in: CANCEL_UNSETTLED },
        },
      });
      if (cancel) throw new DomainError("cancel_in_flight");
      // Our own externalId typed in = "the warehouse uses ours again": stored as null.
      const next = input.reference === f.externalId ? null : input.reference;
      const before = effectiveReference(f);
      const after = next ?? f.externalId;
      if (after === before) throw new DomainError("reference_unchanged");
      if (next) {
        const clash = await tx.fulfillment.findFirst({
          where: {
            connectionId: f.connectionId,
            id: { not: f.id },
            OR: [{ externalId: next }, { vendorReference: next }],
          },
          select: { id: true },
        });
        if (clash) throw new DomainError("reference_taken");
      }
      await tx.fulfillment.update({ where: { id: f.id }, data: { vendorReference: next } });
      // The tracking row follows the new reference; its "not found" streak starts again (no instant task).
      const polled = (POLLED_STATUSES as string[]).includes(f.status);
      await tx.eushipmentsTracking.updateMany({
        where: { fulfillmentId: f.id },
        data: { referenceNumber: after, lastError: null, ...(polled ? { stopPolling: false } : {}) },
      });
      return { f, before, after, next, polled };
    });
  } catch (err) {
    // A concurrent save of the same reference on the same connection: the unique index decides.
    if (isUniqueViolation(err)) throw new DomainError("reference_taken");
    throw err;
  }
  const { f, before, after, next, polled } = result;

  await recordAudit({
    accountId: actor.accountId,
    userId: actor.userId,
    action: next ? "eushipments.vendor_reference_set" : "eushipments.vendor_reference_cleared",
    entityType: "Fulfillment",
    entityId: f.id,
    before: { vendorReference: f.vendorReference, effectiveReference: before },
    after: {
      vendorReference: next,
      effectiveReference: after,
      externalId: f.externalId,
      ...(input.reason ? { reason: input.reason } : {}),
    },
  });

  let pollQueued = false;
  if (polled && deps.enqueuePoll) {
    // The change is saved either way: a queue hiccup only means the regular poll picks it up on its next round.
    try {
      await deps.enqueuePoll({
        accountId: actor.accountId,
        connectionId: f.connectionId,
        fulfillmentId: f.id,
      });
      pollQueued = true;
    } catch (err) {
      logger.warn(
        { fulfillmentId: f.id, err: scrubText(String((err as Error)?.message ?? err), 300) },
        "vendor reference: one-shipment poll not queued",
      );
    }
  }
  return {
    fulfillmentId: f.id,
    orderId: f.orderId,
    vendorReference: next,
    effectiveReference: after,
    pollQueued,
  };
}
