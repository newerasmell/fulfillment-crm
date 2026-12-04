"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";
import { startDryRunBacklogAction } from "@/app/actions/fulfill";
import { buttonCls } from "@/components/ui/form";

/** Banner on a warehouse connection in CANARY / LIVE with orders still recorded from DRY_RUN (owner 2026-12-04). */
export function DryRunBacklog({
  connectionId,
  count,
  max,
}: {
  connectionId: string;
  count: number;
  /** One fulfil batch holds at most this many orders (MAX_BATCH). */
  max: number;
}) {
  const t = useTranslations("dryRunBacklog");
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  if (count === 0) return null;
  const send = () =>
    start(async () => {
      setError(null);
      const r = await startDryRunBacklogAction(connectionId);
      if ("error" in r) setError(t.has(`error.${r.error}`) ? t(`error.${r.error}`) : r.error);
      else router.push(`/orders/fulfill/${r.batchId}`);
    });
  return (
    <div role="status" className="mb-4 rounded-[14px] border border-warn bg-warn-bg px-4 py-3">
      <p className="m-0 font-semibold">{t("text", { count })}</p>
      <p className="mb-2 mt-1 text-sm text-muted">{t("help")}</p>
      <button type="button" onClick={send} disabled={pending} className={buttonCls}>
        {t("button", { count: Math.min(count, max) })}
      </button>
      {error && <p className="mb-0 mt-2 text-sm text-block">{error}</p>}
    </div>
  );
}
