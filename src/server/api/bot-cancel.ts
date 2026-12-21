import { z } from "zod";
import type { CrmOrderStatus, OutboundStatus, Prisma } from "@/generated/prisma/client";
import { safeTimeZone, zonedDay, zonedDayStart } from "@/lib/tz";
import { DomainError } from "@/server/accounts";
import { recordAudit } from "@/server/audit";
import { INBOX_REQUEST_TASK_KINDS } from "./inbox-request-kinds";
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
 *  - Circuit breaker (owner decision 2026-12-09): an order total above the owner's per-currency limit is refused
 *    ("high_value", no trip); more than maxPerHour bot cancels in 60 min, or more than maxPerCustomerDay for one order
 *    e-mail in 24 h, refuses the call AND turns the feature off (trippedAt / trippedReason, audit
 *    api.bot_cancel.tripped, one CRITICAL task bot_cancel_tripped) — decided under the same account-wide lock as the
 *    daily cap, so two calls at once never exceed a limit; a FAILED Shopify cancel trips it too (the sender). Only
 *    the OWNER re-enables it (the settings form; saving "on" clears the trip).
 */

export const BOT_CANCEL_SOURCE = "api.bot_cancel";
export const BOT_CANCEL_TASK = "bot_cancelled_check_ticket";
export const PREPAID_TITLE_PREFIX = "ПЛАТЕНА - ВАЖНО!";
/** The refusal's Telegram note for a (partly) paid order (owner wording 2026-12-09): never auto-cancelled. */
export const PREPAID_REFUSAL_TELEGRAM_NOTE =
  "ПЛАТЕНА - ВАЖНО! Поръчката е предплатена — не е анулирана автоматично. Служител трябва да я прегледа, да я анулира и да върне парите с refund в Shopify.";

// ───────────────────────── settings ─────────────────────────

const num = (v: unknown) => {
  const n = Number(v == null ? NaN : String(v));
  return Number.isFinite(n) ? n : null;
};

/**
 * Circuit breaker (owner decision 2026-12-09): more than `maxPerHour` bot cancels in 60 minutes, or more than
 * `maxPerCustomerDay` for one order e-mail in 24 h, refuses the call AND turns the feature off ("tripped"); so does any
 * ShopifyOrderCancel reaching FAILED. An order total above `maxOrderValue[currency]` is refused (no trip); a currency
 * without an entry is not limited. All editable by the OWNER in Настройки → API ключове.
 */
export const BOT_CANCEL_DEFAULTS = {
  enabled: false,
  dailyCap: 20,
  maxPerHour: 5,
  maxPerCustomerDay: 2,
  // ≈ 300 BGN.
  maxOrderValue: { EUR: 150, CZK: 3800 } as Record<string, number>,
} as const;
export const BOT_CANCEL_CAP_MAX = 500;
export const BOT_CANCEL_PER_CUSTOMER_MAX = 100;
export const BOT_CANCEL_VALUE_MAX = 10_000_000;
export const BOT_CANCEL_CURRENCIES_MAX = 50;
export const BOT_CANCEL_TRIPPED_TASK = "bot_cancel_tripped";
export const HOUR_MS = 60 * 60_000;
export const DAY_MS = 24 * HOUR_MS;

export type TripReason = "hourly_burst" | "same_customer" | "shopify_failed";
export const TRIP_REASONS: readonly TripReason[] = ["hourly_burst", "same_customer", "shopify_failed"];

/** ISO 4217 code: three upper-case letters. */
export const CurrencyCode = z.string().regex(/^[A-Z]{3}$/);
const MaxOrderValue = z
  .record(CurrencyCode, z.number().positive().max(BOT_CANCEL_VALUE_MAX))
  .refine((r) => Object.keys(r).length <= BOT_CANCEL_CURRENCIES_MAX, "too many currencies");

