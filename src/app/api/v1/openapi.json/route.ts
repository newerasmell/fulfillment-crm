import { openApiDocument } from "@/server/api/openapi";

// The API description (public: no data, no secrets).
export const dynamic = "force-dynamic";

export function GET(req: Request) {
  const url = new URL(req.url);
  const proto = req.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "");
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? url.host;
  return Response.json(openApiDocument(`${proto}://${host}`), {
    // The host comes from the request: never stored by a shared cache.
    headers: { "cache-control": "no-store" },
  });
}
