import { beforeEach, describe, expect, it } from "vitest";
import { POST as cancelPOST } from "@/app/api/v1/orders/[number]/cancel/route";
import type { ShopifyClient } from "@/integrations/shopify/client";
import { euTestGroup, euTestOrder } from "@/server/eushipments/test-fixtures";
import type { StoreClientFactory } from "@/server/fulfill/writeback";
import { PREPAID_AT_SEND, processOrderCancel } from "@/server/shopify/order-cancel-write";
import {
  aboveValueLimit,
  BOT_CANCEL_TRIPPED_TASK,
  BotCancelSettingsInput,
  botCancelOrder,
  botCancelSettingsOf,
  getBotCancelSettings,
  PREPAID_REFUSAL_TELEGRAM_NOTE,
  saveBotCancelSettings,
  tripTaskOf,
} from "./bot-cancel";
import { resetFailedAuth } from "./http";
import { createApiKey, resetRateLimits } from "./keys";

// The support bot's auto-cancel circuit breaker (owner decision 2026-12-09). Synthetic data only; Shopify is a mock.

const TICKET = "https://example-support.gorgias.com/app/ticket/654321";
const stamp = Date.now() % 1_000_000;
let n = 0;

type Limits = {
  maxPerHour?: number;
  maxPerCustomerDay?: number;
  maxOrderValue?: Record<string, number>;
  dailyCap?: number;
};

/** A fresh account (its own counts), the feature on with `limits`, a cancel key. */
async function setup(label: string, limits: Limits = {}) {
  const g = await euTestGroup(`brk-${label}`);
  await g.db.countrySetting.create({ data: { accountId: g.accountId, country: "BG", currency: "EUR" } });
  const created = await createApiKey(g.owner, { name: "Bot", scopes: ["orders:read", "orders:cancel"] });
  const key = created.key;
  const caller = { keyId: created.id, accountId: g.accountId, scopes: ["orders:read", "orders:cancel"] };
  /** The cancel as the route makes it, at a chosen `now` (the windows are counted back from it). */
  const cancelAt = (o: { number: string; email: string }, now: Date) =>
    botCancelOrder(caller, o.number, { email: o.email, ticket_url: TICKET, reason: null }, now);
  const settings = {
    enabled: true,
    dailyCap: limits.dailyCap ?? 500,
    maxPerHour: limits.maxPerHour ?? 500,
    maxPerCustomerDay: limits.maxPerCustomerDay ?? 100,
    maxOrderValue: limits.maxOrderValue ?? {},
    seenTrippedAt: null as string | null,
  };
  await saveBotCancelSettings(g.owner, settings);

  const post = (number: string, email: string) =>
    cancelPOST(
      new Request(`https://crm.example/api/v1/orders/${encodeURIComponent(number)}/cancel`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ email, ticket_url: TICKET }),
      }),
      { params: Promise.resolve({ number }) },
    );

  /** A READY Shopify COD order; e-mail / total / currency as given. */
  async function order(opts: { email?: string; total?: string; currency?: string } = {}) {
    const i = ++n;
    const num = `#BRK${stamp}-${i}`;
    const { order: o } = await euTestOrder(g, {
      number: num,
      phone: `0888 3${String(i % 100).padStart(2, "0")} ${String(stamp).slice(-3)}`,
    });
    const email = opts.email ?? `buyer_brk-${i}@example.com`;
    const total = opts.total ?? "40.00";
    await g.db.order.update({
      where: { id: o.id },
      data: {
        status: "READY",
        email,
        shopifyOrderGid: `gid://shopify/Order/77${stamp}${i}`,
        total,
        subtotal: total,
        codAmount: total,
        codLocalAmount: total,
        currency: opts.currency ?? "EUR",
      },
    });
    return { id: o.id, number: num.slice(1), email, gid: `gid://shopify/Order/77${stamp}${i}` };
  }

  const settingsNow = () => getBotCancelSettings(g.accountId);
  const tripTasks = () =>
    g.db.alert.findMany({ where: { accountId: g.accountId, kind: BOT_CANCEL_TRIPPED_TASK } });
  const tripAudits = () =>
    g.db.auditLog.findMany({ where: { accountId: g.accountId, action: "api.bot_cancel.tripped" } });
  const statusOf = async (id: string) => (await g.db.order.findUniqueOrThrow({ where: { id } })).status;
  return { g, key, settings, post, order, settingsNow, tripTasks, tripAudits, statusOf, cancelAt };
}

