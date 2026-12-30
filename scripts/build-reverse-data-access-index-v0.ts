// Akasha Reverse DATA-Access Index v0 — deterministic pure inversion of accepted DATA rays.
//
// ADDITIVE, DERIVED. Reads only the render-pack accepted DATA rays + their code-context join. Writes
// NO rays, mutates nothing, infers nothing. Inverts rays into a per-DATA-object index so an agent can
// ask "who else touches this table" (blast radius) without a repo scan.
//
// Keyed PRIMARILY by dataObjectId (the most stable DATA identity). qualified_name is the
// canonicalDataObjectKey; raw tableName is only an alias (table names collide across schema/adapter).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

type Json = Record<string, any>;
const ROOT = process.cwd();
export const REVERSE_INDEX_SCHEMA = "akasha.reverse_data_access_index.v0" as const;
export const REVERSE_INDEX_REL = "derived/reverse-data-access-index.v0.json";

export interface ReverseIndexEntry {
  dataObjectId: string;
  canonicalDataObjectKey: string;   // qualified_name (schema.table) when present, else dataObjectId
  tableName?: string;
  schemaName?: string;
  adapterId?: string;
  rayIds: string[];
  enclosingSymbolIds: string[];
  files: string[];
  operations: string[];
  sourceArtifacts: string[];
}
export interface ReverseIndex {
  schemaVersion: typeof REVERSE_INDEX_SCHEMA;
  targetId: string;
  acceptedRayCount: number;
  rayContentHash: string;           // for stale-detection in promoted mode
  canPresentAsCompleteGraph: false;
  byDataObject: Record<string, ReverseIndexEntry>;   // keyed by dataObjectId (primary)
  tableNameAliases: Record<string, string[]>;        // tableName -> dataObjectId[] (collision-safe)
  caveats: string[];
}

function resolveTarget(t: string): string { return path.isAbsolute(t) ? t : path.join(ROOT, t); }
function readNdjson(fp: string): Json[] { if (!fs.existsSync(fp)) return []; const t = fs.readFileSync(fp, "utf8").trim(); return t ? t.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []; }
function uniqSorted(xs: (string | null | undefined)[]): string[] { return [...new Set(xs.filter((x): x is string => Boolean(x)))].sort(); }
function adapterIdFromRay(ray: Json): string | undefined {
  // ray_id like repo-render:<adapter>:ray:<hash>
  const m = String(ray.ray_id || "").match(/^repo-render:([^:]+):ray:/);
  return m ? m[1] : undefined;
}

export function buildReverseIndex(runRootInput: string): ReverseIndex {
  const runRoot = resolveTarget(runRootInput);
  const rays = readNdjson(path.join(runRoot, "render-pack/v1/render_data_rays.ndjson"));
  const contexts = readNdjson(path.join(runRoot, "render-pack/v1/data_ray_code_contexts.ndjson"));
  const ctxByRay = new Map<string, Json>();
  for (const c of contexts) ctxByRay.set(String(c.dataRayId), c);

  const byDataObject: Record<string, ReverseIndexEntry> = {};
  for (const ray of rays) {
    const dataObjectId = String(ray.to_data_object_id || ray.to_qualified_name || "");
    if (!dataObjectId) continue;
    const qualified = String(ray.to_qualified_name || dataObjectId);
    const dot = qualified.indexOf(".");
    const schemaName = dot > 0 ? qualified.slice(0, dot) : undefined;
    const tableName = dot > 0 ? qualified.slice(dot + 1) : qualified;
    const ctx = ctxByRay.get(String(ray.ray_id));
    const entry = byDataObject[dataObjectId] || (byDataObject[dataObjectId] = {
      dataObjectId, canonicalDataObjectKey: qualified, tableName, schemaName,
      adapterId: adapterIdFromRay(ray), rayIds: [], enclosingSymbolIds: [], files: [], operations: [], sourceArtifacts: [],
    });
    entry.rayIds.push(String(ray.ray_id));
    if (ray.operation_kind || ray.operation) entry.operations.push(String(ray.operation_kind || ray.operation));
    if (ray.from_file_ref) entry.files.push(String(ray.from_file_ref));
    if (ctx?.enclosingSymbolId) entry.enclosingSymbolIds.push(String(ctx.enclosingSymbolId));
    if (ctx?.enclosingSymbolFilePath) entry.files.push(String(ctx.enclosingSymbolFilePath));
    for (const e of (Array.isArray(ray.evidence_refs) ? ray.evidence_refs : [])) entry.sourceArtifacts.push(String(e));
    if (ray.from_reference_id) entry.sourceArtifacts.push(String(ray.from_reference_id));
  }

  // Deterministic ordering: sort entry arrays + emit dataObjects in sorted key order.
  const tableNameAliases: Record<string, string[]> = {};
  const orderedByDataObject: Record<string, ReverseIndexEntry> = {};
  for (const key of Object.keys(byDataObject).sort()) {
    const e = byDataObject[key];
    e.rayIds = uniqSorted(e.rayIds);
    e.enclosingSymbolIds = uniqSorted(e.enclosingSymbolIds);
    e.files = uniqSorted(e.files);
    e.operations = uniqSorted(e.operations);
    e.sourceArtifacts = uniqSorted(e.sourceArtifacts);
    orderedByDataObject[key] = e;
    if (e.tableName) { (tableNameAliases[e.tableName] ||= []).push(e.dataObjectId); }
  }
  for (const t of Object.keys(tableNameAliases)) tableNameAliases[t] = uniqSorted(tableNameAliases[t]);
  const orderedAliases: Record<string, string[]> = {};
  for (const t of Object.keys(tableNameAliases).sort()) orderedAliases[t] = tableNameAliases[t];

  const rayContentHash = crypto.createHash("sha256").update(uniqSorted(rays.map((r) => String(r.ray_id))).join("\n"), "utf8").digest("hex").slice(0, 16);
  return {
    schemaVersion: REVERSE_INDEX_SCHEMA,
    targetId: path.basename(runRoot.replace(/[\\/]+$/, "")),
    acceptedRayCount: rays.length,
    rayContentHash,
    canPresentAsCompleteGraph: false,
    byDataObject: orderedByDataObject,
    tableNameAliases: orderedAliases,
    caveats: ["Pure inversion of accepted static DATA rays. No new rays, no inferred content.", "Not a complete dependency graph; absence of a ray is not proof of no access."],
  };
}

