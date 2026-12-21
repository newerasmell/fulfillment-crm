import { apiError, apiJson, readJsonCapped, withApiKey } from "@/server/api/http";
import { REQUESTS_PER_HOUR, takeRequestsHourSlot } from "@/server/api/keys";
import { badLinkOf, createInboxRequest, InboxRequestInput } from "@/server/api/requests";

// The support inbox files a replacement / return request as a CRM task (owner decision 2026-12-21;
// docs/api/README.md). Nothing is sent to a warehouse or Shopify.
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY = 8_192;

export async function POST(req: Request) {
  return withApiKey(req, "requests:write", async (caller) => {
    const hour = takeRequestsHourSlot(caller.keyId);
    if (!hour.ok)
      return apiError(
        429,
        "rate_limited",
        `More than ${REQUESTS_PER_HOUR} requests per hour on this endpoint.`,
        {
          "retry-after": String(hour.retryAfter),
        },
      );
    const body = await readJsonCapped(req, MAX_BODY);
    if (body === "too_large")
      return apiError(400, "bad_request", `The body is larger than ${MAX_BODY} bytes.`);
    const input = InboxRequestInput.safeParse(body === "invalid" ? null : body);
    if (!input.success)
      return apiError(
        400,
        "bad_request",
        "JSON body (no other fields): order_number, email (string or null), kind (replacement | return), " +
          "reason (1–1000 characters), ticket_url, inbox_url, agent (≤ 100) — each string or null.",
      );
    const bad = badLinkOf(input.data);
    if (bad === "ticket_url")
      return apiError(400, "bad_request", "ticket_url: an https URL on a *.gorgias.com host, or null.");
    if (bad === "inbox_url")
      return apiError(400, "bad_request", "inbox_url: an https URL on the configured inbox host, or null.");
    const r = await createInboxRequest(caller, input.data);
    switch (r.kind) {
      case "not_found":
        return apiError(404, "not_found", "No order with this number and e-mail.");
      case "duplicate":
        return apiJson(
          {
            error: "duplicate",
            message: "An open request of this kind already exists for this order.",
            id: r.id,
            url: r.url,
          },
          409,
        );
      case "created":
        return apiJson({ id: r.id, url: r.url, status: "pending_review" }, 201);
    }
  });
}
