// Akasha File-Grain Verified Neighbors v0 — agent-facing READ-ONLY traversal API over the existing
// context-feeder artifacts (render-pack DATA rays/stars/file-tiles, RPC ray sidecar, security +
// scalability presence sidecars, reverse DATA-access index, unknowns) PLUS the verified static CALLS
// layer (SCIP Calls Serving v0): function->function CALLS/CALLED_BY edges + typed dynamic-dispatch
// abstains, read from the calls/v1 post-pass artifact. NOT a new extractor, NOT a graph UI. Every
// response uses the common envelope + canonical node IDs; still-unsupported operations (db-function
// table effects) return an honest `unavailable` block. CALLS come ONLY from substrate-confirmed
// invocation call rows + resolved callees; language_references are NEVER converted into CALLS.

import fs from "node:fs";
import path from "node:path";
import { forEachNdjsonStreamed, readNdjsonStreamed } from "./lib/ndjson-stream-writer-v0";
import { loadReverseIndex } from "./build-reverse-data-access-index-v0";
import { listUnknowns } from "./mcp-topology-reader-v0";
import { unknownsNear } from "./akasha-data-access-packets-v0";

type Json = Record<string, any>;
const ROOT = process.cwd();
const resolveTarget = (t: string) => (path.isAbsolute(t) ? t : path.join(ROOT, t));
function readNd(fp: string): Json[] { return readNdjsonStreamed(fp); }
function readJson(fp: string): Json | null { if (!fs.existsSync(fp)) return null; try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return null; } }

// ---------------------------------------------------------------------------
// STEP 0 — canonical node identity (opaque, reversible; parse on FIRST colon only)
// ---------------------------------------------------------------------------
export const NODE_KINDS = ["repo", "file", "data_object", "data_ray", "unknown", "security_primitive", "scalability_primitive", "db_function", "function"] as const;
export const RESERVED_NODE_KINDS = [] as const; // function-grain activated (Function-Grain Data Access Join v0); CALLS still reserved (SCIP Calls Serving v0)
export type NodeKind = (typeof NODE_KINDS)[number];

export function makeNodeId(kind: string, payload: string): string { return `${kind}:${encodeURIComponent(String(payload))}`; }
export function parseNodeId(id: string): { kind: string; payload: string; raw: string } {
  const s = String(id || ""); const i = s.indexOf(":");
  if (i < 0) return { kind: s, payload: "", raw: "" };
  const kind = s.slice(0, i), raw = s.slice(i + 1);
  let payload = raw; try { payload = decodeURIComponent(raw); } catch { /* keep raw */ }
  return { kind, payload, raw };
}
export function isSupportedKind(kind: string): boolean { return (NODE_KINDS as readonly string[]).includes(kind); }
export function isReservedKind(kind: string): boolean { return (RESERVED_NODE_KINDS as readonly string[]).includes(kind); }