export function materializeReverseIndex(runRootInput: string): { path: string; entries: number; rays: number } {
  const runRoot = resolveTarget(runRootInput);
  const idx = buildReverseIndex(runRoot);
  const out = path.join(runRoot, REVERSE_INDEX_REL);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(idx, null, 2)}\n`, "utf8");
  return { path: path.relative(ROOT, out).replace(/\\/g, "/"), entries: Object.keys(idx.byDataObject).length, rays: idx.acceptedRayCount };
}

/**
 * Load the reverse index. In promoted mode the artifact MUST exist and be fresh (no silent fallback
 * to a slow scan). For local non-promoted targets we build it deterministically in-memory.
 * Returns the index + which source it came from.
 */
export function loadReverseIndex(runRootInput: string, opts?: { requirePromotedArtifact?: boolean }): { index: ReverseIndex; source: "promoted_artifact" | "local_derived" } {
  const runRoot = resolveTarget(runRootInput);
  const artifactPath = path.join(runRoot, REVERSE_INDEX_REL);
  const live = buildReverseIndex(runRoot); // ground truth from current accepted rays
  if (fs.existsSync(artifactPath)) {
    let onDisk: ReverseIndex | null = null;
    try { onDisk = JSON.parse(fs.readFileSync(artifactPath, "utf8")); } catch { onDisk = null; }
    const stale = !onDisk || onDisk.rayContentHash !== live.rayContentHash;
    if (stale && opts?.requirePromotedArtifact) {
      throw new Error(`Reverse DATA-access index missing/stale at ${REVERSE_INDEX_REL} (promoted mode requires a fresh index; no silent scan fallback). Rebuild with the reverse-index builder.`);
    }
    if (!stale && onDisk) return { index: onDisk, source: "promoted_artifact" };
  } else if (opts?.requirePromotedArtifact) {
    throw new Error(`Reverse DATA-access index absent at ${REVERSE_INDEX_REL} (promoted mode requires it; no silent scan fallback).`);
  }
  return { index: live, source: "local_derived" };
}

const invokedDirect = (() => { try { return Boolean(process.argv[1] && /build-reverse-data-access-index-v0.(ts|cjs|mjs)$/.test(process.argv[1])); } catch { return false; } })();
if (invokedDirect) {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const i = argv.indexOf("--run"); const runRoot = i >= 0 ? argv[i + 1] : "";
  if (argv.includes("--write")) { const r = materializeReverseIndex(runRoot); console.log(JSON.stringify({ verdict: "REVERSE_INDEX_WRITTEN", ...r }, null, 2)); }
  else { const idx = buildReverseIndex(runRoot); console.log(JSON.stringify({ verdict: "REVERSE_INDEX_PREVIEW", targetId: idx.targetId, rays: idx.acceptedRayCount, dataObjects: Object.keys(idx.byDataObject).length, sample: Object.values(idx.byDataObject).slice(0, 2) }, null, 2)); }
}
