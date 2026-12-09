import { z } from "zod";
import type { CrmOrderStatus, OutboundStatus, Prisma } from "@/generated/prisma/client";
import { safeTimeZone, zonedDay, zonedDayStart } from "@/lib/tz";
import { recordAudit } from "@/server/audit";
import { assertCan } from "@/server/auth/rbac";
import { accountDb, withAccountTransaction } from "@/server/db/client";
import { BOT_CANCEL_FROM, transition } from "@/server/pipeline";
import { shopifyPaymentOf } from "@/server/shopify/payment-facts";
import { syncStockWait } from "@/server/stock/waiting";
import type { ScopedActor } from "@/server/stores";
import type { ApiCaller } from "./keys";
import { findOrderByNumberAndEmail } from "./orders";

/**
 * The support bot's auto-cancel (owner decision 2026-12-08; docs/api/README.md "Auto-cancel by the support bot").
 * The bot (Gorgias + n8n) may cancel an order the customer asked to cancel ONLY while nobody in the CRM has
 * approved it or worked on it; it sends its own Telegram message for a person to review the ticket anyway.
 *
 *  - Off by default; an OWNER turns it on and sets a daily cap (Account.settings.botAutoCancel, audit-logged).
 *  - One transaction with the Order row locked (the same lock approve / hold / submit take): the decision and the
 *    move to CANCELLED (pipeline cause "bot_cancel", actor system) can never interleave with an approve.
 *  - Shopify is written by the ShopifyOrderCancel sender (src/server/shopify/order-cancel-write.ts) under the store's
 *    writeBackMode: cancel WITHOUT refund, restock, notify the customer, the ticket link in the staff note and the
 *    order note, two tags. The API never refunds (refundMethod originalPaymentMethodsRefund: false, a safety net).
 *  - Orders with any money received are NEVER auto-cancelled (owner change 2026-12-09): 409 reason "prepaid" with a
 *    Telegram note for a person to cancel and refund it (moneyReceived(): Order.paymentMethod = PREPAID — the import's
 *    classification of the Shopify gateways against the store's COD gateway list, src/server/shopify/payment.ts, or a
 *    person's COD override — or a partly paid COD order: Shopify's outstanding amount, or the COD to collect, below
 *    the total, e.g. a gift card / deposit). Every refusal of such an order carries the note, whatever its reason.
 *    The sender checks again (CRM + Shopify's received amount) right before orderCancel.
 *  - Idempotent: a repeat for an order this bot already cancelled answers the same, changes nothing.
 */

export const BOT_CANCEL_SOURCE = "api.bot_cancel";
export const BOT_CANCEL_TASK = "bot_cancelled_check_ticket";
export const PREPAID_TITLE_PREFIX = "ПЛАТЕНА - ВАЖНО!";
/** The refusal's Telegram note for a (partly) paid order (owner wording 2026-12-09): never auto-cancelled. */
export const PREPAID_REFUSAL_TELEGRAM_NOTE =
  "ПЛАТЕНА - ВАЖНО! Поръчката е предплатена — не е анулирана автоматично. Служител трябва да я прегледа, да я анулира и да върне парите с refund в Shopify.";

// ───────────────────────── settings ─────────────────────────

export const BOT_CANCEL_DEFAULTS = { enabled: false, dailyCap: 20 } as const;
export const BOT_CANCEL_CAP_MAX = 500;

export const BotCancelSettingsInput = z.object({
  enabled: z.boolean(),
  dailyCap: z.number().int().min(1).max(BOT_CANCEL_CAP_MAX),
});
export type BotCancelSettings = z.infer<typeof BotCancelSettingsInput>;

/** Pure: the setting from Account.settings (anything missing or malformed: the defaults — off). */
export function botCancelSettingsOf(settings: unknown): BotCancelSettings {
  const raw = (settings && typeof settings === "object" ? (settings as Record<string, unknown>) : {})
    .botAutoCancel;
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const cap = BotCancelSettingsInput.shape.dailyCap.safeParse(r.dailyCap);
  return { enabled: r.enabled === true, dailyCap: cap.success ? cap.data : BOT_CANCEL_DEFAULTS.dailyCap };
}

export async function getBotCancelSettings(accountId: string) {
  const a = await accountDb(accountId).account.findUnique({
    where: { id: accountId },
    select: { settings: true, timezone: true },
  });
  return { ...botCancelSettingsOf(a?.settings), timezone: safeTimeZone(a?.timezone) };
}

