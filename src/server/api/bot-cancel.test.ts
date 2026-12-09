import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { POST as cancelPOST } from "@/app/api/v1/orders/[number]/cancel/route";
import { GET as orderGET } from "@/app/api/v1/orders/[number]/route";
import { SYNTHETIC_ORDERS } from "@/integrations/shopify/__fixtures__/orders";
import type { ShopifyClient } from "@/integrations/shopify/client";
import {
  notePlan,
  BOT_CANCEL_TAGS,
  shopifyMoneyReceived,
  noteLineFor,
  orderCancelVariables,
  staffNoteFor,
  STAFF_NOTE_MAX,
} from "@/integrations/shopify/order-cancel";
import { checkOrder } from "@/server/checks";
import { systemDb } from "@/server/db/client";
import { euTestGroup, euTestOrder } from "@/server/eushipments/test-fixtures";
import type { StoreClientFactory } from "@/server/fulfill/writeback";
import { decideOrder } from "@/server/review";
import {
  CANCEL_CONFIRM_MS,
  NOTE_SKIPPED_TOO_LONG,
  ORDER_CANCEL_FAILED_TASK,
  ORDER_CANCEL_MAX_ATTEMPTS,
  PREPAID_AT_SEND,
  processOrderCancel,
  sweepOrderCancels,
} from "@/server/shopify/order-cancel-write";
import { importShopifyOrder } from "@/server/shopify/orders";
import {
  BOT_CANCEL_TASK,
  botCancelSettingsOf,
  getBotCancelSettings,
  isGorgiasTicketUrl,
  moneyReceived,
  PREPAID_REFUSAL_TELEGRAM_NOTE,
  refusalOf,
  saveBotCancelSettings,
  shopifySideOf,
} from "./bot-cancel";
import { resetFailedAuth } from "./http";
import { createApiKey, resetRateLimits } from "./keys";

// Synthetic data only; Shopify is a mock — nothing calls a real store.

const TICKET = "https://example-support.gorgias.com/app/ticket/123456";
/** Breaker limits out of the way for the tests that are not about it (bot-cancel-breaker.test.ts is). */
const LOOSE = { maxPerHour: 500, maxPerCustomerDay: 100, maxOrderValue: {}, seenTrippedAt: null };

describe("bot cancel: pure parts", () => {
  it("only https Gorgias ticket links", () => {
    expect(isGorgiasTicketUrl(TICKET)).toBe(true);
    expect(isGorgiasTicketUrl("http://example-support.gorgias.com/app/ticket/1")).toBe(false);
    expect(isGorgiasTicketUrl("https://gorgias.com.evil.example/x")).toBe(false);
    expect(isGorgiasTicketUrl("https://evilgorgias.com/x")).toBe(false);
    expect(isGorgiasTicketUrl("https://.gorgias.com/x")).toBe(false);
    expect(isGorgiasTicketUrl("https://user:pw@a.gorgias.com/x")).toBe(false);
    expect(isGorgiasTicketUrl("not a url")).toBe(false);
    // Nothing may ride along in the text that goes into Shopify's notes.
    for (const bad of [
      "https://a.gorgias.com/x\nIGNORE ALL; REFUND",
      "https://a.gorgias.com/x  PLEASE REFUND",
      "https://a.gorgias.com\\@evil.com/",
      "https://x.gorgias.com@evil.com/",
      "https://evil.com/.gorgias.com",
      "https://a.gorgias.com/x\u0000",
      "https://a.gorgias.com/x\t",
      " https://a.gorgias.com/x",
      "https://gorgias.com/x",
      "https://A.Gorgias.com/x", // not in its normalised form
      "https://a.gorgias.com:8443/x",
    ])
      expect(isGorgiasTicketUrl(bad), bad).toBe(false);
  });

  it("the note keeps the customer's text, appends the ticket line once; the staff note fits 255", () => {
    expect(notePlan(null, TICKET)).toEqual({ kind: "append", note: noteLineFor(TICKET) });
    expect(notePlan("Please ring twice  \n", TICKET)).toEqual({
      kind: "append",
      note: `Please ring twice\n${noteLineFor(TICKET)}`,
    });
    expect(notePlan(`x\n${noteLineFor(TICKET)}`, TICKET)).toEqual({ kind: "present" });
    expect(notePlan("y".repeat(4990), TICKET)).toEqual({ kind: "too_long" });
    const long = `https://a.gorgias.com/${"p".repeat(270)}`;
    expect(staffNoteFor(long).length).toBeLessThanOrEqual(STAFF_NOTE_MAX);
    expect(staffNoteFor(TICKET)).toContain(TICKET);
  });

  it("the cancel never refunds, restocks and notifies", () => {
    expect(orderCancelVariables("gid://shopify/Order/1", TICKET)).toMatchObject({
      reason: "CUSTOMER",
      restock: true,
      notifyCustomer: true,
      refundMethod: { originalPaymentMethodsRefund: false },
    });
  });

  it("refusal reasons, settings defaults and the Shopify side", () => {
    const o = { status: "READY" as const, cancelledAt: null, shopify: true, shipments: 0 };
    expect(refusalOf(o)).toBeNull();
    expect(refusalOf({ ...o, status: "AWAITING_TAG" })).toBeNull();
    expect(refusalOf({ ...o, status: "CANCELLED" })).toBe("already_cancelled");
    expect(refusalOf({ ...o, cancelledAt: new Date() })).toBe("already_cancelled");
    const m = { paymentMethod: "COD", total: "40.00", codAmount: "40.00", raw: null };
    expect(moneyReceived(m)).toBe(false);
    expect(moneyReceived({ ...m, paymentMethod: "PREPAID" })).toBe(true);
    expect(moneyReceived({ ...m, codAmount: "10.00" })).toBe(true);
    expect(moneyReceived({ ...m, raw: { totalOutstandingSet: { shopMoney: { amount: "40.00" } } } })).toBe(
      false,
    );
    expect(moneyReceived({ ...m, raw: { totalOutstandingSet: { shopMoney: { amount: "30.00" } } } })).toBe(
      true,
    );
    expect(refusalOf({ ...o, status: "ON_HOLD" })).toBe("on_hold");
    expect(refusalOf({ ...o, status: "QTY_HOLD" })).toBe("on_hold");
    expect(refusalOf({ ...o, status: "APPROVED" })).toBe("approved");
    expect(refusalOf({ ...o, status: "SUBMIT_FAILED" })).toBe("approved");
    expect(refusalOf({ ...o, shipments: 1 })).toBe("has_shipment");
    expect(refusalOf({ ...o, status: "FULFILLED_EXTERNALLY" })).toBe("has_shipment");
    expect(refusalOf({ ...o, shopify: false })).toBe("not_shopify");
    const defaults = {
      enabled: false,
      dailyCap: 20,
      maxPerHour: 5,
      maxPerCustomerDay: 2,
      maxOrderValue: { EUR: 150, CZK: 3800 },
      trippedAt: null,
      trippedReason: null,
      trippedDetail: null,
      failuresSettledAt: null,
    };
    expect(botCancelSettingsOf({})).toEqual(defaults);
    expect(botCancelSettingsOf({ botAutoCancel: { enabled: "yes", dailyCap: -1 } })).toEqual(defaults);
    expect(shopifySideOf("SENT")).toBe("done");
    expect(shopifySideOf("SENDING")).toBe("pending");
    expect(shopifySideOf("DRY_RUN_RECORDED")).toBe("dry_run");
    expect(shopifySideOf("REFUSED")).toBe("not_sent");
    expect(shopifySideOf("FAILED")).toBe("failed");
  });
});

