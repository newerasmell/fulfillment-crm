"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTransition } from "react";
import { inputCls } from "@/components/ui/form";

/** „За период“ on Начало: the choice lives in the URL (?period=…), the server page reads it. */
export function PeriodSelect({
  label,
  value,
  options,
}: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [pending, start] = useTransition();
  return (
    <label className="flex items-center gap-2 text-[13px] text-muted">
      <span>{label}</span>
      <select
        name="period"
        value={value}
        disabled={pending}
        aria-busy={pending || undefined}
        data-testid="home-period"
        onChange={(e) => {
          const next = new URLSearchParams(params.toString());
          next.set("period", e.target.value);
          start(() => router.push(`${pathname}?${next.toString()}`, { scroll: false }));
        }}
        className={`${inputCls} cursor-pointer pr-8 font-medium text-ink`}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}