// ---------------------------------------------------------------------------
// load run artifacts (read-only)
// ---------------------------------------------------------------------------
// A proven enclosing symbol joined to a DATA ray (read from data_ray_code_contexts.ndjson; written by
// the Function-Grain Data Access Join). NEUTRAL: the serve layer reads the already-joined sidecar and
// never re-derives or guesses — it has no language/framework logic.
interface JoinedSymbol { symbolId: string; name: string; kind: string; range: any; file: string; tier: string; }
export interface Loaded {
  runRoot: string; rp: string;
  files: Json[]; stars: Json[]; rays: Json[]; rpc: Json[]; sec: Json[]; scale: Json[];
  filesByPath: Map<string, Json>; filesById: Map<string, Json>;
  starByQual: Map<string, Json>; starById: Map<string, Json>;
  ccByRayId: Map<string, Json>; funcById: Map<string, JoinedSymbol>;
  // SCIP Calls Serving v0: proven function->function CALLS edges + typed abstains (read-only).
  callsEdges: Json[]; callsAbstains: Json[];
  calleesByCaller: Map<string, Json[]>; callersByCallee: Map<string, Json[]>; abstainsByCaller: Map<string, Json[]>;
  // v0.1 language-substrate indexes (additive): symbol defs (incl. non-callee symbols like decorators),
  // reference usage sites, and import edges. Enable decorator/file/import criterion resolution + usage.
  symDefById: Map<string, { name: string; path: string; kind: string; line?: number }>;
  symDefByName: Map<string, string[]>;
  refsByTargetSymbol: Map<string, Array<{ sourcePath: string; line?: number }>>;
  importersByModule: Map<string, Array<{ sourcePath: string; importedSymbol?: string; line?: number }>>;
  allFilePaths: Set<string>;
  index: any; indexSource: string; repoId: string; scanRunId: string;
}
// ---- v0.1: read merged language-substrate across all language dirs (python/typescript/rust/...) -----------
function loadLanguageSubstrate(runRoot: string): {
  symDefById: Map<string, { name: string; path: string; kind: string; line?: number }>;
  symDefByName: Map<string, string[]>;
  refsByTargetSymbol: Map<string, Array<{ sourcePath: string; line?: number }>>;
  importersByModule: Map<string, Array<{ sourcePath: string; importedSymbol?: string; line?: number }>>;
  allFilePaths: Set<string>;
  refsIndexSkippedAtScale: boolean;
} {
  const symDefById = new Map<string, { name: string; path: string; kind: string; line?: number }>();
  const symDefByName = new Map<string, string[]>();
  const refsByTargetSymbol = new Map<string, Array<{ sourcePath: string; line?: number }>>();
  const importersByModule = new Map<string, Array<{ sourcePath: string; importedSymbol?: string; line?: number }>>();
  const allFilePaths = new Set<string>();
  let refsIndexSkippedAtScale = false;
  const base = path.join(runRoot, "language-substrate");
  // Prefer merged/v1; fall back to scip-overlay/v1 when the merged consumer view is absent (large-repo
  // partial-merged delivery: the Pass-1 contract may be skipped at scale, but the enriched overlay carries
  // the same consumer language_* files). Never silently consume raw AST when an enriched overlay exists.
  let langDirs: string[] = [];
  try {
    langDirs = fs.readdirSync(base).map((d) => {
      const mergedDir = path.join(base, d, "merged", "v1");
      if (fs.existsSync(path.join(mergedDir, "language_symbols.ndjson"))) return mergedDir;
      const overlayDir = path.join(base, d, "scip-overlay", "v1");
      if (fs.existsSync(path.join(overlayDir, "language_symbols.ndjson"))) return overlayDir;
      return mergedDir;
    }).filter((p) => fs.existsSync(p));
  } catch { langDirs = []; }
  // Stream every language_* file line-by-line (never whole-file readFileSync): a large repo's
  // language_references.ndjson can be multiple GB (sympy ~2.9GB), far past the V8 ~512MB single-string
  // ceiling. forEachNdjsonStreamed reads incrementally and builds only the small lookup maps below.
  for (const dir of langDirs) {
    forEachNdjsonStreamed(path.join(dir, "language_symbols.ndjson"), (s) => {
      const id = String(s.symbolId || ""); if (!id || symDefById.has(id)) return;
      symDefById.set(id, { name: String(s.symbolName || ""), path: String(s.path || ""), kind: String(s.symbolKind || ""), line: s.sourceLocation?.startLine });
      const nm = String(s.symbolName || ""); if (nm) (symDefByName.get(nm) || symDefByName.set(nm, []).get(nm)!).push(id);
    });
    // refsByTargetSymbol feeds ONLY the optional "references/usage" SHOULD items. On a large repo the
    // references file is multiple GB (sympy ~2.9GB / 2.9M rows); parsing it on every change_criterion_context
    // call would take minutes. Size-gate it: above a threshold, skip the usage-edge map (callers/callees from
    // calls_edges + importers from language_imports still work). The skip is recorded so the pack can note
    // that usage-edges were omitted at scale — never a silent or completeness-implying drop.
    const refsPath = path.join(dir, "language_references.ndjson");
    const refsMaxBytes = (() => { const e = Number(process.env.AKASHA_REFS_INDEX_MAX_BYTES); return Number.isFinite(e) && e > 0 ? e : 256 * 1024 * 1024; })();
    let refsBytes = 0; try { refsBytes = fs.existsSync(refsPath) ? fs.statSync(refsPath).size : 0; } catch { refsBytes = 0; }
    if (refsBytes > 0 && refsBytes <= refsMaxBytes) {
      forEachNdjsonStreamed(refsPath, (r) => {
        const tgt = String(r.resolvedSymbolId || r.targetSymbolId || ""); if (!tgt) return;
        (refsByTargetSymbol.get(tgt) || refsByTargetSymbol.set(tgt, []).get(tgt)!).push({ sourcePath: String(r.path || ""), line: r.sourceLocation?.startLine });
      });
    } else if (refsBytes > refsMaxBytes) {
      refsIndexSkippedAtScale = true;
    }
    forEachNdjsonStreamed(path.join(dir, "language_imports.ndjson"), (im) => {
      const mod = String(im.importedModule || ""); if (!mod) return;
      const src = String(im.sourcePath || (im.fileId ? String(im.fileId).replace(/^[a-z]+-file:/, "") : "")); if (!src) return;
      (importersByModule.get(mod) || importersByModule.set(mod, []).get(mod)!).push({ sourcePath: src, importedSymbol: im.importedSymbol ? String(im.importedSymbol) : undefined, line: im.sourceLocation?.startLine });
    });
    forEachNdjsonStreamed(path.join(dir, "language_files.ndjson"), (f) => { const p = String(f.path || f.repo_relative_path || ""); if (p) allFilePaths.add(p); });
  }
  return { symDefById, symDefByName, refsByTargetSymbol, importersByModule, allFilePaths, refsIndexSkippedAtScale };
}
// The proven enclosing symbol for a ray, or null when the ray is still file_span_only/code_context_gap.
function joinedSymbolForRay(l: Loaded, ray: Json): JoinedSymbol | null {
  const cc = l.ccByRayId.get(String(ray.ray_id));
  if (cc && cc.codeContextLevel === "enclosing_symbol" && cc.codeContextSubstrateBacked === true && cc.enclosingSymbolId) {
    return { symbolId: String(cc.enclosingSymbolId), name: String(cc.enclosingSymbolName || cc.enclosingSymbolId), kind: String(cc.enclosingSymbolKind || "callable"), range: cc.enclosingSymbolRange || null, file: String(cc.enclosingSymbolFilePath || cc.sourceFilePath || ""), tier: String(cc.codeContextEvidenceTier || "") };
  }
  return null;
}
export function load(target: string): Loaded {
  const runRoot = resolveTarget(target);
  const rp = path.join(runRoot, "render-pack/v1");
  const files = readNd(path.join(rp, "render_file_tiles.ndjson"));
  const stars = readNd(path.join(rp, "render_data_stars.ndjson"));
  const rays = readNd(path.join(rp, "render_data_rays.ndjson"));
  const rpc = readNd(path.join(runRoot, "adapter-outputs/supabase-postgres/repo_supabase_rpc_rays.ndjson"));
  const sec = readNd(path.join(rp, "render_security_primitives.ndjson"));
  const scale = readNd(path.join(rp, "render_scalability_primitives.ndjson"));
  const codeContexts = readNd(path.join(rp, "data_ray_code_contexts.ndjson"));
  const filesByPath = new Map(files.map((f) => [String(f.repo_relative_path), f]));
  const filesById = new Map(files.map((f) => [String(f.file_id), f]));
  const starByQual = new Map(stars.map((s) => [String(s.qualified_name).toLowerCase(), s]));
  const starById = new Map(stars.map((s) => [String(s.data_object_id), s]));
  const ccByRayId = new Map(codeContexts.map((c) => [String(c.dataRayId), c]));
  // funcById: proven enclosing symbols (only joined rows). Lets function:<symbolId> nodes resolve.
  const funcById = new Map<string, JoinedSymbol>();
  for (const c of codeContexts) {
    if (c.codeContextLevel === "enclosing_symbol" && c.codeContextSubstrateBacked === true && c.enclosingSymbolId) {
      const id = String(c.enclosingSymbolId);
      if (!funcById.has(id)) funcById.set(id, { symbolId: id, name: String(c.enclosingSymbolName || id), kind: String(c.enclosingSymbolKind || "callable"), range: c.enclosingSymbolRange || null, file: String(c.enclosingSymbolFilePath || ""), tier: String(c.codeContextEvidenceTier || "") });
    }
  }
  // ---- SCIP CALLS layer (proven function->function edges + typed abstains; built by the calls post-pass) ----
  const callsEdges = readNd(path.join(runRoot, "calls/v1/calls_edges.ndjson"));
  const callsAbstains = readNd(path.join(runRoot, "calls/v1/calls_abstains.ndjson"));
  const calleesByCaller = new Map<string, Json[]>();
  const callersByCallee = new Map<string, Json[]>();
  const abstainsByCaller = new Map<string, Json[]>();
  for (const e of callsEdges) {
    const cr = String(e.caller?.symbolId || ""), ce = String(e.callee?.symbolId || "");
    if (cr) (calleesByCaller.get(cr) || calleesByCaller.set(cr, []).get(cr)!).push(e);
    if (ce) (callersByCallee.get(ce) || callersByCallee.set(ce, []).get(ce)!).push(e);
    // Make caller/callee resolvable as function:<symbolId> even when they are not DATA-ray enclosers.
    if (cr && !funcById.has(cr)) funcById.set(cr, { symbolId: cr, name: String(e.caller.name || cr), kind: "callable", range: null, file: String(e.caller.file || ""), tier: String(e.tier || "") });
    if (ce && !funcById.has(ce)) funcById.set(ce, { symbolId: ce, name: String(e.callee.name || ce), kind: "callable", range: null, file: String(e.callee.file || ""), tier: String(e.tier || "") });
  }
  for (const a of callsAbstains) { const cr = String(a.caller?.symbolId || ""); if (cr) (abstainsByCaller.get(cr) || abstainsByCaller.set(cr, []).get(cr)!).push(a); }
  const { index, source } = loadReverseIndex(runRoot);
  const ls = loadLanguageSubstrate(runRoot);
  const manifest = readJson(path.join(runRoot, "repo-scan-manifest.v0.json")) || readJson(path.join(runRoot, "../../current.json")) || {};
  return { runRoot, rp, files, stars, rays, rpc, sec, scale, filesByPath, filesById, starByQual, starById, ccByRayId, funcById, callsEdges, callsAbstains, calleesByCaller, callersByCallee, abstainsByCaller, symDefById: ls.symDefById, symDefByName: ls.symDefByName, refsByTargetSymbol: ls.refsByTargetSymbol, importersByModule: ls.importersByModule, allFilePaths: ls.allFilePaths, index, indexSource: source, repoId: String(manifest.repoId || manifest.repo_id || "repo"), scanRunId: String(manifest.scanRunId || manifest.scan_run_id || "") };
}

