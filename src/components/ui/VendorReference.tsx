"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { setVendorReferenceAction } from "@/app/actions/eushipments";
import { inputCls } from "@/components/ui/form";

/** „M-1009 · в склада: X“ when the warehouse uses another reference, else just our id. */
export function ShipmentReference({
  externalId,
  vendorReference,
}: {
  externalId: string;
  vendorReference: string | null;
}) {
  const t = useTranslations("vendorReference");
  return (
    <span className="font-mono text-[13px]" data-testid="shipment-reference">
      {externalId}
      {vendorReference && (
        <span className="text-muted">
          {" · "}
          {t("inWarehouse")}: <span className="text-ink">{vendorReference}</span>
        </span>
      )}
    </span>
  );
}

/**
 * „Номерът в склада е сменен“ (owner approval 2026-12-14): an OWNER / ADMIN records the reference euShipments uses now
 * after someone renamed the order in its cabinet; the CRM then follows its statuses by it. Nothing is resent.
 */
export function VendorReferenceControl({
  fulfillmentId,
  externalId,
  vendorReference,
  clearOnly = false,
}: {
  fulfillmentId: string;
  externalId: string;
  vendorReference: string | null;
  /** The shipment is no longer editable (e.g. CANCELLED): only „Върни …“, so its reference never blocks another. */
  clearOnly?: boolean;
}) {
  const t = useTranslations("vendorReference");
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(vendorReference ?? "");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const save = (reference: string) =>
    start(async () => {
      setError(null);
      setSaved(null);
      const r = await setVendorReferenceAction(fulfillmentId, reference, reason);
      if ("error" in r) {
        setError(t.has(`errors.${r.error}`) ? t(`errors.${r.error}`) : t("errors.other"));
        return;
      }
      setSaved(t("saved", { ref: r.effectiveReference }));
      setOpen(false);
      setReason("");
      router.refresh();
    });

  if (clearOnly)
    return (
      <span className="flex flex-col gap-0.5 text-xs">
        <button
          type="button"
          disabled={pending}
          className="w-fit text-accent-strong underline disabled:opacity-60"
          onClick={() => save("")}
          title={t("clearOnlyHint")}
          data-testid={`vendor-reference-clear-only-${externalId}`}
        >
          {t("clear", { id: externalId })}
        </button>
        <span className="text-muted">{t("clearOnlyHint")}</span>
        {error && (
          <span role="alert" className="text-block">
            {error}
          </span>
        )}
      </span>
    );
  if (!open)
    return (
      <span className="flex flex-col gap-0.5">
        <button
          type="button"
          className="w-fit text-xs text-accent-strong underline"
          onClick={() => setOpen(true)}
          data-testid={`vendor-reference-open-${externalId}`}
        >
          {t("button")}
        </button>
        {saved && (
          <span role="status" className="text-xs text-ok">
            {saved}
          </span>
        )}
      </span>
    );
  return (
    <div
      className="flex w-full flex-col gap-1.5 rounded-lg border border-line bg-surface-2 p-2 text-xs"
      data-testid="vendor-reference-form"
    >
      <span>{t("hint")}</span>
      <label className="flex flex-col gap-0.5 font-medium">
        {t("label")}
        <input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          maxLength={64}
          pattern="[A-Za-z0-9._\-/]{1,64}"
          spellCheck={false}
          autoComplete="off"
          placeholder={externalId}
          className={`${inputCls} !min-h-8 !py-1 font-mono text-xs`}
          data-testid="vendor-reference-input"
        />
      </label>
      <label className="flex flex-col gap-0.5 font-medium">
        {t("reason")}
        <input
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          maxLength={500}
          placeholder={t("reasonPlaceholder")}
          className={`${inputCls} !min-h-8 !py-1 text-xs`}
        />
      </label>
      <span className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={pending || !value.trim()}
          className="rounded-ctl bg-accent px-2 py-1 font-semibold text-white hover:bg-accent-strong disabled:bg-line disabled:text-muted"
          onClick={() => save(value)}
          data-testid="vendor-reference-save"
        >
          {t("save")}
        </button>
        {vendorReference && (
          <button
            type="button"
            disabled={pending}
            className="underline"
            onClick={() => save("")}
            data-testid="vendor-reference-clear"
          >
            {t("clear", { id: externalId })}
          </button>
        )}
        <button type="button" className="underline" onClick={() => setOpen(false)}>
          {t("cancel")}
        </button>
      </span>
      {error && (
        <span role="alert" className="text-block">
          {error}
        </span>
      )}
    </div>
  );
}
