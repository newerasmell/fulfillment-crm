import { beforeAll, describe, expect, it } from "vitest";
import examples from "@/integrations/fhb-v3/__fixtures__/openapi-examples.json";
import { ForbiddenError } from "@/server/auth/rbac";
import { createFhbConnection } from "@/server/fhb/connection";
import { nextFhbExternalId } from "@/server/fhb/orders";
import { createFhbTransportResolver } from "@/server/fhb/transport";
import { euShipmentsTransportFor } from "@/server/eushipments/transport";
import { saveCredential } from "@/server/security/credentials";
import { withAccountTransaction } from "@/server/db/client";
import { checkOrder } from "@/server/checks";
import { euTestGroup, euTestOrder } from "@/server/eushipments/test-fixtures";
import { applyOrderHistory } from "@/server/eushipments/statuses";
import { setVendorReference } from "@/server/eushipments/vendor-reference";
import { fulfillOrder } from "@/server/fulfill";
import { processOutbound } from "@/server/outbox/outbox";
import type { OutboundTransport, TransportResolver } from "@/server/outbox/transport";
import { transitionOrder } from "@/server/pipeline";
import { decideOrder } from "@/server/review";
import {
  MAX_READBACKS,
  WAITING_REMINDER_MS,
  clearWarehouseChoice,
  isTwoActiveShipments,
  processReroute,
  requestReroute,
  requestWarehouseCancel,
  confirmWarehouseCancelByHand,
  rerouteView,
  setWarehouseChoice,
  warehouseOptions,
  warehouseReasonCodes,
} from "./index";

// Synthetic data only. No vendor is called: the outbox sender runs the REAL euShipments / FHB adapters against
// mocked HTTP (so their effects — an accepted delete marks the shipment CANCELLED — run as in production), or a
// fake transport where only the outbox outcome matters.

type G = Awaited<ReturnType<typeof euTestGroup>>;

const jsonRes = (body: unknown, status = 200) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const histItem = (ref: string, status: string) => ({
  refNum: ref,
  awb: null,
  error: null,
  errorCode: null,
  statusesHistory: [{ ID: 1, STATUS: status, DATE: "2026-11-02 10:00:00", DATE_CREATED: null }],
  items: [],
});
const timeoutErr = () => {
  throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
};

/** Mocked euShipments: DELETE /orders-delete/{ref} and POST /fulfilment/orders-history (per reference). */
function euVendor(
  o: {
    del?: () => Response;
    /** What orders-history shows for a deleted reference (default "Deleted"); "down" throws. */
    afterDelete?: string;
    history?: "down";
    /** euShipments order id → our reference, for DELETE /orders/{id}. */
    idToRef?: Record<string, string>;
    /** References already deleted in the cabinet (orders-history ends in "Deleted"). */
    preDeleted?: string[];
    /** The AWB orders-history shows for every reference. */
    histAwb?: string | null;
    /** GET /get-status/{awb}: the status per AWB ("down" throws); unlisted AWBs are an unexpected call. */
    awbStatus?: Record<string, string>;
  } = {},
) {
  const deleted = new Set<string>(o.preDeleted ?? []);
  const calls: string[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname.replace("/api/v1", "");
    calls.push(path);
    if (path.startsWith("/orders-delete/")) {
      if (o.del) return o.del();
      deleted.add(decodeURIComponent(path.slice("/orders-delete/".length)));
      return jsonRes({ error: null, message: "deleted" });
    }
    // By euShipments' own order id (the CRM sends it when the create returned one).
    const byId = /^\/orders\/(\d+)$/.exec(path);
    if (byId && init?.method === "DELETE") {
      if (o.del) return o.del();
      const ref = o.idToRef?.[byId[1]!];
      if (ref) deleted.add(ref);
      return jsonRes({ error: false, message: "The order was deleted successfully.", code: 200 });
    }
    if (path.startsWith("/get-status/") && o.awbStatus) {
      const status = o.awbStatus[decodeURIComponent(path.slice("/get-status/".length))];
      if (status === undefined || status === "down") throw new Error("down");
      return jsonRes({ status });
    }
    if (path.startsWith("/fulfilment/orders-history")) {
      if (o.history === "down") throw new Error("down");
      const body = JSON.parse(String(init!.body)) as { orders: { refNum: string }[] };
      return jsonRes(
        body.orders.map(({ refNum }) => ({
          ...histItem(refNum, deleted.has(refNum) ? (o.afterDelete ?? "Deleted") : "Information received"),
          awb: o.histAwb ?? null,
        })),
      );
    }
    throw new Error(`unexpected call ${path}`);
  };
  const resolve: TransportResolver = (c) => euShipmentsTransportFor(c, { fetchImpl, sleep: async () => {} });
  return { calls, resolve };
}

const ex = examples as unknown as Record<string, Record<string, unknown>>;

/** Mocked FHB v3: login, DELETE /order (204) and GET /order (404 once deleted, or still the view). */
function fhbVendor(o: { getAfterDelete?: "gone" | "still" } = {}) {
  const deleted = new Set<string>();
  const calls: string[] = [];
  const fetchImpl = async (u: string, init: RequestInit = {}) => {
    const url = new URL(u);
    if (url.pathname === "/v3/login") return jsonRes({ token: "t", expiration: "2099-01-01T00:00:00+0000" });
    const key = `${init.method ?? "GET"} ${url.pathname.replace("/v3", "")}`;
    const id = url.searchParams.get("id") ?? "";
    calls.push(`${key} ${id}`);
    if (key === "DELETE /order") {
      deleted.add(id);
      return new Response(null, { status: 204 });
    }
    if (key === "GET /order") {
      if (deleted.has(id) && (o.getAfterDelete ?? "gone") === "gone")
        return jsonRes({ message: "Not found" }, 404);
      return jsonRes({ ...ex["POST /order 200 response"], id, status: "pending" });
    }
    throw new Error(`unexpected ${key}`);
  };
  const resolve = createFhbTransportResolver({ fetchImpl, sleep: async () => {}, random: () => 0 });
  return { calls, resolve };
}

/** Both real adapters with mocked HTTP. */
const vendors =
  (eu = euVendor(), fhb = fhbVendor()): TransportResolver =>
  (c) =>
    c.type === "FHB_V3" ? fhb.resolve(c) : eu.resolve(c);

const fake =
  (t: Partial<OutboundTransport>): TransportResolver =>
  () => ({
    send: async () => ({ outcome: "accepted", response: { ok: true } }),
    readBack: async () => ({ found: true, response: { gone: true } }),
    ...t,
  });

