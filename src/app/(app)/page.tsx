import { cookies } from "next/headers";
import Link from "next/link";
import { getFormatter, getTranslations } from "next-intl/server";
import { PeriodSelect } from "@/components/home/PeriodSelect";
import { ShipmentsChart, type SeriesKey } from "@/components/home/ShipmentsChart";
import { isScope, SCOPE_COOKIE, SCOPE_TYPES } from "@/components/shell/scope";
import { thCls, tdCls } from "@/components/ui/form";
import { Card, PageHeader } from "@/components/ui/PageHeader";
import { alertCounts } from "@/server/alerts";
import { actorFrom, requireAccountContext } from "@/server/auth/session";
import { homeDashboard, type WindowStats } from "@/server/dashboard/dashboard";
import { eurHintParts, eurNothingConverted, needsEurTotal } from "@/server/fx/display";
import { change, formatChange, parsePeriod, PERIODS, signed } from "@/server/dashboard/periods";
import { dashboardSummary } from "@/server/orders";
import { countReturnsToProcess } from "@/server/returns";
import { countOpenTickets } from "@/server/tickets";
import { StatusChip } from "./orders/status";

/**
 * Начало (owner spec 2026-12-09): „Изисква внимание“, today in the account time zone vs yesterday up to the same
 * time, a period with its change, shipments per day for 30 days, recent orders. Everything follows the header
 * warehouse switcher and the sidebar company scope (src/server/dashboard).
 */
const ATTENTION = [
  { key: "review", href: "/orders?tab=review" },
  { key: "blocked", href: "/orders?tab=blocked" },
  { key: "errors", href: "/orders?tab=issues" },
  { key: "returns", href: "/returns?tab=todo" },
  { key: "tickets", href: "/tickets?tab=unreviewed" },
  { key: "stockouts", href: "/products" },
  { key: "alerts", href: "/alerts" },
] as const;

const TODAY_KPIS = ["orders", "items", "shipments", "shipped", "countries", "couriers"] as const;
const PERIOD_KPIS = ["orders", "items", "shipments", "countries"] as const;
type Kpi = (typeof TODAY_KPIS)[number];
const kpiValue = (s: WindowStats, k: Kpi) => (k === "items" ? s.units : s[k]);

const cardCls = "flex min-w-0 flex-col gap-1.5 rounded-card border border-line bg-surface p-3";
const numberCls = "font-mono text-[26px] leading-none font-semibold";

