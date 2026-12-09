import { ShopifyOrder } from "@/integrations/shopify/orders";
import { foreignShopifyFulfillments } from "@/lib/shopify-fulfillments";
import { accountDb } from "@/server/db/client";
import { COURIER_SOURCE } from "@/server/fhb/courier";
import { warehouseCancelRefusal } from "@/server/override/warehouse-cancel";

import { escapeLike } from "./stock";

const ShopifyFulfillments = ShopifyOrder.shape.fulfillments;

/**
 * Order status for outside readers (GET /api/v1/orders/{number}, docs/api/README.md). Read-only and WITHOUT customer
 * data: no name, address, phone, e-mail, payment or amounts. Statuses are a small public set (never the CRM's internal
 * names). Shopify numbers run in sequence: a caller that can, sends `email` or `zip` too — compared here, never
 * echoed, a mismatch is a 404. Tracking numbers only when `email` was sent and matched (`zip` alone never unlocks them).
 */

/** Order numbers as Shopify shows them ("1-GR10578", "HR2808", "#1001"): letters, digits and - . _ / (all exact). */
const ORDER_NUMBER = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$/;

const PUBLIC_ORDER_STATUS: Record<string, string> = {
  IMPORTED: "processing",
  CHECKING: "processing",
  NEEDS_REVIEW: "processing",
  READY: "processing",
  APPROVED: "processing",
  AWAITING_TAG: "processing",
  QUEUED: "at_warehouse",
  SUBMITTING: "at_warehouse",
  ACCEPTED: "at_warehouse",
  PROCESSING: "packing",
  SHIPPED: "shipped",
  FULFILLED_EXTERNALLY: "shipped",
  DELIVERED: "delivered",
  COD_PAID: "delivered",
  RETURNING: "returning",
  RETURN_RECEIVED: "returned",
  CANCELLED: "cancelled",
};
/** Pure: the public order status (anything held or unclear: on_hold). */
export const publicOrderStatus = (status: string, awaitingStock: boolean) =>
  status === "CANCELLED"
    ? "cancelled"
    : awaitingStock
      ? "awaiting_stock"
      : (PUBLIC_ORDER_STATUS[status] ?? "on_hold");

const SHIPPED = new Set(["SHIPPED", "DELIVERED", "COD_PAID", "RETURNING", "RETURN_RECEIVED"]);
const INACTIVE = new Set(["CANCELLED", "SUBMIT_FAILED"]);
const HELD = new Set(["ON_HOLD", "QTY_HOLD", "BLOCKED", "SUBMIT_FAILED", "UNKNOWN", "EXCEPTION"]);

export interface CancelState {
  /** Stopping the order now still keeps it from leaving the warehouse. */
  possible: boolean;
  /** Also a person must cancel the shipment at the warehouse (the CRM's „Откажи в склада“); else Shopify is enough. */
  needs_warehouse_cancel: boolean;
  /** The CRM has seen the order cancelled in Shopify (webhook / sync, usually within a minute). */
  cancelled_in_shopify: boolean;
  reason:
    | "not_sent_yet"
    | "at_warehouse_cancellable"
    | "being_sent"
    | "unknown"
    | "warehouse_processing"
    | "shipped"
    | "already_cancelled";
}

/** What the API knows about one live parcel for a cancel. */
export interface CancelShipment {
  status: string;
  /** Its create-order may be at the warehouse: being sent, sent, or an unknown outcome. */
  sending: "no" | "yes" | "unknown";
  /** At the warehouse and the warehouse still allows a cancel (the „Откажи в склада“ rule). */
  warehouseAllows: boolean;
}

/** Pure: this parcel can still be stopped (queued in the CRM and not on its way, or cancellable at the warehouse). */
export const shipmentCancellable = (f: CancelShipment) =>
  f.status === "QUEUED" ? f.sending === "no" : f.warehouseAllows;

/**
 * Pure: can the order still be stopped (support-bot question 2026-12-08)? Not sent yet (no live parcel, or only one
 * queued in the CRM whose create-order never left): cancelling in Shopify is enough — once the CRM has seen the
 * cancel it never sends the order. At the warehouse: only while the warehouse allows a cancel (FHB `pending`,
 * euShipments before pickup), and a person cancels it there too. Being sent, an unknown send result, held, picked or
 * shipped: no — the customer refuses the parcel instead.
 */
