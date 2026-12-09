import { companyFilter } from "@/server/companies";
import { accountDb } from "@/server/db/client";
import { STOCK_CONNECTION_TYPES } from "@/server/routing/engine";
import { boardProductWhere, type StockCtx } from "./board";
import { crmReservations, isStale, reservationKey, sellableOf, shownReserved } from "./levels";
import { getStockSettings, staleHoursFor } from "./settings";

/**
 * „Общо в складовете“ (owner request 2026-11-23): how many units each warehouse holds in total, per company, at a
 * glance (e.g. Company A · euShipments: N бр.). Sums the warehouses' own last numbers over every product of the
 * member's companies and the sidebar's product line (the board's products; the first link per product and warehouse):
 *  - units: on the shelves (FHB physical; euShipments has one number, already without its accepted orders);
 *  - free: as on the board — the warehouse's number minus what the CRM holds (orders not sent yet, units a
 *    warehouse could not give);
 *  - reserved: what the CRM holds there (the „заделени“ drill-down, reserved.ts, explains it order by order);
 *  - products: how many products have at least one unit there.
 * Reads only.
 */
export async function warehouseTotals(ctx: StockCtx, now: Date = new Date()) {
  const [scope, settings, reservations] = await Promise.all([
    totalsScope(ctx),
    getStockSettings(ctx.accountId),
    crmReservations(ctx.accountId),
  ]);
  const { connections, cells } = scope;
  if (!connections.length) return { companies: [], units: 0, free: 0 };
  const byConn = new Map(
    connections.map((c) => [
      c.id,
      { units: 0, free: 0, reserved: 0, products: 0, oldest: null as Date | null },
    ]),
  );
  for (const cell of cells) {
    const { level } = cell;
    const t = byConn.get(cell.connectionId)!;
    const units = Math.max(0, level.physical);
    const reserved = reservations.get(reservationKey(cell.connectionId, cell.productId)) ?? 0;
    t.units += units;
    t.free += sellableOf(level, reserved);
    // What the CRM holds, as the „заделени“ drill-down (reserved.ts) splits it: a frozen product = its shelf units.
    t.reserved += shownReserved(reserved, level.physical);
    if (units > 0) t.products++;
    if (!t.oldest || level.snapshotAt < t.oldest) t.oldest = level.snapshotAt;
  }
  const companies = new Map<
    string,
    {
      id: string;
      name: string;
      units: number;
      free: number;
      warehouses: {
        id: string;
        name: string;
        type: string;
        units: number;
        free: number;
        reserved: number;
        products: number;
        snapshotAt: Date | null;
        stale: boolean;
      }[];
    }
  >();
  for (const c of connections) {
    const t = byConn.get(c.id)!;
    const co = c.company ?? { id: "", name: "—" };
    const entry = companies.get(co.id) ?? { id: co.id, name: co.name, units: 0, free: 0, warehouses: [] };
    entry.units += t.units;
    entry.free += t.free;
    entry.warehouses.push({
      id: c.id,
      name: c.name,
      type: c.type,
      units: t.units,
      free: t.free,
      reserved: t.reserved,
      products: t.products,
      snapshotAt: t.oldest,
      // The oldest number of the warehouse decides: one fresh product does not hide many stale ones.
      stale: !!t.oldest && isStale(t.oldest, staleHoursFor(settings, c.type), now),
    });
    companies.set(co.id, entry);
  }
  const list = [...companies.values()].sort((a, b) => a.name.localeCompare(b.name));
  return {
    companies: list,
    units: list.reduce((s, c) => s + c.units, 0),
    free: list.reduce((s, c) => s + c.free, 0),
  };
}

/**
 * The (warehouse, product) cells the card sums: the stock warehouses of the member's companies (header scope), the
 * board's products (not archived, the sidebar's product line), the first non-archived link per product and
 * warehouse, only where the warehouse gave a number. Shared with the „заделени“ drill-down (reserved.ts) so both
 * read exactly the same cells.
 */
export async function totalsScope(
  ctx: StockCtx,
  opts: { connectionIds?: string[]; productIds?: string[] } = {},
) {
  const db = accountDb(ctx.accountId);
  const connections = await db.fulfillmentConnection.findMany({
    where: {
      type: { in: [...STOCK_CONNECTION_TYPES] },
      ...companyFilter(ctx),
      ...(opts.connectionIds ? { id: { in: opts.connectionIds } } : {}),
    },
    select: { id: true, name: true, type: true, company: { select: { id: true, name: true } } },
    orderBy: [{ name: "asc" }],
  });
  if (!connections.length) return { connections, cells: [] };
  const connectionIds = connections.map((c) => c.id);
  const product = {
    archived: false,
    ...boardProductWhere(ctx),
    ...(opts.productIds ? { id: { in: opts.productIds } } : {}),
  };
  // Flat reads joined in memory (a nested relation over the whole catalogue passes PostgreSQL's bind-parameter limit,
  // see discrepancies.ts).
  const [vpRows, levelRows] = await Promise.all([
    db.vendorProduct.findMany({
      where: { connectionId: { in: connectionIds }, archived: false, productId: { not: null }, product },
      select: { id: true, connectionId: true, productId: true },
      orderBy: { id: "asc" },
    }),
    db.stockLevel.findMany({
      where: { vendorProduct: { connectionId: { in: connectionIds }, archived: false, product } },
      select: { vendorProductId: true, physical: true, free: true, snapshotAt: true },
    }),
  ]);
  const levelOf = new Map(levelRows.map((l) => [l.vendorProductId, l]));
  const seen = new Set<string>();
  const cells: {
    connectionId: string;
    productId: string;
    level: { physical: number; free: number; snapshotAt: Date };
  }[] = [];
  for (const v of vpRows) {
    const key = reservationKey(v.connectionId, v.productId!);
    // The first non-archived link per product and warehouse, as the board shows it (no number yet = 0).
    if (seen.has(key)) continue;
    seen.add(key);
    const level = levelOf.get(v.id);
    if (level) cells.push({ connectionId: v.connectionId, productId: v.productId!, level });
  }
  return { connections, cells };
}

export type WarehouseTotals = Awaited<ReturnType<typeof warehouseTotals>>;
