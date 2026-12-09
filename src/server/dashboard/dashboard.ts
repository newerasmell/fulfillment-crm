import { Prisma } from "@/generated/prisma/client";
import { SCOPE_TYPES } from "@/components/shell/scope";
import { WHOLE_UNIT_COD_CURRENCIES } from "@/lib/cod-rounding";
import { EMPTY_FX_RATES, eurTotals, isCurrencyCode } from "@/server/fx/convert";
import { loadLatestFxRates } from "@/server/fx/rates";
import { DEFAULT_TIMEZONE, safeTimeZone } from "@/lib/tz";
import type { CompanyScope } from "@/server/companies";
import { accountDb } from "@/server/db/client";
import {
  companySql,
  connectionTypeSql,
  reportQueries,
  scopeWhere,
  toCents,
  type ReportCtx,
} from "@/server/reports/sql";
import { accountTimeZone } from "@/server/shipments/board";
import { lastDays, periodWindows, todayWindows, type Period, type Window } from "./periods";

/**
 * Начало (home dashboard, owner spec 2026-12-09). Every number follows the header warehouse switcher and the
 * sidebar company scope (the ORDER's company, like Товарителници / Справки), and every query is scoped by
 * accountId (explicit filter + RLS: reportQueries / accountDb).
 *
 * Definitions (documented in docs/PROGRESS.md 2026-12-09):
 * - "At a warehouse": the order has an ACTIVE shipment (not SUBMIT_FAILED / CANCELLED — the set of the DB guard
 *   crm_fulfillment_one_active, so an order is at one warehouse at most) at one of its connections. Under FHB or
 *   euShipments only such orders count; orders not yet at any warehouse count only under „Всички складове“.
 * - Поръчки: orders placed in the window, every status except CANCELLED (AWAITING_TAG and QTY_HOLD included and
 *   counted separately). Държави: their distinct shipping countries.
 * - Продадени бройки: units of those orders — under a warehouse scope the units of the scoped shipment
 *   (FulfillmentLine quantities; the order's lines when the shipment has no line rows).
 * - Товарителници: shipments handed to the warehouse in the window (Fulfillment.submittedAt — set only when the
 *   warehouse ACCEPTED it, so never-accepted ones have none), except inactive ones since (CANCELLED = annulled AWB,
 *   SUBMIT_FAILED); the chart and COD use the same set.
 * - Изпратени: shipments with shippedAt in the window, except inactive ones (same rule as Товарителници).
 * - Куриери: distinct carriers (case-insensitive) of those handed or shipped shipments.
 * - Наложен платеж: like euShipments' "Преглед наложен платеж", by the shipments handed to a warehouse in the window
 *   (active, COD orders), counted ONCE PER ORDER per window: each shipment carries the order's whole COD (the FHB /
 *   euShipments payloads send the order's codLocalAmount; there are no split-COD shipments) and the DB guard allows one
 *   active shipment per order, so this equals the COD board's per-shipment figure; DISTINCT ON keeps it so if a
 *   reship is ever allowed. Amount =
 *   the COD board's expected amount (src/server/cod/classify.ts): local currency, whole units where carriers collect
 *   whole units; never added across currencies.
 */

export interface DashCtx {
  accountId: string;
  companyScope: CompanyScope;
  activeCompanyId: string | null;
  lineCompanyIds?: string[] | null;
  /** Connection types of the header warehouse scope; undefined = every warehouse (orders not yet sent count too). */
  connectionTypes?: readonly string[];
}

const reportCtx = (ctx: DashCtx): ReportCtx => ({
  accountId: ctx.accountId,
  role: "",
  companyScope: ctx.companyScope,
  activeCompanyId: ctx.activeCompanyId,
  activeLineId: null,
  lineCompanyIds: ctx.lineCompanyIds ?? null,
  connectionTypes: ctx.connectionTypes,
});

/** Shipment statuses that are not "active" (the DB guard crm_fulfillment_one_active uses the same set). */
const INACTIVE = ["SUBMIT_FAILED", "CANCELLED"];

export interface WindowStats {
  orders: number;
  awaitingTag: number;
  qtyHold: number;
  units: number;
  countries: number;
  shipments: number;
  shipped: number;
  couriers: number;
}

