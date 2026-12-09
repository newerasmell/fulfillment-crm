import type { Prisma } from "@/generated/prisma/client";
import type { StockSource } from "@/generated/prisma/client";
import { accountDb } from "@/server/db/client";
import { FROZEN_UNITS, heldUnits, skuHolds, type SkuHold } from "@/server/warehouse-cases/sku";

/**
 * Stock arithmetic shared by the stock board, the discrepancy sweep and the Shopify inventory push (P5-01, P5-03,
 * SPEC §3 StockLevel): sellable = min(vendor free, physical − CRM-reserved), never below 0.
 *
 * CRM-reserved = units the CRM has promised that the warehouse's numbers do not show yet. Shopify's own
 * `available` already subtracts every unfulfilled order as `committed`, so anything that is in the warehouse's
 * free quantity but promised to a customer must be reserved here, or the push hands it back to Shopify (oversell):
 *  - every order not yet at a warehouse (IMPORTED, CHECKING, NEEDS_REVIEW, READY, APPROVED, SUBMIT_FAILED,
 *    ON_HOLD, BLOCKED) without an active shipment: at the warehouse its check routed it to (OrderCheck.connectionId),
 *    or, while it is not routed, at EVERY warehouse that carries the product (conservative: it may go anywhere);
 *  - shipments QUEUED or SUBMITTING (the request has not been accepted by the warehouse yet);
 *  - shipments ACCEPTED or PROCESSING accepted AFTER the warehouse snapshot of that product was taken (a daily
 *    euShipments snapshot does not exclude an order accepted this morning yet).
 * Once the warehouse accepted an order before its snapshot, the vendor's free quantity already excludes it, so
 * counting it again would reserve it twice. Computed on read; StockLevel.reserved (used by the vendor pre-flights)
 * is not rewritten here.
 */

export const NOT_AT_VENDOR_YET = ["QUEUED", "SUBMITTING"] as const;
/** Order statuses that mean "promised to a customer, not inside any warehouse's numbers yet". */
export const ORDER_NOT_AT_WAREHOUSE = [
  "IMPORTED",
  "CHECKING",
  "NEEDS_REVIEW",
  "READY",
  "APPROVED",
  "SUBMIT_FAILED",
  "ON_HOLD",
  "BLOCKED",
  // Awaiting the store's tag: Shopify already counts it sold; kept reserved until it is confirmed or cancelled.
  "AWAITING_TAG",
] as const;
const AT_VENDOR = ["ACCEPTED", "PROCESSING"] as const;
const INACTIVE_SHIPMENT = new Set(["SUBMIT_FAILED", "CANCELLED"]);

export const reservationKey = (connectionId: string, productId: string) => `${connectionId}:${productId}`;

/** Pure: sellable from a vendor snapshot and the CRM reservation. */
export function sellableOf(level: { physical: number; free: number }, reserved: number) {
  return Math.max(0, Math.min(level.free, level.physical - reserved));
}

/**
 * Pure: the reservation of a (warehouse, product) as people read it. A frozen product (warehouse-cases/sku.ts)
 * counts FROZEN_UNITS so that sellable clamps at 0; shown, it blocks what is on the shelf.
 */
export function shownReserved(reserved: number, physical: number) {
  return reserved >= FROZEN_UNITS ? reserved - FROZEN_UNITS + Math.max(0, physical) : reserved;
}

/** Pure: is a snapshot older than `staleHours`? */
export function isStale(snapshotAt: Date, staleHours: number, now: Date) {
  return now.getTime() - snapshotAt.getTime() > staleHours * 3_600_000;
}

/**
 * Units reserved by the CRM per (connection, product), plus the units a warehouse could not give (SkuIncident,
 * warehouse-cases/sku.ts): a cancelled stuck order's unit is back in the warehouse's "available" number although it
 * is not on the shelf, so it is counted as reserved (a frozen product: all of it).
 */
export async function crmReservations(
  accountId: string,
  onlyProductIds?: string[],
  /** holds: false = the orders' reservations only (the "more reserved than on stock" alert). */
  opts: { excludeOrderIds?: string[]; holds?: boolean } = {},
): Promise<Map<string, number>> {
  const [out, holds] = await Promise.all([
    orderReservations(accountId, onlyProductIds, opts),
    opts.holds === false ? new Map<string, SkuHold>() : skuHolds(accountId, onlyProductIds),
  ]);
  for (const h of holds.values()) {
    const k = reservationKey(h.connectionId, h.productId);
    out.set(k, (out.get(k) ?? 0) + heldUnits(h));
  }
  return out;
}

