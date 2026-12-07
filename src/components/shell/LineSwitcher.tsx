"use client";

import { useTransition } from "react";
import { setLineFilterAction } from "@/app/actions/lines";

/** Sidebar filter above the company filter (P5-00): all lines (OWNER/ADMIN only) or one product line. */
export function LineSwitcher({
  label,
  allLabel,
  current,
  lines,
  mayPickAll,
}: {
  label: string;
  allLabel: string;
  current: string | null;
  lines: { id: string; name: string }[];
  mayPickAll: boolean;
}) {
  const [pending, start] = useTransition();
  return (
    <label className="flex w-full flex-col gap-0 rounded-ctl border border-line bg-surface-2 px-2.5 py-1.5 hover:border-line-strong">
      <span className="text-[12px] text-muted">{label}</span>
      <select
        aria-label={label}
        value={current ?? "all"}
        disabled={pending}
        onChange={(e) => start(() => setLineFilterAction(e.target.value))}
        className="w-full cursor-pointer truncate appearance-none bg-transparent pr-4 font-semibold text-ink outline-none"
      >
        {mayPickAll && <option value="all">{allLabel}</option>}
        {lines.map((l) => (
          <option key={l.id} value={l.id}>
            {l.name}
          </option>
        ))}
      </select>
    </label>
  );
}
