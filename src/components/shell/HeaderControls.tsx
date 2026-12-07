"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { logoutAction, setAppearanceAction, setLocaleAction, setScopeAction } from "@/app/actions/session";
import type { Theme, UiStyle } from "./appearance";
import { Icon } from "@/components/icons";
import { GlobalSearchPanel } from "./GlobalSearch";
import type { Scope } from "./scope";

const SCOPE_DOT: Record<Scope, string> = { all: "bg-muted", fhb: "bg-fhb", eu: "bg-eu" };

export function ScopeControl({ scope }: { scope: Scope }) {
  const t = useTranslations("header");
  const router = useRouter();
  const [current, setCurrent] = useState(scope);
  const [, start] = useTransition();
  const labels: Record<Scope, string> = { all: t("scopeAll"), fhb: "FHB", eu: "euShipments" };
  return (
    <div
      role="group"
      aria-label={t("scope")}
      className="flex gap-0.5 rounded-ctl border border-line bg-surface-2 p-0.5"
    >
      {(Object.keys(labels) as Scope[]).map((s) => (
        <button
          key={s}
          type="button"
          aria-pressed={current === s}
          onClick={() => {
            setCurrent(s);
            start(async () => {
              await setScopeAction(s);
              router.refresh();
            });
          }}
          className={`flex min-h-11 items-center gap-1.5 rounded-[4px] px-2.5 text-[13px] whitespace-nowrap md:min-h-[30px] ${
            current === s
              ? "bg-surface font-semibold text-ink shadow-[0_1px_2px_rgba(23,23,26,.14)]"
              : "font-medium text-muted"
          }`}
        >
          <span aria-hidden className={`size-2 rounded-full ${SCOPE_DOT[s]}`} />
          {labels[s]}
        </button>
      ))}
    </div>
  );
}

function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);
  return ref;
}

/** „Създай“: the create screens that exist, for who may use them; the rest still says „скоро“. */
export function CreateMenu({
  manualShipment,
  stockReceipt,
}: {
  manualShipment: boolean;
  stockReceipt: boolean;
}) {
  const t = useTranslations("header");
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const items: { label: string; href: string | null }[] = [
    { label: t("createManualShipment"), href: manualShipment ? "/manual-shipments/new" : null },
    { label: t("createStockReceipt"), href: stockReceipt ? "/inbound/new" : null },
    { label: t("createProduct"), href: null },
  ];
  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-11 items-center gap-1.5 rounded-ctl bg-accent px-3 font-semibold md:min-h-9 text-white hover:bg-accent-strong"
      >
        <Icon name="plus" size={16} />
        {t("create")}
        <Icon name="chevronDown" size={14} />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 z-20 mt-1 w-60 rounded-md border border-line bg-surface p-1 shadow-lg"
        >
          {items.map((i) =>
            i.href ? (
              <Link
                key={i.label}
                href={i.href}
                role="menuitem"
                onClick={() => setOpen(false)}
                className="flex min-h-10 md:min-h-9 w-full items-center rounded-lg px-3 text-left hover:bg-hover"
              >
                {i.label}
              </Link>
            ) : (
              <button
                key={i.label}
                type="button"
                role="menuitem"
                disabled
                className="flex min-h-10 md:min-h-9 w-full items-center justify-between rounded-lg px-3 text-left text-muted"
              >
                {i.label}
                <span className="text-[11px] uppercase">{t("comingSoon")}</span>
              </button>
            ),
          )}
        </div>
      )}
    </div>
  );
}

