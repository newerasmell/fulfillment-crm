"use client";

import { useTransition } from "react";
import { setCompanyFilterAction } from "@/app/actions/companies";

/** Sidebar filter: all companies of the group the member may see, or one of them. */
export function CompanySwitcher({
  label,
  allLabel,
  current,
  companies,
}: {
  label: string;
  allLabel: string;
  current: string | null;
  companies: { id: string; name: string }[];
}) {
  const [pending, start] = useTransition();
  return (
    <label className="flex w-full flex-col gap-0 rounded-ctl border border-line bg-surface-2 px-2.5 py-1.5 hover:border-line-strong">
      <span className="text-[12px] text-muted">{label}</span>
      <select
        aria-label={label}
        value={current ?? "all"}
        disabled={pending}
        onChange={(e) => start(() => setCompanyFilterAction(e.target.value))}
        className="w-full cursor-pointer truncate appearance-none bg-transparent pr-4 font-semibold text-ink outline-none"
      >
        {companies.length !== 1 && <option value="all">{allLabel}</option>}
        {companies.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
    </label>
  );
}
