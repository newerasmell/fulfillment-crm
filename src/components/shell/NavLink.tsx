"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Icon, type IconName } from "@/components/icons";
import { isActive } from "./nav";

export function NavLink({ href, icon, label }: { href: string; icon: IconName; label: string }) {
  const active = isActive(usePathname(), href);
  return (
    <Link
      href={href}
      title={label}
      aria-label={label}
      aria-current={active ? "page" : undefined}
      className={`nav-item flex min-h-11 items-center gap-2.5 rounded-ctl px-2.5 no-underline md:min-h-8 ${
        active
          ? "bg-accent-soft font-semibold text-accent-strong"
          : "text-ink-2 hover:bg-hover hover:text-ink"
      }`}
    >
      <Icon name={icon} className="shrink-0" />
      <span className="nav-label min-w-0 flex-1 truncate">{label}</span>
    </Link>
  );
}