// ---- node resolution: friendly input (name/path/id) -> source artifact row + canonical id ----
export function resolveNode(l: Loaded, nodeId: string): { kind: string; canonicalId: string; label: string; row: Json | null; evidence: Json[] } | null {
  const { kind, payload } = parseNodeId(nodeId);
  if (kind === "repo") return { kind, canonicalId: makeNodeId("repo", l.repoId), label: l.repoId, row: { repoId: l.repoId }, evidence: [{ sidecar: "current.json", evidenceId: `repo:${l.repoId}` }] };
  if (kind === "file") {
    const row = l.filesByPath.get(payload) || l.filesById.get(payload) || l.files.find((f) => String(f.repo_relative_path).endsWith(payload));
    if (!row) return null;
    return { kind, canonicalId: makeNodeId("file", row.repo_relative_path), label: String(row.repo_relative_path), row, evidence: [{ sidecar: "render_file_tiles.ndjson", evidenceId: String(row.file_id), span: String(row.repo_relative_path), grade: "evidence_surface_file" }] };
  }
  if (kind === "data_object" || kind === "table") {
    const key = payload.toLowerCase();
    let row = l.starByQual.get(key) || l.starById.get(payload);
    if (!row) { const ids = l.index?.tableNameAliases?.[payload] || l.index?.tableNameAliases?.[key]; if (ids && ids[0]) row = l.starById.get(ids[0]) || l.stars.find((s) => s.data_object_id === ids[0]); }
    if (!row) row = l.stars.find((s) => String(s.label).toLowerCase() === key || String(s.qualified_name).toLowerCase().endsWith("." + key));
    if (!row) return null;
    return { kind: "data_object", canonicalId: makeNodeId("data_object", row.qualified_name), label: String(row.qualified_name), row, evidence: [{ sidecar: "render_data_stars.ndjson", evidenceId: String(row.data_object_id), grade: row.dark_star_state }] };
  }
  if (kind === "data_ray") { const row = l.rays.find((r) => r.ray_id === payload); if (!row) return null; return { kind, canonicalId: makeNodeId("data_ray", row.ray_id), label: `${row.from_file_ref} -> ${row.to_qualified_name}`, row, evidence: [{ sidecar: "render_data_rays.ndjson", evidenceId: String(row.ray_id), span: String(row.from_file_ref), grade: String(row.evidence_tier) }] }; }
  if (kind === "security_primitive") { const row = l.sec.find((p) => p.primitiveId === payload); if (!row) return null; return { kind, canonicalId: makeNodeId("security_primitive", row.primitiveId), label: String(row.kind), row, evidence: [{ sidecar: "render_security_primitives.ndjson", evidenceId: String(row.primitiveId) }] }; }
  if (kind === "scalability_primitive") { const row = l.scale.find((p) => p.primitiveId === payload); if (!row) return null; return { kind, canonicalId: makeNodeId("scalability_primitive", row.primitiveId), label: String(row.kind), row, evidence: [{ sidecar: "render_scalability_primitives.ndjson", evidenceId: String(row.primitiveId) }] }; }
  if (kind === "db_function") return { kind, canonicalId: makeNodeId("db_function", payload), label: payload, row: { target_function_name: payload }, evidence: [{ sidecar: "repo_supabase_rpc_rays.ndjson", evidenceId: `db_function:${payload}` }] };
  if (kind === "function") {
    // Function nodes are PROVEN enclosing symbols from the function-grain join (substrate-backed only).
    const f = l.funcById.get(payload);
    if (!f) return null;
    return { kind, canonicalId: makeNodeId("function", f.symbolId), label: f.name || payload, row: f, evidence: [{ sidecar: "data_ray_code_contexts.ndjson", evidenceId: f.symbolId, span: `${f.file}:${f.range?.startLine ?? ""}`, grade: f.tier || "substrate_resolved" }] };
  }
  return null;
}

// ---------------------------------------------------------------------------
// STEP 1 — common traversal envelope
// ---------------------------------------------------------------------------
const GLOBAL_NOT_CLAIMED = [
  "complete graph not claimed",
  "safe-edit proof not claimed",
  "runtime lineage not claimed",
  "security verdict not claimed",
  "scalability/performance verdict not claimed",
];
function tokensOf(o: any): number { return Math.round(JSON.stringify(o).length / 4); }
function envelope(node: Json, traversal: Json, edges: Json[], gaps: Json[], omitted: Json[], notClaimed: string[], evidence: Json[], unavailable: Json | null): Json {
  const out: Json = {
    node, traversal,
    verified_edges: edges, known_gaps: gaps, omitted_due_to_budget: omitted,
    not_claimed: [...notClaimed, ...GLOBAL_NOT_CLAIMED.filter((g) => !notClaimed.includes(g))],
    unavailable: unavailable, evidence,
    canPresentAsCompleteGraph: false,
  };
  out.approxTokens = tokensOf(out);
  return out;
}
function badNode(nodeId: string): Json {
  return envelope({ id: String(nodeId), type: "unknown_kind", label: String(nodeId), evidence: [] },
    { direction: "both", edgeTypes: [], hops: 0, grain: "file", budget: {} }, [], [], [],
    ["node id could not be resolved to a verified artifact row in this run"], [],
    { requested: "resolve_node", reason: `node id "${nodeId}" is not a supported/resolvable node in v0`, blocked_by: null, grain_available: "file" });
}

// ---- edge builders ----
// accessEdge emits FILE grain by default (preserving file_grain_impact_surface / subgraph / context).
// With {functionGrain:true} it emits FUNCTION grain for rays that have a PROVEN enclosing symbol, and
// falls back to FILE grain for unjoined rays — so an unjoined ray is NEVER labeled function-grain.
function accessEdge(l: Loaded, ray: Json, opts?: { functionGrain?: boolean }): Json {
  const star = l.starById.get(String(ray.to_data_object_id));
  const objNode = makeNodeId("data_object", star ? star.qualified_name : ray.to_qualified_name);
  const js = opts?.functionGrain ? joinedSymbolForRay(l, ray) : null;
  if (js) {
    return { from: makeNodeId("function", js.symbolId), to: objNode, edgeType: "ACCESSES", grain: "function",
      evidence: { sidecar: "data_ray_code_contexts.ndjson", evidenceId: String(ray.ray_id), enclosingSymbolId: js.symbolId, enclosingSymbolName: js.name, enclosingSymbolKind: js.kind, file: js.file, span: `${js.file}:${js.range?.startLine ?? ""}`, grade: String(ray.evidence_tier || ""), codeContextEvidenceTier: js.tier, joinEvidence: "symbol_range_contains_ray_span", operation: ray.operation_kind || null } };
  }
  return { from: makeNodeId("file", ray.from_file_ref), to: objNode, edgeType: "ACCESSES", grain: "file",
    evidence: { sidecar: "render_data_rays.ndjson", evidenceId: String(ray.ray_id), span: String(ray.from_file_ref), grade: String(ray.evidence_tier || ""), operation: ray.operation_kind || null, evidenceGrain: ray.evidence_grain || null } };
}
function invokeEdge(rpc: Json): Json {
  return { from: makeNodeId("file", rpc.source_file_ref), to: makeNodeId("db_function", rpc.target_function_name), edgeType: "INVOKES", grain: "file",
    evidence: { sidecar: "repo_supabase_rpc_rays.ndjson", evidenceId: String(rpc.ray_id), span: String(rpc.source_file_ref), grade: String(rpc.evidence_tier || "accepted_static_rpc_literal") } };
}
function presenceEdge(fromNode: string, kind: "security" | "scalability", p: Json): Json {
  return { from: fromNode, to: makeNodeId(kind === "security" ? "security_primitive" : "scalability_primitive", p.primitiveId),
    edgeType: kind === "security" ? "HAS_SECURITY_PRIMITIVE" : "HAS_SCALABILITY_PRIMITIVE", grain: "presence",
    evidence: { sidecar: kind === "security" ? "render_security_primitives.ndjson" : "render_scalability_primitives.ndjson", evidenceId: String(p.primitiveId), span: p.evidence ? `${p.evidence.file}:${p.evidence.startLine || ""}` : null, grade: String(p.status || "") } };
}
// Proven function->function CALLS edge (true direction always caller->callee; edgeType labels the
// perspective: CALLS = node calls callee; CALLED_BY = caller calls node). Evidence-backed, never name-matched.
function callsEdge(e: Json, perspective: "CALLS" | "CALLED_BY"): Json {
  return { from: makeNodeId("function", e.caller.symbolId), to: makeNodeId("function", e.callee.symbolId),
    edgeType: perspective, grain: "function", callCount: Number(e.callCount || 1), confidence: String(e.confidence || "proven_static"),
    evidence: { sidecar: "calls/v1/calls_edges.ndjson", callerName: e.caller.name, calleeName: e.callee.name, callerFile: e.caller.file, calleeFile: e.callee.file, callSites: Array.isArray(e.callSites) ? e.callSites.slice(0, 3).map((c: Json) => `${c.file}:${c.startLine}`) : [], tier: String(e.tier || ""), joinEvidence: "caller_range_contains_call_span + resolved_callee" } };
}
// A dynamic/unresolved call BOUNDARY involving the node (typed abstain; NEVER a proven edge; kept out
// of verified_edges and never usable as a verified path edge).
function callBoundary(a: Json): Json {
  return { edgeType: "CALLS_UNRESOLVED", from: a.caller ? makeNodeId("function", a.caller.symbolId) : null, targetText: String(a.calleeText || ""), reason: String(a.reason || "unresolved"),
    callSite: a.callSite ? `${a.callSite.file}:${a.callSite.startLine}` : null, evidence: { sidecar: "calls/v1/calls_abstains.ndjson", tier: String(a.tier || ""), callKind: a.callSite?.callKind || null }, not_claimed: "dynamic dispatch / unresolved / external callee — no concrete CALLS edge claimed" };
}
function gapEdge(fromNode: string, u: Json): Json {
  return { from: fromNode, to: makeNodeId("unknown", u.unknownId), edgeType: "HAS_GAP", grain: u.file ? "file" : "repo",
    evidence: { sidecar: "unknowns", evidenceId: String(u.unknownId), span: u.file ? `${u.file}:${(u.range || {}).startLine ?? (u.line ?? "")}` : null, grade: String(u.unknownRole || "unknown") } };
}

