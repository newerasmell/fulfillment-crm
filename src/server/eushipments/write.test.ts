import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { EU_OPS, EuShipmentsTransport } from "@/integrations/eushipments/adapter";
import { EuShipmentsClient } from "@/integrations/eushipments/client";
import R from "@/integrations/eushipments/__fixtures__/responses.json";
import { DomainError } from "@/server/accounts";
import { accountDb, systemDb, withAccountTransaction } from "@/server/db/client";
import { processOutbound } from "@/server/outbox/outbox";
import { addDays, sofiaToday } from "@/integrations/eushipments/validators";
import { euTestGroup, euTestOrder } from "./test-fixtures";
import { setVendorReference } from "./vendor-reference";
import { effectFailureAlert, euShipmentsTransportFor } from "./transport";
import {
  queueEuBooking,
  queueEuOrder,
  queueEuOrderDeletion,
  queueEuProduct,
  queueEuTransfer,
  localCod,
  previewEuOrderFindings,
  previewEuOrderPayload,
  referenceFor,
  reshipReference,
  type ReshipDb,
} from "./write";

// Mocked euShipments only — tests never call the vendor (CLAUDE.md).
type Handler = (path: string, body: Record<string, unknown> | undefined) => Response | Promise<Response>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const timeout = () => {
  throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
};
const notFound = (ref: string) => ({
  refNum: ref,
  awb: null,
  error: "Not found order with specified reference number!",
  errorCode: 404,
  statusesHistory: [],
  items: [],
});
const found = (ref: string, status = "Information received") => ({
  refNum: ref,
  awb: null,
  error: null,
  errorCode: null,
  statusesHistory: [{ ID: 1, STATUS: status, DATE: "2026-11-02 10:00:00", DATE_CREATED: null }],
  items: [],
});

function vendor(routes: Record<string, Handler>) {
  const calls: { path: string; body: Record<string, unknown> | undefined }[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname.replace("/api/v1", "");
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    calls.push({ path, body });
    const key = Object.keys(routes).find((k) => path.startsWith(k));
    // Default: the pre-send orders-history check finds nothing (the documented 404 item = safe to send).
    if (!key && path.startsWith("/fulfilment/orders-history"))
      return json((body!.orders as { refNum: string }[]).map((o) => notFound(o.refNum)));
    if (!key) throw new Error(`unexpected call ${path}`);
    return routes[key]!(path, body);
  });
  const resolve = (c: { id: string; type: string }, now?: () => Date) =>
    euShipmentsTransportFor(c, { fetchImpl, sleep: async () => {}, now });
  const count = (p: string) => calls.filter((c) => c.path.startsWith(p)).length;
  const sent = (p: string, n = 0) => calls.filter((c) => c.path.startsWith(p))[n]?.body;
  return { calls, resolve, count, sent, clientOptions: { fetchImpl, sleep: async () => {} } };
}

const PDF = Buffer.from("%PDF-1.4 synthetic test file").toString("base64");

