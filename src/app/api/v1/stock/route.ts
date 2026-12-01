import { z } from "zod";
import { apiError, apiJson, withApiKey } from "@/server/api/http";
import { matchSkus, productIdsByBarcode, productIdsByText, stockFor } from "@/server/api/stock";

// Read-only stock for the support bot (docs/api/README.md). Exactly one of sku / barcode / q.
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const Query = z.object({
  sku: z.string().trim().min(1).max(100).optional(),
  barcode: z.string().trim().min(1).max(60).optional(),
  q: z.string().trim().min(2).max(100).optional(),
});

export function GET(req: Request) {
  return withApiKey(req, "stock:read", async ({ accountId }) => {
    const sp = new URL(req.url).searchParams;
    const parsed = Query.safeParse({
      sku: sp.get("sku") ?? undefined,
      barcode: sp.get("barcode") ?? undefined,
      q: sp.get("q") ?? undefined,
    });
    const given = parsed.success ? Object.values(parsed.data).filter(Boolean).length : 0;
    if (!parsed.success || given !== 1)
      return apiError(400, "bad_request", "Give exactly one of: sku, barcode, q (q: at least 2 characters).");
    const { sku, barcode, q } = parsed.data;
    const ids = sku
      ? ((await matchSkus(accountId, [sku])).get(sku) ?? []).map((p) => p.id)
      : barcode
        ? (await productIdsByBarcode(accountId, barcode)).map((p) => p.id)
        : (await productIdsByText(accountId, q!)).map((p) => p.id);
    const items = await stockFor(accountId, ids);
    if (!items.length) return apiError(404, "not_found", "No product matches.");
    return apiJson({ items });
  });
}