const empty = (): WindowStats => ({
  orders: 0,
  awaitingTag: 0,
  qtyHold: 0,
  units: 0,
  countries: 0,
  shipments: 0,
  shipped: 0,
  couriers: 0,
});

type Span = Pick<Window, "start" | "end">;

/** SQL: a JS instant as the UTC `timestamp` the columns store (explicit, whatever the session time zone is). */
const ts = (d: Date) => Prisma.sql`(${d.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

/** SQL: `w(i, s, e)` rows for the windows (i = index in the array). */
const windowsValues = (spans: Span[]) =>
  Prisma.join(spans.map((w, i) => Prisma.sql`(${i}::int, ${ts(w.start)}, ${ts(w.end)})`));

/** SQL: the shipment `f` is active and at one of the scoped connection types (`c` = its connection). */
function activeAtScopeSql(ctx: DashCtx): Prisma.Sql {
  // An empty list matches nothing (Prisma.join of [] would be invalid SQL).
  if (!ctx.connectionTypes?.length) return Prisma.sql`FALSE`;
  return Prisma.sql`f.status::text NOT IN (${Prisma.join(INACTIVE)})
    AND c.type::text IN (${Prisma.join([...ctx.connectionTypes])})`;
}

/** SQL: the order belongs to the warehouse scope (has an active shipment at one of its connection types). */
function orderAtWarehouseSql(ctx: DashCtx, order: Prisma.Sql): Prisma.Sql {
  if (!ctx.connectionTypes) return Prisma.empty;
  if (ctx.connectionTypes.length === 0) return Prisma.sql`AND FALSE`;
  return Prisma.sql`AND EXISTS (
    SELECT 1 FROM "Fulfillment" f
      JOIN "FulfillmentConnection" c ON c.id = f."connectionId" AND c."accountId" = f."accountId"
     WHERE f."accountId" = ${ctx.accountId} AND f."orderId" = ${order}.id AND ${activeAtScopeSql(ctx)})`;
}

function unitsSql(ctx: DashCtx): Prisma.Sql {
  if (!ctx.connectionTypes)
    return Prisma.sql`SELECT ord.i, sum(l.quantity) AS n
      FROM ord JOIN "OrderLine" l ON l."orderId" = ord.id AND l."accountId" = ${ctx.accountId}
     GROUP BY ord.i`;
  return Prisma.sql`SELECT ord.i, sum(COALESCE(sl.n, ol.n)) AS n
      FROM ord
      LEFT JOIN LATERAL (
        SELECT sum(fl.quantity) AS n
          FROM "Fulfillment" f
          JOIN "FulfillmentConnection" c ON c.id = f."connectionId" AND c."accountId" = f."accountId"
          JOIN "FulfillmentLine" fl ON fl."fulfillmentId" = f.id AND fl."accountId" = f."accountId"
         WHERE f."accountId" = ${ctx.accountId} AND f."orderId" = ord.id AND ${activeAtScopeSql(ctx)}) sl ON TRUE
      LEFT JOIN LATERAL (
        SELECT sum(l.quantity) AS n FROM "OrderLine" l
         WHERE l."accountId" = ${ctx.accountId} AND l."orderId" = ord.id) ol ON TRUE
     GROUP BY ord.i`;
}

/** Shipments of the scope (company of the order + connection type), joined as f / o / c. */
function shipmentsFrom(
  ctx: DashCtx,
  company: Prisma.Sql,
  column: "submittedAt" | "shippedAt",
  extra = Prisma.empty,
) {
  return Prisma.sql`
        FROM w
        JOIN "Fulfillment" f ON f."accountId" = ${ctx.accountId}
             AND f.${Prisma.raw(`"${column}"`)} >= w.s AND f.${Prisma.raw(`"${column}"`)} < w.e
        JOIN "Order" o ON o.id = f."orderId" AND o."accountId" = f."accountId"
        JOIN "FulfillmentConnection" c ON c.id = f."connectionId" AND c."accountId" = f."accountId"
       WHERE TRUE ${extra}
         ${company}
         ${connectionTypeSql(reportCtx(ctx), Prisma.sql`c.type`)}`;
}

/** Every KPI of several windows in one statement (index range scans per window; no OR across columns). */
function statsSql(ctx: DashCtx, spans: Span[], company: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    WITH w(i, s, e) AS (VALUES ${windowsValues(spans)}),
    ord AS (
      SELECT w.i, o.id, o.status::text AS status, o."countryCode"
        FROM w
        JOIN "Order" o ON o."accountId" = ${ctx.accountId} AND o."placedAt" >= w.s AND o."placedAt" < w.e
       WHERE o.status <> 'CANCELLED'
         ${company}
         ${orderAtWarehouseSql(ctx, Prisma.sql`o`)}
    ),
    units AS (${unitsSql(ctx)}),
    handed AS (
      SELECT w.i, NULLIF(lower(trim(f.carrier)), '') AS carrier
      ${shipmentsFrom(ctx, company, "submittedAt", Prisma.sql`AND f.status::text NOT IN (${Prisma.join(INACTIVE)})`)}
    ),
    shipped AS (
      SELECT w.i, NULLIF(lower(trim(f.carrier)), '') AS carrier
      ${shipmentsFrom(ctx, company, "shippedAt", Prisma.sql`AND f.status::text NOT IN (${Prisma.join(INACTIVE)})`)}
    )
    SELECT w.i,
      (SELECT count(*) FROM ord WHERE ord.i = w.i)::int AS orders,
      (SELECT count(*) FROM ord WHERE ord.i = w.i AND ord.status = 'AWAITING_TAG')::int AS "awaitingTag",
      (SELECT count(*) FROM ord WHERE ord.i = w.i AND ord.status = 'QTY_HOLD')::int AS "qtyHold",
      (SELECT count(DISTINCT ord."countryCode") FROM ord WHERE ord.i = w.i)::int AS countries,
      COALESCE((SELECT units.n FROM units WHERE units.i = w.i), 0)::int AS units,
      (SELECT count(*) FROM handed WHERE handed.i = w.i)::int AS shipments,
      (SELECT count(*) FROM shipped WHERE shipped.i = w.i)::int AS shipped,
      (SELECT count(DISTINCT x.carrier)
         FROM (SELECT i, carrier FROM handed UNION ALL SELECT i, carrier FROM shipped) x
        WHERE x.i = w.i)::int AS couriers
      FROM w ORDER BY w.i`;
}

