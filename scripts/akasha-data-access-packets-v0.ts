// Akasha Agent-Grade Context Packets v0 — read-side serving at packet grain.
//
// ADDITIVE serving over EXISTING verified artifacts (accepted DATA rays + code-context join + reverse
// index + unknownRole sidecar). Akasha calls no LLM and infers nothing. Every packet envelope carries
// canPresentAsCompleteGraph:false and caveats ONCE. ai_inferred is excluded by default.
//
// Honesty requirement: code-context is represented as proven_enclosing_symbol (rust/ts, scip-backed)
// OR code_context_gap (python ORM rays with a real accepted ray but no render-pack enclosing join).
// We never fabricate an enclosing symbol.

import fs from "node:fs";
import path from "node:path";
import { loadReverseIndex, type ReverseIndex } from "./build-reverse-data-access-index-v0";
import { listUnknowns } from "./mcp-topology-reader-v0";

type Json = Record<string, any>;
const ROOT = process.cwd();

const PACKET_CAVEATS = [
  "verified=proven; unknown=analysis stopped, not absence; ai_inferred=prior hypothesis, not proof; code_context_gap=ray accepted but enclosing symbol not provable.",
  "Static only: not runtime/safe-edit/security/complete-graph proof.",
];

function resolveTarget(t: string): string { return path.isAbsolute(t) ? t : path.join(ROOT, t); }
function readNdjson(fp: string): Json[] { if (!fs.existsSync(fp)) return []; const t = fs.readFileSync(fp, "utf8").trim(); return t ? t.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []; }
function readJson(fp: string): Json | null { if (!fs.existsSync(fp)) return null; try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return null; } }
function dropEmpty<T extends Json>(o: T): T { for (const k of Object.keys(o)) { const v = (o as any)[k]; if (v == null || (Array.isArray(v) && v.length === 0) || v === "") delete (o as any)[k]; } return o; }
function tokensOf(o: any): number { return Math.round(JSON.stringify(o).length / 4); }

interface Loaded {
  runRoot: string; rays: Json[]; contexts: Map<string, Json>; index: ReverseIndex;
  indexSource: "promoted_artifact" | "local_derived"; symbolsById: Map<string, Json>; generatedAt: string | null;
}
function load(runRootInput: string, opts?: { requirePromotedArtifact?: boolean }): Loaded {
  const runRoot = resolveTarget(runRootInput);
  const rays = readNdjson(path.join(runRoot, "render-pack/v1/render_data_rays.ndjson"));
  const contexts = new Map<string, Json>();
  for (const c of readNdjson(path.join(runRoot, "render-pack/v1/data_ray_code_contexts.ndjson"))) contexts.set(String(c.dataRayId), c);
  const { index, source } = loadReverseIndex(runRoot, opts);
  const symbolsById = new Map<string, Json>();
  for (const s of ["rust", "python", "typescript"].flatMap((st) => readNdjson(path.join(runRoot, `language-substrate/${st}/merged/v1/language_symbols.ndjson`)))) symbolsById.set(String(s.symbolId), s);
  const manifest = readJson(path.join(runRoot, "repo-scan-manifest.v0.json"));
  return { runRoot, rays, contexts, index, indexSource: source, symbolsById, generatedAt: manifest?.generatedAt ?? null };
}

// Code-context honesty: proven_enclosing_symbol vs code_context_gap (never fabricated).
const RAY_CAP = 6; // cap inline performedRays; the rest are drill-down rayIds (budget guard)
function codeContextFor(ctx: Json | undefined, rayId: string): Json {
  if (ctx && ctx.codeContextSubstrateBacked === true && ctx.enclosingSymbolId) {
    // Compact: symbolId is the drill-down handle (range/body via symbol_definition).
    return dropEmpty({ status: "proven_enclosing_symbol", enclosingSymbol: ctx.enclosingSymbolName ?? null, symbolId: ctx.enclosingSymbolId, evidenceTier: ctx.substrateEvidenceTier ?? null });
  }
  return { status: "code_context_gap", gap: "code_context_gap", reason: ctx ? `resolved only to ${ctx.codeContextLevel || "file span"}; no scip-backed enclosing symbol` : "no code-context join for this accepted ray", caveat: "ray accepted; enclosing symbol NOT proven" };
}