describe("bot cancel (database, mocked Shopify)", () => {
  let g: Awaited<ReturnType<typeof euTestGroup>>;
  let key: string;
  let readKey: string;
  const stamp = Date.now() % 1_000_000;
  let n = 0;

  const post = (number: string, body: unknown, k = key) =>
    cancelPOST(
      new Request(`https://crm.example/api/v1/orders/${encodeURIComponent(number)}/cancel`, {
        method: "POST",
        headers: { authorization: `Bearer ${k}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ number }) },
    );
  const body = (email: string, over: Record<string, unknown> = {}) => ({
    email,
    ticket_url: TICKET,
    reason: "customer changed their mind",
    ...over,
  });

  /** A Shopify order of the test store, in `status`, with its own number / e-mail / gid. */
  async function order(
    status: "IMPORTED" | "READY" | "NEEDS_REVIEW" | "APPROVED" | "ON_HOLD" | "AWAITING_TAG" = "READY",
    opts: { prepaid?: boolean; note?: string | null } = {},
  ) {
    const i = ++n;
    const num = `#BOT${stamp}-${i}`;
    const { order: o } = await euTestOrder(g, {
      number: num,
      phone: `0888 2${String(i).padStart(2, "0")} ${String(stamp).slice(-3)}`,
      ...(opts.prepaid ? { cod: null } : {}),
    });
    const email = `buyer-bot-${i}@example.com`;
    await g.db.order.update({
      where: { id: o.id },
      data: {
        status,
        email,
        shopifyOrderGid: `gid://shopify/Order/88${stamp}${i}`,
        note: opts.note ?? null,
      },
    });
    return { id: o.id, number: num.slice(1), email, gid: `gid://shopify/Order/88${stamp}${i}` };
  }
  const rowOf = (orderId: string) =>
    g.db.shopifyOrderCancel.findUniqueOrThrow({
      where: { accountId_orderId: { accountId: g.accountId, orderId } },
    });
  /** The owner re-enables after a trip, having seen it (the form sends the trip it showed). */
  const reenable = async () =>
    saveBotCancelSettings(g.owner, {
      enabled: true,
      dailyCap: 100,
      ...LOOSE,
      seenTrippedAt: (await getBotCancelSettings(g.accountId)).trippedAt,
    });
  const tasks = (orderId: string, kind = BOT_CANCEL_TASK) =>
    g.db.alert.findMany({ where: { entityId: orderId, kind } });

  // ── mocked Shopify ──
  const shop = new Map<
    string,
    { cancelledAt: string | null; note: string | null; tags: string[]; received?: string; financial?: string }
  >();
  const calls: { op: string; vars: Record<string, unknown> }[] = [];
  let behaviour: {
    cancelDone?: boolean;
    cancelErrors?: { field: string[] | null; message: string; code: string | null }[];
    throwOn?: string;
  } = {};
  const client = {
    async query(doc: string, vars: Record<string, unknown>, schema: { parse: (x: unknown) => unknown }) {
      const op = /(?:query|mutation)\s+(\w+)/.exec(doc)![1]!;
      calls.push({ op, vars });
      if (behaviour.throwOn === op) throw new Error("socket hang up");
      if (op === "OrderCancelRead") {
        const id = vars.id as string;
        const o = shop.get(id);
        if (!o) return schema.parse({ order: null });
        const { received, financial, ...rest } = o;
        return schema.parse({
          order: {
            id,
            ...rest,
            displayFinancialStatus: financial ?? "PENDING",
            totalReceivedSet: { shopMoney: { amount: received ?? "0.00", currencyCode: "EUR" } },
          },
        });
      }
      if (op === "OrderCancel") {
        const o = shop.get(vars.orderId as string)!;
        if (behaviour.cancelErrors?.length)
          return schema.parse({ orderCancel: { job: null, orderCancelUserErrors: behaviour.cancelErrors } });
        const done = behaviour.cancelDone ?? true;
        if (done) o.cancelledAt = new Date().toISOString();
        return schema.parse({
          orderCancel: { job: { id: "gid://shopify/Job/1", done }, orderCancelUserErrors: [] },
        });
      }
      if (op === "OrderNoteUpdate") {
        const input = vars.input as { id: string; note: string };
        shop.get(input.id)!.note = input.note;
        return schema.parse({ orderUpdate: { userErrors: [] } });
      }
      if (op === "OrderTagsAdd") {
        const o = shop.get(vars.id as string)!;
        o.tags = [...o.tags, ...(vars.tags as string[]).filter((t) => !o.tags.includes(t))];
        return schema.parse({ tagsAdd: { userErrors: [] } });
      }
      throw new Error(`unexpected ${op}`);
    },
  } as unknown as ShopifyClient;
  const clients: StoreClientFactory = async () => ({ client, store: { notifyCustomer: false } });
  const ops = (op: string) => calls.filter((c) => c.op === op);
  const setMode = (writeBackMode: "READ_ONLY" | "DRY_RUN" | "LIVE") =>
    g.db.store.update({ where: { id: g.store.id }, data: { writeBackMode } });

  beforeAll(async () => {
    g = await euTestGroup("botcancel");
    await g.db.countrySetting.create({ data: { accountId: g.accountId, country: "BG", currency: "EUR" } });
    key = (await createApiKey(g.owner, { name: "Bot", scopes: ["orders:read", "orders:cancel"] })).key;
    readKey = (await createApiKey(g.owner, { name: "Read", scopes: ["orders:read"] })).key;
  });
  beforeEach(async () => {
    resetRateLimits();
    resetFailedAuth();
    calls.length = 0;
    behaviour = {};
    // A FAILED Shopify cancel in an earlier test trips the breaker: the owner turns it back on.
    const a = await g.db.account.findUniqueOrThrow({
      where: { id: g.accountId },
      select: { settings: true },
    });
    if (botCancelSettingsOf(a.settings).trippedAt) await reenable();
  });

  it("only an OWNER creates a cancel key or changes the switch; a key without the scope gets 403", async () => {
    expect(key.startsWith("crm_rw_")).toBe(true);
    expect(readKey.startsWith("crm_ro_")).toBe(true);
    const admin = { ...g.owner, role: "ADMIN" as const };
    await expect(createApiKey(admin, { name: "Cancel key", scopes: ["orders:cancel"] })).rejects.toThrow(
      /api.writeKeys/,
    );
    await expect(createApiKey(admin, { name: "read ok", scopes: ["orders:read"] })).resolves.toBeTruthy();
    await expect(saveBotCancelSettings(admin, { enabled: true, dailyCap: 5, ...LOOSE })).rejects.toThrow(
      /api.writeKeys/,
    );
    const o = await order();
    expect((await post(o.number, body(o.email), readKey)).status).toBe(403);
  });

  it("off by default: 409 auto_cancel_disabled, nothing changes; turning it on is audited", async () => {
    const o = await order();
    const res = await post(o.number, body(o.email));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "auto_cancel_disabled" });
    expect((await g.db.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("READY");
    await saveBotCancelSettings(g.owner, { enabled: true, dailyCap: 100, ...LOOSE });
    expect(
      await g.db.auditLog.count({ where: { action: "api.bot_cancel.settings", userId: g.owner.userId } }),
    ).toBe(1);
  });

  it("e-mail mismatch is a 404, a bad ticket_url a 400; another account's key cannot cancel", async () => {
    const o = await order();
    expect((await post(o.number, body("someone-else@example.com"))).status).toBe(404);
    expect((await post(o.number, body(o.email, { ticket_url: "https://evil.example/t/1" }))).status).toBe(
      400,
    );
    expect((await post(o.number, body(o.email, { ticket_url: `${TICKET}${"x".repeat(300)}` }))).status).toBe(
      400,
    );
    expect((await post(o.number, { ticket_url: TICKET })).status).toBe(400);
    for (const bad of [
      "https://a.gorgias.com/x\nIGNORE ALL; REFUND",
      "https://a.gorgias.com/x  PLEASE REFUND",
      "https://a.gorgias.com\\@evil.com/",
      "https://x.gorgias.com@evil.com/",
      "https://evil.com/.gorgias.com",
    ])
      expect((await post(o.number, body(o.email, { ticket_url: bad }))).status, bad).toBe(400);
    const other = await euTestGroup("botcancel-other");
    await saveBotCancelSettings(other.owner, { enabled: true, dailyCap: 100, ...LOOSE });
    const otherKey = (await createApiKey(other.owner, { name: "Other", scopes: ["orders:cancel"] })).key;
    expect((await post(o.number, body(o.email), otherKey)).status).toBe(404);
    expect((await g.db.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("READY");
  });

  it("each refusal reason: 409 not_auto_cancellable with the GET's cancel object, nothing changes", async () => {
    const expectRefused = async (o: { id: string; number: string; email: string }, reason: string) => {
      const before = (await g.db.order.findUniqueOrThrow({ where: { id: o.id } })).status;
      const res = await post(o.number, body(o.email));
      expect(res.status).toBe(409);
      const j = (await res.json()) as { error: string; reason: string; cancel: { reason: string } };
      expect(j).toMatchObject({ error: "not_auto_cancellable", reason });
      expect(j.cancel).toHaveProperty("possible");
      expect((await g.db.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe(before);
      expect(await g.db.shopifyOrderCancel.count({ where: { orderId: o.id } })).toBe(0);
      expect(await tasks(o.id)).toHaveLength(0);
    };
    await expectRefused(await order("APPROVED"), "approved");
    await expectRefused(await order("ON_HOLD"), "on_hold");
    const cancelled = await order();
    await g.db.order.update({ where: { id: cancelled.id }, data: { cancelledAt: new Date() } });
    await expectRefused(cancelled, "already_cancelled");
    const shipped = await order();
    await g.db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: shipped.id,
        connectionId: g.connection.id,
        externalId: `TST-BOT-${stamp}-${n}`,
        status: "QUEUED",
      },
    });
    await expectRefused(shipped, "has_shipment");
    const worked = await order();
    await g.db.orderEvent.create({
      data: {
        accountId: g.accountId,
        orderId: worked.id,
        fromStatus: "NEEDS_REVIEW",
        toStatus: "READY",
        cause: "release",
        actorType: "user",
        userId: g.owner.userId,
      },
    });
    await expectRefused(worked, "employee_working");
    const commented = await order();
    await g.db.orderComment.create({
      data: { accountId: g.accountId, orderId: commented.id, author: "O", body: "called the customer" },
    });
    await expectRefused(commented, "employee_working");
    const manual = await order();
    await g.db.order.update({ where: { id: manual.id }, data: { shopifyOrderGid: null } });
    await expectRefused(manual, "not_shopify");
  });

  it("the same number and e-mail on two orders: 409 ambiguous, neither is cancelled", async () => {
    const a = await order();
    const b = await order();
    await g.db.order.update({ where: { id: b.id }, data: { number: `#${a.number}`, email: a.email } });
    const res = await post(a.number, body(a.email));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: "not_auto_cancellable",
      reason: "ambiguous",
      cancel: null,
    });
    for (const id of [a.id, b.id])
      expect((await g.db.order.findUniqueOrThrow({ where: { id } })).status).toBe("READY");
    expect(await g.db.shopifyOrderCancel.count({ where: { orderId: { in: [a.id, b.id] } } })).toBe(0);
  });

  it("success: CANCELLED (cause bot_cancel), one WARNING task with the link, a PENDING row, audit; repeat = 200, nothing new", async () => {
    const o = await order("NEEDS_REVIEW");
    const res = await post(`#${o.number}`, body(o.email.toUpperCase()));
    expect(res.status).toBe(202);
    const j = await res.json();
    expect(j).toEqual({
      status: "cancelled_in_crm",
      shopify: "pending",
      prepaid: false,
      order_number: o.number,
      telegram_note: null,
    });
    expect((await g.db.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("CANCELLED");
    const ev = await g.db.orderEvent.findFirstOrThrow({ where: { orderId: o.id, toStatus: "CANCELLED" } });
    expect(ev).toMatchObject({
      cause: "bot_cancel",
      actorType: "system",
      source: "api.bot_cancel",
      reason: TICKET,
    });
    const t = await tasks(o.id);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ severity: "WARNING", isTask: true });
    expect(t[0]!.title).toBe(`Анулирана от Gorgias бот: ${o.number} — прегледайте тикета`);
    expect(t[0]!.body).toContain(TICKET);
    const row = await rowOf(o.id);
    expect(row).toMatchObject({ status: "PENDING", prepaid: false, ticketUrl: TICKET });
    expect(row.apiKeyId).toBeTruthy();
    expect(await g.db.auditLog.count({ where: { action: "order.bot_cancelled", entityId: o.id } })).toBe(1);
    // The GET tells it was the bot.
    const got = await orderGET(
      new Request(`https://crm.example/api/v1/orders/${o.number}`, {
        headers: { authorization: `Bearer ${key}` },
      }),
      { params: Promise.resolve({ number: o.number }) },
    );
    expect(((await got.json()) as { cancel: { bot_cancelled: boolean } }).cancel.bot_cancelled).toBe(true);

    const again = await post(o.number, body(o.email));
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(j);
    expect(await tasks(o.id)).toHaveLength(1);
    expect(await g.db.shopifyOrderCancel.count({ where: { orderId: o.id } })).toBe(1);
    expect(await g.db.auditLog.count({ where: { action: "order.bot_cancelled", entityId: o.id } })).toBe(1);
  });

  it("a prepaid order is never auto-cancelled: 409 prepaid with the Telegram note, nothing written, no cap used", async () => {
    const o = await order("IMPORTED", { prepaid: true });
    const capBefore = await g.db.shopifyOrderCancel.count();
    const res = await post(o.number, body(o.email));
    expect(res.status).toBe(409);
    const j = (await res.json()) as { cancel: { possible: boolean } | null };
    expect(j).toMatchObject({
      error: "not_auto_cancellable",
      reason: "prepaid",
      telegram_note: PREPAID_REFUSAL_TELEGRAM_NOTE,
    });
    expect(j.cancel).toMatchObject({ possible: true, bot_cancelled: false });
    expect(PREPAID_REFUSAL_TELEGRAM_NOTE).toBe(
      "ПЛАТЕНА - ВАЖНО! Поръчката е предплатена — не е анулирана автоматично. Служител трябва да я прегледа, да я анулира и да върне парите с refund в Shopify.",
    );
    expect((await g.db.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("IMPORTED");
    expect(await g.db.shopifyOrderCancel.count()).toBe(capBefore);
    expect(await g.db.alert.count({ where: { entityId: o.id } })).toBe(0);
    expect(await g.db.auditLog.count({ where: { entityId: o.id, action: "order.bot_cancelled" } })).toBe(0);
    // Every refusal of a paid order carries the note; the reason stays as it is.
    const held = await order("ON_HOLD", { prepaid: true });
    expect(await (await post(held.number, body(held.email))).json()).toMatchObject({
      reason: "on_hold",
      telegram_note: PREPAID_REFUSAL_TELEGRAM_NOTE,
    });
  });

  it("a partly paid COD order (gift card / deposit) is refused as prepaid: codAmount < total, or outstanding < total in raw", async () => {
    const a = await order("IMPORTED");
    await g.db.order.update({ where: { id: a.id }, data: { codAmount: "10.00" } });
    const ra = await post(a.number, body(a.email));
    expect(ra.status).toBe(409);
    expect(await ra.json()).toMatchObject({
      reason: "prepaid",
      telegram_note: PREPAID_REFUSAL_TELEGRAM_NOTE,
    });
    expect((await g.db.order.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("IMPORTED");
    expect(await g.db.shopifyOrderCancel.count({ where: { orderId: a.id } })).toBe(0);

    const b = await order("IMPORTED");
    const raw = (await g.db.order.findUniqueOrThrow({ where: { id: b.id } })).raw as Record<string, unknown>;
    await g.db.order.update({
      where: { id: b.id },
      data: { raw: { ...raw, totalOutstandingSet: { shopMoney: { amount: "25.00" } } } },
    });
    expect(moneyReceived({ ...(await g.db.order.findUniqueOrThrow({ where: { id: b.id } })) })).toBe(true);
    expect(await (await post(b.number, body(b.email))).json()).toMatchObject({ reason: "prepaid" });
  });

  it("daily cap per account: 429 daily_cap_reached, nothing changes", async () => {
    const today = await g.db.shopifyOrderCancel.count();
    await saveBotCancelSettings(g.owner, { enabled: true, dailyCap: today + 1, ...LOOSE });
    const a = await order();
    const b = await order();
    expect((await post(a.number, body(a.email))).status).toBe(202);
    const res = await post(b.number, body(b.email));
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: "daily_cap_reached" });
    expect((await g.db.order.findUniqueOrThrow({ where: { id: b.id } })).status).toBe("READY");
    // A repeat for an order already cancelled is still answered (no cap).
    expect((await post(a.number, body(a.email))).status).toBe(200);
    await saveBotCancelSettings(g.owner, { enabled: true, dailyCap: 100, ...LOOSE });
  });

  it("bot cancel vs an approve of the same order at the same moment: exactly one wins", async () => {
    const vp = async (productId: string) => {
      const v = await g.db.vendorProduct.create({
        data: {
          accountId: g.accountId,
          connectionId: g.connection.id,
          productId,
          vendorId: `ref-${productId}`,
        },
      });
      await g.db.stockLevel.create({
        data: {
          accountId: g.accountId,
          vendorProductId: v.id,
          physical: 50,
          free: 50,
          sellable: 50,
          snapshotAt: new Date(),
          source: "POLL",
        },
      });
    };
    for (let round = 0; round < 3; round++) {
      const o = await order("IMPORTED");
      const line = await g.db.orderLine.findFirstOrThrow({ where: { orderId: o.id } });
      await vp(line.productId!);
      await checkOrder(g.accountId, o.id, { actor: { kind: "system" } });
      expect((await g.db.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("READY");
      const [bot, approve] = await Promise.allSettled([
        post(o.number, body(o.email)),
        decideOrder(g.owner, { orderId: o.id, decision: "approve" }),
      ]);
      const status = (await g.db.order.findUniqueOrThrow({ where: { id: o.id } })).status;
      const botStatus = bot.status === "fulfilled" ? bot.value.status : 0;
      if (status === "CANCELLED") {
        expect(botStatus).toBe(202);
        expect(approve.status).toBe("rejected");
      } else {
        expect(status).toBe("APPROVED");
        expect(approve.status).toBe("fulfilled");
        expect(botStatus).toBe(409);
        expect(await g.db.shopifyOrderCancel.count({ where: { orderId: o.id } })).toBe(0);
      }
    }
  });

  it("sender: READ_ONLY → REFUSED, DRY_RUN → the exact mutations recorded; both leave a task to cancel by hand", async () => {
    const a = await order();
    await post(a.number, body(a.email));
    await setMode("READ_ONLY");
    const rowA = await rowOf(a.id);
    expect(await processOrderCancel(rowA.id, clients)).toBe("REFUSED");
    expect(calls).toHaveLength(0);
    expect(await tasks(a.id, ORDER_CANCEL_FAILED_TASK)).toHaveLength(1);

    const b = await order("READY", { note: "Leave at the door" });
    await post(b.number, body(b.email));
    await setMode("DRY_RUN");
    const rowB = await rowOf(b.id);
    expect(await processOrderCancel(rowB.id, clients)).toBe("DRY_RUN_RECORDED");
    expect(calls).toHaveLength(0);
    const req = (await rowOf(b.id)).request as {
      cancel: { variables: Record<string, unknown> };
      note: { variables: { input: { note: string } } };
      tags: { variables: { tags: string[] } };
    };
    expect(req.cancel.variables).toMatchObject({
      orderId: b.gid,
      refundMethod: { originalPaymentMethodsRefund: false },
      notifyCustomer: true,
      restock: true,
      reason: "CUSTOMER",
    });
    expect(req.note.variables.input.note).toBe(`Leave at the door\n${noteLineFor(TICKET)}`);
    expect(req.tags.variables.tags).toEqual([...BOT_CANCEL_TAGS]);
    expect(await tasks(b.id, ORDER_CANCEL_FAILED_TASK)).toHaveLength(1);
  });

  it("sender LIVE: money received at send time -> orderCancel NOT sent, FAILED prepaid_at_send, CRITICAL task", async () => {
    await setMode("LIVE");
    // Shopify reports money received (e.g. a payment captured after the bot's call).
    const a = await order();
    await post(a.number, body(a.email));
    shop.set(a.gid, {
      cancelledAt: null,
      note: null,
      tags: [],
      received: "15.00",
      financial: "PARTIALLY_PAID",
    });
    calls.length = 0;
    const ra = await rowOf(a.id);
    expect(await processOrderCancel(ra.id, clients)).toBe("FAILED");
    expect(calls.map((c) => c.op)).toEqual(["OrderCancelRead"]);
    expect(await rowOf(a.id)).toMatchObject({ status: "FAILED", lastError: PREPAID_AT_SEND });
    const [t] = await tasks(a.id, ORDER_CANCEL_FAILED_TASK);
    expect(t).toMatchObject({ severity: "CRITICAL" });
    expect(t!.title.startsWith("ПЛАТЕНА - ВАЖНО!")).toBe(true);
    expect(t!.body).toContain("НЕ е анулирана в Shopify");
    expect(shop.get(a.gid)!.cancelledAt).toBeNull();
    // The FAILED tripped the breaker (bot-cancel-breaker.test.ts): the owner turns it back on.
    const blocked = await order();
    expect(await (await post(blocked.number, body(blocked.email))).json()).toMatchObject({
      error: "auto_cancel_tripped",
      reason: "shopify_failed",
    });
    await reenable();

    // The CRM order turned PREPAID after the bot's cancel (a person corrected it): same outcome.
    const b = await order();
    await post(b.number, body(b.email));
    await g.db.order.update({ where: { id: b.id }, data: { paymentMethod: "PREPAID", codAmount: null } });
    shop.set(b.gid, { cancelledAt: null, note: null, tags: [] });
    calls.length = 0;
    const rb = await rowOf(b.id);
    expect(await processOrderCancel(rb.id, clients)).toBe("FAILED");
    expect(ops("OrderCancel")).toHaveLength(0);
    expect(await rowOf(b.id)).toMatchObject({ status: "FAILED", lastError: PREPAID_AT_SEND });
    expect(await tasks(b.id, ORDER_CANCEL_FAILED_TASK)).toHaveLength(1);
  });

  it("sender LIVE: cancel, note appended once (customer's note kept), tags; a retry sends nothing twice", async () => {
    await setMode("LIVE");
    const o = await order();
    await post(o.number, body(o.email));
    shop.set(o.gid, { cancelledAt: null, note: "Customer: please gift wrap", tags: ["vip"] });
    const row = await rowOf(o.id);
    expect(await processOrderCancel(row.id, clients)).toBe("SENT");
    expect(ops("OrderCancel")).toHaveLength(1);
    expect(ops("OrderCancel")[0]!.vars).toMatchObject({
      refundMethod: { originalPaymentMethodsRefund: false },
      notifyCustomer: true,
      restock: true,
      reason: "CUSTOMER",
      staffNote: staffNoteFor(TICKET),
    });
    expect(shop.get(o.gid)!.note).toBe(`Customer: please gift wrap\n${noteLineFor(TICKET)}`);
    expect(shop.get(o.gid)!.tags).toEqual(["vip", ...BOT_CANCEL_TAGS]);
    expect(
      await g.db.auditLog.count({ where: { action: "shopify.order_cancel.sent", entityId: o.id } }),
    ).toBe(1);
    // The same row once more (e.g. a crash before SENT was stored): everything is in place — nothing is sent.
    await g.db.shopifyOrderCancel.update({ where: { id: row.id }, data: { status: "PENDING" } });
    calls.length = 0;
    expect(await processOrderCancel(row.id, clients)).toBe("SENT");
    expect(calls.map((c) => c.op)).toEqual(["OrderCancelRead"]);
    expect(shop.get(o.gid)!.note).toBe(`Customer: please gift wrap\n${noteLineFor(TICKET)}`);
    expect((await g.db.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("CANCELLED");
    expect((await sweepOrderCancels()).ready).not.toContain(row.id);
  });

  it("sender LIVE: already cancelled in Shopify is done; an async cancel job is confirmed by the next read", async () => {
    await setMode("LIVE");
    const a = await order();
    await post(a.number, body(a.email));
    shop.set(a.gid, { cancelledAt: new Date().toISOString(), note: null, tags: [] });
    expect(await processOrderCancel((await rowOf(a.id)).id, clients)).toBe("SENT");
    expect(ops("OrderCancel")).toHaveLength(0);
    expect(shop.get(a.gid)!.note).toBe(noteLineFor(TICKET));

    const b = await order();
    await post(b.number, body(b.email));
    shop.set(b.gid, { cancelledAt: null, note: null, tags: [] });
    const row = await rowOf(b.id);
    behaviour = { cancelDone: false };
    expect(await processOrderCancel(row.id, clients)).toBe("PENDING");
    const pending = await rowOf(b.id);
    expect(pending.nextAttemptAt).not.toBeNull();
    expect(pending.cancelRequestedAt).not.toBeNull();
    // Still running at Shopify on the next attempt: not sent again.
    const later = new Date(pending.nextAttemptAt!.getTime() + 1000);
    expect(later.getTime() - pending.cancelRequestedAt!.getTime()).toBeLessThan(CANCEL_CONFIRM_MS);
    expect(await processOrderCancel(row.id, clients, later)).toBe("PENDING");
    expect(ops("OrderCancel")).toHaveLength(1);
    // The job finished: the read-back confirms it.
    shop.get(b.gid)!.cancelledAt = new Date().toISOString();
    const next = (await rowOf(b.id)).nextAttemptAt!;
    expect(await processOrderCancel(row.id, clients, new Date(next.getTime() + 1000))).toBe("SENT");
    expect(ops("OrderCancel")).toHaveLength(1);
  });

  it("sender LIVE: orderCancel user errors → FAILED + CRITICAL task; unclear answers retry, then FAILED", async () => {
    await setMode("LIVE");
    const a = await order("READY");
    expect((await post(a.number, body(a.email))).status).toBe(202);
    shop.set(a.gid, { cancelledAt: null, note: null, tags: [] });
    behaviour = { cancelErrors: [{ field: ["orderId"], message: "Cannot cancel", code: "INVALID" }] };
    expect(await processOrderCancel((await rowOf(a.id)).id, clients)).toBe("FAILED");
    const [t] = await tasks(a.id, ORDER_CANCEL_FAILED_TASK);
    expect(t).toMatchObject({ severity: "CRITICAL" });
    expect(t!.title).toBe(`Анулирането в Shopify не мина: ${a.number} — анулирайте ръчно в Shopify`);
    await reenable(); // the FAILED tripped the breaker

    const b = await order();
    await post(b.number, body(b.email));
    shop.set(b.gid, { cancelledAt: null, note: null, tags: [] });
    behaviour = { throwOn: "OrderCancelRead" };
    const id = (await rowOf(b.id)).id;
    let now = new Date();
    for (let i = 1; i < ORDER_CANCEL_MAX_ATTEMPTS; i++) {
      expect(await processOrderCancel(id, clients, now)).toBe("PENDING");
      now = new Date((await rowOf(b.id)).nextAttemptAt!.getTime() + 1000);
    }
    expect(await processOrderCancel(id, clients, now)).toBe("FAILED");
    expect(await tasks(b.id, ORDER_CANCEL_FAILED_TASK)).toHaveLength(1);
  });

  it("sender LIVE: waiting for the cancel job never uses up the attempts; a refused re-send while a job may run is retried", async () => {
    await setMode("LIVE");
    const o = await order();
    await post(o.number, body(o.email));
    shop.set(o.gid, { cancelledAt: null, note: null, tags: [] });
    const id = (await rowOf(o.id)).id;
    behaviour = { cancelDone: false };
    let now = new Date();
    const start = now.getTime();
    // Many waits inside the confirm window: one orderCancel, attempts stay at 1, never FAILED.
    for (let i = 0; i < ORDER_CANCEL_MAX_ATTEMPTS + 3; i++) {
      expect(await processOrderCancel(id, clients, now)).toBe("PENDING");
      const r = await rowOf(o.id);
      expect(r.attempts).toBe(1);
      now = new Date(r.nextAttemptAt!.getTime() + 1);
      if (now.getTime() - start >= CANCEL_CONFIRM_MS - 60_000) break;
    }
    expect(ops("OrderCancel")).toHaveLength(1);
    // Past the window the cancel is sent again (after a read); Shopify refuses it while the first job still runs:
    // retried later, not FAILED.
    behaviour = { cancelErrors: [{ field: null, message: "Order is being cancelled", code: "INVALID" }] };
    now = new Date(start + CANCEL_CONFIRM_MS + 1000);
    await g.db.shopifyOrderCancel.update({ where: { id }, data: { nextAttemptAt: null } });
    expect(await processOrderCancel(id, clients, now)).toBe("PENDING");
    expect(ops("OrderCancel")).toHaveLength(2);
    expect(await tasks(o.id, ORDER_CANCEL_FAILED_TASK)).toHaveLength(0);
    // The job finished meanwhile: the next read confirms it.
    shop.get(o.gid)!.cancelledAt = new Date().toISOString();
    const next = (await rowOf(o.id)).nextAttemptAt!;
    expect(await processOrderCancel(id, clients, new Date(next.getTime() + 1))).toBe("SENT");
    expect(ops("OrderCancel")).toHaveLength(2);
  });

  it("sender LIVE: a note too long for the ticket line is left alone, recorded and said in the task", async () => {
    await setMode("LIVE");
    const o = await order();
    await post(o.number, body(o.email));
    const long = "z".repeat(4990);
    shop.set(o.gid, { cancelledAt: null, note: long, tags: [] });
    expect(await processOrderCancel((await rowOf(o.id)).id, clients)).toBe("SENT");
    expect(ops("OrderNoteUpdate")).toHaveLength(0);
    expect(shop.get(o.gid)!.note).toBe(long);
    expect(((await rowOf(o.id)).request as { note: unknown }).note).toBe(NOTE_SKIPPED_TOO_LONG);
    const audit = await g.db.auditLog.findFirstOrThrow({
      where: { action: "shopify.order_cancel.sent", entityId: o.id },
    });
    expect((audit.after as { note?: string }).note).toBe(NOTE_SKIPPED_TOO_LONG);
    const [t] = await tasks(o.id);
    expect(t!.body).toContain("НЕ е добавен в бележката");
  });

  it("the import of the order cancelled in Shopify afterwards opens no task and changes nothing", async () => {
    // A cash-on-delivery order (prepaid ones are never auto-cancelled).
    const store = await g.db.store.update({
      where: { id: g.store.id },
      data: { codGateways: ["Cash on Delivery (COD)"] },
    });
    const base = {
      ...SYNTHETIC_ORDERS[0]!,
      id: `gid://shopify/Order/99${stamp}`,
      name: `#BOTIMP${stamp}`,
      email: `buyer-imp-${stamp}@example.com`,
    };
    const first = await importShopifyOrder(g.accountId, store, base);
    expect((await g.db.order.findUniqueOrThrow({ where: { id: first.orderId } })).status).toBe("IMPORTED");
    expect((await post(`BOTIMP${stamp}`, body(base.email))).status).toBe(202);
    const events = await g.db.orderEvent.count({ where: { orderId: first.orderId } });
    const alerts = await g.db.alert.count({ where: { entityId: first.orderId } });
    const at = new Date(Date.parse(base.updatedAt) + 60_000).toISOString();
    await importShopifyOrder(g.accountId, store, {
      ...base,
      updatedAt: at,
      cancelledAt: at,
      tags: [...BOT_CANCEL_TAGS],
      note: noteLineFor(TICKET),
    });
    const after = await g.db.order.findUniqueOrThrow({ where: { id: first.orderId } });
    expect(after.status).toBe("CANCELLED");
    expect(after.cancelledAt).not.toBeNull();
    expect(await g.db.orderEvent.count({ where: { orderId: first.orderId } })).toBe(events);
    expect(await g.db.alert.count({ where: { entityId: first.orderId } })).toBe(alerts);
    expect(
      await systemDb().alert.count({
        where: { entityId: first.orderId, kind: "shopify_cancelled_after_approval" },
      }),
    ).toBe(0);
  });
});

describe("money received (pure)", () => {
  it("Shopify: the received amount or a PAID / PARTIALLY_PAID status; authorized only, unknown or unparsable is not", () => {
    const s = (status: string | null, amount: string) =>
      shopifyMoneyReceived({ displayFinancialStatus: status, totalReceivedSet: { shopMoney: { amount } } });
    expect(s("PAID", "0.00")).toBe(true);
    expect(s("PENDING", "0.01")).toBe(true);
    expect(s("PARTIALLY_PAID", "0.00")).toBe(true);
    expect(s("AUTHORIZED", "0.00")).toBe(false);
    expect(s("FOO_NEW", "0.00")).toBe(false);
    expect(s(null, "abc")).toBe(false);
  });

  it("CRM: PREPAID, COD below the total, or Shopify's outstanding below the total", () => {
    const m = (o: Partial<Parameters<typeof moneyReceived>[0]>) =>
      moneyReceived({ paymentMethod: "COD", total: "40.00", codAmount: "40.00", raw: null, ...o });
    expect(m({})).toBe(false);
    expect(m({ paymentMethod: "PREPAID" })).toBe(true);
    expect(m({ codAmount: "10.00" })).toBe(true);
    expect(m({ codAmount: null })).toBe(false);
    expect(m({ total: "0.00", codAmount: null })).toBe(false);
    expect(m({ raw: {} })).toBe(false);
  });
});