// primitives matched to a node (table by qualifiedDataObjectName, file by fileId)
function securityFor(l: Loaded, kind: string, label: string): Json[] {
  if (kind === "data_object") return l.sec.filter((p) => String(p.target?.qualifiedDataObjectName || "").toLowerCase() === label.toLowerCase());
  if (kind === "file") return l.sec.filter((p) => p.target?.fileId === label || (p.evidence && p.evidence.file === label));
  return [];
}
function scalabilityFor(l: Loaded, kind: string, label: string): Json[] {
  if (kind === "data_object") return l.scale.filter((p) => String(p.target?.table || "").toLowerCase() === label.toLowerCase());
  if (kind === "file") return l.scale.filter((p) => p.target?.fileId === label || (p.evidence && p.evidence.file === label));
  return [];
}
function gapsForNode(l: Loaded, kind: string, label: string, cap: number): { gaps: Json[]; total: number } {
  let file: string | null = null;
  if (kind === "file") file = label;
  else if (kind === "data_object") { const e = Object.values(l.index?.byDataObject || {}).find((x: any) => String(x.canonicalDataObjectKey).toLowerCase() === label.toLowerCase()); file = e && (e as any).files && (e as any).files[0] ? (e as any).files[0] : null; }
  if (!file) { const u = listUnknowns(l.runRoot, { limit: cap, tier: "verified" }); return { gaps: (u.ranked || []).slice(0, cap), total: u.totalUnknowns || 0 }; }
  const u = listUnknowns(l.runRoot, { scope: { file }, limit: 200, tier: "verified" });
  return { gaps: (u.ranked || []).slice(0, cap), total: u.totalUnknowns || (u.ranked || []).length };
}

const FILE_GRAIN_NOT_CLAIMED = "function-grain access not resolved: DATA rays for this run are file_span_only and have no enclosingSymbolId; files touching this node are shown, functions are not claimed";
const FUNCTION_GRAIN_PARTIAL = "function-grain shown where a substrate-backed callable symbol range contains the ray span; the function list is NOT complete while any file-grain (unjoined) ray remains";
function residualFileGrainNote(n: number): string { return `function-grain not resolved for ${n} unjoined ray(s) (file_span_only / code_context_gap, no enclosing symbol); those edges remain file-grain and are not claimed as functions`; }
const INVOKES_NOT_CLAIMED = "DB function table effects not resolved: SQL function body resolver not present in v0; INVOKES means a file calls a DB function by name only";
const PRESENCE_NOT_CLAIMED = "primitive presence is not a security/scalability verdict: presence does not imply enforcement, correctness, coverage, latency, or performance impact";

