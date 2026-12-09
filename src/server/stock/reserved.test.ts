import { beforeAll, describe, expect, it } from "vitest";
import { bootstrapOwner } from "@/server/auth/users";
import { accountDb, systemDb } from "@/server/db/client";
import type { StockCtx } from "./board";
import { crmReservations, reservationContributions, reservationKey, shownReserved } from "./levels";
import { FROZEN_UNITS } from "@/server/warehouse-cases/sku";
import { ageBucket, reservationBreakdown } from "./reserved";
import { warehouseTotals } from "./totals";

// „Заделени“ drill-down of „Общо в складовете“ (owner request 2026-12-09). Synthetic data only.

async function group(label: string, timezone = "Europe/Sofia") {
  const r = await bootstrapOwner({
    email: `resv-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`,
    name: "O",
    accountName: `Reserved test ${label}`,
    password: "correct horse battery staple",
  });
  const accountId = r.account.id;
  await systemDb().account.update({ where: { id: accountId }, data: { timezone } });
  const db = accountDb(accountId);
  const company = await systemDb().company.findFirstOrThrow({ where: { accountId } });
  const ctx: StockCtx = {
    accountId,
    role: "OWNER",
    companyScope: null,
    activeCompanyId: null,
    activeLineId: null,
    lineCompanyIds: null,
  };
  const fhb = await db.fulfillmentConnection.create({
    data: { accountId, companyId: company.id, type: "FHB_V3", name: "FHB syn", liveMode: "LIVE" },
  });
  const eu = await db.fulfillmentConnection.create({
    data: { accountId, companyId: company.id, type: "EUSHIPMENTS", name: "EU syn", liveMode: "LIVE" },
  });
  const store = await db.store.create({
    data: {
      accountId,
      companyId: company.id,
      domain: `resv-${label}-${Date.now()}.example`,
      code: "RS",
      name: "Synthetic store",
      currency: "EUR",
    },
  });
  let seq = 0;
  const g = {
    accountId,
    db,
    ctx,
    company,
    fhb,
    eu,
    store,
    async product(physical: Record<string, number>, snapshotAt = new Date(Date.now() - 3_600_000)) {
      const p = await db.product.create({
        data: { accountId, sku: `RSV-${Math.random().toString(36).slice(2, 8)}`, name: "Sample" },
      });
      for (const [connectionId, n] of Object.entries(physical)) {
        const vp = await db.vendorProduct.create({
          data: { accountId, connectionId, productId: p.id, vendorId: `v-${connectionId}-${p.id}`, raw: {} },
        });
        await db.stockLevel.create({
          data: {
            accountId,
            vendorProductId: vp.id,
            physical: n,
            free: n,
            sellable: n,
            snapshotAt,
            source: "POLL",
          },
        });
      }
      return p;
    },
    async order(
      productId: string,
      qty: number,
      opts: {
        status?: string;
        routed?: string | null;
        placedAt?: Date;
        companyId?: string;
        storeId?: string;
      } = {},
    ) {
      const status = (opts.status ?? "APPROVED") as "APPROVED";
      return db.order.create({
        data: {
          accountId,
          companyId: opts.companyId ?? company.id,
          storeId: opts.storeId ?? store.id,
          source: "MANUAL",
          number: `R-${String(++seq).padStart(3, "0")}`,
          status,
          currency: "EUR",
          subtotal: 1,
          total: 1,
          paymentMethod: "PREPAID",
          placedAt: opts.placedAt ?? new Date(),
          lines: { create: [{ productId, title: "x", quantity: qty, unitPrice: 1 }] },
          ...(opts.routed ? { check: { create: { connectionId: opts.routed, routing: {} } } } : {}),
        },
        include: { lines: true },
      });
    },
    async shipment(
      o: { id: string; lines: { id: string }[] },
      connectionId: string,
      status: "QUEUED" | "SUBMITTING" | "ACCEPTED" | "PROCESSING" | "CANCELLED",
      qty: number,
      submittedAt: Date | null = new Date(),
    ) {
      return db.fulfillment.create({
        data: {
          accountId,
          orderId: o.id,
          connectionId,
          externalId: `RS-${Math.random().toString(36).slice(2, 9)}`,
          status,
          submittedAt,
          lines: { create: [{ orderLineId: o.lines[0]!.id, quantity: qty }] },
        },
      });
    },
  };
  return g;
}