function rayView(ray: Json, ctx: Json | undefined): Json {
  return dropEmpty({
    rayId: ray.ray_id, dataObjectId: ray.to_data_object_id, canonicalDataObjectKey: ray.to_qualified_name,
    operation: ray.operation_kind || ray.operation || null, file: ray.from_file_ref || null,
    span: ctx?.sourceLocation || null, evidenceTier: ray.evidence_tier || null,
    // Presence-gated: names the evidence grain (e.g. "app_call_site") when an adapter carries
    // it, so an app-code table access is distinguishable from a migration-DDL ray on the same
    // object. Absent (dropped) for adapters that don't set it — byte-identical served output.
    evidenceGrain: ray.evidence_grain || null, accessLayer: ray.access_layer || null,
    codeContext: codeContextFor(ctx, String(ray.ray_id)),
  });
}

function baseEnvelope(l: Loaded, scope: Json): Json {
  return dropEmpty({
    targetId: l.index.targetId, scope, generatedAt: l.generatedAt, indexSource: l.indexSource,
    canPresentAsCompleteGraph: false, caveats: PACKET_CAVEATS,
  });
}

// Slim role-ranked unknowns in a file scope (data_relevant_gap first), capped + drill-down.
function adjacentUnknowns(runRoot: string, file: string | null, cap = 5): Json {
  if (!file) return { total: 0, returned: 0, items: [] };
  const u = listUnknowns(runRoot, { scope: { file }, limit: 200, tier: "verified" });
  const ranked = u.ranked; // already role-first ranked by the reader
  return dropEmpty({
    total: u.totalUnknowns, returned: Math.min(ranked.length, cap), truncated: ranked.length > cap,
    roleSummary: ranked.reduce((m: Json, r: Json) => { const k = r.unknownRole || "unknown"; m[k] = (m[k] || 0) + 1; return m; }, {}),
    items: ranked.slice(0, cap).map((r: Json) => dropEmpty({ unknownId: r.unknownId, name: (r.observedEvidence || {}).observedName || null, line: (r.range || {}).startLine ?? null, role: r.unknownRole, hotnessScore: r.hotnessScore ?? null, hotnessKind: r.hotnessKind === "none" ? null : r.hotnessKind })),
    drillDownUnknownIds: ranked.length > cap ? ranked.slice(0, 5).map((r: Json) => r.unknownId) : undefined,
  });
}

export interface Scope { kind: "symbol" | "file" | "table" | "dataObject"; id: string }

