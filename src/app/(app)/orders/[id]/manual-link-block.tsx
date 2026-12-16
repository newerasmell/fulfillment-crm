import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { shopifyRefOf } from "@/lib/shopify-ref";
import { attachedTo, type manualsSentFor } from "@/server/labels/link";
import type { ScopedActor } from "@/server/stores";
import { LinkManual } from "./link-manual";

type Manuals = Awaited<ReturnType<typeof manualsSentFor>>;

/**
 * A manual order: attached to a Shopify order already (link), or the optional „Прикачи“ box while it is shipping.
 * A Shopify order: the manual shipments sent for it — attached here, or still to be attached from the manual order.
 */
export async function ManualLinkBlock({
  actor,
  order,
  canLink,
  manuals,
}: {
  actor: ScopedActor;
  order: { id: string; source: string; status: string; tags: string[] };
  canLink: boolean;
  manuals?: Manuals;
}) {
  const t = await getTranslations("orders.linkManual");
  if (order.source === "SHOPIFY") return manuals ? <SentFor manuals={manuals} /> : null;
  if (order.source !== "MANUAL") return null;
  const linked = await attachedTo(actor, order.id);
  // Attached to an order of a company this member does not see: said, never named or linked.
  if (linked && "outOfScope" in linked)
    return (
      <p className="m-0 rounded-lg bg-accent-soft px-3 py-2 text-sm" data-testid="manual-attached">
        {t("attachedOtherCompany")}
      </p>
    );
  if (linked)
    return (
      <p className="m-0 rounded-lg bg-accent-soft px-3 py-2 text-sm" data-testid="manual-attached">
        {t("attached")}{" "}
        <Link href={`/orders/${linked.id}`} className="font-semibold underline">
          {linked.number}
        </Link>
      </p>
    );
  // Only while the manual order follows a shipment that may be attached.
  if (!canLink || !["ACCEPTED", "PROCESSING", "SHIPPED", "DELIVERED"].includes(order.status)) return null;
  return <LinkManual manualOrderId={order.id} suggested={shopifyRefOf(order.tags)} />;
}

async function SentFor({ manuals }: { manuals: Manuals }) {
  if (!manuals.pending.length && !manuals.attached.length) return null;
  const t = await getTranslations("orders.linkManual");
  const tStatus = await getTranslations("orderStatus");
  const link = (m: Manuals["attached"][number]) => (
    <Link href={`/orders/${m.id}`} className="font-mono font-semibold underline">
      {m.number}
    </Link>
  );
  return (
    <div className="flex flex-col gap-1" data-testid="manuals-sent-for">
      {manuals.attached.map((m) => (
        <p key={m.id} className="m-0 rounded-lg bg-accent-soft px-3 py-2 text-sm">
          {t("attachedHere")} {link(m)}
          {m.otherCompany && <span className="text-muted"> · {m.otherCompany}</span>}
        </p>
      ))}
      {manuals.pending.map((m) => (
        <p key={m.id} className="m-0 rounded-lg bg-warn-bg px-3 py-2 text-sm" role="status">
          {t("sentFor")} {link(m)} ({tStatus(m.status)})
          {m.otherCompany && <span className="text-muted"> · {m.otherCompany}</span>} — {t("sentForHint")}
        </p>
      ))}
    </div>
  );
}
