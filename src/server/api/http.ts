import { clientIp } from "@/lib/client-ip";
import { logger } from "@/lib/logger";
import { systemDb } from "@/server/db/client";
import { scrubText } from "@/lib/scrub";
import {
  API_RATE_PER_MINUTE,
  authenticateApiKey,
  hashApiKey,
  keyFromHeaders,
  takeRateSlot,
  type ApiCaller,
  type ApiScope,
} from "./keys";

/** JSON with the API's fixed headers (UTF-8, never cached). */
export function apiJson(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
  });
}

export const apiError = (
  status: number,
  error: string,
  message: string,
  headers: Record<string, string> = {},
) => apiJson({ error, message }, status, headers);

/** Failed logins per client IP per minute before 429 (no key = no per-key limit; the public internet can call). */
export const API_FAILED_AUTH_PER_MINUTE = 30;
const FAILED_IPS_MAX = 10_000;
const failedByIp = new Map<string, number[]>();

/** The client's IP as the CRM's login reads it (counted from the right: the entry Render's proxy appended). */
const ipOf = (h: Headers) => clientIp((n) => h.get(n)) ?? "unknown";

/** Failures of the last minute from this IP (an empty entry is dropped: no growth from good requests). */
function failedRecently(ip: string, now: number) {
  const hits = (failedByIp.get(ip) ?? []).filter((t) => t > now - 60_000);
  if (hits.length) failedByIp.set(ip, hits);
  else failedByIp.delete(ip);
  return hits;
}

function recordFailure(ip: string, now: number) {
  const hits = failedRecently(ip, now);
  hits.push(now);
  failedByIp.set(ip, hits);
  // Bounded memory: the oldest IPs are forgotten first.
  while (failedByIp.size > FAILED_IPS_MAX) failedByIp.delete(failedByIp.keys().next().value!);
}

/**
 * The hashes of the live keys (a tiny table), refreshed every 30 s: a blocked address (e.g. a shared n8n Cloud one)
 * still lets a valid key through — also right after a deploy — while any other key gets 429 without a lookup.
 * Only skips the address block: every request still checks its key in the database.
 */
let liveHashes: { at: number; set: Promise<Set<string>> } | null = null;
async function isLiveKeyHash(hash: string, now: number) {
  // One refresh at a time: concurrent callers wait on the same query.
  if (!liveHashes || now - liveHashes.at > 30_000)
    liveHashes = {
      at: now,
      set: systemDb()
        .apiKey.findMany({ where: { revokedAt: null }, select: { keyHash: true }, take: 5_000 })
        .then((rows) => new Set(rows.map((r) => r.keyHash)))
        .catch((err: unknown) => {
          liveHashes = null; // retried by the next request
          throw err;
        }),
    };
  return (await liveHashes.set).has(hash);
}

/** Tests only. */
export function resetFailedAuth() {
  failedByIp.clear();
  liveHashes = null;
}

/**
 * Every /api/v1 request: too many failed logins from this IP (429, before any DB read), a live key (401), the key's
 * scope (403), the per-key limit (429), then the handler. Nothing of the key or the body is logged; any failure inside
 * (the key lookup included) is a JSON 500 without details.
 */
export async function withApiKey(
  req: Request,
  scope: ApiScope,
  handler: (caller: ApiCaller) => Promise<Response>,
) {
  const now = Date.now();
  const ip = ipOf(req.headers);
  const presented = keyFromHeaders(req.headers);
  let caller: ApiCaller | null = null;
  try {
    if (failedRecently(ip, now).length >= API_FAILED_AUTH_PER_MINUTE) {
      const live = presented ? await isLiveKeyHash(hashApiKey(presented), now) : false;
      if (!live)
        return apiError(429, "rate_limited", "Too many requests with a wrong key; try again in a minute.", {
          "retry-after": "60",
        });
    }
    caller = await authenticateApiKey(presented);
    if (!caller) {
      recordFailure(ip, now);
      return apiError(401, "unauthorized", "Missing, unknown or revoked API key.", {
        "www-authenticate": 'Bearer realm="fulfillment-crm"',
      });
    }
    if (!caller.scopes.includes(scope)) return apiError(403, "forbidden", `This key may not use ${scope}.`);
    const slot = takeRateSlot(caller.keyId, now);
    if (!slot.ok)
      return apiError(429, "rate_limited", `More than ${API_RATE_PER_MINUTE} requests per minute.`, {
        "retry-after": String(slot.retryAfter),
        "x-ratelimit-limit": String(API_RATE_PER_MINUTE),
        "x-ratelimit-remaining": "0",
      });
    const res = await handler(caller);
    res.headers.set("x-ratelimit-limit", String(API_RATE_PER_MINUTE));
    res.headers.set("x-ratelimit-remaining", String(slot.remaining));
    return res;
  } catch (err) {
    logger.error(
      {
        keyId: caller?.keyId ?? null,
        path: new URL(req.url).pathname,
        err: scrubText(String((err as Error)?.message ?? err), 300),
      },
      "api v1 request failed",
    );
    return apiError(500, "internal", "Something went wrong; try again.");
  }
}

/** The JSON body, read up to `maxBytes` (counted while reading — a chunked body has no Content-Length). */
export async function readJsonCapped(
  req: Request,
  maxBytes: number,
): Promise<unknown | "too_large" | "invalid"> {
  if (Number(req.headers.get("content-length") ?? 0) > maxBytes) return "too_large";
  if (!req.body) return "invalid";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return "too_large";
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return "invalid";
  }
}
