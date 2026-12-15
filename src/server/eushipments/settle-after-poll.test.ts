import { beforeAll, describe, expect, it, vi } from "vitest";
import { systemDb } from "@/server/db/client";
import { settleAfterReferencePoll } from "./settle-after-poll";
import { euTestGroup, euTestOrder } from "./test-fixtures";

// After the one-shipment poll that follows „Номерът в склада е сменен“ (owner report 2026-12-15).
// Synthetic data only; the poll itself is not run here — the shipment is already DELIVERED, as the poll left it.
describe("settleAfterReferencePoll (DB)", () => {
  let a: Awaited<ReturnType<typeof euTestGroup>>;
  let b: Awaited<ReturnType<typeof euTestGroup>>;
  const db = () => systemDb();
  let n = 0;

  beforeAll(async () => {
    a = await euTestGroup("settle-poll-a");
    b = await euTestGroup("settle-poll-b");
  });

  /** A shipment that sits in an open case (as the sweep put it there) and is now DELIVERED. */
  async function deliveredInOpenCase(g: Awaited<ReturnType<typeof euTestGroup>>) {
    n++;
    const { order } = await euTestOrder(g, { number: `#SP${n}` });
    const since = new Date(Date.now() - 72 * 3_600_000);
    const f = await db().fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: order.id,
        connectionId: g.connection.id,
        externalId: `TST-SP${n}`,
        vendorReference: `WH-SP${n}`,
        status: "DELIVERED",
        rawStatus: "Delivered",
        submittedAt: since,
      },
    });
    // One open case per company + warehouse (as the sweep keeps it): reused while open.
    const openKey = `${g.company.id}:${g.connection.id}`;
    const c =
      (await db().warehouseCase.findFirst({ where: { accountId: g.accountId, openKey } })) ??
      (await db().warehouseCase.create({
        data: { accountId: g.accountId, companyId: g.company.id, connectionId: g.connection.id, openKey },
      }));
    const row = await db().warehouseCaseOrder.create({
      data: { accountId: g.accountId, caseId: c.id, orderId: order.id, fulfillmentId: f.id, since },
    });
    return { order, f, c, row };
  }

  it("a delivered shipment's case row is resolved as shipped and the empty case is closed", async () => {
    const x = await deliveredInOpenCase(a);
    const other = await deliveredInOpenCase(b);

    await expect(settleAfterReferencePoll(a.accountId, x.f.id)).resolves.toBeTypeOf("number");

    const row = await db().warehouseCaseOrder.findUniqueOrThrow({ where: { id: x.row.id } });
    expect(row.outcome).toBe("shipped");
    expect(row.resolvedAt).not.toBeNull();
    const c = await db().warehouseCase.findUniqueOrThrow({ where: { id: x.c.id } });
    expect(c.closedAt).not.toBeNull();
    expect(c.openKey).toBeNull();

    // Another account's case is untouched (every query is scoped by accountId).
    const otherRow = await db().warehouseCaseOrder.findUniqueOrThrow({ where: { id: other.row.id } });
    expect(otherRow).toMatchObject({ resolvedAt: null, outcome: null });
    const otherCase = await db().warehouseCase.findUniqueOrThrow({ where: { id: other.c.id } });
    expect(otherCase).toMatchObject({ closedAt: null, openKey: `${b.company.id}:${b.connection.id}` });
  });

  it("a missing fulfillment returns 0 and never throws", async () => {
    await expect(settleAfterReferencePoll(a.accountId, "missing-fulfillment-id")).resolves.toBe(0);
  });

  it("another account's fulfillment id is not found: 0, and its case stays open", async () => {
    const other = await deliveredInOpenCase(b);
    await expect(settleAfterReferencePoll(a.accountId, other.f.id)).resolves.toBe(0);
    const row = await db().warehouseCaseOrder.findUniqueOrThrow({ where: { id: other.row.id } });
    expect(row).toMatchObject({ resolvedAt: null, outcome: null });
    const c = await db().warehouseCase.findUniqueOrThrow({ where: { id: other.c.id } });
    expect(c.closedAt).toBeNull();
  });

  /** An open „stuck at ACCEPTED“ task on an order the poll found delivered. */
  async function stuckTask(x: Awaited<ReturnType<typeof deliveredInOpenCase>>, accountId: string) {
    await db().order.update({ where: { id: x.order.id }, data: { status: "DELIVERED" } });
    return db().alert.create({
      data: {
        accountId,
        kind: "order_stuck",
        isTask: true,
        severity: "WARNING",
        title: "stuck (synthetic)",
        body: "status=ACCEPTED",
        entityType: "Order",
        entityId: x.order.id,
      },
    });
  }

  it("the order's task whose cause is gone is closed at once, with a note", async () => {
    const x = await deliveredInOpenCase(a);
    const t = await stuckTask(x, a.accountId);
    await expect(settleAfterReferencePoll(a.accountId, x.f.id)).resolves.toBe(1);
    expect((await db().alert.findUniqueOrThrow({ where: { id: t.id } })).status).toBe("RESOLVED");
    const note = await db().alertNote.findFirstOrThrow({ where: { alertId: t.id, action: "auto_resolve" } });
    expect(note.note).toMatch(/^eushipments\.vendor_reference:/);
  });

  it("a failing case sync never throws and the order's tasks still settle", async () => {
    const x = await deliveredInOpenCase(a);
    const t = await stuckTask(x, a.accountId);
    const cases = await import("@/server/warehouse-cases/cases");
    const spy = vi.spyOn(cases, "syncWarehouseCases").mockRejectedValueOnce(new Error("boom"));
    try {
      await expect(settleAfterReferencePoll(a.accountId, x.f.id)).resolves.toBe(1);
      expect(spy).toHaveBeenCalledWith(a.accountId);
    } finally {
      spy.mockRestore();
    }
    expect((await db().alert.findUniqueOrThrow({ where: { id: t.id } })).status).toBe("RESOLVED");
  });
});
