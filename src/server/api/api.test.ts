import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GET as stockGET } from "@/app/api/v1/stock/route";
import { POST as batchPOST } from "@/app/api/v1/stock/batch/route";
import { GET as orderGET } from "@/app/api/v1/orders/[number]/route";
import { systemDb } from "@/server/db/client";
import { euTestGroup } from "@/server/eushipments/test-fixtures";
import { enqueueOutbound } from "@/server/outbox/outbox";
import {
  API_RATE_PER_MINUTE,
  authenticateApiKey,
  createApiKey,
  hashApiKey,
  listApiKeys,
  resetRateLimits,
  revokeApiKey,
} from "./keys";
import {
  allocationOf,
  cancelStateOf,
  publicOrderStatus,
  shipmentCancellable,
  type CancelShipment,
} from "./orders";
import { resetFailedAuth } from "./http";
import { brandFromName, productFacts, restockStatus } from "./stock";

// Synthetic data only. The read-only API for the support bot (owner request 2026-12-01).
const BASE = "https://crm.example/api/v1";
const get = (path: string, key?: string, header: "bearer" | "x-api-key" = "bearer") =>
  new Request(`${BASE}${path}`, {
    headers: key ? (header === "bearer" ? { authorization: `Bearer ${key}` } : { "x-api-key": key }) : {},
  });

describe("read-only API: pure parts", () => {
  it("size, type and restock status are read from what is known, never guessed", () => {
    expect(productFacts({ name: "Synthetic Sauvage EDP 100 ml", type: null })).toEqual({
      size_ml: 100,
      type: "EDP",
    });
    expect(productFacts({ name: "Synthetic Eau de Toilette 7,5ml", type: null })).toEqual({
      size_ml: 7.5,
      type: "EDT",
    });
    expect(productFacts({ name: "Synthetic bag", type: "Parfum" })).toEqual({
      size_ml: null,
      type: "PARFUM",
    });
    expect(restockStatus({ archived: true, available: 5, incoming: 0 })).toBe("discontinued");
    expect(restockStatus({ archived: false, available: 1, incoming: 0 })).toBe("in_stock");
    expect(restockStatus({ archived: false, available: 0, incoming: 20 })).toBe("expected");
    expect(restockStatus({ archived: false, available: 0, incoming: 0 })).toBe("not_expected");
  });

  it("allocation per line, and public statuses only", () => {
    expect(allocationOf({ status: "CANCELLED" }, false, null)).toBe("cancelled");
    expect(allocationOf({ status: "ACCEPTED" }, false, { status: "ACCEPTED", shippedAt: null })).toBe(
      "reserved",
    );
    expect(allocationOf({ status: "PROCESSING" }, false, { status: "PROCESSING", shippedAt: null })).toBe(
      "picked",
    );
    expect(allocationOf({ status: "SHIPPED" }, false, { status: "DELIVERED", shippedAt: new Date() })).toBe(
      "shipped",
    );
    expect(allocationOf({ status: "ACCEPTED" }, false, { status: "EXCEPTION", shippedAt: null })).toBe(
      "on_hold",
    );
    expect(allocationOf({ status: "ACCEPTED" }, false, { status: "UNKNOWN", shippedAt: null })).toBe(
      "unknown",
    );
    expect(allocationOf({ status: "IMPORTED" }, true, null)).toBe("awaiting_stock");
    expect(allocationOf({ status: "QTY_HOLD" }, false, null)).toBe("on_hold");
    expect(allocationOf({ status: "NEEDS_REVIEW" }, false, null)).toBe("reserved");
    expect(allocationOf({ status: "FULFILLED_EXTERNALLY" }, false, null)).toBe("shipped");
    expect(publicOrderStatus("NEEDS_REVIEW", false)).toBe("processing");
    expect(publicOrderStatus("BLOCKED", true)).toBe("awaiting_stock");
    expect(publicOrderStatus("QTY_HOLD", false)).toBe("on_hold");
    expect(publicOrderStatus("SUBMIT_FAILED", false)).toBe("on_hold");
  });
});