/** The card's „заделени“ per warehouse vs. the breakdown, and both vs. crmReservations summed over the same cells. */
async function expectSumsAgree(g: Awaited<ReturnType<typeof group>>) {
  const [totals, breakdown, crm, levels] = await Promise.all([
    warehouseTotals(g.ctx),
    reservationBreakdown(g.ctx),
    crmReservations(g.accountId),
    g.db.stockLevel.findMany({
      select: { physical: true, vendorProduct: { select: { connectionId: true, productId: true } } },
    }),
  ]);
  const card = new Map(totals.companies.flatMap((c) => c.warehouses.map((w) => [w.id, w.reserved])));
  for (const w of breakdown.warehouses) {
    expect(w.reserved).toBe(card.get(w.connectionId));
    const fromCrm = levels
      .filter((l) => l.vendorProduct.connectionId === w.connectionId)
      .reduce(
        (s, l) =>
          s +
          shownReserved(crm.get(reservationKey(w.connectionId, l.vendorProduct.productId!)) ?? 0, l.physical),
        0,
      );
    expect(w.reserved).toBe(fromCrm);
    // The parts add up to the total.
    expect(Object.values(w.byReason).reduce((a, b) => a + b, 0)).toBe(w.reserved);
    // The splits cover the member's companies only (all of them for these owners: otherCompanyUnits = 0).
    expect(w.otherCompanyUnits).toBe(0);
    expect(Object.values(w.byAge).reduce((a, b) => a + b, 0)).toBe(w.reserved - w.byReason.hold);
    expect(Object.values(w.orderByStatus).reduce((a, b) => a + b, 0)).toBe(w.byReason.order);
  }
  return breakdown;
}

const of = (b: Awaited<ReturnType<typeof reservationBreakdown>>, id: string) =>
  b.warehouses.find((w) => w.connectionId === id)!;