function codSql(ctx: DashCtx, today: Span, yesterday: Span, company: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    WITH w(i, s, e) AS (VALUES ${windowsValues([today, yesterday])}),
    s AS (
      SELECT DISTINCT ON (w.i, f."orderId") w.i,
             CASE WHEN o."codLocalAmount" IS NOT NULL THEN COALESCE(o."codLocalCurrency", o.currency)
                  ELSE o.currency END AS currency,
             COALESCE(o."codLocalAmount", o."codAmount") AS amount
      ${shipmentsFrom(ctx, company, "submittedAt", Prisma.sql`AND f.status::text NOT IN (${Prisma.join(INACTIVE)}) AND o."paymentMethod" = 'COD'`)}
       ORDER BY w.i, f."orderId", f."submittedAt"
    ), r AS (
      -- One row per currency whatever its spelling in the order (eur / EUR): grouped and returned upper-cased.
      SELECT i, upper(currency) AS currency,
             CASE WHEN upper(currency) IN (${Prisma.join([...WHOLE_UNIT_COD_CURRENCIES])}) THEN round(amount)
                  ELSE amount END AS amount
        FROM s WHERE amount IS NOT NULL
    )
    SELECT currency,
           sum(amount) FILTER (WHERE i = 0)::text AS today,
           sum(amount) FILTER (WHERE i = 1)::text AS yesterday
      FROM r GROUP BY currency ORDER BY currency`;
}

function chartSql(ctx: DashCtx, span: Span, tz: string, company: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    WITH w(i, s, e) AS (VALUES ${windowsValues([span])}),
    x AS (
      SELECT f."submittedAt" AS at,
             CASE WHEN c.type::text IN (${Prisma.join([...SCOPE_TYPES.fhb])}) THEN 'fhb'
                  WHEN c.type::text IN (${Prisma.join([...SCOPE_TYPES.eu])}) THEN 'eu'
                  ELSE NULL END AS wh
      ${shipmentsFrom(ctx, company, "submittedAt", Prisma.sql`AND f.status::text NOT IN (${Prisma.join(INACTIVE)})`)}
    )
    SELECT to_char(date_trunc('day', (x.at AT TIME ZONE 'UTC') AT TIME ZONE ${tz}), 'YYYY-MM-DD') AS day,
           x.wh, count(*)::int AS n
      FROM x WHERE x.wh IS NOT NULL
     GROUP BY 1, 2`;
}