export function dataAccessFor(runRootInput: string, scope: Scope, opts?: { requirePromotedArtifact?: boolean }): Json {
  if (!scope || !["symbol", "file", "table", "dataObject"].includes(scope.kind) || !scope.id) {
    return { error: "bad_scope", message: "scope must be {kind:'symbol'|'file'|'table'|'dataObject', id:string}. Use orientation() to discover valid scope ids.", canPresentAsCompleteGraph: false };
  }
  const l = load(runRootInput, opts);

  // Resolve the set of rays in scope + the scope's primary file (for adjacent unknowns).
  let scopeRays: Json[] = []; let scopeFile: string | null = null; let dataObjectIds: string[] = [];
  if (scope.kind === "symbol") {
    const ctxRayIds = new Set([...l.contexts.values()].filter((c) => String(c.enclosingSymbolId) === scope.id).map((c) => String(c.dataRayId)));
    scopeRays = l.rays.filter((r) => ctxRayIds.has(String(r.ray_id)));
    const sym = l.symbolsById.get(scope.id); scopeFile = sym ? String(sym.path) : (scopeRays[0] ? String(scopeRays[0].from_file_ref) : null);
  } else if (scope.kind === "file") {
    scopeFile = scope.id;
    scopeRays = l.rays.filter((r) => String(r.from_file_ref) === scope.id || String(l.contexts.get(String(r.ray_id))?.sourceFilePath) === scope.id);
  } else if (scope.kind === "dataObject") {
    dataObjectIds = l.index.byDataObject[scope.id] ? [scope.id] : [];
    scopeRays = l.rays.filter((r) => String(r.to_data_object_id) === scope.id);
  } else { // table
    dataObjectIds = l.index.tableNameAliases[scope.id] || (l.index.byDataObject[scope.id] ? [scope.id] : []);
    const set = new Set(dataObjectIds);
    scopeRays = l.rays.filter((r) => set.has(String(r.to_data_object_id)));
  }
  if (dataObjectIds.length === 0) dataObjectIds = [...new Set(scopeRays.map((r) => String(r.to_data_object_id)))].sort();

  const allRayIds = scopeRays.map((r) => String(r.ray_id)).sort();
  const performedRays = scopeRays.slice(0, RAY_CAP).map((r) => rayView(r, l.contexts.get(String(r.ray_id))));
  // tablesTouched
  const tablesTouched = dataObjectIds.map((doid) => { const e = l.index.byDataObject[doid]; return e ? dropEmpty({ canonicalDataObjectKey: e.canonicalDataObjectKey, dataObjectId: e.dataObjectId, tableName: e.tableName, operations: e.operations, rayCount: e.rayIds.length }) : { dataObjectId: doid }; });
  // blastRadius: other files/symbols touching the same dataObjects (reverse index), capped + drill-down.
  const ownFiles = new Set(scopeRays.map((r) => String(r.from_file_ref)));
  const ownSyms = scope.kind === "symbol" ? new Set([scope.id]) : new Set<string>();
  const blastRadius = dataObjectIds.map((doid) => {
    const e = l.index.byDataObject[doid]; if (!e) return null;
    const otherFiles = e.files.filter((f) => !ownFiles.has(f));
    const otherSyms = e.enclosingSymbolIds.filter((s) => !ownSyms.has(s));
    return dropEmpty({ dataObjectId: doid, canonicalDataObjectKey: e.canonicalDataObjectKey, totalRays: e.rayIds.length, otherFiles: otherFiles.slice(0, 3), otherFilesTotal: otherFiles.length, otherSymbols: otherSyms.slice(0, 2), otherSymbolsTotal: otherSyms.length, drillDownScope: { kind: "dataObject", id: doid } });
  }).filter(Boolean);

  const packet = dropEmpty({
    envelope: baseEnvelope(l, scope),
    performedRays,
    performedRaysTotal: allRayIds.length,
    drillDownRayIds: allRayIds.length > RAY_CAP ? allRayIds.slice(0, 12) : undefined,
    tablesTouched,
    blastRadius,
    adjacentUnknowns: adjacentUnknowns(l.runRoot, scopeFile, 3),
  });
  (packet as any).approxTokens = tokensOf(packet);
  return packet;
}

// ---- orientation(): connect-time routing map ----
export function orientationPacket(runRootInput: string, opts?: { requirePromotedArtifact?: boolean }): Json {
  const l = load(runRootInput, opts);
  const objs = Object.values(l.index.byDataObject);
  const rayCountPerFile: Record<string, number> = {};
  for (const r of l.rays) { const f = String(r.from_file_ref); rayCountPerFile[f] = (rayCountPerFile[f] || 0) + 1; }
  const topFiles = Object.entries(rayCountPerFile).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 8).map(([file, rayCount]) => ({ file, rayCount }));
  const topSymbols = objs.flatMap((e) => e.enclosingSymbolIds).reduce((m: Json, s) => (m[s] = (m[s] || 0) + 1, m), {});
  const topSymbolList = Object.entries(topSymbols).sort((a: any, b: any) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 6).map(([symbolId, rayCount]) => ({ symbolId, rayCount }));
  // unknownRole summary (repo-level counts only — no bulk).
  const un = listUnknowns(l.runRoot, { limit: 1, tier: "verified" });
  const roleSummary = (un.roleDistribution || {});
  return dropEmpty({
    schemaVersion: "akasha.orientation_packet.v0",
    envelope: dropEmpty({ targetId: l.index.targetId, generatedAt: l.generatedAt, indexSource: l.indexSource, canPresentAsCompleteGraph: false }),
    dataMap: {
      dataObjects: objs.map((e) => dropEmpty({ canonicalDataObjectKey: e.canonicalDataObjectKey, dataObjectId: e.dataObjectId, tableName: e.tableName, rayCount: e.rayIds.length })),
      topDataTouchingFiles: topFiles.slice(0, 6),
      topSymbolsByDataAccess: topSymbolList,
      unknownRoleSummary: roleSummary,
      totalUnknowns: un.totalUnknowns,
      drillDownScopes: ["data_access_for{kind:symbol|file|table|dataObject}", "unknowns_near{file|module}"],
    },
    contract: [
      "verified=statically proven (trust over recall); unknown=analysis stopped here, NOT absence; ai_inferred=prior agent hypothesis, NOT proof (opt-in).",
      "code_context_gap=DATA ray accepted but enclosing symbol not provable.",
      "Before editing a data-touching symbol/file here (or one that calls into one), call data_access_for first.",
    ],
    caveats: ["Static evidence only. canPresentAsCompleteGraph:false."],
  });
}
export function orientationTokens(runRootInput: string): number { return tokensOf(orientationPacket(runRootInput)); }

