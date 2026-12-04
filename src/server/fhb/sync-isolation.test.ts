import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import examples from "@/integrations/fhb-v3/__fixtures__/openapi-examples.json";
import { FhbOrderListItem } from "@/integrations/fhb-v3/schemas";
import { euTestGroup, euTestOrder } from "@/server/eushipments/test-fixtures";
import { saveCredential } from "@/server/security/credentials";
import { applyFhbOrderView } from "./apply";
import { refreshFhbOrder, syncFhbRma, upsertFhbOrders } from "./sync";

// The apply step is replaced so a shipment can be made to fail on purpose; the sync around it is real (DB).
vi.mock("./apply", async (importOriginal) => {
  const original = await importOriginal<typeof import("./apply")>();
  return { ...original, applyFhbOrderView: vi.fn() };
});
const apply = vi.mocked(applyFhbOrderView);

const ex = examples as unknown as Record<string, Record<string, unknown>>;
const item = (id: string) =>
  FhbOrderListItem.parse({ ...ex["POST /order 200 response"], id, status: "sent" });

describe("FHB orders sync: one shipment that cannot be applied does not stop the others", () => {
  let g: Awaited<ReturnType<typeof euTestGroup>>;
  let connectionId: string;
  const ids = ["ISO-1", "ISO-2", "ISO-3", "ISO-4", "ISO-5", "ISO-6"];
  const fulfillmentOf = new Map<string, string>();
  const ctx = () => ({ accountId: g.accountId, connectionId, now: new Date() });

  beforeAll(async () => {
    g = await euTestGroup("fhb-isolation");
    const cred = await saveCredential(g.db, g.accountId, { label: "fhb", secret: "test-secret-not-real" });
    connectionId = (
      await g.db.fulfillmentConnection.create({
        data: {
          accountId: g.accountId,
          companyId: g.company.id,
          type: "FHB_V3",
          name: "FHB iso",
          credentialId: cred.id,
        },
      })
    ).id;
    for (const externalId of ids) {
      const { order } = await euTestOrder(g);
      const f = await g.db.fulfillment.create({
        data: {
          accountId: g.accountId,
          orderId: order.id,
          connectionId,
          externalId,
          status: "ACCEPTED",
          rawStatus: "pending",
        },
      });
      fulfillmentOf.set(externalId, f.id);
    }
  });

  beforeEach(() => {
    apply.mockReset(); // (a block: a returned function would be run as a cleanup hook)
  });

  it("a failing shipment gets one task; the rest of the page is applied", async () => {
    apply.mockImplementation(async (_a, _c, view) => {
      if (view.id === "ISO-1")
        throw new Error("crm_two_active_shipments: order x already has an active shipment");
      return null;
    });
    const r = await upsertFhbOrders(ctx(), [item("ISO-1"), item("ISO-2"), item("ISO-3")], { source: "test" });
    expect(r).toEqual({ applied: 2, failed: 1 });
    expect(apply).toHaveBeenCalledTimes(3);
    const tasks = () =>
      g.db.alert.findMany({ where: { kind: "fhb_apply_failed", status: { not: "RESOLVED" } } });
    expect((await tasks()).map((t) => t.entityId)).toEqual([fulfillmentOf.get("ISO-1")]);
    expect((await tasks())[0]).toMatchObject({ severity: "CRITICAL", isTask: true });
    // The same failure on the next run: still one task.
    await upsertFhbOrders(ctx(), [item("ISO-1")], { source: "test" });
    expect(await tasks()).toHaveLength(1);
  });

  it("a database outage is not swallowed: the job fails and is retried", async () => {
    apply.mockRejectedValue(Object.assign(new Error("Can't reach database server"), { code: "P1001" }));
    await expect(upsertFhbOrders(ctx(), [item("ISO-2")], { source: "test" })).rejects.toThrow();
    apply.mockRejectedValue(new Error("deadlock detected"));
    await expect(upsertFhbOrders(ctx(), [item("ISO-2")], { source: "test" })).rejects.toThrow();
  });

  it("rma reports how many returns were not applied; a single-order refresh fails when its order was not", async () => {
    apply.mockImplementation(async (_a, _c, view) => {
      if (view.id === "ISO-4") throw new Error("crm_two_active_shipments");
      return null;
    });
    const client = {
      rmaList: async () => ({ total: 2, items: [item("ISO-4"), item("ISO-5")] }),
      getOrder: async () => ({ ...item("ISO-4") }),
    };
    const r = await syncFhbRma({ ...ctx(), client } as never, null);
    expect(r.failed).toBe(1);
    await expect(refreshFhbOrder({ ...ctx(), client } as never, "ISO-4")).rejects.toThrow("apply_failed");
  });

  it("the same failure on many shipments fails the sync (a bug of ours), instead of paging per shipment", async () => {
    apply.mockRejectedValue(new TypeError("cannot read properties of undefined"));
    await expect(upsertFhbOrders(ctx(), ids.slice(1).map(item), { source: "test" })).rejects.toThrow(
      TypeError,
    );
  });
});
