import { z } from "zod";
import { apiError, apiJson, withApiKey } from "@/server/api/http";
import { orderStatus } from "@/server/api/orders";

// Order status by its Shopify number (docs/api/README.md). No customer data. Optional check: email or zip.
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const Check = z.object({
  email: z.string().trim().max(200).optional(),
  zip: z.string().trim().max(20).optional(),
});

export async function GET(req: Request, { params }: { params: Promise<{ number: string }> }) {
  const { number } = await params; // already decoded by Next.js
  return withApiKey(req, "orders:read", async ({ accountId }) => {
    const sp = new URL(req.url).searchParams;
    const check = Check.safeParse({ email: sp.get("email") ?? undefined, zip: sp.get("zip") ?? undefined });
    if (!check.success) return apiError(400, "bad_request", "email: up to 200 characters, zip: up to 20.");
    const order = await orderStatus(accountId, number, check.data);
    if (!order) return apiError(404, "not_found", "No order with this number.");
    return apiJson(order);
  });
}
