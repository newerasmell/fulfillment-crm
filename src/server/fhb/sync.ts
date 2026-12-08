import type { Prisma } from "@/generated/prisma/client";
import { adoptNewWarehouseProductsSafe } from "@/server/lines/catalogue";
import { COURIER_SOURCE, courierEvents } from "./courier";
import { FhbError, type FhbClient, type FhbClientOptions } from "@/integrations/fhb-v3/client";
import { mapFhbProductView } from "@/integrations/fhb-v3/mapper";
import { lineProductWhere } from "@/server/lines/lines";
import {
  crmSkuFromFhbId,
  isoDate,
  mapFhbCod,
  mapFhbMovement,
  mapFhbOrderMirror,
  mapFhbReturn,
} from "@/integrations/fhb-v3/read-mapper";
import type { FhbOrderListItem, FhbOrderView, FhbProductView } from "@/integrations/fhb-v3/schemas";
import { logger } from "@/lib/logger";
import { scrubText } from "@/lib/scrub";
import { accountDb, withAccountTransaction } from "@/server/db/client";
import {
  applyFhbOrderView,
  fhbStornoBase,
  isStornoCarrier,
  raiseAlertOnce,
  STORNO_CARRIER_STATUSES,
} from "./apply";
import { fhbClientForConnection } from "./connection";
import { refreshSuspiciousLinksSafe } from "@/server/products/suspicious";

/**
 * FHB read side (P2-02): GET/list calls only, so they run in every liveMode including READ_ONLY (the mode gates
 * writes; reads change nothing at FHB). Every run writes the local mirror that the screens read:
 *  - products (paged 250) → VendorProduct + StockLevel (physical + free), auto-matched to the master Product by
 *    SKU after stripping the connection prefix — never by EAN;
 *  - stock/all → physical quantity; stock/movements (500/page) → StockMovement;
 *  - order/history (100/page) → FhbOrderMirror (+ the CRM shipment when we know the order);
 *  - rma/list → FhbOrderMirror with inRma; return/list → FhbReturnMirror; cod/list → FhbCodMirror
 *    (+ Fulfillment.codStatus); parcel-service → FhbCarrier; delivery-point → FhbPickupPoint.
 * Windows overlap the previous run so items that moved between pages during a run are caught next time.
 * Re-running any sync is harmless (upserts keyed by vendor ids).
 */

export const FHB_SYNC_RESOURCES = [
  "products",
  "stock",
  "movements",
  "orders",
  "rma",
  "returns",
  "cod",
  "carriers",
  "pickupPoints",
  "order",
] as const;
export type FhbSyncResource = (typeof FHB_SYNC_RESOURCES)[number];
/** What the 30-minute reconcile runs (pick-up points are loaded per service/country on request). */
export const FHB_PERIODIC_RESOURCES: FhbSyncResource[] = [
  "products",
  "stock",
  "movements",
  "orders",
  "rma",
  "returns",
  "cod",
  "carriers",
];

export const PAGE_SIZE = { products: 250, orders: 100, rma: 100, returns: 100, cod: 100, movements: 500 };
const MAX_PAGES = 2000;
const DAY = 86_400_000;
export const WINDOWS = {
  /** order/history: created in the last N days (status changes of older orders come via callbacks/order read). */
  ordersDays: 30,
  ordersFirstDays: 90,
  /** rma/list and return/list: overlap of the previous good run; first run looks this far back. */
  overlapDays: 3,
  returnsFirstDays: 90,
  /** cod/list: payouts happen weeks after creation, so a wide window every run. */
  codDays: 120,
  movementsFirstDays: 30,
  movementsOverlapMs: 60 * 60_000,
  /** Carriers and loaded pick-up point lists are refreshed at most this often by the reconcile. */
  carriersMaxAgeMs: DAY,
};

const json = (v: unknown) => JSON.parse(JSON.stringify(v ?? null)) as Prisma.InputJsonValue;

/** Walks a paged list until FHB says there is nothing more (short page, empty page or `total` reached). */
async function eachPage<T>(
  fetchPage: (page: number) => Promise<{ total: number; items: T[] }>,
  pageSize: number,
  onPage: (items: T[]) => Promise<void>,
) {
  let seen = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { total, items } = await fetchPage(page);
    if (items.length === 0) break;
    await onPage(items);
    seen += items.length;
    if (items.length < pageSize || seen >= total) break;
  }
  return seen;
}