export function cancelStateOf(
  order: { status: string; cancelledInShopify: boolean },
  shipments: CancelShipment[],
  shippedOutside: boolean,
): CancelState {
  const cancelled_in_shopify = order.cancelledInShopify;
  const no = (reason: CancelState["reason"]): CancelState => ({
    possible: false,
    needs_warehouse_cancel: false,
    cancelled_in_shopify,
    reason,
  });
  if (order.status === "CANCELLED") return no("already_cancelled");
  if (shippedOutside || SHIPPED.has(order.status) || order.status === "FULFILLED_EXTERNALLY")
    return no("shipped");
  if (shipments.some((f) => SHIPPED.has(f.status))) return no("shipped");
  const queued = shipments.filter((f) => f.status === "QUEUED");
  if (shipments.some((f) => f.status === "SUBMITTING") || queued.some((f) => f.sending === "yes"))
    return no("being_sent");
  if (queued.some((f) => f.sending === "unknown")) return no("unknown");
  const atWarehouse = shipments.filter((f) => f.status !== "QUEUED");
  if (atWarehouse.some((f) => !f.warehouseAllows)) return no("warehouse_processing");
  return atWarehouse.length
    ? {
        possible: true,
        needs_warehouse_cancel: true,
        cancelled_in_shopify,
        reason: "at_warehouse_cancellable",
      }
    : { possible: true, needs_warehouse_cancel: false, cancelled_in_shopify, reason: "not_sent_yet" };
}

export type Allocation =
  "reserved" | "awaiting_stock" | "picked" | "shipped" | "cancelled" | "on_hold" | "unknown";

/** Pure: a line's allocation from the order, whether this line waits for stock, and the parcel carrying it. */
export function allocationOf(
  order: { status: string },
  lineWaitsForStock: boolean,
  shipment: { status: string; shippedAt: Date | null } | null,
): Allocation {
  if (order.status === "CANCELLED") return "cancelled";
  if (shipment) {
    if (SHIPPED.has(shipment.status)) return "shipped";
    // A courier exception counts as shipped only once the parcel left.
    if (shipment.status === "EXCEPTION") return shipment.shippedAt ? "shipped" : "on_hold";
    if (shipment.status === "PROCESSING") return "picked";
    if (shipment.status === "UNKNOWN") return "unknown";
    return "reserved";
  }
  if (order.status === "FULFILLED_EXTERNALLY" || SHIPPED.has(order.status)) return "shipped";
  if (lineWaitsForStock) return "awaiting_stock";
  if (HELD.has(order.status)) return "on_hold";
  return "reserved";
}

const PUBLIC_SHIPMENT_STATUS: Record<string, string> = {
  QUEUED: "at_warehouse",
  SUBMITTING: "at_warehouse",
  ACCEPTED: "at_warehouse",
  PROCESSING: "packing",
  SHIPPED: "shipped",
  DELIVERED: "delivered",
  COD_PAID: "delivered",
  RETURNING: "returning",
  RETURN_RECEIVED: "returned",
};

const norm = (v: string) => v.replace(/\s+/g, "").toLowerCase();

/**
 * Every order a caller may mean: its number (exact, case-insensitive, "#" optional) and its e-mail, compared like the
 * GET (spaces and case do not matter), most recent first. ALL of them (no limit): the cancel refuses when more than one
 * fits rather than pick one.
 */
