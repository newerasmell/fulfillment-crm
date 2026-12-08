import Link from "next/link";
import { getTranslations } from "next-intl/server";

const CHIP = "rounded-full px-2 py-0.5 text-xs whitespace-nowrap";
const TONE: Record<string, string> = {
  IMPORTED: "bg-accent-soft text-accent-strong",
  CHECKING: "bg-accent-soft text-accent-strong",
  NEEDS_REVIEW: "bg-warn-bg text-warn",
  READY: "bg-ok-bg text-ok",
  APPROVED: "bg-ok-bg text-ok",
  BLOCKED: "bg-block-bg text-block",
  ON_HOLD: "bg-warn-bg text-warn",
  SUBMIT_FAILED: "bg-block-bg text-block",
  EXCEPTION: "bg-block-bg text-block",
  CANCELLED: "bg-hover text-muted line-through",
};

export async function StatusChip({ status }: { status: string }) {
  const t = await getTranslations("orderStatus");
  return <span className={`${CHIP} ${TONE[status] ?? "bg-hover text-ink-2"}`}>{t(status)}</span>;
}

/**
 * The order page's status: an order waiting for its tag because it is followed in „Липсващи артикули“ (the tag comes
 * back from there when the stock does) shows that, with a link, instead of "Чака таг" (owner report 2026-12-08).
 */
export async function OrderStatusChip({ status, missingStock }: { status: string; missingStock: boolean }) {
  if (status !== "AWAITING_TAG" || !missingStock) return <StatusChip status={status} />;
  const t = await getTranslations("orderStatus");
  return (
    <Link href="/orders/missing-stock" className={`${CHIP} ${TONE.NEEDS_REVIEW} hover:underline`}>
      {t("MISSING_STOCK")}
    </Link>
  );
}
