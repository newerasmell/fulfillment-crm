import type { Prisma } from "@/generated/prisma/client";
import { accountDb } from "@/server/db/client";
import { STOCK_CONNECTION_TYPES } from "@/server/routing/engine";
import { CLOSED_INBOUND } from "@/server/stock/board";
import { crmReservations, reservationKey, sellableOf } from "@/server/stock/levels";
import { FROZEN_UNITS } from "@/server/warehouse-cases/sku";

/**
 * Stock for outside readers (GET /api/v1/stock…, docs/api/README.md). Read-only, no customer data. The numbers are
 * the ones the CRM itself works with (the stock board, the Shopify inventory push):
 *  - on_hand: what the warehouse reports physically there;
 *  - reserved: units the CRM holds for orders not inside the warehouse's numbers yet, plus units a warehouse could not
 *    give (blocked units — a frozen product counts all of it);
 *  - available: what may be sold = min(the warehouse's free, on_hand − reserved), never below 0;
 *  - incoming: open deliveries to a warehouse (expected − received), with their expected date when known;
 *  - restock_status: discontinued (archived product) › in_stock (available > 0) › expected (incoming) › not_expected.
 * Matching: our SKU, a Shopify variant's SKU (any store, with or without the store's prefix), or a barcode (our EANs,
 * a Shopify variant's barcode, the warehouse's EAN).
 */

export const STOCK_BATCH_MAX = 50;
const SEARCH_MAX = 20;

/**
 * Case-insensitive equality. Prisma turns it into ILIKE, where % and _ are wildcards: they are escaped, so "_____" or
 * "%" never matches other SKUs / orders (security: exact lookups only).
 */
export const escapeLike = (v: string) => v.replace(/[\\%_]/g, "\\$&");
const insensitive = (v: string) => ({ equals: escapeLike(v), mode: "insensitive" as const });

/** The store SKU prefixes (Shopify SKUs carry them, our masters do not). */
async function storePrefixes(accountId: string) {
  return (
    await accountDb(accountId).store.findMany({
      where: { skuPrefix: { not: null } },
      select: { skuPrefix: true },
    })
  )
    .map((s) => s.skuPrefix!)
    .filter(Boolean);
}

/** Pure: a requested SKU as given and without any store prefix it starts with (upper case). */
export function skuForms(sku: string, prefixes: string[]) {
  const up = sku.toUpperCase();
  const out = new Set([up]);
  for (const p of prefixes)
    if (up.startsWith(p.toUpperCase()) && up.length > p.length) out.add(up.slice(p.length));
  return out;
}

/**
 * Products per requested SKU (our SKU, or a Shopify variant SKU with or without the store prefix), in ONE query for
 * the whole list (a batch of 50 is still one read). Exact matches only.
 */
export async function matchSkus(accountId: string, skus: string[]) {
  const prefixes = await storePrefixes(accountId);
  const forms = new Map(skus.map((s) => [s, skuForms(s, prefixes)]));
  const all = [...new Set([...forms.values()].flatMap((f) => [...f]))];
  const rows = all.length
    ? await accountDb(accountId).product.findMany({
        where: {
          OR: [
            ...all.map((s) => ({ sku: insensitive(s) })),
            { variantLinks: { some: { OR: skus.map((s) => ({ sku: insensitive(s) })) } } },
          ],
        },
        select: { id: true, sku: true, variantLinks: { select: { sku: true } } },
        take: 500,
      })
    : [];
  return new Map(
    skus.map((s) => {
      const f = forms.get(s)!;
      const up = s.toUpperCase();
      return [
        s,
        rows
          .filter(
            (r) =>
              f.has(r.sku.toUpperCase()) || r.variantLinks.some((v) => (v.sku ?? "").toUpperCase() === up),
          )
          .map((r) => ({ id: r.id, sku: r.sku })),
      ];
    }),
  );
}

export async function productIdsByBarcode(accountId: string, barcode: string) {
  return accountDb(accountId).product.findMany({
    where: {
      OR: [
        { eans: { some: { ean: barcode } } },
        { variantLinks: { some: { barcode } } },
        { vendorProducts: { some: { vendorEan: barcode } } },
      ],
    },
    select: { id: true },
    take: SEARCH_MAX,
  });
}

