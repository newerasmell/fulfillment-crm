import { beforeAll, describe, expect, it, vi } from "vitest";
import { ForbiddenError } from "@/server/auth/rbac";
import { systemDb } from "@/server/db/client";
import { processOutbound } from "@/server/outbox/outbox";
import type { CrmOrderStatus } from "@/generated/prisma/client";
import { listShipments } from "@/server/shipments";
import { EuShipmentJob, parseEuJob } from "./jobs";
import { pollEuCod, pollEuOrder, pollEuOrders } from "./read";
import { applyOrderHistory, confirmDeleteByNotFound } from "./statuses";
import {
  effectiveReference,
  referenceLabel,
  vendorReferenceClearOnly,
  vendorReferenceEditable,
} from "./reference";
import { euTestGroup, euTestOrder } from "./test-fixtures";
import { euShipmentsTransportFor } from "./transport";
import { setVendorReference } from "./vendor-reference";
import { queueEuOrderDeletion } from "./write";

// Synthetic data and a mocked euShipments only — tests never call the vendor (CLAUDE.md).
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
type Route = (path: string, body: Record<string, unknown> | undefined) => Response | Promise<Response>;

function vendor(routes: Record<string, Route>) {
  const calls: { path: string; method: string; body: Record<string, unknown> | undefined }[] = [];
  const fetchImpl = vi.fn(async (u: string, init?: RequestInit) => {
    const path = new URL(u).pathname.replace("/api/v1", "");
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    calls.push({ path, method: String(init?.method ?? "GET"), body });
    const key = Object.keys(routes).find((k) => path.startsWith(k));
    if (!key) throw new Error(`unexpected call ${path}`);
    return routes[key]!(path, body);
  });
  const clientOptions = { fetchImpl, sleep: async () => {} };
  return {
    calls,
    deps: { clientOptions },
    resolve: (c: { id: string; type: string }) => euShipmentsTransportFor(c, clientOptions),
    asked: () =>
      calls
        .filter((c) => c.path.startsWith("/fulfilment/orders-history"))
        .flatMap((c) => (c.body!.orders as { refNum: string }[]).map((o) => o.refNum)),
  };
}

const listed = (refNum: string, statuses: string[], awb: string | null = null) => ({
  refNum,
  awb,
  error: null,
  errorCode: null,
  statusesHistory: statuses.map((STATUS, i) => ({ ID: i + 1, STATUS, DATE: `2026-12-1${i} 10:00:00` })),
  items: [],
});
const notListed = (refNum: string) => ({
  refNum,
  awb: null,
  error: "Not found order with specified reference number!",
  errorCode: 404,
  statusesHistory: [],
  items: [],
});

describe("pure helpers", () => {
  it("effective reference = vendorReference ?? externalId; the label shows both", () => {
    expect(effectiveReference({ externalId: "TST-1", vendorReference: null })).toBe("TST-1");
    expect(effectiveReference({ externalId: "TST-1", vendorReference: "WH-9" })).toBe("WH-9");
    expect(referenceLabel({ externalId: "TST-1", vendorReference: "WH-9" })).toBe("TST-1 · в склада: WH-9");
    expect(referenceLabel({ externalId: "TST-1" })).toBe("TST-1");
    expect(vendorReferenceEditable({ connectionType: "EUSHIPMENTS", status: "ACCEPTED" })).toBe(true);
    expect(vendorReferenceEditable({ connectionType: "EUSHIPMENTS", status: "CANCELLED" })).toBe(false);
    expect(vendorReferenceEditable({ connectionType: "EUSHIPMENTS", status: "SUBMIT_FAILED" })).toBe(false);
    expect(vendorReferenceEditable({ connectionType: "FHB_V3", status: "ACCEPTED" })).toBe(false);
  });
});