// ---------------------------------------------------------------------------
// STEP 3 — TOOLS
// ---------------------------------------------------------------------------
export function getNeighbors(target: string, nodeId: string, opts?: { edgeTypes?: string[]; direction?: string; limit?: number }): Json {
  const l = load(target); const n = resolveNode(l, nodeId); if (!n) return badNode(nodeId);
  const direction = opts?.direction || "both"; const limit = Math.min(opts?.limit ?? 25, 200);
  const reqTypes = opts?.edgeTypes;
  // REFERENCES remain unavailable: language_references are broader than calls and are NEVER converted
  // into CALLS. CALLS/CALLED_BY are now served (SCIP Calls Serving v0) for function nodes only.
  if (reqTypes && reqTypes.some((t) => /^REFERENCES$/i.test(t))) {
    return envelope({ id: n.canonicalId, type: n.kind, label: n.label, evidence: n.evidence }, { direction, edgeTypes: reqTypes, hops: 1, grain: "file", budget: { limit } }, [], [], [],
      ["language_references are not treated as CALLS"], [],
      { requested: "REFERENCES", reason: "REFERENCES traversal is not served (references are broader than calls and are never converted into calls); use CALLS on a function node for verified static calls", blocked_by: "not_a_calls_layer", grain_available: "file" });
  }
  const edges: Json[] = []; const omitted: Json[] = []; const notClaimed: string[] = []; let grain = "file";
  const dynamicBoundaries: Json[] = [];
  const allow = (t: string) => !reqTypes || reqTypes.map((x) => x.toUpperCase()).includes(t);
  // Budget is PER edge type, so one large edge type (e.g. ACCESSES) never starves another
  // (e.g. INVOKES). The remainder of any type is recorded in omitted_due_to_budget (no silent loss).
  const push = (arr: Json[], list: Json[]) => { list.slice(0, limit).forEach((e) => arr.push(e)); list.slice(limit).forEach((e) => omitted.push({ kind: "edge", id: e.to, reason: `${e.edgeType} per-type limit (${limit}) reached` })); };

  if (n.kind === "data_object") {
    grain = "table";
    if (allow("ACCESSES") && (direction === "incoming" || direction === "both")) {
      const incoming = l.rays.filter((r) => String(r.to_data_object_id) === String(n.row!.data_object_id) || String(r.to_qualified_name).toLowerCase() === n.label.toLowerCase()).map((r) => accessEdge(l, r, { functionGrain: true }));
      push(edges, incoming);
      const fileN = incoming.filter((e) => e.grain === "file").length, fnN = incoming.filter((e) => e.grain === "function").length;
      if (fnN === 0) { if (incoming.length) notClaimed.push(FILE_GRAIN_NOT_CLAIMED); }
      else { notClaimed.push(FUNCTION_GRAIN_PARTIAL); if (fileN > 0) notClaimed.push(residualFileGrainNote(fileN)); }
    }
    if (allow("HAS_SECURITY_PRIMITIVE")) { const s = securityFor(l, n.kind, n.label).map((p) => presenceEdge(n.canonicalId, "security", p)); if (s.length) { push(edges, s); notClaimed.push(PRESENCE_NOT_CLAIMED); } }
    if (allow("HAS_SCALABILITY_PRIMITIVE")) { const s = scalabilityFor(l, n.kind, n.label).map((p) => presenceEdge(n.canonicalId, "scalability", p)); if (s.length) { push(edges, s); if (!notClaimed.includes(PRESENCE_NOT_CLAIMED)) notClaimed.push(PRESENCE_NOT_CLAIMED); } }
  } else if (n.kind === "file") {
    if (allow("ACCESSES") && (direction === "outgoing" || direction === "both")) {
      const out = l.rays.filter((r) => String(r.from_file_ref) === n.label || String(r.from_file_id) === String(n.row!.file_id)).map((r) => accessEdge(l, r, { functionGrain: true }));
      push(edges, out);
      const fileN = out.filter((e) => e.grain === "file").length, fnN = out.filter((e) => e.grain === "function").length;
      if (fnN === 0) { if (out.length) notClaimed.push(FILE_GRAIN_NOT_CLAIMED); }
      else { notClaimed.push(FUNCTION_GRAIN_PARTIAL); if (fileN > 0) notClaimed.push(residualFileGrainNote(fileN)); }
    }
    if (allow("INVOKES") && (direction === "outgoing" || direction === "both")) {
      const inv = l.rpc.filter((r) => String(r.source_file_ref) === n.label).map((r) => invokeEdge(r));
      push(edges, inv); if (inv.length) notClaimed.push(INVOKES_NOT_CLAIMED);
    }
    if (allow("HAS_SECURITY_PRIMITIVE")) { const s = securityFor(l, n.kind, n.label).map((p) => presenceEdge(n.canonicalId, "security", p)); if (s.length) { push(edges, s); notClaimed.push(PRESENCE_NOT_CLAIMED); } }
    if (allow("HAS_SCALABILITY_PRIMITIVE")) { const s = scalabilityFor(l, n.kind, n.label).map((p) => presenceEdge(n.canonicalId, "scalability", p)); if (s.length) { push(edges, s); if (!notClaimed.includes(PRESENCE_NOT_CLAIMED)) notClaimed.push(PRESENCE_NOT_CLAIMED); } }
  } else if (n.kind === "function") {
    grain = "function";
    const fid = parseNodeId(n.canonicalId).payload;
    // CALLS = functions this function proven-statically calls (outgoing)
    if (allow("CALLS") && (direction === "outgoing" || direction === "both")) push(edges, (l.calleesByCaller.get(fid) || []).map((e) => callsEdge(e, "CALLS")));
    // CALLED_BY = functions that proven-statically call this function (incoming)
    if (allow("CALLED_BY") && (direction === "incoming" || direction === "both")) push(edges, (l.callersByCallee.get(fid) || []).map((e) => callsEdge(e, "CALLED_BY")));
    // ACCESSES = DATA the function touches (function-grain data join), unchanged semantics
    if (allow("ACCESSES")) {
      const fnRays = l.rays.filter((r) => { const js = joinedSymbolForRay(l, r); return js && js.symbolId === fid; }).map((r) => accessEdge(l, r, { functionGrain: true }));
      if (fnRays.length) push(edges, fnRays);
    }
    // DYNAMIC_CALL_BOUNDARIES — typed abstains involving this function (kept OUT of verified_edges)
    if (allow("CALLS_UNRESOLVED")) (l.abstainsByCaller.get(fid) || []).slice(0, limit).forEach((a) => dynamicBoundaries.push(callBoundary(a)));
    if (edges.some((e) => e.edgeType === "CALLS" || e.edgeType === "CALLED_BY")) notClaimed.push("verified static CALLS only (direct resolved calls); not a runtime or complete call graph");
    if (dynamicBoundaries.length) notClaimed.push("dynamic dispatch / unresolved call boundaries are NOT proven CALLS edges and do not participate in verified paths");
  }
  // HAS_GAP
  let gaps: Json[] = [];
  if (allow("HAS_GAP")) { const g = gapsForNode(l, n.kind, n.label, 5); gaps = g.gaps.map((u: Json) => ({ gapType: u.unknownRole || "unknown", node: makeNodeId("unknown", u.unknownId), reason: (u.observedEvidence || {}).observedName || u.unknownRole || "analysis stopped here, not absence", scope: u.file ? "file" : "repo", evidence: [{ sidecar: "unknowns", evidenceId: u.unknownId, span: u.file ? `${u.file}:${(u.range || {}).startLine ?? ""}` : null }] })); if (g.total > gaps.length) omitted.push({ kind: "gap", id: `${gaps.length}_of_${g.total}`, reason: "gap limit reached; use gaps_near for the full role-ranked list" }); }

  const defaultTypes = n.kind === "function"
    ? ["CALLS", "CALLED_BY", "ACCESSES", "CALLS_UNRESOLVED", "HAS_GAP"]
    : ["ACCESSES", "INVOKES", "HAS_GAP", "HAS_SECURITY_PRIMITIVE", "HAS_SCALABILITY_PRIMITIVE"];
  const env = envelope({ id: n.canonicalId, type: n.kind, label: n.label, evidence: n.evidence },
    { direction, edgeTypes: reqTypes || defaultTypes, hops: 1, grain, budget: { limit } },
    edges, gaps, omitted, notClaimed, n.evidence, null);
  if (n.kind === "function") env.dynamic_call_boundaries = dynamicBoundaries;
  return env;
}

export function subgraphAround(target: string, nodeId: string, opts?: { hops?: number; edgeTypes?: string[]; budget?: { maxEdges?: number } }): Json {
  const l = load(target); const n = resolveNode(l, nodeId); if (!n) return badNode(nodeId);
  const hops = Math.min(Math.max(opts?.hops ?? 1, 1), 2); const edgeTypes = (opts?.edgeTypes || ["ACCESSES"]).map((x) => x.toUpperCase());
  if (edgeTypes.some((t) => /CALLS|REFERENCES/.test(t))) return envelope({ id: n.canonicalId, type: n.kind, label: n.label, evidence: n.evidence }, { direction: "both", edgeTypes, hops, grain: "file", budget: {} }, [], [], [], ["function call graph not served in v0", "language_references are not treated as CALLS"], [], { requested: "CALLS", reason: "CALLS traversal not served in v0", blocked_by: "SCIP Calls Serving v0", grain_available: "file" });
  const maxEdges = opts?.budget?.maxEdges ?? 60; const edges: Json[] = []; const omitted: Json[] = []; const seenFiles = new Set<string>(); const seenObjs = new Set<string>();
  const addAccess = (rays: Json[]) => { for (const r of rays) { if (edges.length >= maxEdges) { omitted.push({ kind: "edge", id: String(r.ray_id), reason: "subgraph edge budget reached" }); continue; } edges.push(accessEdge(l, r)); seenFiles.add(String(r.from_file_ref)); seenObjs.add(String(r.to_data_object_id)); } };
  // hop 1
  if (n.kind === "data_object") addAccess(l.rays.filter((r) => String(r.to_data_object_id) === String(n.row!.data_object_id) || String(r.to_qualified_name).toLowerCase() === n.label.toLowerCase()));
  else if (n.kind === "file") addAccess(l.rays.filter((r) => String(r.from_file_ref) === n.label));
  // hop 2 (only across the SAME supported ACCESSES edge; no synthesis, no CALLS/function hop)
  if (hops >= 2 && edgeTypes.includes("ACCESSES")) {
    if (n.kind === "data_object") { for (const f of [...seenFiles]) addAccess(l.rays.filter((r) => String(r.from_file_ref) === f && String(r.to_data_object_id) !== String(n.row!.data_object_id))); }
    else if (n.kind === "file") { for (const o of [...seenObjs]) addAccess(l.rays.filter((r) => String(r.to_data_object_id) === o && String(r.from_file_ref) !== n.label)); }
  }
  return envelope({ id: n.canonicalId, type: n.kind, label: n.label, evidence: n.evidence }, { direction: "both", edgeTypes, hops, grain: n.kind === "data_object" ? "table" : "file", budget: { maxEdges } }, edges, [], omitted, [FILE_GRAIN_NOT_CLAIMED, "file/table subgraph only; no traversal through CALLS or function nodes"], n.evidence, null);
}

