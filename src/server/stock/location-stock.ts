/** Structural: systemDb(), accountDb() and a transaction client all fit. */
interface LevelReader {
  shopifyInventoryLevel: {
    findMany(args: {
      where: { accountId: string; storeId: string; variantLinkId: { in: string[] } };
      select: { variantLinkId: true; locationGid: true };
    }): Promise<{ variantLinkId: string; locationGid: string }[]>;
  };
}
interface LocationReader {
  storeLocation: {
    findFirst(args: {
      where: { accountId: string; storeId: string; connectionId: string; isActive: true };
      select: { shopifyLocationGid: true; name: true };
    }): Promise<{ shopifyLocationGid: string; name: string } | null>;
  };
}

export interface LineRef {
  variantLinkId: string | null;
  title: string;
  sku: string | null;
}

/**
 * Lines whose Shopify variant is not stocked at `locationGid` (owner report 2026-12-08: Shopify refuses to move a
 * line to a warehouse's location — "All line items must be stocked at the same location" — and then cannot mark the
 * order fulfilled). From the CRM's last read of the store's inventory levels: a line counts only when its variant is
 * known at another location of the store but has no level at this one (no read at all = unknown, never reported).
 * The fix is "Активирай продуктите в тази локация" on the store's inventory page.
 */
export async function linesNotStockedAt(
  db: LevelReader,
  accountId: string,
  storeId: string,
  locationGid: string,
  lines: LineRef[],
): Promise<LineRef[]> {
  const ids = [...new Set(lines.map((l) => l.variantLinkId).filter((v): v is string => !!v))];
  if (!ids.length) return [];
  const levels = await db.shopifyInventoryLevel.findMany({
    where: { accountId, storeId, variantLinkId: { in: ids } },
    select: { variantLinkId: true, locationGid: true },
  });
  const known = new Set(levels.map((l) => l.variantLinkId));
  const here = new Set(levels.filter((l) => l.locationGid === locationGid).map((l) => l.variantLinkId));
  return lines.filter((l) => l.variantLinkId && known.has(l.variantLinkId) && !here.has(l.variantLinkId));
}

/**
 * One Shopify location of the store stocks every line (from the same read): Shopify can then take the whole order from
 * there, no line is moved, and nothing is refused (fulfilment plans across locations only when it is split). Lines
 * whose levels were never read do not count either way.
 */
export async function oneLocationStocksAll(
  db: LevelReader,
  accountId: string,
  storeId: string,
  lines: LineRef[],
): Promise<boolean> {
  const ids = [...new Set(lines.map((l) => l.variantLinkId).filter((v): v is string => !!v))];
  if (!ids.length) return true;
  const levels = await db.shopifyInventoryLevel.findMany({
    where: { accountId, storeId, variantLinkId: { in: ids } },
    select: { variantLinkId: true, locationGid: true },
  });
  const byLine = new Map<string, Set<string>>();
  for (const l of levels)
    byLine.set(l.variantLinkId, (byLine.get(l.variantLinkId) ?? new Set()).add(l.locationGid));
  const sets = [...byLine.values()];
  if (!sets.length) return true;
  return [...sets[0]!].some((loc) => sets.every((set) => set.has(loc)));
}

/** The active Shopify location of a store mapped to a warehouse connection (at most one is expected). */
export async function storeLocationFor(
  db: LocationReader,
  accountId: string,
  storeId: string,
  connectionId: string,
) {
  return db.storeLocation.findFirst({
    where: { accountId, storeId, connectionId, isActive: true },
    select: { shopifyLocationGid: true, name: true },
  });
}

/** „Brand A …“, „Brand B …“ (at most `max`, then "и още N"). */
export function lineNames(lines: LineRef[], max = 3) {
  const names = lines.slice(0, max).map((l) => `„${l.title}“`);
  return lines.length > max ? `${names.join(", ")} и още ${lines.length - max}` : names.join(", ");
}
