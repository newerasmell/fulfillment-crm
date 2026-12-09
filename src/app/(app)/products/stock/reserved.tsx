import Link from "next/link";
import { getFormatter, getTranslations } from "next-intl/server";
import { Card } from "@/components/ui/PageHeader";
import { tdCls, thCls } from "@/components/ui/form";
import type { StockCtx } from "@/server/stock/board";
import { AGE_BUCKETS, reservationBreakdown, type BreakdownReason } from "@/server/stock/reserved";
import { logger } from "@/lib/logger";
import { ConnectionChip, monoCls } from "./ui";

const REASONS: BreakdownReason[] = ["order", "queued", "accepted_after_snapshot", "hold"];
const chipCls = "inline-flex items-baseline gap-1 rounded-full px-2 py-0.5 text-[12px]";

/**
 * „Заделени“ drill-down of one warehouse of „Общо в складовете“ (owner request 2026-12-09): opened from the card by
 * ?reserved=<connectionId>, like the board's product panel (?p=). Reads only; cancelling happens on the order page.
 */
export async function ReservedPanel({
  ctx,
  connectionId,
  closeHref,
}: {
  ctx: StockCtx;
  connectionId: string;
  closeHref: string;
}) {
  const t = await getTranslations("stock.totals.reserved");
  const status = await getTranslations("orderStatus");
  const format = await getFormatter();
  const n = (v: number) => format.number(v);
  const close = (
    <Link href={closeHref} className="text-sm text-accent hover:underline" scroll={false}>
      {t("close")}
    </Link>
  );
  const notice = (text: string, cls = "text-muted") => (
    <Card>
      <div className="flex items-baseline justify-between gap-2" data-testid="reserved-panel">
        <p role={cls === "text-muted" ? undefined : "alert"} className={`m-0 ${cls}`}>
          {text}
        </p>
        {close}
      </div>
    </Card>
  );
  // A failure here never takes the board down with it.
  let breakdown: Awaited<ReturnType<typeof reservationBreakdown>>;
  try {
    breakdown = await reservationBreakdown(ctx, { connectionIds: [connectionId] });
  } catch (err) {
    logger.error({ err: String(err), connectionId }, "reservation breakdown failed");
    return notice(t("failed"), "text-block");
  }
  const { timeZone, warehouses } = breakdown;
  const w = warehouses[0];
  if (!w) return notice(t("notFound"));
  const statusLabel = (s: string) => (status.has(s) ? status(s) : s);
  const statuses = Object.entries(w.orderByStatus).sort((a, b) => b[1] - a[1]);
  return (
    <Card>
      <section id="reserved" aria-labelledby="reserved-title" data-testid="reserved-panel">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="reserved-title" className="m-0 flex flex-wrap items-baseline gap-2 text-base font-semibold">
            <ConnectionChip type={w.type} />
            {t("title", { name: w.name })}
            <span className="text-sm font-normal text-muted">· {t("total", { n: n(w.reserved) })}</span>
          </h2>
          {close}
        </div>
        <p className="m-0 mb-3 text-xs text-muted">{t("intro")}</p>

        {w.olderThan2Days > 0 && (
          <p
            role="status"
            className="m-0 mb-2 rounded-ctl bg-warn-bg px-3 py-2 text-sm font-semibold text-warn"
          >
            {t("stale", { n: n(w.olderThan2Days) })}
          </p>
        )}
        {w.unrouted > 0 && (
          <p className="m-0 mb-2 rounded-ctl bg-surface-2 px-3 py-2 text-sm" data-testid="reserved-unrouted">
            {t("unrouted", { n: n(w.unrouted) })}
          </p>
        )}

        {w.otherCompanyUnits > 0 && (
          <p
            className="m-0 mb-2 rounded-ctl bg-surface-2 px-3 py-2 text-sm"
            data-testid="reserved-other-companies"
          >
            {t("otherCompanies", { n: n(w.otherCompanyUnits), orders: w.otherCompanyOrders })}
          </p>
        )}
        <div className="mb-3 grid gap-3 md:grid-cols-3">
          <div>
            <h3 className="m-0 mb-1 text-xs font-semibold text-label">{t("byAge")}</h3>
            <div className="flex flex-wrap gap-1.5">
              {AGE_BUCKETS.map((a) => (
                <span
                  key={a}
                  className={`${chipCls} ${
                    (a === "d3_7" || a === "older") && w.byAge[a] > 0
                      ? "bg-warn-bg font-semibold text-warn"
                      : "bg-surface-2"
                  }`}
                >
                  {t(`age.${a}`)} <strong className="font-mono">{n(w.byAge[a])}</strong>
                </span>
              ))}
            </div>
          </div>
          <div>
            <h3 className="m-0 mb-1 text-xs font-semibold text-label">{t("byReason")}</h3>
            <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-sm">
              {REASONS.filter((r) => w.byReason[r] > 0).map((r) => (
                <li key={r} className="flex justify-between gap-2">
                  <span>{t(`reason.${r}`)}</span>
                  <strong className="font-mono">{n(w.byReason[r])}</strong>
                </li>
              ))}
              {w.reserved === 0 && <li className="text-muted">—</li>}
            </ul>
            {w.holdProducts > 0 && (
              <p className="m-0 mt-1 text-xs text-muted">
                {t("holds", { n: w.holdProducts })}
                {w.frozenProducts > 0 && <> · {t("frozen", { n: w.frozenProducts })}</>} ·{" "}
                <Link href="/orders/stuck?tab=sku" className="text-accent hover:underline">
                  {t("holdsLink")}
                </Link>
              </p>
            )}
          </div>
          <div>
            <h3 className="m-0 mb-1 text-xs font-semibold text-label">{t("byStatus")}</h3>
            <div className="flex flex-wrap gap-1.5">
              {statuses.map(([s, v]) => (
                <span key={s} className={`${chipCls} bg-surface-2`}>
                  {statusLabel(s)} <strong className="font-mono">{n(v)}</strong>
                </span>
              ))}
              {statuses.length === 0 && <span className="text-sm text-muted">—</span>}
            </div>
          </div>
        </div>

        {w.orders.length === 0 ? (
          w.otherCompanyUnits === 0 && <p className="m-0 text-sm text-muted">{t("empty")}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm" data-testid="reserved-orders">
              <thead>
                <tr>
                  <th className={thCls}>{t("col.order")}</th>
                  <th className={thCls}>{t("col.store")}</th>
                  <th className={thCls}>{t("col.status")}</th>
                  <th className={thCls}>{t("col.placedAt")}</th>
                  <th className={`${thCls} text-right`}>{t("col.units")}</th>
                  <th className={thCls}>{t("col.routing")}</th>
                  <th className={thCls}>{t("col.reason")}</th>
                </tr>
              </thead>
              <tbody>
                {w.orders.map((o) => (
                  <tr key={o.id}>
                    <td className={tdCls}>
                      <Link href={`/orders/${o.id}`} className={`${monoCls} text-accent hover:underline`}>
                        {o.number}
                      </Link>
                    </td>
                    <td className={tdCls}>{o.storeName ?? "—"}</td>
                    <td className={tdCls}>{statusLabel(o.orderStatus)}</td>
                    <td className={`${tdCls} whitespace-nowrap`}>
                      <span className={monoCls}>
                        {format.dateTime(o.placedAt, { dateStyle: "short", timeStyle: "short", timeZone })}
                      </span>{" "}
                      <span
                        className={
                          o.age === "d3_7" || o.age === "older"
                            ? "text-xs font-semibold text-warn"
                            : "text-xs text-muted"
                        }
                      >
                        · {t(`age.${o.age}`)}
                      </span>
                    </td>
                    <td className={`${tdCls} ${monoCls} text-right`}>{n(o.units)}</td>
                    <td className={`${tdCls} text-xs`}>
                      {o.routed ? t("routed") : <span className="text-warn">{t("unroutedShort")}</span>}
                    </td>
                    <td className={`${tdCls} text-xs`}>
                      {o.reasons.map((r) => t(`reason.${r}`)).join(", ")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {w.ordersOmitted > 0 && (
          <p className="m-0 mt-2 text-xs text-muted">
            {t("omitted", { shown: w.orders.length, total: w.ordersTotal, omitted: w.ordersOmitted })}
          </p>
        )}
      </section>
    </Card>
  );
}