describe("reservation breakdown („заделени“)", () => {
  let g: Awaited<ReturnType<typeof group>>;
  beforeAll(async () => {
    g = await group("main");
  });

  it("routed orders count at their warehouse; unrouted ones at every warehouse carrying the product", async () => {
    const p = await g.product({ [g.fhb.id]: 50, [g.eu.id]: 50 });
    const onlyFhb = await g.product({ [g.fhb.id]: 10 });
    const routed = await g.order(p.id, 2, { status: "NEEDS_REVIEW", routed: g.fhb.id });
    const unrouted = await g.order(p.id, 3, { status: "IMPORTED", routed: null });
    await g.order(onlyFhb.id, 1, { status: "IMPORTED", routed: null });
    const b = await expectSumsAgree(g);
    const fhb = of(b, g.fhb.id);
    const eu = of(b, g.eu.id);
    expect(fhb.reserved).toBe(6);
    expect(fhb.unrouted).toBe(4);
    expect(fhb.orderByStatus).toEqual({ NEEDS_REVIEW: 2, IMPORTED: 4 });
    expect(eu.reserved).toBe(3);
    expect(eu.unrouted).toBe(3);
    expect(eu.orders.map((o) => o.id)).toEqual([unrouted.id]);
    const row = fhb.orders.find((o) => o.id === routed.id)!;
    expect(row).toMatchObject({ units: 2, routed: true, reasons: ["order"], orderStatus: "NEEDS_REVIEW" });
    expect(row.storeName).toBe("Synthetic store");
    expect(fhb.orders.find((o) => o.id === unrouted.id)).toMatchObject({ units: 3, routed: false });
  });

  it("shipment states: queued counts, accepted only after the snapshot, cancelled/failed not, order skipped", async () => {
    const h = await group("ships");
    const snapshotAt = new Date(Date.now() - 6 * 3_600_000);
    const p = await h.product({ [h.eu.id]: 100 }, snapshotAt);
    const q = await h.order(p.id, 1, { status: "APPROVED", routed: h.eu.id });
    await h.shipment(q, h.eu.id, "QUEUED", 1);
    const s = await h.order(p.id, 2, { status: "APPROVED", routed: h.eu.id });
    await h.shipment(s, h.eu.id, "SUBMITTING", 2);
    const after = await h.order(p.id, 4, { status: "ACCEPTED", routed: h.eu.id });
    await h.shipment(after, h.eu.id, "PROCESSING", 4, new Date(snapshotAt.getTime() + 1000));
    const before = await h.order(p.id, 8, { status: "ACCEPTED", routed: h.eu.id });
    await h.shipment(before, h.eu.id, "ACCEPTED", 8, new Date(snapshotAt.getTime() - 1000));
    // Exactly at the snapshot: already inside the warehouse's number (strictly after counts).
    const at = await h.order(p.id, 16, { status: "ACCEPTED", routed: h.eu.id });
    await h.shipment(at, h.eu.id, "ACCEPTED", 16, snapshotAt);
    // A cancelled shipment of a still-open order: the order itself reserves again.
    const again = await h.order(p.id, 32, { status: "SUBMIT_FAILED", routed: h.eu.id });
    await h.shipment(again, h.eu.id, "CANCELLED", 32);
    const b = await expectSumsAgree(h);
    const eu = of(b, h.eu.id);
    expect(eu.byReason).toEqual({ order: 32, queued: 3, accepted_after_snapshot: 4, hold: 0 });
    expect(eu.reserved).toBe(39);
    expect(eu.orders.find((o) => o.id === after.id)!.reasons).toEqual(["accepted_after_snapshot"]);
    expect(eu.orders.find((o) => o.id === before.id)).toBeUndefined();
    expect(eu.orders.find((o) => o.id === at.id)).toBeUndefined();
    expect(eu.orders.find((o) => o.id === again.id)!.orderStatus).toBe("SUBMIT_FAILED");
  });

  it("SKU holds count as reserved; a frozen product counts its shelf units, as the card shows it", async () => {
    const h = await group("holds");
    const held = await h.product({ [h.eu.id]: 20 });
    const frozen = await h.product({ [h.eu.id]: 7 });
    await h.order(held.id, 1, { routed: h.eu.id });
    await h.db.skuIncident.create({
      data: {
        accountId: h.accountId,
        connectionId: h.eu.id,
        productId: held.id,
        fulfillmentId: "syn-1",
        quantity: 2,
      },
    });
    for (const [i, d] of [0, 1].entries())
      await h.db.skuIncident.create({
        data: {
          accountId: h.accountId,
          connectionId: h.eu.id,
          productId: frozen.id,
          fulfillmentId: `syn-f${i}`,
          quantity: 1,
          createdAt: new Date(Date.now() - d * 86_400_000),
        },
      });
    const b = await expectSumsAgree(h);
    const eu = of(b, h.eu.id);
    expect(eu.byReason.hold).toBe(2 + 7);
    expect(eu.reserved).toBe(1 + 9);
    expect(eu).toMatchObject({ holdProducts: 2, frozenProducts: 1 });
  });

  it("age buckets follow calendar days in the account's time zone (across local midnight)", () => {
    const tz = "Europe/Sofia"; // UTC+2 in December
    const now = new Date("2026-12-09T00:30:00+02:00"); // 22:30 UTC on 12-08
    expect(ageBucket(new Date("2026-12-09T00:05:00+02:00"), now, tz)).toBe("today");
    // 23:50 local on the 8th = 40 minutes ago, but yesterday locally.
    expect(ageBucket(new Date("2026-12-08T23:50:00+02:00"), now, tz)).toBe("d1_2");
    expect(ageBucket(new Date("2026-12-07T00:00:00+02:00"), now, tz)).toBe("d1_2");
    expect(ageBucket(new Date("2026-12-06T23:59:00+02:00"), now, tz)).toBe("d3_7");
    expect(ageBucket(new Date("2026-12-02T00:00:00+02:00"), now, tz)).toBe("d3_7");
    expect(ageBucket(new Date("2026-12-01T23:59:00+02:00"), now, tz)).toBe("older");
    // The same instants read in UTC fall on other days.
    expect(ageBucket(new Date("2026-12-08T23:50:00+02:00"), now, "UTC")).toBe("today");
  });

  it("age buckets stay calendar days across the DST change (Europe/Sofia, 2026-03-29)", () => {
    const tz = "Europe/Sofia"; // 03:00 EET → 04:00 EEST on 2026-03-29
    const now = new Date("2026-03-29T12:00:00+03:00");
    expect(ageBucket(new Date("2026-03-29T00:30:00+02:00"), now, tz)).toBe("today");
    expect(ageBucket(new Date("2026-03-28T23:30:00+02:00"), now, tz)).toBe("d1_2");
    expect(ageBucket(new Date("2026-03-27T00:00:00+02:00"), now, tz)).toBe("d1_2");
    expect(ageBucket(new Date("2026-03-26T23:59:00+02:00"), now, tz)).toBe("d3_7");
    // The 23-hour day: just after midnight on the 30th, late on the 29th is yesterday.
    const next = new Date("2026-03-30T00:10:00+03:00");
    expect(ageBucket(new Date("2026-03-29T23:50:00+03:00"), next, tz)).toBe("d1_2");
    expect(ageBucket(new Date("2026-03-30T00:05:00+03:00"), next, tz)).toBe("today");
    expect(ageBucket(new Date("2026-03-22T23:59:00+02:00"), next, tz)).toBe("older");
    expect(ageBucket(new Date("2026-03-23T00:00:00+02:00"), next, tz)).toBe("d3_7");
  });

  it("buckets, the >2-days warning number and the order list (oldest first, capped) in the account time zone", async () => {
    const h = await group("ages", "America/New_York");
    const p = await h.product({ [h.fhb.id]: 100 });
    const now = new Date("2026-12-09T04:30:00Z"); // 23:30 on 12-08 in New York
    const a = await h.order(p.id, 1, { routed: h.fhb.id, placedAt: new Date("2026-12-09T00:00:00Z") }); // 19:00 12-08 NY
    const b = await h.order(p.id, 2, { routed: h.fhb.id, placedAt: new Date("2026-12-08T04:00:00Z") }); // 23:00 12-07 NY
    const c = await h.order(p.id, 4, { routed: h.fhb.id, placedAt: new Date("2026-12-05T12:00:00Z") });
    const d = await h.order(p.id, 8, { routed: h.fhb.id, placedAt: new Date("2026-11-20T12:00:00Z") });
    const r = await reservationBreakdown(h.ctx, { now, cap: 3 });
    const w = of(r, h.fhb.id);
    expect(r.timeZone).toBe("America/New_York");
    expect(w.byAge).toEqual({ today: 1, d1_2: 2, d3_7: 4, older: 8 });
    expect(w.olderThan2Days).toBe(12);
    expect(w.orders.map((o) => o.id)).toEqual([d.id, c.id, b.id]);
    expect(w).toMatchObject({ ordersTotal: 4, ordersOmitted: 1 });
    expect(w.orders[0]!.age).toBe("older");
    void a;
  });

  it("filters: warehouse ids, product ids, header company scope; another account sees nothing", async () => {
    const h = await group("scope");
    const p1 = await h.product({ [h.fhb.id]: 10, [h.eu.id]: 10 });
    const p2 = await h.product({ [h.fhb.id]: 10 });
    await h.order(p1.id, 1, { routed: null, status: "IMPORTED" });
    await h.order(p2.id, 2, { routed: h.fhb.id });
    const onlyEu = await reservationBreakdown(h.ctx, { connectionIds: [h.eu.id] });
    expect(onlyEu.warehouses.map((w) => w.connectionId)).toEqual([h.eu.id]);
    expect(onlyEu.warehouses[0]!.reserved).toBe(1);
    const onlyP2 = await reservationBreakdown(h.ctx, { productIds: [p2.id] });
    expect(of(onlyP2, h.fhb.id).reserved).toBe(2);
    expect(of(onlyP2, h.eu.id).reserved).toBe(0);
    // A member of another company sees none of these warehouses.
    const other = await h.db.company.create({ data: { accountId: h.accountId, name: "Other company" } });
    expect((await reservationBreakdown({ ...h.ctx, companyScope: [other.id] })).warehouses).toEqual([]);
    // Another account: neither its own nor these warehouses' orders.
    const stranger = await group("scope-other");
    const leak = await reservationBreakdown(stranger.ctx, { connectionIds: [h.fhb.id, h.eu.id] });
    expect(leak.warehouses).toEqual([]);
    const own = await reservationBreakdown(stranger.ctx);
    expect(own.warehouses.every((w) => w.reserved === 0 && w.orders.length === 0)).toBe(true);
  });

  it("company scope: other companies' orders count in the totals but are never named", async () => {
    const h = await group("companies");
    const b = await h.db.company.create({ data: { accountId: h.accountId, name: "Company B" } });
    const p = await h.product({ [h.fhb.id]: 50, [h.eu.id]: 50 });
    const storeB = await h.db.store.create({
      data: {
        accountId: h.accountId,
        companyId: b.id,
        domain: `store-b-${Date.now()}.example`,
        code: "SB",
        name: "Store B",
        currency: "EUR",
      },
    });
    const old = new Date(Date.now() - 10 * 86_400_000);
    const mine = await h.order(p.id, 1, { routed: h.fhb.id });
    const routedB = await h.order(p.id, 2, {
      routed: h.fhb.id,
      status: "ON_HOLD",
      companyId: b.id,
      storeId: storeB.id,
      placedAt: old,
    });
    const unroutedB = await h.order(p.id, 4, {
      routed: null,
      status: "IMPORTED",
      companyId: b.id,
      storeId: storeB.id,
      placedAt: old,
    });
    const all = await expectSumsAgree(h);
    expect(of(all, h.fhb.id).orders).toHaveLength(3);

    const card = await warehouseTotals({ ...h.ctx, companyScope: [h.company.id] });
    for (const scoped of [
      { ...h.ctx, companyScope: [h.company.id] },
      { ...h.ctx, activeCompanyId: h.company.id },
    ]) {
      const r = await reservationBreakdown(scoped);
      const fhb = of(r, h.fhb.id);
      const eu = of(r, h.eu.id);
      // Every unit is counted, as on the card.
      expect(fhb.reserved).toBe(7);
      expect(fhb.reserved).toBe(card.companies[0]!.warehouses.find((w) => w.id === h.fhb.id)!.reserved);
      expect(fhb.byReason.order).toBe(7);
      expect(fhb.unrouted).toBe(4);
      expect(fhb).toMatchObject({ otherCompanyUnits: 6, otherCompanyOrders: 2, ordersTotal: 1 });
      expect(eu).toMatchObject({ reserved: 4, otherCompanyUnits: 4, otherCompanyOrders: 1, orders: [] });
      // Statuses and ages: the member's companies only (company B's ON_HOLD / IMPORTED and old dates never show).
      expect(fhb.orderByStatus).toEqual({ APPROVED: 1 });
      expect(fhb.byAge).toEqual({ today: 1, d1_2: 0, d3_7: 0, older: 0 });
      expect(fhb.olderThan2Days).toBe(0);
      expect(eu.orderByStatus).toEqual({});
      expect(eu.byAge).toEqual({ today: 0, d1_2: 0, d3_7: 0, older: 0 });
      expect(eu.olderThan2Days).toBe(0);
      // Only the member's own order is named; company B's ids never leave the server.
      expect(fhb.orders.map((o) => o.id)).toEqual([mine.id]);
      const text = JSON.stringify(r);
      for (const o of [routedB, unroutedB]) {
        expect(text).not.toContain(o.id);
        expect(text).not.toContain(o.number);
      }
      expect(text).not.toContain("Store B");
      expect(text).not.toContain("ON_HOLD");
    }
    // The sidebar's product line narrows products, never who may be seen: an owner with a line still sees B's orders.
    const lined = await reservationBreakdown({ ...h.ctx, lineCompanyIds: [h.company.id] });
    expect(of(lined, h.fhb.id)).toMatchObject({ otherCompanyUnits: 0, ordersTotal: 3 });
  });

  it("the product line filter limits the cells as the card does", async () => {
    const h = await group("line");
    const line = await h.db.productLine.create({ data: { accountId: h.accountId, name: "Line A" } });
    const inLine = await h.product({ [h.fhb.id]: 10 });
    const outside = await h.product({ [h.fhb.id]: 10 });
    await h.db.product.update({ where: { id: inLine.id }, data: { lineId: line.id } });
    await h.order(inLine.id, 1, { routed: h.fhb.id });
    await h.order(outside.id, 5, { routed: h.fhb.id });
    const ctx = { ...h.ctx, activeLineId: line.id };
    const b = await reservationBreakdown(ctx);
    expect(of(b, h.fhb.id).reserved).toBe(1);
    const card = await warehouseTotals(ctx);
    expect(card.companies[0]!.warehouses.find((w) => w.id === h.fhb.id)!.reserved).toBe(1);
  });
});