/** Name search: every word must appear (in the name or the SKU), e.g. "Dior Sauvage 100". */
export async function productIdsByText(accountId: string, q: string) {
  const words = q
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length > 0)
    .slice(0, 8);
  if (!words.length) return [];
  return accountDb(accountId).product.findMany({
    where: {
      AND: words.map((w): Prisma.ProductWhereInput => ({
        OR: [
          { name: { contains: escapeLike(w), mode: "insensitive" } },
          { sku: { contains: escapeLike(w), mode: "insensitive" } },
        ],
      })),
    },
    select: { id: true },
    orderBy: [{ archived: "asc" }, { name: "asc" }],
    take: SEARCH_MAX,
  });
}

const SIZE_ML = /(\d+(?:[.,]\d+)?)\s*ml\b/i;
const TYPES: [RegExp, string][] = [
  [/\bextrait\b/i, "EXTRAIT"],
  [/\belixir\b/i, "ELIXIR"],
  [/\bedp\b|eau de parfum/i, "EDP"],
  [/\bedt\b|eau de toilette/i, "EDT"],
  [/\bedc\b|eau de cologne/i, "EDC"],
  [/\bparfum\b/i, "PARFUM"],
];

/** Pure: size in ml and fragrance type from what the product says (the field first, the name otherwise). */
export function productFacts(p: { name: string; type: string | null }) {
  const m = SIZE_ML.exec(p.name);
  const size = m ? Number.parseFloat(m[1]!.replace(",", ".")) : null;
  const fromName = TYPES.find(([re]) => re.test(p.name))?.[1] ?? null;
  return {
    size_ml: size !== null && Number.isFinite(size) ? size : null,
    type: p.type ? p.type.toUpperCase() : fromName,
  };
}

export type RestockStatus = "in_stock" | "expected" | "not_expected" | "discontinued";

/** Pure: the restock status from what is known (never a guess). */
export function restockStatus(p: { archived: boolean; available: number; incoming: number }): RestockStatus {
  if (p.archived) return "discontinued";
  if (p.available > 0) return "in_stock";
  if (p.incoming > 0) return "expected";
  return "not_expected";
}

const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

/**
 * A product without a brand (bot report 2026-12-08: a tester had none while its sibling had one): the brand of its
 * original (a tester's parent), else the brand its name starts with, from the brands the account's other products
 * carry. Whole words (a hyphen or an apostrophe joins a word); case, spacing and Unicode form do not matter; the
 * longest match wins, ties go to the first in alphabetical order. Else null. Pure.
 */