export interface SyncContext {
  accountId: string;
  connectionId: string;
  client: FhbClient;
  now: Date;
}

// ───────────── products and stock ─────────────

/** Upserts one page of products in one transaction and links unlinked ones to the master by SKU. */
/** Interactive transactions of the read sync: a slow database must not turn a good sync into a failure. */
const SYNC_TX = { timeout: 30_000, maxWait: 15_000 };

/** Products per transaction: a 250-product page in one transaction outlived the timeout in production. */
const PRODUCT_TX_BATCH = 50;

async function upsertProducts(ctx: SyncContext, views: FhbProductView[], skuPrefixRule: unknown) {
  // Automatic matching stays inside the connection's product line (P5-00).
  const conn = await accountDb(ctx.accountId).fulfillmentConnection.findUnique({
    where: { id: ctx.connectionId },
    select: { company: { select: { lineId: true } } },
  });
  const lineId = conn?.company?.lineId ?? null;
  for (let i = 0; i < views.length; i += PRODUCT_TX_BATCH) {
    await upsertProductBatch(ctx, views.slice(i, i + PRODUCT_TX_BATCH), skuPrefixRule, lineId);
  }
}

async function upsertProductBatch(
  ctx: SyncContext,
  views: FhbProductView[],
  skuPrefixRule: unknown,
  lineId: string | null,
) {
  const { accountId, connectionId, now } = ctx;
  await withAccountTransaction(
    accountId,
    async (tx) => {
      const skus = [
        ...new Set(views.map((v) => crmSkuFromFhbId(v.id, skuPrefixRule)).filter((s): s is string => !!s)),
      ];
      const masters = await tx.product.findMany({
        where: { accountId, sku: { in: skus }, archived: false, ...lineProductWhere(lineId) },
        select: { id: true, sku: true },
      });
      const productBySku = new Map(masters.map((p) => [p.sku, p.id]));
      for (const view of views) {
        const p = mapFhbProductView(view);
        const sku = crmSkuFromFhbId(p.vendorId, skuPrefixRule);
        const match = sku ? (productBySku.get(sku) ?? null) : null;
        const existing = await tx.vendorProduct.findUnique({
          where: { connectionId_vendorId: { connectionId, vendorId: p.vendorId } },
          select: { id: true, productId: true, unlinkedAt: true },
        });
        const data = {
          vendorCode: p.vendorCode,
          // Read-only mirror of FHB's EAN; never sent back, never a key.
          vendorEan: p.vendorEan,
          archived: p.archived,
          lastSyncAt: now,
          raw: json(view),
        };
        const vp = existing
          ? await tx.vendorProduct.update({
              where: { id: existing.id },
              data: {
                ...data,
                // Never re-link one a person unlinked (suspicious link).
                ...(!existing.productId && !existing.unlinkedAt && match ? { productId: match } : {}),
              },
              select: { id: true },
            })
          : await tx.vendorProduct.create({
              data: { accountId, connectionId, vendorId: p.vendorId, productId: match, ...data },
              select: { id: true },
            });
        if (p.physical === null && p.free === null) continue;
        const level = await tx.stockLevel.findUnique({ where: { vendorProductId: vp.id } });
        const physical = p.physical ?? level?.physical ?? 0;
        const free = p.free ?? level?.free ?? 0;
        const reserved = level?.reserved ?? 0;
        const sellable = Math.max(0, Math.min(free, physical - reserved));
        await tx.stockLevel.upsert({
          where: { vendorProductId: vp.id },
          create: {
            accountId,
            vendorProductId: vp.id,
            physical,
            free,
            reserved,
            sellable,
            snapshotAt: now,
            source: "POLL",
          },
          update: { physical, free, sellable, snapshotAt: now, source: "POLL" },
        });
      }
    },
    SYNC_TX,
  );
}

