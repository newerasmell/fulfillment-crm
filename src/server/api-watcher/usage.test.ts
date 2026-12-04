import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as Eu from "@/integrations/eushipments/schemas";
import * as Joy from "@/integrations/fhb-joy/schemas";
import * as V3 from "@/integrations/fhb-v3/schemas";
import { normaliseDocument } from "./normalise";
import { SPEC_SOURCES } from "./sources";
import { ENDPOINT_USAGE, usedEndpoint } from "./usage";

const CLIENTS = {
  FHB_V3: "src/integrations/fhb-v3/client.ts",
  FHB_JOY: "src/integrations/fhb-joy/client.ts",
  EUSHIPMENTS: "src/integrations/eushipments/client.ts",
} as const;

const SCHEMAS = { FHB_V3: V3, FHB_JOY: Joy, EUSHIPMENTS: Eu } as const;
const CALL = /this\.(request|read|write)\(/g;
const METHOD_PATH = /"(GET|POST|PUT|DELETE|PATCH)",\s*[`"]([^`"]+)[`"]/;
const norm = (p: string) => p.split("?")[0]!.replace(/\$\{[^}]+\}/g, "{}");

/** Every call site in a client: `this.request|read|write(` up to the next one, with its method, path and schema. */
function clientCalls(file: string, vendor: keyof typeof SCHEMAS) {
  const text = readFileSync(path.join(process.cwd(), file), "utf8");
  const starts = [...text.matchAll(CALL)].map((m) => m.index!);
  return starts.map((start, i) => {
    const chunk = text.slice(start, starts[i + 1] ?? start + 600);
    const mp = METHOD_PATH.exec(chunk);
    const exports = SCHEMAS[vendor] as Record<string, unknown>;
    // FHB / Joy pass `schema: X`; euShipments passes the response schema as an argument (a *Response / CodInfo).
    const named =
      /schema:\s*(\w+)/.exec(chunk)?.[1] ??
      [...chunk.matchAll(/\b([A-Z]\w+)\b/g)]
        .map((m) => m[1]!)
        .find((n) => n in exports && !n.endsWith("Body"));
    return {
      call: mp ? `${mp[1]} ${norm(mp[2]!)}` : `?? ${chunk.slice(0, 80)}`,
      schema: named ? exports[named] : undefined,
      nullable: /\.nullable\(\)/.test(chunk.split(")")[0] ?? "") || /CodInfo\.nullable\(\)/.test(chunk),
    };
  });
}

function walk(dir: string, out: string[] = []) {
  for (const f of readdirSync(dir)) {
    const p = path.join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts") && !p.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

describe("endpoint usage map", () => {
  it("lists every call the adapter clients make, with the schema each one parses (a new call must be added)", () => {
    for (const [vendor, file] of Object.entries(CLIENTS) as [keyof typeof CLIENTS, string][]) {
      const listed = ENDPOINT_USAGE[vendor].endpoints;
      const calls = clientCalls(file, vendor);
      expect(calls.length, vendor).toBeGreaterThanOrEqual(listed.length - 1);
      for (const c of calls) {
        const use = listed.filter((e) => `${e.method} ${e.path}` === c.call);
        expect(use.length, `${vendor}: ${c.call} is not in usage.ts`).toBeGreaterThan(0);
        // The response schema in usage.ts is the one the client parses (wrapped .nullable() aside).
        if (c.schema && !c.nullable)
          expect(
            use.some((e) => e.response === c.schema),
            `${vendor}: ${c.call} parses another schema than usage.ts says`,
          ).toBe(true);
      }
    }
  });

  it("calls made outside the clients (client.request) are listed too", () => {
    const all = new Set(
      Object.values(ENDPOINT_USAGE).flatMap((u) => u.endpoints.map((e) => `${e.method} ${e.path}`)),
    );
    const clientFiles = new Set(Object.values(CLIENTS).map((f) => path.join(process.cwd(), f)));
    for (const file of walk(path.join(process.cwd(), "src"))) {
      if (clientFiles.has(file) || file.includes(`${path.sep}generated${path.sep}`)) continue;
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/\.request\(\s*"(GET|POST|PUT|DELETE|PATCH)",\s*[`"]([^`"]+)[`"]/g))
        expect(all, `${path.relative(process.cwd(), file)}: ${m[1]} ${m[2]}`).toContain(
          `${m[1]} ${norm(m[2]!)}`,
        );
    }
  });

  it("every listed endpoint exists in the committed vendor spec (catches typos)", () => {
    // Called but not in the published collection (euShipments support gave it to us).
    const undocumented = new Set(["EUSHIPMENTS DELETE /orders/{}"]);
    for (const source of SPEC_SOURCES) {
      const doc = JSON.parse(readFileSync(path.join(process.cwd(), source.rawFile), "utf8"));
      const keys = Object.keys(normaliseDocument(source.format, doc).spec.endpoints);
      for (const e of ENDPOINT_USAGE[source.vendor].endpoints) {
        const id = `${source.vendor} ${e.method} ${e.path}`;
        if (undocumented.has(id)) continue;
        expect(
          keys.some((k) => usedEndpoint(source.vendor, k) === e),
          id,
        ).toBe(true);
      }
    }
  });
});