/** Turn the auto-cancel on / off and set the daily cap — OWNER only, audit-logged. */
export async function saveBotCancelSettings(actor: ScopedActor, raw: z.input<typeof BotCancelSettingsInput>) {
  assertCan(actor.role, "api.writeKeys");
  const input = BotCancelSettingsInput.parse(raw);
  const before = await withAccountTransaction(actor.accountId, async (tx, { lockKey }) => {
    // Read-modify-write of the settings JSON: one writer at a time.
    await lockKey("account-settings");
    const a = await tx.account.findUniqueOrThrow({
      where: { id: actor.accountId },
      select: { settings: true },
    });
    const current =
      a.settings && typeof a.settings === "object" && !Array.isArray(a.settings)
        ? (a.settings as Record<string, unknown>)
        : {};
    await tx.account.update({
      where: { id: actor.accountId },
      data: { settings: { ...current, botAutoCancel: input } as Prisma.InputJsonValue },
    });
    return botCancelSettingsOf(current);
  });
  await recordAudit({
    accountId: actor.accountId,
    userId: actor.userId,
    action: "api.bot_cancel.settings",
    entityType: "Account",
    entityId: actor.accountId,
    before,
    after: input,
    ip: actor.ip,
    userAgent: actor.userAgent,
  });
  return input;
}

// ───────────────────────── the request ─────────────────────────

/** Whitespace, backslashes and control characters: never in a ticket link (it goes into Shopify notes as is). */
// eslint-disable-next-line no-control-regex -- control characters are exactly what this rejects
const UNSAFE_URL_CHARS = /[\s\\\u0000-\u001f\u007f]/;

/**
 * Pure: an https URL on a Gorgias host (*.gorgias.com, never bare gorgias.com), no credentials or port, and given
 * exactly in its normalised form (`new URL(v).href === v`): what is stored and sent to Shopify is exactly what was
 * checked, so nothing can ride along in the text (owner audit 2026-12-08).
 */
export function isGorgiasTicketUrl(v: string) {
  if (UNSAFE_URL_CHARS.test(v)) return false;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  return (
    u.protocol === "https:" &&
    !u.username &&
    !u.password &&
    !u.port &&
    host.endsWith(".gorgias.com") &&
    host.length > ".gorgias.com".length &&
    u.href === v
  );
}

export const BotCancelInput = z.object({
  email: z.string().trim().min(3).max(200),
  // Not trimmed: the value is checked, stored and sent exactly as given.
  ticket_url: z.string().max(300).refine(isGorgiasTicketUrl, "an https URL on a *.gorgias.com host"),
  reason: z
    .string()
    .trim()
    .max(200)
    .optional()
    .transform((v) => v || null),
});
export type BotCancelInput = z.output<typeof BotCancelInput>;

export type RefusalReason =
  | "already_cancelled"
  | "approved"
  | "on_hold"
  | "employee_working"
  | "has_shipment"
  | "not_shopify"
  | "ambiguous"
  | "prepaid";

export type ShopifySide = "pending" | "done" | "dry_run" | "not_sent" | "failed";

/** Pure: the Shopify side of a bot cancel as the API reports it. */
export function shopifySideOf(status: OutboundStatus): ShopifySide {
  switch (status) {
    case "SENT":
      return "done";
    case "DRY_RUN_RECORDED":
      return "dry_run";
    case "REFUSED":
      return "not_sent";
    case "FAILED":
    case "UNCERTAIN":
      return "failed";
    default:
      return "pending";
  }
}

export type BotCancelOutcome =
  | { kind: "not_found" }
  | { kind: "disabled" }
  | { kind: "cap_reached"; cap: number }
  /** orderId: the exact order refused (null when the number + e-mail fit several orders). */
  | {
      kind: "refused";
      reason: RefusalReason;
      orderNumber: string;
      orderId: string | null;
      /** For the bot's Telegram message: the order is (partly) paid, whatever the reason; else null. */
      telegramNote: string | null;
    }
  | {
      kind: "cancelled" | "repeat";
      orderNumber: string;
      shopify: ShopifySide;
    };

/**
 * Pure: the success / repeat body. `prepaid` and `telegram_note` are always false / null since 2026-12-09 (a paid
 * order is refused); kept for compatibility with the bot's workflow.
 */
