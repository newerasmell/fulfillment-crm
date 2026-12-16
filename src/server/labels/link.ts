import { collectableCod } from "@/lib/cod-rounding";
import { DomainError } from "@/server/accounts";
import { recordAudit } from "@/server/audit";
import { assertCan } from "@/server/auth/rbac";
import { accountDb, withAccountTransaction } from "@/server/db/client";
import { INACTIVE_SHIPMENT } from "@/server/override/guards";
import { resolveStatus } from "@/integrations/eushipments/status-map";
import { referenceLabel } from "@/server/eushipments/reference";
import { loadStatusTable } from "@/server/eushipments/statuses";
import { settleAfterWarehouseCancel } from "@/server/override/settle-after-cancel";
import { REPLACED_BY_MANUAL_SOURCE, transition } from "@/server/pipeline";
import type { ScopedActor } from "@/server/stores";
import type { Prisma } from "@/generated/prisma/client";
import { normaliseShopifyRef, shopifyRefTag } from "@/lib/shopify-ref";
import { companiesWithShopifyNumber, sameLine, sameLineCompanyIds } from "./same-line";

/**
 * „Прикачи към поръчка от Shopify“ (owner request 2026-11-24, optional): a manual shipment sent for a Shopify order
 * (the order could not go the normal way: a warehouse refused it, a cancel in ZOE, …) is attached to that order. The
 * manual shipment becomes the order's live shipment — the order follows its status and tracking, Shopify gets the
 * tracking (the customer gets the updates), the order's open tasks close and it leaves „С грешки“ — and the manual
 * order record is closed (CANCELLED, "attached to …"). Never a second shipment: refused while the Shopify order has a
 * live shipment or a warehouse write on its way.
 *
 * A parcel in trouble being replaced (owner report 2026-12-15: euShipments "Damaged shipment", EXCEPTION, already left
 * the warehouse — no restart, no warehouse cancel): when the Shopify order's ONLY live shipments are EXCEPTION, it is
 * attached after an explicit confirmation (`replaceProblemShipment`; without it `order_has_problem_shipment`) by an
 * OWNER / ADMIN (orders.cancelShipment), and only for a FINAL euShipments problem status (else `problem_not_final`). Those
 * shipments are CANCELLED in the same transaction (their warehouse status kept, a `manual.link.replaced` event marks
 * them: pipeline isReplacedByManualShipment — never reactivated or followed again), their exception tasks close, and
 * the order follows the manual shipment. Shopify: the manual shipment's FULFIL adopts the old Shopify fulfillment and
 * its TRACKING row puts the new number on it (fulfill/writeback.ts) — no second fulfillment, no cancel in between.
 *
 * Another company of the same product line (owner report 2026-12-16): a manual shipment sent from company B's warehouse
 * for a Shopify order of company A of the SAME line (Company.lineId — routing offers that warehouse as "another
 * company's warehouse") may be attached to it when the actor's scope covers both companies. The shipment then belongs
 * to company A's order exactly like a Shopify order routed to B's warehouse (warehouse cases follow the connection's
 * company; COD, reports and invoices the order's). A different line stays `other_company`.
 */