// The exact rules of crmReservations, pinned per case (the shared source of truth of the card and the drill-down).
describe("crmReservations rules (table)", () => {
  type H = Awaited<ReturnType<typeof group>>;
  const HOUR = 3_600_000;
  const key = (c: string, p: string) => reservationKey(c, p);
  const cases: {
    name: string;
    setup: (h: H) => Promise<{
      args?: { only?: string[]; excludeOrderIds?: string[] };
      expected: Record<string, number>;
      /** Expected without SKU holds (default: the same). */
      ordersOnly?: Record<string, number>;
    }>;
  }[] = [
    {
      name: "onlyProductIds reads only those lines of a multi-product order",
      setup: async (h) => {
        const p1 = await h.product({ [h.fhb.id]: 10 });
        const p2 = await h.product({ [h.fhb.id]: 10 });
        await h.db.order.create({
          data: {
            accountId: h.accountId,
            companyId: h.company.id,
            source: "MANUAL",
            number: "R-MULTI",
            status: "APPROVED",
            currency: "EUR",
            subtotal: 1,
            total: 1,
            paymentMethod: "PREPAID",
            placedAt: new Date(),
            lines: {
              create: [
                { productId: p1.id, title: "x", quantity: 2, unitPrice: 1 },
                { productId: p2.id, title: "y", quantity: 3, unitPrice: 1 },
              ],
            },
            check: { create: { connectionId: h.fhb.id, routing: {} } },
          },
        });
        return { args: { only: [p1.id] }, expected: { [key(h.fhb.id, p1.id)]: 2 } };
      },
    },
    {
      name: "excludeOrderIds leaves the order out but keeps its queued and accepted shipments",
      setup: async (h) => {
        const snapshotAt = new Date(Date.now() - 6 * HOUR);
        const p = await h.product({ [h.eu.id]: 50 }, snapshotAt);
        const o1 = await h.order(p.id, 1, { routed: h.eu.id });
        await h.shipment(o1, h.eu.id, "QUEUED", 1);
        const o2 = await h.order(p.id, 2, { status: "ACCEPTED", routed: h.eu.id });
        await h.shipment(o2, h.eu.id, "ACCEPTED", 2, new Date(Date.now() - HOUR));
        const o3 = await h.order(p.id, 4, { routed: h.eu.id });
        return {
          args: { excludeOrderIds: [o1.id, o2.id, o3.id] },
          expected: { [key(h.eu.id, p.id)]: 3 },
        };
      },
    },
    {
      name: "an unrouted order is not reserved where the product's link is archived",
      setup: async (h) => {
        const p = await h.product({ [h.fhb.id]: 10, [h.eu.id]: 10 });
        await h.db.vendorProduct.updateMany({
          where: { productId: p.id, connectionId: h.eu.id },
          data: { archived: true },
        });
        await h.order(p.id, 2, { routed: null, status: "IMPORTED" });
        return { expected: { [key(h.fhb.id, p.id)]: 2 } };
      },
    },
    {
      name: "two links at one warehouse: the first link's snapshot decides",
      setup: async (h) => {
        const p = await h.db.product.create({
          data: { accountId: h.accountId, sku: "RSV-2L", name: "Two links" },
        });
        const tag = Math.random().toString(36).slice(2, 8);
        for (const [id, snapshotAt] of [
          [`a-${tag}`, new Date(Date.now() - 6 * HOUR)],
          [`b-${tag}`, new Date(Date.now() + HOUR)],
        ] as const) {
          await h.db.vendorProduct.create({
            data: {
              id,
              accountId: h.accountId,
              connectionId: h.eu.id,
              productId: p.id,
              vendorId: id,
              raw: {},
            },
          });
          await h.db.stockLevel.create({
            data: {
              accountId: h.accountId,
              vendorProductId: id,
              physical: 10,
              free: 10,
              sellable: 10,
              snapshotAt,
              source: "POLL",
            },
          });
        }
        const o = await h.order(p.id, 1, { status: "ACCEPTED", routed: h.eu.id });
        await h.shipment(o, h.eu.id, "ACCEPTED", 1, new Date(Date.now() - HOUR));
        return { expected: { [key(h.eu.id, p.id)]: 1 } };
      },
    },
    {
      name: "submittedAt null: updatedAt decides against the snapshot",
      setup: async (h) => {
        const p = await h.product({ [h.eu.id]: 50 }, new Date(Date.now() - 6 * HOUR));
        for (const [qty, updatedAt] of [
          [2, new Date(Date.now() - HOUR)],
          [4, new Date(Date.now() - 7 * HOUR)],
        ] as const) {
          const o = await h.order(p.id, qty, { status: "ACCEPTED", routed: h.eu.id });
          await h.db.fulfillment.create({
            data: {
              accountId: h.accountId,
              orderId: o.id,
              connectionId: h.eu.id,
              externalId: `RS-U-${qty}-${Math.random().toString(36).slice(2, 7)}`,
              status: "ACCEPTED",
              submittedAt: null,
              updatedAt,
              lines: { create: [{ orderLineId: o.lines[0]!.id, quantity: qty }] },
            },
          });
        }
        return { expected: { [key(h.eu.id, p.id)]: 2 } };
      },
    },
    {
      name: "an order with a cancelled and an active shipment is counted once, from the active one",
      setup: async (h) => {
        const p = await h.product({ [h.fhb.id]: 10 });
        const o = await h.order(p.id, 3, { routed: h.fhb.id });
        await h.shipment(o, h.fhb.id, "CANCELLED", 3);
        await h.shipment(o, h.fhb.id, "QUEUED", 3);
        return { expected: { [key(h.fhb.id, p.id)]: 3 } };
      },
    },
    {
      name: "a frozen product with orders: FROZEN_UNITS plus the orders (holds: false = the orders only)",
      setup: async (h) => {
        const p = await h.product({ [h.eu.id]: 7 });
        await h.order(p.id, 2, { routed: h.eu.id });
        for (const i of [0, 1])
          await h.db.skuIncident.create({
            data: {
              accountId: h.accountId,
              connectionId: h.eu.id,
              productId: p.id,
              fulfillmentId: `syn-fz-${i}`,
              quantity: 1,
            },
          });
        const k = key(h.eu.id, p.id);
        return { expected: { [k]: FROZEN_UNITS + 2 }, ordersOnly: { [k]: 2 } };
      },
    },
  ];

  it.each(cases)("$name", async ({ setup }) => {
    const h = await group(`tbl-${Math.random().toString(36).slice(2, 6)}`);
    const { args = {}, expected, ordersOnly } = await setup(h);
    const opts = args.excludeOrderIds ? { excludeOrderIds: args.excludeOrderIds } : {};
    const full = await crmReservations(h.accountId, args.only, opts);
    expect(Object.fromEntries(full)).toEqual(expected);
    const noHolds = await crmReservations(h.accountId, args.only, { ...opts, holds: false });
    expect(Object.fromEntries(noHolds)).toEqual(ordersOnly ?? expected);
    // The contributions are exactly what the orders' reservations sum, key by key.
    const sums = new Map<string, number>();
    for (const c of await reservationContributions(h.accountId, args.only, opts)) {
      const k = key(c.connectionId, c.productId);
      sums.set(k, (sums.get(k) ?? 0) + c.quantity);
    }
    expect(Object.fromEntries(sums)).toEqual(Object.fromEntries(noHolds));
  });
});