describe("manual warehouse choice and reroute (P4-09)", () => {
  let g: G;
  let n = 7000;
  let connB: { id: string };
  let connC: { id: string };
  let connOff: { id: string };
  /** euShipments, sister company, SAME credential (token) as A but another companyId. */
  let connShared: { id: string };
  let fhb1: { id: string; credentialId: string | null };
  /** FHB, another company, same FHB credential (account) as fhb1. */
  let fhb2: { id: string };
  let operator: G["owner"];
  let viewer: G["owner"];
  let admin: G["owner"];

  async function stockAt(connectionId: string, productId: string, qty: number) {
    const vendorId = `REF-${++n}`;
    // FHB needs a synced, active product mirror (lastSyncAt + raw view); euShipments ignores it.
    const fhb = connectionId === fhb1?.id || connectionId === fhb2?.id;
    const vp = await g.db.vendorProduct.create({
      data: {
        accountId: g.accountId,
        connectionId,
        productId,
        vendorId,
        ...(fhb ? { lastSyncAt: new Date(), raw: { id: vendorId, type: "single" } } : {}),
      },
    });
    await g.db.stockLevel.create({
      data: {
        accountId: g.accountId,
        vendorProductId: vp.id,
        physical: qty,
        free: qty,
        sellable: qty,
        snapshotAt: new Date(),
        source: "POLL",
      },
    });
  }

  /** A checked order with stock at A and B (routing picks A, the selling company's own warehouse). */
  async function checkedOrder(opts: { stockB?: number } = {}) {
    const { order, product } = await euTestOrder(g, { number: `#${++n}` });
    await stockAt(g.connection.id, product.id, 50);
    await stockAt(connB.id, product.id, opts.stockB ?? 50);
    await stockAt(connC.id, product.id, 50);
    await g.db.order.update({ where: { id: order.id }, data: { status: "IMPORTED" } });
    const c = await checkOrder(g.accountId, order.id, { actor: { kind: "system" } });
    expect(c.connectionId).toBe(g.connection.id);
    return { order, product };
  }

  const approve = (orderId: string) =>
    decideOrder(g.owner, {
      orderId,
      decision: "approve",
      reasonCode: null,
      reasonText: null,
      openedAt: null,
    });

  /** Sent and accepted at A (synthetic: as if the outbox had sent it and the vendor answered). */
  async function sentAtA(raw = "Information received") {
    const { order, product } = await checkedOrder();
    await approve(order.id);
    const r = await fulfillOrder(g.owner, order.id);
    expect(r.status).toBe("QUEUED");
    const f = await g.db.fulfillment.findFirstOrThrow({ where: { orderId: order.id } });
    await g.db.outboundRequest.update({ where: { id: r.requestId! }, data: { status: "SENT" } });
    await g.db.fulfillment.update({
      where: { id: f.id },
      data: { status: "ACCEPTED", rawStatus: raw, submittedAt: new Date() },
    });
    await transitionOrder(g.accountId, {
      orderId: order.id,
      to: "ACCEPTED",
      cause: "vendor",
      actor: { kind: "system" },
    });
    return { order, fulfillment: f, product };
  }

  const setMode = (id: string, liveMode: "READ_ONLY" | "DRY_RUN" | "CANARY" | "LIVE") =>
    g.db.fulfillmentConnection.update({ where: { id }, data: { liveMode } });

  const reroute = (orderId: string, by = g.owner) =>
    requestReroute(by, { orderId, toConnectionId: connB.id, reasonCode: "no_stock" });

  beforeAll(async () => {
    g = await euTestGroup("override");
    await g.db.countrySetting.create({ data: { accountId: g.accountId, country: "BG", currency: "EUR" } });
    const line = await g.db.productLine.create({ data: { accountId: g.accountId, name: "Козметика" } });
    const other = await g.db.productLine.create({ data: { accountId: g.accountId, name: "Текстил" } });
    await g.db.company.update({ where: { id: g.company.id }, data: { lineId: line.id } });
    const sister = await g.db.company.create({
      data: { accountId: g.accountId, name: "Сестринска фирма", lineId: line.id },
    });
    const foreign = await g.db.company.create({
      data: { accountId: g.accountId, name: "Друга линия", lineId: other.id },
    });
    // B is another euShipments account (its own token): the same reference is free there.
    const credB = await saveCredential(g.db, g.accountId, {
      label: "eu B",
      secret: "test-token-not-real-0002",
    });
    const base = {
      accountId: g.accountId,
      type: "EUSHIPMENTS" as const,
      credentialId: credB.id,
      vendorIds: { companyId: 334 },
      liveMode: "LIVE" as const,
    };
    connB = await g.db.fulfillmentConnection.create({
      data: { ...base, companyId: sister.id, name: "euShipments сестра" },
    });
    connShared = await g.db.fulfillmentConnection.create({
      data: {
        ...base,
        credentialId: g.connection.credentialId,
        vendorIds: { companyId: 335 },
        companyId: sister.id,
        name: "euShipments сестра (общ акаунт)",
      },
    });
    const f1 = await createFhbConnection(g.owner, {
      companyId: sister.id,
      name: "FHB сестра",
      appId: "test-app",
      secret: "test-secret",
      skuPrefix: "R",
    });
    fhb1 = await g.db.fulfillmentConnection.update({ where: { id: f1.id }, data: { liveMode: "LIVE" } });
    fhb2 = await g.db.fulfillmentConnection.create({
      data: {
        accountId: g.accountId,
        type: "FHB_V3",
        name: "FHB друга фирма (общ акаунт)",
        companyId: g.company.id,
        credentialId: fhb1.credentialId,
        liveMode: "LIVE",
      },
    });
    connC = await g.db.fulfillmentConnection.create({
      data: { ...base, companyId: foreign.id, name: "euShipments друга линия" },
    });
    connOff = await g.db.fulfillmentConnection.create({
      data: { ...base, companyId: sister.id, name: "euShipments изключен", enabled: false },
    });
    operator = { ...g.owner, role: "OPERATOR" };
    viewer = { ...g.owner, role: "VIEWER" };
    admin = { ...g.owner, role: "ADMIN" };
  });

  describe("Изпрати от (before sending)", () => {
    it("lists only enabled warehouses of the order's product line, with stock and the cross-company marker", async () => {
      const { order } = await checkedOrder({ stockB: 1 });
      const options = await warehouseOptions(g.owner, order.id);
      const ids = options.map((o) => o.id);
      expect(ids).toContain(g.connection.id);
      expect(ids).toContain(connB.id);
      expect(ids).not.toContain(connC.id); // another line sells other goods
      expect(ids).not.toContain(connOff.id);
      const b = options.find((o) => o.id === connB.id)!;
      expect(b.crossCompany).toBe(true);
      expect(b.stock.status).toBe("insufficient"); // 2 needed, 1 there
      expect(options.find((o) => o.id === g.connection.id)!.crossCompany).toBe(false);
    });

    it("the default reason list: няма наличност, по-бърза доставка, клиентът поиска, друго", async () => {
      const codes = (await warehouseReasonCodes(g.accountId)).map((c) => c.code);
      expect(codes).toEqual([
        "no_stock",
        "faster_delivery",
        "customer_requested",
        "sent_by_mistake",
        "other",
      ]);
    });

    it("needs a reason (and text for Друго), an eligible warehouse and orders.review", async () => {
      const { order } = await checkedOrder();
      const base = { orderId: order.id, connectionId: connB.id };
      await expect(setWarehouseChoice(g.owner, base)).rejects.toMatchObject({ code: "reason_required" });
      await expect(setWarehouseChoice(g.owner, { ...base, reasonCode: "other" })).rejects.toMatchObject({
        code: "reason_text_required",
      });
      await expect(setWarehouseChoice(g.owner, { ...base, reasonCode: "all_ok" })).rejects.toMatchObject({
        code: "reason_invalid",
      });
      await expect(
        setWarehouseChoice(g.owner, { ...base, connectionId: connC.id, reasonCode: "no_stock" }),
      ).rejects.toMatchObject({ code: "connection_not_eligible" });
      await expect(setWarehouseChoice(viewer, { ...base, reasonCode: "no_stock" })).rejects.toBeInstanceOf(
        ForbiddenError,
      );
      expect(await g.db.orderWarehouseChoice.count({ where: { orderId: order.id } })).toBe(0);
    });

    it("stores the choice, re-runs the checks for it and binds approval + Fulfill to it", async () => {
      const { order } = await checkedOrder();
      const r = await setWarehouseChoice(operator, {
        orderId: order.id,
        connectionId: connB.id,
        reasonCode: "faster_delivery",
      });
      expect(r.connectionId).toBe(connB.id);
      const check = await g.db.orderCheck.findFirstOrThrow({ where: { orderId: order.id } });
      expect(check.connectionId).toBe(connB.id);
      expect(check.ruleId).toBeNull();
      const routing = check.routing as {
        via: string;
        crossCompany: boolean;
        manual: Record<string, unknown>;
      };
      expect(routing.via).toBe("manual");
      expect(routing.crossCompany).toBe(true);
      expect(routing.manual).toMatchObject({
        via: "manual",
        userId: g.owner.userId,
        reasonCode: "faster_delivery",
        routed: { connectionId: g.connection.id },
      });
      const ev = await g.db.orderEvent.findFirstOrThrow({
        where: { orderId: order.id, cause: "warehouse_choice" },
      });
      expect(ev.meta).toMatchObject({ connectionId: connB.id, fromConnectionId: g.connection.id });
      expect(
        await g.db.auditLog.count({ where: { entityId: order.id, action: "order.warehouse_choice" } }),
      ).toBe(1);
      expect(await g.db.review.count({ where: { orderId: order.id, decision: "REROUTE" } })).toBe(1);

      // A later background re-check keeps the choice.
      await g.db.order.update({ where: { id: order.id }, data: { status: "IMPORTED" } });
      await checkOrder(g.accountId, order.id, { actor: { kind: "system" } });
      expect((await g.db.orderCheck.findFirstOrThrow({ where: { orderId: order.id } })).connectionId).toBe(
        connB.id,
      );

      await approve(order.id);
      const f = await fulfillOrder(g.owner, order.id);
      expect(f).toMatchObject({ status: "QUEUED", connectionId: connB.id });
      const shipments = await g.db.fulfillment.findMany({ where: { orderId: order.id } });
      expect(shipments.map((s) => s.connectionId)).toEqual([connB.id]);
    });

    it("changing the warehouse of an APPROVED order reopens it; the old approval can no longer be used", async () => {
      const { order } = await checkedOrder();
      await approve(order.id);
      await setWarehouseChoice(g.owner, {
        orderId: order.id,
        connectionId: connB.id,
        reasonCode: "no_stock",
      });
      const o = await g.db.order.findUniqueOrThrow({ where: { id: order.id } });
      expect(o.status).not.toBe("APPROVED");
      expect(await fulfillOrder(g.owner, order.id)).toMatchObject({ status: "SKIPPED" });
      // The pipeline guard still refuses an approval meant for the other warehouse.
      await expect(
        transitionOrder(g.accountId, {
          orderId: order.id,
          to: "APPROVED",
          cause: "approve",
          actor: { kind: "user", userId: g.owner.userId },
          meta: { connectionId: g.connection.id },
        }),
      ).rejects.toMatchObject({ code: "transition_guard:check_connection_mismatch" });
    });

    it("clearing the choice returns to the routing decision", async () => {
      const { order } = await checkedOrder();
      await setWarehouseChoice(g.owner, {
        orderId: order.id,
        connectionId: connB.id,
        reasonCode: "no_stock",
      });
      const r = await clearWarehouseChoice(g.owner, order.id);
      expect(r.connectionId).toBe(g.connection.id);
      expect(await g.db.orderWarehouseChoice.count({ where: { orderId: order.id } })).toBe(0);
      const check = await g.db.orderCheck.findFirstOrThrow({ where: { orderId: order.id } });
      expect((check.routing as { via: string }).via).not.toBe("manual");
      await expect(clearWarehouseChoice(g.owner, order.id)).rejects.toMatchObject({ code: "no_choice" });
    });

    it("a chosen warehouse that is switched off later blocks the order instead of silently re-routing", async () => {
      const { order } = await checkedOrder();
      await setWarehouseChoice(g.owner, {
        orderId: order.id,
        connectionId: connB.id,
        reasonCode: "no_stock",
      });
      await g.db.fulfillmentConnection.update({ where: { id: connB.id }, data: { enabled: false } });
      try {
        await g.db.order.update({ where: { id: order.id }, data: { status: "IMPORTED" } });
        const c = await checkOrder(g.accountId, order.id, { actor: { kind: "system" } });
        expect(c.connectionId).toBe(connB.id);
        expect(c.findings.map((f) => f.code)).toContain("routing.chosen_connection_disabled");
        expect(c.status).toBe("NEEDS_REVIEW");
      } finally {
        await g.db.fulfillmentConnection.update({ where: { id: connB.id }, data: { enabled: true } });
      }
    });

    it("is refused once the order is queued or at a warehouse", async () => {
      const { order } = await sentAtA();
      await expect(
        setWarehouseChoice(g.owner, { orderId: order.id, connectionId: connB.id, reasonCode: "no_stock" }),
      ).rejects.toMatchObject({ code: "choice_not_allowed" });
    });
  });

  describe("Пренасочи (after sending)", () => {
    it("OWNER/ADMIN only, and only while the old warehouse can still cancel", async () => {
      const { order } = await sentAtA();
      await expect(reroute(order.id, operator)).rejects.toBeInstanceOf(ForbiddenError);
      const packed = await sentAtA("Packed");
      await expect(reroute(packed.order.id)).rejects.toMatchObject({ code: "not_cancellable" });
      const old = await sentAtA();
      await g.db.fulfillment.update({
        where: { id: old.fulfillment.id },
        data: { submittedAt: new Date(Date.now() - 15 * 24 * 3600_000) },
      });
      await expect(reroute(old.order.id)).rejects.toMatchObject({ code: "not_cancellable" });
      const view = await rerouteView(operator, order.id);
      expect(view.canReroute).toBe(false);
      const targets = (await rerouteView(admin, order.id)).targets.map((t) => t.id);
      expect(targets).toContain(connB.id);
      expect(targets).not.toContain(connShared.id); // same euShipments account as A: the reference is used
      expect(targets).not.toContain(g.connection.id);
      expect(await g.db.orderReroute.count({ where: { orderId: packed.order.id } })).toBe(0);
    });

    it("cancel confirmed by read-back → old shipment CANCELLED, order APPROVED for the new warehouse, Fulfill sends once", async () => {
      const { order, fulfillment } = await sentAtA();
      const req = await reroute(order.id, admin);
      const eu = euVendor();
      // Before the cancel is sent nothing changes.
      expect(await processReroute(g.accountId, req.rerouteId, vendors(eu))).toBe("waiting");
      expect(await processOutbound(req.requestId, vendors(eu))).toBe("SENT");
      expect(eu.calls).toEqual([`/orders-delete/${fulfillment.externalId}`]);
      expect(await processReroute(g.accountId, req.rerouteId, vendors(eu))).toBe("DONE");

      expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: fulfillment.id } })).status).toBe(
        "CANCELLED",
      );
      // Re-routed away for „Няма наличност“ from euShipments: its unit is kept out of sale there.
      expect(await g.db.skuIncident.count({ where: { fulfillmentId: fulfillment.id } })).toBeGreaterThan(0);
      const o = await g.db.order.findUniqueOrThrow({ where: { id: order.id }, include: { check: true } });
      expect(o.status).toBe("APPROVED");
      expect(o.check!.connectionId).toBe(connB.id);
      expect((o.check!.routing as { manual?: { via: string } }).manual?.via).toBe("reroute");
      expect(await g.db.orderEvent.count({ where: { orderId: order.id, cause: "reroute" } })).toBe(1);
      expect(await g.db.auditLog.count({ where: { entityId: order.id, action: "order.reroute_done" } })).toBe(
        1,
      );

      const rs = await Promise.all([1, 2, 3].map(() => fulfillOrder(g.owner, order.id)));
      expect(rs.filter((r) => r.status === "QUEUED")).toHaveLength(1);
      const active = await g.db.fulfillment.findMany({
        where: { orderId: order.id, status: { notIn: ["CANCELLED", "SUBMIT_FAILED"] } },
      });
      expect(active.map((f) => f.connectionId)).toEqual([connB.id]);

      // A late status of the old shipment never reactivates it or moves the order.
      await applyOrderHistory(g.accountId, fulfillment.id, {
        refNum: fulfillment.externalId,
        statusesHistory: [{ ID: 1, STATUS: "Information received", DATE: "2026-11-02 10:00:00" }],
      } as never);
      expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: fulfillment.id } })).status).toBe(
        "CANCELLED",
      );
      expect((await g.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("QUEUED");
    });

    it("a shipment with euShipments' own order id is cancelled by that id (a reference may not be unique there)", async () => {
      const { order, fulfillment } = await sentAtA();
      await g.db.fulfillment.update({ where: { id: fulfillment.id }, data: { vendorOrderId: "745001" } });
      const req = await reroute(order.id, admin);
      const eu = euVendor({ idToRef: { "745001": fulfillment.externalId } });
      expect(await processOutbound(req.requestId, vendors(eu))).toBe("SENT");
      expect(eu.calls).toEqual(["/orders/745001"]);
      expect(await processReroute(g.accountId, req.rerouteId, vendors(eu))).toBe("DONE");
    });

    it("„Номерът в склада е сменен“: the reroute deletes the old shipment by its warehouse reference", async () => {
      const { order, fulfillment } = await sentAtA();
      const ref = `WH-RR-${fulfillment.id.slice(-8)}`;
      await setVendorReference(g.owner, fulfillment.id, ref);
      const req = await reroute(order.id, admin);
      const r = await g.db.outboundRequest.findUniqueOrThrow({ where: { id: req.requestId } });
      // The key stays ours; only the reference the warehouse knows it by changes.
      expect(r.idempotencyKey).toBe(`delete:${fulfillment.externalId}`);
      expect((r.payload as { ctx: { referenceNumber: string } }).ctx.referenceNumber).toBe(ref);
      // While that cancel is on its way the reference cannot change again.
      await expect(setVendorReference(g.owner, fulfillment.id, `${ref}-X`)).rejects.toMatchObject({
        code: "cancel_in_flight",
      });
    });

    it("races: two reroute requests → one; two confirmations → one switch", async () => {
      const { order } = await sentAtA();
      const both = await Promise.allSettled([reroute(order.id), reroute(order.id)]);
      expect(both.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      const failed = both.find((x) => x.status === "rejected") as PromiseRejectedResult;
      expect(failed.reason).toMatchObject({ code: "reroute_open" });
      const r = await g.db.orderReroute.findFirstOrThrow({ where: { orderId: order.id } });
      const v = vendors();
      await processOutbound(r.cancelRequestId!, v);
      const results = await Promise.all([
        processReroute(g.accountId, r.id, v),
        processReroute(g.accountId, r.id, v),
      ]);
      expect(results.filter((x) => x === "DONE")).toHaveLength(1);
      expect(await g.db.orderEvent.count({ where: { orderId: order.id, cause: "reroute" } })).toBe(1);
    });

    it("the database refuses a second active shipment of one order", async () => {
      const { order } = await sentAtA();
      const err = await g.db.fulfillment
        .create({
          data: {
            accountId: g.accountId,
            orderId: order.id,
            connectionId: connB.id,
            externalId: `X-${order.number}`,
            status: "QUEUED",
          },
        })
        .catch((e: unknown) => e);
      expect(isTwoActiveShipments(err)).toBe(true);
      // An inactive row is fine, but it cannot be re-activated while the other is active.
      const dead = await g.db.fulfillment.create({
        data: {
          accountId: g.accountId,
          orderId: order.id,
          connectionId: connB.id,
          externalId: `Y-${order.number}`,
          status: "CANCELLED",
        },
      });
      const err2 = await g.db.fulfillment
        .update({ where: { id: dead.id }, data: { status: "QUEUED" } })
        .catch((e: unknown) => e);
      expect(isTwoActiveShipments(err2)).toBe(true);
    });

    it("refused at the warehouse: nothing changes, a task is opened", async () => {
      const { order, fulfillment } = await sentAtA();
      const req = await reroute(order.id);
      const refusing = vendors(euVendor({ del: () => jsonRes({ error: "Order cannot be deleted" }) }));
      expect(await processOutbound(req.requestId, refusing)).toBe("FAILED");
      expect(await processReroute(g.accountId, req.rerouteId, refusing)).toBe("REFUSED");
      expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: fulfillment.id } })).status).toBe(
        "ACCEPTED",
      );
      expect((await g.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("ACCEPTED");
      expect(await g.db.orderWarehouseChoice.count({ where: { orderId: order.id } })).toBe(0);
      const task = await g.db.alert.findFirstOrThrow({
        where: { entityId: order.id, kind: "reroute_refused" },
      });
      expect(task.isTask).toBe(true);
    });

    it("unconfirmed cancel: the order is NOT moved; the task tells the shipment is already CANCELLED in the CRM", async () => {
      const { order, fulfillment } = await sentAtA();
      const req = await reroute(order.id);
      // The vendor accepted the DELETE, but orders-history keeps showing the shipment.
      const eu = euVendor({ afterDelete: "Information received" });
      expect(await processOutbound(req.requestId, vendors(eu))).toBe("SENT");
      // As in production: the adapter's orderDeleted effect already marked the old shipment CANCELLED.
      expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: fulfillment.id } })).status).toBe(
        "CANCELLED",
      );
      let now = Date.now();
      let last = "";
      for (let i = 0; i < MAX_READBACKS + 2 && last !== "UNCERTAIN"; i++) {
        now += 61_000;
        last = await processReroute(g.accountId, req.rerouteId, vendors(eu), new Date(now));
      }
      expect(last).toBe("UNCERTAIN");
      expect((await g.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("ACCEPTED");
      expect(await g.db.orderWarehouseChoice.count({ where: { orderId: order.id } })).toBe(0);
      const task = await g.db.alert.findFirstOrThrow({
        where: { entityId: order.id, kind: "reroute_uncertain" },
      });
      expect(task).toMatchObject({ severity: "CRITICAL", isTask: true });
      expect(task.body).toContain("already marks the old shipment CANCELLED");
      expect((await rerouteView(g.owner, order.id)).refusal).toBe("no_active_shipment");
    });

    it("unknown outcome (timeout, read-back down): nothing changes, a CRITICAL task naming the live status", async () => {
      const { order, fulfillment } = await sentAtA();
      const req = await reroute(order.id);
      const broken = vendors(euVendor({ del: timeoutErr, history: "down" }));
      expect(await processOutbound(req.requestId, broken)).toBe("UNCERTAIN");
      expect(await processReroute(g.accountId, req.rerouteId, broken)).toBe("UNCERTAIN");
      expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: fulfillment.id } })).status).toBe(
        "ACCEPTED",
      );
      expect((await g.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("ACCEPTED");
      const task = await g.db.alert.findFirstOrThrow({
        where: { entityId: order.id, kind: "reroute_uncertain" },
      });
      expect(task.body).toContain("still marks the old shipment ACCEPTED");
    });

    it("a vendor 'Deleted' status while the reroute is open does not cancel the order; the reroute then completes", async () => {
      const { order, fulfillment } = await sentAtA();
      const req = await reroute(order.id);
      const eu = euVendor();
      expect(await processOutbound(req.requestId, vendors(eu))).toBe("SENT");
      // An orders-history poll that started before the delete applies "Deleted" now.
      await applyOrderHistory(g.accountId, fulfillment.id, {
        refNum: fulfillment.externalId,
        statusesHistory: [{ ID: 2, STATUS: "Deleted", DATE: "2026-11-02 11:00:00" }],
      } as never);
      expect((await g.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("ACCEPTED");
      expect(await processReroute(g.accountId, req.rerouteId, vendors(eu))).toBe("DONE");
      const o = await g.db.order.findUniqueOrThrow({ where: { id: order.id }, include: { check: true } });
      expect(o.status).toBe("APPROVED");
      expect(o.check!.connectionId).toBe(connB.id);
    });

    it("while the reroute is open the order waits; a refused cancel lets it catch up with its shipment", async () => {
      const { order, fulfillment } = await sentAtA();
      const req = await reroute(order.id);
      await applyOrderHistory(g.accountId, fulfillment.id, {
        refNum: fulfillment.externalId,
        statusesHistory: [{ ID: 2, STATUS: "Packed", DATE: "2026-11-02 11:00:00" }],
      } as never);
      const shipment = await g.db.fulfillment.findUniqueOrThrow({ where: { id: fulfillment.id } });
      expect(shipment.status).not.toBe("ACCEPTED"); // the shipment row records the vendor status
      expect((await g.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("ACCEPTED");
      const refusing = vendors(euVendor({ del: () => jsonRes({ error: "Order cannot be deleted" }) }));
      expect(await processOutbound(req.requestId, refusing)).toBe("FAILED");
      expect(await processReroute(g.accountId, req.rerouteId, refusing)).toBe("REFUSED");
      expect((await g.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(shipment.status);
    });

    it("a refused delete counts as done only on euShipments' exact word: our AWB on a Deleted reference", async () => {
      // Owner report 2026-11-24: "the CRM says the warehouse refuses, the order is not in the cabinet".
      const cannot = () => jsonRes({ error: true, message: "The order cannot be deleted.", code: 400 }, 400);
      const withAwb = async (awb: string) => {
        const sent = await sentAtA("Awaiting pickup");
        await g.db.fulfillment.update({
          where: { id: sent.fulfillment.id },
          data: { trackingNumbers: [awb] },
        });
        return { ...sent, req: await reroute(sent.order.id) };
      };
      const status = async (id: string) =>
        (await g.db.fulfillment.findUniqueOrThrow({ where: { id } })).status;

      // Deleted in the cabinet, the history shows our AWB: cancelled, the reroute goes on.
      const a = await withAwb("OUR-AWB-1");
      const gone = vendors(
        euVendor({ del: cannot, preDeleted: [a.fulfillment.externalId], histAwb: "OUR-AWB-1" }),
      );
      expect(await processOutbound(a.req.requestId, gone)).toBe("SENT");
      expect(await status(a.fulfillment.id)).toBe("CANCELLED");
      expect(await processReroute(g.accountId, a.req.rerouteId, gone)).toBe("DONE");

      // Another order's AWB on that reference (references are not unique there): the refusal stands.
      const b = await withAwb("OUR-AWB-2");
      const notOurs = vendors(
        euVendor({ del: cannot, preDeleted: [b.fulfillment.externalId], histAwb: "OTHER-AWB-9" }),
      );
      expect(await processOutbound(b.req.requestId, notOurs)).toBe("FAILED");
      expect(await processReroute(g.accountId, b.req.rerouteId, notOurs)).toBe("REFUSED");
      expect(await status(b.fulfillment.id)).not.toBe("CANCELLED");

      // No AWB on our side (early statuses): a Deleted reference proves nothing — the refusal stands.
      const c = await sentAtA("Awaiting pickup");
      const reqC = await reroute(c.order.id);
      expect(
        await processOutbound(
          reqC.requestId,
          vendors(euVendor({ del: cannot, preDeleted: [c.fulfillment.externalId] })),
        ),
      ).toBe("FAILED");
      expect(await status(c.fulfillment.id)).not.toBe("CANCELLED");

      // Still there: the refusal stands; and a history read that fails never counts as a delete.
      const d = await withAwb("OUR-AWB-4");
      expect(
        await processOutbound(d.req.requestId, vendors(euVendor({ del: cannot, history: "down" }))),
      ).toBe("FAILED");
      expect(await status(d.fulfillment.id)).not.toBe("CANCELLED");
    });

    it("a refused delete counts as done when EVERY AWB of ours says canceled/deleted (GET /get-status)", async () => {
      // Owner report 2026-11-24 (deleted in the cabinet, orders-history still shows the old status for the reference).
      const cannot = () => jsonRes({ error: true, message: "The order cannot be deleted.", code: 400 }, 400);
      const withAwbs = async (awbs: string[]) => {
        const sent = await sentAtA("Awaiting pickup");
        await g.db.fulfillment.update({
          where: { id: sent.fulfillment.id },
          data: { trackingNumbers: awbs },
        });
        return { ...sent, req: await reroute(sent.order.id) };
      };
      const status = async (id: string) =>
        (await g.db.fulfillment.findUniqueOrThrow({ where: { id } })).status;

      // One AWB, deleted: SENT + CANCELLED (the reference history is never needed).
      const a = await withAwbs(["AWB-DEL-1"]);
      const goneA = euVendor({ del: cannot, awbStatus: { "AWB-DEL-1": "Canceled/Deleted" } });
      expect(await processOutbound(a.req.requestId, vendors(goneA))).toBe("SENT");
      expect(await status(a.fulfillment.id)).toBe("CANCELLED");
      expect(goneA.calls.some((c) => c.startsWith("/fulfilment/orders-history"))).toBe(false);
      // The order's history says how euShipments proved it (never our request alone).
      expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: a.fulfillment.id } })).rawStatus).toBe(
        "deleted (every AWB: canceled/deleted)",
      );

      // Two AWBs, both deleted: done. One still alive (a re-labelled parcel): the refusal stands.
      const b = await withAwbs(["AWB-DEL-2", "AWB-DEL-3"]);
      const both = { "AWB-DEL-2": "canceled/deleted", "AWB-DEL-3": "canceled/deleted" };
      expect(
        await processOutbound(b.req.requestId, vendors(euVendor({ del: cannot, awbStatus: both }))),
      ).toBe("SENT");
      expect(await status(b.fulfillment.id)).toBe("CANCELLED");
      const c = await withAwbs(["AWB-DEL-4", "AWB-LIVE-5"]);
      const mixed = { "AWB-DEL-4": "canceled/deleted", "AWB-LIVE-5": "Awaiting pickup" };
      expect(
        await processOutbound(c.req.requestId, vendors(euVendor({ del: cannot, awbStatus: mixed }))),
      ).toBe("FAILED");
      expect(await status(c.fulfillment.id)).not.toBe("CANCELLED");

      // Any other status, or a lookup that fails: never a delete.
      const d = await withAwbs(["AWB-LIVE-6"]);
      const alive = { "AWB-LIVE-6": "Delivered" };
      expect(
        await processOutbound(d.req.requestId, vendors(euVendor({ del: cannot, awbStatus: alive }))),
      ).toBe("FAILED");
      expect(await status(d.fulfillment.id)).not.toBe("CANCELLED");
      const e = await withAwbs(["AWB-DOWN-7"]);
      const down = { "AWB-DOWN-7": "down" };
      expect(
        await processOutbound(e.req.requestId, vendors(euVendor({ del: cannot, awbStatus: down }))),
      ).toBe("FAILED");
      expect(await status(e.fulfillment.id)).not.toBe("CANCELLED");

      // Already with the courier (a re-labelled parcel keeps a cancelled old AWB): never "deleted".
      const sh = await withAwbs(["AWB-DEL-9"]);
      await g.db.fulfillment.update({ where: { id: sh.fulfillment.id }, data: { status: "SHIPPED" } });
      expect(
        await processOutbound(
          sh.req.requestId,
          vendors(euVendor({ del: cannot, awbStatus: { "AWB-DEL-9": "canceled/deleted" } })),
        ),
      ).toBe("FAILED");
      expect(await status(sh.fulfillment.id)).toBe("SHIPPED");
      // A newer AWB recorded since the delete was queued (still alive): the current AWBs decide.
      const nw = await withAwbs(["AWB-DEL-10"]);
      await g.db.fulfillment.update({
        where: { id: nw.fulfillment.id },
        data: { trackingNumbers: ["AWB-DEL-10", "AWB-NEW-11"] },
      });
      const relabel = { "AWB-DEL-10": "canceled/deleted", "AWB-NEW-11": "Awaiting pickup" };
      expect(
        await processOutbound(nw.req.requestId, vendors(euVendor({ del: cannot, awbStatus: relabel }))),
      ).toBe("FAILED");
      expect(await status(nw.fulfillment.id)).not.toBe("CANCELLED");

      // By our euShipments id too: a 400 by id is answered by the AWB (exact), not by the reference.
      const f = await withAwbs(["AWB-DEL-8"]);
      await g.db.fulfillment.update({
        where: { id: f.fulfillment.id },
        data: { vendorOrderId: String(500000 + ++n) },
      });
      expect(
        await processOutbound(
          f.req.requestId,
          vendors(euVendor({ del: cannot, awbStatus: { "AWB-DEL-8": "canceled/deleted" } })),
        ),
      ).toBe("SENT");
      expect(await status(f.fulfillment.id)).toBe("CANCELLED");
    });

    it("by our euShipments id: only 404 'does not exist' counts as deleted; a refusal by id is never checked by reference", async () => {
      const byId = async () => {
        const sent = await sentAtA("Awaiting pickup");
        await g.db.fulfillment.update({
          where: { id: sent.fulfillment.id },
          data: { vendorOrderId: String(400000 + ++n), trackingNumbers: ["ID-AWB"] },
        });
        return { ...sent, req: await reroute(sent.order.id) };
      };
      const status = async (id: string) =>
        (await g.db.fulfillment.findUniqueOrThrow({ where: { id } })).status;
      const a = await byId();
      const notExist = () => jsonRes({ error: true, message: "The order does not exist.", code: 404 }, 404);
      expect(await processOutbound(a.req.requestId, vendors(euVendor({ del: notExist })))).toBe("SENT");
      expect(await status(a.fulfillment.id)).toBe("CANCELLED");

      // Some other 404 (a gateway, a wrong path): not proof.
      const b = await byId();
      const other404 = () => jsonRes({ message: "Not Found" }, 404);
      expect(await processOutbound(b.req.requestId, vendors(euVendor({ del: other404 })))).toBe("FAILED");
      expect(await status(b.fulfillment.id)).not.toBe("CANCELLED");

      // 400 by id, even with a Deleted reference carrying our AWB: that exact order refused.
      const c = await byId();
      const cannot = () => jsonRes({ error: true, message: "The order cannot be deleted.", code: 400 }, 400);
      expect(
        await processOutbound(
          c.req.requestId,
          vendors(euVendor({ del: cannot, preDeleted: [c.fulfillment.externalId], histAwb: "ID-AWB" })),
        ),
      ).toBe("FAILED");
      expect(await status(c.fulfillment.id)).not.toBe("CANCELLED");
    });

    it("an euShipments target on the same euShipments account (same token) is refused before any cancel", async () => {
      const { order, product } = await sentAtA();
      await stockAt(connShared.id, product.id, 50);
      await expect(
        requestReroute(g.owner, { orderId: order.id, toConnectionId: connShared.id, reasonCode: "no_stock" }),
      ).rejects.toMatchObject({ code: "reroute_target_used" });
      expect(await g.db.orderReroute.count({ where: { orderId: order.id } })).toBe(0);
      expect(
        await g.db.outboundRequest.count({
          where: { fulfillment: { orderId: order.id }, operation: "eushipments.deleteOrder" },
        }),
      ).toBe(0);
    });

    it("refuses when the order's status could not return to APPROVED (checked before the cancel is queued)", async () => {
      const { order } = await sentAtA();
      await g.db.order.update({ where: { id: order.id }, data: { status: "PROCESSING" } });
      await expect(reroute(order.id)).rejects.toMatchObject({ code: "reroute_not_allowed" });
      expect(await g.db.orderReroute.count({ where: { orderId: order.id } })).toBe(0);
      expect((await rerouteView(g.owner, order.id)).refusal).toBe("order_status");
    });

    it("deleted at the warehouse, confirmed by hand after a refused cancel: shipment cancelled, the order can move on", async () => {
      // Owner report 2026-11-24: the warehouse deleted it in its cabinet; its API still says "Awaiting pickup".
      const { order, fulfillment } = await sentAtA("Awaiting pickup");
      const args = { fulfillmentId: fulfillment.id, note: "Deleted in the cabinet, checked" };
      // Not before a cancel was refused.
      await expect(confirmWarehouseCancelByHand(g.owner, args)).rejects.toMatchObject({
        code: "not_refused",
      });
      const wc = await requestWarehouseCancel(g.owner, {
        fulfillmentId: fulfillment.id,
        reasonCode: "no_stock",
        reasonText: null,
      });
      // Not while it is on its way.
      await expect(confirmWarehouseCancelByHand(g.owner, args)).rejects.toMatchObject({
        code: "not_refused",
      });
      // A 401 (our token) is not the warehouse's refusal: the cancel never reached it.
      await g.db.outboundRequest.update({
        where: { id: wc.requestId },
        data: { status: "FAILED", lastError: "unauthenticated" },
      });
      await expect(confirmWarehouseCancelByHand(g.owner, args)).rejects.toMatchObject({
        code: "not_refused",
      });
      // A failure that never reached the warehouse (no transport, not sent) is no refusal either.
      await g.db.outboundRequest.update({
        where: { id: wc.requestId },
        data: { status: "FAILED", lastError: "no_transport" },
      });
      await expect(confirmWarehouseCancelByHand(g.owner, args)).rejects.toMatchObject({
        code: "not_refused",
      });
      // The warehouse's own refusal, recorded from its answer.
      await g.db.outboundRequest.update({
        where: { id: wc.requestId },
        data: { status: "FAILED", lastError: "The order cannot be deleted." },
      });
      await g.db.orderEvent.create({
        data: {
          accountId: g.accountId,
          orderId: order.id,
          fromStatus: "ACCEPTED",
          toStatus: "ACCEPTED",
          cause: "warehouse_cancel_refused",
          actorType: "system",
          source: "test",
          reason: "The order cannot be deleted.",
          meta: { fulfillmentId: fulfillment.id },
        },
      });
      // A note is required; the role must allow cancelling shipments; another group never reaches it.
      await expect(confirmWarehouseCancelByHand(g.owner, { ...args, note: " x " })).rejects.toThrow();
      await expect(confirmWarehouseCancelByHand({ ...g.owner, role: "OPERATOR" }, args)).rejects.toThrow();
      const stranger = await euTestGroup("by-hand-other");
      await expect(confirmWarehouseCancelByHand(stranger.owner, args)).rejects.toMatchObject({
        code: "not_found",
      });

      // A task whose cause goes away with the confirmed cancel (stuck in ACCEPTED): closed at once, not at the sweep.
      const stuck = await g.db.alert.create({
        data: {
          accountId: g.accountId,
          kind: "order_stuck",
          isTask: true,
          severity: "WARNING",
          title: "Synthetic stuck",
          body: "status=ACCEPTED",
          entityType: "Order",
          entityId: order.id,
        },
      });
      await confirmWarehouseCancelByHand(g.owner, args);
      expect((await g.db.alert.findUniqueOrThrow({ where: { id: stuck.id } })).status).toBe("RESOLVED");
      expect(await g.db.alertNote.count({ where: { alertId: stuck.id, action: "auto_resolve" } })).toBe(1);
      expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: fulfillment.id } })).status).toBe(
        "CANCELLED",
      );
      expect((await g.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("BLOCKED");
      // The refused request's reason is carried (no stock → the „Липсващи артикули“ path runs).
      const ev = await g.db.orderEvent.findFirstOrThrow({
        where: { orderId: order.id, cause: "warehouse_cancelled" },
      });
      expect(ev.meta).toMatchObject({ cancelRequestId: wc.requestId, reasonCode: "no_stock" });
      expect(
        await g.db.auditLog.count({
          where: {
            accountId: g.accountId,
            action: "warehouse_cancel.confirmed_by_hand",
            entityId: fulfillment.id,
          },
        }),
      ).toBe(1);
      // Once is enough.
      await expect(confirmWarehouseCancelByHand(g.owner, args)).rejects.toMatchObject({
        code: "not_cancellable",
      });
    });

    it("a warehouse cancel already on its way refuses the reroute (it never takes the cancel over)", async () => {
      const { order, fulfillment } = await sentAtA();
      const wc = await requestWarehouseCancel(g.owner, {
        fulfillmentId: fulfillment.id,
        reasonCode: "sent_by_mistake",
        reasonText: null,
      });
      for (const st of ["PENDING", "AWAITING_CONFIRMATION", "HELD", "PAUSED", "SENDING"] as const) {
        await g.db.outboundRequest.update({ where: { id: wc.requestId }, data: { status: st } });
        await expect(reroute(order.id)).rejects.toMatchObject({ code: "cancel_requested" });
        expect((await rerouteView(g.owner, order.id)).refusal).toBe("cancel_requested");
      }
      await g.db.outboundRequest.update({ where: { id: wc.requestId }, data: { status: "UNCERTAIN" } });
      await expect(reroute(order.id)).rejects.toMatchObject({ code: "cancel_uncertain" });
      expect(await g.db.orderReroute.count({ where: { orderId: order.id } })).toBe(0);
      const row = await g.db.outboundRequest.findUniqueOrThrow({ where: { id: wc.requestId } });
      expect(row.payload).toMatchObject({ ctx: { warehouseCancel: "1" } });
      // A cancel that never left the CRM and is settled (DRY_RUN recorded) no longer blocks a reroute.
      await g.db.outboundRequest.update({
        where: { id: wc.requestId },
        data: { status: "DRY_RUN_RECORDED" },
      });
      expect((await rerouteView(g.owner, order.id)).refusal).toBeNull();
    });

    it("a CANARY cancel waiting for confirmation opens one reminder task", async () => {
      const { order } = await sentAtA();
      await setMode(g.connection.id, "CANARY");
      try {
        const req = await reroute(order.id);
        await g.db.outboundRequest.update({
          where: { id: req.requestId },
          data: { status: "AWAITING_CONFIRMATION" },
        });
        const later = new Date(Date.now() + WAITING_REMINDER_MS + 60_000);
        expect(await processReroute(g.accountId, req.rerouteId, vendors())).toBe("waiting");
        expect(await g.db.alert.count({ where: { entityId: order.id, kind: "reroute_waiting" } })).toBe(0);
        expect(await processReroute(g.accountId, req.rerouteId, vendors(), later)).toBe("waiting");
        expect(await processReroute(g.accountId, req.rerouteId, vendors(), later)).toBe("waiting");
        const tasks = await g.db.alert.findMany({ where: { entityId: order.id, kind: "reroute_waiting" } });
        expect(tasks).toHaveLength(1);
        expect(tasks[0]).toMatchObject({ severity: "WARNING", isTask: true });
      } finally {
        await setMode(g.connection.id, "LIVE");
      }
    });

    it("DRY_RUN: only records what would happen", async () => {
      const { order, fulfillment } = await sentAtA();
      const req = await reroute(order.id);
      await setMode(g.connection.id, "DRY_RUN");
      try {
        expect(await processOutbound(req.requestId, fake({}))).toBe("DRY_RUN_RECORDED");
        expect(await processReroute(g.accountId, req.rerouteId, fake({}))).toBe("SIMULATED");
      } finally {
        await setMode(g.connection.id, "LIVE");
      }
      const r = await g.db.orderReroute.findUniqueOrThrow({ where: { id: req.rerouteId } });
      expect(r.outcome).toMatchObject({ mode: "DRY_RUN", wouldApproveFor: { connectionId: connB.id } });
      expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: fulfillment.id } })).status).toBe(
        "ACCEPTED",
      );
      expect((await g.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("ACCEPTED");
      expect(await g.db.orderEvent.count({ where: { orderId: order.id, cause: "reroute_simulated" } })).toBe(
        1,
      );
    });

    describe("FHB", () => {
      /** An order whose single shipment sits at an FHB connection in raw status `pending` (cancellable). */
      async function sentAtFhb(conn: { id: string }) {
        const { order, product } = await checkedOrder();
        await stockAt(fhb1.id, product.id, 50);
        await stockAt(fhb2.id, product.id, 50);
        await approve(order.id);
        const externalId = await withAccountTransaction(g.accountId, (tx) =>
          nextFhbExternalId(tx, order.id, "TST", order.number),
        );
        const fulfillment = await g.db.fulfillment.create({
          data: {
            accountId: g.accountId,
            orderId: order.id,
            connectionId: conn.id,
            externalId,
            variableSymbol: String(++n),
            status: "ACCEPTED",
            rawStatus: "pending",
            submittedAt: new Date(),
          },
        });
        await g.db.order.update({
          where: { id: order.id },
          data: { status: "ACCEPTED", email: "buyer@example.com" },
        });
        return { order, fulfillment };
      }

      it("FHB → euShipments: DELETE /order through the outbox, GET /order 404 confirms, order APPROVED for B", async () => {
        const { order, fulfillment } = await sentAtFhb(fhb1);
        const req = await reroute(order.id);
        const cancel = await g.db.outboundRequest.findUniqueOrThrow({ where: { id: req.requestId } });
        expect(cancel).toMatchObject({
          operation: "fhb.order.delete",
          idempotencyKey: `fhb.order.delete:${fulfillment.externalId}`,
          connectionId: fhb1.id,
        });
        expect(cancel.payload).toEqual({ id: fulfillment.externalId, meta: { rerouteId: req.rerouteId } });
        const fhb = fhbVendor();
        expect(await processOutbound(req.requestId, vendors(euVendor(), fhb))).toBe("SENT");
        // The adapter's order_deleted effect, as in production.
        expect((await g.db.fulfillment.findUniqueOrThrow({ where: { id: fulfillment.id } })).status).toBe(
          "CANCELLED",
        );
        expect(await processReroute(g.accountId, req.rerouteId, vendors(euVendor(), fhb))).toBe("DONE");
        expect(fhb.calls).toEqual([
          `DELETE /order ${fulfillment.externalId}`,
          `GET /order ${fulfillment.externalId}`,
        ]);
        const o = await g.db.order.findUniqueOrThrow({ where: { id: order.id }, include: { check: true } });
        expect(o.status).toBe("APPROVED");
        expect(o.check!.connectionId).toBe(connB.id);
      });

      it("FHB read-back still returns the order: ends UNCERTAIN, the order is not switched", async () => {
        const { order } = await sentAtFhb(fhb1);
        const req = await reroute(order.id);
        const fhb = fhbVendor({ getAfterDelete: "still" });
        expect(await processOutbound(req.requestId, vendors(euVendor(), fhb))).toBe("SENT");
        let now = Date.now();
        let last = "";
        for (let i = 0; i < MAX_READBACKS + 2 && last !== "UNCERTAIN"; i++) {
          now += 61_000;
          last = await processReroute(g.accountId, req.rerouteId, vendors(euVendor(), fhb), new Date(now));
        }
        expect(last).toBe("UNCERTAIN");
        expect((await g.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("ACCEPTED");
        expect(await g.db.orderWarehouseChoice.count({ where: { orderId: order.id } })).toBe(0);
        const task = await g.db.alert.findFirstOrThrow({
          where: { entityId: order.id, kind: "reroute_uncertain" },
        });
        expect(task.body).toContain("already marks the old shipment CANCELLED");
      });

      it("FHB → FHB on one FHB account: the new shipment never reuses the cancelled id", async () => {
        const { order, fulfillment } = await sentAtFhb(fhb1);
        const req = await requestReroute(g.owner, {
          orderId: order.id,
          toConnectionId: fhb2.id,
          reasonCode: "no_stock",
        });
        const v = vendors(euVendor(), fhbVendor());
        expect(await processOutbound(req.requestId, v)).toBe("SENT");
        expect(await processReroute(g.accountId, req.rerouteId, v)).toBe("DONE");
        const o = await g.db.order.findUniqueOrThrow({ where: { id: order.id }, include: { check: true } });
        expect(o.status).toBe("APPROVED");
        expect(o.check!.connectionId).toBe(fhb2.id);
        const next = await withAccountTransaction(g.accountId, (tx) =>
          nextFhbExternalId(tx, order.id, "TST", order.number),
        );
        expect(next).not.toBe(fulfillment.externalId);
        expect(next).toBe(`${fulfillment.externalId}-2`);
      });

      it("euShipments → FHB target: allowed, confirmed, APPROVED for the FHB warehouse", async () => {
        const { order, product } = await sentAtA();
        await stockAt(fhb1.id, product.id, 50);
        await g.db.order.update({ where: { id: order.id }, data: { email: "buyer@example.com" } });
        const req = await requestReroute(g.owner, {
          orderId: order.id,
          toConnectionId: fhb1.id,
          reasonCode: "no_stock",
        });
        const v = vendors();
        expect(await processOutbound(req.requestId, v)).toBe("SENT");
        expect(await processReroute(g.accountId, req.rerouteId, v)).toBe("DONE");
        const o = await g.db.order.findUniqueOrThrow({ where: { id: order.id }, include: { check: true } });
        expect(o.status).toBe("APPROVED");
        expect(o.check!.connectionId).toBe(fhb1.id);
      });
    });

    it("refuses a target with blocking findings (no stock) before anything is queued", async () => {
      const { order } = await sentAtA();
      const lines = await g.db.orderLine.findMany({ where: { orderId: order.id } });
      await g.db.stockLevel.updateMany({
        where: { vendorProduct: { connectionId: connB.id, productId: lines[0]!.productId! } },
        data: { sellable: 0, free: 0, physical: 0 },
      });
      await expect(reroute(order.id)).rejects.toMatchObject({ code: "reroute_hard_findings" });
      expect(await g.db.orderReroute.count({ where: { orderId: order.id } })).toBe(0);
      expect(
        await g.db.outboundRequest.count({
          where: { fulfillment: { orderId: order.id }, operation: "eushipments.deleteOrder" },
        }),
      ).toBe(0);
    });
  });
});
