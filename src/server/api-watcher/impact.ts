import type { z } from "zod";
import type { SpecChange } from "./diff";
import type { SpecVendor } from "./sources";
import { PREFIX_MISMATCH, usedEndpoint, type EndpointUse } from "./usage";

/**
 * Does a "breaking" spec change actually affect us (owner 2026-12-04)? The diff classifies changes from what the
 * documentation says; this checks them against what our code calls and parses. Fail-safe: whatever cannot be
 * decided affects us.
 *  - endpoint we never call → no effect;
 *  - an error response body, or an error status our code does not branch on → no effect (errors are handled by
 *    status, error bodies are parsed leniently);
 *  - a 2xx response field our Zod schema does not read → no effect;
 *  - a 2xx response field we read whose documented TYPE changed (e.g. may now be null): the new type is tried
 *    against our schema — accepted (TypeScript already makes the code handle it) → no effect;
 *  - everything else affects us: what we SEND, a removed / deprecated endpoint we call, a field we read that was
 *    removed / became optional / gained an enum value, a status our code branches on (2xx, 400, 404, 409).
 * Only changes that affect us drop connections to DRY_RUN; the rest still raise an alert for a person to read.
 */

export type ToleratedReason = "not_used" | "error_response" | "not_read" | "schema_accepts";

export interface Impact {
  blocking: SpecChange[];
  tolerated: { change: SpecChange; reason: ToleratedReason }[];
}

export function assessImpact(vendor: SpecVendor, changes: readonly SpecChange[]): Impact {
  const impact: Impact = { blocking: [], tolerated: [] };
  for (const change of changes) {
    if (change.severity !== "breaking") continue;
    let reason: ToleratedReason | null;
    try {
      reason = toleratedReason(vendor, change);
    } catch {
      reason = null; // cannot decide → affects us
    }
    if (reason) impact.tolerated.push({ change, reason });
    else impact.blocking.push(change);
  }
  return impact;
}

/** Statuses our clients branch on besides 2xx: 400 validation, 404 "not created / none", 409 conflict / accepted. */
const HANDLED_ERROR_STATUSES = new Set(["400", "404", "409"]);
const handled = (status: string) => status.startsWith("2") || HANDLED_ERROR_STATUSES.has(status);

function toleratedReason(vendor: SpecVendor, c: SpecChange): ToleratedReason | null {
  if (!c.endpoint) return null;
  const use = usedEndpoint(vendor, c.endpoint);
  if (use === PREFIX_MISMATCH) return null;
  if (!use) return "not_used";
  if (c.side !== "response" || !c.field) return null;

  // Postman (euShipments): documented status codes, field-name lists and enum tables.
  if (c.field.startsWith("codes:")) {
    const touched = [...asList(c.after), ...asList(c.before)].map(String);
    return touched.length && !touched.some((s) => handled(s.trim())) ? "error_response" : null;
  }
  if (c.field.startsWith("field:")) {
    if (c.kind !== "field_removed" || !use.response) return null;
    const name = c.field.slice("field:".length).split(".").pop()!;
    return hasKey(use.response, name) ? null : "not_read";
  }
  if (c.field.startsWith("enum:")) return null;

  // OpenAPI: "<status>" or "<status>:<path>".
  const m = /^(\d{3})(?::(.*))?$/.exec(c.field);
  if (!m) return null;
  const [, status, path] = m;
  if (!status!.startsWith("2")) {
    // The status itself added / removed / retyped matters when our code branches on it; its body never does.
    if (!path && HANDLED_ERROR_STATUSES.has(status!)) return null;
    return "error_response";
  }
  if (!path) return null;
  return fieldReason(use, path, c);
}

function fieldReason(use: EndpointUse, path: string, c: SpecChange): ToleratedReason | null {
  if (!use.response) return null;
  const found = resolve(use.response, pathSegments(path));
  if (found === "unknown") return null;
  if (found.length === 0) return "not_read";
  if (c.kind !== "type_changed") return null; // removed / optional / new enum value of a field we read
  return found.every((s) => acceptsType(s, c)) ? "schema_accepts" : null;
}

const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const pathSegments = (path: string) =>
  path.replace(/\[\]/g, ".[]").replace(/\{\}/g, ".{}").split(".").filter(Boolean);

type Def = { type: string; coerce?: boolean; [k: string]: unknown };
const defOf = (s: z.ZodType) => (s as unknown as { _zod: { def: Def } })._zod.def;

/** Wrappers that do not change where a path leads. */
function unwrap(s: z.ZodType, depth = 0): z.ZodType[] | "unknown" {
  if (depth > 20) return "unknown";
  const d = defOf(s);
  switch (d.type) {
    case "optional":
    case "nullable":
    case "default":
    case "prefault":
    case "nonoptional":
    case "readonly":
    case "catch":
      return unwrap(d.innerType as z.ZodType, depth + 1);
    case "pipe": {
      const input = d.in as z.ZodType;
      return unwrap(defOf(input).type === "transform" ? (d.out as z.ZodType) : input, depth + 1);
    }
    case "lazy":
      return unwrap((d.getter as () => z.ZodType)(), depth + 1);
    case "union": {
      const out: z.ZodType[] = [];
      for (const o of d.options as z.ZodType[]) {
        const u = unwrap(o, depth + 1);
        if (u === "unknown") return u;
        out.push(...u);
      }
      return out;
    }
    case "intersection": {
      const l = unwrap(d.left as z.ZodType, depth + 1);
      const r = unwrap(d.right as z.ZodType, depth + 1);
      return l === "unknown" || r === "unknown" ? "unknown" : [...l, ...r];
    }
    default:
      return [s];
  }
}

