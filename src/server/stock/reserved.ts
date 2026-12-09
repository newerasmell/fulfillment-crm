import { accountDb } from "@/server/db/client";
import { accountTimeZone } from "@/server/shipments/board";
import { zonedDay } from "@/lib/tz";
import { companyWhere } from "@/server/companies";
import { holdKey, skuHolds, type SkuHold } from "@/server/warehouse-cases/sku";
import type { StockCtx } from "./board";
import {
  reservationContributions,
  reservationKey,
  type ReservationContribution,
  type ReservationReason,
} from "./levels";
import { totalsScope } from "./totals";

/**
 * „Заделени“ drill-down of „Общо в складовете“ (owner request 2026-12-09): which orders hold the units a warehouse
 * card counts as reserved, why, and how old they are — so stuck orders can be found and cancelled.
 *
 * Reads exactly what the card reads: the same cells (totalsScope: header warehouse scope, product line, first link
 * per product and warehouse with a number) and the same reservations (reservationContributions, the rows that
 * crmReservations sums, plus the SKU holds). Per warehouse, `reserved` equals the card's „заделени“. Reads only.
 */

export const BREAKDOWN_ORDER_CAP = 200;
/** Ids per read: well under PostgreSQL's bind-parameter limit. */
const CHUNK = 5000;
export const AGE_BUCKETS = ["today", "d1_2", "d3_7", "older"] as const;
export type AgeBucket = (typeof AGE_BUCKETS)[number];
export type BreakdownReason = ReservationReason | "hold";

/** Pure: the age bucket of an order placed at `placedAt`, in calendar days of the account's time zone. */
export function ageBucket(placedAt: Date, now: Date, timeZone: string): AgeBucket {
  const days = Math.round(
    (Date.parse(zonedDay(now, timeZone)) - Date.parse(zonedDay(placedAt, timeZone))) / 86_400_000,
  );
  if (days <= 0) return "today";
  if (days <= 2) return "d1_2";
  if (days <= 7) return "d3_7";
  return "older";
}

export interface BreakdownOrder {
  id: string;
  number: string;
  storeName: string | null;
  orderStatus: string;
  placedAt: Date;
  /** Units of this order counted at this warehouse. */
  units: number;
  routed: boolean;
  reasons: ReservationReason[];
  age: AgeBucket;
}

export interface WarehouseBreakdown {
  connectionId: string;
  name: string;
  type: string;
  companyName: string | null;
  /** = the card's „заделени“ for this warehouse. */
  reserved: number;
  byReason: Record<BreakdownReason, number>;
  /** Units of „order not at a warehouse yet“, per order status (the member's companies only). */
  orderByStatus: Record<string, number>;
  /** Units of orders (not holds) per age of the order (the member's companies only). */
  byAge: Record<AgeBucket, number>;
  /** Units of orders placed more than 2 days ago (3+ calendar days). */
  olderThan2Days: number;
  /** Units of unrouted orders: also counted at every other warehouse that carries the product. */
  unrouted: number;
  holdProducts: number;
  frozenProducts: number;
  /** Units (and orders) of companies outside the member's scope: counted above, never named in `orders`. */
  otherCompanyUnits: number;
  otherCompanyOrders: number;
  orders: BreakdownOrder[];
  ordersTotal: number;
  ordersOmitted: number;
}

const emptyReasons = (): Record<BreakdownReason, number> => ({
  order: 0,
  queued: 0,
  accepted_after_snapshot: 0,
  hold: 0,
});
const emptyAges = (): Record<AgeBucket, number> => ({ today: 0, d1_2: 0, d3_7: 0, older: 0 });

