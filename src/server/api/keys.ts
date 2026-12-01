import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { DomainError } from "@/server/accounts";
import { recordAudit } from "@/server/audit";
import { assertCan } from "@/server/auth/rbac";
import { accountDb, systemDb } from "@/server/db/client";
import type { ScopedActor } from "@/server/stores";

/**
 * Read-only API keys (owner request 2026-12-01: the support bot in Gorgias / n8n reads stock and order status).
 *  - A key is 32 random bytes; only its SHA-256 is stored (a key is never shown again after creation, never logged).
 *  - Each key reads ONLY: "stock:read" (GET /api/v1/stock…), "orders:read" (GET /api/v1/orders/…). Nothing writes.
 *  - Revoked at once by an OWNER / ADMIN; revoked keys stay listed as history. Creation and revocation are audited.
 */
export const API_SCOPES = ["stock:read", "orders:read"] as const;
export type ApiScope = (typeof API_SCOPES)[number];
const KEY_PREFIX = "crm_ro_";

export const hashApiKey = (key: string) => createHash("sha256").update(key, "utf8").digest("hex");

export const CreateApiKeyInput = z.object({
  name: z.string().trim().min(2).max(80),
  scopes: z.array(z.enum(API_SCOPES)).min(1).max(API_SCOPES.length),
});

/** Creates a key; the plain key is returned ONCE (to show the person), never stored. */
export async function createApiKey(actor: ScopedActor, raw: z.input<typeof CreateApiKeyInput>) {
  assertCan(actor.role, "credentials.write");
  const input = CreateApiKeyInput.parse(raw);
  const key = `${KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  const row = await accountDb(actor.accountId).apiKey.create({
    data: {
      accountId: actor.accountId,
      name: input.name,
      prefix: key.slice(0, KEY_PREFIX.length + 6),
      keyHash: hashApiKey(key),
      scopes: [...new Set(input.scopes)],
      createdById: actor.userId,
    },
    select: { id: true, prefix: true },
  });
  await recordAudit({
    accountId: actor.accountId,
    userId: actor.userId,
    action: "api_key.create",
    entityType: "ApiKey",
    entityId: row.id,
    after: { name: input.name, prefix: row.prefix, scopes: input.scopes },
    ip: actor.ip,
    userAgent: actor.userAgent,
  });
  return { id: row.id, key };
}

export async function listApiKeys(actor: ScopedActor) {
  assertCan(actor.role, "credentials.write");
  return accountDb(actor.accountId).apiKey.findMany({
    orderBy: [{ revokedAt: { sort: "desc", nulls: "first" } }, { createdAt: "desc" }],
    select: {
      id: true,
      name: true,
      prefix: true,
      scopes: true,
      createdAt: true,
      lastUsedAt: true,
      revokedAt: true,
    },
  });
}

/** Revokes a key at once (the next request with it gets 401). */
export async function revokeApiKey(actor: ScopedActor, id: string) {
  assertCan(actor.role, "credentials.write");
  const r = await accountDb(actor.accountId).apiKey.updateMany({
    where: { id, accountId: actor.accountId, revokedAt: null },
    data: { revokedAt: new Date(), revokedById: actor.userId },
  });
  if (!r.count) throw new DomainError("not_found");
  await recordAudit({
    accountId: actor.accountId,
    userId: actor.userId,
    action: "api_key.revoke",
    entityType: "ApiKey",
    entityId: id,
    ip: actor.ip,
    userAgent: actor.userAgent,
  });
}

export interface ApiCaller {
  keyId: string;
  accountId: string;
  scopes: string[];
}

/** The key from "Authorization: Bearer <key>" or "X-API-Key: <key>" (nothing else is read). */
export function keyFromHeaders(h: Headers): string | null {
  const auth = h.get("authorization");
  const bearer = auth && /^Bearer\s+(\S+)$/i.exec(auth.trim())?.[1];
  const key = (bearer || h.get("x-api-key") || "").trim();
  return key.startsWith(KEY_PREFIX) && key.length <= 128 ? key : null;
}

/** A live key's caller, or null (unknown or revoked: 401). Looked up by its hash only. */
export async function authenticateApiKey(
  key: string | null,
  now: Date = new Date(),
): Promise<ApiCaller | null> {
  if (!key) return null;
  const row = await systemDb().apiKey.findUnique({
    where: { keyHash: hashApiKey(key) },
    select: { id: true, accountId: true, scopes: true, revokedAt: true, lastUsedAt: true },
  });
  if (!row || row.revokedAt) return null;
  // "Last used" at most once a minute (no write per request).
  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > 60_000)
    void systemDb()
      .apiKey.update({ where: { id: row.id }, data: { lastUsedAt: now } })
      .catch(() => undefined);
  return { keyId: row.id, accountId: row.accountId, scopes: row.scopes };
}

/** Requests per key per minute (the bot needs ≥ 60). One web instance: counted in memory, a sliding minute. */
export const API_RATE_PER_MINUTE = 120;
const windows = new Map<string, number[]>();

/** Records a request; returns how many are left, or the seconds to wait when over the limit. */
export function takeRateSlot(keyId: string, now: number = Date.now()) {
  const since = now - 60_000;
  const hits = (windows.get(keyId) ?? []).filter((t) => t > since);
  if (hits.length >= API_RATE_PER_MINUTE) {
    windows.set(keyId, hits);
    return { ok: false as const, retryAfter: Math.max(1, Math.ceil((hits[0]! + 60_000 - now) / 1000)) };
  }
  hits.push(now);
  windows.set(keyId, hits);
  return { ok: true as const, remaining: API_RATE_PER_MINUTE - hits.length };
}

/** Tests only. */
export function resetRateLimits() {
  windows.clear();
}