export async function syncFhbProducts(ctx: SyncContext) {
  const connection = await accountDb(ctx.accountId).fulfillmentConnection.findUniqueOrThrow({
    where: { id: ctx.connectionId },
    select: { skuPrefixRule: true },
  });
  const count = await eachPage(
    async (page) => {
      const r = await ctx.client.listProducts(page);
      return { total: r.total, items: r.products };
    },
    PAGE_SIZE.products,
    (items) => upsertProducts(ctx, items, connection.skuPrefixRule),
  );
  // Warehouse names may have changed (a SKU reused for another product): re-check this warehouse's links.
  await refreshSuspiciousLinksSafe(
    ctx.accountId,
    { vendors: { connectionId: ctx.connectionId } },
    "fhb_products",
  );
  // Products created directly in ZOE become master products of the line (when its catalogue is the source).
  const adopted = await adoptNewWarehouseProductsSafe(ctx.accountId, ctx.connectionId);
  return {
    count,
    ...(adopted.adopted ? { createdMasters: adopted.created, linkedMasters: adopted.linked } : {}),
  };
}

/** GET /stock/all: physical quantity only (`free` stays what the product list said). */
export async function syncFhbStock(ctx: SyncContext) {
  const { accountId, connectionId, now } = ctx;
  const levels = await ctx.client.stockAll();
  let count = 0;
  for (let i = 0; i < levels.length; i += 100) {
    const chunk = levels.slice(i, i + 100);
    count += await withAccountTransaction(
      accountId,
      async (tx) => {
        const vps = await tx.vendorProduct.findMany({
          where: { accountId, connectionId, vendorId: { in: chunk.map((l) => l.id) } },
          select: { id: true, vendorId: true, stockLevel: true },
        });
        const byId = new Map(vps.map((v) => [v.vendorId, v]));
        let n = 0;
        for (const l of chunk) {
          const vp = byId.get(l.id);
          // Products not mirrored yet arrive with the next product sync (it carries free stock too).
          if (!vp || typeof l.quantity !== "number") continue;
          const physical = Math.trunc(l.quantity);
          const free = vp.stockLevel?.free ?? 0;
          const reserved = vp.stockLevel?.reserved ?? 0;
          const sellable = Math.max(0, Math.min(free, physical - reserved));
          await tx.stockLevel.upsert({
            where: { vendorProductId: vp.id },
            create: {
              accountId,
              vendorProductId: vp.id,
              physical,
              free,
              reserved,
              sellable,
              snapshotAt: now,
              source: "POLL",
            },
            update: { physical, sellable, snapshotAt: now, source: "POLL" },
          });
          n++;
        }
        return n;
      },
      SYNC_TX,
    );
  }
  return { count };
}

export async function syncFhbMovements(ctx: SyncContext, cursor: { lastDate?: string }) {
  const { accountId, connectionId, now } = ctx;
  const last = cursor.lastDate ? Date.parse(cursor.lastDate) : NaN;
  const from = Number.isFinite(last)
    ? new Date(last - WINDOWS.movementsOverlapMs)
    : new Date(now.getTime() - WINDOWS.movementsFirstDays * DAY);
  let maxDate = Number.isFinite(last) ? last : 0;
  const count = await eachPage(
    async (page) => {
      const r = await ctx.client.stockMovements({ from: from.toISOString(), page });
      return { total: r.total, items: r.movements };
    },
    PAGE_SIZE.movements,
    async (items) => {
      const rows = items.map(mapFhbMovement);
      const vps = await accountDb(accountId).vendorProduct.findMany({
        where: {
          connectionId,
          vendorId: { in: [...new Set(rows.map((r) => r.productId).filter((x): x is string => !!x))] },
        },
        select: { id: true, vendorId: true },
      });
      const vpOf = new Map(vps.map((v) => [v.vendorId, v.id]));
      await accountDb(accountId).stockMovement.createMany({
        skipDuplicates: true,
        data: rows.map((r, i) => ({
          accountId,
          connectionId,
          vendorProductId: (r.productId && vpOf.get(r.productId)) || null,
          externalId: r.externalId,
          kind: r.kind,
          quantity: r.quantity,
          occurredAt: r.occurredAt ?? now,
          raw: json(items[i]),
        })),
      });
      for (const r of rows) if (r.occurredAt) maxDate = Math.max(maxDate, r.occurredAt.getTime());
    },
  );
  return { count, cursor: maxDate ? { lastDate: new Date(maxDate).toISOString() } : cursor };
}