export interface CodRow {
  currency: string;
  today: number;
  yesterday: number;
}

export type ChartSeries = "fhb" | "eu";
export interface ChartDay {
  day: string;
  fhb: number;
  eu: number;
  total: number;
}

type StatsRow = WindowStats & { i: number };
type CodRaw = { currency: string; today: string | null; yesterday: string | null };
type ChartRaw = { day: string; wh: ChartSeries; n: number };

const parseStats = (rows: StatsRow[], n: number): WindowStats[] =>
  Array.from({ length: n }, (_, i) => {
    const r = rows.find((x) => x.i === i);
    if (!r) return empty();
    const { i: _i, ...stats } = r;
    return stats;
  });

const parseCod = (rows: CodRaw[]): CodRow[] =>
  rows.map((r) => ({
    currency: r.currency,
    today: toCents(r.today) / 100,
    yesterday: toCents(r.yesterday) / 100,
  }));

function parseChart(rows: ChartRaw[], days: string[]): ChartDay[] {
  const out = new Map<string, ChartDay>(days.map((d) => [d, { day: d, fhb: 0, eu: 0, total: 0 }]));
  for (const r of rows) {
    const d = out.get(r.day);
    if (!d) continue;
    d[r.wh] += r.n;
    d.total += r.n;
  }
  return [...out.values()];
}

/** No warehouse at all in scope (an empty connection type list): every number is zero, no query runs. */
const noWarehouse = (ctx: DashCtx) => ctx.connectionTypes !== undefined && ctx.connectionTypes.length === 0;

/**
 * Company scope as SQL, or null when nothing is visible — the member sees no company, or the warehouse scope is
 * empty — so every number is zero and no query runs.
 */
const companyOf = (ctx: DashCtx) => {
  if (noWarehouse(ctx)) return null;
  const c = companySql(reportCtx(ctx), Prisma.sql`o."companyId"`);
  return c === false ? null : c;
};

/** Every KPI of several windows in one round trip. */
export async function windowsStats(ctx: DashCtx, spans: Span[]): Promise<WindowStats[]> {
  const company = companyOf(ctx);
  if (!company || spans.length === 0) return spans.map(empty);
  const [rows] = await reportQueries(ctx.accountId, [statsSql(ctx, spans, company)]);
  return parseStats(rows as StatsRow[], spans.length);
}

export async function windowStats(ctx: DashCtx, w: Span): Promise<WindowStats> {
  return (await windowsStats(ctx, [w]))[0]!;
}

/** COD of the shipments handed to a warehouse in each window, by local currency (never added across currencies). */
export async function codByCurrency(ctx: DashCtx, today: Span, yesterday: Span): Promise<CodRow[]> {
  const company = companyOf(ctx);
  if (!company) return [];
  const [rows] = await reportQueries(ctx.accountId, [codSql(ctx, today, yesterday, company)]);
  return parseCod(rows as CodRaw[]);
}

/** Товарителници по дни: shipments handed per local day (account time zone) and warehouse type, one query. */
export async function shipmentsByDay(ctx: DashCtx, days: string[], start: Date, end: Date, tz: string) {
  const company = companyOf(ctx);
  if (!company) return parseChart([], days);
  const [rows] = await reportQueries(ctx.accountId, [chartSql(ctx, { start, end }, tz, company)]);
  return parseChart(rows as ChartRaw[], days);
}

