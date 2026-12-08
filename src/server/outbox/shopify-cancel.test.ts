import { beforeAll, describe, expect, it, vi } from "vitest";
import { euTestGroup, euTestOrder } from "@/server/eushipments/test-fixtures";
import { fulfillOrder } from "@/server/fulfill";
import { enqueueOutbound, processOutbound, stopShopifyCancelledShipments } from "./outbox";

// Synthetic data only; no vendor call (a mocked transport that must never be used).

describe("an order cancelled in Shopify never reaches the warehouse (support-bot question 2026-12-08)", () => {
  let g: Awaited<ReturnType<typeof euTestGroup>>;

  beforeAll(async () => {
    g = await euTestGroup("shopify-cancel");
  });

  it("approved, then cancelled in Shopify: „Изпрати“ refuses it", async () => {
    const { order } = await euTestOrder(g, { number: "#SC-1" });
    await g.db.order.update({
      where: { id: order.id },
      data: { status: "APPROVED", cancelledAt: new Date() },
    });
    expect(await fulfillOrder(g.owner, order.id)).toMatchObject({
      status: "BLOCKED",
      code: "shopify_cancelled",
    });
    expect(await g.db.fulfillment.count({ where: { orderId: order.id } })).toBe(0);
  });

  it("queued before the cancel: the outbox refuses the create-order at send time, one task, nothing sent", async () => {
    const { order } = await euTestOrder(g, { number: "#SC-2" });
    await g.db.order.update({ where: { id: order.id }, data: { status: "QUEUED" } });
    const f = await g.db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: order.id,
        connectionId: g.connection.id,
        externalId: "TST-SC-2",
        status: "QUEUED",
      },
    });
    const { request: req } = await enqueueOutbound({
      accountId: g.accountId,
      connectionId: g.connection.id,
      operation: "eushipments.createOrder",
      idempotencyKey: "order:TST-SC-2",
      payload: { body: {}, ctx: { fulfillmentId: f.id } },
      fulfillmentId: f.id,
    });
    // Cancelled in Shopify after it was queued (the import stores cancelledAt on an approved order).
    await g.db.order.update({ where: { id: order.id }, data: { cancelledAt: new Date() } });
    const send = vi.fn();
    const transport = () => ({ send, readBack: send, supportsTestMode: () => false }) as never;
    expect(await processOutbound(req.id, transport)).toBe("REFUSED");
    expect(send).not.toHaveBeenCalled();
    expect((await g.db.outboundRequest.findUniqueOrThrow({ where: { id: req.id } })).lastError).toBe(
      "shopify_cancelled",
    );
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).status).toBe("SUBMIT_FAILED");
    expect((await g.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("SUBMIT_FAILED");
    const task = await g.db.alert.findFirstOrThrow({
      where: { kind: "order_shopify_cancelled_not_sent", entityId: order.id },
    });
    expect(task.title).toBe("Не е изпратена към склада: TST-SC-2 е анулирана в Shopify");

    // Re-armed by a person (or the sweep): refused again, still one open task.
    await g.db.outboundRequest.update({
      where: { id: req.id },
      data: { status: "PENDING", lastError: null },
    });
    expect(await processOutbound(req.id, transport)).toBe("REFUSED");
    expect(send).not.toHaveBeenCalled();
    expect(
      await g.db.alert.count({
        where: { kind: "order_shopify_cancelled_not_sent", entityId: order.id, status: { not: "RESOLVED" } },
      }),
    ).toBe(1);
  });

  const queuedShipment = async (n: string) => {
    const { order } = await euTestOrder(g, { number: `#${n}` });
    await g.db.order.update({ where: { id: order.id }, data: { status: "QUEUED" } });
    const f = await g.db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: order.id,
        connectionId: g.connection.id,
        externalId: `TST-${n}`,
        status: "QUEUED",
      },
    });
    const { request } = await enqueueOutbound({
      accountId: g.accountId,
      connectionId: g.connection.id,
      operation: "eushipments.createOrder",
      idempotencyKey: `order:TST-${n}`,
      payload: { body: {}, ctx: { fulfillmentId: f.id } },
      fulfillmentId: f.id,
    });
    return { order, f, request };
  };

  it("not cancelled: the guard lets the create-order through and it is sent", async () => {
    const { order, request } = await queuedShipment("SC-3");
    const send = vi.fn(async () => ({ outcome: "accepted" as const, response: {} }));
    const transport = () => ({ send, supportsTestMode: () => false }) as never;
    // What the eushipments handler does with the (empty) answer is not this test's concern.
    await processOutbound(request.id, transport).catch(() => undefined);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await g.db.outboundRequest.findUniqueOrThrow({ where: { id: request.id } })).lastError).not.toBe(
      "shopify_cancelled",
    );
    expect(
      await g.db.alert.count({ where: { kind: "order_shopify_cancelled_not_sent", entityId: order.id } }),
    ).toBe(0);
  });

  it("a shipment waiting in the CRM is stopped when „Изпрати“ / the backlog meets the cancel", async () => {
    const { order, f, request } = await queuedShipment("SC-4");
    expect(await stopShopifyCancelledShipments(g.accountId, order.id)).toBe(false); // not cancelled: nothing
    await g.db.order.update({ where: { id: order.id }, data: { cancelledAt: new Date() } });
    expect(await fulfillOrder(g.owner, order.id)).toMatchObject({
      status: "BLOCKED",
      code: "shopify_cancelled",
    });
    expect(await g.db.outboundRequest.findUniqueOrThrow({ where: { id: request.id } })).toMatchObject({
      status: "REFUSED",
      lastError: "shopify_cancelled",
    });
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).status).toBe("SUBMIT_FAILED");
    expect(
      await g.db.alert.count({ where: { kind: "order_shopify_cancelled_not_sent", entityId: order.id } }),
    ).toBe(1);
  });

  it("a create-order already on its way (or with an unknown result) is left alone — never a false „not sent“", async () => {
    for (const status of ["SENDING", "SENT", "UNCERTAIN"] as const) {
      const { order, f, request } = await queuedShipment(`SC-5-${status}`);
      await g.db.outboundRequest.update({ where: { id: request.id }, data: { status } });
      await g.db.order.update({ where: { id: order.id }, data: { cancelledAt: new Date() } });
      await stopShopifyCancelledShipments(g.accountId, order.id);
      expect(
        (await g.db.outboundRequest.findUniqueOrThrow({ where: { id: request.id } })).status,
        status,
      ).toBe(status);
      expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).status, status).toBe(
        "QUEUED",
      );
      expect(
        await g.db.alert.count({ where: { kind: "order_shopify_cancelled_not_sent", entityId: order.id } }),
        status,
      ).toBe(0);
    }
  });

  it("another account cannot stop an order's shipment", async () => {
    const { order, f, request } = await queuedShipment("SC-6");
    await g.db.order.update({ where: { id: order.id }, data: { cancelledAt: new Date() } });
    const other = await euTestGroup("shopify-cancel-other");
    expect(await stopShopifyCancelledShipments(other.accountId, order.id)).toBe(false);
    expect((await g.db.outboundRequest.findUniqueOrThrow({ where: { id: request.id } })).status).toBe(
      "PENDING",
    );
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).status).toBe("QUEUED");
    expect(await stopShopifyCancelledShipments(g.accountId, order.id)).toBe(true);
  });

  it("two stops at once: one REFUSED request, one task", async () => {
    const { order, f, request } = await queuedShipment("SC-7");
    await g.db.order.update({ where: { id: order.id }, data: { cancelledAt: new Date() } });
    await Promise.all([
      stopShopifyCancelledShipments(g.accountId, order.id),
      stopShopifyCancelledShipments(g.accountId, order.id),
    ]);
    expect((await g.db.outboundRequest.findUniqueOrThrow({ where: { id: request.id } })).status).toBe(
      "REFUSED",
    );
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).status).toBe("SUBMIT_FAILED");
    expect(
      await g.db.alert.count({ where: { kind: "order_shopify_cancelled_not_sent", entityId: order.id } }),
    ).toBe(1);
  });
});