describe("euShipments write side through the outbox (DB)", () => {
  let g: Awaited<ReturnType<typeof euTestGroup>>;
  /** Links the product at the connection and gives it a fresh stock snapshot (free 100) unless told otherwise. */
  const mapProduct = async (
    productId: string,
    refNumber: string,
    stock: { free: number; reserved?: number; snapshotAt?: Date } | null = { free: 100 },
  ) => {
    const vp = await g.db.vendorProduct.create({
      data: { accountId: g.accountId, connectionId: g.connection.id, productId, vendorId: refNumber },
    });
    if (stock)
      await g.db.stockLevel.create({
        data: {
          accountId: g.accountId,
          vendorProductId: vp.id,
          physical: stock.free,
          free: stock.free,
          reserved: stock.reserved ?? 0,
          sellable: stock.free - (stock.reserved ?? 0),
          snapshotAt: stock.snapshotAt ?? new Date(),
          source: "POLL",
        },
      });
    return vp;
  };
  const request = (id: string) => systemDb().outboundRequest.findUniqueOrThrow({ where: { id } });
  const setMode = (liveMode: "READ_ONLY" | "DRY_RUN" | "CANARY" | "LIVE") =>
    g.db.fulfillmentConnection.update({ where: { id: g.connection.id }, data: { liveMode } });

  beforeAll(async () => {
    g = await euTestGroup("write");
  });

  it("reference is {STORECODE}-{number}", () => {
    expect(referenceFor({ number: "#1001" }, { vendorIdPrefix: "TST" })).toBe("TST-1001");
    expect(referenceFor({ number: "#1-TST2848" }, { vendorIdPrefix: null })).toBe("1-TST2848");
    expect(referenceFor({ number: "1001" }, { vendorIdPrefix: "  " })).toBe("1001");
    expect(referenceFor({ number: "77" }, null)).toBe("M-77");
  });

  it("local COD: the order's own COD when it is already in the local currency, never a made-up conversion", () => {
    const base = {
      currency: "EUR",
      codAmount: "127.00",
      total: "127.00",
      codLocalAmount: null,
      codLocalCurrency: null,
    };
    expect(localCod(base, "EUR")).toEqual({ amount: "127.00", currency: "EUR" });
    expect(localCod({ ...base, currency: "eur" }, "EUR")).toEqual({ amount: "127.00", currency: "EUR" });
    // HUF goes out in whole forints (owner decision 2026-11-11); other currencies unchanged.
    expect(localCod({ ...base, currency: "HUF", codAmount: "32825.10" }, "HUF")).toEqual({
      amount: "32825",
      currency: "HUF",
    });
    expect(
      localCod({ ...base, currency: "EUR", codLocalAmount: "32825.60", codLocalCurrency: "huf" }, "HUF"),
    ).toEqual({ amount: "32826", currency: "HUF" });
    // CZK too (whole crowns).
    expect(localCod({ ...base, currency: "CZK", codAmount: "2185.10" }, "CZK")).toEqual({
      amount: "2185",
      currency: "CZK",
    });
    expect(localCod(base, "RON")).toBeNull(); // EUR order to a RON country without a stored local amount
    expect(localCod({ ...base, codLocalAmount: "632.00", codLocalCurrency: "RON" }, "RON")).toEqual({
      amount: "632.00",
      currency: "RON",
    });
    expect(localCod(base, null)).toBeNull(); // no country setting and nothing stored
  });

  it("an EUR order to an EUR country with no stored local amount is queued with its COD (owner report)", async () => {
    await g.db.countrySetting.upsert({
      where: { accountId_country: { accountId: g.accountId, country: "BG" } },
      create: { accountId: g.accountId, country: "BG", currency: "EUR" },
      update: { currency: "EUR" },
    });
    try {
      const { order, product } = await euTestOrder(g, { number: "#1777" });
      await g.db.order.update({
        where: { id: order.id },
        data: { codLocalAmount: null, codLocalCurrency: null },
      });
      await mapProduct(product.id, `ref-${product.sku}`);
      const q = await queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id });
      expect(q.status).toBe("queued");
    } finally {
      await g.db.countrySetting.deleteMany({ where: { country: "BG" } });
    }
  });

  it("Speedy office (BG): recognised from the address → recipient.officeId; unmatched → blocked, never an address", async () => {
    await g.db.countrySetting.upsert({
      where: { accountId_country: { accountId: g.accountId, country: "BG" } },
      create: { accountId: g.accountId, country: "BG", currency: "EUR" },
      update: { currency: "EUR" },
    });
    const courierId = 7701;
    const now = new Date();
    await g.db.eushipmentsOffice.createMany({
      data: [
        { officeId: 99275, courierOfficeId: 275, name: "ПЛЕВЕН - САН СТЕФАНО (УЛ.)" },
        { officeId: 99247, courierOfficeId: 247, name: "ПЛЕВЕН - ХАДЖИ ДИМИТЪР (УЛ.)" },
      ].map((o) => ({
        ...o,
        accountId: g.accountId,
        connectionId: g.connection.id,
        courierId,
        syncedAt: now,
      })),
    });
    try {
      const { order, product } = await euTestOrder(g, { number: "#1888" });
      await mapProduct(product.id, `ref-${product.sku}`);
      const office =
        "Office Speedy [275] ПЛЕВЕН - САН СТЕФАНО (УЛ.): ул. Сан Стефано No 35, Плевен, 5800, BG";
      await g.db.order.update({
        where: { id: order.id },
        data: {
          shippingAddress: {
            ...(order.shippingAddress as object),
            address1: office,
            address2: null,
            city: "Плевен",
            zip: "5800",
          },
        },
      });
      const body = (o = order.id) =>
        previewEuOrderPayload(g.accountId, { orderId: o, connectionId: g.connection.id, courierId });
      expect((await body())?.recipient).toMatchObject({ officeId: 99275, streetName: null });
      expect(
        (
          await previewEuOrderFindings(g.accountId, {
            orderId: order.id,
            connectionId: g.connection.id,
            courierId,
          })
        ).map((f) => f.code),
      ).not.toContain("office_unresolved");
      // An office the list does not have: blocked (never sent as an address).
      await g.db.order.update({
        where: { id: order.id },
        data: {
          shippingAddress: {
            ...(order.shippingAddress as object),
            address1: office.replace("275", "999").replace("САН СТЕФАНО", "НЯМА ТАКЪВ"),
          },
        },
      });
      expect(
        (
          await previewEuOrderFindings(g.accountId, {
            orderId: order.id,
            connectionId: g.connection.id,
            courierId,
          })
        ).find((f) => f.code === "office_unresolved")?.severity,
      ).toBe("block");
      // A person picks the office; or chooses "До адрес".
      await g.db.order.update({
        where: { id: order.id },
        data: { deliveryOffice: { mode: "office", officeId: 99247, name: "ПЛЕВЕН - ХАДЖИ ДИМИТЪР (УЛ.)" } },
      });
      expect((await body())?.recipient).toMatchObject({ officeId: 99247 });
      // "До адрес" while the address is still the office line: blocked (the street would read as an office).
      await g.db.order.update({ where: { id: order.id }, data: { deliveryOffice: { mode: "address" } } });
      expect(
        (
          await previewEuOrderFindings(g.accountId, {
            orderId: order.id,
            connectionId: g.connection.id,
            courierId,
          })
        ).find((f) => f.code === "office_address_as_street")?.severity,
      ).toBe("block");
      // Another country: unchanged, even with an office-looking address.
      const { order: ro } = await euTestOrder(g, { number: "#1889", country: "RO" });
      await g.db.order.update({
        where: { id: ro.id },
        data: { shippingAddress: { ...(ro.shippingAddress as object), address1: office } },
      });
      expect((await body(ro.id))?.recipient).toMatchObject({ officeId: null, streetName: office });
    } finally {
      await g.db.eushipmentsOffice.deleteMany({ where: { courierId } });
      await g.db.countrySetting.deleteMany({ where: { country: "BG" } });
    }
  });

  it("reship reference: re-queue keeps it, a live shipment keeps it (duplicate refused), after a cancel -2, -3", async () => {
    const db = (rows: { externalId: string; status: string }[]): ReshipDb => {
      function findMany(args: { select: { externalId: true; status: true } }): Promise<typeof rows>;
      function findMany(args: {
        select: { vendorReference: true };
      }): Promise<{ vendorReference: string | null }[]>;
      async function findMany(args: {
        select: object;
      }): Promise<typeof rows | { vendorReference: string | null }[]> {
        return "vendorReference" in args.select ? [] : rows;
      }
      return { fulfillment: { findMany } };
    };
    expect(await reshipReference(db([]), "c", "o", "1-TST2849")).toBe("1-TST2849");
    expect(
      await reshipReference(
        db([{ externalId: "1-TST2849", status: "SUBMIT_FAILED" }]),
        "c",
        "o",
        "1-TST2849",
      ),
    ).toBe("1-TST2849");
    expect(
      await reshipReference(db([{ externalId: "1-TST2849", status: "ACCEPTED" }]), "c", "o", "1-TST2849"),
    ).toBe("1-TST2849");
    expect(
      await reshipReference(db([{ externalId: "1-TST2849", status: "CANCELLED" }]), "c", "o", "1-TST2849"),
    ).toBe("1-TST2849-2");
    expect(
      await reshipReference(
        db([
          { externalId: "1-TST2849", status: "CANCELLED" },
          { externalId: "1-TST2849-2", status: "CANCELLED" },
        ]),
        "c",
        "o",
        "1-TST2849",
      ),
    ).toBe("1-TST2849-3");
  });

  it("reship reference: a warehouse reference of another shipment („Номер в склада“) counts as used", async () => {
    function findMany(args: {
      select: { externalId: true; status: true };
    }): Promise<{ externalId: string; status: string }[]>;
    function findMany(args: {
      select: { vendorReference: true };
    }): Promise<{ vendorReference: string | null }[]>;
    async function findMany(args: { select: object }) {
      return "vendorReference" in args.select
        ? [{ vendorReference: "1-TST2849-2" }, { vendorReference: null }]
        : [{ externalId: "1-TST2849", status: "CANCELLED" }];
    }
    const db: ReshipDb = { fulfillment: { findMany } };
    expect(await reshipReference(db, "c", "o", "1-TST2849")).toBe("1-TST2849-3");
  });

  it("create: a reference that is another shipment's „Номер в склада“ is refused before sending", async () => {
    const { order, product } = await euTestOrder(g, { number: "#1950" });
    await mapProduct(product.id, `ref-${product.sku}`);
    const { order: renamedOrder } = await euTestOrder(g, { number: "#1951" });
    const renamed = await g.db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: renamedOrder.id,
        connectionId: g.connection.id,
        externalId: "TST-1951",
        vendorReference: "TST-1950",
        status: "ACCEPTED",
      },
    });
    const findings = await previewEuOrderFindings(g.accountId, {
      orderId: order.id,
      connectionId: g.connection.id,
    });
    const taken = findings.find((f) => f.code === "reference_taken");
    expect(taken?.severity).toBe("block");
    expect(taken?.message_en).toContain("TST-1951");
    await g.db.fulfillment.update({ where: { id: renamed.id }, data: { vendorReference: null } });
    expect(
      (await previewEuOrderFindings(g.accountId, { orderId: order.id, connectionId: g.connection.id })).map(
        (f) => f.code,
      ),
    ).not.toContain("reference_taken");
  });

  it("create: a cancelled shipment's warehouse reference is released and blocks nothing", async () => {
    const { order, product } = await euTestOrder(g, { number: "#1960" });
    await mapProduct(product.id, `ref-${product.sku}`);
    const { order: oldOrder } = await euTestOrder(g, { number: "#1961" });
    await g.db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: oldOrder.id,
        connectionId: g.connection.id,
        externalId: "TST-1961",
        vendorReference: "TST-1960",
        status: "CANCELLED",
      },
    });
    const findings = await previewEuOrderFindings(g.accountId, {
      orderId: order.id,
      connectionId: g.connection.id,
    });
    expect(findings.map((f) => f.code)).not.toContain("reference_taken");
    const q = await queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id });
    expect(q.status).toBe("queued");
  });

  it("create: a warehouse reference recorded after the preflight is caught under the lock before the insert", async () => {
    const { order, product } = await euTestOrder(g, { number: "#1965" });
    await mapProduct(product.id, `ref-${product.sku}`);
    const { order: otherOrder } = await euTestOrder(g, { number: "#1966" });
    const other = await g.db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: otherOrder.id,
        connectionId: g.connection.id,
        externalId: "TST-1966",
        status: "ACCEPTED",
      },
    });
    // A rename holds the connection's vendor-reference key and has not committed yet: the preflight cannot see it.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const rename = withAccountTransaction(g.accountId, async (tx, { lockKey }) => {
      await lockKey(`eushipments:vendor-reference:${g.connection.id}`);
      await tx.fulfillment.update({ where: { id: other.id }, data: { vendorReference: "TST-1965" } });
      locked();
      await held;
    });
    await isLocked;
    const create = queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id });
    await new Promise((r) => setTimeout(r, 1500)); // the preflight passes, run() waits for the key
    release();
    await rename;
    await expect(create).rejects.toMatchObject({ code: "reference_taken" });
    expect(await g.db.fulfillment.count({ where: { orderId: order.id } })).toBe(0);
  });

  it("create vs. recording the same warehouse reference elsewhere at the same moment: never both", async () => {
    for (let i = 0; i < 4; i++) {
      const { order, product } = await euTestOrder(g, { number: `#197${i}` });
      await mapProduct(product.id, `ref-${product.sku}`);
      const { order: otherOrder } = await euTestOrder(g, { number: `#198${i}` });
      const other = await g.db.fulfillment.create({
        data: {
          accountId: g.accountId,
          orderId: otherOrder.id,
          connectionId: g.connection.id,
          externalId: `TST-198${i}`,
          status: "ACCEPTED",
        },
      });
      const [created, renamed] = await Promise.allSettled([
        queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id }),
        setVendorReference(g.owner, other.id, `TST-197${i}`),
      ]);
      const queued = created.status === "fulfilled" && created.value.status === "queued";
      expect(queued && renamed.status === "fulfilled").toBe(false);
      expect(queued || renamed.status === "fulfilled").toBe(true);
      if (created.status === "rejected") expect(created.reason).toMatchObject({ code: "reference_taken" });
      if (renamed.status === "rejected") expect(renamed.reason).toMatchObject({ code: "reference_taken" });
    }
  });

  it("'not found' (even twice, for a shipment that existed) never cancels: a task for a person", async () => {
    const { order } = await euTestOrder(g, { number: "#1881" });
    await g.db.order.update({ where: { id: order.id }, data: { status: "ACCEPTED" } });
    const f = await g.db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: order.id,
        connectionId: g.connection.id,
        externalId: "TST-1881",
        status: "ACCEPTED",
        rawStatus: "Information received",
        submittedAt: new Date(Date.now() - 2 * 3600_000),
      },
    });
    await g.db.fulfillmentEvent.create({
      data: {
        accountId: g.accountId,
        fulfillmentId: f.id,
        occurredAt: new Date(),
        source: "eushipments",
        rawStatus: "Information received",
        status: "ACCEPTED",
      },
    });
    const { pollEuOrders } = await import("./read");
    const v = vendor({}); // orders-history answers the documented "not found" item by default
    await pollEuOrders(g.accountId, g.connection.id, { clientOptions: v.clientOptions });
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).status).toBe("ACCEPTED");
    await pollEuOrders(g.accountId, g.connection.id, { clientOptions: v.clientOptions });
    // Owner report 2026-11-12: orders-history may not list an order still in "Information received".
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).status).toBe("ACCEPTED");
    expect((await g.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("ACCEPTED");
    expect(
      await g.db.alert.count({ where: { kind: "eushipments_cancelled_at_vendor", entityId: f.id } }),
    ).toBe(0);
    expect(await g.db.alert.count({ where: { kind: "eushipments_not_found", entityId: f.id } })).toBe(1);
  });

  it("a confirmed create with no history yet ('not found' twice, sent > 30 min ago) stays; a shipment given up earlier comes back when listed", async () => {
    const mk = async (n: string, ago: number) => {
      const { order } = await euTestOrder(g, { number: `#${n}` });
      await g.db.order.update({ where: { id: order.id }, data: { status: "ACCEPTED" } });
      const f = await g.db.fulfillment.create({
        data: {
          accountId: g.accountId,
          orderId: order.id,
          connectionId: g.connection.id,
          externalId: `TST-${n}`,
          status: "ACCEPTED",
          vendorOrderId: `v-${n}`,
          submittedAt: new Date(Date.now() - ago),
        },
      });
      return { order, f };
    };
    const old = await mk("1882", 2 * 3600_000);
    const fresh = await mk("1883", 60_000);
    const { pollEuOrders } = await import("./read");
    const v = vendor({});
    await pollEuOrders(g.accountId, g.connection.id, { clientOptions: v.clientOptions });
    await pollEuOrders(g.accountId, g.connection.id, { clientOptions: v.clientOptions });
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: old.f.id } })).status).toBe("ACCEPTED");
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: fresh.f.id } })).status).toBe("ACCEPTED");

    // Given up by the older code (cancelled, order blocked, tasks open): listed again → active again, tasks closed.
    const gone = await mk("1884", 2 * 3600_000);
    await g.db.fulfillment.update({
      where: { id: gone.f.id },
      data: { status: "CANCELLED", rawStatus: "not found at euShipments" },
    });
    await g.db.order.update({ where: { id: gone.order.id }, data: { status: "BLOCKED" } });
    const blockedByNotFound = (orderId: string) =>
      g.db.orderEvent.create({
        data: {
          accountId: g.accountId,
          orderId,
          fromStatus: "ACCEPTED",
          toStatus: "BLOCKED",
          cause: "vendor",
          actorType: "system",
          source: "eushipments.not_found",
        },
      });
    await blockedByNotFound(gone.order.id);
    // Shopify: fulfilled before (flagged orphaned) + a tracking row refused as "cancelled".
    const wb = (kind: "FULFIL" | "TRACKING", status: "SENT" | "REFUSED", lastError: string) =>
      g.db.shopifyWriteBack.create({
        data: {
          accountId: g.accountId,
          storeId: g.store.id,
          orderId: gone.order.id,
          fulfillmentId: gone.f.id,
          kind,
          value: kind === "TRACKING" ? "T1" : "",
          status,
          lastError,
          attempts: 3,
        },
      });
    const fulfil = await wb("FULFIL", "SENT", "shipment_cancelled_after_fulfil");
    const tracking = await wb("TRACKING", "REFUSED", "shipment_cancelled");
    await g.db.alert.create({
      data: {
        accountId: g.accountId,
        kind: "shopify_writeback_orphaned",
        severity: "WARNING",
        isTask: true,
        title: "o",
        entityType: "Order",
        entityId: gone.order.id,
      },
    });
    await g.db.alert.create({
      data: {
        accountId: g.accountId,
        kind: "eushipments_cancelled_at_vendor",
        severity: "CRITICAL",
        isTask: true,
        title:
          "euShipments: пратка TST-1884 вече не съществува в кабинета — изпратете поръчката отново или я откажете в Shopify",
        entityType: "Fulfillment",
        entityId: gone.f.id,
      },
    });
    // Still not listed: nothing changes, no new task.
    await pollEuOrders(g.accountId, g.connection.id, { clientOptions: v.clientOptions });
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: gone.f.id } })).status).toBe("CANCELLED");
    expect(await g.db.alert.count({ where: { kind: "eushipments_not_found", entityId: gone.f.id } })).toBe(0);
    // Its old "send it again" task is retitled.
    expect(
      (
        await g.db.alert.findFirstOrThrow({
          where: { kind: "eushipments_cancelled_at_vendor", entityId: gone.f.id },
        })
      ).title,
    ).toMatch(/НЕ изпращайте отново/);
    const listed = vendor({
      "/fulfilment/orders-history": (_p, body) =>
        json(
          ((body as { orders: { refNum: string }[] }).orders ?? []).map((o) =>
            o.refNum === "TST-1884" ? found("TST-1884", "Information received") : notFound(o.refNum),
          ),
        ),
    });
    await pollEuOrders(g.accountId, g.connection.id, { clientOptions: listed.clientOptions });
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: gone.f.id } })).status).toBe("ACCEPTED");
    expect((await g.db.order.findUniqueOrThrow({ where: { id: gone.order.id } })).status).toBe("ACCEPTED");
    expect(
      await g.db.alert.count({
        where: { kind: "eushipments_cancelled_at_vendor", entityId: gone.f.id, status: { not: "RESOLVED" } },
      }),
    ).toBe(0);
    expect(
      await g.db.alert.count({
        where: { kind: "shopify_writeback_orphaned", entityId: gone.order.id, status: "OPEN" },
      }),
    ).toBe(0);
    expect(await g.db.shopifyWriteBack.findUniqueOrThrow({ where: { id: fulfil.id } })).toMatchObject({
      status: "SENT",
      lastError: null,
    });
    expect(await g.db.shopifyWriteBack.findUniqueOrThrow({ where: { id: tracking.id } })).toMatchObject({
      status: "PENDING",
      attempts: 0,
      lastError: null,
    });
    // A given-up shipment whose order a person already restarted is left alone — with a task (it may ship twice).
    const acted = await mk("1885", 2 * 3600_000);
    await g.db.fulfillment.update({
      where: { id: acted.f.id },
      data: { status: "CANCELLED", rawStatus: "not found at euShipments" },
    });
    await g.db.order.update({ where: { id: acted.order.id }, data: { status: "IMPORTED" } });
    const listed2 = vendor({
      "/fulfilment/orders-history": (_p, body) =>
        json(
          ((body as { orders: { refNum: string }[] }).orders ?? []).map((o) =>
            o.refNum === "TST-1885" ? found("TST-1885", "Information received") : notFound(o.refNum),
          ),
        ),
    });
    await pollEuOrders(g.accountId, g.connection.id, { clientOptions: listed2.clientOptions });
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: acted.f.id } })).status).toBe(
      "CANCELLED",
    );
    expect((await g.db.order.findUniqueOrThrow({ where: { id: acted.order.id } })).status).toBe("IMPORTED");
    const live = () =>
      g.db.alert.count({
        where: { kind: "eushipments_gone_shipment_live", entityId: acted.f.id, severity: "CRITICAL" },
      });
    expect(await live()).toBe(1);
    await pollEuOrders(g.accountId, g.connection.id, { clientOptions: listed2.clientOptions });
    expect(await live()).toBe(1); // polling stopped: once
    // While that task is open the order is not sent again — to any warehouse, under any reference.
    const { validateOrder } = await import("@/server/checks/validate");
    const blocked = async () =>
      (await validateOrder(g.accountId, acted.order.id, { persist: false })).findings.some(
        (x) => x.code === "order.previous_shipment_unconfirmed" && x.severity === "hard",
      );
    expect(await blocked()).toBe(true);
    await g.db.alert.updateMany({
      where: { entityId: acted.f.id, kind: "eushipments_gone_shipment_live" },
      data: { status: "RESOLVED", resolvedAt: new Date() },
    });
    expect(await blocked()).toBe(false); // a person checked the cabinet and closed it

    // Blocked by "not found" but then something else happened to the order (latest event): left alone too.
    const later = await mk("1886", 2 * 3600_000);
    await g.db.fulfillment.update({
      where: { id: later.f.id },
      data: { status: "CANCELLED", rawStatus: "not found at euShipments" },
    });
    await g.db.order.update({ where: { id: later.order.id }, data: { status: "BLOCKED" } });
    await blockedByNotFound(later.order.id);
    await new Promise((r) => setTimeout(r, 5));
    await g.db.orderEvent.create({
      data: {
        accountId: g.accountId,
        orderId: later.order.id,
        fromStatus: "BLOCKED",
        toStatus: "BLOCKED",
        cause: "manual",
        actorType: "user",
        source: "override",
      },
    });
    const listed3 = vendor({
      "/fulfilment/orders-history": (_p, body) =>
        json(
          ((body as { orders: { refNum: string }[] }).orders ?? []).map((o) =>
            o.refNum === "TST-1886" ? found("TST-1886", "Information received") : notFound(o.refNum),
          ),
        ),
    });
    await pollEuOrders(g.accountId, g.connection.id, { clientOptions: listed3.clientOptions });
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: later.f.id } })).status).toBe(
      "CANCELLED",
    );
    expect(
      await g.db.alert.count({ where: { kind: "eushipments_gone_shipment_live", entityId: later.f.id } }),
    ).toBe(1);
  });

  it("a given-up shipment is not taken back while another shipment of the order is active, nor when listed as Deleted", async () => {
    const { pollEuOrders } = await import("./read");
    const mkGone = async (n: string) => {
      const { order } = await euTestOrder(g, { number: `#${n}` });
      await g.db.order.update({ where: { id: order.id }, data: { status: "BLOCKED" } });
      await g.db.orderEvent.create({
        data: {
          accountId: g.accountId,
          orderId: order.id,
          fromStatus: "ACCEPTED",
          toStatus: "BLOCKED",
          cause: "vendor",
          actorType: "system",
          source: "eushipments.not_found",
        },
      });
      const f = await g.db.fulfillment.create({
        data: {
          accountId: g.accountId,
          orderId: order.id,
          connectionId: g.connection.id,
          externalId: `TST-${n}`,
          status: "CANCELLED",
          rawStatus: "not found at euShipments",
        },
      });
      return { order, f };
    };
    const busy = await mkGone("1888");
    await g.db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: busy.order.id,
        connectionId: g.connection.id,
        externalId: "TST-1888-2",
        status: "QUEUED",
      },
    });
    const deleted = await mkGone("1889");
    await g.db.alert.create({
      data: {
        accountId: g.accountId,
        kind: "eushipments_delete_unconfirmed",
        severity: "CRITICAL",
        isTask: true,
        title: "check",
        entityType: "Fulfillment",
        entityId: deleted.f.id,
      },
    });
    const v = vendor({
      "/fulfilment/orders-history": (_p, body) =>
        json(
          ((body as { orders: { refNum: string }[] }).orders ?? []).map((o) =>
            o.refNum === "TST-1888"
              ? found("TST-1888", "Information received")
              : o.refNum === "TST-1889"
                ? found("TST-1889", "Deleted")
                : notFound(o.refNum),
          ),
        ),
    });
    await pollEuOrders(g.accountId, g.connection.id, { clientOptions: v.clientOptions });
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: busy.f.id } })).status).toBe("CANCELLED");
    expect(
      await g.db.alert.count({ where: { kind: "eushipments_gone_shipment_live", entityId: busy.f.id } }),
    ).toBe(1);
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: deleted.f.id } })).status).toBe(
      "CANCELLED",
    );
    // Proven deleted: its task closed by itself.
    expect(await g.db.alert.count({ where: { entityId: deleted.f.id, status: { not: "RESOLVED" } } })).toBe(
      0,
    );
    expect(
      (await g.db.eushipmentsTracking.findUniqueOrThrow({ where: { fulfillmentId: deleted.f.id } }))
        .stopPolling,
    ).toBe(true);
  });

  it("a CRM delete with a lost answer + 'not found' twice = its confirmation; listed live later → a task", async () => {
    const { order } = await euTestOrder(g, { number: "#1887" });
    await g.db.order.update({ where: { id: order.id }, data: { status: "ACCEPTED" } });
    const f = await g.db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: order.id,
        connectionId: g.connection.id,
        externalId: "TST-1887",
        status: "ACCEPTED",
        vendorOrderId: "v-1887",
      },
    });
    await g.db.outboundRequest.create({
      data: {
        accountId: g.accountId,
        connectionId: g.connection.id,
        operation: "eushipments.deleteOrder",
        idempotencyKey: `del-1887-${Date.now()}`,
        payload: {},
        status: "UNCERTAIN",
        fulfillmentId: f.id,
      },
    });
    const { pollEuOrders } = await import("./read");
    const absent = vendor({});
    await pollEuOrders(g.accountId, g.connection.id, { clientOptions: absent.clientOptions });
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).status).toBe("ACCEPTED");
    await pollEuOrders(g.accountId, g.connection.id, { clientOptions: absent.clientOptions });
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).status).toBe("CANCELLED");
    expect((await g.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("BLOCKED");
    expect(
      await g.db.alert.count({
        where: { kind: "eushipments_delete_unconfirmed", entityId: f.id, status: "OPEN" },
      }),
    ).toBe(1);
    const listed = vendor({
      "/fulfilment/orders-history": (_p, body) =>
        json(
          ((body as { orders: { refNum: string }[] }).orders ?? []).map((o) =>
            o.refNum === "TST-1887" ? found("TST-1887", "Information received") : notFound(o.refNum),
          ),
        ),
    });
    await pollEuOrders(g.accountId, g.connection.id, { clientOptions: listed.clientOptions });
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).status).toBe("CANCELLED");
    expect(
      await g.db.alert.count({ where: { kind: "eushipments_gone_shipment_live", entityId: f.id } }),
    ).toBe(1);
  });

  it("a shipment deleted in the euShipments cabinet (no CRM delete) blocks the order with one task", async () => {
    const { order } = await euTestOrder(g, { number: "#1880" });
    await g.db.order.update({ where: { id: order.id }, data: { status: "ACCEPTED" } });
    const f = await g.db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: order.id,
        connectionId: g.connection.id,
        externalId: "TST-1880",
        status: "ACCEPTED",
        rawStatus: "Information received",
        submittedAt: new Date(),
      },
    });
    const { pollEuOrders } = await import("./read");
    const v = vendor({ "/fulfilment/orders-history": () => json([found("TST-1880", "Deleted")]) });
    await pollEuOrders(g.accountId, g.connection.id, { clientOptions: v.clientOptions });
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).status).toBe("CANCELLED");
    expect((await g.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("BLOCKED");
    expect(
      await g.db.alert.count({
        where: { kind: "eushipments_cancelled_at_vendor", entityId: f.id, isTask: true },
      }),
    ).toBe(1);
  });

  it("blocks an order whose product has no euShipments mapping; nothing is queued", async () => {
    const { order } = await euTestOrder(g, { number: "#900" });
    const r = await queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id });
    expect(r.status).toBe("blocked");
    expect(r.findings.map((f) => f.code)).toContain("product_not_mapped");
    expect(await g.db.fulfillment.count({ where: { orderId: order.id } })).toBe(0);
    expect(await g.db.outboundRequest.count({ where: { idempotencyKey: "order:TST-900" } })).toBe(0);
  });

  it("the pipeline gates queueing: only APPROVED / SUBMIT_FAILED orders, nothing written otherwise", async () => {
    const statuses = ["CANCELLED", "ON_HOLD", "NEEDS_REVIEW", "CHECKING", "READY", "IMPORTED"] as const;
    for (const [i, status] of statuses.entries()) {
      const { order, product } = await euTestOrder(g, { number: `#95${i}` });
      await mapProduct(product.id, `ref-${product.sku}`);
      await g.db.order.update({ where: { id: order.id }, data: { status } });
      await expect(
        queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id }),
        status,
      ).rejects.toMatchObject({ code: "transition_not_allowed" });
      expect(await g.db.fulfillment.count({ where: { orderId: order.id } }), status).toBe(0);
      expect(
        await g.db.outboundRequest.count({ where: { fulfillment: { orderId: order.id } } }),
        status,
      ).toBe(0);
      expect((await g.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(status);
    }
  });

  it("warnings need an acknowledgement before queueing", async () => {
    const { order, product } = await euTestOrder(g, { number: "#901" });
    await mapProduct(product.id, `ref-${product.sku}`);
    await g.db.order.update({
      where: { id: order.id },
      data: {
        shippingAddress: {
          name: "Test Buyer",
          address1: "Example Street",
          city: "Sofia",
          zip: "1000",
          countryCode: "BG",
        },
      },
    });
    const r = await queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id });
    expect(r).toMatchObject({
      status: "needs_ack",
      findings: [expect.objectContaining({ code: "street_without_number" })],
    });
    const ok = await queueEuOrder(g.owner, {
      orderId: order.id,
      connectionId: g.connection.id,
      acknowledged: ["street_without_number"],
    });
    expect(ok.status).toBe("queued");
  });

  it("queues once, sends once, stores the vendor orderId and attaches the invoice right after", async () => {
    const { order, product } = await euTestOrder(g, { number: "#1001" });
    await mapProduct(product.id, `ref-${product.sku}`);
    const q = await queueEuOrder(g.owner, {
      orderId: order.id,
      connectionId: g.connection.id,
      invoicePdfBase64: PDF,
    });
    expect(q.status).toBe("queued");
    if (q.status !== "queued") return;
    expect(q.referenceNumber).toBe("TST-1001");
    await expect(queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id })).rejects.toThrow(
      DomainError,
    );
    expect((await g.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("QUEUED");

    const v = vendor({
      "/fulfilment/create-order": () => json(R.createOrderOk),
      "/fulfilment/attach-pdf-files": () => json(R.attachPdfOk),
    });
    expect(await processOutbound(q.requestId, v.resolve)).toBe("SENT");
    // orders-history by our reference first (referenceNumber is not unique at the vendor), then the create.
    expect(v.calls.map((c) => c.path)).toEqual(["/fulfilment/orders-history", "/fulfilment/create-order"]);
    const sent = v.sent("/fulfilment/create-order")!;
    expect(sent).toMatchObject({
      testMode: false,
      senderId: 333,
      recipient: { phoneNumber: "0888123456", countryIsoCode: "BG" },
      awb: { referenceNumber: "TST-1001", bankRepayment: 40 },
      products: [{ refNumber: `ref-${product.sku}`, qty: 2, price: 20 }],
    });
    expect(JSON.stringify(sent)).not.toContain("invoicePdfBase64"); // our ctx never goes to the vendor
    const f = await g.db.fulfillment.findUniqueOrThrow({ where: { id: q.fulfillmentId } });
    expect(f).toMatchObject({ status: "ACCEPTED", vendorOrderId: "745770" });
    expect((await g.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("ACCEPTED");

    const attach = await g.db.outboundRequest.findFirstOrThrow({
      where: { idempotencyKey: "attach-pdf:TST-1001" },
    });
    expect(attach.operation).toBe(EU_OPS.attachPdf);
    expect(await processOutbound(attach.id, v.resolve)).toBe("SENT");
    expect(v.sent("/fulfilment/attach-pdf-files")).toMatchObject({
      testMode: false,
      referenceNumber: "TST-1001",
      files: [{ base64Attached: PDF }],
    });
    expect(v.count("/fulfilment/create-order")).toBe(1);
  });

  it("duplicate-submit: a timed-out create-order is read back by reference, never sent twice", async () => {
    const { order, product } = await euTestOrder(g, { number: "#1002" });
    await mapProduct(product.id, `ref-${product.sku}`);
    const q = await queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id });
    if (q.status !== "queued") throw new Error("not queued");
    let sentOnce = false;
    const v = vendor({
      "/fulfilment/create-order": () => {
        sentOnce = true;
        return timeout(); // the vendor may have created it
      },
      "/fulfilment/orders-history": (_p, b) => {
        const ref = (b!.orders as { refNum: string }[])[0]!.refNum;
        return json([sentOnce ? found(ref) : notFound(ref)]);
      },
    });
    expect(await processOutbound(q.requestId, v.resolve)).toBe("SENT");
    expect(await processOutbound(q.requestId, v.resolve)).toBe("skipped");
    expect(v.count("/fulfilment/create-order")).toBe(1);
    expect(v.sent("/fulfilment/orders-history", 1)).toEqual({
      testMode: false,
      orders: [{ refNum: "TST-1002" }],
    });
    const f = await g.db.fulfillment.findUniqueOrThrow({ where: { id: q.fulfillmentId } });
    expect(f.status).toBe("ACCEPTED");
    expect((await request(q.requestId)).lastError).toMatch(/recovered by read-back/);
  });

  it("an unclear send + 'Not found order' is UNCERTAIN, never re-sent (orders-history may not list a new order)", async () => {
    const { order, product } = await euTestOrder(g, { number: "#1003" });
    await mapProduct(product.id, `ref-${product.sku}`);
    const q = await queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id });
    if (q.status !== "queued") throw new Error("not queued");
    let first = true;
    const v = vendor({
      "/fulfilment/create-order": () => {
        if (first) {
          first = false;
          return json({ error: "Service Unavailable" }, 503);
        }
        return json(R.createOrderOk);
      },
      "/fulfilment/orders-history": (_p, b) =>
        json([notFound((b!.orders as { refNum: string }[])[0]!.refNum)]),
    });
    const now = new Date();
    // Owner report 2026-11-12: an order in "Information received" was answered "not found" — so not proof.
    expect(await processOutbound(q.requestId, v.resolve, now)).toBe("UNCERTAIN");
    expect(await processOutbound(q.requestId, v.resolve, new Date(now.getTime() + 3600_000))).toBe("skipped");
    expect(v.count("/fulfilment/create-order")).toBe(1);

    // Any other per-item error inside HTTP 200 is NOT "not found": UNCERTAIN, no resend.
    const o2 = await euTestOrder(g, { number: "#1004" });
    await mapProduct(o2.product.id, `ref-${o2.product.sku}`);
    const q2 = await queueEuOrder(g.owner, { orderId: o2.order.id, connectionId: g.connection.id });
    if (q2.status !== "queued") throw new Error("not queued");
    let created2 = false;
    const v2 = vendor({
      "/fulfilment/create-order": () => {
        created2 = true;
        return timeout();
      },
      "/fulfilment/orders-history": () =>
        created2
          ? json([{ refNum: "TST-1004", error: "Temporary problem", errorCode: 500, statusesHistory: [] }])
          : json([notFound("TST-1004")]),
    });
    expect(await processOutbound(q2.requestId, v2.resolve)).toBe("UNCERTAIN");
    expect(v2.count("/fulfilment/create-order")).toBe(1);
  });

  it("a definite rejection marks the shipment SUBMIT_FAILED with a task; a re-queue re-arms the same key", async () => {
    const { order, product } = await euTestOrder(g, { number: "#1005" });
    await mapProduct(product.id, `ref-${product.sku}`);
    const q = await queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id });
    if (q.status !== "queued") throw new Error("not queued");
    const v = vendor({ "/fulfilment/create-order": () => json({ error: "Wrong params.", code: 422 }, 422) });
    expect(await processOutbound(q.requestId, v.resolve)).toBe("FAILED");
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: q.fulfillmentId } })).status).toBe(
      "SUBMIT_FAILED",
    );
    expect(
      await g.db.alert.count({ where: { kind: "eushipments_submit_failed", entityId: q.fulfillmentId } }),
    ).toBe(1);
    const again = await queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id });
    expect(again).toMatchObject({ status: "queued", fulfillmentId: q.fulfillmentId, requestId: q.requestId });
    expect((await request(q.requestId)).status).toBe("PENDING");
  });

  it("DRY_RUN sends create-order with testMode: true and changes nothing on our side", async () => {
    await setMode("DRY_RUN");
    try {
      const { order, product } = await euTestOrder(g, { number: "#1006" });
      await mapProduct(product.id, `ref-${product.sku}`);
      const q = await queueEuOrder(g.owner, {
        orderId: order.id,
        connectionId: g.connection.id,
        invoicePdfBase64: PDF,
      });
      if (q.status !== "queued") throw new Error("not queued");
      const v = vendor({
        "/fulfilment/create-order": () => json({ orderId: null, error: false, code: 200 }),
      });
      expect(await processOutbound(q.requestId, v.resolve)).toBe("DRY_RUN_RECORDED");
      expect(v.calls[0]!.body).toMatchObject({ testMode: true });
      expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: q.fulfillmentId } })).status).toBe(
        "QUEUED",
      );
      expect(await g.db.outboundRequest.count({ where: { idempotencyKey: "attach-pdf:TST-1006" } })).toBe(0);

      // After the OWNER raises the mode, the same order can be queued again and is sent exactly once.
      await setMode("LIVE");
      const again = await queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id });
      expect(again).toMatchObject({
        status: "queued",
        fulfillmentId: q.fulfillmentId,
        requestId: q.requestId,
      });
      const live = vendor({ "/fulfilment/create-order": () => json(R.createOrderOk) });
      expect(await processOutbound(q.requestId, live.resolve)).toBe("SENT");
      expect(await processOutbound(q.requestId, live.resolve)).toBe("skipped");
      expect(live.count("/fulfilment/create-order")).toBe(1);
      expect(live.sent("/fulfilment/create-order")).toMatchObject({ testMode: false });
      expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: q.fulfillmentId } })).status).toBe(
        "ACCEPTED",
      );
      expect(await g.db.fulfillment.count({ where: { orderId: order.id } })).toBe(1);
      expect(await g.db.outboundRequest.count({ where: { idempotencyKey: "order:TST-1006" } })).toBe(1);
      await setMode("DRY_RUN");

      // Operations without a validate-only mode are only recorded in DRY_RUN.
      const p = await queueEuProduct(g.owner, { connectionId: g.connection.id, productId: product.id });
      const v2 = vendor({});
      expect(await processOutbound(p.request.id, v2.resolve)).toBe("DRY_RUN_RECORDED");
      expect(v2.calls).toHaveLength(0);
    } finally {
      await setMode("LIVE");
    }
  });

  it("READ_ONLY refuses every write without calling the vendor", async () => {
    await setMode("READ_ONLY");
    try {
      const { product } = await euTestOrder(g, { number: "#1007" });
      const p = await queueEuProduct(g.owner, { connectionId: g.connection.id, productId: product.id });
      const v = vendor({});
      expect(await processOutbound(p.request.id, v.resolve)).toBe("REFUSED");
      expect(v.calls).toHaveLength(0);
    } finally {
      await setMode("LIVE");
    }
  });

  it("product: barcode collision → operator task, re-queue with an internal barcode, then mapped", async () => {
    const { product } = await euTestOrder(g, { number: "#1100" });
    const p = await queueEuProduct(g.owner, { connectionId: g.connection.id, productId: product.id });
    const v = vendor({ "/fulfilment/create-product": () => json(R.createProductBarcodeTaken, 422) });
    expect(await processOutbound(p.request.id, v.resolve)).toBe("FAILED");
    expect(v.calls[0]!.body).toMatchObject({
      testMode: false,
      companyId: 333,
      product: {
        barcode: "0000000000017",
        refNumber: product.sku,
        length: 10,
        width: 6,
        height: 15,
        weight: 0.4,
      },
    });
    const task = await g.db.alert.findFirstOrThrow({
      where: { kind: "eushipments_barcode_collision", entityId: product.id },
    });
    expect(task).toMatchObject({ isTask: true, status: "OPEN" });

    const again = await queueEuProduct(g.owner, {
      connectionId: g.connection.id,
      productId: product.id,
      barcode: product.sku,
    });
    expect(again.request.id).toBe(p.request.id); // same deterministic key, re-armed
    const v2 = vendor({ "/fulfilment/create-product": () => json(R.createProductOk, 201) });
    expect(await processOutbound(p.request.id, v2.resolve)).toBe("SENT");
    expect((v2.calls[0]!.body as { product: { barcode: string } }).product.barcode).toBe(product.sku);
    const vp = await g.db.vendorProduct.findFirstOrThrow({ where: { productId: product.id } });
    expect(vp).toMatchObject({ vendorId: product.sku, vendorCode: "85", vendorEan: null });
    expect((await g.db.alert.findUniqueOrThrow({ where: { id: task.id } })).status).toBe("RESOLVED");
  });

  it("product: a timed-out create is read back via get-products by refNumber", async () => {
    const { product } = await euTestOrder(g, { number: "#1101" });
    await g.db.product.update({ where: { id: product.id }, data: { sku: "ref-test-54202" } });
    const p = await queueEuProduct(g.owner, { connectionId: g.connection.id, productId: product.id });
    const products = (await import("@/integrations/eushipments/__fixtures__/get-products.json")).default;
    const v = vendor({
      "/fulfilment/create-product": timeout,
      "/fulfilment/get-products": () => json(products),
    });
    expect(await processOutbound(p.request.id, v.resolve)).toBe("SENT");
    expect(v.count("/fulfilment/create-product")).toBe(1);
    expect(
      await g.db.vendorProduct.count({ where: { productId: product.id, vendorId: "ref-test-54202" } }),
    ).toBe(1);
  });

  it("product creation needs all four dimensions", async () => {
    const { product } = await euTestOrder(g, { number: "#1102" });
    await g.db.product.update({ where: { id: product.id }, data: { heightMm: null } });
    await expect(
      queueEuProduct(g.owner, { connectionId: g.connection.id, productId: product.id }),
    ).rejects.toMatchObject({
      code: "missing_dimensions",
    });
  });

  it("booking request: a timeout is UNCERTAIN + operator task, never retried", async () => {
    const { product } = await euTestOrder(g, { number: "#1200" });
    await mapProduct(product.id, `ref-${product.sku}`);
    const b = await queueEuBooking(g.owner, {
      connectionId: g.connection.id,
      warehouseId: 1,
      documentNumber: "INB-2026-0001",
      lines: [{ productId: product.id, quantity: 10 }],
    });
    await expect(
      queueEuBooking(g.owner, {
        connectionId: g.connection.id,
        warehouseId: 1,
        documentNumber: "INB-2026-0001",
        lines: [{ productId: product.id, quantity: 10 }],
      }),
    ).rejects.toMatchObject({ code: "duplicate_reference" });
    const v = vendor({ "/fulfilment/create-request": timeout });
    expect(await processOutbound(b.request.id, v.resolve)).toBe("UNCERTAIN");
    expect(await processOutbound(b.request.id, v.resolve, new Date(Date.now() + 86400_000))).toBe("skipped");
    expect(v.count("/fulfilment/create-request")).toBe(1);
    expect(v.calls[0]!.body).toMatchObject({
      testMode: false,
      companyId: 333,
      warehouseId: 1,
      clientReference: "INB-2026-0001",
      products: [{ refNumber: `ref-${product.sku}`, quantity: 10 }],
    });
    expect((await g.db.inboundShipment.findUniqueOrThrow({ where: { id: b.inbound.id } })).status).toBe(
      "UNCERTAIN",
    );
    expect(
      await g.db.alert.count({ where: { kind: "outbox_uncertain", entityId: b.request.id, isTask: true } }),
    ).toBe(1);
  });

  it("booking request: success stores the requestId", async () => {
    const { product } = await euTestOrder(g, { number: "#1201" });
    await mapProduct(product.id, `ref-${product.sku}`);
    const b = await queueEuBooking(g.owner, {
      connectionId: g.connection.id,
      warehouseId: 1,
      documentNumber: "INB-2026-0002",
      lines: [{ productId: product.id, quantity: 3 }],
    });
    const v = vendor({ "/fulfilment/create-request": () => json(R.createRequestOk, 201) });
    expect(await processOutbound(b.request.id, v.resolve)).toBe("SENT");
    expect(await g.db.inboundShipment.findUniqueOrThrow({ where: { id: b.inbound.id } })).toMatchObject({
      vendorId: "137",
      status: "CREATED",
    });
  });

  it("transfer: deterministic externalRef; an unknown outcome resends safely (409 = existing protocol)", async () => {
    const { product } = await euTestOrder(g, { number: "#1300" });
    await mapProduct(product.id, `ref-${product.sku}`);
    const t = await queueEuTransfer(g.owner, {
      connectionId: g.connection.id,
      requestKey: randomUUID(),
      sourceWarehouseId: 4,
      destinationWarehouseId: 7,
      lines: [{ productId: product.id, quantity: 1 }],
    });
    expect(t.transfer.externalRef).toBe(`CRM-TRF-${t.transfer.id}`);
    let n = 0;
    const v = vendor({
      "/fulfilment/create-transfer": () =>
        n++ === 0 ? json({ error: "Internal" }, 500) : json(R.transferDuplicate, 409),
    });
    expect(await processOutbound(t.request.id, v.resolve)).toBe("SENT");
    const bodies = v.calls.map((c) => c.body!.externalRef);
    expect(bodies).toEqual([t.transfer.externalRef, t.transfer.externalRef]);
    expect(await g.db.eushipmentsTransfer.findUniqueOrThrow({ where: { id: t.transfer.id } })).toMatchObject({
      status: "CREATED",
      protocolId: "98765",
    });
  });

  it("transfer in DRY_RUN is validated with testMode: true", async () => {
    await setMode("DRY_RUN");
    try {
      const { product } = await euTestOrder(g, { number: "#1301" });
      await mapProduct(product.id, `ref-${product.sku}`);
      const t = await queueEuTransfer(g.owner, {
        connectionId: g.connection.id,
        requestKey: randomUUID(),
        sourceWarehouseId: 4,
        protocolType: 3,
        lines: [{ productId: product.id, quantity: 1 }],
      });
      const v = vendor({ "/fulfilment/create-transfer": () => json(R.transferTestMode, 201) });
      expect(await processOutbound(t.request.id, v.resolve)).toBe("DRY_RUN_RECORDED");
      expect(v.calls[0]!.body).toMatchObject({ testMode: true, protocolType: 3 });
      expect(
        (await g.db.eushipmentsTransfer.findUniqueOrThrow({ where: { id: t.transfer.id } })).status,
      ).toBe("QUEUED");
    } finally {
      await setMode("LIVE");
    }
  });

  it("delete: only while still deletable; a timeout is read back via orders-history", async () => {
    const { order, product } = await euTestOrder(g, { number: "#1400" });
    await mapProduct(product.id, `ref-${product.sku}`);
    const f = await g.db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: order.id,
        connectionId: g.connection.id,
        externalId: "TST-1400",
        status: "PROCESSING",
        rawStatus: "Packed",
        submittedAt: new Date(),
      },
    });
    await expect(queueEuOrderDeletion(g.owner, f.id)).rejects.toMatchObject({ code: "not_deletable" });
    await g.db.fulfillment.update({
      where: { id: f.id },
      data: { status: "ACCEPTED", rawStatus: "Information received" },
    });
    await expect(
      queueEuOrderDeletion(g.owner, f.id, new Date(Date.now() + 15 * 86400_000)),
    ).rejects.toMatchObject({
      code: "not_deletable",
    });
    const d = await queueEuOrderDeletion(g.owner, f.id);
    const v = vendor({
      "/orders-delete/": timeout,
      "/fulfilment/orders-history": () => json([found("TST-1400", "Deleted")]),
    });
    expect(await processOutbound(d.request.id, v.resolve)).toBe("SENT");
    expect(v.calls[0]!.path).toBe("/orders-delete/TST-1400");
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).status).toBe("CANCELLED");
  });

  it("delete: by euShipments' own order id when known; never a label shipment's AWB (by reference there)", async () => {
    const make = async (n: string, vendorOrderId: string) => {
      const { order } = await euTestOrder(g, { number: `#${n}` });
      return g.db.fulfillment.create({
        data: {
          accountId: g.accountId,
          orderId: order.id,
          connectionId: g.connection.id,
          externalId: `TST-${n}`,
          status: "ACCEPTED",
          rawStatus: "Awaiting pickup",
          submittedAt: new Date(),
          vendorOrderId,
        },
      });
    };
    const ctxOf = async (requestId: string) =>
      (
        (await g.db.outboundRequest.findUniqueOrThrow({ where: { id: requestId } })).payload as {
          ctx: Record<string, unknown>;
        }
      ).ctx;
    const order = await make("1410", "745777");
    expect(await ctxOf((await queueEuOrderDeletion(g.owner, order.id)).request.id)).toMatchObject({
      vendorOrderId: "745777",
    });
    const label = await make("1411", "6100000099");
    await g.db.manualShipment.create({
      data: {
        accountId: g.accountId,
        orderId: label.orderId,
        kind: "AWB",
        connectionId: g.connection.id,
        fulfillmentId: label.id,
      },
    });
    const d = await queueEuOrderDeletion(g.owner, label.id);
    expect(await ctxOf(d.request.id)).not.toHaveProperty("vendorOrderId");
    const v = vendor({ "/orders-delete/": () => json({ error: false, message: "deleted", code: 200 }) });
    await processOutbound(d.request.id, v.resolve);
    expect(v.calls[0]!.path).toBe("/orders-delete/TST-1411");
  });

  it("company-restricted members cannot write for another company's connection", async () => {
    const restricted = { ...g.owner, role: "OPERATOR" as const, companyScope: ["some-other-company"] };
    const { order } = await euTestOrder(g, { number: "#1500" });
    await expect(
      queueEuOrder(restricted, { orderId: order.id, connectionId: g.connection.id }),
    ).rejects.toMatchObject({
      code: "not_found",
    });
    const viewer = { ...g.owner, role: "VIEWER" as const };
    await expect(queueEuOrder(viewer, { orderId: order.id, connectionId: g.connection.id })).rejects.toThrow(
      /Forbidden/,
    );
  });

  it("READ_ONLY refuses an order; after the mode is raised the same order is queued again and sent once", async () => {
    await setMode("READ_ONLY");
    const { order, product } = await euTestOrder(g, { number: "#1008" });
    await mapProduct(product.id, `ref-${product.sku}`);
    let q;
    try {
      q = await queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id });
      if (q.status !== "queued") throw new Error("not queued");
      expect(await processOutbound(q.requestId, vendor({}).resolve)).toBe("REFUSED");
    } finally {
      await setMode("LIVE");
    }
    const again = await queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id });
    expect(again).toMatchObject({ status: "queued", fulfillmentId: q.fulfillmentId, requestId: q.requestId });
    const v = vendor({ "/fulfilment/create-order": () => json(R.createOrderOk) });
    expect(await processOutbound(q.requestId, v.resolve)).toBe("SENT");
    expect(v.count("/fulfilment/create-order")).toBe(1);
    // Sent now: a further re-queue is a duplicate.
    await expect(
      queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id }),
    ).rejects.toMatchObject({ code: "duplicate_reference" });
  });

  it("duplicate submit at the service: sequential and concurrent queueing leave one shipment and one request", async () => {
    const a = await euTestOrder(g, { number: "#1010" });
    await mapProduct(a.product.id, `ref-${a.product.sku}`);
    const first = await queueEuOrder(g.owner, { orderId: a.order.id, connectionId: g.connection.id });
    expect(first.status).toBe("queued");
    await expect(
      queueEuOrder(g.owner, { orderId: a.order.id, connectionId: g.connection.id }),
    ).rejects.toMatchObject({ code: "duplicate_reference" });

    const b = await euTestOrder(g, { number: "#1011" });
    await mapProduct(b.product.id, `ref-${b.product.sku}`);
    const both = await Promise.allSettled([
      queueEuOrder(g.owner, { orderId: b.order.id, connectionId: g.connection.id }),
      queueEuOrder(g.owner, { orderId: b.order.id, connectionId: g.connection.id }),
    ]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = both.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: "duplicate_reference" });
    expect(await g.db.fulfillment.count({ where: { orderId: b.order.id } })).toBe(1);
    expect(await g.db.outboundRequest.count({ where: { idempotencyKey: "order:TST-1011" } })).toBe(1);
  });

  it("a re-queue while the request is in flight is refused and does not flip the shipment back to QUEUED", async () => {
    const { order, product } = await euTestOrder(g, { number: "#1012" });
    await mapProduct(product.id, `ref-${product.sku}`);
    const q = await queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id });
    if (q.status !== "queued") throw new Error("not queued");
    // The rejection effect has run (SUBMIT_FAILED) but the request is still SENDING (not finalised yet).
    await systemDb().outboundRequest.update({ where: { id: q.requestId }, data: { status: "SENDING" } });
    await g.db.fulfillment.update({ where: { id: q.fulfillmentId }, data: { status: "SUBMIT_FAILED" } });
    await expect(
      queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id }),
    ).rejects.toMatchObject({ code: "duplicate_reference" });
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: q.fulfillmentId } })).status).toBe(
      "SUBMIT_FAILED",
    );
    expect((await request(q.requestId)).status).toBe("SENDING");
    expect(await g.db.outboundRequest.count({ where: { idempotencyKey: "order:TST-1012" } })).toBe(1);
  });

  it("stock pre-flight: units the warehouse could not give are not there to send; a frozen product is blocked", async () => {
    const held = await euTestOrder(g, { number: "#1030" }); // 2 pcs ordered
    await mapProduct(held.product.id, `ref-${held.product.sku}`, { free: 2, reserved: 0 });
    const incident = (fulfillmentId: string) =>
      systemDb().skuIncident.create({
        data: {
          accountId: g.accountId,
          connectionId: g.connection.id,
          productId: held.product.id,
          fulfillmentId,
          quantity: 1,
        },
      });
    await incident("synthetic-shipment-1");
    const r1 = await queueEuOrder(g.owner, { orderId: held.order.id, connectionId: g.connection.id });
    expect(r1.status).toBe("blocked");
    expect(r1.findings.map((f) => f.code)).toContain("insufficient_stock");
    await incident("synthetic-shipment-2");
    const r2 = await queueEuOrder(g.owner, { orderId: held.order.id, connectionId: g.connection.id });
    expect(r2.findings.map((f) => f.code)).toContain("stock_frozen");
    await systemDb().skuIncident.deleteMany({ where: { productId: held.product.id } });
  });

  it("stock pre-flight: blocks above free minus reserved and without a snapshot; warns on an old snapshot", async () => {
    const short = await euTestOrder(g, { number: "#1020" }); // 2 pcs ordered
    await mapProduct(short.product.id, `ref-${short.product.sku}`, { free: 3, reserved: 2 });
    const r1 = await queueEuOrder(g.owner, { orderId: short.order.id, connectionId: g.connection.id });
    expect(r1.status).toBe("blocked");
    expect(r1.findings).toContainEqual(
      expect.objectContaining({ code: "insufficient_stock", severity: "block", field: "products[0].qty" }),
    );

    const none = await euTestOrder(g, { number: "#1021" });
    await mapProduct(none.product.id, `ref-${none.product.sku}`, null);
    const r2 = await queueEuOrder(g.owner, { orderId: none.order.id, connectionId: g.connection.id });
    expect(r2.status).toBe("blocked");
    expect(r2.findings.map((f) => f.code)).toContain("no_stock_snapshot");

    const old = await euTestOrder(g, { number: "#1022" });
    await mapProduct(old.product.id, `ref-${old.product.sku}`, {
      free: 2,
      snapshotAt: new Date(Date.now() - 31 * 3600_000), // default threshold 30 h
    });
    const r3 = await queueEuOrder(g.owner, { orderId: old.order.id, connectionId: g.connection.id });
    expect(r3).toMatchObject({
      status: "needs_ack",
      findings: [expect.objectContaining({ code: "stock_snapshot_stale", severity: "warn" })],
    });
    const ok = await queueEuOrder(g.owner, {
      orderId: old.order.id,
      connectionId: g.connection.id,
      acknowledged: ["stock_snapshot_stale"],
    });
    expect(ok.status).toBe("queued"); // exactly enough stock (2 of 2) passes
    for (const n of ["TST-1020", "TST-1021"])
      expect(await g.db.outboundRequest.count({ where: { idempotencyKey: `order:${n}` } })).toBe(0);
  });

  it("orders-history before the first send: an order that already exists at the vendor is never created again", async () => {
    const { order, product } = await euTestOrder(g, { number: "#1030" });
    await mapProduct(product.id, `ref-${product.sku}`);
    const q = await queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id });
    if (q.status !== "queued") throw new Error("not queued");
    const v = vendor({
      "/fulfilment/create-order": () => json(R.createOrderOk),
      "/fulfilment/orders-history": () => json([found("TST-1030")]), // e.g. created in the cabinet
    });
    expect(await processOutbound(q.requestId, v.resolve)).toBe("SENT");
    expect(v.count("/fulfilment/create-order")).toBe(0);
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: q.fulfillmentId } })).status).toBe(
      "ACCEPTED",
    );
    expect((await request(q.requestId)).lastResponse).toMatchObject({
      recoveredBy: "orders-history before send",
    });

    // The reference belongs to a deleted shipment at the vendor: refused, nothing created, operator task.
    const d = await euTestOrder(g, { number: "#1031" });
    await mapProduct(d.product.id, `ref-${d.product.sku}`);
    const qd = await queueEuOrder(g.owner, { orderId: d.order.id, connectionId: g.connection.id });
    if (qd.status !== "queued") throw new Error("not queued");
    const vd = vendor({
      "/fulfilment/create-order": () => json(R.createOrderOk),
      "/fulfilment/orders-history": () => json([found("TST-1031", "Deleted")]),
    });
    expect(await processOutbound(qd.requestId, vd.resolve)).toBe("FAILED");
    expect(vd.count("/fulfilment/create-order")).toBe(0);
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: qd.fulfillmentId } })).status).toBe(
      "SUBMIT_FAILED",
    );

    // An unreadable orders-history answer is not "not found": never sent blind; create-order did not go out, so it is
    // simply tried again later (no read-back, no task for a person).
    const e = await euTestOrder(g, { number: "#1032" });
    await mapProduct(e.product.id, `ref-${e.product.sku}`);
    const qe = await queueEuOrder(g.owner, { orderId: e.order.id, connectionId: g.connection.id });
    if (qe.status !== "queued") throw new Error("not queued");
    const ve = vendor({
      "/fulfilment/create-order": () => json(R.createOrderOk),
      "/fulfilment/orders-history": () =>
        json([{ refNum: "TST-1032", error: "Temporary problem", errorCode: 500, statusesHistory: [] }]),
    });
    expect(await processOutbound(qe.requestId, ve.resolve)).toBe("PENDING");
    expect(ve.count("/fulfilment/create-order")).toBe(0);
    expect(ve.count("/fulfilment/orders-history")).toBe(1); // no read-back
    expect(
      (await g.db.outboundRequest.findUniqueOrThrow({ where: { id: qe.requestId } })).nextAttemptAt,
    ).not.toBeNull();
    expect(await g.db.alert.count({ where: { entityId: qe.requestId, kind: "outbox_uncertain" } })).toBe(0);
    // orders-history down (HTTP 503): the same plain retry; after MAX_ATTEMPTS it fails visibly, never sent.
    const h = await euTestOrder(g, { number: "#1033" });
    await mapProduct(h.product.id, `ref-${h.product.sku}`);
    const qh = await queueEuOrder(g.owner, { orderId: h.order.id, connectionId: g.connection.id });
    if (qh.status !== "queued") throw new Error("not queued");
    const vh = vendor({
      "/fulfilment/create-order": () => json(R.createOrderOk),
      "/fulfilment/orders-history": () => json({ error: "busy" }, 503),
    });
    expect(await processOutbound(qh.requestId, vh.resolve)).toBe("PENDING");
    await g.db.outboundRequest.update({
      where: { id: qh.requestId },
      data: { attempts: 4, nextAttemptAt: null },
    });
    expect(await processOutbound(qh.requestId, vh.resolve)).toBe("FAILED");
    expect(vh.count("/fulfilment/create-order")).toBe(0);
    expect(await g.db.alert.count({ where: { entityId: qh.requestId, kind: "outbox_uncertain" } })).toBe(0);
  });

  it("waybillAvailableDate is moved up to today when a request is sent after the day it was queued", async () => {
    const { order, product } = await euTestOrder(g, { number: "#1040" });
    await mapProduct(product.id, `ref-${product.sku}`);
    const queuedAt = new Date(Date.now() - 2 * 86400_000);
    const q = await queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id }, queuedAt);
    if (q.status !== "queued") throw new Error("not queued");
    const stored = (await request(q.requestId)).payload as { body: { waybillAvailableDate: string } };
    expect(stored.body.waybillAvailableDate).toBe(sofiaToday(queuedAt));
    const v = vendor({ "/fulfilment/create-order": () => json(R.createOrderOk) });
    const sendAt = new Date();
    expect(await processOutbound(q.requestId, (c) => v.resolve(c, () => sendAt))).toBe("SENT");
    expect(v.sent("/fulfilment/create-order")).toMatchObject({ waybillAvailableDate: sofiaToday(sendAt) });
    expect(sofiaToday(sendAt) > stored.body.waybillAvailableDate).toBe(true);

    // A date the operator picked in the future is kept.
    const later = await euTestOrder(g, { number: "#1041" });
    await mapProduct(later.product.id, `ref-${later.product.sku}`);
    const picked = addDays(sofiaToday(sendAt), 3);
    const q2 = await queueEuOrder(g.owner, {
      orderId: later.order.id,
      connectionId: g.connection.id,
      waybillAvailableDate: picked,
    });
    if (q2.status !== "queued") throw new Error("not queued");
    expect(await processOutbound(q2.requestId, (c) => v.resolve(c, () => sendAt))).toBe("SENT");
    expect(v.sent("/fulfilment/create-order", 1)).toMatchObject({ waybillAvailableDate: picked });
  });

  it("an effect failure after a real create becomes a CRITICAL operator task with the request", async () => {
    const { order, product } = await euTestOrder(g, { number: "#1050" });
    await mapProduct(product.id, `ref-${product.sku}`);
    const q = await queueEuOrder(g.owner, { orderId: order.id, connectionId: g.connection.id });
    if (q.status !== "queued") throw new Error("not queued");
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes("orders-history")) {
        const b = JSON.parse(String(init!.body)) as { orders: { refNum: string }[] };
        return json([notFound(b.orders[0]!.refNum)]);
      }
      return json(R.createOrderOk);
    });
    const t = new EuShipmentsTransport({
      connect: async () => ({
        client: new EuShipmentsClient("test-token", { fetchImpl, sleep: async () => {} }),
        companyId: 333,
      }),
      effects: {
        orderCreated: async () => {
          throw new Error("database went away");
        },
      },
      onEffectFailed: effectFailureAlert(async () => g.accountId, g.connection.id),
    });
    expect(await processOutbound(q.requestId, () => t)).toBe("SENT"); // the vendor answer stands
    const alert = await g.db.alert.findFirstOrThrow({
      where: { kind: "eushipments_effect_failed", entityId: q.requestId },
    });
    expect(alert).toMatchObject({ severity: "CRITICAL", isTask: true, entityType: "OutboundRequest" });
    expect(alert.body).toContain("TST-1050");
  });

  it("transfer: the caller's requestKey makes a double submit one transfer and one request", async () => {
    const { product } = await euTestOrder(g, { number: "#1310" });
    await mapProduct(product.id, `ref-${product.sku}`);
    const input = {
      connectionId: g.connection.id,
      requestKey: randomUUID(),
      sourceWarehouseId: 4,
      protocolType: 3 as const,
      lines: [{ productId: product.id, quantity: 1 }],
    };
    const [a, b] = await Promise.all([queueEuTransfer(g.owner, input), queueEuTransfer(g.owner, input)]);
    const c = await queueEuTransfer(g.owner, input);
    expect(new Set([a.transfer.id, b.transfer.id, c.transfer.id]).size).toBe(1);
    expect(new Set([a.request.id, b.request.id, c.request.id]).size).toBe(1);
    expect(await g.db.eushipmentsTransfer.count({ where: { id: input.requestKey } })).toBe(1);
    expect(
      await g.db.outboundRequest.count({ where: { idempotencyKey: `transfer:${a.transfer.externalRef}` } }),
    ).toBe(1);
    const other = await queueEuTransfer(g.owner, { ...input, requestKey: randomUUID() });
    expect(other.transfer.id).not.toBe(a.transfer.id);
    await expect(queueEuTransfer(g.owner, { ...input, requestKey: "not-a-uuid" })).rejects.toThrow();
  });

  it("booking: a dry-run booking is queued again under the same document number after the mode is raised", async () => {
    const { product } = await euTestOrder(g, { number: "#1210" });
    await mapProduct(product.id, `ref-${product.sku}`);
    const input = {
      connectionId: g.connection.id,
      warehouseId: 1,
      documentNumber: "INB-2026-0010",
      lines: [{ productId: product.id, quantity: 4 }],
    };
    await setMode("DRY_RUN");
    let b;
    try {
      b = await queueEuBooking(g.owner, input);
      expect(await processOutbound(b.request.id, vendor({}).resolve)).toBe("DRY_RUN_RECORDED");
    } finally {
      await setMode("LIVE");
    }
    const again = await queueEuBooking(g.owner, {
      ...input,
      lines: [{ productId: product.id, quantity: 5 }],
    });
    expect(again.inbound.id).toBe(b.inbound.id);
    expect(again.request.id).toBe(b.request.id);
    expect(await g.db.inboundShipment.count({ where: { externalRef: "INB-2026-0010" } })).toBe(1);
    expect(
      (await g.db.inboundLine.findMany({ where: { inboundId: b.inbound.id } })).map((l) => l.expectedQty),
    ).toEqual([5]);
    const v = vendor({ "/fulfilment/create-request": () => json(R.createRequestOk, 201) });
    expect(await processOutbound(b.request.id, v.resolve)).toBe("SENT");
    expect(v.count("/fulfilment/create-request")).toBe(1);
    await expect(queueEuBooking(g.owner, input)).rejects.toMatchObject({ code: "duplicate_reference" });
  });

  it("other groups see none of this group's requests", async () => {
    const other = await euTestGroup("write-other");
    expect(await accountDb(other.accountId).outboundRequest.count()).toBe(0);
    expect(await accountDb(other.accountId).eushipmentsTransfer.count()).toBe(0);
  });
});