describe("cancelStateOf (pure)", () => {
  it("before a warehouse: Shopify is enough; at the warehouse only while it allows a cancel; never once moving", () => {
    const o = (status: string, cancelledInShopify = false) => ({ status, cancelledInShopify });
    const q = (
      status: string,
      warehouseAllows = false,
      sending: "no" | "yes" | "unknown" = "no",
    ): CancelShipment => ({ status, warehouseAllows, sending });
    expect(cancelStateOf(o("NEEDS_REVIEW"), [], false)).toEqual({
      possible: true,
      needs_warehouse_cancel: false,
      cancelled_in_shopify: false,
      reason: "not_sent_yet",
    });
    expect(cancelStateOf(o("QUEUED"), [q("QUEUED")], false)).toMatchObject({
      possible: true,
      needs_warehouse_cancel: false,
      reason: "not_sent_yet",
    });
    // Queued in the CRM but its create-order is on its way / sent / unknown: never "Shopify is enough".
    expect(cancelStateOf(o("QUEUED"), [q("QUEUED", false, "yes")], false)).toMatchObject({
      possible: false,
      reason: "being_sent",
    });
    expect(cancelStateOf(o("QUEUED"), [q("QUEUED", false, "unknown")], false)).toMatchObject({
      possible: false,
      reason: "unknown",
    });
    expect(cancelStateOf(o("ACCEPTED"), [q("ACCEPTED", true)], false)).toEqual({
      possible: true,
      needs_warehouse_cancel: true,
      cancelled_in_shopify: false,
      reason: "at_warehouse_cancellable",
    });
    expect(cancelStateOf(o("ACCEPTED"), [q("ACCEPTED", false)], false).reason).toBe("warehouse_processing");
    expect(cancelStateOf(o("PROCESSING"), [q("PROCESSING")], false).reason).toBe("warehouse_processing");
    expect(cancelStateOf(o("SUBMITTING"), [q("SUBMITTING")], false).reason).toBe("being_sent");
    expect(cancelStateOf(o("SHIPPED"), [q("SHIPPED")], false).reason).toBe("shipped");
    // Two parcels, one already shipped: no cancel promised for the order.
    expect(cancelStateOf(o("ACCEPTED"), [q("ACCEPTED", true), q("SHIPPED")], false).possible).toBe(false);
    expect(cancelStateOf(o("APPROVED"), [], true).reason).toBe("shipped");
    expect(cancelStateOf(o("CANCELLED"), [], false).reason).toBe("already_cancelled");
    expect(cancelStateOf(o("APPROVED", true), [], false).cancelled_in_shopify).toBe(true);
  });

  it("a parcel is cancellable while queued and not on its way, or while the warehouse allows it", () => {
    expect(shipmentCancellable({ status: "QUEUED", sending: "no", warehouseAllows: false })).toBe(true);
    expect(shipmentCancellable({ status: "QUEUED", sending: "yes", warehouseAllows: false })).toBe(false);
    expect(shipmentCancellable({ status: "QUEUED", sending: "unknown", warehouseAllows: false })).toBe(false);
    expect(shipmentCancellable({ status: "ACCEPTED", sending: "no", warehouseAllows: true })).toBe(true);
    expect(shipmentCancellable({ status: "PROCESSING", sending: "no", warehouseAllows: false })).toBe(false);
  });
});

describe("brandFromName (pure)", () => {
  it("the longest brand the name starts with, whole words only; case, spacing and Unicode form do not matter", () => {
    const brands = ["Brand A", "Brand A Prive", "Other", "", "  ", "Марка"];
    expect(brandFromName("Brand A Prive Noir EDT 90 ml", brands)).toBe("Brand A Prive");
    expect(brandFromName("brand  a Noir EDT", brands)).toBe("Brand A");
    expect(brandFromName("Brand Ab Noir", brands)).toBeNull();
    expect(brandFromName("Brand A-Noir", brands)).toBeNull();
    expect(brandFromName("Brand A's Noir", brands)).toBeNull();
    expect(brandFromName("Noir by Other", brands)).toBeNull();
    expect(brandFromName("МАРКА Нощ EDP", brands)).toBe("Марка");
    expect(brandFromName("Cafe\u0301 Noir", ["Café"])).toBe("Café");
    expect(brandFromName("Anything", [])).toBeNull();
    // Case variants of one brand: always the same answer.
    expect(brandFromName("BRAND X Noir", ["brand x", "BRAND X"])).toBe(
      brandFromName("BRAND X Noir", ["BRAND X", "brand x"]),
    );
  });
});