export function fileGrainImpactSurface(target: string, dataObjectId: string, opts?: { budget?: { maxFiles?: number } }): Json {
  const l = load(target); const n = resolveNode(l, dataObjectId);
  if (!n || n.kind !== "data_object") return badNode(dataObjectId);
  const cap = opts?.budget?.maxFiles ?? 50;
  const rays = l.rays.filter((r) => String(r.to_data_object_id) === String(n.row!.data_object_id) || String(r.to_qualified_name).toLowerCase() === n.label.toLowerCase());
  const byFile = new Map<string, Json[]>(); for (const r of rays) { const f = String(r.from_file_ref); (byFile.get(f) || byFile.set(f, []).get(f)!).push(r); }
  const edges: Json[] = []; const omitted: Json[] = []; let i = 0;
  for (const [, frs] of byFile) { if (i++ < cap) for (const r of frs) edges.push(accessEdge(l, r)); else omitted.push({ kind: "node", id: makeNodeId("file", frs[0].from_file_ref), reason: "impact-surface file budget reached" }); }
  const g = gapsForNode(l, "data_object", n.label, 5);
  const gaps = g.gaps.map((u: Json) => ({ gapType: u.unknownRole || "unknown", node: makeNodeId("unknown", u.unknownId), reason: (u.observedEvidence || {}).observedName || "analysis stopped here, not absence", scope: u.file ? "file" : "repo", evidence: [{ sidecar: "unknowns", evidenceId: u.unknownId }] }));
  if (g.total > gaps.length) omitted.push({ kind: "gap", id: `${gaps.length}_of_${g.total}`, reason: "gap limit reached" });
  // File-grain stays the answer; additionally summarize how many rays joined to a proven function.
  const joinedFns = new Set<string>(); let unresolvedFileGrainRayCount = 0;
  for (const r of rays) { const js = joinedSymbolForRay(l, r); if (js) joinedFns.add(js.symbolId); else unresolvedFileGrainRayCount += 1; }
  const functionPreview = [...joinedFns].slice(0, 8).map((id) => ({ functionNode: makeNodeId("function", id), name: l.funcById.get(id)?.name ?? id }));
  const notClaimed = unresolvedFileGrainRayCount > 0
    ? [`${unresolvedFileGrainRayCount} ray(s) touching ${n.label} are file_span_only (no enclosing symbol); function list is not complete`, "this is the file-grain impact surface, not a complete impact graph"]
    : ["this is the file-grain impact surface, not a complete impact graph; use functions_touching_table for proven function-grain"];
  const env = envelope({ id: n.canonicalId, type: "data_object", label: n.label, evidence: n.evidence },
    { direction: "incoming", edgeTypes: ["ACCESSES"], hops: 1, grain: "file", budget: { maxFiles: cap } }, edges, gaps, omitted,
    notClaimed, n.evidence, null);
  env.joinedFunctionCount = joinedFns.size;
  env.unresolvedFileGrainRayCount = unresolvedFileGrainRayCount;
  env.functionPreview = functionPreview;
  return env;
}

export function gapsNear(target: string, nodeId: string, opts?: { limit?: number }): Json {
  const l = load(target); const n = resolveNode(l, nodeId); if (!n) return badNode(nodeId);
  const cap = Math.min(opts?.limit ?? 30, 200);
  let res: Json;
  if (n.kind === "file") res = unknownsNear(l.runRoot, { file: n.label }, { limit: cap });
  else { const g = gapsForNode(l, n.kind, n.label, cap); res = { total: g.total, returned: g.gaps.length, byRole: {}, ranked: g.gaps }; }
  const ranked: Json[] = res.ranked || Object.values(res.byRole || {}).flatMap((r: any) => r.items || []);
  const total = res.total || ranked.length; const returned = Math.min(ranked.length, cap);
  const edges = ranked.slice(0, cap).map((u: Json) => gapEdge(n.canonicalId, u));
  const gaps = ranked.slice(0, cap).map((u: Json) => ({ gapType: u.unknownRole || u.role || "unknown", node: makeNodeId("unknown", u.unknownId), reason: u.name || (u.observedEvidence || {}).observedName || "analysis stopped here, not absence", scope: u.file ? "file" : "repo", evidence: [{ sidecar: "unknowns", evidenceId: u.unknownId, span: u.file ? `${u.file}:${u.line ?? (u.range || {}).startLine ?? ""}` : null }] }));
  const omitted = total > returned ? [{ kind: "gap", id: `${returned}_of_${total}`, reason: "limit reached; raise limit for more" }] : [];
  return envelope({ id: n.canonicalId, type: n.kind, label: n.label, evidence: n.evidence }, { direction: "outgoing", edgeTypes: ["HAS_GAP"], hops: 1, grain: n.kind === "file" ? "file" : n.kind === "data_object" ? "table" : "repo", budget: { limit: cap } }, edges, gaps, omitted, ["unknown = analysis stopped here, not proof of absence"], n.evidence, null);
}

export function presenceNeighbors(target: string, nodeId: string, opts?: { kind?: "security" | "scalability" | "both" }): Json {
  const l = load(target); const n = resolveNode(l, nodeId); if (!n) return badNode(nodeId);
  const which = opts?.kind || "both"; const edges: Json[] = []; const notClaimed: string[] = [PRESENCE_NOT_CLAIMED];
  if (which !== "scalability") securityFor(l, n.kind, n.label).forEach((p) => edges.push(presenceEdge(n.canonicalId, "security", p)));
  if (which !== "security") scalabilityFor(l, n.kind, n.label).forEach((p) => edges.push(presenceEdge(n.canonicalId, "scalability", p)));
  return envelope({ id: n.canonicalId, type: n.kind, label: n.label, evidence: n.evidence }, { direction: "outgoing", edgeTypes: ["HAS_SECURITY_PRIMITIVE", "HAS_SCALABILITY_PRIMITIVE"], hops: 1, grain: "presence", budget: {} }, edges, [], [], notClaimed, n.evidence, null);
}

