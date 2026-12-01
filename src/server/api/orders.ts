import { ShopifyOrder } from "@/integrations/shopify/orders";
import { foreignShopifyFulfillments } from "@/lib/shopify-fulfillments";
import { accountDb } from "@/server/db/client";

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

export async function orderStatus(
  accountId: string,
  rawNumber: string,
  verify: { email?: string | null; zip?: string | null } = {},
) {
  const n = rawNumber.trim().replace(/^#+/, "");
  if (!ORDER_NUMBER.test(n)) return null;
  const orders = await accountDb(accountId).order.findMany({
    where: {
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
      email: true,
      shippingAddress: true,
      raw: true,
      shopifyWriteBacks: {
        where: { kind: "FULFIL", status: "SENT", shopifyFulfillmentGid: { not: null } },
        select: { shopifyFulfillmentGid: true },
      },
      store: { select: { name: true } },
      stockWait: { select: { missingLineIds: true } },
      lines: {
        select: { id: true, sku: true, title: true, quantity: true, product: { select: { sku: true } } },
        orderBy: { id: "asc" },
      },
      fulfillments: {
        select: {
          id: true,
          status: true,
          carrier: true,
          trackingNumbers: true,
          shippedAt: true,
          deliveredAt: true,
          updatedAt: true,
          connection: { select: { name: true } },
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
    }));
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
      })),
      ...shopifyParcels,
    ],
    other_orders_with_this_number: matching.length - 1,
    updated_at: updated.toISOString(),
  };
}
