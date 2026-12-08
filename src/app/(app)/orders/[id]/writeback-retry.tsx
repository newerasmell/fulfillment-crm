"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { retryShopifyFulfilAction } from "@/app/actions/fulfill";
import { buttonCls } from "@/components/ui/form";

/** „Опитай пак“ on a failed Shopify fulfilment row: due again, sent by the worker within minutes. */
export function WriteBackRetry({ orderId, writeBackId }: { orderId: string; writeBackId: string }) {
  const t = useTranslations("fulfill.writeBack.retry");
  const router = useRouter();
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  return (
    <span className="flex flex-wrap items-center gap-2" data-testid="writeback-retry">
      <button
        type="button"
        className={`${buttonCls} px-3 py-1 text-sm`}
        disabled={pending || msg?.ok === true}
        title={t("hint")}
        onClick={() =>
          start(async () => {
            const r = await retryShopifyFulfilAction({ orderId, writeBackId });
            setMsg(
              "error" in r
                ? {
                    ok: false,
                    text: t(
                      r.error === "not_retryable"
                        ? "notRetryable"
                        : r.error === "not_failed"
                          ? "notFailed"
                          : "failed",
                    ),
                  }
                : { ok: true, text: t("queued") },
            );
            router.refresh();
          })
        }
      >
        {pending ? t("sending") : t("button")}
      </button>
      {msg && <span className={`text-xs ${msg.ok ? "text-ok" : "text-block"}`}>{msg.text}</span>}
    </span>
  );
}
