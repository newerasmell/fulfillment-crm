import { z } from "zod";

type Env = Record<string, string | undefined>;

/**
 * The support inbox (a separate app over Gorgias, owner decision 2026-12-21). Configured by ONE optional env var,
 * `INBOX_BASE_URL` (e.g. https://inbox.example.com — the real host lives only in Render's environment, never in git).
 * Unset or invalid: no inbox link anywhere, and POST /api/v1/requests accepts only `inbox_url: null`. It must point
 * only at the owner-controlled inbox: order numbers go there in the link.
 */

/** Spaces, backslashes and control characters: never part of a link we store or render. */
// eslint-disable-next-line no-control-regex -- control characters are exactly what this rejects
const UNSAFE_URL_CHARS = /[\s\\\u0000-\u001f\u007f]/;

const InboxBaseUrl = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .transform((v, ctx) => {
    let u: URL;
    try {
      u = new URL(v);
    } catch {
      ctx.addIssue({ code: "custom", message: "not a URL" });
      return z.NEVER;
    }
    const ok =
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      !UNSAFE_URL_CHARS.test(v) &&
      u.hostname.includes(".");
    if (!ok) {
      ctx.addIssue({ code: "custom", message: "an https URL without user, query or fragment" });
      return z.NEVER;
    }
    // Origin plus an optional path prefix, without the trailing slash.
    return `${u.origin}${u.pathname}`.replace(/\/+$/, "");
  });

/** The inbox's base URL from the environment, or null (unset or not a plain https URL). */
export function inboxBaseUrl(env: Env = process.env): string | null {
  const raw = env.INBOX_BASE_URL;
  if (!raw?.trim()) return null;
  const r = InboxBaseUrl.safeParse(raw);
  return r.success ? r.data : null;
}

/** The inbox host (for checking `inbox_url`), or null when no inbox is configured. */
export function inboxHost(env: Env = process.env): string | null {
  const base = inboxBaseUrl(env);
  return base ? new URL(base).host : null;
}

/**
 * „Разговор в inbox“: `${INBOX_BASE_URL}/go/order/<number without #>` — the inbox finds the customer's conversation
 * for the order. Null when no inbox is configured or the number is empty.
 */
export function inboxOrderUrl(orderNumber: string, env: Env = process.env): string | null {
  const base = inboxBaseUrl(env);
  const n = orderNumber.trim().replace(/^#+/, "");
  // "." / ".." would walk out of /go/order/ (encodeURIComponent keeps dots).
  if (!base || !n || /^\.+$/.test(n)) return null;
  return `${base}/go/order/${encodeURIComponent(n)}`;
}

/**
 * A link INTO the inbox (POST /api/v1/requests `inbox_url`): https, the configured inbox host exactly (port
 * included), no user / password, no spaces, backslashes or control characters. Returns the normalised URL, or
 * null when it is not acceptable (also whenever no inbox is configured).
 */
export function validInboxUrl(v: string, env: Env = process.env): string | null {
  const host = inboxHost(env);
  if (!host || UNSAFE_URL_CHARS.test(v)) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.host !== host) return null;
  return u.href;
}
