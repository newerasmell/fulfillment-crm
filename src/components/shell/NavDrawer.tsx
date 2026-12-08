"use client";

import { createContext, useContext, useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { Icon } from "@/components/icons";

type Ctx = { open: boolean; toggle: () => void; menuBtn: React.RefObject<HTMLButtonElement | null> };
const DrawerCtx = createContext<Ctx>({ open: false, toggle: () => {}, menuBtn: { current: null } });

/**
 * Sidebar + work area. From md up the sidebar is a fixed column with its own scroll; on phones it is a
 * drawer behind the ☰ button in the header, so a page starts at the top of the screen.
 */
export function NavDrawer({
  label,
  closeLabel,
  collapseLabel,
  expandLabel,
  collapsedInitial,
  nav,
  footer,
  children,
}: {
  label: string;
  closeLabel: string;
  collapseLabel: string;
  expandLabel: string;
  /** From the ui-nav cookie, so a collapsed menu does not flash open on load. */
  collapsedInitial: boolean;
  nav: React.ReactNode;
  footer: React.ReactNode;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  // From md up the menu can shrink to an icon rail (owner request: more room in a small window).
  const [collapsed, setCollapsed] = useState(collapsedInitial);
  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    rememberCollapsed(next);
  };
  const path = usePathname();
  const [lastPath, setLastPath] = useState(path);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const menuBtn = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const scroller = useRef<HTMLDivElement>(null);
  // Keep the current page's menu item in view (items low in "Настройки" were hidden under the mode card).
  useEffect(() => {
    const box = scroller.current;
    const item = box?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!box || !item) return;
    const top = item.offsetTop; // the scroller is the offset parent (position: relative)
    if (top < box.scrollTop || top + item.offsetHeight > box.scrollTop + box.clientHeight)
      box.scrollTop = top - (box.clientHeight - item.offsetHeight) / 2;
  }, [path, open]);
  if (path !== lastPath) {
    setLastPath(path);
    setOpen(false);
  }
  useEffect(() => {
    if (!open) {
      // Focus goes back to ☰ after the drawer closes (Escape, backdrop or ✕).
      if (wasOpen.current) menuBtn.current?.focus();
      wasOpen.current = false;
      return;
    }
    wasOpen.current = true;
    closeBtn.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
    };
  }, [open]);
  return (
    <DrawerCtx.Provider value={{ open, toggle: () => setOpen((o) => !o), menuBtn }}>
      <div className="min-h-screen md:flex">
        {open && (
          <div
            aria-hidden
            className="fixed inset-0 z-40 bg-black/40 md:hidden"
            onClick={() => setOpen(false)}
          />
        )}
        <nav
          id="side-nav"
          aria-label={label}
          data-collapsed={collapsed || undefined}
          className={`fixed inset-y-0 left-0 z-50 flex w-[272px] max-w-[85vw] flex-col border-r border-line bg-surface md:sticky md:top-0 md:z-auto md:h-screen md:max-w-none md:shrink-0 md:translate-x-0 ${
            collapsed ? "md:w-[60px]" : "md:w-[248px]"
          } ${open ? "translate-x-0 shadow-xl" : "-translate-x-full max-md:invisible"}`}
        >
          <button
            ref={closeBtn}
            type="button"
            onClick={() => setOpen(false)}
            aria-label={closeLabel}
            className="absolute top-2.5 right-2.5 flex size-11 items-center justify-center rounded-ctl text-muted hover:bg-hover md:hidden"
          >
            <Icon name="x" />
          </button>
          <div
            ref={scroller}
            className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 pb-3 [scrollbar-color:transparent_transparent] [scrollbar-width:thin] focus-within:[scrollbar-color:var(--color-line-strong)_transparent] hover:[scrollbar-color:var(--color-line-strong)_transparent]"
          >
            {nav}
          </div>
          <div className="border-t border-line p-2.5">
            {footer}
            <button
              type="button"
              onClick={toggleCollapsed}
              aria-controls="side-nav"
              aria-label={collapsed ? expandLabel : collapseLabel}
              title={collapsed ? expandLabel : collapseLabel}
              className="nav-item mt-1 hidden min-h-8 w-full items-center gap-2 rounded-ctl px-2 text-[13px] text-muted hover:bg-hover hover:text-ink md:flex"
            >
              <Icon name={collapsed ? "chevronRight" : "chevronLeft"} size={16} className="shrink-0" />
              <span className="nav-label">{collapsed ? expandLabel : collapseLabel}</span>
            </button>
          </div>
        </nav>
        {/* While the drawer is open (phones only) the page behind it is inert: Tab stays in the menu. */}
        <div className="flex min-w-0 flex-1 flex-col" inert={open || undefined}>
          {children}
        </div>
      </div>
    </DrawerCtx.Provider>
  );
}

/** Per browser, read by the server on the next load (Shell.tsx). Not sensitive, so a plain cookie. */
function rememberCollapsed(collapsed: boolean) {
  const secure = window.location.protocol === "https:" ? "; secure" : "";
  document.cookie = `ui-nav=${collapsed ? "collapsed" : "open"}; path=/; max-age=31536000; samesite=lax${secure}`;
}

export function MenuButton({ label }: { label: string }) {
  const { open, toggle, menuBtn } = useContext(DrawerCtx);
  return (
    <button
      ref={menuBtn}
      type="button"
      onClick={toggle}
      aria-label={label}
      aria-expanded={open}
      aria-controls="side-nav"
      className="flex size-11 shrink-0 items-center justify-center rounded-ctl border border-line bg-surface text-ink md:hidden"
    >
      <Icon name="menu" />
    </button>
  );
}