describe("„Номерът в склада е сменен“ (DB)", () => {
  let g: Awaited<ReturnType<typeof euTestGroup>>;
  let n = 0;
  const shipment = async (over: { status?: CrmOrderStatus; ext?: string; vendorOrderId?: string } = {}) => {
    n++;
    const { order } = await euTestOrder(g, { number: `#V${n}` });
    return g.db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: order.id,
        connectionId: g.connection.id,
        externalId: over.ext ?? `TST-V${n}`,
        status: over.status ?? "ACCEPTED",
        vendorOrderId: over.vendorOrderId ?? null,
        submittedAt: new Date(Date.now() - 3600_000),
      },
    });
  };
  const outboundCount = () =>
    systemDb().outboundRequest.count({ where: { accountId: g.accountId, connectionId: g.connection.id } });

  beforeAll(async () => {
    g = await euTestGroup("vendor-ref");
  });

  it("records the reference, audits before/after, queues a one-shipment poll and never an outbound write", async () => {
    const f = await shipment();
    const before = await outboundCount();
    const enqueuePoll = vi.fn(async () => {});
    const r = await setVendorReference(g.owner, f.id, "  WH-renamed/77 ", "renamed in the cabinet", {
      enqueuePoll,
    });
    expect(r).toMatchObject({ vendorReference: "WH-renamed/77", effectiveReference: "WH-renamed/77" });
    expect(r.pollQueued).toBe(true);
    expect(enqueuePoll).toHaveBeenCalledWith({
      accountId: g.accountId,
      connectionId: g.connection.id,
      fulfillmentId: f.id,
    });
    const row = await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } });
    // externalId (our idempotency anchor) never changes.
    expect(row).toMatchObject({
      externalId: f.externalId,
      vendorReference: "WH-renamed/77",
      status: "ACCEPTED",
    });
    // Nothing was sent or queued for euShipments: no create, no resend.
    expect(await outboundCount()).toBe(before);
    const audit = await g.db.auditLog.findFirstOrThrow({
      where: { entityId: f.id, action: "eushipments.vendor_reference_set" },
    });
    expect(audit.userId).toBe(g.owner.userId);
    expect(audit.before).toMatchObject({ vendorReference: null, effectiveReference: f.externalId });
    expect(audit.after).toMatchObject({
      vendorReference: "WH-renamed/77",
      effectiveReference: "WH-renamed/77",
      externalId: f.externalId,
      reason: "renamed in the cabinet",
    });
  });

  it("polling asks orders-history by the override and applies the answer to the right shipment", async () => {
    const renamed = await shipment();
    const plain = await shipment();
    await setVendorReference(g.owner, renamed.id, "WH-POLL-1");
    // Answers keyed by refNum: the renamed one is delivered under its NEW reference; its old one is unknown there.
    const v = vendor({
      "/fulfilment/orders-history": (_p, body) =>
        json(
          (body!.orders as { refNum: string }[]).map(({ refNum }) =>
            refNum === "WH-POLL-1"
              ? listed(refNum, ["Information received", "Delivered"], "AWB-SYNTH-1")
              : refNum === plain.externalId
                ? listed(refNum, ["Information received"])
                : notListed(refNum),
          ),
        ),
    });
    await pollEuOrders(g.accountId, g.connection.id, v.deps);
    expect(v.asked()).toContain("WH-POLL-1");
    expect(v.asked()).not.toContain(renamed.externalId);
    expect(v.asked()).toContain(plain.externalId);
    const a = await g.db.fulfillment.findUniqueOrThrow({ where: { id: renamed.id } });
    expect(a).toMatchObject({ status: "DELIVERED", trackingNumbers: ["AWB-SYNTH-1"] });
    const b = await g.db.fulfillment.findUniqueOrThrow({ where: { id: plain.id } });
    expect(b.status).toBe("ACCEPTED");
    expect(b.trackingNumbers).toEqual([]);
    const t = await g.db.eushipmentsTracking.findUniqueOrThrow({ where: { fulfillmentId: renamed.id } });
    expect(t).toMatchObject({ referenceNumber: "WH-POLL-1", lastError: null });
  });

  it("the one-shipment poll asks only that shipment by its effective reference and only applies found answers", async () => {
    const f = await shipment();
    const other = await shipment();
    await setVendorReference(g.owner, f.id, "WH-ONE-1");
    const ordersSync = async () =>
      (await g.db.eushipmentsSync.findUnique({
        where: { connectionId_kind: { connectionId: g.connection.id, kind: "orders" } },
        select: { lastOkAt: true, lastStartedAt: true },
      })) ?? null;
    const syncBefore = await ordersSync();
    const missing = vendor({
      "/fulfilment/orders-history": (_p, body) =>
        json((body!.orders as { refNum: string }[]).map(({ refNum }) => notListed(refNum))),
    });
    const later = new Date(Date.now() + 2 * 3600_000);
    await pollEuOrder(g.accountId, g.connection.id, f.id, { ...missing.deps, now: later });
    await pollEuOrder(g.accountId, g.connection.id, f.id, { ...missing.deps, now: later });
    expect(missing.asked()).toEqual(["WH-ONE-1", "WH-ONE-1"]);
    expect(missing.asked()).not.toContain(other.externalId);
    // "Not found" from the one-shipment refresh counts for nothing: no streak, no task.
    const t = await g.db.eushipmentsTracking.findUnique({ where: { fulfillmentId: f.id } });
    expect(t?.lastError ?? null).toBeNull();
    expect(await g.db.alert.count({ where: { kind: "eushipments_not_found", entityId: f.id } })).toBe(0);
    // A found answer is applied.
    const found = vendor({
      "/fulfilment/orders-history": (_p, body) =>
        json(
          (body!.orders as { refNum: string }[]).map(({ refNum }) =>
            listed(refNum, ["Information received", "Packed"]),
          ),
        ),
    });
    await pollEuOrder(g.accountId, g.connection.id, f.id, { ...found.deps, now: later });
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).status).toBe("PROCESSING");
    // The connection's "orders" sync is not marked as polled by a one-shipment refresh.
    expect(await ordersSync()).toEqual(syncBefore);
  });

  it("the connection-wide poll: two „not found“ for the override open one task naming both references", async () => {
    const f = await shipment();
    await setVendorReference(g.owner, f.id, "WH-NF-1");
    const v = vendor({
      "/fulfilment/orders-history": (_p, body) =>
        json((body!.orders as { refNum: string }[]).map(({ refNum }) => notListed(refNum))),
    });
    const later = new Date(Date.now() + 2 * 3600_000);
    await pollEuOrders(g.accountId, g.connection.id, { ...v.deps, now: later });
    await pollEuOrders(g.accountId, g.connection.id, { ...v.deps, now: later });
    const task = await g.db.alert.findFirstOrThrow({
      where: { kind: "eushipments_not_found", entityId: f.id },
    });
    expect(task.title).toContain(`${f.externalId} · в склада: WH-NF-1`);
    expect(task.body).toContain("WH-NF-1");
    // A changed reference restarts the streak: one more "not found" does not count as the second.
    await setVendorReference(g.owner, f.id, "WH-NF-2");
    const t = await g.db.eushipmentsTracking.findUniqueOrThrow({ where: { fulfillmentId: f.id } });
    expect(t).toMatchObject({ referenceNumber: "WH-NF-2", lastError: null });
  });

  it("an answer asked for the old reference is not applied once the reference changed (stale)", async () => {
    const f = await shipment();
    await setVendorReference(g.owner, f.id, "WH-STALE-1");
    const r = await applyOrderHistory(
      g.accountId,
      f.id,
      listed(f.externalId, ["Information received", "Delivered"]) as never,
      new Date(),
      { expectRef: f.externalId },
    );
    expect(r.stale).toBe(true);
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).status).toBe("ACCEPTED");
  });

  it("two shipments known by one reference: neither is polled, one CRITICAL task", async () => {
    const a = await shipment();
    const b = await shipment();
    // Older data / a race: b's warehouse reference is a's externalId (the service would refuse it).
    await g.db.fulfillment.update({ where: { id: b.id }, data: { vendorReference: a.externalId } });
    const v = vendor({
      "/fulfilment/orders-history": (_p, body) =>
        json(
          (body!.orders as { refNum: string }[]).map(({ refNum }) =>
            listed(refNum, ["Information received", "Delivered"]),
          ),
        ),
    });
    await pollEuOrders(g.accountId, g.connection.id, v.deps);
    await pollEuOrders(g.accountId, g.connection.id, v.deps);
    expect(v.asked()).not.toContain(a.externalId);
    for (const id of [a.id, b.id])
      expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id } })).status).toBe("ACCEPTED");
    const tasks = await g.db.alert.findMany({
      where: { kind: "eushipments_reference_clash", entityId: { in: [a.id, b.id] } },
    });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ severity: "CRITICAL", isTask: true });
    expect(tasks[0]!.title).toContain(a.externalId);
    // The one-shipment refresh refuses to guess too.
    const one = vendor({ "/fulfilment/orders-history": () => json([]) });
    await pollEuOrder(g.accountId, g.connection.id, b.id, one.deps);
    expect(one.calls).toHaveLength(0);
    await g.db.fulfillment.update({ where: { id: b.id }, data: { vendorReference: null } });
  });

  it("refuses an unchanged, invalid, duplicate or conflicting reference", async () => {
    const f = await shipment();
    const other = await shipment();
    const third = await shipment();
    await setVendorReference(g.owner, third.id, "WH-TAKEN-1");
    const code = (ref: string | null) =>
      setVendorReference(g.owner, f.id, ref).then(
        () => "ok",
        (e: { code?: string }) => e.code,
      );
    expect(await code(f.externalId)).toBe("reference_unchanged"); // equals the current effective reference
    expect(await code("")).toBe("reference_unchanged"); // nothing to clear
    expect(await code("bad ref")).toBe("reference_invalid");
    expect(await code("ЛАТ-1")).toBe("reference_invalid");
    expect(await code("x".repeat(65))).toBe("reference_invalid");
    expect(await code(other.externalId)).toBe("reference_taken"); // another shipment's externalId
    expect(await code("WH-TAKEN-1")).toBe("reference_taken"); // another shipment's vendorReference
    expect(await code("WH-FREE-1")).toBe("ok");
    expect(await code("WH-FREE-1")).toBe("reference_unchanged");
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).vendorReference).toBe(
      "WH-FREE-1",
    );
  });

  it("clears back to our externalId (empty value or our own id), audited as a clear", async () => {
    const f = await shipment();
    await setVendorReference(g.owner, f.id, "WH-CLR-1");
    const r = await setVendorReference(g.owner, f.id, "", "warehouse renamed it back");
    expect(r).toMatchObject({ vendorReference: null, effectiveReference: f.externalId });
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).vendorReference).toBeNull();
    const audit = await g.db.auditLog.findFirstOrThrow({
      where: { entityId: f.id, action: "eushipments.vendor_reference_cleared" },
    });
    expect(audit.before).toMatchObject({ vendorReference: "WH-CLR-1" });
    expect(audit.after).toMatchObject({ vendorReference: null, effectiveReference: f.externalId });
    // Typing our own id also means "the warehouse uses ours again".
    await setVendorReference(g.owner, f.id, "WH-CLR-2");
    await setVendorReference(g.owner, f.id, f.externalId);
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).vendorReference).toBeNull();
  });

  it("only OWNER / ADMIN; never an operator, warehouse or viewer", async () => {
    const f = await shipment();
    for (const role of ["OPERATOR", "WAREHOUSE", "VIEWER"] as const)
      await expect(setVendorReference({ ...g.owner, role }, f.id, "WH-ROLE-1")).rejects.toBeInstanceOf(
        ForbiddenError,
      );
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).vendorReference).toBeNull();
    await expect(setVendorReference({ ...g.owner, role: "ADMIN" }, f.id, "WH-ROLE-1")).resolves.toMatchObject(
      {
        vendorReference: "WH-ROLE-1",
      },
    );
  });

  it("refuses shipments the warehouse does not have (yet) and FHB connections", async () => {
    for (const status of [
      "QUEUED",
      "SUBMITTING",
      "SUBMIT_FAILED",
      "UNKNOWN",
      "CANCELLED",
      "APPROVED",
    ] as const) {
      const f = await shipment({ status });
      await expect(setVendorReference(g.owner, f.id, `WH-ST-${status}`)).rejects.toMatchObject({
        code: "status_not_allowed",
      });
      expect(vendorReferenceEditable({ connectionType: "EUSHIPMENTS", status })).toBe(false);
    }
    for (const status of ["PROCESSING", "SHIPPED", "DELIVERED", "BLOCKED"] as const) {
      const f = await shipment({ status });
      await expect(setVendorReference(g.owner, f.id, `WH-ST-${status}`)).resolves.toMatchObject({
        vendorReference: `WH-ST-${status}`,
      });
      expect(vendorReferenceEditable({ connectionType: "EUSHIPMENTS", status })).toBe(true);
    }
    const fhb = await g.db.fulfillmentConnection.create({
      data: { accountId: g.accountId, companyId: g.company.id, type: "FHB_V3", name: "FHB test" },
    });
    const { order } = await euTestOrder(g, { number: "#VFHB" });
    const ff = await g.db.fulfillment.create({
      data: {
        accountId: g.accountId,
        orderId: order.id,
        connectionId: fhb.id,
        externalId: "TST-VFHB",
        status: "ACCEPTED",
      },
    });
    await expect(setVendorReference(g.owner, ff.id, "WH-FHB-1")).rejects.toMatchObject({
      code: "not_eushipments",
    });
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: ff.id } })).vendorReference).toBeNull();
  });

  it("another account can neither see nor change it, and its references never clash with ours", async () => {
    const f = await shipment();
    const other = await euTestGroup("vendor-ref-other");
    await expect(setVendorReference(other.owner, f.id, "WH-X-1")).rejects.toMatchObject({
      code: "not_found",
    });
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).vendorReference).toBeNull();
    // The same reference in another account (own connection) is no clash.
    const { order } = await euTestOrder(other, { number: "#VX" });
    const theirs = await other.db.fulfillment.create({
      data: {
        accountId: other.accountId,
        orderId: order.id,
        connectionId: other.connection.id,
        externalId: "TST-VX",
        status: "ACCEPTED",
      },
    });
    await setVendorReference(other.owner, theirs.id, "WH-SHARED-1");
    await expect(setVendorReference(g.owner, f.id, "WH-SHARED-1")).resolves.toMatchObject({
      vendorReference: "WH-SHARED-1",
    });
    // A company-scoped user outside the order's company sees nothing.
    await expect(
      setVendorReference({ ...g.owner, role: "ADMIN", companyScope: ["no-such-company"] }, f.id, "WH-SC-1"),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("cancel at the warehouse deletes by the override; the idempotency key stays ours", async () => {
    const f = await shipment();
    await setVendorReference(g.owner, f.id, "WH-DEL-1");
    const d = await queueEuOrderDeletion(g.owner, f.id);
    expect(d.request.idempotencyKey).toBe(`delete:${f.externalId}`);
    expect((d.request.payload as { ctx: { referenceNumber: string } }).ctx.referenceNumber).toBe("WH-DEL-1");
    const v = vendor({ "/orders-delete/": () => json({ error: false, message: "deleted", code: 200 }) });
    expect(await processOutbound(d.request.id, v.resolve)).toBe("SENT");
    expect(v.calls.map((c) => c.path)).toEqual(["/orders-delete/WH-DEL-1"]);
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).status).toBe("CANCELLED");
  });

  it("a concurrent save of one reference on two shipments: exactly one wins, the other is reference_taken", async () => {
    const a = await shipment();
    const b = await shipment();
    const both = await Promise.allSettled([
      setVendorReference(g.owner, a.id, "WH-RACE-1"),
      setVendorReference(g.owner, b.id, "WH-RACE-1"),
    ]);
    expect(both.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect((both.find((x) => x.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({
      code: "reference_taken",
    });
    expect(
      await g.db.fulfillment.count({
        where: { connectionId: g.connection.id, vendorReference: "WH-RACE-1" },
      }),
    ).toBe(1);
  });

  it("the unique index itself refuses a second shipment with the same warehouse reference", async () => {
    const a = await shipment();
    const b = await shipment();
    await g.db.fulfillment.update({ where: { id: a.id }, data: { vendorReference: "WH-UNIQ-1" } });
    await expect(
      g.db.fulfillment.update({ where: { id: b.id }, data: { vendorReference: "WH-UNIQ-1" } }),
    ).rejects.toMatchObject({ code: "P2002" });
    // NULL many times is fine (every shipment without an override).
    expect(
      await g.db.fulfillment.count({ where: { connectionId: g.connection.id, vendorReference: null } }),
    ).toBeGreaterThan(1);
  });

  it("check-cod-by-order asks by the override", async () => {
    const f = await shipment({ status: "DELIVERED" });
    await g.db.fulfillment.update({ where: { id: f.id }, data: { deliveredAt: new Date() } });
    await setVendorReference(g.owner, f.id, "WH-COD-1");
    const v = vendor({
      "/check-cod-by-order/WH-COD-1": () =>
        json({
          awbNumber: "AWB-COD-1",
          COD: "40.00",
          referenceNumber: "WH-COD-1",
          payedNumber: null,
          payedDate: null,
        }),
      "/check-cod-by-order/": () => new Response("null", { status: 200 }),
    });
    await pollEuCod(g.accountId, g.connection.id, v.deps);
    const paths = v.calls.map((c) => c.path);
    expect(paths).toContain("/check-cod-by-order/WH-COD-1");
    expect(paths).not.toContain(`/check-cod-by-order/${f.externalId}`);
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).codStatus).toBe("REGISTERED");
    const t = await g.db.eushipmentsTracking.findUniqueOrThrow({ where: { fulfillmentId: f.id } });
    expect(t).toMatchObject({ referenceNumber: "WH-COD-1", codAwb: "AWB-COD-1" });
  });

  it("delete read-back after a timeout asks orders-history by the override", async () => {
    const f = await shipment();
    await setVendorReference(g.owner, f.id, "WH-RB-1");
    const d = await queueEuOrderDeletion(g.owner, f.id);
    const v = vendor({
      "/orders-delete/": () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
      "/fulfilment/orders-history": (_p, body) =>
        json(
          (body!.orders as { refNum: string }[]).map(({ refNum }) =>
            refNum === "WH-RB-1" ? listed(refNum, ["Information received", "Deleted"]) : notListed(refNum),
          ),
        ),
    });
    expect(await processOutbound(d.request.id, v.resolve)).toBe("SENT");
    expect(v.calls[0]!.path).toBe("/orders-delete/WH-RB-1");
    expect(v.asked()).toEqual(["WH-RB-1"]);
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).status).toBe("CANCELLED");
  });

  it("a refused delete is proven gone only by orders-history for the override with our AWB", async () => {
    const f = await shipment();
    await g.db.fulfillment.update({ where: { id: f.id }, data: { trackingNumbers: ["AWB-AD-1"] } });
    await setVendorReference(g.owner, f.id, "WH-AD-1");
    const d = await queueEuOrderDeletion(g.owner, f.id);
    const v = vendor({
      "/orders-delete/": () => json({ error: "The order cannot be deleted" }, 400),
      "/get-status/": () => json({ status: "Information received" }),
      "/fulfilment/orders-history": (_p, body) =>
        json(
          (body!.orders as { refNum: string }[]).map(({ refNum }) =>
            refNum === "WH-AD-1"
              ? listed(refNum, ["Information received", "Deleted"], "AWB-AD-1")
              : notListed(refNum),
          ),
        ),
    });
    expect(await processOutbound(d.request.id, v.resolve)).toBe("SENT");
    expect(v.calls[0]!.path).toBe("/orders-delete/WH-AD-1");
    expect(v.asked()).toContain("WH-AD-1");
    expect(v.asked()).not.toContain(f.externalId);
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } })).status).toBe("CANCELLED");
  });

  it("the one-shipment job payload is Zod-parsed", () => {
    const ok = { accountId: "acc", connectionId: "con", fulfillmentId: "ful" };
    expect(parseEuJob(EuShipmentJob, ok, "q")).toEqual(ok);
    expect(() => parseEuJob(EuShipmentJob, { accountId: "acc", connectionId: "con" }, "q")).toThrow(
      /malformed/,
    );
    expect(() => parseEuJob(EuShipmentJob, { ...ok, fulfillmentId: "" }, "q")).toThrow(/malformed/);
  });

  it("Товарителници search finds a shipment by its warehouse reference", async () => {
    const f = await shipment();
    await setVendorReference(g.owner, f.id, "WH-SEARCH-77");
    const rows = (await listShipments(g.owner, { q: "wh-search-77" })).rows;
    expect(rows.map((r) => r.id)).toEqual([f.id]);
  });

  it("a reference change and a cancel at the same moment: the delete always carries the current reference", async () => {
    for (let i = 0; i < 4; i++) {
      const f = await shipment();
      const [renamed, deleted] = await Promise.allSettled([
        setVendorReference(g.owner, f.id, `WH-IL-${n}`),
        queueEuOrderDeletion(g.owner, f.id),
      ]);
      expect(deleted.status).toBe("fulfilled");
      if (renamed.status === "rejected") expect(renamed.reason).toMatchObject({ code: "cancel_in_flight" });
      const row = await g.db.fulfillment.findUniqueOrThrow({ where: { id: f.id } });
      const req = await g.db.outboundRequest.findFirstOrThrow({
        where: { fulfillmentId: f.id, operation: "eushipments.deleteOrder" },
      });
      expect((req.payload as { ctx: { referenceNumber: string } }).ctx.referenceNumber).toBe(
        effectiveReference(row),
      );
    }
  });

  it("a cancelled shipment's reference can always be cleared, never set; it never clashes", async () => {
    const live = await shipment();
    const gone = await shipment();
    await setVendorReference(g.owner, gone.id, `WH-GONE-${n}`);
    await g.db.fulfillment.update({ where: { id: gone.id }, data: { status: "CANCELLED" } });
    expect(
      vendorReferenceClearOnly({ connectionType: "EUSHIPMENTS", status: "CANCELLED", vendorReference: "X" }),
    ).toBe(true);
    expect(
      vendorReferenceClearOnly({ connectionType: "EUSHIPMENTS", status: "CANCELLED", vendorReference: null }),
    ).toBe(false);
    expect(
      vendorReferenceClearOnly({ connectionType: "EUSHIPMENTS", status: "ACCEPTED", vendorReference: "X" }),
    ).toBe(false);
    await expect(setVendorReference(g.owner, gone.id, `WH-GONE-${n}-2`)).rejects.toMatchObject({
      code: "status_not_allowed",
    });
    // A cancelled shipment known by a live one's externalId (older data): the live one is polled, no clash task.
    await g.db.fulfillment.update({ where: { id: gone.id }, data: { vendorReference: live.externalId } });
    const v = vendor({
      "/fulfilment/orders-history": (_p, body) =>
        json(
          (body!.orders as { refNum: string }[]).map(({ refNum }) =>
            refNum === live.externalId
              ? listed(refNum, ["Information received", "Packed"])
              : notListed(refNum),
          ),
        ),
    });
    await pollEuOrders(g.accountId, g.connection.id, v.deps);
    expect(v.asked()).toContain(live.externalId);
    expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: live.id } })).status).toBe("PROCESSING");
    expect(
      await g.db.alert.count({
        where: { kind: "eushipments_reference_clash", entityId: { in: [live.id, gone.id] } },
      }),
    ).toBe(0);
    // Clearing works in CANCELLED (and is audited).
    await expect(setVendorReference(g.owner, gone.id, "")).resolves.toMatchObject({ vendorReference: null });
    expect(
      await g.db.auditLog.count({
        where: { entityId: gone.id, action: "eushipments.vendor_reference_cleared" },
      }),
    ).toBe(1);
  });

  it("delete confirmation: a missing / empty / non-string reference on the request means our externalId", async () => {
    for (const payload of [
      { ctx: { referenceNumber: 123 } },
      { ctx: { referenceNumber: "" } },
      { ctx: {} },
    ]) {
      const f = await shipment();
      await g.db.order.update({ where: { id: f.orderId }, data: { status: "ACCEPTED" } });
      await g.db.outboundRequest.create({
        data: {
          accountId: g.accountId,
          connectionId: g.connection.id,
          operation: "eushipments.deleteOrder",
          idempotencyKey: `delete:${f.externalId}`,
          payload,
          status: "UNCERTAIN",
          fulfillmentId: f.id,
        },
      });
      const later = new Date(Date.now() + 60_000);
      // Known by another reference now: the legacy request addressed the externalId, so it proves nothing.
      await g.db.fulfillment.update({ where: { id: f.id }, data: { vendorReference: `WH-LEG-${n}` } });
      expect(await confirmDeleteByNotFound(g.accountId, f.id, later)).toBe(false);
      await g.db.fulfillment.update({ where: { id: f.id }, data: { vendorReference: null } });
      expect(await confirmDeleteByNotFound(g.accountId, f.id, later)).toBe(true);
    }
  });
});