/**
 * Shipments picked from a warehouse's stock: not a label parcel packed by hand (a manual label attached to a Shopify
 * order carries that order's lines for the Shopify write-back, but takes nothing from the warehouse).
 */
const WAREHOUSE_PICKED: Prisma.FulfillmentWhereInput = {
  OR: [{ manualShipment: { is: null } }, { manualShipment: { is: { kind: "WAREHOUSE" } } }],
};

/** Why a unit counts as reserved (the reservation breakdown, „Общо в складовете“ → „заделени“). */
export type ReservationReason = "order" | "queued" | "accepted_after_snapshot";

/** One order's (or shipment's) units of one product reserved at one warehouse. */
export interface ReservationContribution {
  connectionId: string;
  productId: string;
  quantity: number;
  reason: ReservationReason;
  orderId: string;
  /** The order's status (CrmOrderStatus). */
  orderStatus: string;
  /** The shipment's status for "queued" / "accepted_after_snapshot". */
  shipmentStatus?: string;
  /** false = not routed yet: the same units are counted at EVERY warehouse that carries the product. */
  routed: boolean;
}

/** Units reserved by the CRM's own orders per (connection, product). */
async function orderReservations(
  accountId: string,
  onlyProductIds?: string[],
  opts: { excludeOrderIds?: string[] } = {},
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const c of await reservationContributions(accountId, onlyProductIds, opts)) {
    const k = reservationKey(c.connectionId, c.productId);
    out.set(k, (out.get(k) ?? 0) + c.quantity);
  }
  return out;
}

/**
 * The single source of truth of the orders' reservations: every (order, warehouse, product) contribution. The sums
 * per (connection, product) are orderReservations; the breakdown (reserved.ts) groups the same rows by reason, age
 * and order.
 */