export const BotCancelSettingsInput = z.object({
  enabled: z.boolean(),
  dailyCap: z.number().int().min(1).max(BOT_CANCEL_CAP_MAX),
  maxPerHour: z.number().int().min(1).max(BOT_CANCEL_CAP_MAX),
  maxPerCustomerDay: z.number().int().min(1).max(BOT_CANCEL_PER_CUSTOMER_MAX),
  maxOrderValue: MaxOrderValue,
  /**
   * The trip the form showed (null: none). Saving "on" while a NEWER trip happened after the form was loaded is
   * refused (`tripped_meanwhile`): a re-enable is always a decision about the trip the owner has seen. Required.
   */
  seenTrippedAt: z.string().max(40).nullable(),
});

/** What tripped the breaker: order numbers only (no e-mail, no other customer data). */
export type BotCancelTripDetail = { orders: string[]; limit: number | null; error: string | null };

export type BotCancelSettings = {
  enabled: boolean;
  dailyCap: number;
  maxPerHour: number;
  maxPerCustomerDay: number;
  maxOrderValue: Record<string, number>;
  trippedAt: string | null;
  trippedReason: TripReason | null;
  trippedDetail: BotCancelTripDetail | null;
  /**
   * Shopify failures (FAILED ShopifyOrderCancel rows) last changed before this time are settled: the owner re-enabled
   * after them. The sweep trips for any later one that has not tripped the breaker (sweepOrderCancels).
   */
  failuresSettledAt: string | null;
};

const intOr = (schema: z.ZodType<number>, v: unknown, d: number) => {
  const r = schema.safeParse(v);
  return r.success ? r.data : d;
};

function tripDetailOf(v: unknown): BotCancelTripDetail | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  return {
    orders: Array.isArray(r.orders)
      ? r.orders.filter((x): x is string => typeof x === "string").slice(0, 20)
      : [],
    limit: typeof r.limit === "number" ? r.limit : null,
    error: typeof r.error === "string" ? r.error.slice(0, 80) : null,
  };
}

/** Pure: the setting from Account.settings (anything missing or malformed: the defaults — off). */
export function botCancelSettingsOf(settings: unknown): BotCancelSettings {
  const raw = (settings && typeof settings === "object" ? (settings as Record<string, unknown>) : {})
    .botAutoCancel;
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const s = BotCancelSettingsInput.shape;
  // A stored table is taken entry by entry (a bad entry is dropped); none stored at all: the defaults.
  const values =
    r.maxOrderValue && typeof r.maxOrderValue === "object" && !Array.isArray(r.maxOrderValue)
      ? Object.fromEntries(
          Object.entries(r.maxOrderValue as Record<string, unknown>).filter(
            ([k, v]) => CurrencyCode.safeParse(k).success && s.maxOrderValue.safeParse({ [k]: v }).success,
          ),
        )
      : { ...BOT_CANCEL_DEFAULTS.maxOrderValue };
  const trippedAt =
    typeof r.trippedAt === "string" && !Number.isNaN(Date.parse(r.trippedAt)) ? r.trippedAt : null;
  const trippedReason = TRIP_REASONS.includes(r.trippedReason as TripReason)
    ? (r.trippedReason as TripReason)
    : null;
  return {
    enabled: r.enabled === true,
    dailyCap: intOr(s.dailyCap, r.dailyCap, BOT_CANCEL_DEFAULTS.dailyCap),
    maxPerHour: intOr(s.maxPerHour, r.maxPerHour, BOT_CANCEL_DEFAULTS.maxPerHour),
    maxPerCustomerDay: intOr(s.maxPerCustomerDay, r.maxPerCustomerDay, BOT_CANCEL_DEFAULTS.maxPerCustomerDay),
    maxOrderValue: values as Record<string, number>,
    trippedAt: trippedAt && trippedReason ? trippedAt : null,
    trippedReason: trippedAt && trippedReason ? trippedReason : null,
    trippedDetail: trippedAt && trippedReason ? tripDetailOf(r.trippedDetail) : null,
    failuresSettledAt:
      typeof r.failuresSettledAt === "string" && !Number.isNaN(Date.parse(r.failuresSettledAt))
        ? r.failuresSettledAt
        : null,
  };
}

