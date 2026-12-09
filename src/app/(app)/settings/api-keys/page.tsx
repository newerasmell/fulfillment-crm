import { getFormatter, getTranslations } from "next-intl/server";
import { Card, PageHeader } from "@/components/ui/PageHeader";
import { tdCls, thCls } from "@/components/ui/form";
import { getBotCancelSettings } from "@/server/api/bot-cancel";
import { listApiKeys } from "@/server/api/keys";
import { can } from "@/server/auth/rbac";
import { actorFrom, requireAccountContext } from "@/server/auth/session";
import { BotCancelSettingsForm, CreateApiKeyForm, RevokeApiKey } from "./ui";

/**
 * „API ключове“: keys for outside tools (the support bot), created and revoked here (owner 2026-12-01), and the bot's
 * auto-cancel switch + daily cap (owner decision 2026-12-08; only an OWNER changes it or creates a cancel key) and its
 * circuit breaker (owner decision 2026-12-09: limits, and a red banner while it is tripped).
 */
export default async function ApiKeysPage() {
  const ctx = await requireAccountContext("credentials.write");
  const t = await getTranslations("apiKeys");
  const format = await getFormatter();
  const keys = await listApiKeys(actorFrom(ctx));
  const owner = can(ctx.role, "api.writeKeys");
  const bot = await getBotCancelSettings(ctx.accountId);
  const when = (d: Date | null) => (d ? format.dateTime(d, { dateStyle: "short", timeStyle: "short" }) : "—");
  return (
    <>
      <PageHeader title={t("title")} subtitle={t("intro")} />
      <Card>
        <CreateApiKeyForm owner={owner} />
      </Card>
      <Card>
        <BotCancelSettingsForm
          owner={owner}
          enabled={bot.enabled}
          dailyCap={bot.dailyCap}
          maxPerHour={bot.maxPerHour}
          maxPerCustomerDay={bot.maxPerCustomerDay}
          maxOrderValue={bot.maxOrderValue}
          trip={
            bot.trippedAt && bot.trippedReason
              ? {
                  at: bot.trippedAt,
                  when: when(new Date(bot.trippedAt)),
                  reason: bot.trippedReason,
                  orders: bot.trippedDetail?.orders ?? [],
                  limit: bot.trippedDetail?.limit ?? null,
                  error: bot.trippedDetail?.error ?? null,
                }
              : null
          }
        />
      </Card>
      <Card>
        <p className="m-0 mb-3 text-sm text-muted">
          {t("docs")}{" "}
          <a className="text-accent underline" href="/api/v1/openapi.json" target="_blank" rel="noreferrer">
            /api/v1/openapi.json
          </a>
        </p>
        {keys.length === 0 ? (
          <p className="m-0 text-muted">{t("empty")}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm" data-testid="api-keys">
              <thead>
                <tr>
                  <th className={thCls}>{t("name")}</th>
                  <th className={thCls}>{t("key")}</th>
                  <th className={thCls}>{t("scopes")}</th>
                  <th className={thCls}>{t("created")}</th>
                  <th className={thCls}>{t("lastUsed")}</th>
                  <th className={thCls} />
                </tr>
              </thead>
              <tbody>
                {keys.map((k) => (
                  <tr key={k.id} data-testid="api-key-row" className={k.revokedAt ? "text-muted" : ""}>
                    <td className={tdCls}>{k.name}</td>
                    <td className={`${tdCls} font-mono text-[13px]`}>{k.prefix}…</td>
                    <td className={tdCls}>
                      {k.scopes.map((s) => t(`scope.${s.replace(":", "_")}`)).join(", ")}
                    </td>
                    <td className={tdCls}>{when(k.createdAt)}</td>
                    <td className={tdCls}>{when(k.lastUsedAt)}</td>
                    <td className={tdCls}>
                      {k.revokedAt ? (
                        <span className="rounded-full bg-hover px-2 py-0.5 text-xs">
                          {t("revokedAt", { when: when(k.revokedAt) })}
                        </span>
                      ) : (
                        <RevokeApiKey id={k.id} name={k.name} />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