export async function reservationContributions(
  accountId: string,
  /** Only these products (the fast sync and a fast push's re-plan): the same numbers, a much smaller read. */
  onlyProductIds?: string[],
  /** Orders left out (the missing-stock evaluation shares the remaining units among these itself). */
  opts: { excludeOrderIds?: string[] } = {},
): Promise<ReservationContribution[]> {
  const db = accountDb(accountId);
  const only = onlyProductIds ? { in: onlyProductIds } : undefined;
  const lineWhere = only ? { productId: only } : undefined;
  const fLineWhere = only ? { orderLine: { productId: only } } : undefined;
  const [orders, queued, accepted] = await Promise.all([
    db.order.findMany({
      where: {
        status: { in: [...ORDER_NOT_AT_WAREHOUSE] },
        ...(only ? { lines: { some: lineWhere } } : {}),
        ...(opts.excludeOrderIds?.length ? { id: { notIn: opts.excludeOrderIds } } : {}),
      },
      select: {
        id: true,
        status: true,
        check: { select: { connectionId: true } },
        lines: { where: lineWhere, select: { productId: true, quantity: true } },
        fulfillments: { select: { status: true } },
      },
    }),
    db.fulfillment.findMany({
      where: {
        status: { in: [...NOT_AT_VENDOR_YET] },
        ...WAREHOUSE_PICKED,
        ...(only ? { lines: { some: fLineWhere } } : {}),
      },
      select: {
        orderId: true,
        status: true,
        order: { select: { status: true } },
        connectionId: true,
        lines: { where: fLineWhere, select: { quantity: true, orderLine: { select: { productId: true } } } },
      },
    }),
    db.fulfillment.findMany({
      where: {
        status: { in: [...AT_VENDOR] },
        ...WAREHOUSE_PICKED,
        ...(only ? { lines: { some: fLineWhere } } : {}),
      },
      select: {
        orderId: true,
        status: true,
        order: { select: { status: true } },
        connectionId: true,
        submittedAt: true,
        updatedAt: true,
        lines: { where: fLineWhere, select: { quantity: true, orderLine: { select: { productId: true } } } },
      },
    }),
  ]);
  const out: ReservationContribution[] = [];
  const add = (c: ReservationContribution) => {
    if (c.quantity > 0) out.push(c);
  };
  const unrouted: { productId: string; quantity: number; orderId: string; orderStatus: string }[] = [];
  for (const o of orders) {
    // A queued/accepted shipment is counted below from its own lines; a failed/cancelled one reserves nothing.
    if (o.fulfillments.some((f) => !INACTIVE_SHIPMENT.has(f.status))) continue;
    const routed = o.check?.connectionId ?? null;
    for (const l of o.lines) {
      if (!l.productId) continue;
      if (routed)
        add({
          connectionId: routed,
          productId: l.productId,
          quantity: l.quantity,
          reason: "order",
          orderId: o.id,
          orderStatus: o.status,
          routed: true,
        });
      else
        unrouted.push({ productId: l.productId, quantity: l.quantity, orderId: o.id, orderStatus: o.status });
    }
  }
  for (const f of queued)
    for (const l of f.lines)
      if (l.orderLine.productId)
        add({
          connectionId: f.connectionId,
          productId: l.orderLine.productId,
          quantity: l.quantity,
          reason: "queued",
          orderId: f.orderId,
          orderStatus: f.order.status,
          shipmentStatus: f.status,
          routed: true,
        });

  // The warehouses that carry each product: unrouted orders and the snapshot times of accepted shipments.
  const productIds = new Set<string>(unrouted.map((u) => u.productId));
  for (const f of accepted)
    for (const l of f.lines) if (l.orderLine.productId) productIds.add(l.orderLine.productId);
  if (productIds.size === 0) return out;
  const vps = await db.vendorProduct.findMany({
    where: { productId: { in: [...productIds] }, archived: false },
    select: { connectionId: true, productId: true, stockLevel: { select: { snapshotAt: true } } },
    orderBy: { id: "asc" },
  });
  const carriers = new Map<string, Set<string>>();
  const snapshotOf = new Map<string, Date | null>();
  for (const v of vps) {
    const set = carriers.get(v.productId!) ?? new Set<string>();
    set.add(v.connectionId);
    carriers.set(v.productId!, set);
    const k = reservationKey(v.connectionId, v.productId!);
    if (!snapshotOf.has(k)) snapshotOf.set(k, v.stockLevel?.snapshotAt ?? null);
  }
  for (const u of unrouted)
    for (const c of carriers.get(u.productId) ?? [])
      add({ connectionId: c, ...u, reason: "order", routed: false });
  for (const f of accepted) {
    // When the warehouse accepted it; updatedAt (later or equal) is the conservative fallback.
    const acceptedAt = f.submittedAt ?? f.updatedAt;
    for (const l of f.lines) {
      const pid = l.orderLine.productId;
      if (!pid) continue;
      const snap = snapshotOf.get(reservationKey(f.connectionId, pid));
      if (snap && acceptedAt > snap)
        add({
          connectionId: f.connectionId,
          productId: pid,
          quantity: l.quantity,
          reason: "accepted_after_snapshot",
          orderId: f.orderId,
          orderStatus: f.order.status,
          shipmentStatus: f.status,
          routed: true,
        });
    }
  }
  return out;
}

/** Units sold per product over the last `days` days (every order the CRM did not cancel), for run-out estimates. */
export async function salesByProduct(accountId: string, days: number, now: Date = new Date()) {
  const since = new Date(now.getTime() - days * 86_400_000);
  const rows = await accountDb(accountId).orderLine.groupBy({
    by: ["productId"],
    where: { productId: { not: null }, order: { placedAt: { gte: since }, status: { not: "CANCELLED" } } },
    _sum: { quantity: true },
  });
  return new Map(rows.map((r) => [r.productId!, r._sum.quantity ?? 0]));
}

/** Pure: days until sellable runs out at the average daily sales of the window; null = no sales (never). */
export function daysLeft(sellable: number, soldInWindow: number, windowDays: number): number | null {
  if (soldInWindow <= 0) return null;
  return sellable / (soldInWindow / windowDays);
}

export interface WarehouseCell {
  connectionId: string;
  vendorProductId: string;
  vendorId: string;
  vendorCode: string | null;
  physical: number;
  free: number;
  reserved: number;
  sellable: number;
  snapshotAt: Date | null;
  source: StockSource | null;
  stale: boolean;
}
