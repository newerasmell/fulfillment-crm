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
import { OrderStatusChip } from "./status";
import { PullOrdersNow } from "./pull-now";
import { StoreSelect } from "./store-select";
import { myStoreIds, storesByLine } from "@/server/store-preferences";
import { CloseTasks } from "./close-tasks";
import { lastOrdersPull } from "@/server/shopify/pull-now";
import { LineChip } from "@/components/ui/LineChip";

type Search = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;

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
            <div className="relative overflow-x-auto">
              {/* relative: the sr-only header separators stay inside this scroll box (else they widen the page). */}
              <table className="w-full min-w-[1040px] table-fixed border-collapse">
                <thead>
                  {/* Number and total have fixed widths; customer and warehouse stretch with the screen (min 1040px, then
                      sideways scroll) and long names end in "…". "Статус" takes the rest and
                      carries the order's open issues and last comment (owner: the list looked scattered). */}
                  <tr>
                    <th className={`${thCls} w-10`}>
                      <SelectAllCheckbox />
                    </th>
                    <th className={`${thCls} w-[136px] overflow-hidden text-ellipsis whitespace-nowrap`}>
                      {t("number")}
                      <span className="sr-only"> / </span>
                      <span className="block truncate font-normal">{t("placed")}</span>
                    </th>
                    <th className={`${thCls} w-[18%] overflow-hidden text-ellipsis whitespace-nowrap`}>
                      {t("customer")}
                      <span className="sr-only"> / </span>
                      <span className="block truncate font-normal">
                        {t("country")} · {t("store")}
                      </span>
                    </th>
                    <th className={`${thCls} w-[22%] overflow-hidden text-ellipsis whitespace-nowrap`}>
                      {tl("warehouse")}
                      <span className="sr-only"> / </span>
                      <span className="block truncate font-normal">{tl("companyAndLine")}</span>
                    </th>
                    <th
                      className={`${thCls} w-[172px] overflow-hidden text-ellipsis whitespace-nowrap text-right`}
                    >
                      {t("total")}
                      <span className="sr-only"> / </span>
                      <span className="block truncate font-normal">
                        {t("items")} · {t("payment")}
                      </span>
                    </th>
                    <th className={thCls}>{t("status")}</th>
                  </tr>
                </thead>
                <tbody>
                  {result.rows.map((o) => (
                    <tr
                      key={o.id}
                      // Prepaid orders on a pale green background (owner request 2026-11-13).
                      className={o.paymentMethod === "COD" ? "hover:bg-hover" : "bg-ok-bg/60 hover:bg-hover"}
                      data-prepaid={o.paymentMethod === "COD" ? undefined : "1"}
                    >
                      <td className={`${tdCls} !align-top`}>
                        <RowCheckbox id={o.id} label={o.number} />
                      </td>
                      <td className={`${tdCls} !align-top`}>
                        <Link
                          id={`order-${o.id}`}
                          href={`/orders/${o.id}?${listQuery}`}
                          className="font-mono font-medium text-accent hover:underline"
                        >
                          {o.number}
                        </Link>
                        {o.tags.includes("shopify-test") && (
                          <span className="ml-1.5 inline-block rounded-full bg-warn-bg px-2 py-0.5 text-xs text-warn">
                            {t("test")}
                          </span>
                        )}
                        <span className="block text-xs whitespace-nowrap text-muted">
                          {format.dateTime(o.placedAt, { dateStyle: "short", timeStyle: "short" })}
                        </span>
                      </td>
                      <td className={`${tdCls} overflow-hidden whitespace-nowrap !align-top`}>
                        <span className="block truncate" title={o.customerName ?? undefined}>
                          {o.customerName ?? "—"}
                        </span>
                        <span className="block truncate text-xs text-muted" title={o.store?.name}>
                          <span className="font-mono">{o.countryCode ?? "—"}</span> · {o.store?.name ?? "—"}
                        </span>
                      </td>
                      <td className={`${tdCls} overflow-hidden whitespace-nowrap !align-top`}>
                        {o.warehouse ? (
                          <span className="flex items-center gap-1.5">
                            <span
                              aria-hidden
                              className={`size-2 shrink-0 rounded-full ${o.warehouse.type === "EUSHIPMENTS" ? "bg-eu" : "bg-fhb"}`}
                            />
                            <span className="min-w-0 truncate" title={o.warehouse.name}>
                              {o.warehouse.name}
                            </span>
                          </span>
                        ) : (
                          <span className="text-muted">—</span>
                        )}
                        {o.warehouse?.otherCompany && (
                          <span
                            data-testid="other-company-warehouse"
                            title={tl("otherCompanyHint", { company: o.warehouse.companyName ?? "" })}
                            className="mt-0.5 inline-block rounded-full bg-warn-bg px-1.5 text-[11px] leading-[18px] text-warn"
                          >
                            {tl("otherCompanyWarehouse")}
                          </span>
                        )}
                        <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted">
                          {o.company?.line && (
                            <LineChip
                              name={o.company.line.name}
                              color={o.company.line.color}
                              className="max-w-[50%] shrink-0 truncate"
                            />
                          )}
                          <span className="min-w-0 truncate" title={o.company?.name}>
                            {o.company?.name ?? "—"}
                          </span>
                        </span>
                      </td>
                      <td className={`${tdCls} text-right whitespace-nowrap !align-top`}>
                        <span className="block font-mono">
                          {format.number(Number(o.total), { style: "currency", currency: o.currency })}
                        </span>
                        <span className="block text-xs text-muted">
                          <span className="font-mono">×{o._count.lines}</span> ·{" "}
                          {o.paymentMethod === "COD" ? t("cod") : t("prepaid")}
                        </span>
                      </td>
                      <td className={`${tdCls} !align-top`}>
                        <OrderStatusChip status={o.status} missingStock={!!o.stockWait} />
                        {o.tasks.length > 0 && (
                          <ul
                            className="m-0 mt-1 flex list-none flex-col gap-0.5 p-0 text-xs leading-snug"
                            data-testid="order-issue-reasons"
                          >
                            {o.tasks.slice(0, 3).map((task, i) => (
                              <li
                                key={i}
                                className="line-clamp-2 text-warn"
                                title={task.stuckIn && task.stuckIn !== "SHIPPED" ? undefined : task.title}
                              >
                                <span aria-hidden>⚠ </span>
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
                            {o.tasks.length > 3 && <li className="text-muted">+{o.tasks.length - 3}</li>}
                            {mayCloseTasks && (
                              <li>
                                <CloseTasks orderIds={[o.id]} />
                              </li>
                            )}
                          </ul>
                        )}
                        {o.lastComment && (
                          <p
                            className="m-0 mt-1 line-clamp-2 text-xs leading-snug text-ink-2"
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
                      </td>
                    </tr>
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