// ───────────── orders, RMA ─────────────

async function alertUnknownOrderStatus(accountId: string, connectionId: string, raw: string | null) {
  await raiseAlertOnce(accountId, {
    kind: "fhb_unknown_status",
    severity: "WARNING",
    title: `Unknown FHB order status "${raw ?? ""}" — extend the status map`,
    entityType: "FhbStatus",
    entityId: `${connectionId}:${raw ?? ""}`,
  });
}

/** Mirrors FHB order views and moves the CRM shipments we know (only when something changed). */
export async function upsertFhbOrders(
  ctx: Omit<SyncContext, "client">,
  listed: FhbOrderListItem[],
  opts: { fromRma?: boolean; source: string },
) {
  const { accountId, connectionId, now } = ctx;
  // Orders FHB lists without id or uid cannot be mirrored (none seen so far); everything else is.
  const pairs = listed.flatMap((v) => {
    const row = mapFhbOrderMirror(v, opts);
    return row ? [{ view: v, row }] : [];
  });
  const views = pairs.map((p) => p.view);
  const rows = pairs.map((p) => p.row);
  await withAccountTransaction(accountId, async (tx) => {
    for (let i = 0; i < rows.length; i++) {
      const { alert: _alert, inRma, ...r } = rows[i]!;
      const data = { ...r, raw: json(views[i]), lastSyncAt: now };
      await tx.fhbOrderMirror.upsert({
        where: { connectionId_externalId: { connectionId, externalId: r.externalId } },
        create: { accountId, connectionId, ...data, inRma },
        // Once seen in rma/list an order stays flagged; order/history does not know about RMA.
        update: { ...data, ...(inRma ? { inRma: true } : {}) },
      });
    }
  });
  const unknown = new Set(rows.filter((r) => r.alert === "unknown_status").map((r) => r.rawStatus));
  for (const raw of unknown) await alertUnknownOrderStatus(accountId, connectionId, raw);

  // CRM shipments: re-apply only when the warehouse says something new (applyFhbOrderView is idempotent).
  // An order cancelled in ZOE comes back as "{our id}#STORNO#…" (apply.ts fhbStornoBase): look it up by our id.
  const ourId = (externalId: string) => fhbStornoBase(externalId) ?? externalId;
  const known = await accountDb(accountId).fulfillment.findMany({
    where: { connectionId, externalId: { in: rows.map((r) => ourId(r.externalId)) } },
    select: {
      id: true,
      externalId: true,
      rawStatus: true,
      status: true,
      trackingNumbers: true,
      returnInfo: true,
    },
  });
  const byId = new Map(known.map((f) => [f.externalId, f]));
  // The carrier events already stored, by key (one read for the page; an event FHB rewrites is simply a new key).
  const storedKeys = new Map<string, Set<string>>();
  if (known.length)
    for (const e of await accountDb(accountId).fulfillmentEvent.findMany({
      where: { fulfillmentId: { in: known.map((f) => f.id) }, source: COURIER_SOURCE },
      select: { fulfillmentId: true, payload: true },
    })) {
      const key = (e.payload as { key?: string } | null)?.key;
      if (!key) continue;
      const set = storedKeys.get(e.fulfillmentId) ?? new Set<string>();
      set.add(key);
      storedKeys.set(e.fulfillmentId, set);
    }
  let applied = 0;
  let failed = 0;
  // One shipment the CRM cannot apply never stops the page (2026-11-29: one order failed every orders / rma sync
  // of a connection for days). It gets its own task; the rest of the warehouse keeps syncing.
  const apply = async (view: FhbOrderView, fulfillmentId: string) => {
    try {
      await applyFhbOrderView(accountId, connectionId, view, opts.source, now);
      applied++;
    } catch (err) {
      // The database or the connection to it is down: that is not about this shipment — fail the job (retried).
      const msg = String((err as Error)?.message ?? err);
      if (TRANSIENT_DB.test(msg) || TRANSIENT_DB.test(String((err as { code?: unknown }).code ?? "")))
        throw err;
      // The same failure on many shipments is a bug of ours, not one bad shipment: fail the job (and so the sync,
      // which the watchdog then reports) instead of paging once per shipment.
      if (++failed >= MAX_APPLY_FAILURES) throw err;
      const pe = err as { code?: unknown; meta?: { modelName?: unknown } };
      const code = [pe.code, pe.meta?.modelName]
        .filter((x): x is string => typeof x === "string" && /^[A-Za-z0-9_]{1,40}$/.test(x))
        .join(":");
      logger.error(
        { connectionId, fulfillmentId, err: scrubText(String((err as Error)?.message ?? err), 500) },
        "fhb sync: shipment not applied",
      );
      await raiseAlertOnce(accountId, {
        kind: "fhb_apply_failed",
        severity: "CRITICAL",
        isTask: true,
        title: `FHB: статусът на пратка ${String(view.id).slice(0, 64)} от склада не може да се запише в CRM (${code || "error"}) — останалите се синхронизират; нужна е проверка`,
        body: scrubText(String((err as Error)?.message ?? err), 2000),
        entityType: "Fulfillment",
        entityId: fulfillmentId,
      });
    }
  };
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const f = byId.get(ourId(r.externalId));
    // Cancelled in ZOE: the id renamed ("#STORNO#"), or the order moved to the carrier "STORNO OBJEDNAVKY" while the
    // status stays "sent" (2026-11-24) — neither changes the status or tracking, so it is applied here.
    if (
      f &&
      (fhbStornoBase(r.externalId) ||
        (isStornoCarrier(views[i]!.parcel_service) &&
          STORNO_CARRIER_STATUSES.has((r.rawStatus ?? "").toLowerCase()))) &&
      f.status !== "CANCELLED"
    ) {
      const v = views[i]!;
      if (v.id) await apply(v as FhbOrderView, f.id);
      continue;
    }
    if (!f) continue;
    const changed =
      f.rawStatus !== r.rawStatus ||
      f.trackingNumbers.join("|") !== r.trackingNumbers.join("|") ||
      (!!r.returnedAt && !f.returnInfo) ||
      // A carrier event not stored yet (FHB's status stays "sent" while the carrier moves or returns the parcel).
      courierEvents(views[i]!).some((e) => !storedKeys.get(f.id)?.has(e.key));
    if (!changed) continue;
    // Only orders with an id can be CRM shipments (their externalId is the id we sent).
    const view = views[i]!;
    if (!view.id) continue;
    await apply(view as FhbOrderView, f.id);
  }
  return { applied, failed };
}