export async function reservationBreakdown(
  ctx: StockCtx,
  opts: { connectionIds?: string[]; productIds?: string[]; now?: Date; cap?: number } = {},
): Promise<{ timeZone: string; warehouses: WarehouseBreakdown[] }> {
  const now = opts.now ?? new Date();
  const cap = opts.cap ?? BREAKDOWN_ORDER_CAP;
  const [{ connections, cells }, timeZone] = await Promise.all([
    totalsScope(ctx, { connectionIds: opts.connectionIds, productIds: opts.productIds }),
    accountTimeZone(ctx.accountId),
  ]);
  if (!connections.length) return { timeZone, warehouses: [] };
  const cellOf = new Map(cells.map((c) => [reservationKey(c.connectionId, c.productId), c]));
  // Only the products of the card's cells (the same numbers per product, a much smaller read), in chunks under the
  // bind-parameter limit; one order's lines in two chunks are each read once (the line filter is per chunk).
  const productIds = [...new Set(cells.map((c) => c.productId))];
  const contributions: ReservationContribution[] = [];
  const holds = new Map<string, SkuHold>();
  for (let i = 0; i < productIds.length; i += CHUNK) {
    const ids = productIds.slice(i, i + CHUNK);
    const [cs, hs] = await Promise.all([
      reservationContributions(ctx.accountId, ids),
      skuHolds(ctx.accountId, ids),
    ]);
    contributions.push(...cs);
    for (const [k, h] of hs) holds.set(k, h);
  }
  const inScope = contributions.filter((c) => cellOf.has(reservationKey(c.connectionId, c.productId)));

  // The orders behind the contributions. Every one counts (the card counts them all: a warehouse of company A can
  // ship company B's order); only those of the member's companies are named, and split by status and age.
  const orderIds = [...new Set(inScope.map((c) => c.orderId))];
  const db = accountDb(ctx.accountId);
  // Visibility is the member's own scope (the header company, else every company the member may see), not the
  // sidebar's product line: the line only narrows which products are on the card.
  const visibleWhere = ctx.activeCompanyId
    ? { companyId: ctx.activeCompanyId }
    : companyWhere(ctx.companyScope);
  const visibleOf = new Map<
    string,
    { id: string; number: string; orderStatus: string; storeName: string | null; placedAt: Date }
  >();
  for (let i = 0; i < orderIds.length; i += CHUNK) {
    const visible = await db.order.findMany({
      where: { id: { in: orderIds.slice(i, i + CHUNK) }, ...visibleWhere },
      select: { id: true, number: true, status: true, placedAt: true, store: { select: { name: true } } },
    });
    for (const o of visible)
      visibleOf.set(o.id, {
        id: o.id,
        number: o.number,
        orderStatus: o.status,
        storeName: o.store?.name ?? null,
        placedAt: o.placedAt,
      });
  }

  const out = new Map<
    string,
    WarehouseBreakdown & { byOrder: Map<string, BreakdownOrder>; otherOrders: Set<string> }
  >(
    connections.map((c) => [
      c.id,
      {
        connectionId: c.id,
        name: c.name,
        type: c.type,
        companyName: c.company?.name ?? null,
        reserved: 0,
        byReason: emptyReasons(),
        orderByStatus: {},
        byAge: emptyAges(),
        olderThan2Days: 0,
        unrouted: 0,
        holdProducts: 0,
        frozenProducts: 0,
        otherCompanyUnits: 0,
        otherCompanyOrders: 0,
        orders: [],
        ordersTotal: 0,
        ordersOmitted: 0,
        byOrder: new Map(),
        otherOrders: new Set(),
      },
    ]),
  );

  for (const c of inScope) {
    const w = out.get(c.connectionId)!;
    w.reserved += c.quantity;
    w.byReason[c.reason] += c.quantity;
    if (!c.routed) w.unrouted += c.quantity;
    const o = visibleOf.get(c.orderId);
    if (!o) {
      // Another company's order: in the total (as on the card), never in a split that would describe it.
      w.otherCompanyUnits += c.quantity;
      w.otherOrders.add(c.orderId);
      continue;
    }
    // The splits below cover the member's companies only.
    if (c.reason === "order")
      w.orderByStatus[o.orderStatus] = (w.orderByStatus[o.orderStatus] ?? 0) + c.quantity;
    const age = ageBucket(o.placedAt, now, timeZone);
    w.byAge[age] += c.quantity;
    if (age === "d3_7" || age === "older") w.olderThan2Days += c.quantity;
    const row =
      w.byOrder.get(o.id) ??
      ({
        ...o,
        units: 0,
        routed: true,
        reasons: [],
        age,
      } satisfies BreakdownOrder);
    row.units += c.quantity;
    if (!c.routed) row.routed = false;
    if (!row.reasons.includes(c.reason)) row.reasons.push(c.reason);
    w.byOrder.set(o.id, row);
  }

  for (const h of holds.values()) {
    const cell = cellOf.get(holdKey(h.connectionId, h.productId));
    if (!cell) continue;
    const w = out.get(h.connectionId)!;
    // As the card shows it (levels.shownReserved): a frozen product blocks what is on the shelf.
    const units = h.frozen ? Math.max(0, cell.level.physical) : h.units;
    w.reserved += units;
    w.byReason.hold += units;
    w.holdProducts++;
    if (h.frozen) w.frozenProducts++;
  }

  const warehouses = [...out.values()].map(({ byOrder, otherOrders, ...w }) => {
    const sorted = [...byOrder.values()].sort(
      (a, b) => a.placedAt.getTime() - b.placedAt.getTime() || a.number.localeCompare(b.number),
    );
    return {
      ...w,
      otherCompanyOrders: otherOrders.size,
      orders: sorted.slice(0, cap),
      ordersTotal: sorted.length,
      ordersOmitted: Math.max(0, sorted.length - cap),
    };
  });
  return { timeZone, warehouses };
}

export type ReservationBreakdown = Awaited<ReturnType<typeof reservationBreakdown>>;