export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const ctx = await requireAccountContext();
  const sp = await searchParams;
  const t = await getTranslations();
  const format = await getFormatter();
  const scoped = {
    ...actorFrom(ctx),
    activeCompanyId: ctx.activeCompanyId,
    lineCompanyIds: ctx.lineCompanyIds,
  };
  const rawScope = (await cookies()).get(SCOPE_COOKIE)?.value;
  const scope = isScope(rawScope) ? rawScope : "all";
  const connectionTypes = scope === "all" ? undefined : SCOPE_TYPES[scope];
  const period = parsePeriod(Array.isArray(sp.period) ? sp.period[0] : sp.period);
  const [summary, alerts, returnsToProcess, openTickets, dash] = await Promise.all([
    dashboardSummary(ctx),
    alertCounts(scoped),
    countReturnsToProcess(scoped, { connectionTypes }),
    countOpenTickets(scoped, { connectionTypes }),
    homeDashboard(
      {
        accountId: ctx.accountId,
        companyScope: ctx.companyScope,
        activeCompanyId: ctx.activeCompanyId,
        lineCompanyIds: ctx.lineCompanyIds,
        connectionTypes,
      },
      { period },
    ),
  ]);
  const tz = dash.timeZone;
  const now = dash.day.today.end;
  const value = (k: string) =>
    k === "alerts"
      ? alerts.total
      : k === "returns"
        ? returnsToProcess
        : k === "tickets"
          ? openTickets
          : (summary.attention as Record<string, number>)[k];

  const todayLabel = format.dateTime(now, { weekday: "long", day: "numeric", month: "long", timeZone: tz });
  const time = format.dateTime(now, { hour: "2-digit", minute: "2-digit", timeZone: tz });
  const scopeName = ctx.companies.find((c) => c.id === ctx.activeCompanyId)?.name ?? t("nav.allCompanies");
  const warehouseName =
    scope === "all" ? t("pages.home.warehouseAll") : scope === "fhb" ? "FHB" : "euShipments";
  // Calendar days (YYYY-MM-DD) are formatted as UTC dates: no time zone shift can move them.
  const asDate = (day: string) => new Date(`${day}T12:00:00Z`);
  const dayShort = (day: string) =>
    format.dateTime(asDate(day), { day: "numeric", month: "numeric", timeZone: "UTC" });
  const dayLong = (day: string) =>
    format.dateTime(asDate(day), { weekday: "short", day: "numeric", month: "long", timeZone: "UTC" });
  const money = (amount: number, currency: string) => {
    try {
      return format.number(amount, { style: "currency", currency });
    } catch {
      return `${format.number(amount)} ${currency}`;
    }
  };

  // EUR total of the COD table (latest ECB rates; BGN fixed), only when a currency other than EUR is shown.
  // Same rules as Наложен платеж (src/server/fx/display.ts).
  const codCurrencies = dash.cod.map((c) => c.currency);
  const showCodEur = needsEurTotal(codCurrencies);
  const codEurHint = eurHintParts(dash.codEur, codCurrencies)
    .map((p) =>
      p.key === "rateHint"
        ? t("cod.eur.rateHint", {
            date: format.dateTime(asDate(p.params.date), { dateStyle: "medium", timeZone: "UTC" }),
          })
        : p.key === "noRate"
          ? t("cod.eur.noRate", p.params)
          : t(`cod.eur.${p.key}`),
    )
    .join(" · ");
  const codEurMoney = (n: number) => (eurNothingConverted(dash.codEur) ? "—" : money(n, "EUR"));

  const ofThem = [
    dash.today.awaitingTag ? t("pages.home.awaitingTag", { count: dash.today.awaitingTag }) : null,
    dash.today.qtyHold ? t("pages.home.qtyHold", { count: dash.today.qtyHold }) : null,
  ].filter(Boolean);

  const series: SeriesKey[] = scope === "all" ? ["fhb", "eu", "total"] : [scope];
  const labelled: SeriesKey = scope === "all" ? "total" : scope;
  const chartTotal = dash.chart.reduce((a, d) => a + d[labelled], 0);
  const chartMax = Math.max(0, ...dash.chart.map((d) => d[labelled]));
  const { current: cur, previous: prev } = dash.period;

  return (
    <>
      <PageHeader
        title={t("pages.home.title")}
        subtitle={`${todayLabel} · ${scopeName} · ${warehouseName}`}
      />
      <section aria-labelledby="attention" className="flex flex-col gap-3">
        <h2 id="attention" className="m-0 text-base font-semibold">
          {t("pages.home.attention")}
        </h2>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(148px,1fr))] gap-3">
          {ATTENTION.map(({ key, href }) => (
            <Link
              key={key}
              href={href}
              className="flex min-h-20 flex-col justify-between gap-1 rounded-card border border-line bg-surface p-3 text-ink no-underline hover:border-accent hover:shadow-sm"
            >
              <span className="text-[13px] text-muted">{t(`attention.${key}`)}</span>
              <span className={numberCls}>{value(key) ?? "—"}</span>
            </Link>
          ))}
        </div>
      </section>

      <section aria-labelledby="today" className="flex flex-col gap-3" data-testid="home-today">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h2 id="today" className="m-0 text-base font-semibold">
            {t("pages.home.today")}
          </h2>
          <span className="text-xs text-muted">{t("pages.home.todayHint", { tz, time })}</span>
        </div>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(148px,1fr))] gap-3">
          {TODAY_KPIS.map((k) => {
            const n = kpiValue(dash.today, k);
            return (
              <div key={k} className={cardCls} data-testid={`today-${k}`}>
                <span className="text-[13px] text-muted">{t(`pages.home.kpi.${k}`)}</span>
                <span className={numberCls}>{format.number(n)}</span>
                {k === "orders" && ofThem.length > 0 && (
                  <span className="text-xs text-ink-2">
                    {t("pages.home.ofThem", { parts: ofThem.join(" · ") })}
                  </span>
                )}
                <span className="text-xs text-muted">
                  {t("pages.home.vsYesterday", { delta: signed(n - kpiValue(dash.yesterday, k)) })}
                </span>
              </div>
            );
          })}
        </div>
        <Card className="flex flex-col gap-2">
          <h3 className="m-0 text-[15px] font-semibold">{t("pages.home.kpi.cod")}</h3>
          {dash.cod.length === 0 ? (
            <p className="m-0 text-sm text-muted">{t("pages.home.cod.empty")}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full max-w-xl border-collapse text-sm" data-testid="today-cod">
                <thead>
                  <tr>
                    <th scope="col" className={thCls}>
                      {t("pages.home.cod.currency")}
                    </th>
                    <th scope="col" className={`${thCls} text-right`}>
                      {t("pages.home.cod.today")}
                    </th>
                    <th scope="col" className={`${thCls} text-right`}>
                      {t("pages.home.cod.yesterday", { time })}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {dash.cod.map((c) => (
                    <tr key={c.currency}>
                      <th scope="row" className={`${tdCls} text-left font-mono font-medium`}>
                        {c.currency}
                      </th>
                      <td className={`${tdCls} text-right font-mono font-semibold`}>
                        {money(c.today, c.currency)}
                      </td>
                      <td className={`${tdCls} text-right font-mono text-ink-2`}>
                        {money(c.yesterday, c.currency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
                {showCodEur && (
                  <tfoot>
                    <tr data-testid="today-cod-eur" className="font-semibold">
                      <th scope="row" className={`${tdCls} whitespace-nowrap text-left`}>
                        {t("cod.eur.total")}
                      </th>
                      <td className={`${tdCls} text-right font-mono`}>
                        {codEurMoney(dash.codEur.sums.today)}
                      </td>
                      <td className={`${tdCls} text-right font-mono`}>
                        {codEurMoney(dash.codEur.sums.yesterday)}
                      </td>
                    </tr>
                  </tfoot>
                )}
              </table>
              {showCodEur && codEurHint && (
                <p className="mt-1.5 mb-0 text-xs text-muted" data-testid="today-cod-eur-hint">
                  {codEurHint}
                </p>
              )}
            </div>
          )}
          <p className="m-0 text-xs text-muted">{t("pages.home.cod.hint")}</p>
        </Card>
      </section>

      <section aria-labelledby="period" className="flex flex-col gap-3" data-testid="home-period-section">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-col gap-0.5">
            <h2 id="period" className="m-0 text-base font-semibold">
              {t("pages.home.period.title")}
            </h2>
            <span className="text-xs text-muted">
              {t("pages.home.period.range", {
                from: dayShort(cur.from),
                to: dayShort(cur.to),
                prevFrom: dayShort(prev.from),
                prevTo: dayShort(prev.to),
              })}
            </span>
          </div>
          <PeriodSelect
            label={t("pages.home.period.label")}
            value={period}
            options={PERIODS.map((p) => ({ value: p, label: t(`pages.home.period.options.${p}`) }))}
          />
        </div>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-3">
          {PERIOD_KPIS.map((k) => {
            const c = change(kpiValue(dash.current, k), kpiValue(dash.previous, k));
            const text =
              c.direction === "same"
                ? t("pages.home.period.same")
                : c.pct === null
                  ? t("pages.home.period.fromZero", { change: formatChange(c) })
                  : t(`pages.home.period.${c.direction}`, { change: formatChange(c) });
            const tone =
              c.direction === "up" ? "text-ok" : c.direction === "down" ? "text-block" : "text-muted";
            return (
              <div key={k} className={cardCls} data-testid={`period-${k}`}>
                <span className="text-[13px] text-muted">{t(`pages.home.kpi.${k}`)}</span>
                <span className={numberCls}>{format.number(kpiValue(dash.current, k))}</span>
                <span className={`text-xs font-medium ${tone}`}>
                  <span aria-hidden="true">
                    {c.direction === "up" ? "▲ " : c.direction === "down" ? "▼ " : ""}
                  </span>
                  {text}
                </span>
              </div>
            );
          })}
        </div>
      </section>

      <Card className="flex flex-col gap-2">
        <div className="flex flex-col gap-0.5">
          <h2 className="m-0 text-base font-semibold">{t("pages.home.chart.title")}</h2>
          <span className="text-xs text-muted">{t("pages.home.chart.subtitle")}</span>
        </div>
        <ShipmentsChart
          data={dash.chart}
          series={series}
          labelled={labelled}
          names={{
            total: t("pages.home.chart.total"),
            fhb: t("pages.home.chart.fhb"),
            eu: t("pages.home.chart.eu"),
          }}
          title={`${t("pages.home.chart.title")} · ${warehouseName}`}
          desc={t("pages.home.chart.desc", { days: dash.chart.length, total: chartTotal, max: chartMax })}
          dayLabel={dayShort}
          dayLong={dayLong}
          dayHeader={t("pages.home.chart.day")}
          tableToggle={t("pages.home.chart.table")}
        />
      </Card>

      <Card>
        <h2 className="mt-0 text-base font-semibold">{t("pages.home.recent")}</h2>
        {dash.recent.length === 0 ? (
          <p className="m-0 text-muted">{t("pages.home.empty")}</p>
        ) : (
          <ul className="m-0 flex list-none flex-col p-0" data-testid="home-recent">
            {dash.recent.map((o) => (
              <li
                key={o.id}
                className="flex min-h-11 md:min-h-9 flex-wrap items-center gap-3 border-b border-line-soft"
              >
                <Link href={`/orders/${o.id}`} className="font-mono font-medium text-accent hover:underline">
                  {o.number}
                </Link>
                <span>{o.customerName ?? "—"}</span>
                <span className="text-muted">{o.store?.name}</span>
                <span className="ml-auto flex items-center gap-3">
                  <StatusChip status={o.status} />
                  <span className="text-xs text-muted">
                    {format.dateTime(o.placedAt, { dateStyle: "short", timeStyle: "short", timeZone: tz })}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <p className="m-0 text-xs text-muted">{t("pages.home.scopeHint")}</p>
    </>
  );
}