export function SearchBox() {
  const t = useTranslations("header");
  const ts = useTranslations("search");
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen(true);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex min-h-11 min-w-0 flex-[1_1_220px] items-center gap-2 rounded-ctl border border-line bg-surface-2 px-3 text-left text-muted hover:border-line-strong md:min-h-9 md:max-w-[560px]"
      >
        <Icon name="search" size={16} />
        <span className="flex-1 truncate">{t("searchPlaceholder")}</span>
        <span className="hidden rounded-[4px] border border-line px-1.5 font-mono text-[11px] whitespace-nowrap sm:inline">
          Ctrl K
        </span>
      </button>
      {open && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={ts("title")}
          className="fixed inset-0 z-30 flex items-start justify-center bg-black/30 p-4 pt-[12vh]"
        >
          <div className="w-full max-w-xl rounded-lg bg-surface p-4 shadow-xl">
            <GlobalSearchPanel onClose={() => setOpen(false)} />
            <div className="mt-3 flex justify-end">
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="min-h-10 md:min-h-9 rounded-lg border border-line px-3"
              >
                {ts("close")}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

export function ProfileMenu({
  name,
  locale,
  theme,
  ui,
}: {
  name: string;
  locale: string;
  theme: Theme;
  ui: UiStyle;
}) {
  const t = useTranslations("header");
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const [, start] = useTransition();
  const change = (l: string) =>
    start(async () => {
      await setLocaleAction(l);
      setOpen(false);
      router.refresh();
    });
  const appearance = (kind: "theme" | "ui", value: string) =>
    start(async () => {
      await setAppearanceAction(kind, value);
      // Apply at once; the cookie keeps it for the next visit. React never renders data-theme (layout.tsx).
      const d = document.documentElement;
      if (kind === "ui") d.dataset.ui = value;
      else {
        d.dataset.themePref = value;
        const dark =
          value === "dark" ||
          (value === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
        d.dataset.theme = dark ? "dark" : "light";
      }
      setOpen(false);
      router.refresh();
    });
  const radio = (checked: boolean, label: string, onClick: () => void, key: string, disabled = false) => (
    <button
      key={key}
      type="button"
      role="menuitemradio"
      aria-checked={checked}
      disabled={disabled}
      onClick={onClick}
      className="flex min-h-10 md:min-h-9 w-full items-center gap-2 rounded-[4px] px-3 text-left hover:bg-hover aria-checked:font-semibold disabled:text-muted disabled:hover:bg-transparent"
    >
      <span aria-hidden className="w-3 text-accent">
        {checked ? "✓" : ""}
      </span>
      {label}
    </button>
  );
  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-label={t("profile")}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-11 md:min-h-9 items-center gap-2 rounded-full border border-line bg-surface py-0 pr-2.5 pl-1.5"
      >
        <span className="flex size-8 items-center justify-center rounded-full bg-accent-soft md:size-7 text-[13px] font-bold text-accent-strong">
          {name.trim().charAt(0).toUpperCase()}
        </span>
        <span className="text-xs font-semibold text-muted">{locale === "bg" ? "БГ" : "EN"}</span>
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 z-20 mt-1 w-56 rounded-md border border-line bg-surface p-1 shadow-lg"
        >
          <div className="px-3 py-2 text-xs text-muted">{name}</div>
          <div className="px-3 pt-1 text-[12px] font-semibold text-label">{t("language")}</div>
          {[
            ["bg", "Български"],
            ["en", "English"],
          ].map(([l, label]) => radio(locale === l, label!, () => change(l!), `l-${l}`))}
          <div className="mt-1 border-t border-line-soft px-3 pt-2 text-[12px] font-semibold text-label">
            {t("theme")}
            {ui === "classic" && <span className="block font-normal text-muted">{t("themeNewOnly")}</span>}
          </div>
          {(["light", "dark", "system"] as const).map((v) =>
            // The previous look exists in light only.
            radio(theme === v, t(`themes.${v}`), () => appearance("theme", v), `t-${v}`, ui === "classic"),
          )}
          <div className="mt-1 border-t border-line-soft px-3 pt-2 text-[12px] font-semibold text-label">
            {t("uiStyle")}
          </div>
          {(["new", "classic"] as const).map((v) =>
            radio(ui === v, t(`uiStyles.${v}`), () => appearance("ui", v), `u-${v}`),
          )}
          <div className="mt-1 border-t border-line-soft" />
          <form action={logoutAction}>
            <button
              type="submit"
              role="menuitem"
              className="flex min-h-10 md:min-h-9 w-full items-center gap-2 rounded-lg px-3 text-left text-block hover:bg-block-bg"
            >
              <Icon name="logout" size={16} />
              {t("logout")}
            </button>
          </form>
        </div>
      )}
    </div>
  );
}

