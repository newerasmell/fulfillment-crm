import type { Prisma } from "@/generated/prisma/client";
import type { CompanyScope } from "@/server/companies";

type Db = Pick<Prisma.TransactionClient, "company">;
type OrderDb = Pick<Prisma.TransactionClient, "company" | "order">;

/**
 * The companies a manual shipment of `companyId` may be sent for (owner report 2026-12-16): the company itself and
 * every other company of the SAME product line (Company.lineId, the same membership routing uses to offer "another
 * company's warehouse"), limited to the actor's company scope. A company without a line has only itself.
 */
export async function sameLineCompanyIds(
  db: Db,
  companyId: string | null,
  companyScope: CompanyScope,
): Promise<string[]> {
  if (!companyId) return [];
  const company = await db.company.findUnique({ where: { id: companyId }, select: { lineId: true } });
  const ids = company?.lineId
    ? (await db.company.findMany({ where: { lineId: company.lineId }, select: { id: true } })).map(
        (c) => c.id,
      )
    : [];
  const all = [...new Set([companyId, ...ids])];
  return companyScope ? all.filter((id) => companyScope.includes(id)) : all;
}

/** Two companies of one product line (or the same company): a manual of one may be attached to an order of the other. */
export async function sameLine(db: Db, a: string | null, b: string | null): Promise<boolean> {
  if (!a || !b) return false;
  if (a === b) return true;
  const rows = await db.company.findMany({
    where: { id: { in: [a, b] } },
    select: { id: true, lineId: true },
  });
  const la = rows.find((r) => r.id === a)?.lineId ?? null;
  const lb = rows.find((r) => r.id === b)?.lineId ?? null;
  return !!la && la === lb;
}

/** A Shopify order number as typed or stored: "#" dropped, any case (the `shopify:` tag's form). */
const numberWhere = (number: string): Prisma.OrderWhereInput => {
  const n = number.trim().replace(/^#+/, "").trim();
  return {
    source: "SHOPIFY",
    OR: [
      { number: { equals: n, mode: "insensitive" } },
      { number: { equals: `#${n}`, mode: "insensitive" } },
    ],
  };
};

/** The companies (of `companyIds`) that have a SHOPIFY order with this number. */
export async function companiesWithShopifyNumber(
  db: OrderDb,
  companyIds: readonly string[],
  number: string,
): Promise<Set<string>> {
  if (!companyIds.length) return new Set();
  const rows = await db.order.findMany({
    where: { companyId: { in: [...companyIds] }, ...numberWhere(number) },
    select: { companyId: true },
    take: 50,
  });
  return new Set(rows.map((r) => r.companyId).filter((c): c is string => !!c));
}

/**
 * Where the Shopify number typed on a manual of `companyId` is looked up: only its own company when that company has a
 * SHOPIFY order with the number (two companies may both have #1001 — never a cross match then), otherwise its own and
 * the other same-line companies in scope.
 */
export async function shopifyNumberCompanies(
  db: OrderDb,
  companyId: string | null,
  number: string,
  companyScope: CompanyScope,
): Promise<string[]> {
  if (!companyId) return [];
  if ((await companiesWithShopifyNumber(db, [companyId], number)).has(companyId)) return [companyId];
  return sameLineCompanyIds(db, companyId, companyScope);
}