/** Errors of the database itself (connection, pool, timeouts), not of one row: those still fail the sync job. */
const MAX_APPLY_FAILURES = 5;
const TRANSIENT_DB =
  /\bP1\d{3}\b|\bP2024\b|\bP2028\b|ECONN|ETIMEDOUT|timed? ?out|connection (?:terminated|closed|refused)|too many (?:clients|connections)|\bP2034\b|\b40001\b|\b40P01\b|deadlock|could not serialize/i;

export async function syncFhbOrders(ctx: SyncContext, hasRunBefore: boolean) {
  const days = hasRunBefore ? WINDOWS.ordersDays : WINDOWS.ordersFirstDays;
  const from = new Date(ctx.now.getTime() - days * DAY).toISOString();
  let failed = 0;
  const count = await eachPage(
    async (page) => {
      const r = await ctx.client.orderHistory({ from, page });
      return { total: r.total, items: r.orders };
    },
    PAGE_SIZE.orders,
    async (items) => {
      failed += (await upsertFhbOrders(ctx, items, { source: "sync.orders" })).failed;
    },
  );
  return { count, failed };
}

export async function syncFhbRma(ctx: SyncContext, lastOkAt: Date | null) {
  let failed = 0;
  const from = isoDate(
    lastOkAt
      ? new Date(lastOkAt.getTime() - WINDOWS.overlapDays * DAY)
      : new Date(ctx.now.getTime() - WINDOWS.returnsFirstDays * DAY),
  );
  const count = await eachPage(
    async (page) => {
      const r = await ctx.client.rmaList({ from, page });
      return { total: r.total, items: r.items };
    },
    PAGE_SIZE.rma,
    async (items) => {
      failed += (await upsertFhbOrders(ctx, items, { fromRma: true, source: "sync.rma" })).failed;
    },
  );
  return { count, failed };
}

