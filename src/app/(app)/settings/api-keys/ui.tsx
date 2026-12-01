"use client";

import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { createApiKeyAction, revokeApiKeyAction } from "@/app/actions/api-keys";
import { ConfirmButton } from "@/components/ui/ConfirmButton";
import { buttonCls, ghostButtonCls, inputCls, labelCls } from "@/components/ui/form";

const SCOPES = ["stock:read", "orders:read"] as const;

/** A new key: shown ONCE here (to paste into the tool's secure field), never again. */
export function CreateApiKeyForm() {
  const t = useTranslations("apiKeys");
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>([...SCOPES]);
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
            const r = await createApiKeyAction({ name, scopes: scopes as (typeof SCOPES)[number][] });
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
          className="flex flex-col gap-2 rounded-[10px] bg-warn-bg p-3"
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