/**
 * The schemas (wrappers kept, so `optional`/`nullable` still count) a response path leads to. [] = our schema
 * does not read that field (an object without that key); "unknown" = cannot tell (treated as affecting us).
 */
function resolve(root: z.ZodType, path: string[]): z.ZodType[] | "unknown" {
  let current: z.ZodType[] = [root];
  for (const seg of path) {
    const next: z.ZodType[] = [];
    for (const s of current) {
      const inner = unwrap(s);
      if (inner === "unknown") return inner;
      for (const n of inner) {
        const d = defOf(n);
        // Union alternatives that can never hold a value under this segment (null, a literal, the "[]" PHP sends
        // for an empty object — objOrEmpty) do not decide anything about the path.
        if (holdsNothing(n) && !(seg === "[]" && d.type === "array")) continue;
        if (seg === "[]") {
          if (d.type === "array") next.push(d.element as z.ZodType);
          else if (d.type === "tuple") next.push(...(d.items as z.ZodType[]));
          else return "unknown";
        } else if (d.type === "record") {
          next.push(d.valueType as z.ZodType);
        } else if (seg === "{}") {
          return "unknown";
        } else if (d.type === "object") {
          const field = (d.shape as Record<string, z.ZodType>)[seg];
          if (field) next.push(field);
          else {
            // A key we do not name is not read — unless a catchall schema reads every other key.
            const t = d.catchall ? defOf(d.catchall as z.ZodType).type : undefined;
            if (t && t !== "unknown" && t !== "never" && t !== "any") return "unknown";
          }
        } else {
          return "unknown";
        }
      }
    }
    current = next;
    if (current.length === 0) return [];
  }
  return current;
}

/** null / undefined / never / a literal / an array capped at 0 items: nothing inside it is ever read. */
function holdsNothing(n: z.ZodType): boolean {
  const d = defOf(n);
  if (["null", "undefined", "never", "literal", "void"].includes(d.type)) return true;
  if (d.type !== "array") return false;
  const checks = (d.checks as { _zod?: { def?: { check?: string; maximum?: number } } }[] | undefined) ?? [];
  return checks.some((c) => c._zod?.def?.check === "max_length" && c._zod.def.maximum === 0);
}

/** True when the response schema names `key` anywhere (euShipments documents fields by name only). */
function hasKey(root: z.ZodType, key: string, depth = 0): boolean {
  if (depth > 20) return true;
  const inner = unwrap(root);
  if (inner === "unknown") return true;
  return inner.some((n) => {
    const d = defOf(n);
    if (d.type === "object") {
      const shape = d.shape as Record<string, z.ZodType>;
      return key in shape || Object.values(shape).some((f) => hasKey(f, key, depth + 1));
    }
    if (d.type === "array") return hasKey(d.element as z.ZodType, key, depth + 1);
    if (d.type === "record") return hasKey(d.valueType as z.ZodType, key, depth + 1);
    return d.type === "any" || d.type === "unknown";
  });
}

/** Sample values per documented JSON type; any other token (any, documented, a format we do not know) → no sample. */
function sample(type: string, format?: string): { value: unknown } | null {
  switch (type) {
    case "null":
      return { value: null };
    case "integer":
      return { value: 1 };
    case "number":
      return { value: 1.5 };
    case "boolean":
      return { value: true };
    case "array":
      return { value: [] };
    case "object":
      return { value: {} };
    case "string":
      if (!format) return { value: "x" };
      if (format === "date") return { value: "2026-01-01" };
      if (format === "date-time") return { value: "2026-01-01T00:00:00Z" };
      return null;
    default:
      return null;
  }
}

/** "string|null date" → { types: ["string", "null"], format: "date" }; oneOf variants are joined with "/". */
function parseType(v: unknown) {
  if (typeof v !== "string") return null;
  const [t, format] = v.split(" ");
  return { types: (t ?? "").split(/[|/]/).filter(Boolean), format };
}

/** A coerce schema turns null / undefined into a value (Number(null) = 0): never trust it to "accept" those. */
function coerces(s: z.ZodType): boolean {
  const inner = unwrap(s);
  return inner === "unknown" || inner.some((n) => defOf(n).coerce === true);
}

/** Would our schema at this field still accept every type the new documentation allows? */
function acceptsType(s: z.ZodType, c: SpecChange): boolean {
  const after = parseType(c.after);
  const before = parseType(c.before);
  if (!after || !before || !after.types.length) return false;
  const added = after.types.filter((t) => !before.types.includes(t));
  const toTry = added.length ? added : after.types; // a format-only change: try the new format
  for (const t of toTry) {
    const smp = sample(t, after.format);
    if (!smp) return false;
    if ((smp.value === null || smp.value === undefined) && coerces(s)) return false;
    try {
      if (!s.safeParse(smp.value).success) return false;
    } catch {
      return false;
    }
  }
  return true;
}
