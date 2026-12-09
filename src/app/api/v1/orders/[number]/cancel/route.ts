import { apiError, apiJson, readJsonCapped, withApiKey } from "@/server/api/http";
import { BotCancelInput, botCancelOrder, successBody } from "@/server/api/bot-cancel";
import { orderStatus } from "@/server/api/orders";

// The support bot's auto-cancel of a not-yet-approved order (owner decision 2026-12-08; docs/api/README.md).
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY = 4_096;

export async function POST(req: Request, { params }: { params: Promise<{ number: string }> }) {
  const { number } = await params; // already decoded by Next.js
  return withApiKey(req, "orders:cancel", async (caller) => {
    const body = await readJsonCapped(req, MAX_BODY);
    if (body === "too_large")
      return apiError(400, "bad_request", `The body is larger than ${MAX_BODY} bytes.`);
    const input = BotCancelInput.safeParse(body === "invalid" ? null : body);
    if (!input.success)
      return apiError(
        400,
        "bad_request",
        "JSON body: email (the order's e-mail), ticket_url (https URL on *.gorgias.com, up to 300 characters), " +
          "reason (optional, up to 200 characters).",
      );
    const r = await botCancelOrder(caller, number, input.data);
    switch (r.kind) {
      case "not_found":
        return apiError(404, "not_found", "No order with this number and e-mail.");
      case "disabled":
        return apiError(
          409,
          "auto_cancel_disabled",
          "Auto-cancel is turned off in the CRM; nothing changed.",
        );
      case "tripped":
        return apiJson(
          {
            error: "auto_cancel_tripped",
            reason: r.reason,
            message:
              "Auto-cancel turned itself off (circuit breaker) until the owner checks and re-enables it in the CRM; " +
              "nothing changed — notify a person.",
          },
          409,
        );
      case "cap_reached":
        return apiError(
          429,
          "daily_cap_reached",
          `The daily limit of ${r.cap} bot cancellations is reached; nothing changed.`,
        );
      case "refused": {
        // The exact order refused (never re-resolved by number); none for "ambiguous".
        const status = r.orderId
          ? await orderStatus(caller.accountId, number, { email: input.data.email, orderId: r.orderId })
          : null;
        return apiJson(
          {
            error: "not_auto_cancellable",
            reason: r.reason,
            message: "The CRM did not cancel this order; a person must look at it.",
            cancel: status?.cancel ?? null,
            telegram_note: r.telegramNote,
          },
          409,
        );
      }
      case "cancelled":
        return apiJson(successBody(r), 202);
      case "repeat":
        return apiJson(successBody(r), 200);
    }
  });
}