beforeEach(() => {
  resetRateLimits();
  resetFailedAuth();
});

describe("bot cancel breaker: pure parts", () => {
  it("settings validation: ISO 4217 upper-case codes, positive amounts, whole-number limits", () => {
    const ok = {
      enabled: true,
      dailyCap: 20,
      maxPerHour: 5,
      maxPerCustomerDay: 2,
      maxOrderValue: { EUR: 150, CZK: 3800 },
      seenTrippedAt: null,
    };
    expect(BotCancelSettingsInput.safeParse(ok).success).toBe(true);
    expect(BotCancelSettingsInput.safeParse({ ...ok, maxOrderValue: {} }).success).toBe(true);
    for (const bad of [
      { maxOrderValue: { eur: 150 } },
      { maxOrderValue: { EU: 150 } },
      { maxOrderValue: { EURO: 150 } },
      { maxOrderValue: { E1R: 150 } },
      { maxOrderValue: { " EUR": 150 } },
      { maxOrderValue: { EUR: 0 } },
      { maxOrderValue: { EUR: -5 } },
      { maxOrderValue: { EUR: Number.NaN } },
      { maxOrderValue: { EUR: "150" } },
      { maxPerHour: 0 },
      { maxPerHour: -1 },
      { maxPerHour: 2.5 },
      { maxPerHour: 501 },
      { maxPerCustomerDay: 0 },
      { maxPerCustomerDay: 101 },
    ])
      expect(BotCancelSettingsInput.safeParse({ ...ok, ...bad }).success, JSON.stringify(bad)).toBe(false);
  });

  it("stored settings: bad entries dropped, an empty table means no limit, a trip needs a reason", () => {
    const s = botCancelSettingsOf({
      botAutoCancel: { enabled: true, maxOrderValue: { EUR: 100, eur: 5, CZK: -1 }, maxPerHour: 0 },
    });
    expect(s.maxOrderValue).toEqual({ EUR: 100 });
    expect(s.maxPerHour).toBe(5);
    expect(botCancelSettingsOf({ botAutoCancel: { maxOrderValue: {} } }).maxOrderValue).toEqual({});
    expect(
      botCancelSettingsOf({ botAutoCancel: { trippedAt: new Date().toISOString(), trippedReason: "nope" } })
        .trippedAt,
    ).toBeNull();
    expect(aboveValueLimit({ EUR: 150 }, "EUR", "150.00")).toBe(false);
    expect(aboveValueLimit({ EUR: 150 }, "EUR", "150.01")).toBe(true);
    expect(aboveValueLimit({ EUR: 150 }, "eur", "151")).toBe(true);
    expect(aboveValueLimit({ EUR: 150 }, "USD", "99999")).toBe(false);
    const t = tripTaskOf("hourly_burst", { orders: ["1001", "1002"], limit: 5, error: null });
    expect(t.title).toBe("Автоматичното анулиране от бота е СПРЯНО: повече от 5 анулирания за 1 час");
    expect(t.body).toContain("1001, 1002");
    expect(t.body).toContain("Настройки → API ключове");
  });
});