export const successBody = (o: { orderNumber: string; shopify: ShopifySide }) => ({
  status: "cancelled_in_crm" as const,
  shopify: o.shopify,
  prepaid: false,
  order_number: o.orderNumber.replace(/^#+/, ""),
  telegram_note: null,
});

const num = (v: unknown) => {
  const n = Number(v == null ? NaN : String(v));
  return Number.isFinite(n) ? n : null;
};

/**
 * Pure: has the customer paid anything on this order? PREPAID in the CRM; or a COD order paid in part (a gift card,
 * a deposit): the COD to collect, or Shopify's outstanding amount (stored payload), below the order total. Half a
 * cent of tolerance for rounding.
 */
export function moneyReceived(o: {
  paymentMethod: string;
  total: unknown;
  codAmount: unknown;
  raw: unknown;
}): boolean {
  if (o.paymentMethod === "PREPAID") return true;
  const total = num(o.total);
  if (total === null || total <= 0) return false;
  const cod = num(o.codAmount);
  if (cod !== null && cod < total - 0.005) return true;
  const outstanding = shopifyPaymentOf(o.raw)?.outstanding ?? null;
  return outstanding !== null && outstanding < total - 0.005;
}

const HOLDS: readonly CrmOrderStatus[] = ["ON_HOLD", "QTY_HOLD"];

/**
 * Pure: why the bot may not cancel an order in this state (null = it may, as far as status and shipments go). The
 * employee check comes on top (database).
 */
export function refusalOf(o: {
  status: CrmOrderStatus;
  cancelledAt: Date | null;
  shopify: boolean;
  shipments: number;
}): RefusalReason | null {
  if (o.status === "CANCELLED" || o.cancelledAt) return "already_cancelled";
  if (!o.shopify) return "not_shopify";
  if (HOLDS.includes(o.status)) return "on_hold";
  if (o.shipments > 0 || o.status === "FULFILLED_EXTERNALLY") return "has_shipment";
  if (!BOT_CANCEL_FROM.includes(o.status)) return "approved";
  return null;
}

type Tx = Prisma.TransactionClient;

/**
 * Has a person worked on this order? Any of: a pipeline move by a user (hold, release, approve, cancel…), a review
 * session (opened by an address edit or a decision), a payment / COD change, a phone waiver, a warehouse choice, a
 * product chosen for a line, a comment, a tag change a person asked for (e.g. "Потвърди"), or any audit entry a person
 * made on the order (address, office, payment, lines…).
 */
export async function employeeWorkedOn(tx: Tx, accountId: string, orderId: string) {
  const checks: (() => Promise<number>)[] = [
    () =>
      tx.orderEvent.count({
        where: { accountId, orderId, OR: [{ actorType: "user" }, { userId: { not: null } }] },
      }),
    () => tx.review.count({ where: { accountId, orderId, reviewerId: { not: null } } }),
    () => tx.orderCodOverride.count({ where: { accountId, orderId } }),
    () => tx.orderPhoneWaiver.count({ where: { accountId, orderId } }),
    () => tx.orderWarehouseChoice.count({ where: { accountId, orderId } }),
    () => tx.orderLineProductChoice.count({ where: { accountId, orderLine: { orderId } } }),
    () => tx.orderComment.count({ where: { accountId, orderId } }),
    () => tx.shopifyTagWrite.count({ where: { accountId, orderId, createdById: { not: null } } }),
    () =>
      tx.auditLog.count({
        where: { accountId, entityType: "Order", entityId: orderId, userId: { not: null } },
      }),
  ];
  // One after the other on the transaction's connection; the first hit decides.
  for (const check of checks) if ((await check()) > 0) return true;
  return false;
}

/** The start of today (the account's time zone): the daily cap counts bot cancels since then. */
export const capDayStart = (now: Date, timezone: string) => zonedDayStart(zonedDay(now, timezone), timezone);

const taskOf = (o: { number: string; ticketUrl: string; reason: string | null }) => {
  const number = o.number.replace(/^#+/, "");
  const title = `Анулирана от Gorgias бот: ${number} — прегледайте тикета`;
  const body = [
    "Ботът за поддръжка анулира поръчката по молба на клиента (преди одобрение в CRM). Прегледайте тикета.",
    `Тикет: ${o.ticketUrl}`,
    ...(o.reason ? [`Причина (бот): ${o.reason}`] : []),
  ].join("\n");
  return { title, body };
};

/** POST /api/v1/orders/{number}/cancel. See the module comment. */
export async function botCancelOrder(
  caller: ApiCaller,
  rawNumber: string,
  input: BotCancelInput,
  now: Date = new Date(),
): Promise<BotCancelOutcome> {
  const { accountId } = caller;
  const matches = await findOrderByNumberAndEmail(accountId, rawNumber, input.email);
  const found = matches[0];
  if (!found) return { kind: "not_found" };
  // The same number and e-mail on several orders (several stores): never guess which one the customer means.
  if (matches.length > 1)
    return {
      kind: "refused",
      reason: "ambiguous",
      orderNumber: found.number,
      orderId: null,
      telegramNote: null,
    };

  const existing = () =>
    accountDb(accountId).shopifyOrderCancel.findUnique({
      where: { accountId_orderId: { accountId, orderId: found.id } },
      select: { status: true },
    });
  const repeat = (r: { status: OutboundStatus }): BotCancelOutcome => ({
    kind: "repeat",
    orderNumber: found.number,
    shopify: shopifySideOf(r.status),
  });
  const already = await existing();
  if (already) return repeat(already);

  const settings = await getBotCancelSettings(accountId);
  if (!settings.enabled) return { kind: "disabled" };

  const result = await withAccountTransaction(accountId, async (tx, { lockForUpdate, lockKey }) => {
    // The cap is counted and taken under one lock (two bot calls at once never both take the last slot); then the
    // order row, the lock approve / hold / submit take.
    await lockKey("bot-cancel-cap");
    await lockForUpdate("Order", found.id);
    const again = await tx.shopifyOrderCancel.findUnique({
      where: { accountId_orderId: { accountId, orderId: found.id } },
      select: { status: true },
    });
    if (again) return repeat(again);
    const order = await tx.order.findUniqueOrThrow({
      where: { id: found.id },
      select: {
        id: true,
        number: true,
        status: true,
        cancelledAt: true,
        source: true,
        storeId: true,
        shopifyOrderGid: true,
        paymentMethod: true,
        total: true,
        codAmount: true,
        raw: true,
        _count: { select: { fulfillments: true } },
        manualShipment: { select: { id: true } },
      },
    });
    const paid = moneyReceived(order);
    // The Telegram note goes with EVERY refusal of a (partly) paid order, whatever the reason.
    const refuse = (reason: RefusalReason): BotCancelOutcome => ({
      kind: "refused",
      reason,
      orderNumber: order.number,
      orderId: order.id,
      telegramNote: paid ? PREPAID_REFUSAL_TELEGRAM_NOTE : null,
    });
    const refusal = refusalOf({
      status: order.status,
      cancelledAt: order.cancelledAt,
      shopify: order.source === "SHOPIFY" && !!order.storeId && !!order.shopifyOrderGid,
      shipments: order._count.fulfillments + (order.manualShipment ? 1 : 0),
    });
    if (refusal) return refuse(refusal);
    if (await employeeWorkedOn(tx, accountId, order.id)) return refuse("employee_working");
    // Owner change 2026-12-09: money was taken — a person cancels and refunds it, never the bot. Nothing is written.
    if (paid) return refuse("prepaid");

    const today = await tx.shopifyOrderCancel.count({
      where: { accountId, createdAt: { gte: capDayStart(now, settings.timezone) } },
    });
    if (today >= settings.dailyCap) return { kind: "cap_reached" as const, cap: settings.dailyCap };

    const moved = await transition(tx, {
      orderId: order.id,
      to: "CANCELLED",
      cause: "bot_cancel",
      actor: { kind: "system" },
      source: BOT_CANCEL_SOURCE,
      reason: input.ticket_url,
      meta: { apiKeyId: caller.keyId, ...(input.reason ? { botReason: input.reason } : {}) },
      mode: "follow",
    });
    // The row is locked and its status checked above: a refusal here means the rule table disagrees.
    if (!moved.changed) return refuse("approved");
    // The missing-stock flow (if any) ends with the order.
    await syncStockWait(tx, accountId, order.id);
    const row = await tx.shopifyOrderCancel.create({
      data: {
        accountId,
        storeId: order.storeId!,
        orderId: order.id,
        ticketUrl: input.ticket_url,
        reason: input.reason,
        // Always false since 2026-12-09 (a paid order is refused above); the column is kept for compatibility.
        prepaid: false,
        apiKeyId: caller.keyId,
      },
      select: { id: true, status: true },
    });
    const task = taskOf({ number: order.number, ticketUrl: input.ticket_url, reason: input.reason });
    await tx.alert.create({
      data: {
        accountId,
        kind: BOT_CANCEL_TASK,
        isTask: true,
        severity: "WARNING",
        title: task.title,
        body: task.body.slice(0, 2000),
        entityType: "Order",
        entityId: order.id,
      },
    });
    await tx.auditLog.create({
      data: {
        accountId,
        action: "order.bot_cancelled",
        entityType: "Order",
        entityId: order.id,
        before: { status: moved.from },
        after: {
          status: "CANCELLED",
          apiKeyId: caller.keyId,
          ticketUrl: input.ticket_url,
          orderCancelId: row.id,
        },
      },
    });
    return {
      kind: "cancelled" as const,
      orderNumber: order.number,
      shopify: shopifySideOf(row.status),
    };
  });
  return result;
}