export function contextForChange(target: string, nodeId: string, opts?: { changeType?: string; budget?: { maxEdges?: number } }): Json {
  const l = load(target); const n = resolveNode(l, nodeId); if (!n) return badNode(nodeId);
  // assemble verified neighbors + gaps + presence as an agent change-context packet (file grain).
  const neigh = getNeighbors(target, n.canonicalId, { limit: opts?.budget?.maxEdges ?? 40 });
  const pres = presenceNeighbors(target, n.canonicalId);
  const edges = [...neigh.verified_edges, ...pres.verified_edges];
  const notClaimed = [
    "this change context does not prove a safe edit",
    "this is not a complete blast radius",
    "function-grain impact not resolved in v0 (file_span_only DATA rays, no enclosingSymbolId)",
    ...(edges.some((e) => e.edgeType === "INVOKES") ? [INVOKES_NOT_CLAIMED] : []),
    ...(pres.verified_edges.length ? [PRESENCE_NOT_CLAIMED] : []),
  ];
  return envelope({ id: n.canonicalId, type: n.kind, label: n.label, evidence: n.evidence }, { direction: "both", edgeTypes: ["ACCESSES", "INVOKES", "HAS_GAP", "HAS_SECURITY_PRIMITIVE", "HAS_SCALABILITY_PRIMITIVE"], hops: 1, grain: n.kind === "data_object" ? "table" : "file", budget: { maxEdges: opts?.budget?.maxEdges ?? 40 } }, edges, neigh.known_gaps, [...neigh.omitted_due_to_budget], notClaimed, n.evidence, null);
}

