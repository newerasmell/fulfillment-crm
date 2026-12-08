import { Fragment } from "react";
import Link from "next/link";
import { getFormatter, getTranslations } from "next-intl/server";
import { Card, PageHeader } from "@/components/ui/PageHeader";
import { ghostButtonCls, inputCls, tdCls, thCls } from "@/components/ui/form";
import { can } from "@/server/auth/rbac";
import { requireAccountContext } from "@/server/auth/session";
import {
  isOrderTab,
  listOrders,
  ORDER_TABS,
  orderTabCounts,
  type OrderTab,
  orderListQuery,
  parseStoreParam,
} from "@/server/orders";
import { BulkBar, RowCheckbox, SelectAllCheckbox, SelectionProvider } from "./selection";
import { StatusChip } from "./status";
import { PullOrdersNow } from "./pull-now";
import { StoreSelect } from "./store-select";
import { myStoreIds, storesByLine } from "@/server/store-preferences";
import { CloseTasks } from "./close-tasks";
import { lastOrdersPull } from "@/server/shopify/pull-now";
import { LineChip } from "@/components/ui/LineChip";

type Search = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;

/** Columns after the selection checkbox in the orders table (the detail row under an order spans them). */
const DATA_COLS = 7;

export default async function OrdersPage({ searchParams }: { searchParams: Promise<Search> }) {
  const sp = await searchParams;
  const ctx = await requireAccountContext();
  const t = await getTranslations("orders");
  const tl = await getTranslations("lines");
  const tStatus = await getTranslations("orderStatus");
  const format = await getFormatter();
  const tabParam = one(sp.tab);
  const tab: OrderTab = isOrderTab(tabParam) ? tabParam : "review";
  const payment = one(sp.payment);
  // „Моите магазини“ (owner request 2026-11-24): without a store filter in the URL the list starts with the member's
  // own stores; `store=all` widens to every store.
  const [saved, stores] = await Promise.all([
    myStoreIds({ accountId: ctx.accountId, userId: ctx.user.id, companyScope: ctx.companyScope }),
    // Archived stores stay in the filter: their orders are history and remain searchable.
    storesByLine(ctx, { includeArchived: true }),
  ]);
  // Only the member's stores visible under the active company / line (another company's would empty the list).
  const visible = new Set(stores.flatMap((g) => g.stores.map((s) => s.id)));
  const mine = saved.filter((id) => visible.has(id));
  // A store link out of the current company / line (a bookmark, the sidebar changed): treated as no choice, never shown
  // as „Всички магазини“ over an empty list.
  const rawStore = one(sp.store);
  const storeParam =
    rawStore && rawStore !== "all" && !(parseStoreParam(rawStore) ?? []).every((id) => visible.has(id))
      ? undefined
      : rawStore;
  const storeIds = storeParam === undefined && mine.length ? mine : parseStoreParam(storeParam);
  const filters = {
    q: one(sp.q),
    storeIds,
    country: one(sp.country)?.slice(0, 2),
    payment: payment === "COD" || payment === "PREPAID" ? payment : undefined,
  } as const;
  // Tabs and pages keep the choice as it was made: none (= „Моите магазини“), "all", or one store.
  const storeValue = storeParam;
  const page = Math.max(1, Number(one(sp.page)) || 1);
  const mayPull = can(ctx.role, "stores.sync");
  const mayCloseTasks = can(ctx.role, "alerts.manage");
  const [result, counts, lastPull] = await Promise.all([
    listOrders(ctx, { ...filters, tab, page }),
    orderTabCounts(ctx, filters),
    mayPull ? lastOrdersPull(ctx) : Promise.resolve(null),
  ]);
  // Carried to the order page: its J / K and "back" stay in this list.
  const listQuery = orderListQuery({ tab, ...filters, storeChoice: storeParam ?? null });
  const href = (patch: Record<string, string | number | undefined>) => {
    const p = new URLSearchParams();
    const merged = { tab, ...filters, store: storeValue, storeIds: undefined, page: undefined, ...patch };
    for (const [k, v] of Object.entries(merged)) if (v !== undefined && v !== "") p.set(k, String(v));
    return `/orders?${p.toString()}`;
  };

  return (
    <>
      <PageHeader
        title={t("title")}
        actions={
          mayPull ? (
            <PullOrdersNow lastPull={lastPull ? format.relativeTime(lastPull, new Date()) : null} />
          ) : undefined
        }
      />
      <nav aria-label={t("tabs")} className="flex flex-wrap gap-1 border-b border-line">
        {/* "Чака таг" only while something waits there (stores with "Само поръчки с таг"). */}
        {(Object.keys(ORDER_TABS) as OrderTab[])
          .filter(
            (k) =>
              (k !== "awaitingTag" || counts.awaitingTag > 0 || tab === "awaitingTag") &&
              (k !== "qtyHold" || counts.qtyHold > 0 || tab === "qtyHold"),
          )
          .map((k) => (
            <Link
              key={k}
              href={href({ tab: k })}
              aria-current={k === tab ? "page" : undefined}
              className={`-mb-px flex min-h-11 md:min-h-9 items-center gap-2 border-b-2 px-3 no-underline ${
                k === tab
                  ? "border-accent font-semibold text-ink"
                  : "border-transparent text-muted hover:text-ink"
              }`}
            >
              {t(`tab.${k}`)}
              <span
                className={`rounded-full px-1.5 font-mono text-[11.5px] leading-[18px] ${k === tab ? "bg-accent text-white" : "bg-line-soft text-ink-2"}`}
              >
                {counts[k]}
              </span>
            </Link>
          ))}
      </nav>
      <SelectionProvider ids={result.rows.map((o) => o.id)}>
        <Card>
          <form className="mb-4 flex flex-wrap items-end gap-3" role="search">
            <input type="hidden" name="tab" value={tab} />
            <input
              name="q"
              defaultValue={filters.q}
              placeholder={t("search")}
              aria-label={t("search")}
              className={`${inputCls} w-full sm:w-72`}
            />
            <StoreSelect
              key={storeParam ?? ""}
              groups={stores}
              current={storeParam === undefined && mine.length ? "mine" : (storeParam ?? "all")}
              mine={mine}
            />
            <input
              name="country"
              defaultValue={filters.country}
              placeholder={t("country")}
              aria-label={t("country")}
              maxLength={2}
              className={`${inputCls} w-24 uppercase`}
            />
            <select
              name="payment"
              defaultValue={filters.payment ?? ""}
              aria-label={t("payment")}
              className={inputCls}
            >
              <option value="">{t("allPayments")}</option>
              <option value="COD">{t("cod")}</option>
              <option value="PREPAID">{t("prepaid")}</option>
            </select>
            <button type="submit" className={ghostButtonCls}>
              {t("apply")}
            </button>
          </form>
          {result.rows.length === 0 ? (
            <div className="flex flex-col gap-2">
              <p className="m-0 text-muted">{t("empty")}</p>
              {/* Found under another tab: say where (the search never silently stays inside one tab). */}
              {filters.q &&
                (Object.keys(ORDER_TABS) as OrderTab[]).some((k) => k !== tab && counts[k] > 0) && (
                  <p className="m-0 text-sm" data-testid="search-other-tabs">
                    {t("foundIn")}{" "}
                    {(Object.keys(ORDER_TABS) as OrderTab[])
                      .filter((k) => k !== tab && counts[k] > 0)
                      .map((k, i) => (
                        <span key={k}>
                          {i > 0 && ", "}
                          <Link className="font-semibold text-accent underline" href={href({ tab: k })}>
                            {t(`tab.${k}`)} ({counts[k]})
                          </Link>
                        </span>
                      ))}
                  </p>
                )}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse">
                <thead>
                  {/* Two levels per column (owner request): main value on top, its detail under it in grey. */}
                  <tr>
                    <th className={`${thCls} w-10`}>
                      <SelectAllCheckbox />
                    </th>
                    <th className={thCls}>
                      {t("number")}
                      <span className="sr-only"> / </span>
                      <span className="block font-normal">{t("placed")}</span>
                    </th>
                    <th className={thCls}>
                      {t("customer")}
                      <span className="sr-only"> / </span>
                      <span className="block font-normal">{t("store")}</span>
                    </th>
                    <th className={thCls}>
                      {tl("companyAndLine")}
                      <span className="sr-only"> / </span>
                      <span className="block font-normal">{tl("warehouse")}</span>
                    </th>
                    <th className={thCls}>{t("country")}</th>
                    <th className={`${thCls} text-right`}>{t("items")}</th>
                    <th className={`${thCls} text-right`}>
                      {t("total")}
                      <span className="sr-only"> / </span>
                      <span className="block font-normal">{t("payment")}</span>
                    </th>
                    <th className={thCls}>{t("status")}</th>
                  </tr>
                </thead>
                <tbody>
                  {result.rows.map((o) => (
                    <Fragment key={o.id}>
                      <tr
                        // Prepaid orders on a pale green background (owner request 2026-11-13).
                        className={`${o.paymentMethod === "COD" ? "hover:bg-hover" : "bg-ok-bg/60 hover:bg-hover"} ${
                          o.lastComment || o.tasks.length > 0 ? "[&>td]:border-b-0" : ""
                        }`}
                        data-prepaid={o.paymentMethod === "COD" ? undefined : "1"}
                      >
                        <td className={tdCls}>
                          <RowCheckbox id={o.id} label={o.number} />
                        </td>
                        <td className={`${tdCls} whitespace-nowrap`}>
                          <Link
                            id={`order-${o.id}`}
                            href={`/orders/${o.id}?${listQuery}`}
                            className="font-mono font-medium text-accent hover:underline"
                          >
                            {o.number}
                          </Link>
                          {o.tags.includes("shopify-test") && (
                            <span className="ml-2 rounded-full bg-warn-bg px-2 py-0.5 text-xs text-warn">
                              {t("test")}
                            </span>
                          )}
                          <span className="block text-xs text-muted">
                            {format.dateTime(o.placedAt, { dateStyle: "short", timeStyle: "short" })}
                          </span>
                        </td>
                        <td className={tdCls}>
                          <span className="block max-w-[220px] truncate" title={o.customerName ?? undefined}>
                            {o.customerName ?? "—"}
                          </span>
                          <span
                            className="block max-w-[220px] truncate text-xs text-muted"
                            title={o.store?.name}
                          >
                            {o.store?.name ?? "—"}
                          </span>
                        </td>
                        <td className={tdCls}>
                          <span className="flex flex-wrap items-center gap-1">
                            {o.company?.line && (
                              <LineChip name={o.company.line.name} color={o.company.line.color} />
                            )}
                            {o.company && (
                              <span className="rounded-full bg-hover px-2 py-0.5 text-xs">
                                {o.company.name}
                              </span>
                            )}
                          </span>
                          {o.warehouse ? (
                            <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                              <span className="flex items-center gap-1.5 whitespace-nowrap">
                                <span
                                  aria-hidden
                                  className={`size-2 rounded-full ${o.warehouse.type === "EUSHIPMENTS" ? "bg-eu" : "bg-fhb"}`}
                                />
                                {o.warehouse.name}
                              </span>
                              {o.warehouse.otherCompany && (
                                <span
                                  data-testid="other-company-warehouse"
                                  title={tl("otherCompanyHint", { company: o.warehouse.companyName ?? "" })}
                                  className="w-fit rounded-full bg-warn-bg px-2 py-px text-[11px] text-warn"
                                >
                                  {tl("otherCompanyWarehouse")}
                                </span>
                              )}
                            </span>
                          ) : (
                            <span className="mt-1 block text-xs text-muted">—</span>
                          )}
                        </td>
                        <td className={`${tdCls} font-mono`}>{o.countryCode ?? "—"}</td>
                        <td className={`${tdCls} text-right font-mono`}>{o._count.lines}</td>
                        <td className={`${tdCls} text-right whitespace-nowrap`}>
                          <span className="block font-mono">
                            {format.number(Number(o.total), { style: "currency", currency: o.currency })}
                          </span>
                          <span className="block text-xs text-muted">
                            {o.paymentMethod === "COD" ? t("cod") : t("prepaid")}
                          </span>
                        </td>
                        <td className={tdCls}>
                          <StatusChip status={o.status} />
                        </td>
                      </tr>
                      {/* Comment and open issues under the order, across the whole width: the table stays narrow. */}
                      {(o.lastComment || o.tasks.length > 0) && (
                        <tr
                          className={o.paymentMethod === "COD" ? "bg-transparent" : "bg-ok-bg/60"}
                          data-detail-row
                        >
                          <td className="border-b border-line-soft" />
                          <td colSpan={DATA_COLS} className="border-b border-line-soft px-2.5 pt-0 pb-2">
                            <span className="sr-only">{o.number}: </span>
                            <div className="flex flex-wrap items-start gap-x-6 gap-y-1.5">
                              {o.lastComment && (
                                <p
                                  className="m-0 line-clamp-2 max-w-[520px] text-xs leading-snug text-ink-2"
                                  data-testid="order-last-comment"
                                  title={o.lastComment.body}
                                >
                                  <span aria-hidden>💬 </span>
                                  <strong>{o.lastComment.author}</strong> ·{" "}
                                  {format.dateTime(o.lastComment.createdAt, {
                                    dateStyle: "short",
                                    timeStyle: "short",
                                  })}
                                  :{" "}
                                  {o.lastComment.body.length > 120
                                    ? `${o.lastComment.body.slice(0, 120)}…`
                                    : o.lastComment.body}
                                </p>
                              )}
                              {o.tasks.length > 0 && (
                                <ul
                                  className="m-0 flex max-w-[760px] list-none flex-col gap-1 p-0 text-xs"
                                  data-testid="order-issue-reasons"
                                >
                                  {o.tasks.slice(0, 3).map((task, i) => (
                                    <li
                                      key={i}
                                      className="line-clamp-2 w-fit rounded-[4px] border-l-2 border-warn bg-warn-bg px-2 py-1 leading-snug text-warn"
                                      title={
                                        task.stuckIn && task.stuckIn !== "SHIPPED" ? undefined : task.title
                                      }
                                    >
                                      {task.stuckIn && task.stuckIn !== "SHIPPED"
                                        ? t("issueStuck", {
                                            status: tStatus.has(task.stuckIn)
                                              ? tStatus(task.stuckIn)
                                              : task.stuckIn,
                                            since: format.dateTime(task.since, { dateStyle: "short" }),
                                          })
                                        : task.title}
                                    </li>
                                  ))}
                                  {o.tasks.length > 3 && (
                                    <li className="text-muted">+{o.tasks.length - 3}</li>
                                  )}
                                  {mayCloseTasks && (
                                    <li className="pt-0.5">
                                      <CloseTasks orderIds={[o.id]} />
                                    </li>
                                  )}
                                </ul>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {result.pages > 1 && (
            <nav aria-label={t("pagination")} className="mt-4 flex items-center gap-3">
              {result.page > 1 && (
                <Link
                  href={href({ page: result.page - 1 })}
                  className={ghostButtonCls + " inline-flex items-center"}
                >
                  ←
                </Link>
              )}
              <span className="text-muted">
                {t("pageOf", { page: result.page, pages: result.pages, total: result.total })}
              </span>
              {result.page < result.pages && (
                <Link
                  href={href({ page: result.page + 1 })}
                  className={ghostButtonCls + " inline-flex items-center"}
                >
                  →
                </Link>
              )}
            </nav>
          )}
        </Card>
        <BulkBar
          canFulfill={can(ctx.role, "orders.fulfill")}
          canCloseTasks={tab === "issues" && mayCloseTasks}
        />
      </SelectionProvider>
    </>
  );
}
