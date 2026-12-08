import { cookies } from "next/headers";
import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import type { ConnectionType, LiveMode } from "@/generated/prisma/client";
import { can } from "@/server/auth/rbac";
import type { AccountContext } from "@/server/auth/session";
import { companyFilter } from "@/server/companies";
import { accountDb } from "@/server/db/client";
import { AccountSwitcher } from "./AccountSwitcher";
import { CompanySwitcher } from "./CompanySwitcher";
import { LineSwitcher } from "./LineSwitcher";
import { lineColor } from "@/server/lines/colors";
import { AppearanceToggles, CreateMenu, ProfileMenu, ScopeControl, SearchBox } from "./HeaderControls";
import { Icon } from "@/components/icons";
import { NAV_GROUPS, NAV_HOME } from "./nav";
import { NavDrawer, MenuButton } from "./NavDrawer";
import { NavLink } from "./NavLink";
import { isScope, SCOPE_COOKIE } from "./scope";
import { appearanceFromCookies, THEME_COOKIE, UI_COOKIE } from "./appearance";

const MODE_COLOR: Record<LiveMode, string> = {
  READ_ONLY: "text-muted",
  DRY_RUN: "text-accent-strong",
  CANARY: "text-warn",
  LIVE: "text-ok",
};

const isFhb = (t: ConnectionType) => t === "FHB_V3" || t === "FHB_JOY";

async function ModeCard({ ctx }: { ctx: AccountContext }) {
  const t = await getTranslations();
  const connections = await accountDb(ctx.accountId).fulfillmentConnection.findMany({
    where: { enabled: true, ...companyFilter(ctx) },
    select: { id: true, name: true, type: true, liveMode: true },
    orderBy: { name: "asc" },
  });
  const summary = [
    t("nav.modeCard"),
    ...connections.map((c) => `${c.name} · ${t(`mode.${c.liveMode}`)}`),
  ].join(", ");
  return (
    <Link
      href="/warehouses"
      aria-label={summary}
      className="block rounded-ctl px-2 py-1.5 text-ink no-underline hover:bg-hover"
    >
      <span className="nav-label mb-1 block text-[12px] font-semibold text-label">{t("nav.modeCard")}</span>
      {connections.length === 0 && (
        <>
          <span className="nav-label block text-[13px] text-muted">{t("nav.noConnections")}</span>
          <span className="nav-rail-only justify-center text-muted" aria-hidden>
            <Icon name="warehouse" />
          </span>
        </>
      )}
      {connections.map((c) => (
        <span
          key={c.id}
          className="nav-item flex min-h-[22px] items-center gap-2 text-[12.5px]"
          title={`${c.name} · ${t(`mode.${c.liveMode}`)}`}
        >
          <span
            aria-hidden
            className={`size-2 shrink-0 rounded-full ${isFhb(c.type) ? "bg-fhb" : "bg-eu"}`}
          />
          <span className="nav-label min-w-0 flex-1 truncate">{c.name}</span>
          <span className={`nav-label shrink-0 font-semibold whitespace-nowrap ${MODE_COLOR[c.liveMode]}`}>
            {t(`mode.${c.liveMode}`)}
          </span>
          {/* Collapsed rail: the mode stays visible as its first letter in the mode colour (safety signal). */}
          <span aria-hidden className={`nav-rail-only text-[11px] font-bold ${MODE_COLOR[c.liveMode]}`}>
            {t(`mode.${c.liveMode}`).charAt(0)}
          </span>
        </span>
      ))}
    </Link>
  );
}

/** Colour band at the top of the work area: which product line the screens show (P5-00). */
function LineBand({ ctx, label }: { ctx: AccountContext; label: string }) {
  const line = ctx.lines.find((l) => l.id === ctx.activeLineId);
  if (!line) return null;
  const c = lineColor(line.color);
  return (
    <div
      data-testid="line-band"
      className={`flex min-h-7 items-center gap-2 px-4 text-[12px] md:px-6 font-semibold tracking-wide text-white ${c.band}`}
    >
      <span className="uppercase opacity-80">{label}</span>
      <span>{line.name}</span>
    </div>
  );
}