/** GET /order?id= — refresh one order in the mirror (and its CRM shipment). null when FHB does not know it. */
export async function refreshFhbOrder(ctx: SyncContext, externalId: string) {
  const view = await ctx.client.getOrder(externalId);
  if (!view) return null;
  const r = await upsertFhbOrders(ctx, [view], { source: "sync.order" });
  // An operator asked for this one order: say it did not go through (its task has the details).
  if (r.failed) throw new Error("apply_failed");
  return view.id;
}

// ───────────── local returns, COD ─────────────

export async function syncFhbReturns(ctx: SyncContext, lastOkAt: Date | null) {
  const { accountId, connectionId, now } = ctx;
  const from = isoDate(
    lastOkAt
      ? new Date(lastOkAt.getTime() - WINDOWS.overlapDays * DAY)
      : new Date(now.getTime() - WINDOWS.returnsFirstDays * DAY),
  );
  const count = await eachPage(
    async (page) => {
      const r = await ctx.client.returnList({ from, page });
      return { total: r.total, items: r.items };
    },
    PAGE_SIZE.returns,
    async (items) => {
      await withAccountTransaction(accountId, async (tx) => {
        for (const item of items) {
          const r = mapFhbReturn(item);
          const data = {
            vendorId: r.vendorId,
            depotId: r.depotId,
            type: r.type,
            status: r.status,
            weight: r.weight,
            barcodes: r.barcodes,
            items: json(r.items),
            photos: json(r.photos),
            vendorCreatedAt: r.vendorCreatedAt,
            raw: json(item),
            lastSyncAt: now,
          };
          await tx.fhbReturnMirror.upsert({
            where: { connectionId_uid: { connectionId, uid: r.uid } },
            create: { accountId, connectionId, uid: r.uid, ...data },
            update: data,
          });
        }
      });
    },
  );
  return { count };
}

export async function syncFhbCod(ctx: SyncContext) {
  const { accountId, connectionId, now } = ctx;
  const from = isoDate(new Date(now.getTime() - WINDOWS.codDays * DAY));
  const unknown = new Set<string>();
  const count = await eachPage(
    async (page) => {
      const r = await ctx.client.codList({ from, page });
      return { total: r.total, items: r.items };
    },
    PAGE_SIZE.cod,
    async (listed) => {
      const pairs = listed.flatMap((item) => {
        const row = mapFhbCod(item);
        return row ? [{ item, row }] : [];
      });
      const rows = pairs.map((p) => p.row);
      const items = pairs.map((p) => p.item);
      await withAccountTransaction(accountId, async (tx) => {
        for (let i = 0; i < rows.length; i++) {
          const { unknownStatus, ...r } = rows[i]!;
          if (unknownStatus && r.status) unknown.add(r.status);
          const data = { ...r, raw: json(items[i]), lastSyncAt: now };
          await tx.fhbCodMirror.upsert({
            where: { connectionId_externalId: { connectionId, externalId: r.externalId } },
            create: { accountId, connectionId, ...data },
            update: data,
          });
          // The CRM shipment shows the raw COD status (waiting / received / paid) as FHB reports it.
          await tx.fulfillment.updateMany({
            where: { accountId, connectionId, externalId: r.externalId, NOT: { codStatus: r.status } },
            data: { codStatus: r.status },
          });
        }
      });
    },
  );
  for (const raw of unknown) {
    await raiseAlertOnce(accountId, {
      kind: "fhb_unknown_cod_status",
      severity: "WARNING",
      title: `Unknown FHB COD status "${raw}"`,
      entityType: "FhbStatus",
      entityId: `${connectionId}:cod:${raw}`,
    });
  }
  return { count };
}

// ───────────── carriers and pick-up points ─────────────

export async function syncFhbCarriers(ctx: SyncContext) {
  const { accountId, connectionId, now } = ctx;
  const services = await ctx.client.parcelServices();
  await withAccountTransaction(accountId, async (tx) => {
    for (const s of services) {
      await tx.fhbCarrier.upsert({
        where: { connectionId_code: { connectionId, code: s.code } },
        create: { accountId, connectionId, code: s.code, name: s.name ?? null, lastSyncAt: now },
        update: { name: s.name ?? null, lastSyncAt: now },
      });
    }
    // A carrier FHB no longer offers on this account disappears (codes are resolved at runtime, §2.5).
    await tx.fhbCarrier.deleteMany({
      where: { accountId, connectionId, code: { notIn: services.map((s) => s.code) } },
    });
  });
  return { count: services.length };
}