describe("bot cancel breaker (database)", () => {
  it("hourly burst: the first 5 succeed, the 6th is refused and trips (off, one task, audit); later calls stay tripped", async () => {
    const s = await setup("hour", { maxPerHour: 5 });
    const ok = [];
    for (let i = 0; i < 5; i++) {
      const o = await s.order();
      const res = await s.post(o.number, o.email);
      expect(res.status, `call ${i + 1}`).toBe(202);
      ok.push(o);
    }
    const sixth = await s.order();
    const res = await s.post(sixth.number, sixth.email);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "auto_cancel_tripped", reason: "hourly_burst" });
    expect(await s.statusOf(sixth.id)).toBe("READY");
    expect(await s.g.db.shopifyOrderCancel.count({ where: { orderId: sixth.id } })).toBe(0);

    const st = await s.settingsNow();
    expect(st).toMatchObject({ enabled: false, trippedReason: "hourly_burst" });
    expect(st.trippedAt).not.toBeNull();
    expect(st.trippedDetail!.limit).toBe(5);
    expect(st.trippedDetail!.orders).toEqual([...ok.map((o) => o.number), sixth.number]);
    // Order numbers only — never an e-mail.
    const stored = await s.g.db.account.findUniqueOrThrow({ where: { id: s.g.accountId } });
    expect(JSON.stringify(stored.settings)).not.toContain("@");

    const tasks = await s.tripTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ severity: "CRITICAL", isTask: true, status: "OPEN" });
    expect(tasks[0]!.title).toBe("Автоматичното анулиране от бота е СПРЯНО: повече от 5 анулирания за 1 час");
    expect(tasks[0]!.body).toContain(sixth.number);
    expect(tasks[0]!.body).toContain("Настройки → API ключове");
    expect(tasks[0]!.body).not.toContain("@");
    const audits = await s.tripAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]!.userId).toBeNull();

    // Any later call: still tripped (not "disabled"), nothing new.
    const seventh = await s.order();
    const later = await s.post(seventh.number, seventh.email);
    expect(later.status).toBe(409);
    expect(await later.json()).toMatchObject({ error: "auto_cancel_tripped", reason: "hourly_burst" });
    expect(await s.statusOf(seventh.id)).toBe("READY");
    expect(await s.tripTasks()).toHaveLength(1);
    expect(await s.tripAudits()).toHaveLength(1);
    // A repeat for an order already cancelled is still answered as before.
    expect((await s.post(ok[0]!.number, ok[0]!.email)).status).toBe(200);
  });

  it("same customer: the 3rd cancel for one e-mail in 24 h (any case / spaces) is refused and trips; others unaffected before", async () => {
    const s = await setup("cust", { maxPerCustomerDay: 2 });
    const a = await s.order({ email: "Repeat_Buyer@Example.com" });
    const b = await s.order({ email: "  repeat_buyer@example.COM " });
    const other1 = await s.order({ email: "someone-else@example.com" });
    const other2 = await s.order({ email: "someone-else@example.com" });
    const c = await s.order({ email: "repeat_buyer@example.com" });
    expect((await s.post(a.number, a.email)).status).toBe(202);
    expect((await s.post(b.number, b.email.trim())).status).toBe(202);
    // Other customers are not affected by this one's count.
    expect((await s.post(other1.number, other1.email)).status).toBe(202);
    expect((await s.post(other2.number, other2.email)).status).toBe(202);
    const res = await s.post(c.number, c.email);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "auto_cancel_tripped", reason: "same_customer" });
    expect(await s.statusOf(c.id)).toBe("READY");
    const st = await s.settingsNow();
    expect(st).toMatchObject({ enabled: false, trippedReason: "same_customer" });
    expect(st.trippedDetail!.orders).toEqual([a.number, b.number, c.number]);
    const tasks = await s.tripTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.title).toBe(
      "Автоматичното анулиране от бота е СПРЯНО: повече от 2 анулирания за един клиент за 24 часа",
    );
    expect(tasks[0]!.body).not.toContain("@");
    expect(await s.tripAudits()).toHaveLength(1);
  });

  it("high value: refused 409 high_value without a trip (EUR, CZK); a currency without a limit passes", async () => {
    const s = await setup("value", { maxOrderValue: { EUR: 150, CZK: 3800 } });
    const refused = async (o: { number: string; email: string; id: string }) => {
      const res = await s.post(o.number, o.email);
      expect(res.status).toBe(409);
      const j = await res.json();
      expect(j).toMatchObject({ error: "not_auto_cancellable", reason: "high_value", telegram_note: null });
      expect((j as { cancel: unknown }).cancel).toHaveProperty("possible");
      expect(await s.statusOf(o.id)).toBe("READY");
    };
    await refused(await s.order({ total: "150.01", currency: "EUR" }));
    await refused(await s.order({ total: "3800.50", currency: "CZK" }));
    const atLimit = await s.order({ total: "150.00", currency: "EUR" });
    expect((await s.post(atLimit.number, atLimit.email)).status).toBe(202);
    const czk = await s.order({ total: "3000.00", currency: "CZK" });
    expect((await s.post(czk.number, czk.email)).status).toBe(202);
    const usd = await s.order({ total: "99999.00", currency: "USD" });
    expect((await s.post(usd.number, usd.email)).status).toBe(202);
    expect(await s.settingsNow()).toMatchObject({ enabled: true, trippedAt: null });
    expect(await s.tripTasks()).toHaveLength(0);
  });

  it("high value of a (partly) paid order: refused as prepaid with the Telegram note (the paid check comes first)", async () => {
    const s = await setup("value-paid", { maxOrderValue: { EUR: 150 } });
    const o = await s.order({ total: "400.00" });
    await s.g.db.order.update({ where: { id: o.id }, data: { codAmount: "100.00" } });
    expect(await (await s.post(o.number, o.email)).json()).toMatchObject({
      reason: "prepaid",
      telegram_note: PREPAID_REFUSAL_TELEGRAM_NOTE,
    });
  });

  it("Shopify FAILED trips it (incl. prepaid_at_send) — one task even when two fail", async () => {
    const s = await setup("failed");
    await s.g.db.store.update({ where: { id: s.g.store.id }, data: { writeBackMode: "LIVE" } });
    const a = await s.order();
    const b = await s.order();
    expect((await s.post(a.number, a.email)).status).toBe(202);
    expect((await s.post(b.number, b.email)).status).toBe(202);
    const rowOf = (orderId: string) =>
      s.g.db.shopifyOrderCancel.findFirstOrThrow({ where: { accountId: s.g.accountId, orderId } });

    // a: no Shopify client → FAILED.
    const broken: StoreClientFactory = async () => {
      throw new Error("store disconnected");
    };
    expect(await processOrderCancel((await rowOf(a.id)).id, broken)).toBe("FAILED");
    let st = await s.settingsNow();
    expect(st).toMatchObject({ enabled: false, trippedReason: "shopify_failed" });
    expect(st.trippedDetail).toMatchObject({ orders: [a.number], error: "no Shopify client" });
    expect(await s.tripTasks()).toHaveLength(1);

    // b: Shopify reports money received → FAILED prepaid_at_send; still one task, both orders in it.
    const client = {
      async query(doc: string, vars: Record<string, unknown>, schema: { parse: (x: unknown) => unknown }) {
        if (!doc.includes("OrderCancelRead")) throw new Error("only the read is expected");
        return schema.parse({
          order: {
            id: vars.id,
            cancelledAt: null,
            note: null,
            tags: [],
            displayFinancialStatus: "PAID",
            totalReceivedSet: { shopMoney: { amount: "40.00", currencyCode: "EUR" } },
          },
        });
      },
    } as unknown as ShopifyClient;
    const paid: StoreClientFactory = async () => ({ client, store: { notifyCustomer: false } });
    expect(await processOrderCancel((await rowOf(b.id)).id, paid)).toBe("FAILED");
    expect(await rowOf(b.id)).toMatchObject({ lastError: PREPAID_AT_SEND });
    st = await s.settingsNow();
    expect(st.trippedReason).toBe("shopify_failed");
    expect(st.trippedDetail!.orders).toEqual([a.number, b.number]);
    const tasks = await s.tripTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.title).toBe("Автоматичното анулиране от бота е СПРЯНО: анулиране в Shopify не мина");
    expect(tasks[0]!.body).toContain(a.number);
    expect(tasks[0]!.body).toContain(b.number);
    expect(await s.tripAudits()).toHaveLength(1);
    const c = await s.order();
    expect(await (await s.post(c.number, c.email)).json()).toMatchObject({
      error: "auto_cancel_tripped",
      reason: "shopify_failed",
    });
  });

  it("FAILED while the owner had it simply off: tripped too (stays off, the trip is shown)", async () => {
    const s = await setup("failed-off");
    await s.g.db.store.update({ where: { id: s.g.store.id }, data: { writeBackMode: "LIVE" } });
    const a = await s.order();
    expect((await s.post(a.number, a.email)).status).toBe(202);
    await saveBotCancelSettings(s.g.owner, { ...s.settings, enabled: false });
    const b = await s.order();
    expect(await (await s.post(b.number, b.email)).json()).toMatchObject({ error: "auto_cancel_disabled" });
    const row = await s.g.db.shopifyOrderCancel.findFirstOrThrow({
      where: { accountId: s.g.accountId, orderId: a.id },
    });
    await processOrderCancel(row.id, async () => {
      throw new Error("store disconnected");
    });
    expect(await s.settingsNow()).toMatchObject({ enabled: false, trippedReason: "shopify_failed" });
    expect(await (await s.post(b.number, b.email)).json()).toMatchObject({ error: "auto_cancel_tripped" });
  });

  it("only the OWNER re-enables: saving on clears the trip and resolves its task; saving off keeps it; a newer trip is not cleared blind", async () => {
    const s = await setup("reenable", { maxPerHour: 1 });
    const a = await s.order();
    const b = await s.order();
    expect((await s.post(a.number, a.email)).status).toBe(202);
    expect(await (await s.post(b.number, b.email)).json()).toMatchObject({ error: "auto_cancel_tripped" });
    const trippedAt = (await s.settingsNow()).trippedAt!;

    // An ADMIN can neither re-enable nor change thresholds (server-side).
    const admin = { ...s.g.owner, role: "ADMIN" as const };
    await expect(saveBotCancelSettings(admin, { ...s.settings, maxPerHour: 500 })).rejects.toThrow(
      /api.writeKeys/,
    );
    expect(await s.settingsNow()).toMatchObject({ enabled: false, maxPerHour: 1, trippedAt });

    // Saving off (e.g. other limits changed) keeps the trip.
    await saveBotCancelSettings(s.g.owner, { ...s.settings, enabled: false, maxPerHour: 1 });
    expect(await s.settingsNow()).toMatchObject({ enabled: false, trippedReason: "hourly_burst" });
    expect(await (await s.post(b.number, b.email)).json()).toMatchObject({ error: "auto_cancel_tripped" });

    // The form showed another (older) trip: not re-enabled blind.
    await expect(
      saveBotCancelSettings(s.g.owner, { ...s.settings, seenTrippedAt: "2026-01-01T00:00:00.000Z" }),
    ).rejects.toMatchObject({ code: "tripped_meanwhile" });
    expect((await s.settingsNow()).enabled).toBe(false);

    await saveBotCancelSettings(s.g.owner, { ...s.settings, maxPerHour: 10, seenTrippedAt: trippedAt });
    const st = await s.settingsNow();
    expect(st).toMatchObject({
      enabled: true,
      maxPerHour: 10,
      trippedAt: null,
      trippedReason: null,
      trippedDetail: null,
    });
    const [task] = await s.tripTasks();
    expect(task).toMatchObject({ status: "RESOLVED" });
    const audit = await s.g.db.auditLog.findFirstOrThrow({
      where: { accountId: s.g.accountId, action: "api.bot_cancel.settings" },
      orderBy: { createdAt: "desc" },
    });
    expect(audit.userId).toBe(s.g.owner.userId);
    expect((audit.before as { trippedReason?: string }).trippedReason).toBe("hourly_burst");
    expect(audit.after).not.toHaveProperty("trippedAt");
    expect((await s.post(b.number, b.email)).status).toBe(202);
  });

  it("concurrency: simultaneous calls at the hourly limit never exceed it", async () => {
    const s = await setup("race", { maxPerHour: 500 });
    for (let round = 0; round < 3; round++) {
      const before = await s.g.db.shopifyOrderCancel.count({ where: { accountId: s.g.accountId } });
      await saveBotCancelSettings(s.g.owner, { ...s.settings, maxPerHour: before + 1 });
      const orders = await Promise.all([s.order(), s.order(), s.order(), s.order()]);
      const results = await Promise.all(orders.map((o) => s.post(o.number, o.email)));
      const codes = results.map((r) => r.status).sort();
      expect(codes, `round ${round}`).toEqual([202, 409, 409, 409]);
      expect(await s.g.db.shopifyOrderCancel.count({ where: { accountId: s.g.accountId } })).toBe(before + 1);
      const st = await s.settingsNow();
      expect(st).toMatchObject({ enabled: false, trippedReason: "hourly_burst" });
      // One trip → one task and one audit entry, however many calls raced.
      expect((await s.tripTasks()).filter((t) => t.status !== "RESOLVED")).toHaveLength(1);
      expect(await s.tripAudits()).toHaveLength(round + 1);
      await saveBotCancelSettings(s.g.owner, { ...s.settings, seenTrippedAt: st.trippedAt });
    }
  });

  it("a form loaded before any trip (seenTrippedAt null) cannot switch a tripped breaker back on", async () => {
    const s = await setup("seen-null", { maxPerHour: 1 });
    const a = await s.order();
    const b = await s.order();
    expect((await s.post(a.number, a.email)).status).toBe(202);
    expect(await (await s.post(b.number, b.email)).json()).toMatchObject({ error: "auto_cancel_tripped" });
    // s.settings carries seenTrippedAt: null — what the form showed when it was loaded, untripped.
    await expect(saveBotCancelSettings(s.g.owner, { ...s.settings, maxPerHour: 10 })).rejects.toMatchObject({
      code: "tripped_meanwhile",
    });
    expect(await s.settingsNow()).toMatchObject({
      enabled: false,
      trippedReason: "hourly_burst",
      maxPerHour: 1,
    });
    // seenTrippedAt is required.
    const { seenTrippedAt: _omitted, ...without } = s.settings;
    expect(BotCancelSettingsInput.safeParse(without).success).toBe(false);
  });

  it("same customer: e-mails normalised like the order lookup (whitespace inside removed); a LIKE wildcard does not match", async () => {
    const s = await setup("cust-spaces", { maxPerCustomerDay: 2 });
    const a = await s.order({ email: "Spaced Out@Example.com" });
    const b = await s.order({ email: "spacedout@example.com" });
    const wildcard = await s.order({ email: "spaced_out@example.com" }); // "_" would match any character in LIKE
    const c = await s.order({ email: " spaced out @EXAMPLE.com" });
    expect((await s.post(a.number, "spacedout@example.com")).status).toBe(202);
    expect((await s.post(b.number, b.email)).status).toBe(202);
    expect((await s.post(wildcard.number, wildcard.email)).status).toBe(202);
    const res = await s.post(c.number, "SpacedOut@example.com");
    expect(await res.json()).toMatchObject({ error: "auto_cancel_tripped", reason: "same_customer" });
    expect((await s.settingsNow()).trippedDetail!.orders).toEqual([a.number, b.number, c.number]);
  });

  it("window edges: cancels 61 minutes ago are outside the hour, 25 hours ago outside the day", async () => {
    const hour = await setup("edge-hour", { maxPerHour: 2 });
    const h = [await hour.order(), await hour.order(), await hour.order(), await hour.order()];
    expect((await hour.post(h[0]!.number, h[0]!.email)).status).toBe(202);
    expect((await hour.post(h[1]!.number, h[1]!.email)).status).toBe(202);
    // 61 minutes later the two are out of the window.
    const later = new Date(Date.now() + 61 * 60_000);
    expect(await hour.cancelAt(h[2]!, later)).toMatchObject({ kind: "cancelled" });
    // Control: now, all three are in the window → trips.
    expect(await hour.cancelAt(h[3]!, new Date())).toEqual({ kind: "tripped", reason: "hourly_burst" });

    const day = await setup("edge-day", { maxPerCustomerDay: 1 });
    const d = [
      await day.order({ email: "edge-buyer@example.com" }),
      await day.order({ email: "edge-buyer@example.com" }),
      await day.order({ email: "edge-buyer@example.com" }),
    ];
    expect((await day.post(d[0]!.number, d[0]!.email)).status).toBe(202);
    expect(await day.cancelAt(d[1]!, new Date(Date.now() + 25 * 60 * 60_000))).toMatchObject({
      kind: "cancelled",
    });
    expect(await day.cancelAt(d[2]!, new Date())).toEqual({ kind: "tripped", reason: "same_customer" });
  });

  it("already tripped and its task resolved by hand: a later Shopify failure opens a new task", async () => {
    const s = await setup("resolved");
    await s.g.db.store.update({ where: { id: s.g.store.id }, data: { writeBackMode: "LIVE" } });
    const a = await s.order();
    const b = await s.order();
    expect((await s.post(a.number, a.email)).status).toBe(202);
    expect((await s.post(b.number, b.email)).status).toBe(202);
    const broken: StoreClientFactory = async () => {
      throw new Error("store disconnected");
    };
    const rowOf = (orderId: string) =>
      s.g.db.shopifyOrderCancel.findFirstOrThrow({ where: { accountId: s.g.accountId, orderId } });
    await processOrderCancel((await rowOf(a.id)).id, broken);
    await s.g.db.alert.updateMany({
      where: { accountId: s.g.accountId, kind: BOT_CANCEL_TRIPPED_TASK },
      data: { status: "RESOLVED", resolvedAt: new Date() },
    });
    await processOrderCancel((await rowOf(b.id)).id, broken);
    const tasks = await s.tripTasks();
    expect(tasks).toHaveLength(2);
    const open = tasks.filter((t) => t.status !== "RESOLVED");
    expect(open).toHaveLength(1);
    expect(open[0]!.body).toContain(b.number);
    expect(open[0]!.body).not.toContain(a.number);
    expect((await s.settingsNow()).trippedDetail!.orders).toEqual([a.number, b.number]);
    // The same order again (e.g. a re-run) adds nothing.
    await s.g.db.shopifyOrderCancel.update({
      where: { id: (await rowOf(b.id)).id },
      data: { status: "PENDING" },
    });
    await processOrderCancel((await rowOf(b.id)).id, broken);
    expect(await s.tripTasks()).toHaveLength(2);
    expect(await s.tripAudits()).toHaveLength(1);
  });
});