// ---------------------------------------------------------------------------
// STEP 5 — explicitly UNSUPPORTED operations (honest unavailable envelope, never degrade)
// ---------------------------------------------------------------------------
function unavailableEnvelope(target: string, nodeId: string, requested: string, reason: string, blockedBy: string, extraNotClaimed: string[]): Json {
  let node: Json = { id: String(nodeId), type: "unknown_kind", label: String(nodeId), evidence: [] };
  try { const l = load(target); const n = resolveNode(l, nodeId); if (n) node = { id: n.canonicalId, type: n.kind, label: n.label, evidence: n.evidence }; } catch { /* keep */ }
  return envelope(node, { direction: "both", edgeTypes: [], hops: 1, grain: "file", budget: {} }, [], [], [], extraNotClaimed, [],
    { requested, reason, blocked_by: blockedBy, grain_available: "file" });
}
// Function-grain ACCESSES touching a table, from the Function-Grain Data Access Join. Returns PROVEN
// function nodes where rays joined to an enclosing callable; residual unjoined rays are reported as
// counts (never hidden) and not_claimed states the function list is incomplete when residual > 0. If
// ZERO rays joined, returns an honest empty/unavailable envelope — NOT a claim that no functions touch.
export function functionsTouchingTable(target: string, dataObjectId: string): Json {
  const l = load(target); const n = resolveNode(l, dataObjectId);
  if (!n || n.kind !== "data_object") return badNode(dataObjectId);
  const rays = l.rays.filter((r) => String(r.to_data_object_id) === String(n.row!.data_object_id) || String(r.to_qualified_name).toLowerCase() === n.label.toLowerCase());
  const byFn = new Map<string, { sym: JoinedSymbol; ops: Set<string>; files: Set<string>; rayCount: number }>();
  let residualUnresolvedRayCount = 0; const residualFiles = new Set<string>();
  for (const r of rays) {
    const js = joinedSymbolForRay(l, r);
    if (!js) { residualUnresolvedRayCount += 1; residualFiles.add(String(r.from_file_ref)); continue; }
    const e = byFn.get(js.symbolId) || { sym: js, ops: new Set<string>(), files: new Set<string>(), rayCount: 0 };
    if (r.operation_kind) e.ops.add(String(r.operation_kind));
    e.files.add(js.file); e.rayCount += 1; byFn.set(js.symbolId, e);
  }
  if (byFn.size === 0) {
    return envelope({ id: n.canonicalId, type: "data_object", label: n.label, evidence: n.evidence },
      { direction: "incoming", edgeTypes: ["ACCESSES"], hops: 1, grain: "function", budget: {} }, [], [], [],
      [`${rays.length} ray(s) touch ${n.label} but none resolved to a substrate-backed enclosing callable; function-grain not available for this table`, "file-grain is available via file_grain_impact_surface", "this is NOT a claim that no functions touch the table"], n.evidence,
      { requested: "functions_touching_table", reason: `no DATA ray touching ${n.label} resolved to an enclosing callable symbol (function-grain join produced 0 functions)`, blocked_by: "Function-Grain Data Access Join v0", grain_available: "file" });
  }
  const edges = [...byFn.values()].map((e) => ({ from: makeNodeId("function", e.sym.symbolId), to: n.canonicalId, edgeType: "ACCESSES", grain: "function",
    operations: [...e.ops].sort(), rayCount: e.rayCount, files: [...e.files].sort(),
    evidence: { sidecar: "data_ray_code_contexts.ndjson", enclosingSymbolId: e.sym.symbolId, enclosingSymbolName: e.sym.name, enclosingSymbolKind: e.sym.kind, file: e.sym.file, codeContextEvidenceTier: e.sym.tier, joinEvidence: "symbol_range_contains_ray_span" } }));
  const notClaimed: string[] = [];
  if (residualUnresolvedRayCount > 0) notClaimed.push(`function list is NOT complete: ${residualUnresolvedRayCount} ray(s) across ${residualFiles.size} file(s) touching ${n.label} remain file_span_only with no enclosing symbol`);
  notClaimed.push("data-access function-grain (a function touches this table); NOT a function call graph and NOT runtime lineage");
  const env = envelope({ id: n.canonicalId, type: "data_object", label: n.label, evidence: n.evidence },
    { direction: "incoming", edgeTypes: ["ACCESSES"], hops: 1, grain: "function", budget: {} }, edges, [], [], notClaimed, n.evidence, null);
  env.functionCount = edges.length;
  env.residualUnresolvedRayCount = residualUnresolvedRayCount;
  env.residualUnresolvedFileCount = residualFiles.size;
  return env;
}
// callers_of(function:X): direct PROVEN static callers. Dynamic-dispatch callers are NOT reverse-
// attributable in v0 (a dynamic call site does not resolve its callee, so it cannot be listed as a
// caller of X) — stated honestly, never fabricated.
export function callersOf(target: string, fnId: string, opts?: { limit?: number }): Json {
  const l = load(target); const n = resolveNode(l, fnId); if (!n || n.kind !== "function") return badNode(fnId);
  const fid = parseNodeId(n.canonicalId).payload; const limit = Math.min(opts?.limit ?? 50, 200);
  const all = (l.callersByCallee.get(fid) || []).map((e) => callsEdge(e, "CALLED_BY"));
  const edges = all.slice(0, limit); const omitted = all.slice(limit).map((e) => ({ kind: "edge", id: e.from, reason: `callers per-type limit (${limit}) reached` }));
  return envelope({ id: n.canonicalId, type: n.kind, label: n.label, evidence: n.evidence }, { direction: "incoming", edgeTypes: ["CALLED_BY"], hops: 1, grain: "function", budget: { limit } }, edges, [], omitted,
    ["verified static callers only (direct resolved calls)", "dynamic-dispatch callers are not reverse-attributable in v0", "not a complete or runtime caller set"], n.evidence, null);
}
// callees_of(function:X): direct PROVEN static callees + this function's dynamic/unresolved callee
// boundaries (its own call sites whose target was not statically proven).
export function calleesOf(target: string, fnId: string, opts?: { limit?: number }): Json {
  const l = load(target); const n = resolveNode(l, fnId); if (!n || n.kind !== "function") return badNode(fnId);
  const fid = parseNodeId(n.canonicalId).payload; const limit = Math.min(opts?.limit ?? 50, 200);
  const all = (l.calleesByCaller.get(fid) || []).map((e) => callsEdge(e, "CALLS"));
  const edges = all.slice(0, limit); const omitted = all.slice(limit).map((e) => ({ kind: "edge", id: e.to, reason: `callees per-type limit (${limit}) reached` }));
  const boundaries = (l.abstainsByCaller.get(fid) || []).slice(0, limit).map((a) => callBoundary(a));
  const env = envelope({ id: n.canonicalId, type: n.kind, label: n.label, evidence: n.evidence }, { direction: "outgoing", edgeTypes: ["CALLS"], hops: 1, grain: "function", budget: { limit } }, edges, [], omitted,
    ["verified static callees only (direct resolved calls)", ...(boundaries.length ? ["dynamic dispatch / unresolved callee boundaries are listed separately and are NOT proven edges"] : [])], n.evidence, null);
  env.dynamic_call_boundaries = boundaries;
  return env;
}
// function_impact_surface(function:X): what functions may need review if X changes — reverse traversal
// over PROVEN CALLS edges only (callers, callers-of-callers, …), budget-bounded. Dynamic dispatch is a
// boundary note, never a proven path edge; external callers are not invented.
export function functionImpactSurface(target: string, fnId: string, opts?: { hops?: number; budget?: { maxNodes?: number } }): Json {
  const l = load(target); const n = resolveNode(l, fnId); if (!n || n.kind !== "function") return badNode(fnId);
  const fid = parseNodeId(n.canonicalId).payload;
  const maxHops = Math.min(Math.max(opts?.hops ?? 4, 1), 8); const maxNodes = opts?.budget?.maxNodes ?? 200;
  const edges: Json[] = []; const omitted: Json[] = []; const seen = new Set<string>([fid]); const byHop: Record<number, string[]> = {};
  let frontier = [fid]; let budgetHit = false;
  for (let hop = 1; hop <= maxHops && frontier.length > 0 && !budgetHit; hop += 1) {
    const next: string[] = [];
    for (const cur of frontier) {
      for (const e of l.callersByCallee.get(cur) || []) {
        const callerId = String(e.caller.symbolId);
        if (seen.has(callerId)) continue;
        if (seen.size >= maxNodes) { budgetHit = true; omitted.push({ kind: "node", id: makeNodeId("function", callerId), reason: `impact-surface node budget (${maxNodes}) reached` }); break; }
        seen.add(callerId); next.push(callerId); (byHop[hop] ||= []).push(makeNodeId("function", callerId));
        edges.push({ ...callsEdge(e, "CALLED_BY"), hop });
      }
      if (budgetHit) break;
    }
    frontier = next;
  }
  const boundaryCount = (l.abstainsByCaller.get(fid) || []).length;
  const env = envelope({ id: n.canonicalId, type: n.kind, label: n.label, evidence: n.evidence }, { direction: "incoming", edgeTypes: ["CALLED_BY"], hops: maxHops, grain: "function", budget: { maxNodes } }, edges, [], omitted,
    ["reverse PROVEN CALLS traversal only (who may need review if this changes)", "dynamic dispatch boundaries are NOT traversed as proven path edges", "external/unindexed callers are not invented", "not a complete or runtime impact set"], n.evidence, null);
  env.directCallers = (byHop[1] || []).length;
  env.transitiveCallersByHop = Object.fromEntries(Object.entries(byHop).map(([h, ids]) => [h, ids.length]));
  env.totalImpactedFunctions = seen.size - 1;
  env.dynamicBoundaryNote = boundaryCount > 0 ? `${boundaryCount} dynamic/unresolved call site(s) originate in ${n.label}; reverse impact through dynamic dispatch is not statically proven` : null;
  return env;
}
// shortest_verified_path(function:A, function:B): a STATICALLY VERIFIED call path A->…->B using PROVEN
// CALLS edges ONLY (BFS). Dynamic-abstain edges never participate. Not a runtime/execution path.
export function shortestVerifiedPath(target: string, fromId: string, toId: string, opts?: { budget?: { maxNodes?: number } }): Json {
  const l = load(target); const a = resolveNode(l, fromId); const b = resolveNode(l, toId);
  if (!a || a.kind !== "function") return badNode(fromId);
  if (!b || b.kind !== "function") return badNode(toId);
  const src = parseNodeId(a.canonicalId).payload, dst = parseNodeId(b.canonicalId).payload;
  const maxNodes = opts?.budget?.maxNodes ?? 5000;
  const prev = new Map<string, Json>(); const seen = new Set<string>([src]); let frontier = [src]; let found = false; let budgetHit = false;
  while (frontier.length > 0 && !found && !budgetHit) {
    const next: string[] = [];
    for (const cur of frontier) {
      if (cur === dst) { found = true; break; }
      for (const e of l.calleesByCaller.get(cur) || []) {
        const ce = String(e.callee.symbolId);
        if (seen.has(ce)) continue;
        if (seen.size >= maxNodes) { budgetHit = true; break; }
        seen.add(ce); prev.set(ce, e); next.push(ce);
      }
      if (budgetHit) break;
    }
    frontier = next;
  }
  const node = { id: a.canonicalId, type: a.kind, label: a.label, evidence: a.evidence };
  const traversal = { direction: "outgoing" as const, edgeTypes: ["CALLS"], hops: 0, grain: "function", budget: { maxNodes }, to: b.canonicalId };
  if (seen.has(dst) || src === dst) {
    // reconstruct
    const pathEdges: Json[] = []; let cur = dst;
    while (cur !== src) { const e = prev.get(cur); if (!e) break; pathEdges.unshift(callsEdge(e, "CALLS")); cur = String(e.caller.symbolId); }
    const env = envelope(node, { ...traversal, hops: pathEdges.length }, pathEdges, [], [], ["statically verified call path (proven CALLS edges only); NOT a runtime/execution path", "presence of a verified path does not prove it is the only path or that it executes"], a.evidence, null);
    env.pathFound = true; env.pathLength = pathEdges.length;
    return env;
  }
  // no proven path; note if a dynamic boundary exists anywhere reachable from src
  const dynReachable = (l.abstainsByCaller.get(src) || []).length > 0;
  const env = envelope(node, traversal, [], [], budgetHit ? [{ kind: "node", id: "budget", reason: `path search node budget (${maxNodes}) reached` }] : [],
    [dynReachable
      ? "No fully statically verified path found; dynamic dispatch/unresolved boundary prevents proof of a path"
      : "No statically verified call path found between these functions in the proven CALLS graph", "dynamic-abstain edges are never counted as a verified path"], a.evidence,
    { requested: "shortest_verified_path", reason: `no proven static CALLS path from ${a.label} to ${b.label}`, blocked_by: dynReachable ? "dynamic_dispatch_boundary" : null, grain_available: "function" });
  env.pathFound = false;
  return env;
}
export function dbFunctionTableEffects(target: string, dbFunctionId: string): Json {
  return unavailableEnvelope(target, dbFunctionId, "db_function_table_effects", "which tables this DB function reads/writes is not served in v0; INVOKES records the function name only", "SQL Function Body Resolver v0", ["INVOKES is file -> db_function by name only", "DB function table effects not resolved in v0"]);
}
// akasha.calls — CALLS traversal around a function node (proven CALLS + CALLED_BY + dynamic boundaries).
export function callsTraversal(target: string, nodeId: string): Json {
  const l = load(target); const n = resolveNode(l, nodeId);
  if (!n) return badNode(nodeId);
  if (n.kind !== "function") {
    return unavailableEnvelope(target, nodeId, "CALLS", "CALLS is a function->function relation; request it on a function:<symbolId> node", "not_applicable_to_node_kind", ["CALLS applies to function nodes only", "language_references are not treated as CALLS"]);
  }
  return getNeighbors(target, n.canonicalId, { edgeTypes: ["CALLS", "CALLED_BY", "CALLS_UNRESOLVED"] });
}