/** GET /delivery-point/{service}?country= — replaces exactly that (service, country) list. 404 = none. */
export async function syncFhbPickupPoints(ctx: SyncContext, service: string, country: string | null) {
  const { accountId, connectionId, now } = ctx;
  const queryCountry = country?.trim().toUpperCase() ?? "";
  const points = await ctx.client.deliveryPoints(service, queryCountry || undefined);
  await withAccountTransaction(
    accountId,
    async (tx) => {
      await tx.fhbPickupPoint.deleteMany({ where: { accountId, connectionId, service, queryCountry } });
      for (let i = 0; i < points.length; i += 1000) {
        await tx.fhbPickupPoint.createMany({
          skipDuplicates: true,
          data: points.slice(i, i + 1000).map((p) => ({
            accountId,
            connectionId,
            service,
            queryCountry,
            vendorId: p.id,
            externalCode: p.external_code ?? null,
            name: p.name ?? null,
            street: p.street ?? null,
            city: p.city ?? null,
            zip: p.zip ?? null,
            country: p.country?.toUpperCase() ?? null,
            lastSyncAt: now,
          })),
        });
      }
    },
    { timeout: 60_000 },
  );
  return { count: points.length };
}

/** The (service, country) lists loaded so far, for the daily refresh. */
async function loadedPickupLists(accountId: string, connectionId: string) {
  const rows = await accountDb(accountId).fhbPickupPoint.groupBy({
    by: ["service", "queryCountry"],
    where: { connectionId },
    _min: { lastSyncAt: true },
  });
  return rows.map((r) => ({ service: r.service, country: r.queryCountry, at: r._min.lastSyncAt }));
}

// ───────────── runner ─────────────

export interface FhbSyncRequest {
  resource: FhbSyncResource;
  service?: string;
  country?: string;
  /** Carriers: refresh even if fresh. */
  force?: boolean;
  /** `order`: the FHB order id to re-read (GET /order?id=). */
  externalId?: string;
}

/**
 * Runs one read resource for one connection and records the outcome in FhbSyncState (screens show freshness
 * and the last error). Failures are recorded and re-thrown so the job is retried.
 */
