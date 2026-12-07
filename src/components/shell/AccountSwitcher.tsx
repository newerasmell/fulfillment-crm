"use client";

import { useTransition } from "react";
import { switchAccountAction } from "@/app/actions/session";

export function AccountSwitcher({
  label,
  current,
  accounts,
}: {
  label: string;
  current: string;
  accounts: { accountId: string; accountName: string }[];
}) {
  const [pending, start] = useTransition();
  return (
    <label className="flex w-full flex-col gap-0 rounded-ctl border border-line bg-surface-2 px-2.5 py-1.5 hover:border-line-strong">
      <span className="text-[12px] text-muted">{label}</span>
      <select
        aria-label={label}
        value={current}
        disabled={pending}
        onChange={(e) => start(() => switchAccountAction(e.target.value))}
        className="w-full cursor-pointer truncate appearance-none bg-transparent pr-4 font-semibold text-ink outline-none"
      >
        {accounts.map((a) => (
          <option key={a.accountId} value={a.accountId}>
            {a.accountName}
          </option>
        ))}
      </select>
    </label>
  );
}