export function brandFromName(name: string, brands: readonly string[]): string | null {
  const key = (x: string) => x.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
  const n = key(name);
  let best: { brand: string; key: string } | null = null;
  for (const b of [...brands].sort()) {
    const k = key(b);
    if (!k || !n.startsWith(k) || /[\p{L}\p{M}\p{N}'’-]/u.test(n.charAt(k.length))) continue;
    if (!best || k.length > best.key.length) best = { brand: b.trim(), key: k };
  }
  return best?.brand ?? null;
}

/** The stock answer for some products (any order); unknown ids are simply absent. */
export async function stockFor(accountId: string, productIds: string[]) {
  if (!productIds.length) return [];
  const db = accountDb(accountId);
  const ids = [...new Set(productIds)];
  const [products, reservations, inbound] = await Promise.all([
    db.product.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        sku: true,
        name: true,
        brand: true,
        parent: { select: { brand: true } },
        type: true,
        isTester: true,
        archived: true,
        eans: { select: { ean: true }, orderBy: { createdAt: "asc" }, take: 5 },
        variantLinks: { select: { sku: true, barcode: true } },
        vendorProducts: {
          where: { archived: false, connection: { type: { in: [...STOCK_CONNECTION_TYPES] } } },
          select: {
            connectionId: true,
            vendorEan: true,
            connection: { select: { name: true } },
            stockLevel: { select: { physical: true, free: true, snapshotAt: true } },
          },
          orderBy: { id: "asc" },
        },
      },
    }),
    crmReservations(accountId, ids),
    db.inboundLine.findMany({
      where: {
        productId: { in: ids },
        inbound: {
          status: { notIn: [...CLOSED_INBOUND] },
          connection: { type: { in: [...STOCK_CONNECTION_TYPES] } },
        },
      },
      select: {
        productId: true,
        expectedQty: true,
        receivedQty: true,
        inbound: { select: { expectedAt: true } },
      },
    }),
  ]);
  const brandOf = (p: { brand: string | null; parent: { brand: string | null } | null }) =>
    p.brand?.trim() || p.parent?.brand?.trim() || null;
  const brands = products.some((p) => !brandOf(p))
    ? (
        await db.product.groupBy({
          by: ["brand"],
          where: { brand: { not: null } },
          orderBy: { brand: "asc" },
        })
      ).map((b) => b.brand!)
    : [];
  return products.map((p) => {
    // One vendor product per warehouse (the first, as the stock board and routing count it).
    const seen = new Set<string>();
    const warehouses = p.vendorProducts
      .filter((v) => (seen.has(v.connectionId) ? false : (seen.add(v.connectionId), true)))
      .map((v) => {
        const level = v.stockLevel;
        const held = reservations.get(reservationKey(v.connectionId, p.id)) ?? 0;
        const onHand = Math.max(0, level?.physical ?? 0);
        return {
          name: v.connection.name,
          on_hand: onHand,
          reserved: held >= FROZEN_UNITS ? onHand : held,
          available: level ? sellableOf(level, held) : 0,
          updated_at: level?.snapshotAt ?? null,
        };
      });
    const sum = (k: "on_hand" | "reserved" | "available") => warehouses.reduce((s, w) => s + w[k], 0);
    const byEta = new Map<string, number>();
    for (const l of inbound.filter((x) => x.productId === p.id)) {
      const left = l.expectedQty - (l.receivedQty ?? 0);
      if (left <= 0) continue;
      const k = day(l.inbound.expectedAt) ?? "";
      byEta.set(k, (byEta.get(k) ?? 0) + left);
    }
    const incoming = [...byEta]
      .map(([eta, qty]) => ({ qty, eta: eta || null }))
      .sort((a, b) => (a.eta ?? "9999").localeCompare(b.eta ?? "9999"));
    const available = sum("available");
    const updated = warehouses
      .map((w) => w.updated_at)
      .filter((d): d is Date => !!d)
      .sort((a, b) => b.getTime() - a.getTime())[0];
    const own = brandOf(p);
    const guessed = own ? null : brandFromName(p.name, brands);
    const barcode =
      p.eans[0]?.ean ??
      p.vendorProducts.find((v) => v.vendorEan)?.vendorEan ??
      p.variantLinks.find((v) => v.barcode)?.barcode ??
      null;
    return {
      sku: p.sku,
      barcode,
      name: p.name,
      brand: own ?? guessed,
      // Guessed from the name (not the product's own or its original's brand): a client may say so.
      brand_inferred: !own && guessed !== null,
      ...productFacts(p),
      // The flag, or the name says so ("… 100 ml TESTER"): a tester is never sold as the original.
      is_tester: p.isTester || /(^|[^\p{L}])(tester|тестер)([^\p{L}]|$)/iu.test(p.name),
      on_hand: sum("on_hand"),
      // Not the sum of the warehouses' reservations: an order not routed yet is held at each warehouse that has the
      // product, so adding them would count it several times. Overall: what is there but may not be sold.
      reserved: Math.max(0, sum("on_hand") - available),
      available,
      incoming,
      restock_status: restockStatus({
        archived: p.archived,
        available,
        incoming: incoming.reduce((s, i) => s + i.qty, 0),
      }),
      warehouses: warehouses.map((w) => ({
        name: w.name,
        on_hand: w.on_hand,
        reserved: w.reserved,
        available: w.available,
        updated_at: w.updated_at?.toISOString() ?? null,
      })),
      shopify_skus: [...new Set(p.variantLinks.map((v) => v.sku).filter((s): s is string => !!s))].sort(),
      updated_at: updated?.toISOString() ?? null,
    };
  });
}

export type StockItem = Awaited<ReturnType<typeof stockFor>>[number];