/** <html> attributes the CSS reads (layout.tsx sets them first); kept outside components on purpose. */
function readHtmlAppearance() {
  const d = document.documentElement.dataset;
  return { theme: d.theme, themePref: d.themePref, ui: d.ui };
}
function writeHtmlAppearance(kind: "theme" | "ui", value: string) {
  const d = document.documentElement.dataset;
  if (kind === "ui") {
    d.ui = value;
    return;
  }
  d.themePref = value;
  const dark =
    value === "dark" || (value === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  d.theme = dark ? "dark" : "light";
}
function restoreHtmlAppearance(v: ReturnType<typeof readHtmlAppearance>) {
  const d = document.documentElement.dataset;
  if (v.theme) d.theme = v.theme;
  if (v.themePref) d.themePref = v.themePref;
  if (v.ui) d.ui = v.ui;
}

/** Theme and look switches right in the header (also in the profile menu), so nobody has to hunt for them. */
export function AppearanceToggles({ theme, ui }: { theme: Theme; ui: UiStyle }) {
  const t = useTranslations("header");
  const router = useRouter();
  const [, start] = useTransition();
  const [cur, setCur] = useState({ theme, ui });
  // The profile menu can change the same settings: follow the server's values after a refresh.
  const [prev, setPrev] = useState({ theme, ui });
  if (prev.theme !== theme || prev.ui !== ui) {
    setPrev({ theme, ui });
    setCur({ theme, ui });
  }
  // Show the choice at once (outside the transition), then save it; a failed save puts the old one back.
  const apply = (kind: "theme" | "ui", value: string) => {
    const before = readHtmlAppearance();
    const prevCur = cur;
    writeHtmlAppearance(kind, value);
    setCur((c) => (kind === "ui" ? { ...c, ui: value as UiStyle } : { ...c, theme: value as Theme }));
    start(async () => {
      try {
        await setAppearanceAction(kind, value);
        router.refresh();
      } catch {
        restoreHtmlAppearance(before);
        setCur(prevCur);
      }
    });
  };
  const order: Theme[] = ["light", "dark", "system"];
  const next = order[(order.indexOf(cur.theme) + 1) % order.length]!;
  const themeIcon = cur.theme === "dark" ? "moon" : cur.theme === "system" ? "monitor" : "sun";
  const classic = cur.ui === "classic";
  const themeLabel = classic
    ? `${t("theme")}: ${t(`themes.${cur.theme}`)} (${t("themeNewOnly")})`
    : `${t("theme")}: ${t(`themes.${cur.theme}`)} → ${t(`themes.${next}`)}`;
  return (
    <>
      <div
        role="group"
        aria-label={t("uiStyle")}
        title={t("uiStyle")}
        className="flex items-center gap-0.5 rounded-ctl border border-line bg-surface-2 p-0.5"
      >
        {(["new", "classic"] as const).map((v) => (
          <button
            key={v}
            type="button"
            aria-pressed={cur.ui === v}
            onClick={() => cur.ui !== v && apply("ui", v)}
            className={`flex min-h-10 items-center rounded-[4px] px-2.5 text-[13px] whitespace-nowrap md:min-h-[30px] ${
              cur.ui === v
                ? "bg-surface font-semibold text-ink shadow-[0_0_0_1px_var(--color-line)]"
                : "text-muted"
            }`}
          >
            {t(`uiStyles.${v}`)}
          </button>
        ))}
      </div>
      <button
        type="button"
        onClick={() => !classic && apply("theme", next)}
        aria-disabled={classic || undefined}
        aria-label={themeLabel}
        title={themeLabel}
        className="flex size-11 items-center justify-center rounded-ctl border border-line bg-surface text-ink hover:bg-hover aria-disabled:cursor-not-allowed aria-disabled:text-muted md:size-9"
      >
        <Icon name={themeIcon} />
      </button>
    </>
  );
}
