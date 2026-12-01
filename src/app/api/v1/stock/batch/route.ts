import { z } from "zod";
import { apiError, apiJson, withApiKey } from "@/server/api/http";
import { matchSkus, STOCK_BATCH_MAX, stockFor } from "@/server/api/stock";
import { readJsonCapped } from "@/server/api/http";

// Up to 50 SKUs at once (docs/api/README.md). Each requested SKU gets its own entry (found or not).
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const Body = z.object({
  skus: z.array(z.string().trim().min(1).max(100)).min(1).max(STOCK_BATCH_MAX),
});

export function POST(req: Request) {
  return withApiKey(req, "stock:read", async ({ accountId }) => {
    // At most 16 KB, counted while reading (a chunked body has no Content-Length).
    const raw = await readJsonCapped(req, 16_384);
    if (raw === "too_large") return apiError(413, "too_large", "The body may be at most 16 KB.");
    if (raw === "invalid") return apiError(400, "bad_request", 'Send JSON: {"skus": ["...", "..."]}.');
    const parsed = Body.safeParse(raw);
    if (!parsed.success)
      return apiError(400, "bad_request", `"skus": 1 to ${STOCK_BATCH_MAX} SKUs, each up to 100 characters.`);
    const skus = [...new Set(parsed.data.skus)];
    // Each SKU matched exactly as GET /stock?sku= does, all of them in one read.
    const matched = await matchSkus(accountId, skus);
    const all = await stockFor(
      accountId,
      [...matched.values()].flat().map((m) => m.id),
    );
    const bySku = new Map(all.map((s) => [s.sku, s]));
    const items = skus.map((requested) => {
      const products = (matched.get(requested) ?? []).map((m) => bySku.get(m.sku)).filter((x) => !!x);
      return { requested, found: products.length > 0, items: products };
    });
    return apiJson({ items });
  });
}