describe("EuShipmentsTransport (unit)", () => {
  const transport = (handler: () => Response) =>
    new EuShipmentsTransport({
      connect: async () => ({
        client: new EuShipmentsClient("test-token", {
          fetchImpl: async () => handler(),
          sleep: async () => {},
        }),
        companyId: 1,
      }),
    });

  it("offers validate-only test mode for create-order and create-transfer only", () => {
    const t = transport(() => json({}));
    expect(t.supportsTestMode(EU_OPS.createOrder)).toBe(true);
    expect(t.supportsTestMode(EU_OPS.createTransfer)).toBe(true);
    for (const op of [EU_OPS.createProduct, EU_OPS.createRequest, EU_OPS.attachPdf, EU_OPS.deleteOrder])
      expect(t.supportsTestMode(op)).toBe(false);
  });

  it("an invalid stored payload is rejected without any call", async () => {
    const fetchImpl = vi.fn();
    const t = new EuShipmentsTransport({
      connect: async () => ({ client: new EuShipmentsClient("x", { fetchImpl }), companyId: 1 }),
    });
    const r = await t.send({
      operation: EU_OPS.createOrder,
      idempotencyKey: "k",
      payload: { body: { senderId: "nope" }, ctx: {} },
      testMode: false,
    });
    expect(r.outcome).toBe("rejected");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("create-order read-back: a deleted/cancelled shipment under our reference is neither created nor absent", async () => {
    const call = {
      operation: EU_OPS.createOrder,
      idempotencyKey: "k",
      payload: { body: { awb: { referenceNumber: "TST-DEL" } }, ctx: {} },
      testMode: false,
    };
    await expect(transport(() => json([found("TST-DEL", "Deleted")])).readBack(call)).rejects.toThrow(
      /deleted\/cancelled/,
    );
    await expect(transport(() => json([notFound("TST-DEL")])).readBack(call)).rejects.toThrow(
      /does not list/,
    );
  });

  it("attach-pdf per-file errors are rejections; no read-back exists for attach or booking", async () => {
    const t = transport(() => json(R.attachPdfNotFound, 422));
    const call = {
      operation: EU_OPS.attachPdf,
      idempotencyKey: "k",
      payload: { body: { referenceNumber: "TST-1", files: [{ base64Attached: PDF }] }, ctx: {} },
      testMode: false,
    };
    const r = await t.send(call);
    expect(r).toMatchObject({ outcome: "rejected", error: expect.stringMatching(/Not found order/) });
    await expect(t.readBack(call)).rejects.toThrow(/cannot be read back/);
    await expect(t.readBack({ ...call, operation: EU_OPS.createRequest })).rejects.toThrow(
      /cannot be read back/,
    );
  });

  it("a create-order 2xx without orderId is an unknown outcome on a real send", async () => {
    const t = new EuShipmentsTransport({
      connect: async () => ({
        client: new EuShipmentsClient("test-token", {
          fetchImpl: async (url: string) =>
            String(url).includes("orders-history")
              ? json([notFound("TST-1")])
              : json({ orderId: null, error: "something", code: 200 }),
          sleep: async () => {},
        }),
        companyId: 1,
      }),
    });
    const call = {
      operation: EU_OPS.createOrder,
      idempotencyKey: "k",
      payload: {
        body: {
          senderId: 1,
          waybillAvailableDate: "2026-11-02",
          recipient: {
            name: "T",
            countryIsoCode: "BG",
            cityName: "S",
            zipCode: "1",
            streetName: "s 1",
            phoneNumber: "0888123456",
          },
          awb: { parcels: 1, envelopes: 0, totalWeight: 1, referenceNumber: "TST-1" },
          products: [{ refNumber: "r", qty: 1 }],
        },
        ctx: {},
      },
      testMode: false,
    };
    await expect(t.send(call)).rejects.toMatchObject({ code: "unknown_outcome" });
    expect(await t.send({ ...call, testMode: true })).toMatchObject({
      outcome: "rejected",
      error: "something",
    });
  });
});