/** Outbox states of a write still on its way or unknown (a shipment may exist or come). */
const OPEN_WRITE = ["PENDING", "PAUSED", "HELD", "AWAITING_CONFIRMATION", "SENDING", "UNCERTAIN"] as const;
/** The Shopify order's tasks the attached shipment answers (others — Shopify write-backs, payments — stay open). */
const ANSWERED_TASKS = [
  "order_blocked",
  "order_unknown",
  "order_submit_failed",
  "order_stuck",
  "out_of_stock",
  "warehouse_cancel_refused",
  "warehouse_cancel_not_blocked",
  "warehouse_cancel_no_stock_by_hand",
  "reroute_refused",
  "parcel_returning",
] as const;
/** Shipment statuses the Shopify order may take over (a parcel in trouble is not attached). */
const SHIPPING = ["ACCEPTED", "PROCESSING", "SHIPPED", "DELIVERED"] as const;
/** The only live status of the Shopify order's own shipment that an attached manual shipment may replace. */
const PROBLEM = "EXCEPTION";
/** Reroutes of a shipment still under way or unknown (its cancel may yet land at the warehouse). */
const OPEN_REROUTE = ["CANCEL_QUEUED", "UNCERTAIN"] as const;
/** The problem shipment's tasks the replacement answers (euShipments EXCEPTION; FHB STORNO → EXCEPTION). */
const OLD_SHIPMENT_TASKS = [
  "fhb_order_rejected",
  "fhb_order_cancelled_in_zoe",
  "eushipments_submit_failed",
  "eushipments_exception",
] as const;
/** Shopify accepts tracking for the usual write-back only this long after shipping (fulfill/writeback.ts). */
const WRITE_BACK_DAYS = 14;

/**
 * Shopify orders matching a typed number for the search box: of the manual order's company first, then of the other
 * companies of its product line in the actor's scope (each named). Another company's order is left out when the
 * manual's own company has a Shopify order with that same number (two companies with #1001: no cross match).
 */
