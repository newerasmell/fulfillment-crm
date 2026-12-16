import { describe, expect, it, vi } from "vitest";
import { systemDb, withAccountTransaction, withSystemTransaction } from "@/server/db/client";
import { checkProblemShipmentsByAwb, flagRevivedDeletes } from "@/server/eushipments/awb-check";
import { pollEuOrders } from "@/server/eushipments/read";
import { applyOrderHistory } from "@/server/eushipments/statuses";
import { euTestGroup, euTestOrder } from "@/server/eushipments/test-fixtures";
import { ShopifyClient, type ShopifyClientOptions } from "@/integrations/shopify/client";
import { TokenProvider } from "@/integrations/shopify/token";
import { ForbiddenError } from "@/server/auth/rbac";
import {
  processWriteBack,
  queueShopifyCancels,
  sweepWriteBacks,
  type StoreClientFactory,
} from "@/server/fulfill/writeback";
import { isRerouteOwnedShipment, isSupersededShipment } from "@/server/pipeline";
import { getOrderReview } from "@/server/review/detail";
import { attachedTo, findShopifyOrdersToLink, linkManualToShopifyOrder } from "./link";

// „Прикачи към поръчка от Shopify“ (owner request 2026-11-24). Synthetic data only.
describe("attach a manual shipment to its Shopify order", () => {
  async function setup(label: string) {
    const g = await euTestGroup(label);
    const db = systemDb();
    // The Shopify order: refused at a warehouse (its shipment cancelled), a task open.
    const { order, product } = await euTestOrder(g, { number: `1-SYN${Math.floor(Math.random() * 1e6)}` });
    await db.order.update({ where: { id: order.id }, data: { status: "BLOCKED" } });
    const refused = await db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: order.id,
        connectionId: g.connection.id,
        externalId: `X-${order.number}`,
        status: "CANCELLED",
      },
    });
    // The warehouse's own task on that old shipment (cancelled in ZOE): answered by the attached shipment too.
    const zoe = await db.alert.create({
      data: {
        accountId: g.accountId,
        kind: "fhb_order_cancelled_in_zoe",
        isTask: true,
        severity: "CRITICAL",
        title: "Synthetic ZOE",
        entityType: "Fulfillment",
        entityId: refused.id,
      },
    });
    const task = await db.alert.create({
      data: {
        accountId: g.accountId,
        kind: "order_blocked",
        isTask: true,
        severity: "CRITICAL",
        title: "Synthetic",
        entityType: "Order",
        entityId: order.id,
      },
    });
    // A task the attached shipment does not answer (a Shopify write-back to check): stays open.
    const unrelated = await db.alert.create({
      data: {
        accountId: g.accountId,
        kind: "shopify_payment_check",
        isTask: true,
        severity: "WARNING",
        title: "Synthetic other",
        entityType: "Order",
        entityId: order.id,
      },
    });
    // The manual order sent instead: same product, 2 units, accepted at the warehouse.
    const manual = await db.order.create({
      data: {
        accountId: g.accountId,
        companyId: g.company.id,
        source: "MANUAL",
        number: `M${Math.floor(Math.random() * 1e6)}`,
        status: "ACCEPTED",
        currency: "EUR",
        subtotal: "40.00",
        total: "40.00",
        paymentMethod: "COD",
        codAmount: "40.00",
        placedAt: new Date(),
        tags: [`shopify:${order.number}`],
        lines: {
          create: [
            { productId: product.id, sku: product.sku, title: "Sample", quantity: 2, unitPrice: "20.00" },
          ],
        },
      },
      include: { lines: true },
    });
    const f = await db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: manual.id,
        connectionId: g.connection.id,
        externalId: `M-${manual.number}`,
        status: "SHIPPED",
        trackingNumbers: ["SYN-AWB-1"],
      },
    });
    await db.fulfillmentLine.create({
      data: { accountId: g.accountId, fulfillmentId: f.id, orderLineId: manual.lines[0]!.id, quantity: 2 },
    });
    await db.manualShipment.create({
      data: {
        accountId: g.accountId,
        orderId: manual.id,
        kind: "WAREHOUSE",
        connectionId: g.connection.id,
        fulfillmentId: f.id,
      },
    });
    return { g, db, order, manual, f, task, unrelated, product, zoe };
  }

  it("the Shopify order takes over the shipment, follows it, its tasks close; the manual record is closed", async () => {
    const { g, db, order, manual, f, task, unrelated, zoe } = await setup("link");
    expect(
      (await findShopifyOrdersToLink(g.owner, manual.id, order.number.slice(2))).map((o) => o.id),
    ).toEqual([order.id]);
    const r = await linkManualToShopifyOrder(g.owner, { manualOrderId: manual.id, shopifyOrderId: order.id });
    expect(r).toMatchObject({ orderId: order.id, closedTasks: 2 });
    const shipment = await db.fulfillment.findUniqueOrThrow({
      where: { id: f.id },
      include: { lines: { include: { orderLine: true } } },
    });
    expect(shipment.orderId).toBe(order.id);
    expect(shipment.lines.map((l) => [l.orderLine.orderId, l.quantity])).toEqual([[order.id, 2]]);
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("SHIPPED");
    expect((await db.order.findUniqueOrThrow({ where: { id: manual.id } })).status).toBe("CANCELLED");
    expect((await db.alert.findUniqueOrThrow({ where: { id: task.id } })).status).toBe("RESOLVED");
    expect((await db.alert.findUniqueOrThrow({ where: { id: unrelated.id } })).status).not.toBe("RESOLVED");
    expect((await db.alert.findUniqueOrThrow({ where: { id: zoe.id } })).status).toBe("RESOLVED");
    expect(await attachedTo(g.accountId, manual.id)).toMatchObject({ id: order.id, number: order.number });
    expect(
      await db.auditLog.count({
        where: { accountId: g.accountId, action: "manual.link", entityId: order.id },
      }),
    ).toBe(1);
    // Again: refused (the manual no longer has its shipment; the order has a live one now).
    await expect(
      linkManualToShopifyOrder(g.owner, { manualOrderId: manual.id, shopifyOrderId: order.id }),
    ).rejects.toMatchObject({ code: "manual_not_shipped" });
  });

  it("never two shipments; lines must match; scope and role apply", async () => {
    const { g, db, order, manual, product } = await setup("link-guards");
    const args = { manualOrderId: manual.id, shopifyOrderId: order.id };
    // A live shipment of the Shopify order: refused.
    const live = await db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: order.id,
        connectionId: g.connection.id,
        externalId: `L-${order.number}`,
        status: "ACCEPTED",
      },
    });
    await expect(linkManualToShopifyOrder(g.owner, args)).rejects.toMatchObject({
      code: "order_has_shipment",
    });
    await db.fulfillment.update({ where: { id: live.id }, data: { status: "CANCELLED" } });
    // A warehouse write on its way: refused.
    const req = await db.outboundRequest.create({
      data: {
        accountId: g.accountId,
        connectionId: g.connection.id,
        operation: "eushipments.createOrder",
        idempotencyKey: `k-${order.id}`,
        payload: {},
        status: "UNCERTAIN",
        fulfillmentId: live.id,
      },
    });
    await expect(linkManualToShopifyOrder(g.owner, args)).rejects.toMatchObject({
      code: "order_write_pending",
    });
    await db.outboundRequest.update({ where: { id: req.id }, data: { status: "FAILED" } });
    // The order has only 1 unit of the product: the 2 shipped do not fit.
    await db.orderLine.updateMany({
      where: { orderId: order.id, productId: product.id },
      data: { quantity: 1 },
    });
    await expect(linkManualToShopifyOrder(g.owner, args)).rejects.toMatchObject({
      code: "lines_do_not_match",
    });
    await db.orderLine.updateMany({
      where: { orderId: order.id, productId: product.id },
      data: { quantity: 2 },
    });
    // The order has 3 units: the 2 shipped do not cover it (a partial parcel is not attached).
    await db.orderLine.updateMany({
      where: { orderId: order.id, productId: product.id },
      data: { quantity: 3 },
    });
    await expect(linkManualToShopifyOrder(g.owner, args)).rejects.toMatchObject({
      code: "lines_do_not_match",
    });
    await db.orderLine.updateMany({
      where: { orderId: order.id, productId: product.id },
      data: { quantity: 2 },
    });
    // A write of the manual shipment itself on its way (a cancel / void): refused.
    const mf = await db.fulfillment.findFirstOrThrow({ where: { orderId: manual.id } });
    const own = await db.outboundRequest.create({
      data: {
        accountId: g.accountId,
        connectionId: g.connection.id,
        operation: "eushipments.deleteOrder",
        idempotencyKey: `d-${mf.id}`,
        payload: {},
        status: "PENDING",
        fulfillmentId: mf.id,
      },
    });
    await expect(linkManualToShopifyOrder(g.owner, args)).rejects.toMatchObject({
      code: "manual_write_pending",
    });
    await db.outboundRequest.update({ where: { id: own.id }, data: { status: "FAILED" } });
    // Cash on delivery differs: refused unless acknowledged; then attached with a task to check it.
    await db.order.update({ where: { id: order.id }, data: { codAmount: "55.00", codLocalAmount: "55.00" } });
    await expect(linkManualToShopifyOrder(g.owner, args)).rejects.toMatchObject({ code: "cod_differs" });
    await db.order.update({ where: { id: order.id }, data: { codAmount: "40.00", codLocalAmount: "40.00" } });
    // Cancelled in Shopify: refused.
    await db.order.update({ where: { id: order.id }, data: { cancelledAt: new Date() } });
    await expect(linkManualToShopifyOrder(g.owner, args)).rejects.toMatchObject({
      code: "order_cancelled_in_shopify",
    });
    await db.order.update({ where: { id: order.id }, data: { cancelledAt: null } });
    // A member of this group whose companies do not include it.
    const elsewhere = await db.company.create({ data: { accountId: g.accountId, name: "Elsewhere 2" } });
    await expect(
      linkManualToShopifyOrder({ ...g.owner, role: "OPERATOR", companyScope: [elsewhere.id] }, args),
    ).rejects.toMatchObject({ code: "not_found" });
    // Role, another group, another company.
    await expect(linkManualToShopifyOrder({ ...g.owner, role: "WAREHOUSE" }, args)).rejects.toThrow();
    const stranger = await euTestGroup("link-guards-other");
    await expect(linkManualToShopifyOrder(stranger.owner, args)).rejects.toMatchObject({ code: "not_found" });
    const other = await db.company.create({ data: { accountId: g.accountId, name: "Elsewhere" } });
    await db.order.update({ where: { id: order.id }, data: { companyId: other.id } });
    await expect(linkManualToShopifyOrder(g.owner, args)).rejects.toMatchObject({ code: "other_company" });
    // Nothing moved.
    expect((await db.order.findUniqueOrThrow({ where: { id: manual.id } })).status).toBe("ACCEPTED");
  });

  it("different COD attached on purpose opens a task; a parcel in trouble is not attached", async () => {
    const { g, db, order, manual, f } = await setup("link-cod");
    await db.order.update({ where: { id: order.id }, data: { codAmount: "55.00", codLocalAmount: "55.00" } });
    await linkManualToShopifyOrder(g.owner, {
      manualOrderId: manual.id,
      shopifyOrderId: order.id,
      acknowledgeCod: true,
    });
    expect(
      await db.alert.count({
        where: { entityId: order.id, kind: "manual_link_cod_differs", status: { not: "RESOLVED" } },
      }),
    ).toBe(1);
    expect((await db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).orderId).toBe(order.id);

    const other = await setup("link-exception");
    await db.fulfillment.update({ where: { id: other.f.id }, data: { status: "EXCEPTION" } });
    await expect(
      linkManualToShopifyOrder(other.g.owner, {
        manualOrderId: other.manual.id,
        shopifyOrderId: other.order.id,
      }),
    ).rejects.toMatchObject({ code: "manual_not_shipped" });
  });

  it("a warehouse manual order whose ManualShipment has no shipment id is attached; a CRM-cancelled order is refused", async () => {
    // Owner case 2026-11-24: „още няма активна пратка“ for a manual order accepted at the warehouse.
    const { g, db, order, manual, f } = await setup("link-noid");
    await db.manualShipment.updateMany({ where: { orderId: manual.id }, data: { fulfillmentId: null } });
    // An order cancelled in the CRM is final: refused.
    await db.order.update({ where: { id: order.id }, data: { status: "CANCELLED" } });
    await expect(
      linkManualToShopifyOrder(g.owner, { manualOrderId: manual.id, shopifyOrderId: order.id }),
    ).rejects.toMatchObject({ code: "order_closed_in_crm" });
    await db.order.update({ where: { id: order.id }, data: { status: "BLOCKED" } });
    await linkManualToShopifyOrder(g.owner, { manualOrderId: manual.id, shopifyOrderId: order.id });
    expect((await db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).orderId).toBe(order.id);
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("SHIPPED");
    expect(await attachedTo(g.accountId, manual.id)).toMatchObject({ id: order.id });
  });

  // Owner report 2026-12-15: the Shopify order's euShipments parcel ended "Damaged shipment" (EXCEPTION, „Проблем“),
  // a replacement went out as a manual order; the Shopify order now follows the replacement.
  async function problemSetup(label: string) {
    const base = await setup(label);
    const { g, db, order } = base;
    await db.order.update({ where: { id: order.id }, data: { status: "EXCEPTION" } });
    const damaged = await db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: order.id,
        connectionId: g.connection.id,
        externalId: `D-${order.number}`,
        status: "EXCEPTION",
        rawStatus: "Damaged shipment",
        trackingNumbers: ["SYN-AWB-OLD"],
        submittedAt: new Date(Date.now() - 5 * 86_400_000),
      },
    });
    const line = await db.orderLine.findFirstOrThrow({ where: { orderId: order.id } });
    await db.fulfillmentLine.create({
      data: { accountId: g.accountId, fulfillmentId: damaged.id, orderLineId: line.id, quantity: 2 },
    });
    const exception = await db.alert.create({
      data: {
        accountId: g.accountId,
        kind: "eushipments_exception",
        isTask: true,
        severity: "CRITICAL",
        title: "Synthetic exception",
        entityType: "Fulfillment",
        entityId: damaged.id,
      },
    });
    return { ...base, damaged, exception, line };
  }

  // Mocked Shopify only (no network), synthetic ids — the same shape as fulfill/writeback-lifecycle.test.ts.
  function fakeShopify(routes: Record<string, (vars: Record<string, unknown>) => unknown>) {
    const ops: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/admin/oauth/access_token"))
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 86399 }), { status: 200 });
      const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
      const op = /(?:query|mutation)\s+(\w+)/.exec(body.query)?.[1] ?? "?";
      ops.push(op);
      const h = routes[op];
      if (!h) throw new Error(`unexpected operation ${op}`);
      return new Response(JSON.stringify({ data: h(body.variables) }), { status: 200 });
    });
    const tokens = new TokenProvider(fetchImpl);
    const clients: StoreClientFactory = async (_a, _s, opts: ShopifyClientOptions) => ({
      client: new ShopifyClient(
        "link-test.myshopify.com",
        { clientId: "client-id-0003", clientSecret: "not-a-real-secret-0003" },
        { fetchImpl, tokens, sleep: async () => {}, ...opts },
      ),
      store: { notifyCustomer: false },
    });
    return { clients, count: (op: string) => ops.filter((o) => o === op).length };
  }

  it("a parcel in „Проблем“ is replaced only after confirmation; the order follows the manual shipment", async () => {
    const { g, db, order, manual, f, damaged, exception, task, line } = await problemSetup("link-replace");
    // The old parcel's fulfilment reached Shopify before it got damaged (store writing back, a known courier).
    const ORDER_GID = "gid://shopify/Order/9710001";
    const LINE_GID = "gid://shopify/LineItem/9710002";
    const OLD_GID = "gid://shopify/Fulfillment/9710003";
    await db.store.update({ where: { id: g.store.id }, data: { writeBackMode: "LIVE" } });
    await db.order.update({ where: { id: order.id }, data: { shopifyOrderGid: ORDER_GID } });
    await db.orderLine.update({ where: { id: line.id }, data: { shopifyLineGid: LINE_GID } });
    await db.fulfillment.update({ where: { id: f.id }, data: { carrier: "Speedy" } });
    const oldFulfil = await db.shopifyWriteBack.create({
      data: {
        accountId: g.accountId,
        storeId: g.store.id,
        orderId: order.id,
        fulfillmentId: damaged.id,
        kind: "FULFIL",
        status: "SENT",
        trackingNumber: "SYN-AWB-OLD",
        shopifyFulfillmentGid: OLD_GID,
        sentAt: new Date(),
      },
    });
    await db.eushipmentsTracking.create({
      data: {
        accountId: g.accountId,
        connectionId: g.connection.id,
        fulfillmentId: damaged.id,
        referenceNumber: damaged.externalId,
      },
    });
    const args = { manualOrderId: manual.id, shopifyOrderId: order.id };
    // Without the confirmation: refused, naming the shipment and its warehouse status; nothing changed.
    const err = await linkManualToShopifyOrder(g.owner, args).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: "order_has_problem_shipment",
      detail: { shipments: [{ reference: damaged.externalId, rawStatus: "Damaged shipment" }] },
    });
    expect((await db.fulfillment.findUniqueOrThrow({ where: { id: damaged.id } })).status).toBe("EXCEPTION");
    expect((await db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).orderId).toBe(manual.id);

    const r = await linkManualToShopifyOrder(g.owner, { ...args, replaceProblemShipment: true });
    expect(r).toMatchObject({ orderId: order.id, replacedFulfillmentIds: [damaged.id] });
    // The old parcel: CANCELLED, its warehouse status kept, marked as replaced (never polled / followed again).
    const old = await db.fulfillment.findUniqueOrThrow({ where: { id: damaged.id } });
    expect(old).toMatchObject({ status: "CANCELLED", rawStatus: "Damaged shipment", orderId: order.id });
    const marker = await db.fulfillmentEvent.findFirstOrThrow({
      where: { fulfillmentId: damaged.id, source: "manual.link.replaced" },
    });
    expect(marker).toMatchObject({ status: "CANCELLED", rawStatus: "Damaged shipment" });
    expect(marker.payload).toMatchObject({ manualOrderId: manual.id, manualNumber: manual.number });
    expect(
      (await db.eushipmentsTracking.findUniqueOrThrow({ where: { fulfillmentId: damaged.id } })).stopPolling,
    ).toBe(true);
    // The manual shipment moved; the order follows it; the manual record is closed.
    expect((await db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).orderId).toBe(order.id);
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("SHIPPED");
    expect((await db.order.findUniqueOrThrow({ where: { id: manual.id } })).status).toBe("CANCELLED");
    // The exception task of the old parcel and the order's own task are closed, with a note.
    expect((await db.alert.findUniqueOrThrow({ where: { id: exception.id } })).status).toBe("RESOLVED");
    expect((await db.alert.findUniqueOrThrow({ where: { id: task.id } })).status).toBe("RESOLVED");
    expect(
      (await db.alertNote.findFirstOrThrow({ where: { alertId: exception.id, action: "resolve" } })).note,
    ).toContain(`replaces ${damaged.externalId}`);
    const audit = await db.auditLog.findFirstOrThrow({
      where: { accountId: g.accountId, action: "manual.link", entityId: order.id },
    });
    expect(audit.after).toMatchObject({ fulfillmentId: f.id, replacedFulfillmentIds: [damaged.id] });
    // „Пратки“ on the order page: the old one shows as replaced by the manual order.
    const view = await getOrderReview(g.owner, order.id);
    expect(view.fulfillments.find((x) => x.id === damaged.id)?.replacedBy).toEqual({
      orderId: manual.id,
      number: manual.number,
    });
    expect(view.fulfillments.find((x) => x.id === f.id)?.replacedBy).toBeNull();

    // Twice: refused, no second marker, no second audit.
    await expect(
      linkManualToShopifyOrder(g.owner, { ...args, replaceProblemShipment: true }),
    ).rejects.toMatchObject({ code: "manual_not_shipped" });
    expect(
      await db.fulfillmentEvent.count({
        where: { fulfillmentId: damaged.id, source: "manual.link.replaced" },
      }),
    ).toBe(1);
    expect(
      await db.auditLog.count({
        where: { accountId: g.accountId, action: "manual.link", entityId: order.id },
      }),
    ).toBe(1);

    // Shopify: the sweep keeps the old fulfillment (orphan task) and creates the manual shipment's FULFIL…
    await sweepWriteBacks();
    expect((await db.shopifyWriteBack.findUniqueOrThrow({ where: { id: oldFulfil.id } })).lastError).toBe(
      "shipment_cancelled_after_fulfil",
    );
    const orphan = await db.alert.findFirstOrThrow({
      where: { entityId: order.id, kind: "shopify_writeback_orphaned" },
    });
    expect(orphan.status).not.toBe("RESOLVED");
    const fulfil = await db.shopifyWriteBack.findFirstOrThrow({
      where: { fulfillmentId: f.id, kind: "FULFIL" },
    });
    expect(fulfil.trackingNumber).toBe("SYN-AWB-1");
    // …which adopts the old Shopify fulfillment (same line, still standing): no second fulfillmentCreate.
    const shop = fakeShopify({
      FulfillmentWriteBackRead: () => ({
        order: {
          id: ORDER_GID,
          fulfillments: [
            {
              id: OLD_GID,
              status: "SUCCESS",
              trackingInfo: [{ number: "SYN-AWB-OLD", company: null, url: null }],
            },
          ],
          fulfillmentOrders: {
            nodes: [
              {
                id: "gid://shopify/FulfillmentOrder/9710004",
                status: "CLOSED",
                supportedActions: [],
                assignedLocation: { location: { id: "gid://shopify/Location/1" } },
                lineItems: {
                  nodes: [
                    {
                      id: "gid://shopify/FulfillmentOrderLineItem/9710005",
                      remainingQuantity: 0,
                      lineItem: { id: LINE_GID },
                    },
                  ],
                },
              },
            ],
          },
        },
      }),
      FulfillmentWriteBackState: () => ({
        fulfillment: {
          id: OLD_GID,
          status: "SUCCESS",
          trackingInfo: [{ number: "SYN-AWB-OLD", company: null, url: null }],
          fulfillmentLineItems: {
            nodes: [{ quantity: 2, lineItem: { id: LINE_GID } }],
            pageInfo: { hasNextPage: false },
          },
          events: { nodes: [], pageInfo: { hasNextPage: false } },
        },
      }),
    });
    expect(await processWriteBack(fulfil.id, shop.clients)).toBe("SENT");
    expect(shop.count("FulfillmentWriteBack")).toBe(0);
    const adopted = await db.shopifyWriteBack.findUniqueOrThrow({ where: { id: fulfil.id } });
    expect(adopted.shopifyFulfillmentGid).toBe(OLD_GID);
    expect(adopted.lastError).toMatch(/^adopted_from_cancelled_shipment /);
    expect((await db.alert.findUniqueOrThrow({ where: { id: orphan.id } })).status).toBe("RESOLVED");
    // The next sweep puts the replacement's tracking number on it; nothing cancels it in Shopify.
    await sweepWriteBacks();
    expect(
      await db.shopifyWriteBack.count({
        where: { fulfillmentId: f.id, kind: "TRACKING", value: "SYN-AWB-1" },
      }),
    ).toBe(1);
    expect(await db.shopifyWriteBack.count({ where: { orderId: order.id, kind: "CANCEL" } })).toBe(0);
  });

  it("only a final euShipments problem, only OWNER / ADMIN, never a shipment that turned EXCEPTION meanwhile", async () => {
    const { g, db, order, manual, damaged } = await problemSetup("link-replace-final");
    const args = { manualOrderId: manual.id, shopifyOrderId: order.id, replaceProblemShipment: true };
    // Not final yet (it may still reach the customer): refused, even confirmed.
    await db.fulfillment.update({ where: { id: damaged.id }, data: { rawStatus: "Under investigation" } });
    await expect(linkManualToShopifyOrder(g.owner, args)).rejects.toMatchObject({
      code: "problem_not_final",
      detail: { shipments: [{ rawStatus: "Under investigation" }] },
    });
    // A text the table does not know: not final either.
    await db.fulfillment.update({ where: { id: damaged.id }, data: { rawStatus: "Synthetic new text" } });
    await expect(linkManualToShopifyOrder(g.owner, args)).rejects.toMatchObject({
      code: "problem_not_final",
    });
    // Another warehouse's EXCEPTION: not replaced.
    const fhb = await db.fulfillmentConnection.create({
      data: {
        accountId: g.accountId,
        companyId: g.company.id,
        type: "FHB_V3",
        name: "FHB test",
        credentialId: g.connection.credentialId,
        liveMode: "READ_ONLY",
      },
    });
    await db.fulfillment.update({
      where: { id: damaged.id },
      data: { rawStatus: "Damaged shipment", connectionId: fhb.id },
    });
    await expect(linkManualToShopifyOrder(g.owner, args)).rejects.toMatchObject({
      code: "problem_not_final",
    });
    await db.fulfillment.update({ where: { id: damaged.id }, data: { connectionId: g.connection.id } });
    // An OPERATOR may attach, but not replace (cancel) a shipment.
    await expect(linkManualToShopifyOrder({ ...g.owner, role: "OPERATOR" }, args)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    // Not EXCEPTION when the call read it, EXCEPTION by the time it holds the order: refused (its keys were not taken).
    await db.fulfillment.update({ where: { id: damaged.id }, data: { status: "ACCEPTED" } });
    const raced = await withSystemTransaction(async (tx) => {
      const [me] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${order.id} FOR NO KEY UPDATE`;
      const call = linkManualToShopifyOrder(g.owner, args).then(
        () => null,
        (e: unknown) => e,
      );
      // Wait until the call is blocked on this order row (it has read the shipments by then).
      let blocked = false;
      for (let i = 0; i < 200; i++) {
        const [w] = await withSystemTransaction(
          (t) => t.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${me!.pid}::int = ANY(pg_blocking_pids(pid))`,
        );
        if (w && w.n > 0) {
          blocked = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      // The call really is waiting on the order row (it read the shipment as ACCEPTED): never a silent pass.
      expect(blocked).toBe(true);
      await tx.fulfillment.update({ where: { id: damaged.id }, data: { status: "EXCEPTION" } });
      // Not awaited here: the call waits for this transaction to commit.
      return { call };
    });
    expect(await raced.call).toMatchObject({ code: "order_has_shipment" });
    expect((await db.fulfillment.findUniqueOrThrow({ where: { id: damaged.id } })).status).toBe("EXCEPTION");
    expect((await db.order.findUniqueOrThrow({ where: { id: manual.id } })).status).toBe("ACCEPTED");
    // Final and confirmed by an OWNER: replaced.
    await linkManualToShopifyOrder(g.owner, args);
    expect((await db.fulfillment.findUniqueOrThrow({ where: { id: damaged.id } })).status).toBe("CANCELLED");
  });

  it("any other live shipment, an open write or reroute, another group: still refused", async () => {
    const { g, db, order, manual, damaged } = await problemSetup("link-replace-guards");
    const args = { manualOrderId: manual.id, shopifyOrderId: order.id, replaceProblemShipment: true };
    // Never two shipments in flight: every live status but EXCEPTION refuses even with the confirmation.
    for (const status of [
      "ACCEPTED",
      "PROCESSING",
      "SHIPPED",
      "DELIVERED",
      "RETURNING",
      "UNKNOWN",
      "QUEUED",
    ] as const) {
      await db.fulfillment.update({ where: { id: damaged.id }, data: { status } });
      await expect(linkManualToShopifyOrder(g.owner, args)).rejects.toMatchObject({
        code: "order_has_shipment",
      });
    }
    await db.fulfillment.update({ where: { id: damaged.id }, data: { status: "EXCEPTION" } });
    // A warehouse write of the parcel in trouble still on its way or unknown: refused.
    const req = await db.outboundRequest.create({
      data: {
        accountId: g.accountId,
        connectionId: g.connection.id,
        operation: "eushipments.deleteOrder",
        idempotencyKey: `d-${damaged.id}`,
        payload: {},
        status: "UNCERTAIN",
        fulfillmentId: damaged.id,
      },
    });
    await expect(linkManualToShopifyOrder(g.owner, args)).rejects.toMatchObject({
      code: "order_write_pending",
    });
    await db.outboundRequest.update({ where: { id: req.id }, data: { status: "FAILED" } });
    // A reroute of it still open: refused.
    const reroute = await db.orderReroute.create({
      data: {
        accountId: g.accountId,
        orderId: order.id,
        fromFulfillmentId: damaged.id,
        fromConnectionId: g.connection.id,
        toConnectionId: g.connection.id,
        reasonCode: "synthetic",
        status: "CANCEL_QUEUED",
      },
    });
    await expect(linkManualToShopifyOrder(g.owner, args)).rejects.toMatchObject({
      code: "order_write_pending",
    });
    await db.orderReroute.update({ where: { id: reroute.id }, data: { status: "REFUSED" } });
    // Another group: not found, and its parcel stays as it is.
    const stranger = await euTestGroup("link-replace-other");
    await expect(linkManualToShopifyOrder(stranger.owner, args)).rejects.toMatchObject({ code: "not_found" });
    // A member whose companies do not include it: not found.
    const elsewhere = await db.company.create({ data: { accountId: g.accountId, name: "Elsewhere 3" } });
    await expect(
      linkManualToShopifyOrder({ ...g.owner, role: "OPERATOR", companyScope: [elsewhere.id] }, args),
    ).rejects.toMatchObject({ code: "not_found" });
    expect((await db.fulfillment.findUniqueOrThrow({ where: { id: damaged.id } })).status).toBe("EXCEPTION");
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("EXCEPTION");
    expect((await db.order.findUniqueOrThrow({ where: { id: manual.id } })).status).toBe("ACCEPTED");
  });

  it("the replaced parcel is never polled, AWB-checked or revived, and its Shopify fulfillment is left to adoption", async () => {
    const { g, db, order, manual, f, damaged } = await problemSetup("link-replace-readers");
    // Its fulfilment reached Shopify before the parcel got damaged (store writing back).
    await db.store.update({ where: { id: g.store.id }, data: { writeBackMode: "LIVE" } });
    await db.order.update({
      where: { id: order.id },
      data: { shopifyOrderGid: "gid://shopify/Order/9700001" },
    });
    const fulfil = await db.shopifyWriteBack.create({
      data: {
        accountId: g.accountId,
        storeId: g.store.id,
        orderId: order.id,
        fulfillmentId: damaged.id,
        kind: "FULFIL",
        status: "SENT",
        trackingNumber: "SYN-AWB-OLD",
        shopifyFulfillmentGid: "gid://shopify/Fulfillment/9700002",
        sentAt: new Date(),
      },
    });
    await linkManualToShopifyOrder(g.owner, {
      manualOrderId: manual.id,
      shopifyOrderId: order.id,
      replaceProblemShipment: true,
    });
    // Superseded for every reader (FHB apply, euShipments history, delete confirmations, followShipment).
    await withAccountTransaction(g.accountId, async (tx) => {
      expect(await isSupersededShipment(tx, damaged.id)).toBe(true);
      expect(await isRerouteOwnedShipment(tx, damaged.id)).toBe(true);
      expect(await isSupersededShipment(tx, f.id)).toBe(false);
    });
    // orders-history: the replaced parcel is not asked for, the manual shipment is (its own connection).
    const asked: string[] = [];
    const fetchImpl = vi.fn(async (u: string, init?: RequestInit) => {
      const path = new URL(u).pathname.replace("/api/v1", "");
      if (!path.startsWith("/fulfilment/orders-history")) throw new Error(`unexpected call ${path}`);
      const refs = (JSON.parse(String(init!.body)) as { orders: { refNum: string }[] }).orders.map(
        (o) => o.refNum,
      );
      asked.push(...refs);
      return new Response(
        JSON.stringify(
          refs.map((refNum) => ({
            refNum,
            awb: null,
            error: null,
            errorCode: null,
            statusesHistory: [{ ID: 1, STATUS: "Information received", DATE: "2026-12-14 10:00:00" }],
            items: [],
          })),
        ),
        { status: 200 },
      );
    });
    await pollEuOrders(g.accountId, g.connection.id, { clientOptions: { fetchImpl, sleep: async () => {} } });
    expect(asked).not.toContain(damaged.externalId);
    expect(asked).toContain(f.externalId);
    // A late answer for it anyway (e.g. a label tracker): recorded, never reactivates it or moves the order.
    await applyOrderHistory(g.accountId, damaged.id, {
      refNum: damaged.externalId,
      awb: "SYN-AWB-OLD",
      error: null,
      errorCode: null,
      statusesHistory: [{ ID: 7, STATUS: "Delivered", DATE: "2026-12-15 10:00:00" }],
      items: [],
    } as never);
    expect((await db.fulfillment.findUniqueOrThrow({ where: { id: damaged.id } })).status).toBe("CANCELLED");
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).not.toBe("DELIVERED");
    // The AWB check and the revived-delete flag only look at live (ACCEPTED / PROCESSING) shipments.
    const awb = vi.fn(async () => ({ status: "Awaiting pickup" }));
    await checkProblemShipmentsByAwb(new Date(), {
      clientFor: async () => ({ getAwbStatus: awb }),
      accountId: g.accountId,
    });
    expect(awb).not.toHaveBeenCalledWith("SYN-AWB-OLD");
    await flagRevivedDeletes({ accountId: g.accountId });
    expect((await db.fulfillment.findUniqueOrThrow({ where: { id: damaged.id } })).status).toBe("CANCELLED");
    // Shopify: not cancelled while the replacement is live (its FULFIL adopts this Shopify fulfillment and TRACKING
    // writes the new number) — a cancel first would leave the order unfulfilled there and notify twice.
    expect(await queueShopifyCancels({ accountId: g.accountId, orderId: order.id })).toEqual({ created: 0 });
    expect(await db.shopifyWriteBack.count({ where: { orderId: order.id, kind: "CANCEL" } })).toBe(0);
    expect((await db.shopifyWriteBack.findUniqueOrThrow({ where: { id: fulfil.id } })).status).toBe("SENT");
  });
});