export async function findOrderByNumberAndEmail(accountId: string, rawNumber: string, email: string) {
  const n = rawNumber.trim().replace(/^#+/, "");
  if (!ORDER_NUMBER.test(n) || !email.trim()) return [];
  const orders = await accountDb(accountId).order.findMany({
    where: {
      OR: [
        { number: { equals: escapeLike(n), mode: "insensitive" } },
        { number: { equals: escapeLike(`#${n}`), mode: "insensitive" } },
      ],
    },
    orderBy: [{ placedAt: "desc" }, { id: "asc" }],
    select: { id: true, number: true, email: true },
  });
  return orders.filter((o) => norm(o.email ?? "") === norm(email));
}

export async function orderStatus(
  accountId: string,
  rawNumber: string,
  verify: { email?: string | null; zip?: string | null; orderId?: string } = {},
) {
  const n = rawNumber.trim().replace(/^#+/, "");
  if (!ORDER_NUMBER.test(n)) return null;
  const orders = await accountDb(accountId).order.findMany({
    where: {
      // orderId: exactly this order (the cancel describes the order it refused, never a re-resolved one).
      ...(verify.orderId ? { id: verify.orderId } : {}),
      OR: [
        { number: { equals: escapeLike(n), mode: "insensitive" } },
        { number: { equals: escapeLike(`#${n}`), mode: "insensitive" } },
      ],
    },
    orderBy: { placedAt: "desc" },
    take: 5,
    select: {
      number: true,
      status: true,
      placedAt: true,
      updatedAt: true,
      cancelledAt: true,
      email: true,
      shippingAddress: true,
      raw: true,
      shopifyWriteBacks: {
        where: { kind: "FULFIL", status: "SENT", shopifyFulfillmentGid: { not: null } },
        select: { shopifyFulfillmentGid: true },
      },
      store: { select: { name: true } },
      botCancel: { select: { id: true } },
      stockWait: { select: { missingLineIds: true } },
      lines: {
        select: { id: true, sku: true, title: true, quantity: true, product: { select: { sku: true } } },
        orderBy: { id: "asc" },
      },
      fulfillments: {
        select: {
          id: true,
          status: true,
          rawStatus: true,
          submittedAt: true,
          createdAt: true,
          carrier: true,
          trackingNumbers: true,
          manualShipment: { select: { id: true } },
          outboundRequests: {
            where: { operation: { in: ["fhb.order.create", "eushipments.createOrder"] } },
            select: { status: true },
          },
          // When the warehouse's current status was first seen (its events, newest first).
          events: {
            // The warehouse's own status reports only: courier messages and Shopify write-back notes carry a rawStatus too.
            where: { rawStatus: { not: null }, source: { notIn: [COURIER_SOURCE, "shopify.writeback"] } },
            select: { rawStatus: true, occurredAt: true },
            orderBy: { occurredAt: "desc" },
            take: 20,
          },
          shippedAt: true,
          deliveredAt: true,
          updatedAt: true,
          connection: { select: { name: true, type: true } },
          lines: { select: { orderLineId: true } },
        },
        orderBy: { createdAt: "asc" },
      },
    },
  });
  // With a check value, only the order it fits (never which part failed).
  const fits = (o: (typeof orders)[number]) =>
    (!verify.email || norm(o.email ?? "") === norm(verify.email)) &&
    (!verify.zip ||
      norm(String((o.shippingAddress as { zip?: unknown } | null)?.zip ?? "")) === norm(verify.zip));
  const matching = orders.filter(fits);
  const o = matching[0];
  if (!o) return null;
  const live = o.fulfillments.filter((f) => !INACTIVE.has(f.status));
  const missing = new Set(o.stockWait?.missingLineIds ?? []);
  // The parcel carrying a line: the one listing it, else (older parcels without lines) the order's live parcel.
  const parcelOf = (lineId: string) =>
    live.find((f) => f.lines.some((l) => l.orderLineId === lineId)) ??
    live.find((f) => f.lines.length === 0) ??
    null;
  const updated = [o.updatedAt, ...o.fulfillments.map((f) => f.updatedAt)].sort(
    (a, b) => b.getTime() - a.getTime(),
  )[0]!;
  const waits = !!o.stockWait && !live.length;
  // Only the e-mail is strong enough for tracking numbers (a postcode covers a whole town and is easy to guess).
  const verified = !!verify.email;
  const ourFulfils = o.shopifyWriteBacks.map((w) => w.shopifyFulfillmentGid!);
  // Shipped outside the CRM (before it, or by hand in Shopify): the parcels Shopify knows, with their tracking. Never
  // a fulfillment the CRM itself wrote (its shipment may have been cancelled since — "Няма наличност"), and nothing
  // when the stored list is unknown (an older import, or a full page that may hide more).
  const stored = ShopifyFulfillments.safeParse((o.raw as { fulfillments?: unknown } | null)?.fulfillments);
  const foreign = live.length ? [] : (foreignShopifyFulfillments(o.raw, new Set(ourFulfils)) ?? []);
  const shopifyParcels = (stored.success ? (stored.data ?? []) : [])
    .filter((f) => f.status === "SUCCESS" && foreign.includes(f.id))
    .map((f) => ({
      source: "shopify" as const,
      warehouse: null,
      status: "shipped",
      carrier: f.trackingInfo?.find((t) => t.company)?.company ?? null,
      tracking_numbers: verified
        ? (f.trackingInfo ?? []).map((t) => t.number).filter((x): x is string => !!x)
        : [],
      shipped_at: null,
      delivered_at: null,
      warehouse_status_raw: null,
      warehouse_status_at: null,
      warehouse_cancellable: false,
    }));
  // Per live parcel, for a cancel: is its create-order on its way (never promise a stop then), and does the warehouse
  // still allow a cancel (the same rule as „Откажи в склада“).
  const cancelOf = (f: (typeof live)[number]): CancelShipment => {
    const st = new Set(f.outboundRequests.map((r) => r.status));
    return {
      status: f.status,
      sending: st.has("UNCERTAIN") ? "unknown" : st.has("SENDING") || st.has("SENT") ? "yes" : "no",
      warehouseAllows:
        warehouseCancelRefusal({
          status: f.status,
          rawStatus: f.rawStatus,
          submittedAt: f.submittedAt,
          createdAt: f.createdAt,
          connectionType: f.connection.type,
          label: !!f.manualShipment,
        }) === null,
    };
  };
  /** Since when the parcel has had its current warehouse status (the oldest event in the newest run of it). */
  const statusSince = (f: (typeof live)[number]) => {
    let at: Date | null = null;
    for (const e of f.events) {
      if (e.rawStatus !== f.rawStatus) break;
      at = e.occurredAt;
    }
    return at?.toISOString() ?? null;
  };
  return {
    order_number: o.number.replace(/^#+/, ""),
    status: publicOrderStatus(o.status, waits),
    store: o.store?.name ?? null,
    placed_at: o.placedAt.toISOString(),
    items: o.lines.map((l) => ({
      sku: l.product?.sku ?? l.sku,
      name: l.title,
      qty: l.quantity,
      // A stock-wait record without its line list ("all of it") counts every line.
      allocation: allocationOf(o, waits && (missing.size === 0 || missing.has(l.id)), parcelOf(l.id)),
      expected_ship_date: null,
    })),
    // Tracking numbers only to a caller who showed the order is theirs (e-mail only; a postcode is
    // not enough): order numbers run in
    // sequence, and a carrier's tracking page may show the recipient.
    verified,
    shipments: [
      ...live.map((f) => ({
        source: "warehouse" as const,
        warehouse: f.connection.name as string | null,
        status: PUBLIC_SHIPMENT_STATUS[f.status] ?? "on_hold",
        carrier: f.carrier,
        tracking_numbers: verified ? f.trackingNumbers : [],
        shipped_at: f.shippedAt?.toISOString() ?? null,
        delivered_at: f.deliveredAt?.toISOString() ?? null,
        // As the warehouse reports it (FHB "pending", euShipments "Awaiting pickup" …), and since when.
        warehouse_status_raw: f.rawStatus?.slice(0, 100) ?? null,
        warehouse_status_at: statusSince(f),
        warehouse_cancellable: shipmentCancellable(cancelOf(f)),
      })),
      ...shopifyParcels,
    ],
    cancel: {
      ...cancelStateOf(
        { status: o.status, cancelledInShopify: !!o.cancelledAt },
        live.map(cancelOf),
        shopifyParcels.length > 0,
      ),
      // Cancelled by the support bot (POST /orders/{number}/cancel).
      bot_cancelled: !!o.botCancel,
    },
    other_orders_with_this_number: matching.length - 1,
    updated_at: updated.toISOString(),
  };
}