export async function findShopifyOrdersToLink(actor: ScopedActor, manualOrderId: string, q: string) {
  assertCan(actor.role, "orders.fulfill");
  const db = accountDb(actor.accountId);
  const manual = await db.order.findFirst({
    where: { id: manualOrderId, source: "MANUAL", ...scope(actor) },
    select: { companyId: true },
  });
  if (!manual) throw new DomainError("not_found");
  const query = q.trim().replace(/^#/, "");
  if (query.length < 2) return [];
  const companies = await sameLineCompanyIds(asTx(db), manual.companyId, actor.companyScope);
  const rows = await db.order.findMany({
    where: {
      source: "SHOPIFY",
      companyId: { in: companies },
      number: { contains: query, mode: "insensitive" },
      ...scope(actor),
    },
    select: {
      id: true,
      number: true,
      status: true,
      customerName: true,
      total: true,
      currency: true,
      companyId: true,
      company: { select: { name: true } },
    },
    orderBy: { placedAt: "desc" },
    take: 30,
  });
  const norm = (n: string) => normaliseShopifyRef(n);
  const others = rows.filter((r) => r.companyId !== manual.companyId);
  // The own company's Shopify orders carrying one of those numbers.
  const ownNumbers = new Set(
    others.length && manual.companyId
      ? (
          await db.order.findMany({
            where: {
              source: "SHOPIFY",
              companyId: manual.companyId,
              OR: others.flatMap((r) => [
                { number: { equals: norm(r.number), mode: "insensitive" as const } },
                { number: { equals: `#${norm(r.number)}`, mode: "insensitive" as const } },
              ]),
            },
            select: { number: true },
          })
        ).map((o) => norm(o.number))
      : [],
  );
  const own = rows.filter((r) => r.companyId === manual.companyId);
  const cross = others.filter((r) => !ownNumbers.has(norm(r.number)));
  return [...own, ...cross].slice(0, 10).map(({ company, companyId, ...o }) => ({
    ...o,
    /** Set only for another company of the line (the UI names it). */
    otherCompany: companyId !== manual.companyId ? (company?.name ?? null) : null,
  }));
}

const asTx = (db: ReturnType<typeof accountDb>) => db as unknown as Prisma.TransactionClient;

function scope(actor: ScopedActor) {
  return actor.companyScope ? { companyId: { in: actor.companyScope } } : {};
}

export async function linkManualToShopifyOrder(
  actor: ScopedActor,
  input: {
    manualOrderId: string;
    shopifyOrderId: string;
    acknowledgeCod?: boolean;
    /** Confirmed: the Shopify order's EXCEPTION shipment(s) are replaced (CANCELLED) by this manual shipment. */
    replaceProblemShipment?: boolean;
  },
  now: Date = new Date(),
) {
  assertCan(actor.role, "orders.fulfill");
  const result = await withAccountTransaction(actor.accountId, async (tx, { lockForUpdate, lockKey }) => {
    // Lock order as the label / euShipments workers take it: the shipment's keys first, then the order rows (sorted).
    const ms = await tx.manualShipment.findFirst({
      where: { orderId: input.manualOrderId },
      select: { fulfillmentId: true },
    });
    if (!ms) throw new DomainError("not_found");
    // A warehouse manual order's shipment is not always written on its ManualShipment: its live shipment then.
    const fid =
      ms.fulfillmentId ??
      (
        await tx.fulfillment.findFirst({
          where: { orderId: input.manualOrderId, status: { in: [...SHIPPING] } },
          select: { id: true },
          orderBy: { createdAt: "desc" },
        })
      )?.id ??
      null;
    if (!fid) throw new DomainError("manual_not_shipped");
    const pre = { fulfillmentId: fid };
    // The Shopify order's parcels in trouble this shipment may replace: their keys too (every labels key, then every
    // euShipments key, each sorted), so no poller or label worker changes them while they are replaced.
    const problemPre = (
      await tx.fulfillment.findMany({
        where: { orderId: input.shopifyOrderId, status: PROBLEM, id: { not: fid } },
        select: { id: true },
      })
    ).map((x) => x.id);
    const keyed = [pre.fulfillmentId, ...problemPre].sort();
    for (const id of keyed) await lockKey(`labels:fulfillment:${id}`);
    for (const id of keyed) await lockKey(`eushipments:fulfillment:${id}`);
    for (const id of [input.shopifyOrderId, input.manualOrderId].sort()) await lockForUpdate("Order", id);
    const manual = await tx.order.findFirst({
      where: { id: input.manualOrderId, source: "MANUAL", ...scope(actor) },
      select: {
        id: true,
        number: true,
        status: true,
        companyId: true,
        paymentMethod: true,
        codAmount: true,
        currency: true,
        lines: { select: { id: true, productId: true, quantity: true } },
        manualShipment: { select: { id: true, kind: true } },
      },
    });
    if (!manual) throw new DomainError("not_found");
    const f = await tx.fulfillment.findFirst({
      where: { id: pre.fulfillmentId, orderId: manual.id },
      select: { id: true, orderId: true, status: true, shippedAt: true, lines: true },
    });
    if (!f || !manual.manualShipment) throw new DomainError("manual_not_shipped");
    if (!(SHIPPING as readonly string[]).includes(f.status)) throw new DomainError("manual_not_shipped");
    // Nothing of the manual shipment on its way either (a void / cancel / reroute would land on the wrong order).
    const manualWrites = await tx.outboundRequest.count({
      where: { fulfillmentId: f.id, status: { in: [...OPEN_WRITE] } },
    });
    const manualReroute = await tx.orderReroute.count({
      where: { fromFulfillmentId: f.id, status: { in: ["CANCEL_QUEUED"] } },
    });
    if (manualWrites || manualReroute) throw new DomainError("manual_write_pending");

    const order = await tx.order.findFirst({
      where: { id: input.shopifyOrderId, source: "SHOPIFY", ...scope(actor) },
      select: {
        id: true,
        number: true,
        status: true,
        companyId: true,
        cancelledAt: true,
        shopifyFinancialStatus: true,
        paymentMethod: true,
        codAmount: true,
        currency: true,
        codLocalAmount: true,
        codLocalCurrency: true,
        lines: { select: { id: true, productId: true, quantity: true } },
      },
    });
    if (!order) throw new DomainError("not_found");
    // Another company only of the same product line (both in the actor's scope: the reads above are scoped).
    // Another company of the same line is allowed (the person picked this order by id in the search, which shows its
    // company); the "same number in both companies" filter of the search is not repeated here on purpose.
    if (order.companyId !== manual.companyId && !(await sameLine(tx, order.companyId, manual.companyId)))
      throw new DomainError("other_company");
    if (order.cancelledAt || ["VOIDED", "REFUNDED"].includes(order.shopifyFinancialStatus ?? ""))
      throw new DomainError("order_cancelled_in_shopify");
    // Cancelled in the CRM is final (the pipeline never reopens it): attach nothing to it.
    if (order.status === "CANCELLED" || order.status === "FULFILLED_EXTERNALLY")
      throw new DomainError("order_closed_in_crm");
    // Never two shipments: no live shipment and no warehouse write on its way for the Shopify order — except a parcel
    // in trouble (EXCEPTION) that this shipment replaces (confirmed below).
    const live = await tx.fulfillment.findMany({
      where: { orderId: order.id, status: { notIn: [...INACTIVE_SHIPMENT] } },
      select: {
        id: true,
        status: true,
        rawStatus: true,
        externalId: true,
        vendorReference: true,
        connection: { select: { type: true } },
      },
      orderBy: { createdAt: "asc" },
    });
    // Any other live status (or one that turned EXCEPTION after the keys above were taken): refused.
    if (live.some((x) => x.status !== PROBLEM || !keyed.includes(x.id)))
      throw new DomainError("order_has_shipment");
    const problem = live;
    const problemDetail = () => ({
      shipments: problem.map((x) => ({
        reference: referenceLabel(x).slice(0, 120),
        rawStatus: (x.rawStatus ?? "").slice(0, 120) || null,
      })),
    });
    if (problem.length) {
      // Replacing (cancelling) a shipment in the CRM: the same right as cancelling one (OWNER / ADMIN).
      assertCan(actor.role, "orders.cancelShipment");
      // Only a final problem (Lost, Damaged, Destroyed, Rejected by courier, Claim opened, Compensation paid): a parcel
      // "Under investigation", "Underaudit", … may still reach the customer and must stay followed. Only euShipments
      // tells final problems apart; any other warehouse's EXCEPTION is not replaced.
      // The account's euShipments status table, as the poller resolves texts (loaded only here: a plain attach never
      // seeds it).
      const statusTable = await loadStatusTable(actor.accountId);
      const final = problem.every((x) => {
        if (x.connection.type !== "EUSHIPMENTS" || !x.rawStatus) return false;
        const rule = resolveStatus(x.rawStatus, statusTable);
        return rule.matched && rule.category === PROBLEM && rule.final;
      });
      if (!final) throw Object.assign(new DomainError("problem_not_final"), { detail: problemDetail() });
    }
    const pending = await tx.outboundRequest.count({
      where: { fulfillment: { orderId: order.id }, status: { in: [...OPEN_WRITE] } },
    });
    if (pending) throw new DomainError("order_write_pending");
    const shopifyOpen = await tx.shopifyWriteBack.count({
      where: { orderId: order.id, status: { in: ["SENDING", "UNCERTAIN"] } },
    });
    if (shopifyOpen) throw new DomainError("order_write_pending");
    // A reroute of the parcel in trouble still under way (its cancel may yet land): it decides first.
    if (problem.length) {
      const reroutes = await tx.orderReroute.count({
        where: { fromFulfillmentId: { in: problem.map((x) => x.id) }, status: { in: [...OPEN_REROUTE] } },
      });
      if (reroutes) throw new DomainError("order_write_pending");
    }

    // The shipment's lines move to the Shopify order's lines by product and must cover the whole order (a partial
    // parcel would leave items unsent with the order shown as shipped); a label parcel (no lines) covers it all.
    const remaining = new Map(order.lines.map((l) => [l.id, l.quantity]));
    const moved = new Map<string, number>();
    if (f.lines.length) {
      const productOf = new Map(manual.lines.map((l) => [l.id, l.productId]));
      for (const fl of f.lines) {
        const productId = productOf.get(fl.orderLineId);
        let left = fl.quantity;
        for (const l of order.lines) {
          if (!productId || l.productId !== productId || left === 0) continue;
          const take = Math.min(left, remaining.get(l.id) ?? 0);
          if (!take) continue;
          remaining.set(l.id, (remaining.get(l.id) ?? 0) - take);
          moved.set(l.id, (moved.get(l.id) ?? 0) + take);
          left -= take;
        }
        if (left) throw new DomainError("lines_do_not_match");
      }
      if ([...remaining.values()].some((q) => q > 0)) throw new DomainError("lines_do_not_match");
    } else for (const l of order.lines) moved.set(l.id, l.quantity);

    // Replacing a parcel in trouble only when the person confirmed it (the UI asks, then sends the flag).
    if (problem.length && !input.replaceProblemShipment)
      throw Object.assign(new DomainError("order_has_problem_shipment"), { detail: problemDetail() });

    // Cash on delivery: what the parcel collects vs what the Shopify order expects (in the parcel's currency).
    const sentCod =
      manual.paymentMethod === "COD" ? collectableCod(Number(manual.codAmount ?? 0), manual.currency) : 0;
    const orderCurrency = order.codLocalCurrency ?? order.currency;
    const expectedCod =
      order.paymentMethod === "COD"
        ? collectableCod(Number(order.codLocalAmount ?? order.codAmount ?? 0), orderCurrency)
        : 0;
    const codDiffers =
      Math.round(sentCod * 100) !== Math.round(expectedCod * 100) ||
      (sentCod > 0 && expectedCod > 0 && manual.currency !== orderCurrency);
    if (codDiffers && !input.acknowledgeCod)
      throw Object.assign(new DomainError("cod_differs"), {
        detail: {
          sent: sentCod,
          sentCurrency: manual.currency,
          expected: expectedCod,
          expectedCurrency: orderCurrency,
        },
      });

    // The parcel in trouble is replaced BEFORE the manual shipment moves (crm_fulfillment_one_active: one live shipment
    // per order). CANCELLED with its warehouse status kept; the marker event keeps every reader off it for good.
    for (const p of problem) {
      const res = await tx.fulfillment.updateMany({
        where: { id: p.id, orderId: order.id, status: PROBLEM },
        data: { status: "CANCELLED" },
      });
      if (res.count !== 1) throw new DomainError("order_has_shipment");
      await tx.fulfillmentEvent.create({
        data: {
          accountId: actor.accountId,
          fulfillmentId: p.id,
          occurredAt: now,
          source: REPLACED_BY_MANUAL_SOURCE,
          rawStatus: p.rawStatus,
          status: "CANCELLED",
          payload: {
            event: "replaced_by_manual",
            manualOrderId: manual.id,
            manualNumber: manual.number,
            manualFulfillmentId: f.id,
            userId: actor.userId,
          },
        },
      });
    }
    if (problem.length)
      await tx.eushipmentsTracking.updateMany({
        where: { fulfillmentId: { in: problem.map((x) => x.id) } },
        data: { stopPolling: true },
      });

    await transition(tx, {
      orderId: order.id,
      to: f.status as (typeof SHIPPING)[number],
      cause: "manual_link",
      actor: { kind: "user", userId: actor.userId },
      source: "manual.link",
      reason: `manual shipment ${manual.number}`,
      mode: "strict",
    });
    await tx.fulfillmentLine.deleteMany({ where: { fulfillmentId: f.id } });
    await tx.fulfillment.update({ where: { id: f.id }, data: { orderId: order.id } });
    // The manual record keeps pointing at its shipment (the link on its page reads it).
    await tx.manualShipment.update({
      where: { id: manual.manualShipment.id },
      data: { fulfillmentId: f.id },
    });
    if (moved.size)
      await tx.fulfillmentLine.createMany({
        data: [...moved].map(([orderLineId, quantity]) => ({
          accountId: actor.accountId,
          fulfillmentId: f.id,
          orderLineId,
          quantity,
        })),
      });
    // The manual record is closed: its shipment now belongs to the Shopify order.
    await transition(tx, {
      orderId: manual.id,
      to: "CANCELLED",
      cause: "manual_link",
      actor: { kind: "user", userId: actor.userId },
      source: "manual.link",
      reason: `attached to ${order.number}`,
      mode: "strict",
    });
    // The Shopify order's tasks the attached shipment answers.
    const open = await tx.alert.findMany({
      where: {
        isTask: true,
        status: { not: "RESOLVED" },
        entityType: "Order",
        entityId: order.id,
        kind: { in: [...ANSWERED_TASKS] },
      },
      select: { id: true },
    });
    // …and those filed on its old (cancelled / failed) shipments: a warehouse refusal or a cancel in ZOE.
    const oldShipments = await tx.fulfillment.findMany({
      where: { orderId: order.id, id: { not: f.id }, status: { in: [...INACTIVE_SHIPMENT] } },
      select: { id: true },
    });
    if (oldShipments.length)
      open.push(
        ...(await tx.alert.findMany({
          where: {
            isTask: true,
            status: { not: "RESOLVED" },
            entityType: "Fulfillment",
            entityId: { in: oldShipments.map((x) => x.id) },
            kind: { in: [...OLD_SHIPMENT_TASKS] },
          },
          select: { id: true },
        })),
      );
    const note = problem.length
      ? `Attached manual shipment ${manual.number} (replaces ${problem.map((x) => referenceLabel(x)).join(", ")})`
      : `Attached manual shipment ${manual.number}`;
    for (const a of open) {
      const res = await tx.alert.updateMany({
        where: { id: a.id, status: { not: "RESOLVED" } },
        data: { status: "RESOLVED", resolvedAt: now },
      });
      if (res.count === 1)
        await tx.alertNote.create({
          data: { accountId: actor.accountId, alertId: a.id, userId: actor.userId, action: "resolve", note },
        });
    }
    const task = async (kind: string, title: string) =>
      tx.alert.create({
        data: {
          accountId: actor.accountId,
          kind,
          isTask: true,
          severity: "WARNING",
          title,
          entityType: "Order",
          entityId: order.id,
        },
      });
    // Attached although the cash differs: a person reconciles it.
    if (codDiffers)
      await task(
        "manual_link_cod_differs",
        `${order.number}: the attached shipment ${manual.number} collects ${sentCod} ${manual.currency}, the order expects ${expectedCod} ${orderCurrency} — check the cash on delivery`,
      );
    // Shipped long ago: the usual write-back no longer sends its tracking to Shopify.
    if (f.shippedAt && now.getTime() - f.shippedAt.getTime() > WRITE_BACK_DAYS * 86_400_000)
      await task(
        "manual_link_tracking_by_hand",
        `${order.number}: shipment ${manual.number} shipped over ${WRITE_BACK_DAYS} days ago — add its tracking in Shopify by hand`,
      );
    return {
      orderId: order.id,
      orderNumber: order.number,
      manualOrderId: manual.id,
      manualNumber: manual.number,
      fulfillmentId: f.id,
      closedTasks: open.length,
      codDiffers,
      replacedFulfillmentIds: problem.map((x) => x.id),
    };
  });
  await recordAudit({
    accountId: actor.accountId,
    userId: actor.userId,
    action: "manual.link",
    entityType: "Order",
    entityId: result.orderId,
    after: {
      manualOrderId: result.manualOrderId,
      fulfillmentId: result.fulfillmentId,
      codDiffers: result.codDiffers,
      replacedFulfillmentIds: result.replacedFulfillmentIds,
    },
    ip: actor.ip ?? null,
    userAgent: actor.userAgent ?? null,
  });
  // A parcel in trouble was replaced: the order's warehouse case and the tasks whose cause is gone settle now, as after
  // a confirmed warehouse cancel (never throws). Its Shopify fulfillment is not cancelled while the manual shipment is
  // live (writeback cancelStillDue): the manual shipment's FULFIL adopts it and TRACKING writes the new number.
  if (result.replacedFulfillmentIds.length)
    await settleAfterWarehouseCancel(actor.accountId, result.orderId, "manual.link");
  return result;
}

/** On the manual order page: the Shopify order its shipment was attached to (if any). */
export async function attachedTo(
  actor: ScopedActor,
  manualOrderId: string,
): Promise<{ id: string; number: string } | { outOfScope: true } | null> {
  const m = await accountDb(actor.accountId).manualShipment.findFirst({
    where: { orderId: manualOrderId },
    select: {
      fulfillment: {
        select: { orderId: true, order: { select: { id: true, number: true, companyId: true } } },
      },
    },
  });
  if (!m?.fulfillment || m.fulfillment.orderId === manualOrderId) return null;
  const { id, number, companyId } = m.fulfillment.order;
  // Attached to an order of a company the member does not see (another company of the line): said, never named.
  if (actor.companyScope && !actor.companyScope.includes(companyId ?? "")) return { outOfScope: true };
  return { id, number };
}

/**
 * On a Shopify order page (owner report 2026-12-16: the link used to show on the manual order only): the manual
 * shipments sent for this order. `attached` — their shipment was attached here (the manual order is closed, its
 * shipment now this order's); `pending` — manual orders (not cancelled) typed for this order's number (tag
 * `shopify:<number>`) in its company or another company of its product line, in the actor's scope, not attached yet.
 */
export async function manualsSentFor(
  actor: ScopedActor,
  order: { id: string; number: string; source: string; companyId: string | null },
) {
  if (order.source !== "SHOPIFY") return { pending: [], attached: [] };
  const db = accountDb(actor.accountId);
  const companies = await sameLineCompanyIds(asTx(db), order.companyId, actor.companyScope);
  const select = {
    id: true,
    number: true,
    status: true,
    companyId: true,
    company: { select: { name: true } },
  } as const;
  const [pending, attached] = await Promise.all([
    companies.length
      ? db.order.findMany({
          where: {
            source: "MANUAL",
            status: { not: "CANCELLED" },
            companyId: { in: companies },
            tags: { has: shopifyRefTag(order.number) },
          },
          select,
          orderBy: { placedAt: "asc" },
          take: 20,
        })
      : Promise.resolve([]),
    db.order.findMany({
      where: {
        source: "MANUAL",
        id: { not: order.id },
        manualShipment: { fulfillment: { orderId: order.id } },
        ...scope(actor),
      },
      select,
      orderBy: { placedAt: "asc" },
      take: 20,
    }),
  ]);
  const shape = (o: (typeof pending)[number]) => ({
    id: o.id,
    number: o.number,
    status: o.status,
    otherCompany: o.companyId !== order.companyId ? (o.company?.name ?? null) : null,
  });
  const attachedIds = new Set(attached.map((o) => o.id));
  // A manual of another company counts only when that company has no Shopify order of its own with this number (two
  // companies with #1001: a manual of B tagged 1001 belongs to B's order, never to A's).
  const otherCompanies = [
    ...new Set(pending.map((o) => o.companyId).filter((c): c is string => !!c && c !== order.companyId)),
  ];
  const ownNumber = await companiesWithShopifyNumber(asTx(db), otherCompanies, order.number);
  return {
    pending: pending
      .filter((o) => !attachedIds.has(o.id))
      .filter((o) => o.companyId === order.companyId || !ownNumber.has(o.companyId ?? ""))
      .map(shape),
    attached: attached.map(shape),
  };
}