export function materializeOrientation(runRootInput: string): { path: string; tokens: number } {
  const runRoot = resolveTarget(runRootInput);
  const p = orientationPacket(runRoot);
  const out = path.join(runRoot, "derived/orientation-packet.v0.json");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(p, null, 2)}\n`, "utf8");
  return { path: path.relative(ROOT, out).replace(/\\/g, "/"), tokens: tokensOf(p) };
}

// ---- unknowns_near(scope): scoped, role-ranked, slimmed ----
export function unknownsNear(runRootInput: string, scope: { file?: string; module?: string }, opts?: { limit?: number }): Json {
  const runRoot = resolveTarget(runRootInput);
  if (!scope || (!scope.file && !scope.module)) return { error: "bad_scope", message: "unknowns_near requires {file} or {module}. For a whole-repo list use list_unknowns explicitly.", canPresentAsCompleteGraph: false };
  const cap = Math.min(opts?.limit ?? 30, 100);
  const u = listUnknowns(runRoot, { scope: scope.file ? { file: scope.file } : { module: scope.module! }, limit: 200, tier: "verified" });
  const groups: Record<string, Json[]> = {};
  for (const r of u.ranked) { (groups[r.unknownRole || "unknown"] ||= []).push(dropEmpty({ unknownId: r.unknownId, name: (r.observedEvidence || {}).observedName || null, file: r.file, line: (r.range || {}).startLine ?? null, hotnessScore: r.hotnessScore ?? null, hotnessKind: r.hotnessKind === "none" ? null : r.hotnessKind })); }
  const packet = dropEmpty({
    envelope: dropEmpty({ targetId: path.basename(resolveTarget(runRoot)), scope, canPresentAsCompleteGraph: false, caveats: ["unknown = analysis stopped here, not absence. Static only."] }),
    total: u.totalUnknowns, returned: Math.min(u.ranked.length, cap), truncated: u.ranked.length > cap,
    byRole: Object.fromEntries(Object.entries(groups).map(([role, items]) => [role, { count: items.length, items: items.slice(0, Math.min(cap, 8)), drillDownUnknownIds: items.slice(0, 50).map((i) => i.unknownId) }])),
  });
  (packet as any).approxTokens = tokensOf(packet);
  return packet;
}

const invokedDirect = (() => { try { return Boolean(process.argv[1] && /akasha-data-access-packets-v0.(ts|cjs|mjs)$/.test(process.argv[1])); } catch { return false; } })();
if (invokedDirect) {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const arg = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const runRoot = arg("--run") || ""; const cmd = argv[0];
  let out: Json;
  if (cmd === "orientation") out = orientationPacket(runRoot);
  else if (cmd === "unknowns-near") out = unknownsNear(runRoot, { file: arg("--file"), module: arg("--module") });
  else out = dataAccessFor(runRoot, { kind: (arg("--kind") as any) || "file", id: arg("--id") || "" });
  console.log(JSON.stringify(out, null, 2));
}