export async function runFhbSync(
  accountId: string,
  connectionId: string,
  req: FhbSyncRequest,
  opts: { clientOptions?: FhbClientOptions; now?: Date } = {},
) {
  const db = accountDb(accountId);
  const connection = await db.fulfillmentConnection.findUnique({
    where: { id: connectionId },
    select: { type: true, enabled: true, credentialId: true },
  });
  if (!connection || connection.type !== "FHB_V3" || !connection.enabled || !connection.credentialId) {
    return { skipped: true as const };
  }
  const now = opts.now ?? new Date();
  const stateKey = { connectionId_resource: { connectionId, resource: req.resource } };
  const state = await db.fhbSyncState.findUnique({ where: stateKey });
  if (
    req.resource === "carriers" &&
    !req.force &&
    state?.lastOkAt &&
    now.getTime() - state.lastOkAt.getTime() < WINDOWS.carriersMaxAgeMs
  ) {
    return { skipped: true as const };
  }
  await db.fhbSyncState.upsert({
    where: stateKey,
    create: { accountId, connectionId, resource: req.resource, lastRunAt: now },
    update: { lastRunAt: now },
  });
  const client = await fhbClientForConnection(accountId, connectionId, opts.clientOptions ?? {});
  const ctx: SyncContext = { accountId, connectionId, client, now };
  try {
    let count = 0;
    let cursor = (state?.cursor ?? {}) as Record<string, unknown>;
    switch (req.resource) {
      case "products":
        ({ count } = await syncFhbProducts(ctx));
        break;
      case "stock":
        ({ count } = await syncFhbStock(ctx));
        break;
      case "movements": {
        const r = await syncFhbMovements(ctx, cursor as { lastDate?: string });
        count = r.count;
        cursor = r.cursor;
        break;
      }
      case "orders": {
        const r = await syncFhbOrders(ctx, !!state?.lastOkAt);
        count = r.count;
        // The orders window does not depend on lastOkAt, so it advances; the screen still shows the failures.
        if (r.failed) {
          await db.fhbSyncState.update({
            where: stateKey,
            data: {
              lastOkAt: now,
              lastError: `apply_failed:${r.failed}`,
              lastCount: count,
              cursor: json(cursor),
            },
          });
          return { skipped: false as const, count };
        }
        break;
      }
      case "rma": {
        const r = await syncFhbRma(ctx, state?.lastOkAt ?? null);
        count = r.count;
        // rma reads from lastOkAt back: a return not applied must stay in that window until it is, so the sync
        // does not count as good (the watchdog reports it if it lasts; the shipment has its own task).
        if (r.failed) {
          await db.fhbSyncState.update({
            where: stateKey,
            data: { lastError: `apply_failed:${r.failed}`, lastCount: count },
          });
          return { skipped: false as const, count };
        }
        break;
      }
      case "returns":
        ({ count } = await syncFhbReturns(ctx, state?.lastOkAt ?? null));
        break;
      case "cod":
        ({ count } = await syncFhbCod(ctx));
        break;
      case "carriers": {
        ({ count } = await syncFhbCarriers(ctx));
        // Loaded pick-up point lists are refreshed with the carriers (at most daily).
        for (const l of await loadedPickupLists(accountId, connectionId)) {
          await syncFhbPickupPoints(ctx, l.service, l.country || null);
        }
        break;
      }
      case "order": {
        if (!req.externalId) throw new Error("order needs an externalId");
        count = (await refreshFhbOrder(ctx, req.externalId)) ? 1 : 0;
        break;
      }
      case "pickupPoints": {
        if (!req.service) throw new Error("pickupPoints needs a service");
        ({ count } = await syncFhbPickupPoints(ctx, req.service, req.country ?? null));
        break;
      }
    }
    await db.fhbSyncState.update({
      where: stateKey,
      data: { lastOkAt: now, lastError: null, lastCount: count, cursor: json(cursor) },
    });
    return { skipped: false as const, count };
  } catch (err) {
    // Database errors carry internals that mean nothing on the screen: log them, show a code.
    const dbError = /^PrismaClient/.test((err as Error)?.constructor?.name ?? "");
    if (dbError)
      logger.error(
        { connectionId, resource: req.resource, err: (err as Error).message },
        "fhb sync: database error",
      );
    // The Prisma error code and table (e.g. "db_error:P2028:Order") say what failed without internals.
    const pe = err as { code?: unknown; meta?: { modelName?: unknown } };
    const dbCode = [pe.code, pe.meta?.modelName]
      .filter((x): x is string => typeof x === "string" && /^[A-Za-z0-9_]{1,40}$/.test(x))
      .join(":");
    const message =
      err instanceof FhbError
        ? `${err.code}: ${err.message}`
        : dbError
          ? `db_error${dbCode ? `:${dbCode}` : ""}`
          : scrubText((err as Error).message ?? "error");
    await db.fhbSyncState.update({ where: stateKey, data: { lastError: scrubText(message) } });
    logger.warn({ connectionId, resource: req.resource, code: (err as FhbError).code }, "fhb sync failed");
    throw err;
  }
}

/** Operator link of an unmatched FHB product to a master product (EAN is never used). */
export async function linkVendorProductToSku(
  accountId: string,
  vendorProductId: string,
  sku: string,
): Promise<"linked" | "no_product" | "not_found"> {
  return withAccountTransaction(accountId, async (tx) => {
    const vp = await tx.vendorProduct.findFirst({ where: { accountId, id: vendorProductId } });
    if (!vp) return "not_found";
    const product = await tx.product.findFirst({
      where: { accountId, sku: sku.trim(), archived: false },
      select: { id: true },
    });
    if (!product) return "no_product";
    await tx.vendorProduct.update({
      where: { id: vp.id },
      data: { productId: product.id, unlinkedAt: null },
    });
    return "linked" as const;
  }).then(async (r) => {
    if (r === "linked")
      await refreshSuspiciousLinksSafe(accountId, { vendors: { id: vendorProductId } }, "fhb_link");
    return r;
  });
}
