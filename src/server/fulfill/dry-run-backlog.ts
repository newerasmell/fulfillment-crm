import { DomainError } from "@/server/accounts";
import { assertCan } from "@/server/auth/rbac";
import { accountDb } from "@/server/db/client";
import type { ScopedActor } from "@/server/stores";
import { MAX_BATCH, createFulfillBatch } from "./batch";

/**
 * Orders approved while their warehouse was in DRY_RUN stay QUEUED with the create request recorded, not sent
 * (owner 2026-12-04: after going back to Live they did not "flow in" by themselves). Once the connection is in
 * CANARY or LIVE, one click puts them into a normal fulfil batch: the same checks run again and the recorded
 * request is re-armed under the connection's current mode (fulfill.ts) — nothing is sent from here.
 */

const CREATE_OPERATIONS = ["fhb.order.create", "eushipments.createOrder"];
const SENDING_MODES = new Set(["CANARY", "LIVE"]);

function backlogWhere(actor: ScopedActor, connectionId: string) {
  return {
    status: "QUEUED" as const,
    // Cancelled in Shopify: never part of „Изпрати N чакащи“.
    cancelledAt: null,
    ...(actor.companyScope ? { companyId: { in: actor.companyScope } } : {}),
    fulfillments: {
      some: {
        connectionId,
        status: "QUEUED" as const,
        outboundRequests: {
          some: { connectionId, operation: { in: CREATE_OPERATIONS }, status: "DRY_RUN_RECORDED" as const },
        },
      },
    },
  };
}

/** How many such orders wait for this connection (0 when its mode does not send). */
export async function dryRunBacklogCount(actor: ScopedActor, connectionId: string): Promise<number> {
  const db = accountDb(actor.accountId);
  const c = await db.fulfillmentConnection.findUnique({
    where: { id: connectionId },
    select: { liveMode: true, enabled: true },
  });
  if (!c || !c.enabled || !SENDING_MODES.has(c.liveMode)) return 0;
  return db.order.count({ where: backlogWhere(actor, connectionId) });
}

/** Creates a fulfil batch of the waiting orders (oldest first, at most one batch). */
export async function startDryRunBacklog(actor: ScopedActor, connectionId: string) {
  assertCan(actor.role, "orders.fulfill");
  const db = accountDb(actor.accountId);
  const c = await db.fulfillmentConnection.findUnique({
    where: { id: connectionId },
    select: { liveMode: true, enabled: true },
  });
  if (!c) throw new DomainError("not_found");
  if (!c.enabled || !SENDING_MODES.has(c.liveMode)) throw new DomainError("connection_not_sending");
  const orders = await db.order.findMany({
    where: backlogWhere(actor, connectionId),
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true },
    take: MAX_BATCH,
  });
  if (orders.length === 0) throw new DomainError("empty_selection");
  return createFulfillBatch(
    actor,
    orders.map((o) => o.id),
  );
}