describe("read-only API (DB)", () => {
  let g: Awaited<ReturnType<typeof euTestGroup>>;
  let key: string;
  let ordersOnlyKey: string;
  const stamp = Date.now() % 1_000_000;
  const sku = `SYN-API-${stamp}`;
  const ean = `20000${stamp}`.padEnd(13, "7").slice(0, 13);

  beforeAll(async () => {
    g = await euTestGroup("api");
    await g.db.store.update({ where: { id: g.store.id }, data: { skuPrefix: "TST-" } });
    const product = await g.db.product.create({
      data: {
        accountId: g.accountId,
        sku,
        name: "Synthetic Sauvage EDP 100 ml",
        brand: "Synthetic Brand",
        isTester: false,
        eans: { create: [{ ean }] },
      },
    });
    await g.db.storeVariantLink.create({
      data: {
        accountId: g.accountId,
        storeId: g.store.id,
        shopifyVariantGid: `gid://shopify/ProductVariant/${stamp}`,
        shopifyProductGid: `gid://shopify/Product/${stamp}`,
        sku: `TST-${sku}`,
        title: "Synthetic Sauvage",
        productId: product.id,
      },
    });
    const vp = await g.db.vendorProduct.create({
      data: {
        accountId: g.accountId,
        connectionId: g.connection.id,
        productId: product.id,
        vendorId: `R-${sku}`,
      },
    });
    await g.db.stockLevel.create({
      data: {
        accountId: g.accountId,
        vendorProductId: vp.id,
        physical: 12,
        free: 12,
        reserved: 0,
        sellable: 12,
        snapshotAt: new Date("2026-12-01T10:00:00Z"),
        source: "POLL",
      },
    });
    // An order of ours not at the warehouse yet: 3 units reserved by the CRM.
    await g.db.order.create({
      data: {
        accountId: g.accountId,
        source: "SHOPIFY",
        storeId: g.store.id,
        companyId: g.company.id,
        number: `#SYN${stamp}`,
        status: "APPROVED",
        customerName: "Synthetic Person",
        shippingAddress: { name: "Synthetic Person", city: "Sofia", zip: "1000", countryCode: "BG" },
        email: "synthetic@example.com",
        currency: "EUR",
        subtotal: 30,
        total: 30,
        paymentMethod: "COD",
        placedAt: new Date("2026-11-30T10:00:00Z"),
        lines: {
          create: [
            {
              productId: product.id,
              sku,
              title: "Synthetic Sauvage",
              quantity: 3,
              unitPrice: 10,
            },
          ],
        },
      },
    });
    await g.db.inboundShipment.create({
      data: {
        accountId: g.accountId,
        connectionId: g.connection.id,
        externalRef: `IN-${stamp}`,
        status: "NEW",
        expectedAt: new Date("2026-12-15T00:00:00Z"),
        lines: { create: [{ productId: product.id, expectedQty: 20 }] },
      },
    });
    key = (await createApiKey(g.owner, { name: "Synthetic bot", scopes: ["stock:read", "orders:read"] })).key;
    ordersOnlyKey = (await createApiKey(g.owner, { name: "Orders only", scopes: ["orders:read"] })).key;
  });
  beforeEach(() => {
    resetRateLimits();
    resetFailedAuth();
  });

  it("only the key's hash is stored; a revoked key stops at once", async () => {
    const rows = await systemDb().apiKey.findMany({ where: { accountId: g.accountId } });
    expect(rows.some((r) => r.keyHash === hashApiKey(key))).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(key);
    const temp = await createApiKey(g.owner, { name: "Temp", scopes: ["stock:read"] });
    expect(await authenticateApiKey(temp.key)).toMatchObject({ accountId: g.accountId });
    await revokeApiKey(g.owner, temp.id);
    expect(await authenticateApiKey(temp.key)).toBeNull();
    expect((await stockGET(get(`/stock?sku=${sku}`, temp.key))).status).toBe(401);
    expect((await listApiKeys(g.owner)).find((k) => k.id === temp.id)?.revokedAt).not.toBeNull();
    // Only an owner / admin manages keys.
    await expect(
      createApiKey({ ...g.owner, role: "OPERATOR" }, { name: "x", scopes: ["stock:read"] }),
    ).rejects.toThrow();
  });

  it("401 without a key, 403 outside the key's scope, 400 / 404 as documented", async () => {
    expect((await stockGET(get(`/stock?sku=${sku}`))).status).toBe(401);
    expect((await stockGET(get(`/stock?sku=${sku}`, "crm_ro_not-a-real-key"))).status).toBe(401);
    expect((await stockGET(get(`/stock?sku=${sku}`, ordersOnlyKey))).status).toBe(403);
    expect((await stockGET(get(`/stock`, key))).status).toBe(400);
    expect((await stockGET(get(`/stock?sku=${sku}&q=abc`, key))).status).toBe(400);
    const nf = await stockGET(get(`/stock?sku=SYN-NOPE-${stamp}`, key));
    expect(nf.status).toBe(404);
    expect(await nf.json()).toMatchObject({ error: "not_found" });
  });

  it("a product without a brand: its original's brand, else the account's brand its name starts with (marked inferred)", async () => {
    const answer = async (s: string) => {
      const res = await stockGET(get(`/stock?sku=${encodeURIComponent(s)}`, key));
      expect(res.status).toBe(200);
      return ((await res.json()) as { items: Record<string, unknown>[] }).items[0];
    };
    // A brand known only in another account is never used.
    const other = await euTestGroup("api-other");
    await other.db.product.create({
      data: {
        accountId: other.accountId,
        sku: `${sku}-O`,
        name: "Foreign Label Nocturne",
        brand: "Foreign Label",
      },
    });
    const names = {
      [`${sku}-T`]: "Synthetic Brand Nocturne EDT 50 ml TESTER",
      [`${sku}-N`]: "Unbranded Nocturne EDT 50 ml",
      [`${sku}-F`]: "Foreign Label Nocturne EDT 50 ml",
    };
    for (const [s, name] of Object.entries(names))
      await g.db.product.create({
        data: { accountId: g.accountId, sku: s, name, isTester: s.endsWith("-T") },
      });
    expect(await answer(`${sku}-T`)).toMatchObject({ brand: "Synthetic Brand", brand_inferred: true });
    expect(await answer(`${sku}-N`)).toMatchObject({ brand: null, brand_inferred: false });
    expect(await answer(`${sku}-F`)).toMatchObject({ brand: null, brand_inferred: false });
    expect(await answer(sku)).toMatchObject({ brand: "Synthetic Brand", brand_inferred: false });
    // A tester linked to its original takes the original's brand, not a guess.
    const original = await g.db.product.findFirstOrThrow({ where: { sku } });
    await g.db.product.create({
      data: {
        accountId: g.accountId,
        sku: `${sku}-P`,
        name: "Nocturne Tester 50 ml",
        isTester: true,
        parentProductId: original.id,
      },
    });
    expect(await answer(`${sku}-P`)).toMatchObject({ brand: "Synthetic Brand", brand_inferred: false });
  });

  it("stock by our SKU, the Shopify SKU (store prefix), the barcode and the name — the CRM's own numbers", async () => {
    const res = await stockGET(get(`/stock?sku=${sku}`, key));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("charset=utf-8");
    const { items } = (await res.json()) as { items: Record<string, unknown>[] };
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      sku,
      barcode: ean,
      name: "Synthetic Sauvage EDP 100 ml",
      brand: "Synthetic Brand",
      size_ml: 100,
      type: "EDP",
      is_tester: false,
      on_hand: 12,
      reserved: 3,
      available: 9,
      incoming: [{ qty: 20, eta: "2026-12-15" }],
      restock_status: "in_stock",
      warehouses: [{ name: "euShipments test", on_hand: 12, reserved: 3, available: 9 }],
      shopify_skus: [`TST-${sku}`],
      updated_at: "2026-12-01T10:00:00.000Z",
    });
    for (const path of [
      `/stock?sku=TST-${sku}`,
      `/stock?barcode=${ean}`,
      `/stock?q=sauvage%20synthetic%20100`,
    ]) {
      const r = await stockGET(get(path, key, "x-api-key"));
      expect(r.status, path).toBe(200);
      expect(
        ((await r.json()) as { items: { sku: string }[] }).items.map((i) => i.sku),
        path,
      ).toContain(sku);
    }
  });

  it("batch: one entry per requested SKU, up to 50", async () => {
    const res = await batchPOST(
      new Request(`${BASE}/stock/batch`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ skus: [sku, `TST-${sku}`, "SYN-MISSING"] }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      items: { requested: string; found: boolean; items: { sku: string }[] }[];
    };
    expect(body.items.map((i) => [i.requested, i.found, i.items.map((x) => x.sku)])).toEqual([
      [sku, true, [sku]],
      [`TST-${sku}`, true, [sku]],
      ["SYN-MISSING", false, []],
    ]);
    const tooMany = await batchPOST(
      new Request(`${BASE}/stock/batch`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ skus: Array.from({ length: 51 }, (_, i) => `S${i}`) }),
      }),
    );
    expect(tooMany.status).toBe(400);
  });

  it("order status by its Shopify number, without any customer data", async () => {
    const res = await orderGET(get(`/orders/SYN${stamp}`, ordersOnlyKey), {
      params: Promise.resolve({ number: `SYN${stamp}` }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("Synthetic Person");
    expect(text).not.toContain("synthetic@example.com");
    expect(JSON.parse(text)).toMatchObject({
      order_number: `SYN${stamp}`,
      status: "processing",
      verified: false,
      items: [{ sku, name: "Synthetic Sauvage", qty: 3, allocation: "reserved", expected_ship_date: null }],
      shipments: [],
      cancel: {
        possible: true,
        needs_warehouse_cancel: false,
        cancelled_in_shopify: false,
        reason: "not_sent_yet",
      },
    });
    const nf = await orderGET(get(`/orders/NOPE${stamp}`, key), {
      params: Promise.resolve({ number: `NOPE${stamp}` }),
    });
    expect(nf.status).toBe(404);
  });

  it("per parcel: the warehouse's raw status, since when, and whether it can still be stopped", async () => {
    const mk = async (n: string) =>
      g.db.order.create({
        data: {
          accountId: g.accountId,
          source: "SHOPIFY",
          storeId: g.store.id,
          companyId: g.company.id,
          number: `#${n}`,
          status: "QUEUED",
          customerName: "Synthetic Person",
          shippingAddress: { name: "Synthetic Person", city: "Sofia", zip: "1000", countryCode: "BG" },
          currency: "EUR",
          subtotal: 10,
          total: 10,
          paymentMethod: "COD",
          placedAt: new Date("2026-12-01T10:00:00Z"),
        },
      });
    const read = async (n: string) => {
      const r = await orderGET(get(`/orders/${n}`, key), { params: Promise.resolve({ number: n }) });
      expect(r.status).toBe(200);
      return (await r.json()) as {
        shipments: Record<string, unknown>[];
        cancel: Record<string, unknown>;
      };
    };

    // At the warehouse, status "Awaiting pickup" since the second event with it (an older, other status before).
    const atWh = `SYNWH${stamp}`;
    const o1 = await mk(atWh);
    await g.db.order.update({ where: { id: o1.id }, data: { status: "ACCEPTED" } });
    const f1 = await g.db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: o1.id,
        connectionId: g.connection.id,
        externalId: `TST-WH-${stamp}`,
        status: "ACCEPTED",
        rawStatus: "Awaiting pickup",
        submittedAt: new Date(),
      },
    });
    const ev = (rawStatus: string, at: string) => ({
      accountId: g.accountId,
      fulfillmentId: f1.id,
      occurredAt: new Date(at),
      source: "POLL",
      rawStatus,
    });
    await g.db.fulfillmentEvent.createMany({
      data: [
        ev("New", "2026-12-08T08:00:00Z"),
        ev("Awaiting pickup", "2026-12-08T09:00:00Z"),
        ev("Awaiting pickup", "2026-12-08T10:00:00Z"),
        // Not the warehouse's status: a courier message and a Shopify write-back note, newer — skipped.
        { ...ev("Delivery attempt", "2026-12-08T11:00:00Z"), source: "fhb:courier" },
        { ...ev("sent", "2026-12-08T12:00:00Z"), source: "shopify.writeback" },
      ],
    });
    const a = await read(atWh);
    expect(a.shipments[0]).toMatchObject({
      warehouse_status_raw: "Awaiting pickup",
      warehouse_status_at: "2026-12-08T09:00:00.000Z",
      warehouse_cancellable: true,
    });
    expect(a.cancel).toMatchObject({
      possible: true,
      needs_warehouse_cancel: true,
      reason: "at_warehouse_cancellable",
    });

    // Queued in the CRM, but its create-order is being sent: never "cancelling in Shopify is enough".
    const sending = `SYNSEND${stamp}`;
    const o2 = await mk(sending);
    const f2 = await g.db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: o2.id,
        connectionId: g.connection.id,
        externalId: `TST-SEND-${stamp}`,
        status: "QUEUED",
      },
    });
    const { request } = await enqueueOutbound({
      accountId: g.accountId,
      connectionId: g.connection.id,
      operation: "eushipments.createOrder",
      idempotencyKey: `order:TST-SEND-${stamp}`,
      payload: { body: {}, ctx: { fulfillmentId: f2.id } },
      fulfillmentId: f2.id,
    });
    const queued = await read(sending);
    expect(queued.shipments[0]).toMatchObject({
      warehouse_status_raw: null,
      warehouse_status_at: null,
      warehouse_cancellable: true,
    });
    expect(queued.cancel).toMatchObject({ possible: true, reason: "not_sent_yet" });
    for (const [status, reason] of [
      ["SENDING", "being_sent"],
      ["SENT", "being_sent"],
      ["UNCERTAIN", "unknown"],
    ] as const) {
      await g.db.outboundRequest.update({ where: { id: request.id }, data: { status } });
      const r = await read(sending);
      expect(r.shipments[0]?.warehouse_cancellable, status).toBe(false);
      expect(r.cancel, status).toMatchObject({ possible: false, needs_warehouse_cancel: false, reason });
    }

    // Seen cancelled in Shopify.
    await g.db.order.update({ where: { id: o2.id }, data: { cancelledAt: new Date() } });
    expect((await read(sending)).cancel.cancelled_in_shopify).toBe(true);
  });

  it("% and _ are never wildcards: exact SKUs and order numbers only", async () => {
    for (const q of ["%25", "_", "%25%25", `SYN-API-${"_".repeat(String(stamp).length)}`])
      expect((await stockGET(get(`/stock?sku=${q}`, key))).status, q).toBe(404);
    for (const n of ["_____", "%", `SYN${"_".repeat(String(stamp).length)}`, "SYN%"]) {
      const r = await orderGET(get(`/orders/x`, key), { params: Promise.resolve({ number: n }) });
      expect(r.status, n).toBe(404);
    }
  });

  it("a real SKU with an underscore is still found exactly", async () => {
    const u = `SYN_U-${stamp}`;
    await g.db.product.create({ data: { accountId: g.accountId, sku: u, name: "Synthetic underscore" } });
    const r = await stockGET(get(`/stock?sku=${u}`, key));
    expect(r.status).toBe(200);
    expect(((await r.json()) as { items: { sku: string }[] }).items.map((i) => i.sku)).toEqual([u]);
    expect((await stockGET(get(`/stock?sku=SYNXU-${stamp}`, key))).status).toBe(404);
  });

  it("a tester by its name; an order shipped outside the CRM shows Shopify's parcel (tracking with the e-mail)", async () => {
    const tsku = `SYN-TST-${stamp}`;
    await g.db.product.create({
      data: { accountId: g.accountId, sku: tsku, name: "Synthetic Parfum 100 ml TESTER" },
    });
    const t = (await (await stockGET(get(`/stock?sku=${tsku}`, key))).json()) as {
      items: { is_tester: boolean }[];
    };
    expect(t.items[0]!.is_tester).toBe(true);
    const cyr = `SYN-TSC-${stamp}`;
    await g.db.product.create({
      data: { accountId: g.accountId, sku: cyr, name: "Синтетичен парфюм 50 мл ТЕСТЕР" },
    });
    const neg = `SYN-TSN-${stamp}`;
    await g.db.product.create({
      data: { accountId: g.accountId, sku: neg, name: "Synthetic Contester 50 ml" },
    });
    const testerOf = async (x: string) =>
      ((await (await stockGET(get(`/stock?sku=${x}`, key))).json()) as { items: { is_tester: boolean }[] })
        .items[0]!.is_tester;
    expect(await testerOf(cyr)).toBe(true);
    expect(await testerOf(neg)).toBe(false);

    await g.db.order.create({
      data: {
        accountId: g.accountId,
        source: "SHOPIFY",
        storeId: g.store.id,
        companyId: g.company.id,
        number: `#SYX${stamp}`,
        status: "FULFILLED_EXTERNALLY",
        email: "outside@example.com",
        currency: "EUR",
        subtotal: 10,
        total: 10,
        paymentMethod: "PREPAID",
        placedAt: new Date("2026-10-01T10:00:00Z"),
        raw: {
          fulfillments: [
            {
              id: "gid://shopify/Fulfillment/1",
              status: "SUCCESS",
              trackingInfo: [{ number: "SYNTRACK9", company: "DPD" }],
            },
            {
              id: "gid://shopify/Fulfillment/2",
              status: "CANCELLED",
              trackingInfo: [{ number: "SYNOLD", company: "DPD" }],
            },
          ],
        },
      },
    });
    const at = (q: string) =>
      orderGET(get(`/orders/SYX${stamp}${q}`, key), { params: Promise.resolve({ number: `SYX${stamp}` }) });
    const plain = (await (await at("")).json()) as Record<string, unknown>;
    expect(plain).toMatchObject({
      status: "shipped",
      shipments: [{ source: "shopify", status: "shipped", carrier: "DPD", tracking_numbers: [] }],
    });
    expect(JSON.stringify(plain)).not.toContain("SYNTRACK9");
    expect(await (await at("?email=outside@example.com")).json()).toMatchObject({
      verified: true,
      shipments: [{ source: "shopify", tracking_numbers: ["SYNTRACK9"] }],
    });
    expect((await at("?email=wrong@example.com")).status).toBe(404);

    // The CRM's OWN Shopify fulfillment of a shipment the warehouse cancelled since: never shown as a parcel.
    const own = await g.db.order.create({
      data: {
        accountId: g.accountId,
        source: "SHOPIFY",
        storeId: g.store.id,
        companyId: g.company.id,
        number: `#SYO${stamp}`,
        status: "BLOCKED",
        email: "own@example.com",
        currency: "EUR",
        subtotal: 10,
        total: 10,
        paymentMethod: "COD",
        placedAt: new Date("2026-11-20T10:00:00Z"),
        raw: {
          fulfillments: [
            {
              id: "gid://shopify/Fulfillment/OWN1",
              status: "SUCCESS",
              trackingInfo: [{ number: "SYNOWN", company: "DPD" }],
            },
          ],
        },
      },
    });
    const cancelled = await g.db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: own.id,
        connectionId: g.connection.id,
        externalId: `SYO-${stamp}`,
        status: "CANCELLED",
      },
    });
    await g.db.shopifyWriteBack.create({
      data: {
        accountId: g.accountId,
        storeId: g.store.id,
        orderId: own.id,
        fulfillmentId: cancelled.id,
        kind: "FULFIL",
        value: "",
        status: "SENT",
        shopifyFulfillmentGid: "gid://shopify/Fulfillment/OWN1",
      },
    });
    const ownRes = await orderGET(get(`/orders/SYO${stamp}?email=own@example.com`, key), {
      params: Promise.resolve({ number: `SYO${stamp}` }),
    });
    expect(await ownRes.json()).toMatchObject({ shipments: [] });

    // A live CRM shipment: only the warehouse's parcel (never Shopify's on top).
    await g.db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: (await g.db.order.findFirstOrThrow({ where: { number: `#SYX${stamp}` } })).id,
        connectionId: g.connection.id,
        externalId: `SYX-${stamp}`,
        status: "SHIPPED",
        trackingNumbers: ["SYNWH1"],
        shippedAt: new Date(),
      },
    });
    const both = (await (await at("?email=outside@example.com")).json()) as {
      shipments: { source: string }[];
    };
    expect(both.shipments.map((x) => x.source)).toEqual(["warehouse"]);
  });

  it("a stored order from before the tracking field (no trackingInfo): carrier null, no tracking, no crash", async () => {
    await g.db.order.create({
      data: {
        accountId: g.accountId,
        source: "SHOPIFY",
        storeId: g.store.id,
        companyId: g.company.id,
        number: `#SYV${stamp}`,
        status: "FULFILLED_EXTERNALLY",
        email: "old@example.com",
        currency: "EUR",
        subtotal: 10,
        total: 10,
        paymentMethod: "PREPAID",
        placedAt: new Date("2026-09-01T10:00:00Z"),
        raw: { fulfillments: [{ id: "gid://shopify/Fulfillment/OLD1", status: "SUCCESS" }] },
      },
    });
    const r = await orderGET(get(`/orders/SYV${stamp}?email=old@example.com`, key), {
      params: Promise.resolve({ number: `SYV${stamp}` }),
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({
      shipments: [{ source: "shopify", carrier: null, tracking_numbers: [] }],
    });
  });

  it("tracking numbers only with the matching e-mail (the postcode alone is not enough)", async () => {
    const o = await g.db.order.findFirstOrThrow({ where: { number: `#SYN${stamp}` } });
    const f = await g.db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: o.id,
        connectionId: g.connection.id,
        externalId: `SYNF-${stamp}`,
        status: "SHIPPED",
        carrier: "speedy",
        trackingNumbers: ["SYNTRACK1"],
        shippedAt: new Date(),
      },
    });
    try {
      const at = (q: string) =>
        orderGET(get(`/orders/SYN${stamp}${q}`, key), { params: Promise.resolve({ number: `SYN${stamp}` }) });
      const plain = await (await at("")).text();
      expect(plain).not.toContain("SYNTRACK1");
      expect(JSON.parse(plain)).toMatchObject({
        verified: false,
        shipments: [{ status: "shipped", tracking_numbers: [] }],
      });
      expect(await (await at("?zip=1000")).json()).toMatchObject({
        verified: false,
        shipments: [{ tracking_numbers: [] }],
      });
      expect(await (await at("?email=synthetic@example.com")).json()).toMatchObject({
        verified: true,
        shipments: [{ tracking_numbers: ["SYNTRACK1"] }],
      });
      expect((await at("?email=wrong@example.com")).status).toBe(404);
    } finally {
      await g.db.fulfillment.delete({ where: { id: f.id } });
    }
  });

  it("an order check by e-mail / postcode: a mismatch is a 404, the value is never echoed", async () => {
    const at = (q: string) =>
      orderGET(get(`/orders/SYN${stamp}?${q}`, key), { params: Promise.resolve({ number: `SYN${stamp}` }) });
    expect((await at("email=SYNTHETIC@example.com")).status).toBe(200);
    expect((await at("email=other@example.com")).status).toBe(404);
    expect((await at("zip=1000")).status).toBe(200);
    expect((await at("zip=9999")).status).toBe(404);
    expect(await (await at("zip=1000")).text()).not.toContain('"1000"');
    expect(await (await at("email=synthetic@example.com")).json()).toMatchObject({ verified: true });
  });

  it("another account's key never sees this account's orders; nor revokes its keys", async () => {
    const other = await euTestGroup("api-other-orders");
    const otherKey = (await createApiKey(other.owner, { name: "Other", scopes: ["orders:read"] })).key;
    const r = await orderGET(get(`/orders/SYN${stamp}`, otherKey), {
      params: Promise.resolve({ number: `SYN${stamp}` }),
    });
    expect(r.status).toBe(404);
    const mine = (await listApiKeys(g.owner))[0]!.id;
    await expect(revokeApiKey(other.owner, mine)).rejects.toMatchObject({ code: "not_found" });
  });

  it("wrong keys from one address: 429 after 30 in a minute; the address is the proxy's entry; a working key passes", async () => {
    // The client can pre-fill X-Forwarded-For; the proxy appends the real address (counted from the right).
    const from = (k: string, xff: string) =>
      new Request(`${BASE}/stock?sku=${sku}`, {
        headers: { authorization: `Bearer ${k}`, "x-forwarded-for": xff },
      });
    let last: Response | null = null;
    for (let i = 0; i <= 30; i++)
      last = await stockGET(from(`crm_ro_wrong-${i}`, `10.0.0.${i}, 203.0.113.9`));
    expect(last!.status).toBe(429); // a new forged first entry each time changed nothing
    // A key not seen working yet waits out the minute from that address; once it works elsewhere, it passes.
    // A live key still gets through from the blocked address (e.g. a shared n8n one); any other key gets 429.
    expect((await stockGET(from(key, "203.0.113.9"))).status).toBe(200);
    expect((await stockGET(from("crm_ro_wrong-again", "203.0.113.9"))).status).toBe(429);
    expect((await stockGET(from("crm_ro_wrong-other", "203.0.113.9"))).status).toBe(429);
  });

  it("a batch body above 16 KB is refused while reading (also without Content-Length)", async () => {
    const big = JSON.stringify({ skus: ["x".repeat(20_000)] });
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(big));
        c.close();
      },
    });
    const r = await batchPOST(
      new Request(`${BASE}/stock/batch`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        body: stream,
        duplex: "half",
      } as RequestInit),
    );
    expect(r.status).toBe(413);
  });

  it("two warehouses: the overall reserved is on_hand − available (an unrouted order never counted twice)", async () => {
    const conn2 = await g.db.fulfillmentConnection.create({
      data: {
        accountId: g.accountId,
        companyId: g.company.id,
        type: "EUSHIPMENTS",
        name: "Second synthetic",
        liveMode: "READ_ONLY",
      },
    });
    const p = await g.db.product.findFirstOrThrow({ where: { sku } });
    const vp2 = await g.db.vendorProduct.create({
      data: { accountId: g.accountId, connectionId: conn2.id, productId: p.id, vendorId: `R2-${sku}` },
    });
    await g.db.stockLevel.create({
      data: {
        accountId: g.accountId,
        vendorProductId: vp2.id,
        physical: 5,
        free: 5,
        reserved: 0,
        sellable: 5,
        snapshotAt: new Date("2026-12-01T09:00:00Z"),
        source: "POLL",
      },
    });
    const { items } = (await (await stockGET(get(`/stock?sku=${sku}`, key))).json()) as {
      items: { on_hand: number; reserved: number; available: number; warehouses: unknown[] }[];
    };
    expect(items[0]!.warehouses).toHaveLength(2);
    expect(items[0]!.on_hand).toBe(17);
    expect(items[0]!.reserved).toBe(items[0]!.on_hand - items[0]!.available);
    await g.db.stockLevel.deleteMany({ where: { vendorProductId: vp2.id } });
    await g.db.vendorProduct.delete({ where: { id: vp2.id } });
  });

  it(`429 after ${API_RATE_PER_MINUTE} requests in a minute, with Retry-After`, async () => {
    let last: Response | null = null;
    for (let i = 0; i <= API_RATE_PER_MINUTE; i++) last = await stockGET(get(`/stock?sku=SYN-NOPE`, key));
    expect(last!.status).toBe(429);
    expect(Number(last!.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("another account's key never sees this account's products", async () => {
    const other = await euTestGroup("api-other");
    const otherKey = (await createApiKey(other.owner, { name: "Other", scopes: ["stock:read"] })).key;
    expect((await stockGET(get(`/stock?sku=${sku}`, otherKey))).status).toBe(404);
  });
});