export async function Shell({ ctx, children }: { ctx: AccountContext; children: React.ReactNode }) {
  const t = await getTranslations("nav");
  const th = await getTranslations("header");
  const tl = await getTranslations("lines");
  const locale = await getLocale();
  const jar = await cookies();
  const rawScope = jar.get(SCOPE_COOKIE)?.value;
  const look = appearanceFromCookies(jar.get(THEME_COOKIE)?.value, jar.get(UI_COOKIE)?.value);
  const scope = isScope(rawScope) ? rawScope : "all";
  const nav = (
    <>
      <div className="nav-item flex items-center gap-2.5 px-1.5 pt-3.5 pb-3">
        <span
          aria-hidden
          className="flex size-7 items-center justify-center rounded-md bg-dark text-[13px] font-bold text-white"
        >
          F
        </span>
        <span className="nav-label font-bold tracking-tight">Fulfillment CRM</span>
      </div>
      <div className="nav-label mb-2 flex flex-col gap-1.5">
        {ctx.memberships.length > 1 && (
          <AccountSwitcher label={t("group")} current={ctx.accountId} accounts={ctx.memberships} />
        )}
        {ctx.lines.length > 0 && (
          <LineSwitcher
            label={tl("line")}
            allLabel={tl("allLines")}
            current={ctx.activeLineId}
            lines={ctx.lines}
            mayPickAll={ctx.role === "OWNER" || ctx.role === "ADMIN"}
          />
        )}
        <CompanySwitcher
          label={t("account")}
          allLabel={t("allCompanies")}
          current={ctx.activeCompanyId}
          companies={ctx.companies}
        />
      </div>
      <NavLink href={NAV_HOME.href} icon={NAV_HOME.icon} label={t(NAV_HOME.key)} />
      {NAV_GROUPS.map((g) => (
        <div key={g.key} className="nav-group flex flex-col gap-px">
          <div className="nav-label px-2.5 pt-3 pb-1 text-[12px] font-semibold text-label">
            {t(`groups.${g.key}`)}
          </div>
          {g.items
            .filter((i) => !i.permission || can(ctx.role, i.permission))
            .map((i) => (
              <NavLink key={i.href} href={i.href} icon={i.icon} label={t(i.key)} />
            ))}
        </div>
      ))}
    </>
  );
  return (
    <NavDrawer
      label={t("label")}
      closeLabel={t("closeMenu")}
      collapseLabel={t("collapseMenu")}
      expandLabel={t("expandMenu")}
      collapsedInitial={jar.get("ui-nav")?.value === "collapsed"}
      nav={nav}
      footer={<ModeCard ctx={ctx} />}
    >
      <LineBand ctx={ctx} label={tl("line")} />
      <header className="sticky top-0 z-30 flex flex-wrap items-center gap-2 border-b border-line bg-surface px-4 py-2 md:px-6">
        <MenuButton label={t("openMenu")} />
        <SearchBox />
        {/* Everything else sits on the right; on phones it wraps to its own row. */}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <ScopeControl scope={scope} />
          <CreateMenu
            manualShipment={can(ctx.role, "orders.fulfill")}
            stockReceipt={can(ctx.role, "inbound.manage")}
          />
          <AppearanceToggles theme={look.theme} ui={look.ui} />
          <Link
            href="/alerts"
            aria-label={th("notifications")}
            className="flex size-11 items-center justify-center rounded-ctl border border-line bg-surface text-ink hover:bg-hover md:size-9"
          >
            <Icon name="bell" />
          </Link>
          <ProfileMenu name={ctx.user.name} locale={locale} theme={look.theme} ui={look.ui} />
        </div>
      </header>
      <main className="flex min-w-0 flex-col gap-4 px-4 pt-4 pb-10 md:px-6 md:pt-5">{children}</main>
    </NavDrawer>
  );
}
