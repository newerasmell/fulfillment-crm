import { describe, expect, it, vi } from "vitest";
import { POST as cancelPOST } from "@/app/api/v1/orders/[number]/cancel/route";
import { euTestGroup, euTestOrder } from "@/server/eushipments/test-fixtures";
import {
  BREAKER_HEAL_LOOKBACK_MS,
  healBreakerTrips,
  processOrderCancel,
  sweepOrderCancels,
} from "@/server/shopify/order-cancel-write";
import {
  BOT_CANCEL_TRIPPED_TASK,
  getBotCancelSettings,
  saveBotCancelSettings,
  tripBotCancel,
} from "./bot-cancel";
import { createApiKey } from "./keys";

// A trip lost after a Shopify FAILED (owner decision 2026-12-09) is made by the next sweep. Synthetic data only.

const fail = vi.hoisted(() => ({ next: 0 }));
vi.mock("./bot-cancel", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./bot-cancel")>();
  return {
    ...orig,
    tripBotCancel: vi.fn(async (...args: Parameters<typeof orig.tripBotCancel>) => {
      if (fail.next > 0) {
        fail.next--;
        throw new Error("database blip");
      }
      return orig.tripBotCancel(...args);
    }),
  };
});

const TICKET = "https://example-support.gorgias.com/app/ticket/777";