/** Последни поръчки: newest by placement time, in the same company and warehouse scope as the KPIs. */
export async function recentOrders(ctx: DashCtx, take = 8) {
  if (noWarehouse(ctx)) return [];
  return accountDb(ctx.accountId).order.findMany({
    where: {
      ...scopeWhere(reportCtx(ctx)),
      ...(ctx.connectionTypes
        ? {
            fulfillments: {
              some: {
                status: { notIn: INACTIVE as never },
                connection: { type: { in: ctx.connectionTypes as never } },
              },
            },
          }
        : {}),
    },
    select: {
      id: true,
      number: true,
      customerName: true,
      status: true,
      placedAt: true,
      store: { select: { name: true } },
    },
    orderBy: [{ placedAt: "desc" }, { id: "desc" }],
    take,
  });
}

/**
 * Pure: Postgres refused the time zone — `time zone "…" not recognized`, SQLSTATE 22023 (invalid_parameter_value) as
 * the driver adapter reports it. Nothing else (a timeout or a broken query must not be retried with another zone).
 */
export function isUnknownTimeZoneError(err: unknown): boolean {
  const e = err as {
    message?: unknown;
    code?: unknown;
    meta?: { code?: unknown; driverAdapterError?: unknown };
  };
  const text = typeof e?.message === "string" ? e.message : String(err);
  if (/time zone "[^"]*" not recognized/i.test(text)) return true;
  return e?.code === "22023" || e?.meta?.code === "22023";
}

export const CHART_DAYS = 30;

async function build(ctx: DashCtx, period: Period, now: Date, tz: string) {
  const day = todayWindows(now, tz);
  const windows = periodWindows(period, now, tz);
  const days = lastDays(now, tz, CHART_DAYS);
  const chartSpan = { start: periodWindows("last30", now, tz).current.start, end: now };
  const company = companyOf(ctx);
  const spans = [day.today, day.yesterday, windows.current, windows.previous];
  const [results, recent] = await Promise.all([
    company
      ? reportQueries(ctx.accountId, [
          statsSql(ctx, spans, company),
          codSql(ctx, day.today, day.yesterday, company),
          chartSql(ctx, chartSpan, tz, company),
        ])
      : Promise.resolve([[], [], []] as unknown[][]),
    recentOrders(ctx),
  ]);
  const cod = parseCod(results[1] as CodRaw[]);
  // ECB reference rates (global data, src/server/fx) only when the table has a currency other than EUR / BGN (those
  // need no market rate). A failed read never fails the page: those currencies are then named as missing.
  const needsRates = cod.some(
    (c) => isCurrencyCode(c.currency) && !["EUR", "BGN"].includes(c.currency.toUpperCase()),
  );
  const rates = needsRates ? await loadLatestFxRates().catch(() => EMPTY_FX_RATES) : EMPTY_FX_RATES;
  const [today, yesterday, current, previous] = parseStats(results[0] as StatsRow[], spans.length) as [
    WindowStats,
    WindowStats,
    WindowStats,
    WindowStats,
  ];
  return {
    timeZone: tz,
    day,
    period: windows,
    today,
    yesterday,
    current,
    previous,
    cod,
    /** Днес and Вчера over every currency in EUR (latest ECB rates, BGN fixed), with the currencies without a rate. */
    codEur: eurTotals(cod, ["today", "yesterday"] as const, rates),
    chart: parseChart(results[2] as ChartRaw[], days),
    recent,
  };
}

/**
 * Everything „Начало“ shows below „Изисква внимание“: one read-only transaction for the KPIs, COD and chart, plus the
 * recent orders. A zone Postgres does not know (Intl and the database's tz data can differ) falls back to
 * DEFAULT_TIMEZONE for the whole page, so days and chart buckets stay consistent.
 */
export async function homeDashboard(ctx: DashCtx, opts: { period: Period; now?: Date; timeZone?: string }) {
  const now = opts.now ?? new Date();
  const tz = safeTimeZone(opts.timeZone ?? (await accountTimeZone(ctx.accountId)));
  try {
    return await build(ctx, opts.period, now, tz);
  } catch (err) {
    if (tz === DEFAULT_TIMEZONE || !isUnknownTimeZoneError(err)) throw err;
    return build(ctx, opts.period, now, DEFAULT_TIMEZONE);
  }
}
export type HomeDashboard = Awaited<ReturnType<typeof homeDashboard>>;
