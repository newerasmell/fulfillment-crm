import { describe, expect, it } from "vitest";
import { systemDb } from "@/server/db/client";
import { euTestGroup, euTestOrder } from "@/server/eushipments/test-fixtures";
import { ForbiddenError } from "@/server/auth/rbac";
import { listOrders } from "@/server/orders";
import { getOrderReview } from "@/server/review/detail";
import type { ScopedActor } from "@/server/stores";
import { attachedTo, findShopifyOrdersToLink, linkManualToShopifyOrder, manualsSentFor } from "./link";
import { previewManualShipment } from "./manual";

// Owner / colleague report 2026-12-16: a manual shipment sent from another company's warehouse (same product line)
// for a Shopify order. Synthetic data only.
describe("manual shipment of another company of the same product line", () => {
  async function setup(label: string, opts: { damaged?: boolean } = {}) {
    const g = await euTestGroup(label);
    const db = systemDb();
    const line = await db.productLine.create({ data: { accountId: g.accountId, name: "Line A" } });
    await db.company.update({ where: { id: g.company.id }, data: { lineId: line.id, name: "Company A" } });
    const companyB = await db.company.create({
      data: { accountId: g.accountId, name: "Company B", lineId: line.id },
    });
    const connB = await db.fulfillmentConnection.create({
      data: {
        accountId: g.accountId,
        companyId: companyB.id,
        type: "EUSHIPMENTS",
        name: "euShipments B",
        vendorIds: { companyId: 334 },
        liveMode: "LIVE",
      },
    });
    const { order, product } = await euTestOrder(g, { number: `1-SYN${Math.floor(Math.random() * 1e6)}` });
    let damaged: { id: string; externalId: string } | null = null;
    if (opts.damaged) {
      await db.order.update({ where: { id: order.id }, data: { status: "EXCEPTION" } });
      damaged = await db.fulfillment.create({
        data: {
          accountId: g.accountId,
          orderId: order.id,
          connectionId: g.connection.id,
          externalId: `D-${order.number}`,
          status: "EXCEPTION",
          rawStatus: "Damaged shipment",
        },
      });
    } else await db.order.update({ where: { id: order.id }, data: { status: "BLOCKED" } });
    // The manual order of company B, typed for the Shopify order's number, shipped from B's warehouse.
    const manual = await db.order.create({
      data: {
        accountId: g.accountId,
        companyId: companyB.id,
        source: "MANUAL",
        number: `M${Math.floor(Math.random() * 1e6)}`,
        status: "SHIPPED",
        currency: "EUR",
        subtotal: "40.00",
        total: "40.00",
        paymentMethod: "COD",
        codAmount: "40.00",
        placedAt: new Date(),
        tags: ["manual", `shopify:${order.number.toUpperCase()}`],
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
        connectionId: connB.id,
        externalId: `M-${manual.number}`,
        status: "SHIPPED",
        trackingNumbers: ["SYN-AWB-B"],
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
        connectionId: connB.id,
        fulfillmentId: f.id,
      },
    });
    return { g, db, line, companyB, connB, order, product, manual, f, damaged };
  }

  it("same line: found (company named), shown on the Shopify order, attached replacing the damaged parcel", async () => {
    const { g, db, order, manual, f, damaged, companyB } = await setup("xc-link", { damaged: true });
    const found = await findShopifyOrdersToLink(g.owner, manual.id, order.number.slice(2));
    expect(found).toEqual([expect.objectContaining({ id: order.id, otherCompany: "Company A" })]);
    // The Shopify order page shows the manual sent for it (not attached yet).
    const before = await getOrderReview(g.owner, order.id);
    expect(before.manuals).toEqual({
      pending: [{ id: manual.id, number: manual.number, status: "SHIPPED", otherCompany: companyB.name }],
      attached: [],
    });
    const args = { manualOrderId: manual.id, shopifyOrderId: order.id };
    // P10-09 guards still apply: the damaged parcel is replaced only on confirmation, only by OWNER / ADMIN.
    await expect(linkManualToShopifyOrder(g.owner, args)).rejects.toMatchObject({
      code: "order_has_problem_shipment",
    });
    const operator: ScopedActor = { ...g.owner, role: "OPERATOR", companyScope: [g.company.id, companyB.id] };
    await expect(
      linkManualToShopifyOrder(operator, { ...args, replaceProblemShipment: true }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    const r = await linkManualToShopifyOrder(g.owner, { ...args, replaceProblemShipment: true });
    expect(r).toMatchObject({ orderId: order.id, replacedFulfillmentIds: [damaged!.id] });
    expect((await db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).orderId).toBe(order.id);
    expect((await db.fulfillment.findUniqueOrThrow({ where: { id: damaged!.id } })).status).toBe("CANCELLED");
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("SHIPPED");
    expect((await db.order.findUniqueOrThrow({ where: { id: manual.id } })).status).toBe("CANCELLED");
    expect(await attachedTo(g.owner, manual.id)).toMatchObject({ id: order.id });
    // A member of company B only: told it is attached to another company's order, never shown which.
    const bOnly: ScopedActor = { ...g.owner, role: "ADMIN", companyScope: [companyB.id] };
    expect(await attachedTo(bOnly, manual.id)).toEqual({ outOfScope: true });
    // Now shown as attached, no longer as waiting.
    const after = await getOrderReview(g.owner, order.id);
    expect(after.manuals).toEqual({
      pending: [],
      attached: [{ id: manual.id, number: manual.number, status: "CANCELLED", otherCompany: companyB.name }],
    });
    // Orders list: the warehouse reference finds the order that owns the shipment now.
    const ctx = { accountId: g.accountId, companyScope: null, activeCompanyId: null };
    expect((await listOrders(ctx, { tab: "all", q: f.externalId })).rows.map((o) => o.id)).toEqual([
      order.id,
    ]);
    // …and so does a reference renamed in the warehouse cabinet (P10-08).
    await db.fulfillment.update({ where: { id: f.id }, data: { vendorReference: `REN-${manual.number}` } });
    expect((await listOrders(ctx, { tab: "all", q: `ren-${manual.number}` })).rows.map((o) => o.id)).toEqual([
      order.id,
    ]);
  });

  it("the actor's company scope must cover both companies", async () => {
    const { g, order, manual, companyB } = await setup("xc-scope");
    const args = { manualOrderId: manual.id, shopifyOrderId: order.id };
    const only = (ids: string[]): ScopedActor => ({ ...g.owner, role: "ADMIN", companyScope: ids });
    // Only the manual's company: the Shopify order is not visible.
    expect(await findShopifyOrdersToLink(only([companyB.id]), manual.id, order.number)).toEqual([]);
    await expect(linkManualToShopifyOrder(only([companyB.id]), args)).rejects.toMatchObject({
      code: "not_found",
    });
    // Only the order's company: the manual is not visible, and the order page does not show it.
    await expect(
      findShopifyOrdersToLink(only([g.company.id]), manual.id, order.number),
    ).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(linkManualToShopifyOrder(only([g.company.id]), args)).rejects.toMatchObject({
      code: "not_found",
    });
    expect((await getOrderReview(only([g.company.id]), order.id)).manuals.pending).toEqual([]);
    // Both: attached.
    const both = only([g.company.id, companyB.id]);
    expect((await findShopifyOrdersToLink(both, manual.id, order.number)).map((o) => o.id)).toEqual([
      order.id,
    ]);
    expect(await linkManualToShopifyOrder(both, args)).toMatchObject({ orderId: order.id });
  });

  it("another product line, a company without a line, another group: refused and not shown", async () => {
    const { g, db, order, manual, companyB } = await setup("xc-line");
    const args = { manualOrderId: manual.id, shopifyOrderId: order.id };
    // Noise that must never show on the order page: a cancelled manual and a manual for another number (same line),
    // and a manual with the same tag in another group.
    await db.order.create({
      data: {
        accountId: g.accountId,
        companyId: companyB.id,
        source: "MANUAL",
        number: `M${Math.floor(Math.random() * 1e6)}`,
        status: "CANCELLED",
        currency: "EUR",
        subtotal: "0",
        total: "0",
        paymentMethod: "PREPAID",
        placedAt: new Date(),
        tags: ["manual", `shopify:${order.number.toUpperCase()}`],
      },
    });
    await db.order.create({
      data: {
        accountId: g.accountId,
        companyId: companyB.id,
        source: "MANUAL",
        number: `M${Math.floor(Math.random() * 1e6)}`,
        status: "SHIPPED",
        currency: "EUR",
        subtotal: "0",
        total: "0",
        paymentMethod: "PREPAID",
        placedAt: new Date(),
        tags: ["manual", "shopify:1-OTHER"],
      },
    });
    const stranger = await euTestGroup("xc-line-other");
    await db.order.create({
      data: {
        accountId: stranger.accountId,
        companyId: stranger.company.id,
        source: "MANUAL",
        number: "M1",
        status: "SHIPPED",
        currency: "EUR",
        subtotal: "0",
        total: "0",
        paymentMethod: "PREPAID",
        placedAt: new Date(),
        tags: ["manual", `shopify:${order.number.toUpperCase()}`],
      },
    });
    expect((await manualsSentFor(g.owner, order)).pending.map((m) => m.id)).toEqual([manual.id]);
    await expect(linkManualToShopifyOrder(stranger.owner, args)).rejects.toMatchObject({ code: "not_found" });

    // B moves to another line.
    const other = await db.productLine.create({ data: { accountId: g.accountId, name: "Line B" } });
    await db.company.update({ where: { id: companyB.id }, data: { lineId: other.id } });
    expect(await findShopifyOrdersToLink(g.owner, manual.id, order.number)).toEqual([]);
    await expect(linkManualToShopifyOrder(g.owner, args)).rejects.toMatchObject({ code: "other_company" });
    expect(await manualsSentFor(g.owner, order)).toEqual({ pending: [], attached: [] });
    // Neither company has a line: still another company.
    await db.company.updateMany({
      where: { id: { in: [g.company.id, companyB.id] } },
      data: { lineId: null },
    });
    await expect(linkManualToShopifyOrder(g.owner, args)).rejects.toMatchObject({ code: "other_company" });
    expect((await db.order.findUniqueOrThrow({ where: { id: manual.id } })).status).toBe("SHIPPED");
  });

  it("both companies have a Shopify order with the same number: no cross match anywhere", async () => {
    const { g, db, order, product, manual, companyB, connB } = await setup("xc-collide");
    await db.countrySetting.create({ data: { accountId: g.accountId, country: "BG", currency: "EUR" } });
    // Company B has its own Shopify order with the same number.
    const twin = await db.order.create({
      data: {
        accountId: g.accountId,
        companyId: companyB.id,
        source: "SHOPIFY",
        number: order.number,
        status: "BLOCKED",
        currency: "EUR",
        subtotal: "40.00",
        total: "40.00",
        paymentMethod: "COD",
        codAmount: "40.00",
        placedAt: new Date(),
        lines: {
          create: [
            { productId: product.id, sku: product.sku, title: "Sample", quantity: 2, unitPrice: "20.00" },
          ],
        },
      },
    });
    // The manual of B (tagged with the number) belongs to B's order: not shown on A's.
    expect(await manualsSentFor(g.owner, order)).toEqual({ pending: [], attached: [] });
    expect((await manualsSentFor(g.owner, twin)).pending.map((m) => m.id)).toEqual([manual.id]);
    // The search from the manual offers only B's own order.
    expect((await findShopifyOrdersToLink(g.owner, manual.id, order.number)).map((o) => o.id)).toEqual([
      twin.id,
    ]);
    // The form's warning: A's order has a live shipment, B's does not → nothing (B's own number wins).
    await db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: order.id,
        connectionId: g.connection.id,
        externalId: `LIVE-${order.number}`,
        status: "ACCEPTED",
      },
    });
    const pv = await previewManualShipment(g.owner, {
      kind: "WAREHOUSE",
      companyId: companyB.id,
      connectionId: connB.id,
      recipient: {
        name: "Test User",
        phone: "0888123456",
        address1: "Test street 10",
        city: "Testograd",
        zip: "1000",
        countryCode: "BG",
      },
      cod: 40,
      currency: "EUR",
      lines: [{ productId: product.id, quantity: 2, unitPrice: 20 }],
      shopifyOrderNumber: order.number,
    });
    expect(pv.findings.map((x) => x.code)).not.toContain("manual.shopify_order_live");
  });

  it("the typed Shopify number's live shipment is found in another company of the line (manual form warning)", async () => {
    const { g, db, order, product, companyB, connB } = await setup("xc-live");
    await db.countrySetting.create({ data: { accountId: g.accountId, country: "BG", currency: "EUR" } });
    await db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: order.id,
        connectionId: g.connection.id,
        externalId: `LIVE-${order.number}`,
        status: "ACCEPTED",
      },
    });
    const input = {
      kind: "WAREHOUSE" as const,
      companyId: companyB.id,
      connectionId: connB.id,
      recipient: {
        name: "Test User",
        phone: "0888123456",
        address1: "Test street 10",
        city: "Testograd",
        zip: "1000",
        countryCode: "BG",
      },
      cod: 40,
      currency: "EUR",
      lines: [{ productId: product.id, quantity: 2, unitPrice: 20 }],
      shopifyOrderNumber: order.number,
    };
    const codes = async () => (await previewManualShipment(g.owner, input)).findings.map((x) => x.code);
    expect(await codes()).toContain("manual.shopify_order_live");
    // Another line: not looked up there.
    const other = await db.productLine.create({ data: { accountId: g.accountId, name: "Line B" } });
    await db.company.update({ where: { id: companyB.id }, data: { lineId: other.id } });
    expect(await codes()).not.toContain("manual.shopify_order_live");
  });
});
