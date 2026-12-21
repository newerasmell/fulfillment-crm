"use client";

import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { createApiKeyAction, revokeApiKeyAction, saveBotCancelSettingsAction } from "@/app/actions/api-keys";
import { ConfirmButton } from "@/components/ui/ConfirmButton";
import { buttonCls, ghostButtonCls, inputCls, labelCls } from "@/components/ui/form";

const READ_SCOPES = ["stock:read", "orders:read"] as const;
/** Opens replacement / return tasks (the support inbox): OWNER and ADMIN, never ticked by default. */
const REQUEST_SCOPES = ["requests:write"] as const;
/** Cancels orders (the support bot's auto-cancel): offered to an OWNER only, never ticked by default. */
const WRITE_SCOPES = ["orders:cancel"] as const;
type Scope = (typeof READ_SCOPES)[number] | (typeof REQUEST_SCOPES)[number] | (typeof WRITE_SCOPES)[number];

/** A new key: shown ONCE here (to paste into the tool's secure field), never again. */
export function CreateApiKeyForm({ owner }: { owner: boolean }) {
  const t = useTranslations("apiKeys");
  const SCOPES: readonly Scope[] = owner
    ? [...READ_SCOPES, ...REQUEST_SCOPES, ...WRITE_SCOPES]
    : [...READ_SCOPES, ...REQUEST_SCOPES];
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>([...READ_SCOPES]);
  const [key, setKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="flex flex-col gap-3">
      <form
        className="flex flex-wrap items-end gap-3"
        aria-label={t("create")}
        onSubmit={(e) => {
          e.preventDefault();
          start(async () => {
            setError(null);
            setCopied(false);
            const r = await createApiKeyAction({ name, scopes: scopes as Scope[] });
            if ("error" in r)
              return setError(t(`error.${r.error === "forbidden" ? "forbidden" : "invalid"}`));
            setKey(r.key);
            setName("");
          });
        }}
      >
        <label className={labelCls}>
          {t("name")}
          <input
            className={`${inputCls} w-72`}
            value={name}
            maxLength={80}
            placeholder={t("namePlaceholder")}
            onChange={(e) => setName(e.target.value)}
            required
          />
        </label>
        <fieldset className="m-0 flex flex-wrap gap-3 border-0 p-0">
          <legend className="mb-1 text-[13px] font-medium">{t("scopes")}</legend>
          {SCOPES.map((s) => (
            <label key={s} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                className="size-4 accent-[var(--color-accent)]"
                checked={scopes.includes(s)}
                onChange={(e) =>
                  setScopes((prev) => (e.target.checked ? [...prev, s] : prev.filter((x) => x !== s)))
                }
              />
              {t(`scope.${s.replace(":", "_")}`)}
            </label>
          ))}
        </fieldset>
        <button
          type="submit"
          className={buttonCls}
          disabled={pending || name.trim().length < 2 || !scopes.length}
        >
          {t("create")}
        </button>
      </form>
      {error && (
        <p className="m-0 text-block" role="alert">
          {error}
        </p>
      )}
      {key && (
        <div
          className="flex flex-col gap-2 rounded-ctl bg-warn-bg p-3"
          role="status"
          data-testid="api-key-once"
        >
          <strong className="text-warn">{t("onceTitle")}</strong>
          <span className="text-sm">{t("onceHint")}</span>
          <div className="flex flex-wrap items-center gap-2">
            <code
              className="break-all rounded-md bg-surface px-2 py-1 font-mono text-[13px]"
              data-testid="api-key-value"
            >
              {key}
            </code>
            <button
              type="button"
              className={ghostButtonCls}
              onClick={() => navigator.clipboard?.writeText(key).then(() => setCopied(true))}
            >
              {copied ? t("copied") : t("copy")}
            </button>
            <button type="button" className={ghostButtonCls} onClick={() => setKey(null)}>
              {t("hide")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function RevokeApiKey({ id, name }: { id: string; name: string }) {
  const t = useTranslations("apiKeys");
  return (
    <ConfirmButton
      label={t("revoke")}
      confirmLabel={t("revokeConfirm")}
      cancelLabel={t("cancel")}
      prompt={t("revokePrompt", { name })}
      action={async () => {
        const r = await revokeApiKeyAction(id);
        if ("error" in r) window.alert(t("error.revoke"));
      }}
    />
  );
}

type TripReason = "hourly_burst" | "same_customer" | "shopify_failed";
type Trip = {
  at: string;
  when: string;
  reason: TripReason;
  orders: string[];
  limit: number | null;
  error: string | null;
};
type ValueRow = { key: number; currency: string; amount: string };

const intIn = (v: string, min: number, max: number) => {
  const n = Number(v);
  return v.trim() !== "" && Number.isInteger(n) && n >= min && n <= max;
};
const rowOk = (r: ValueRow) => {
  const n = Number(r.amount);
  return (
    /^[A-Z]{3}$/.test(r.currency) && r.amount.trim() !== "" && Number.isFinite(n) && n > 0 && n <= 10_000_000
  );
};

/**
 * „Автоматично анулиране от бота“: on / off, the daily cap and the circuit breaker's limits (OWNER changes it; others
 * only see it). A red banner while it is tripped; ticking „Включено“ + „Запази“ re-enables it.
 */
export function BotCancelSettingsForm(props: {
  owner: boolean;
  enabled: boolean;
  dailyCap: number;
  maxPerHour: number;
  maxPerCustomerDay: number;
  maxOrderValue: Record<string, number>;
  trip: Trip | null;
}) {
  const t = useTranslations("apiKeys.botCancel");
  const [enabled, setEnabled] = useState(props.enabled);
  const [cap, setCap] = useState(String(props.dailyCap));
  const [perHour, setPerHour] = useState(String(props.maxPerHour));
  const [perCustomer, setPerCustomer] = useState(String(props.maxPerCustomerDay));
  const [rows, setRows] = useState<ValueRow[]>(() =>
    Object.entries(props.maxOrderValue).map(([currency, amount], i) => ({
      key: i,
      currency,
      amount: String(amount),
    })),
  );
  const [nextKey, setNextKey] = useState(rows.length);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const currencies = rows.map((r) => r.currency);
  const rowsOk = rows.every(rowOk) && new Set(currencies).size === currencies.length && rows.length <= 50;
  const ok = intIn(cap, 1, 500) && intIn(perHour, 1, 500) && intIn(perCustomer, 1, 100) && rowsOk;
  const setRow = (key: number, patch: Partial<ValueRow>) =>
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const errorText = (code: string) =>
    t(code === "forbidden" ? "forbidden" : code === "tripped_meanwhile" ? "trippedMeanwhile" : "invalid");
  return (
    <form
      className="flex flex-col gap-3"
      aria-label={t("title")}
      data-testid="bot-cancel-settings"
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          setMsg(null);
          const r = await saveBotCancelSettingsAction({
            enabled,
            dailyCap: Number(cap),
            maxPerHour: Number(perHour),
            maxPerCustomerDay: Number(perCustomer),
            maxOrderValue: Object.fromEntries(rows.map((x) => [x.currency, Number(x.amount)])),
            seenTrippedAt: props.trip?.at ?? null,
          });
          setMsg("error" in r ? { ok: false, text: errorText(r.error) } : { ok: true, text: t("saved") });
        });
      }}
    >
      <h2 className="m-0 text-base font-semibold">{t("title")}</h2>
      <p className="m-0 text-sm text-muted">{t("intro")}</p>
      {props.trip && (
        <div
          className="flex flex-col gap-1 rounded-ctl border border-block bg-block-bg p-3 text-sm"
          role="alert"
          data-testid="bot-cancel-tripped"
        >
          <strong className="text-block">{t("tripped.title")}</strong>
          <span>
            {t(`tripped.reason.${props.trip.reason}`, { limit: props.trip.limit ?? "?" })} ·{" "}
            {t("tripped.when", { when: props.trip.when })}
          </span>
          {props.trip.orders.length > 0 && (
            <span>{t("tripped.orders", { orders: props.trip.orders.join(", ") })}</span>
          )}
          {props.trip.error && <span>{t("tripped.error", { error: props.trip.error })}</span>}
          <span className="text-muted">{t("tripped.hint")}</span>
        </div>
      )}
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="size-4 accent-[var(--color-accent)]"
          checked={enabled}
          disabled={!props.owner}
          onChange={(e) => setEnabled(e.target.checked)}
        />
        {t("enabled")}
      </label>
      <div className="flex flex-wrap gap-3">
        <label className={labelCls}>
          {t("dailyCap")}
          <input
            type="number"
            min={1}
            max={500}
            className={`${inputCls} w-32`}
            value={cap}
            disabled={!props.owner}
            onChange={(e) => setCap(e.target.value)}
          />
        </label>
        <label className={labelCls}>
          {t("maxPerHour")}
          <input
            type="number"
            min={1}
            max={500}
            className={`${inputCls} w-32`}
            value={perHour}
            disabled={!props.owner}
            onChange={(e) => setPerHour(e.target.value)}
          />
        </label>
        <label className={labelCls}>
          {t("maxPerCustomerDay")}
          <input
            type="number"
            min={1}
            max={100}
            className={`${inputCls} w-32`}
            value={perCustomer}
            disabled={!props.owner}
            onChange={(e) => setPerCustomer(e.target.value)}
          />
        </label>
      </div>
      <p className="m-0 text-sm text-muted">{t("breakerHint")}</p>
      <fieldset className="m-0 flex flex-col gap-2 border-0 p-0" data-testid="bot-cancel-values">
        <legend className="mb-1 text-[13px] font-medium">{t("maxOrderValue")}</legend>
        <p className="m-0 text-sm text-muted">{t("maxOrderValueHint")}</p>
        {rows.length === 0 && <p className="m-0 text-sm text-muted">{t("noValueLimits")}</p>}
        {rows.map((r) => (
          <div key={r.key} className="flex flex-wrap items-end gap-2">
            <label className={labelCls}>
              {t("currency")}
              <input
                className={`${inputCls} w-24 uppercase`}
                value={r.currency}
                maxLength={3}
                placeholder="EUR"
                disabled={!props.owner}
                aria-invalid={!/^[A-Z]{3}$/.test(r.currency)}
                onChange={(e) => setRow(r.key, { currency: e.target.value.trim().toUpperCase() })}
              />
            </label>
            <label className={labelCls}>
              {t("amount")}
              <input
                type="number"
                min={0.01}
                step="0.01"
                className={`${inputCls} w-32`}
                value={r.amount}
                disabled={!props.owner}
                onChange={(e) => setRow(r.key, { amount: e.target.value })}
              />
            </label>
            {props.owner && (
              <button
                type="button"
                className={ghostButtonCls}
                onClick={() => setRows((prev) => prev.filter((x) => x.key !== r.key))}
              >
                {t("removeCurrency")}
              </button>
            )}
          </div>
        ))}
        {props.owner && (
          <div>
            <button
              type="button"
              className={ghostButtonCls}
              disabled={rows.length >= 50}
              onClick={() => {
                setRows((prev) => [...prev, { key: nextKey, currency: "", amount: "" }]);
                setNextKey((k) => k + 1);
              }}
            >
              {t("addCurrency")}
            </button>
          </div>
        )}
        {!rowsOk && <p className="m-0 text-sm text-block">{t("valueInvalid")}</p>}
      </fieldset>
      {props.owner ? (
        <div>
          <button type="submit" className={buttonCls} disabled={pending || !ok}>
            {t("save")}
          </button>
        </div>
      ) : (
        <p className="m-0 text-sm text-muted">{t("ownerOnly")}</p>
      )}
      {msg && (
        <p className={`m-0 text-sm ${msg.ok ? "" : "text-block"}`} role={msg.ok ? "status" : "alert"}>
          {msg.text}
        </p>
      )}
    </form>
  );
}