export async function getBotCancelSettings(accountId: string) {
  const a = await accountDb(accountId).account.findUnique({
    where: { id: accountId },
    select: { settings: true, timezone: true },
  });
  return { ...botCancelSettingsOf(a?.settings), timezone: safeTimeZone(a?.timezone) };
}

type Tx = Prisma.TransactionClient;

const settingsObject = (v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** Stored shape (no nulls for an untripped setting). */
function stored(s: BotCancelSettings) {
  const { trippedAt, trippedReason, trippedDetail, failuresSettledAt, ...rest } = s;
  return {
    ...rest,
    ...(trippedAt ? { trippedAt, trippedReason, trippedDetail } : {}),
    ...(failuresSettledAt ? { failuresSettledAt } : {}),
  };
}

/**
 * "Settled until now": the later of this clock and the newest FAILED row's updatedAt (which the writing process's
 * clock set) — a row already FAILED is never newer than the settled time, whatever the two clocks say.
 */
async function settledNow(tx: Tx, accountId: string) {
  const newest = await tx.shopifyOrderCancel.findFirst({
    where: { accountId, status: "FAILED" },
    orderBy: { updatedAt: "desc" },
    select: { updatedAt: true },
  });
  return new Date(Math.max(Date.now(), newest?.updatedAt.getTime() ?? 0)).toISOString();
}

/**
 * The breaker's self-healing starts from `failuresSettledAt`: an account without one (configured before it existed)
 * gets it once, under the same locks as a save — its earlier failures are settled, nothing trips. Returns true when
 * it was written.
 */
export async function initFailuresSettled(accountId: string) {
  return withAccountTransaction(accountId, async (tx, { lockKey }) => {
    await lockKey("bot-cancel-cap");
    await lockKey("account-settings");
    const a = await tx.account.findUniqueOrThrow({ where: { id: accountId }, select: { settings: true } });
    const current = settingsObject(a.settings);
    const prev = botCancelSettingsOf(current);
    if (prev.failuresSettledAt) return false;
    const next = { ...prev, failuresSettledAt: await settledNow(tx, accountId) };
    await tx.account.update({
      where: { id: accountId },
      data: { settings: { ...current, botAutoCancel: stored(next) } as Prisma.InputJsonValue },
    });
    return true;
  });
}

/**
 * Turn the auto-cancel on / off and set its limits — OWNER only, audit-logged. Saving with enabled=true clears a trip
 * (and resolves its task); saving off keeps it (later calls still answer auto_cancel_tripped).
 */
export async function saveBotCancelSettings(actor: ScopedActor, raw: z.input<typeof BotCancelSettingsInput>) {
  assertCan(actor.role, "api.writeKeys");
  const input = BotCancelSettingsInput.parse(raw);
  const { before, after } = await withAccountTransaction(actor.accountId, async (tx, { lockKey }) => {
    // Read-modify-write of the settings JSON: one writer at a time. Same lock order as a trip (cap → settings).
    await lockKey("bot-cancel-cap");
    await lockKey("account-settings");
    const a = await tx.account.findUniqueOrThrow({
      where: { id: actor.accountId },
      select: { settings: true },
    });
    const current = settingsObject(a.settings);
    const prev = botCancelSettingsOf(current);
    if (input.enabled && prev.trippedAt && input.seenTrippedAt !== prev.trippedAt)
      throw new DomainError("tripped_meanwhile", "The auto-cancel tripped after this form was loaded.");
    const clear = input.enabled && !!prev.trippedAt;
    const next: BotCancelSettings = {
      enabled: input.enabled,
      dailyCap: input.dailyCap,
      maxPerHour: input.maxPerHour,
      maxPerCustomerDay: input.maxPerCustomerDay,
      maxOrderValue: input.maxOrderValue,
      trippedAt: clear ? null : prev.trippedAt,
      trippedReason: clear ? null : prev.trippedReason,
      trippedDetail: clear ? null : prev.trippedDetail,
      // Re-enabled after checking: the Shopify failures until now are settled (the sweep never re-trips on them).
      // Also set on the first save that finds none (the sweep's rule starts from it).
      failuresSettledAt:
        clear || !prev.failuresSettledAt ? await settledNow(tx, actor.accountId) : prev.failuresSettledAt,
    };
    await tx.account.update({
      where: { id: actor.accountId },
      data: { settings: { ...current, botAutoCancel: stored(next) } as Prisma.InputJsonValue },
    });
    // The owner checked and turned it back on: the trip's task is done.
    if (clear)
      await tx.alert.updateMany({
        where: { accountId: actor.accountId, kind: BOT_CANCEL_TRIPPED_TASK, status: { not: "RESOLVED" } },
        data: { status: "RESOLVED", resolvedAt: new Date() },
      });
    return { before: stored(prev), after: stored(next) };
  });
  await recordAudit({
    accountId: actor.accountId,
    userId: actor.userId,
    action: "api.bot_cancel.settings",
    entityType: "Account",
    entityId: actor.accountId,
    before,
    after,
    ip: actor.ip,
    userAgent: actor.userAgent,
  });
  return after;
}

// ───────────────────────── the circuit breaker ─────────────────────────

const TRIP_REASON_BG: Record<TripReason, (limit: number | null) => string> = {
  hourly_burst: (l) => `повече от ${l ?? "?"} анулирания за 1 час`,
  same_customer: (l) => `повече от ${l ?? "?"} анулирания за един клиент за 24 часа`,
  shopify_failed: () => "анулиране в Shopify не мина",
};

/** Pure: the trip task's title and body (Bulgarian, order numbers only). */
export function tripTaskOf(reason: TripReason, d: BotCancelTripDetail) {
  const title = `Автоматичното анулиране от бота е СПРЯНО: ${TRIP_REASON_BG[reason](d.limit)}`;
  const what: Record<TripReason, string> = {
    hourly_burst: `Ботът за поддръжка поиска повече от ${d.limit} анулирания за последните 60 минути. Последното искане е отказано и автоматичното анулиране е изключено.`,
    same_customer: `Ботът за поддръжка поиска повече от ${d.limit} анулирания за поръчки с един и същи имейл за последните 24 часа. Последното искане е отказано и автоматичното анулиране е изключено.`,
    shopify_failed: `Анулиране от бота не мина в Shopify (${d.error ?? "грешка"}). Автоматичното анулиране е изключено.`,
  };
  const body = [
    what[reason],
    `Поръчки: ${d.orders.join(", ") || "—"}`,
    "Проверете поръчките и тикетите. След проверка собственикът го включва отново от Настройки → API ключове („Включено“ + „Запази“).",
  ].join("\n");
  return { title, body };
}

const mergeOrders = (a: string[], b: string[]) => [...new Set([...a, ...b])].slice(0, 20);

/**
 * Trips the breaker inside the caller's transaction, which must hold the "bot-cancel-cap" and "account-settings"
 * locks: enabled=false + trippedAt/Reason/Detail, audit `api.bot_cancel.tripped` (system), ONE CRITICAL task. Already
 * tripped: the orders are added to the detail and the open task, nothing else (still one task). Returns true when
 * this call tripped it.
 */
export async function tripInTx(
  tx: Tx,
  accountId: string,
  reason: TripReason,
  detail: BotCancelTripDetail,
  now: Date,
): Promise<boolean> {
  const a = await tx.account.findUniqueOrThrow({ where: { id: accountId }, select: { settings: true } });
  const current = settingsObject(a.settings);
  const prev = botCancelSettingsOf(current);
  const orders = detail.orders.map((o) => o.replace(/^#+/, ""));
  const open = await tx.alert.findFirst({
    where: { accountId, kind: BOT_CANCEL_TRIPPED_TASK, status: { not: "RESOLVED" } },
    select: { id: true, body: true },
    orderBy: { createdAt: "desc" },
  });
  if (prev.trippedAt) {
    const merged = mergeOrders(prev.trippedDetail?.orders ?? [], orders);
    await tx.account.update({
      where: { id: accountId },
      data: {
        settings: {
          ...current,
          botAutoCancel: stored({
            ...prev,
            enabled: false,
            trippedDetail: { ...(prev.trippedDetail ?? { limit: null, error: null }), orders: merged },
          }),
        } as Prisma.InputJsonValue,
      },
    });
    const fresh = orders.filter((o) => !(prev.trippedDetail?.orders ?? []).includes(o));
    if (fresh.length && open)
      await tx.alert.updateMany({
        where: { id: open.id, accountId },
        data: { body: `${open.body ?? ""}\nОще поръчки (${reason}): ${fresh.join(", ")}`.slice(0, 2000) },
      });
    // Its task was already resolved by hand while it is still off: a new task for the new order(s).
    else if (fresh.length) {
      const task = tripTaskOf(reason, { orders: fresh, limit: detail.limit, error: detail.error });
      await tx.alert.create({
        data: {
          accountId,
          kind: BOT_CANCEL_TRIPPED_TASK,
          isTask: true,
          severity: "CRITICAL",
          title: task.title,
          body: task.body.slice(0, 2000),
          entityType: "Account",
          entityId: accountId,
        },
      });
    }
    return false;
  }
  const trip: BotCancelTripDetail = {
    orders: mergeOrders([], orders),
    limit: detail.limit,
    error: detail.error,
  };
  const next: BotCancelSettings = {
    ...prev,
    enabled: false,
    trippedAt: now.toISOString(),
    trippedReason: reason,
    trippedDetail: trip,
  };
  await tx.account.update({
    where: { id: accountId },
    data: { settings: { ...current, botAutoCancel: stored(next) } as Prisma.InputJsonValue },
  });
  await tx.auditLog.create({
    data: {
      accountId,
      action: "api.bot_cancel.tripped",
      entityType: "Account",
      entityId: accountId,
      before: { enabled: prev.enabled },
      after: { enabled: false, trippedAt: next.trippedAt, trippedReason: reason, trippedDetail: trip },
    },
  });
  const task = tripTaskOf(reason, trip);
  if (open)
    await tx.alert.updateMany({
      where: { id: open.id, accountId },
      data: { title: task.title, body: task.body.slice(0, 2000), severity: "CRITICAL" },
    });
  else
    await tx.alert.create({
      data: {
        accountId,
        kind: BOT_CANCEL_TRIPPED_TASK,
        isTask: true,
        severity: "CRITICAL",
        title: task.title,
        body: task.body.slice(0, 2000),
        entityType: "Account",
        entityId: accountId,
      },
    });
  return true;
}

/** Trips the breaker on its own (the Shopify sender's FAILED); race-free with the bot's calls and the settings form. */
export async function tripBotCancel(
  accountId: string,
  reason: TripReason,
  detail: BotCancelTripDetail,
  now: Date = new Date(),
  /**
   * The heal path: the newest failure it is tripping for. Re-checked under the lock — if a re-enable settled the
   * failures since (failuresSettledAt ≥ this), nothing is done.
   */
  guard?: { failedAt: Date },
) {
  return withAccountTransaction(accountId, async (tx, { lockKey }) => {
    await lockKey("bot-cancel-cap");
    await lockKey("account-settings");
    if (guard) {
      const a = await tx.account.findUniqueOrThrow({ where: { id: accountId }, select: { settings: true } });
      const settled = botCancelSettingsOf(a.settings).failuresSettledAt;
      if (!settled || Date.parse(settled) >= guard.failedAt.getTime()) return false;
    }
    return tripInTx(tx, accountId, reason, detail, now);
  });
}

/** Pure: is this order total above the account's limit for its currency? (No entry for the currency: never.) */
export function aboveValueLimit(limits: Record<string, number>, currency: string, total: unknown) {
  const limit = limits[currency.trim().toUpperCase()];
  const t = num(total);
  return limit !== undefined && t !== null && t > limit;
}

/** Pure: the e-mail as the same-customer rule compares it — exactly as findOrderByNumberAndEmail does (all whitespace
 * removed, lower-case). */
export const normalEmail = (e: string | null | undefined) => (e ?? "").replace(/\s+/g, "").toLowerCase();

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
  | "prepaid"
  /** The order total is above the owner's per-currency limit (no trip). */
  | "high_value"
  /** A replacement / return request from the support inbox is open on the order (a person decides first). */
  | "inbox_request_open";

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
  /** Off because the circuit breaker tripped (this call, or earlier and not re-enabled yet). */
  | { kind: "tripped"; reason: TripReason }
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

/** An open (not resolved) replacement / return task from the support inbox on this order. */
export async function openInboxRequest(tx: Tx, accountId: string, orderId: string) {
  const n = await tx.alert.count({
    where: {
      accountId,
      entityType: "Order",
      entityId: orderId,
      kind: { in: [...INBOX_REQUEST_TASK_KINDS] },
      status: { not: "RESOLVED" },
    },
  });
  return n > 0;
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

  const off = (s: BotCancelSettings): BotCancelOutcome | null =>
    s.enabled ? null : s.trippedReason ? { kind: "tripped", reason: s.trippedReason } : { kind: "disabled" };
  const first = await getBotCancelSettings(accountId);
  const offFirst = off(first);
  if (offFirst) return offFirst;

  const result = await withAccountTransaction(accountId, async (tx, { lockForUpdate, lockKey }) => {
    // The cap and the breaker's counts are taken under one account-wide lock (two bot calls at once never both take
    // the last slot, and a trip is seen by the next call); then the order row, the lock approve / hold / submit take.
    await lockKey("bot-cancel-cap");
    // Read again under the lock: a call just before this one may have tripped the breaker.
    const acc = await tx.account.findUniqueOrThrow({ where: { id: accountId }, select: { settings: true } });
    const settings = { ...botCancelSettingsOf(acc.settings), timezone: first.timezone };
    const offNow = off(settings);
    if (offNow) return offNow;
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
        email: true,
        currency: true,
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
    // Owner decision 2026-12-21: an open inbox request (replacement / return) means a person must look first.
    if (await openInboxRequest(tx, accountId, order.id)) return refuse("inbox_request_open");
    // Owner change 2026-12-09: money was taken — a person cancels and refunds it, never the bot. Nothing is written.
    if (paid) return refuse("prepaid");
    // Owner decision 2026-12-09: above the per-currency limit a person decides (no trip; a currency without a limit
    // is not limited).
    if (aboveValueLimit(settings.maxOrderValue, order.currency, order.total)) return refuse("high_value");

    // The circuit breaker: the call that would go over a limit is refused and the feature turns itself off.
    const trip = async (reason: TripReason, prior: string[], limit: number): Promise<BotCancelOutcome> => {
      await lockKey("account-settings");
      await tripInTx(tx, accountId, reason, { orders: [...prior, order.number], limit, error: null }, now);
      return { kind: "tripped", reason };
    };
    const lastHour = await tx.shopifyOrderCancel.findMany({
      where: { accountId, createdAt: { gte: new Date(now.getTime() - HOUR_MS) } },
      select: { order: { select: { number: true } } },
      orderBy: { createdAt: "asc" },
      take: settings.maxPerHour + 1,
    });
    if (lastHour.length >= settings.maxPerHour)
      return trip(
        "hourly_burst",
        lastHour.map((r) => r.order.number),
        settings.maxPerHour,
      );
    const email = normalEmail(order.email);
    if (email) {
      // The account's bot cancels of the last 24 h (bounded: at most two days of the daily cap, ≤ 2 × 500), compared
      // here with the lookup's normalisation. Not narrowed by a SQL `contains`: a stored e-mail with whitespace INSIDE
      // it ("a b@x") matches the lookup ("ab@x") but no substring search for the normalised value would find it.
      const sameDay = await tx.shopifyOrderCancel.findMany({
        where: { accountId, createdAt: { gte: new Date(now.getTime() - DAY_MS) } },
        select: { order: { select: { number: true, email: true } } },
        orderBy: { createdAt: "asc" },
      });
      const same = sameDay.filter((r) => normalEmail(r.order.email) === email);
      if (same.length >= settings.maxPerCustomerDay)
        return trip(
          "same_customer",
          same.map((r) => r.order.number),
          settings.maxPerCustomerDay,
        );
    }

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