describe("bot cancel breaker: self-healing trip", () => {
  it("the trip throws once (the sender still finishes FAILED with its task); the next sweep trips; a re-enable settles it", async () => {
    const g = await euTestGroup("brk-heal");
    await g.db.countrySetting.create({ data: { accountId: g.accountId, country: "BG", currency: "EUR" } });
    await g.db.store.update({ where: { id: g.store.id }, data: { writeBackMode: "LIVE" } });
    const key = (await createApiKey(g.owner, { name: "Bot", scopes: ["orders:cancel"] })).key;
    const settings = {
      enabled: true,
      dailyCap: 100,
      maxPerHour: 100,
      maxPerCustomerDay: 100,
      maxOrderValue: {},
      seenTrippedAt: null as string | null,
    };
    await saveBotCancelSettings(g.owner, settings);
    const stamp = Date.now() % 1_000_000;
    const { order: o } = await euTestOrder(g, { number: `#HEAL${stamp}`, phone: "0888 411 222" });
    await g.db.order.update({
      where: { id: o.id },
      data: { status: "READY", email: "heal@example.com", shopifyOrderGid: `gid://shopify/Order/66${stamp}` },
    });
    const res = await cancelPOST(
      new Request(`https://crm.example/api/v1/orders/HEAL${stamp}/cancel`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ email: "heal@example.com", ticket_url: TICKET }),
      }),
      { params: Promise.resolve({ number: `HEAL${stamp}` }) },
    );
    expect(res.status).toBe(202);
    const row = await g.db.shopifyOrderCancel.findFirstOrThrow({
      where: { accountId: g.accountId, orderId: o.id },
    });

    fail.next = 1;
    expect(
      await processOrderCancel(row.id, async () => {
        throw new Error("store disconnected");
      }),
    ).toBe("FAILED");
    // The trip was lost, the rest of the FAILED handling was not.
    expect((await getBotCancelSettings(g.accountId)).trippedAt).toBeNull();
    expect(await g.db.alert.count({ where: { entityId: o.id, kind: "shopify_order_cancel_failed" } })).toBe(
      1,
    );

    await sweepOrderCancels();
    const st = await getBotCancelSettings(g.accountId);
    expect(st).toMatchObject({ enabled: false, trippedReason: "shopify_failed" });
    expect(st.trippedDetail!.orders).toEqual([`HEAL${stamp}`]);
    expect(await g.db.alert.count({ where: { accountId: g.accountId, kind: BOT_CANCEL_TRIPPED_TASK } })).toBe(
      1,
    );

    // The owner re-enables: the same FAILED row never trips it again.
    await saveBotCancelSettings(g.owner, { ...settings, seenTrippedAt: st.trippedAt });
    await sweepOrderCancels();
    expect(await getBotCancelSettings(g.accountId)).toMatchObject({ enabled: true, trippedAt: null });
    expect(
      await g.db.auditLog.count({ where: { accountId: g.accountId, action: "api.bot_cancel.tripped" } }),
    ).toBe(1);
  });

  /** An account with the feature on, a LIVE store and a cancel key; `fails()` = a bot cancel whose Shopify side FAILED. */
  async function account(label: string) {
    const g = await euTestGroup(`brk-${label}`);
    await g.db.countrySetting.create({ data: { accountId: g.accountId, country: "BG", currency: "EUR" } });
    await g.db.store.update({ where: { id: g.store.id }, data: { writeBackMode: "LIVE" } });
    const key = (await createApiKey(g.owner, { name: "Bot", scopes: ["orders:cancel"] })).key;
    const settings = {
      enabled: true,
      dailyCap: 100,
      maxPerHour: 100,
      maxPerCustomerDay: 100,
      maxOrderValue: {},
      seenTrippedAt: null as string | null,
    };
    await saveBotCancelSettings(g.owner, settings);
    let i = 0;
    const stamp = Date.now() % 1_000_000;
    async function cancel() {
      const num = `HL${label}${stamp}-${++i}`;
      const email = `heal-${label}-${i}@example.com`;
      const { order: o } = await euTestOrder(g, { number: `#${num}`, phone: `0888 5${i}${i} 3${i}3` });
      await g.db.order.update({
        where: { id: o.id },
        data: { status: "READY", email, shopifyOrderGid: `gid://shopify/Order/55${stamp}${i}` },
      });
      const res = await cancelPOST(
        new Request(`https://crm.example/api/v1/orders/${num}/cancel`, {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({ email, ticket_url: TICKET }),
        }),
        { params: Promise.resolve({ number: num }) },
      );
      expect(res.status).toBe(202);
      const row = await g.db.shopifyOrderCancel.findFirstOrThrow({
        where: { accountId: g.accountId, orderId: o.id },
      });
      return { number: num, rowId: row.id };
    }
    async function failRow(rowId: string, opts: { tripLost: boolean }) {
      fail.next = opts.tripLost ? 1 : 0;
      expect(
        await processOrderCancel(rowId, async () => {
          throw new Error("store disconnected");
        }),
      ).toBe("FAILED");
      fail.next = 0;
    }
    async function fails(opts: { tripLost: boolean }) {
      const c = await cancel();
      await failRow(c.rowId, opts);
      return c;
    }
    const st = () => getBotCancelSettings(g.accountId);
    return { g, settings, fails, cancel, failRow, st };
  }

  it("an account configured before the breaker (no failuresSettledAt): the first sweep settles its old failures, a later lost trip is made", async () => {
    const a = await account("init");
    await a.fails({ tripLost: true });
    // As before the breaker existed: no failuresSettledAt stored.
    const acc = await a.g.db.account.findUniqueOrThrow({ where: { id: a.g.accountId } });
    const s = acc.settings as { botAutoCancel: Record<string, unknown> };
    delete s.botAutoCancel.failuresSettledAt;
    await a.g.db.account.update({ where: { id: a.g.accountId }, data: { settings: s as never } });
    expect((await a.st()).failuresSettledAt).toBeNull();

    await sweepOrderCancels();
    expect(await a.st()).toMatchObject({ enabled: true, trippedAt: null });
    expect((await a.st()).failuresSettledAt).not.toBeNull();
    await sweepOrderCancels(); // still nothing: the old failure is settled
    expect((await a.st()).trippedAt).toBeNull();

    const later = await a.fails({ tripLost: true });
    expect((await a.st()).trippedAt).toBeNull();
    await sweepOrderCancels();
    const st = await a.st();
    expect(st).toMatchObject({ enabled: false, trippedReason: "shopify_failed" });
    expect(st.trippedDetail!.orders).toEqual([later.number]);
  });

  it("a failure older than the look-back does not trip; within it, it does", async () => {
    const a = await account("lookback");
    await a.fails({ tripLost: true });
    await healBreakerTrips(new Date(Date.now() + BREAKER_HEAL_LOOKBACK_MS + 60 * 60_000));
    expect((await a.st()).trippedAt).toBeNull();
    await healBreakerTrips(new Date());
    expect((await a.st()).trippedReason).toBe("shopify_failed");
  });

  it("already tripped: a lost merge is merged by the sweep (one task); a re-enable meanwhile wins over the heal", async () => {
    const a = await account("merge");
    const first = await a.cancel();
    const second = await a.cancel();
    await a.failRow(first.rowId, { tripLost: false });
    await a.failRow(second.rowId, { tripLost: true });
    expect((await a.st()).trippedDetail!.orders).toEqual([first.number]);
    await sweepOrderCancels();
    expect((await a.st()).trippedDetail!.orders).toEqual([first.number, second.number]);
    expect(
      await a.g.db.alert.count({
        where: { accountId: a.g.accountId, kind: BOT_CANCEL_TRIPPED_TASK, status: { not: "RESOLVED" } },
      }),
    ).toBe(1);

    // Re-enabled: the guard sees those failures settled and does nothing.
    const failedAt = (await a.g.db.shopifyOrderCancel.findFirstOrThrow({ where: { id: second.rowId } }))
      .updatedAt;
    await saveBotCancelSettings(a.g.owner, { ...a.settings, seenTrippedAt: (await a.st()).trippedAt });
    expect(
      await tripBotCancel(
        a.g.accountId,
        "shopify_failed",
        { orders: [second.number], limit: null, error: "x" },
        new Date(),
        {
          failedAt,
        },
      ),
    ).toBe(false);
    expect(await a.st()).toMatchObject({ enabled: true, trippedAt: null });
  });
});
