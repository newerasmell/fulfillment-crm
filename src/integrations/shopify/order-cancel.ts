import { z } from "zod";

/**
 * Cancelling a Shopify order for the support bot (owner decision 2026-12-08), Admin GraphQL API 2026-10. Checked
 * against the 2026-10 Admin schema (Shopify schema tool) and shopify.dev:
 *  - orderCancel(orderId: ID!, reason: OrderCancelReason!, restock: Boolean!, notifyCustomer: Boolean,
 *    refundMethod: OrderCancelRefundMethodInput, staffNote: String) → OrderCancelPayload { job: Job {id done},
 *    orderCancelUserErrors: [OrderCancelUserError! {field message code}]! }. Shopify cancels in a background job:
 *    a payload without user errors means the job was accepted, not that the order is cancelled yet — the sender
 *    reads Order.cancelledAt back before it calls the cancel done. staffNote: at most 255 characters, staff only.
 *  - NO refund, ever: refundMethod is sent as { originalPaymentMethodsRefund: false } — exactly Shopify's documented
 *    example "Cancel an order without refunding" (orderCancel reference, 2026-10). The reference does not say what
 *    happens when refundMethod is left out, so it is never left out. Authorized-but-not-captured payments are voided
 *    by Shopify regardless of this setting (reference); captured money stays with the shop and is refunded by a
 *    person. Since 2026-12-09 an order with money received is never auto-cancelled: the no-refund setting
 *    is kept as a safety net, and the sender reads the received amount right before orderCancel (below).
 *  - Order.totalReceivedSet: MoneyBag! ("the total amount received from the customer before returns") and
 *    Order.displayFinancialStatus: OrderDisplayFinancialStatus (2026-10 schema): read before the cancel — anything
 *    received, or PAID / PARTIALLY_PAID, and the cancel is not sent (a person cancels and refunds it).
 *  - orderUpdate(input: OrderInput! {id, note, …}) → { order, userErrors {field message} }. Notes and tags may still
 *    be changed on a cancelled order (orderCancel reference). Order.note: at most 5000 characters.
 *  - Tags: the existing tagsAdd (./order-tags.ts).
 */

export const BOT_CANCEL_TAGS = ["cancelled-by-gorgias-bot", "human-check-gorgias-ticket"] as const;
export const STAFF_NOTE_MAX = 255;
export const ORDER_NOTE_MAX = 5000;

export const ORDER_CANCEL_READ_QUERY = `#graphql
query OrderCancelRead($id: ID!) {
  order(id: $id) {
    id cancelledAt note tags displayFinancialStatus
    totalReceivedSet { shopMoney { amount currencyCode } }
  }
}`;

export const ORDER_CANCEL_MUTATION = `#graphql
mutation OrderCancel($orderId: ID!, $reason: OrderCancelReason!, $restock: Boolean!, $notifyCustomer: Boolean, $refundMethod: OrderCancelRefundMethodInput!, $staffNote: String) {
  orderCancel(orderId: $orderId, reason: $reason, restock: $restock, notifyCustomer: $notifyCustomer, refundMethod: $refundMethod, staffNote: $staffNote) {
    job { id done }
    orderCancelUserErrors { field message code }
  }
}`;

export const ORDER_NOTE_UPDATE_MUTATION = `#graphql
mutation OrderNoteUpdate($input: OrderInput!) {
  orderUpdate(input: $input) {
    userErrors { field message }
  }
}`;

export const OrderCancelReadSchema = z.object({
  order: z
    .object({
      id: z.string(),
      cancelledAt: z.string().nullable(),
      note: z.string().nullable(),
      tags: z.array(z.string()),
      // Stored raw: an enum value Shopify adds later is never a parse error.
      displayFinancialStatus: z.string().nullable(),
      totalReceivedSet: z.object({
        shopMoney: z.object({ amount: z.string(), currencyCode: z.string() }),
      }),
    })
    .nullable(),
});

/** Pure: has Shopify received money on this order (any amount, or a paid / partly paid status)? */
export function shopifyMoneyReceived(o: {
  displayFinancialStatus: string | null;
  totalReceivedSet: { shopMoney: { amount: string } };
}) {
  const received = Number(o.totalReceivedSet.shopMoney.amount);
  return (
    (Number.isFinite(received) && received > 0.005) ||
    o.displayFinancialStatus === "PAID" ||
    o.displayFinancialStatus === "PARTIALLY_PAID"
  );
}

export const OrderCancelSchema = z.object({
  orderCancel: z
    .object({
      job: z.object({ id: z.string(), done: z.boolean() }).nullable(),
      orderCancelUserErrors: z.array(
        z.object({
          field: z.array(z.string()).nullable(),
          message: z.string(),
          // Stored raw: an enum value Shopify adds later is never a parse error.
          code: z.string().nullable(),
        }),
      ),
    })
    .nullable(),
});

export const OrderNoteUpdateSchema = z.object({
  orderUpdate: z
    .object({
      userErrors: z.array(z.object({ field: z.array(z.string()).nullable(), message: z.string() })),
    })
    .nullable(),
});

/** Pure: the orderCancel variables (no refund, restock, the customer is notified, the ticket link for staff). */
export function orderCancelVariables(orderGid: string, ticketUrl: string) {
  return {
    orderId: orderGid,
    reason: "CUSTOMER",
    restock: true,
    notifyCustomer: true,
    refundMethod: { originalPaymentMethodsRefund: false },
    staffNote: staffNoteFor(ticketUrl),
  };
}

/** Pure: the staff note of the cancel (≤ 255 characters; the ticket URL is ≤ 300, so it may be shortened). */
export function staffNoteFor(ticketUrl: string) {
  const full = `Анулирана от Gorgias бот. Тикет: ${ticketUrl}`;
  if (full.length <= STAFF_NOTE_MAX) return full;
  const bare = `Gorgias: ${ticketUrl}`;
  return bare.length <= STAFF_NOTE_MAX ? bare : bare.slice(0, STAFF_NOTE_MAX);
}

/** Pure: the line appended to the order note. */
export const noteLineFor = (ticketUrl: string) => `Анулирана от Gorgias бот — тикет: ${ticketUrl}`;

export type NotePlan = { kind: "append"; note: string } | { kind: "present" } | { kind: "too_long" };

/**
 * Pure: what to do with the order note. "append": the current note with the ticket line added (the customer's note is
 * kept as it is); "present": the note already carries the ticket link (idempotent — a retry never appends it twice);
 * "too_long": the line would push the note past Shopify's 5000 characters — the note is left alone (the link is still
 * in the cancel's staff note and the CRM task, which says so).
 */
export function notePlan(current: string | null | undefined, ticketUrl: string): NotePlan {
  const note = current ?? "";
  if (note.includes(ticketUrl)) return { kind: "present" };
  const next = note.trim()
    ? `${note.replace(/\s+$/, "")}\n${noteLineFor(ticketUrl)}`
    : noteLineFor(ticketUrl);
  return next.length <= ORDER_NOTE_MAX ? { kind: "append", note: next } : { kind: "too_long" };
}
