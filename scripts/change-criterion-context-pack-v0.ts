// Akasha Change-Criterion Context Pack v0 — READ-ONLY composition over the existing serving primitives.
//
// "I am changing X. What context should I read?" -> a bounded, evidence-backed, tiered pack:
//   MUST_READ  (direct verified dependencies)   SHOULD_READ (1-hop / blast radius)
//   MAYBE_READ (weak structural)                GAPS (typed per-criterion abstains)
//   UNAVAILABLE + NOT_CLAIMED                     _meta provenance (repo/run/commit)
//
// This is COMPOSITION of file-grain-verified-neighbors-v0 primitives (who_calls / what_it_calls /
// functions_touching_table / function_impact_surface / get_neighbors / gaps_near). It is NOT new
// extraction, NOT formal program slicing, NOT a PDG/CPG, NOT an LLM path. Every item carries why+evidence
// and traces to a primitive; nothing is invented; canPresentAsCompleteGraph stays false. The ONE new piece
// is an honest name->node resolver (load-time group-bys over existing indexes) that NEVER first-matches a
// collision — it returns ambiguous candidates instead.

import fs from "node:fs";
import path from "node:path";
import {
  load, type Loaded, makeNodeId, parseNodeId,
  callersOf, calleesOf, functionsTouchingTable, functionImpactSurface, getNeighbors, gapsNear,
} from "./file-grain-verified-neighbors-v0";
import { buildCoverageLedger, type CoverageLedger } from "./coverage-ledger-v0";
import { mapReason, type Ceiling } from "./lib/gap-capability-registry-v0";

type Json = Record<string, any>;

export type CriterionKind = "function" | "file" | "symbol" | "model" | "table";

export interface EvidenceRef { filePath?: string; line?: number; endLine?: number; symbolId?: string; dataObjectId?: string; scan_run_id?: string; sourceTool?: string; }
export interface ContextItem {
  id: string;
  kind: "function" | "file" | "symbol" | "model" | "table" | "data_ray" | "call_edge" | "data_access" | "gap";
  tier: "must" | "should" | "maybe";
  distance: number;
  why: string;
  edgeKind?: string;
  rank?: number;
  rankReason?: string[];
  centrality?: number;
  evidence: EvidenceRef[];
}
// Per-tier pagination metadata. Replaces the old vague `omitted_due_to_budget` blob with an explicit,
// non-overlapping page contract: slicing [offset, offset+returned) across pages recovers the full tier.
export interface TierPage { total_count: number; returned_count: number; offset: number; next_offset: number; has_more: boolean; }
export interface GapItem {
  // Stable, DECODABLE id for an addressable gap an external agent can propose a resolution against (via
  // akasha.propose_resolution). Encodes {kind, file, line} so the deterministic verifier can recover the
  // call site WITHOUT trusting the proposal. Present ONLY on PROPOSABLE site-addressable gaps — a gap the
  // verifier cannot deliver a verdict for carries no gap_id (product invariant: no advertised fillability
  // the verifier cannot deliver).
  gap_id?: string;
  kind: "dynamic_call" | "unresolved_ref" | "unindexed_callee" | "non_callable_target" | "external" | "residual_ray" | "surface_unavailable" | "ambiguous_resolution" | "not_found";
  at?: { filePath?: string; line?: number; symbolId?: string };
  count?: number;
  message: string;
  evidence?: EvidenceRef[];
  // ---- capability envelope (registry-sourced; closes the abstain→propose loop in the payload, §1.2) ----
  proposable?: boolean;
  ceiling?: Ceiling;
  writer_tool?: string | null;
  blocked_by?: string | null;
  why_not_confirmable?: string | null;
  future_verifier?: string | null;
}

// Deterministic, decodable gap id: gap:v0:<kind>:<base64url(file)>:<line>. Self-describing so the verifier
// recovers the call site from the id alone (no criterion re-derivation, no proposal trust).
export function makeGapId(kind: string, filePath?: string, line?: number): string {
  const f = Buffer.from(String(filePath || "")).toString("base64url");
  return `gap:v0:${kind}:${f}:${Number.isFinite(Number(line)) ? Number(line) : 0}`;
}
export function parseGapId(gapId: string): { kind: string; filePath: string; line: number } | null {
  const m = /^gap:v0:([^:]+):([^:]*):(\d+)$/.exec(String(gapId || ""));
  if (!m) return null;
  let filePath = ""; try { filePath = Buffer.from(m[2]!, "base64url").toString("utf8"); } catch { return null; }
  return { kind: m[1]!, filePath, line: Number(m[3]) };
}

// table_link gap id: SITE IS REQUIRED IN THE ID (the table alone is never a gap). Encodes the target data
// object AND the concrete code site so a table_link fill is verifiable at that site by the existing
// verifiedTableAtSite. Both dataObjectId and file are base64url-encoded (either may contain ':').
//   gap:v0:table_link:<base64url(dataObjectId)>:<base64url(file)>:<line>
export function makeTableLinkGapId(dataObjectId: string, filePath: string, line: number): string {
  const d = Buffer.from(String(dataObjectId || "")).toString("base64url");
  const f = Buffer.from(String(filePath || "")).toString("base64url");
  return `gap:v0:table_link:${d}:${f}:${Number.isFinite(Number(line)) ? Number(line) : 0}`;
}
export function parseTableLinkGapId(gapId: string): { kind: "table_link"; dataObjectId: string; filePath: string; line: number } | null {
  const m = /^gap:v0:table_link:([^:]*):([^:]*):(\d+)$/.exec(String(gapId || ""));
  if (!m) return null;
  let dataObjectId = "", filePath = "";
  try { dataObjectId = Buffer.from(m[1]!, "base64url").toString("utf8"); filePath = Buffer.from(m[2]!, "base64url").toString("utf8"); } catch { return null; }
  if (!dataObjectId || !filePath) return null;
  return { kind: "table_link", dataObjectId, filePath, line: Number(m[3]) };
}
export interface PackMeta { repo_id: string; scan_run_id: string; commit_sha: string; generated_at?: string; canPresentAsCompleteGraph: false; }
export interface VerifiedSliceContext {
  criterion: { kind: CriterionKind; id: string; resolvedSymbolId?: string; filePath?: string; dataObjectId?: string };
  mustRead: ContextItem[]; shouldRead: ContextItem[]; maybeRead: ContextItem[];
  // Page-1 (or offset page) is a RANKED SEED, not the complete tier. pagination[tier] gives the honest
  // total/returned/next_offset/has_more so the agent can request more. omitted_due_to_budget is retained
  // (empty) only for backward compatibility — pagination is the source of truth.
  pagination: { mustRead: TierPage; shouldRead: TierPage; maybeRead: TierPage };
  pagination_notice?: string;
  gaps: GapItem[]; unavailable: string[]; notClaimed: string[];
  omitted_due_to_budget: Json[];
  evidence: EvidenceRef[];
  coverage_ledger: CoverageLedger;
  repo_id: string; scan_run_id: string; commit_sha: string; generated_at?: string;
  _meta: PackMeta;
  canPresentAsCompleteGraph: false;
}
export type CriterionResolution =
  | { status: "resolved"; criterion: { kind: CriterionKind; id: string; resolvedSymbolId?: string; filePath?: string; dataObjectId?: string }; node: { canonicalId: string; label: string; kind: string; evidence: Json[] } }
  | { status: "ambiguous"; query: string; candidates: Array<{ id: string; kind: CriterionKind; displayName: string; filePath?: string; line?: number; symbolId?: string; evidence?: EvidenceRef[] }>; canPresentAsCompleteGraph: false }
  | { status: "not_found"; query: string; canPresentAsCompleteGraph: false };

// Strip undefined-valued keys (satisfies exactOptionalPropertyTypes; keeps evidence objects clean).
function clean<T extends object>(o: T): T { for (const k of Object.keys(o)) if ((o as any)[k] === undefined) delete (o as any)[k]; return o; }
function evr(e: Record<string, unknown>): EvidenceRef { return clean({ ...e }) as EvidenceRef; }
function atOf(filePath?: string, line?: number, symbolId?: string): { filePath?: string; line?: number; symbolId?: string } { return clean({ filePath, line, symbolId } as Record<string, unknown>) as { filePath?: string; line?: number; symbolId?: string }; }

// ---- identity / provenance (the R7 envelope) -------------------------------------------------------
function readJson(fp: string): Json | null { try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return null; } }
function packMeta(l: Loaded): PackMeta {
  const runRoot = l.runRoot;
  const manifest = readJson(path.join(runRoot, "repo-scan-manifest.v0.json")) || readJson(path.join(runRoot, "../../current.json")) || {};
  const repo = (manifest as any).repo || {};
  const commit = String((manifest as any).commit_sha || (manifest as any).commitSha || repo.commit || repo.commitSha || repo.headSha || "unknown");
  const repoId = l.repoId && l.repoId !== "repo" ? l.repoId : String(repo.safeRepoSlug || l.repoId || "repo");
  return { repo_id: repoId, scan_run_id: l.scanRunId || "", commit_sha: commit, canPresentAsCompleteGraph: false };
}

// ---- honest criterion resolver (the one new piece; never first-matches a collision) ----------------
const normName = (s: string) => String(s || "").trim();
function functionNameIndex(l: Loaded): Map<string, Array<{ symbolId: string; name: string; file: string; line: number | null; kind: string }>> {
  const idx = new Map<string, Array<{ symbolId: string; name: string; file: string; line: number | null; kind: string }>>();
  for (const f of l.funcById.values()) {
    const key = normName(f.name);
    if (!key) continue;
    (idx.get(key) || idx.set(key, []).get(key)!).push({ symbolId: f.symbolId, name: f.name, file: f.file, line: f.range?.startLine ?? null, kind: f.kind });
  }
  return idx;
}
function dataNameIndex(l: Loaded): Map<string, Json[]> {
  const idx = new Map<string, Json[]>();
  const add = (k: string, s: Json) => { const key = normName(k).toLowerCase(); if (key) (idx.get(key) || idx.set(key, []).get(key)!).push(s); };
  for (const s of l.stars) { add(String(s.label), s); if (String(s.qualified_name) !== String(s.label)) add(String(s.qualified_name), s); }
  return idx;
}

export function resolveCriterion(l: Loaded, kind: CriterionKind, id: string): CriterionResolution {
  const q = String(id);
  if (kind === "function" || kind === "symbol") {
    // 1) exact symbolId
    const exact = l.funcById.get(q);
    if (exact) return { status: "resolved", criterion: { kind, id: q, resolvedSymbolId: exact.symbolId, filePath: exact.file }, node: { canonicalId: makeNodeId("function", exact.symbolId), label: exact.name, kind: "function", evidence: [{ sidecar: "data_ray_code_contexts.ndjson", evidenceId: exact.symbolId }] } };
    // 2) by name -> unique / ambiguous / not_found (NEVER first-match)
    const matches = functionNameIndex(l).get(normName(q)) || [];
    if (matches.length === 1) { const m = matches[0]!; return { status: "resolved", criterion: { kind, id: q, resolvedSymbolId: m.symbolId, filePath: m.file }, node: { canonicalId: makeNodeId("function", m.symbolId), label: m.name, kind: "function", evidence: [{ sidecar: "name_resolver", evidenceId: m.symbolId }] } }; }
    if (matches.length > 1) {
      return { status: "ambiguous", query: q, canPresentAsCompleteGraph: false,
        candidates: matches.map((m) => ({ id: makeNodeId("function", m.symbolId), kind, displayName: m.name, filePath: m.file, ...(m.line != null ? { line: m.line } : {}), symbolId: m.symbolId, evidence: [evr({ filePath: m.file, line: m.line ?? undefined, symbolId: m.symbolId, sourceTool: "name_resolver" })] })) };
    }
    // 3) v0.1 resolver fix: non-callee symbols (decorators, registrations, exported-but-uncalled) live in the
    // language symbol-def index, not the calls/code-context-derived funcById. Resolve them here (exact id, then name).
    const sd = l.symDefById.get(q);
    if (sd) return { status: "resolved", criterion: { kind, id: q, resolvedSymbolId: q, filePath: sd.path }, node: { canonicalId: makeNodeId("function", q), label: sd.name || q, kind: sd.kind || "symbol", evidence: [{ sidecar: "language_symbols.ndjson", evidenceId: q }] } };
    const sdNames = l.symDefByName.get(q) || [];
    if (sdNames.length === 1) { const sid = sdNames[0]!; const d = l.symDefById.get(sid)!; return { status: "resolved", criterion: { kind, id: q, resolvedSymbolId: sid, filePath: d.path }, node: { canonicalId: makeNodeId("function", sid), label: d.name || sid, kind: d.kind || "symbol", evidence: [{ sidecar: "language_symbols.ndjson", evidenceId: sid }] } }; }
    if (sdNames.length > 1) return { status: "ambiguous", query: q, canPresentAsCompleteGraph: false, candidates: sdNames.map((sid) => { const d = l.symDefById.get(sid)!; return { id: makeNodeId("function", sid), kind, displayName: d.name, filePath: d.path, ...(d.line != null ? { line: d.line } : {}), symbolId: sid, evidence: [evr({ filePath: d.path, line: d.line, symbolId: sid, sourceTool: "language_symbols" })] }; }) };
    return { status: "not_found", query: q, canPresentAsCompleteGraph: false };
  }
  if (kind === "table" || kind === "model") {
    // 1) exact data_object_id or qualified_name (resolveNode handles aliases)
    const byId = l.starById.get(q) || l.starByQual.get(q.toLowerCase());
    if (byId) return { status: "resolved", criterion: { kind, id: q, dataObjectId: String(byId.data_object_id) }, node: { canonicalId: makeNodeId("data_object", byId.qualified_name), label: String(byId.qualified_name), kind: "data_object", evidence: [{ sidecar: "render_data_stars.ndjson", evidenceId: String(byId.data_object_id) }] } };
    // 2) by normalized name -> unique / ambiguous / not_found
    const matches = dataNameIndex(l).get(normName(q).toLowerCase()) || [];
    const uniq = Array.from(new Map(matches.map((s) => [String(s.data_object_id), s])).values());
    if (uniq.length === 1) { const s = uniq[0]!; return { status: "resolved", criterion: { kind, id: q, dataObjectId: String(s.data_object_id) }, node: { canonicalId: makeNodeId("data_object", s.qualified_name), label: String(s.qualified_name), kind: "data_object", evidence: [{ sidecar: "render_data_stars.ndjson", evidenceId: String(s.data_object_id) }] } }; }
    if (uniq.length > 1) {
      return { status: "ambiguous", query: q, canPresentAsCompleteGraph: false,
        candidates: uniq.map((s) => ({ id: makeNodeId("data_object", s.qualified_name), kind, displayName: String(s.qualified_name), evidence: [evr({ dataObjectId: String(s.data_object_id), sourceTool: "name_resolver" })] })) };
    }
    return { status: "not_found", query: q, canPresentAsCompleteGraph: false };
  }
  if (kind === "file") {
    const exact = l.filesByPath.get(q) || l.filesById.get(q);
    if (exact) return { status: "resolved", criterion: { kind, id: q, filePath: String(exact.repo_relative_path) }, node: { canonicalId: makeNodeId("file", exact.repo_relative_path), label: String(exact.repo_relative_path), kind: "file", evidence: [{ sidecar: "render_file_tiles.ndjson", evidenceId: String(exact.file_id) }] } };
    const suffix = l.files.filter((f) => String(f.repo_relative_path).endsWith(q));
    if (suffix.length === 1) { const f = suffix[0]!; return { status: "resolved", criterion: { kind, id: q, filePath: String(f.repo_relative_path) }, node: { canonicalId: makeNodeId("file", f.repo_relative_path), label: String(f.repo_relative_path), kind: "file", evidence: [{ sidecar: "render_file_tiles.ndjson", evidenceId: String(f.file_id) }] } }; }
    if (suffix.length > 1) {
      return { status: "ambiguous", query: q, canPresentAsCompleteGraph: false,
        candidates: suffix.map((f) => ({ id: makeNodeId("file", f.repo_relative_path), kind, displayName: String(f.repo_relative_path), filePath: String(f.repo_relative_path), evidence: [evr({ filePath: String(f.repo_relative_path), sourceTool: "name_resolver" })] })) };
    }
    // v0.1 resolver fix: render_file_tiles only contains data-significant files; resolve any repo file from
    // the full language file index so file/import criteria stop returning not_found.
    const allMatch = [...l.allFilePaths].filter((p) => p === q || p.endsWith(`/${q}`) || p.endsWith(q));
    if (allMatch.length >= 1) { const fp = allMatch.find((p) => p === q) || allMatch.sort((a, b) => a.length - b.length)[0]!; return { status: "resolved", criterion: { kind, id: q, filePath: fp }, node: { canonicalId: makeNodeId("file", fp), label: fp, kind: "file", evidence: [{ sidecar: "language_files.ndjson", evidenceId: fp }] } }; }
    return { status: "not_found", query: q, canPresentAsCompleteGraph: false };
  }
  return { status: "not_found", query: q, canPresentAsCompleteGraph: false };
}

// ---- ranking (deterministic) ------------------------------------------------------------------------
const EDGE_WEIGHT: Record<string, number> = { data_access_direct: 100, CALLED_BY: 90, CALLS: 90, definition: 95, ACCESSES: 80, same_table: 60, IMPACT: 40, same_file: 30, file_neighbor: 20, import_neighbor: 10 };
const EDGE_REASON: Record<string, string> = { CALLED_BY: "direct_caller", CALLS: "direct_callee", definition: "definition", data_access_direct: "direct_data_access", ACCESSES: "data_access", direct_reference: "direct_reference", import_neighbor: "importer", same_file: "same_file", IMPACT: "reverse_impact", file_neighbor: "file_neighbor", same_table: "same_table" };
// Test/spec/e2e/story files are a LOW-priority tiebreak: for production-impact criteria a real production
// caller/importer should outrank a test that happens to share the same edge weight. Deterministic, never
// drops the test item — only orders it after equally-coupled production items.
export function isTestPath(p: string | undefined): boolean { return /(\.test\.|\.spec\.|(^|\/)(tests?|__tests__|e2e|stories)\/|\.stories\.)/i.test(String(p || "")); }
function rankReasonFor(it: ContextItem): string[] {
  const r: string[] = [];
  if (it.edgeKind && EDGE_REASON[it.edgeKind]) r.push(EDGE_REASON[it.edgeKind]); else if (it.edgeKind) r.push(it.edgeKind);
  const c = Number(it.centrality ?? 0);
  if (c >= 1000) r.push("writes_data"); // model/table touchers fold a write bonus of 1000 into centrality
  const sites = c % 1000; if (sites > 1) r.push(`${sites}_call_sites`);
  if (isTestPath(it.evidence[0]?.filePath)) r.push("test_file"); else r.push("production_file");
  return r;
}
function rankTier(items: ContextItem[]): ContextItem[] {
  const sorted = items.slice().sort((a, b) =>
    a.distance - b.distance
    || (EDGE_WEIGHT[b.edgeKind || ""] ?? 0) - (EDGE_WEIGHT[a.edgeKind || ""] ?? 0)
    || (b.centrality ?? 0) - (a.centrality ?? 0)
    || (isTestPath(a.evidence[0]?.filePath) ? 1 : 0) - (isTestPath(b.evidence[0]?.filePath) ? 1 : 0) // production before test
    || String(a.evidence[0]?.filePath || "").localeCompare(String(b.evidence[0]?.filePath || ""))
    || (a.evidence[0]?.line ?? 0) - (b.evidence[0]?.line ?? 0)
    || String(a.id).localeCompare(String(b.id)));
  sorted.forEach((it, i) => { it.rank = i; it.rankReason = rankReasonFor(it); });
  return sorted;
}
// Deterministic, non-overlapping page slice: returns the [offset, offset+cap) window + honest tier metadata.
function paginateTier(ranked: ContextItem[], offset: number, cap: number): { items: ContextItem[]; page: TierPage } {
  const off = Math.max(0, offset | 0);
  const items = ranked.slice(off, off + cap);
  return { items, page: { total_count: ranked.length, returned_count: items.length, offset: off, next_offset: off + items.length, has_more: off + items.length < ranked.length } };
}

// ---- gap mapping: the SINGLE-SOURCE reason→kind/ceiling map (scripts/lib/gap-capability-registry-v0).
// change-criterion and eligible-gap-surface consume the SAME mapReason(), so a given abstain reason yields an
// identical {kind, proposable, ceiling} through both surfaces. A gap_id (fill affordance) is minted ONLY when
// the mapping is proposable — never for NOT_PROPOSABLE reasons, and dynamic_call carries its ANNOTATION_ONLY
// ceiling instead of advertising a confirmable fill. --------------------------------------------------------

// ---- the assembler ----------------------------------------------------------------------------------
const NOT_CLAIMED_BASE = [
  "not a formally sound program slice",
  "control-dependence is not represented in v0",
  "does not know whether code runs only under a guard/branch/auth check",
  "no safe-edit verdict",
  "no complete graph claim",
  "canPresentAsCompleteGraph:false",
];

export function changeCriterionContext(
  target: string, kind: CriterionKind, id: string,
  // `budget` caps per-tier PAGE SIZE (must/should/maybe). `offset` requests a later page (default 0).
  // `limit` overrides the page size uniformly across tiers. Pagination is deterministic + non-overlapping.
  opts?: { budget?: { should?: number; maybe?: number; must?: number }; offset?: number; limit?: number },
): CriterionResolution | VerifiedSliceContext {
  const l = load(target);
  const res = resolveCriterion(l, kind, id);
  if (res.status !== "resolved") return res; // ambiguous / not_found -> the resolution response, NOT a fake pack

  const meta = packMeta(l);
  // Page-1 caps keep every default result consumable (page 1 << the prior 85-118KB blow-ups). `limit`
  // overrides uniformly; otherwise MUST 15 / SHOULD 15 / MAYBE 10. `offset` requests a later page.
  const offset = Math.max(0, Number(opts?.offset ?? 0) | 0);
  const mustCap = opts?.limit ?? opts?.budget?.must ?? 15, shouldCap = opts?.limit ?? opts?.budget?.should ?? 15, maybeCap = opts?.limit ?? opts?.budget?.maybe ?? 10;
  const must: ContextItem[] = [], should: ContextItem[] = [], maybe: ContextItem[] = [];
  const gaps: GapItem[] = [], unavailable: string[] = [], omitted: Json[] = [];
  const notClaimed = [...NOT_CLAIMED_BASE];
  const ev = (e?: Record<string, unknown>): EvidenceRef => evr({ scan_run_id: meta.scan_run_id, ...e });

  const pushBoundaryGaps = (boundaries: Json[]) => {
    const byReason = new Map<string, { count: number; sample: Json | null }>();
    for (const b of boundaries) { const r = String(b.reason || "unresolved"); const e = byReason.get(r) || { count: 0, sample: b }; e.count += 1; byReason.set(r, e); }
    for (const [reason, info] of byReason) {
      const m = mapReason(reason);
      const gFile = info.sample?.callSite ? String(info.sample.callSite).split(":")[0] : undefined;
      const gLine = info.sample?.callSite ? (Number(String(info.sample.callSite).split(":")[1]) || undefined) : undefined;
      // gap_id (the fill affordance) ONLY when the mapping is proposable AND we have a concrete site; the
      // verifier decodes (kind, file, line) from it and checks independent CALLS evidence — never the proposal.
      const canMint = m.proposable && m.proposable_kind && gFile;
      gaps.push(clean({
        kind: m.display_kind, count: info.count,
        ...(canMint ? { gap_id: makeGapId(m.proposable_kind!, gFile!, gLine), at: atOf(gFile, gLine) } : (gFile ? { at: atOf(gFile, gLine) } : {})),
        message: `${info.count} ${reason} call boundary/ies near the criterion (no concrete CALLS edge claimed)`,
        // capability envelope (§1.2): the abstain→propose loop is closed IN the payload, registry-sourced.
        proposable: m.proposable, ceiling: m.ceiling, writer_tool: m.writer_tool,
        blocked_by: m.blocked_by, why_not_confirmable: m.why_not_confirmable, future_verifier: m.future_verifier,
        evidence: [ev({ sourceTool: "calleesOf/get_neighbors", filePath: gFile })],
      }) as GapItem);
    }
  };

  if (kind === "function" || kind === "symbol") {
    const fnId = makeNodeId("function", res.criterion.resolvedSymbolId!);
    // MUST: definition + direct callers + direct callees (faithful from who_calls / what_it_calls)
    const defFile = res.criterion.filePath;
    must.push({ id: fnId, kind: "symbol", tier: "must", distance: 0, why: "definition of the criterion", edgeKind: "definition", evidence: [ev({ symbolId: res.criterion.resolvedSymbolId, filePath: defFile, sourceTool: "resolveCriterion" })] });
    const callers = callersOf(target, fnId);
    for (const e of callers.verified_edges) must.push({ id: String(e.from), kind: "function", tier: "must", distance: 1, why: "calls the criterion (direct static caller)", edgeKind: "CALLED_BY", centrality: Number(e.callCount || 1), evidence: [ev({ symbolId: parseNodeId(String(e.from)).payload, filePath: e.evidence?.callerFile, sourceTool: "callersOf", line: undefined })] });
    callers.omitted_due_to_budget?.forEach((o: Json) => omitted.push({ tier: "must", ...o }));
    const callees = calleesOf(target, fnId);
    for (const e of callees.verified_edges) must.push({ id: String(e.to), kind: "function", tier: "must", distance: 1, why: "called by the criterion (direct static callee)", edgeKind: "CALLS", centrality: Number(e.callCount || 1), evidence: [ev({ symbolId: parseNodeId(String(e.to)).payload, filePath: e.evidence?.calleeFile, sourceTool: "calleesOf" })] });
    callees.omitted_due_to_budget?.forEach((o: Json) => omitted.push({ tier: "must", ...o }));
    // GAPS: the criterion's own dynamic/unresolved/external callee boundaries
    pushBoundaryGaps(callees.dynamic_call_boundaries || []);
    // SHOULD: reverse blast radius (callers-of-callers...), distance>=2 from the impact surface
    const impact = functionImpactSurface(target, fnId, { hops: 4 });
    for (const e of impact.verified_edges) {
      const d = Number(e.hop ?? e.distance ?? 2); if (d < 2) continue;
      should.push({ id: String(e.from || e.to), kind: "function", tier: "should", distance: d, why: `reverse caller impact at hop ${d} (may need review if the criterion changes)`, edgeKind: "IMPACT", evidence: [ev({ symbolId: parseNodeId(String(e.from || e.to)).payload, sourceTool: "functionImpactSurface" })] });
    }
    impact.omitted_due_to_budget?.forEach((o: Json) => omitted.push({ tier: "should", ...o }));
    if (impact.unavailable) unavailable.push("function_impact_surface_unavailable");
    // SHOULD: data the function touches (function-grain ACCESSES)
    const neigh = getNeighbors(target, fnId, { edgeTypes: ["ACCESSES"] });
    for (const e of neigh.verified_edges) should.push({ id: String(e.to), kind: "data_access", tier: "should", distance: 1, why: `the criterion accesses this data (${(e.operations || []).join("/") || "access"})`, edgeKind: "ACCESSES", evidence: [ev({ dataObjectId: parseNodeId(String(e.to)).payload, sourceTool: "get_neighbors" })] });
    // MAYBE: same-file sibling functions (structural)
    if (defFile) for (const f of l.funcById.values()) { if (f.file === defFile && f.symbolId !== res.criterion.resolvedSymbolId) maybe.push({ id: makeNodeId("function", f.symbolId), kind: "function", tier: "maybe", distance: 1, why: "defined in the same file as the criterion", edgeKind: "same_file", evidence: [ev({ symbolId: f.symbolId, filePath: f.file, line: f.range?.startLine ?? undefined, sourceTool: "same_file_index" })] }); }
    if ((l.callsEdges || []).length === 0) { unavailable.push("calls_not_built_for_repo"); notClaimed.push("CALLS not built for this repo — caller/callee/impact expansion skipped"); }
    // v0.1 resolver/decorator fix: reference USAGE sites of the criterion (decorator applications, name uses,
    // import-uses) — the only structural signal for symbols invoked via decoration/registration rather than a
    // CALLS edge. Modeled as `direct_reference`; deduped by file; excludes the def file and existing callers.
    const refSites = l.refsByTargetSymbol.get(res.criterion.resolvedSymbolId!) || [];
    if (refSites.length) {
      const callerFiles = new Set(must.filter((m) => m.kind === "function").map((m) => String(m.evidence[0]?.filePath || "")));
      const byFile = new Map<string, { sourcePath: string; line?: number }>();
      for (const r of refSites) { if (r.sourcePath && r.sourcePath !== defFile && !byFile.has(r.sourcePath)) byFile.set(r.sourcePath, r); }
      let added = 0;
      for (const [file, r] of byFile) { if (added >= 30) break; if (callerFiles.has(file)) continue; added += 1;
        should.push({ id: `${makeNodeId("file", file)}#ref`, kind: "file", tier: "should", distance: 1, why: "references/uses the criterion (decorator application, name use, or import-use) — not a CALLS edge", edgeKind: "direct_reference", evidence: [ev({ filePath: file, line: r.line, sourceTool: "language_references" })] }); }
      if (added > 0) notClaimed.push(`${added} reference/usage site(s) of the criterion surfaced from language_references (decorator/usage edges are direct_reference, not CALLS)`);
    }
  } else if (kind === "table" || kind === "model") {
    const doId = makeNodeId("data_object", res.node.label);
    must.push({ id: doId, kind: kind === "model" ? "model" : "table", tier: "must", distance: 0, why: "the data object being changed", edgeKind: "definition", evidence: [ev({ dataObjectId: res.criterion.dataObjectId, sourceTool: "resolveCriterion" })] });
    // MUST: functions touching the table (+ operations) — faithful from functions_touching_table
    const ftt = functionsTouchingTable(target, doId);
    const touchingFnIds: string[] = [];
    if (ftt.unavailable) { unavailable.push("functions_touching_table_unavailable"); if (ftt.unavailable.reason) notClaimed.push(String(ftt.unavailable.reason)); }
    // v0.1 model/table ranking: collect all touchers, then TIER them — top-K highest-centrality (write-ish,
    // most-rays) functions stay in MUST; the long tail is demoted to SHOULD so the pack stops flooding
    // precision with a 100+-toucher dump while keeping the spine in MUST.
    const touchers: ContextItem[] = [];
    for (const e of ftt.verified_edges) {
      const fid = String(e.from); touchingFnIds.push(fid);
      const ops = (e.operations || []).join("/");
      const writes = /write|insert|update|delete|create|save/i.test(ops) ? 1 : 0;
      touchers.push({ id: fid, kind: "function", tier: "must", distance: 1, why: `${ops || "accesses"} ${res.node.label} (function-grain data access)`, edgeKind: "data_access_direct", centrality: Number(e.rayCount || 1) + writes * 1000, evidence: [ev({ symbolId: parseNodeId(fid).payload, filePath: e.evidence?.file, sourceTool: "functions_touching_table" })] });
    }
    const TOUCHER_MUST_CAP = 15;
    const rankedTouchers = rankTier(touchers);
    rankedTouchers.forEach((t, i) => { if (i < TOUCHER_MUST_CAP) must.push(t); else { t.tier = "should"; t.why = `${t.why} — demoted to SHOULD by v0.1 ranking (lower-centrality toucher)`; should.push(t); } });
    if (rankedTouchers.length > TOUCHER_MUST_CAP) notClaimed.push(`model/table v0.1 ranking: ${rankedTouchers.length} touching functions found; top ${TOUCHER_MUST_CAP} by centrality kept in MUST, ${rankedTouchers.length - TOUCHER_MUST_CAP} demoted to SHOULD (all retained, none dropped)`);
    if (typeof ftt.residualUnresolvedRayCount === "number" && ftt.residualUnresolvedRayCount > 0) {
      gaps.push({ kind: "residual_ray", count: ftt.residualUnresolvedRayCount, message: `${ftt.residualUnresolvedRayCount} ray(s) across ${ftt.residualUnresolvedFileCount} file(s) touch ${res.node.label} but did not resolve to an enclosing function (file_span_only)`, evidence: [ev({ dataObjectId: res.criterion.dataObjectId, sourceTool: "functions_touching_table" })] });
    }
    // SHOULD: reverse impact THROUGH the touching functions (NOT directly through the table) — top-ranked
    const topFns = rankTier(must.filter((m) => m.kind === "function")).slice(0, 8);
    for (const fn of topFns) {
      const impact = functionImpactSurface(target, fn.id, { hops: 3 });
      for (const e of impact.verified_edges) { const d = Number(e.hop ?? e.distance ?? 2);
        should.push({ id: String(e.from || e.to), kind: "function", tier: "should", distance: d + 1, why: `reverse caller impact via ${fn.evidence[0]?.symbolId || "a touching function"} (callers that reach code touching ${res.node.label})`, edgeKind: "IMPACT", evidence: [ev({ symbolId: parseNodeId(String(e.from || e.to)).payload, sourceTool: "function_impact_surface" })] }); }
    }
    // MAYBE: weak neighbors of the data object
    const neigh = getNeighbors(target, doId);
    for (const e of (neigh.verified_edges || []).filter((x: Json) => x.edgeType !== "ACCESSES")) maybe.push({ id: String(e.to || e.from), kind: "data_access", tier: "maybe", distance: 2, why: `structural neighbor of ${res.node.label}`, edgeKind: "file_neighbor", evidence: [ev({ sourceTool: "get_neighbors" })] });
  } else if (kind === "file") {
    const fileId = makeNodeId("file", res.criterion.filePath!);
    must.push({ id: fileId, kind: "file", tier: "must", distance: 0, why: "the file being changed", edgeKind: "definition", evidence: [ev({ filePath: res.criterion.filePath, sourceTool: "resolveCriterion" })] });
    // MUST: functions defined in the file + data rays the file accesses
    for (const f of l.funcById.values()) if (f.file === res.criterion.filePath) must.push({ id: makeNodeId("function", f.symbolId), kind: "function", tier: "must", distance: 1, why: "defined in the file being changed", edgeKind: "same_file", evidence: [ev({ symbolId: f.symbolId, filePath: f.file, line: f.range?.startLine ?? undefined, sourceTool: "same_file_index" })] });
    const neigh = getNeighbors(target, fileId, { edgeTypes: ["ACCESSES"] });
    for (const e of neigh.verified_edges) should.push({ id: String(e.to), kind: "data_access", tier: "should", distance: 1, why: `the file accesses this data (${(e.operations || []).join("/") || "access"})`, edgeKind: "ACCESSES", evidence: [ev({ dataObjectId: parseNodeId(String(e.to)).payload, sourceTool: "get_neighbors" })] });
    if (neigh.unavailable) unavailable.push("file_data_access_unavailable");
    // v0.1 file/import fix: MUST = files that IMPORT the changed file/module (the impact set for an
    // import/module-dependency change), from language_imports. Module candidates derived from the path.
    const fp = res.criterion.filePath!;
    const stem = fp.replace(/\.(py|ts|tsx|js|jsx|rs|go|java)$/i, "");
    const modDotted = stem.replace(/\//g, ".");                 // hc/lib/date.py -> hc.lib.date
    const modCandidates = new Set([modDotted, stem, fp, stem.split("/").pop() || stem]);
    const importerFiles = new Map<string, { sourcePath: string; importedSymbol?: string; line?: number }>();
    for (const [mod, list] of l.importersByModule) {
      const m = String(mod);
      if (modCandidates.has(m) || m === modDotted || m.endsWith(`.${stem.split("/").pop()}`) && modDotted.endsWith(m)) {
        for (const im of list) if (im.sourcePath && im.sourcePath !== fp && !importerFiles.has(im.sourcePath)) importerFiles.set(im.sourcePath, im);
      }
    }
    let imp = 0;
    for (const [file, im] of importerFiles) { imp += 1; must.push({ id: `${makeNodeId("file", file)}#import`, kind: "file", tier: "must", distance: 1, why: `imports from the changed file/module${im.importedSymbol ? ` (uses ${im.importedSymbol})` : ""} — must be updated if the module's public API changes`, edgeKind: "import_neighbor", evidence: [ev({ filePath: file, line: im.line, sourceTool: "language_imports" })] }); }
    if (imp > 0) notClaimed.push(`${imp} importer file(s) of the changed module surfaced from language_imports (import/module-dependency impact)`);
    else { unavailable.push("no_importers_found"); notClaimed.push("no importers found for this file/module in language_imports"); }
  }

  // GAPS: role-ranked unknowns near the criterion (composed from gaps_near)
  try {
    const gn = gapsNear(target, res.node.canonicalId, { limit: 10 });
    for (const g of gn.known_gaps || []) gaps.push({ kind: "unresolved_ref", message: `${g.gapType || "gap"} near the criterion: ${g.reason || "analysis stopped here, not absence"}`, ...(g.evidence?.[0]?.span ? { at: atOf(String(g.evidence[0].span).split(":")[0], Number(String(g.evidence[0].span).split(":")[1]) || undefined) } : {}), evidence: [ev({ sourceTool: "gaps_near" })] });
  } catch { /* gaps_near optional */ }

  // rank deterministically, then return only the requested PAGE of each tier (never silently dropped — the
  // full counts + next_offset are returned in `pagination`, replacing the old omitted_due_to_budget blob).
  const mustRanked = rankTier(must), shouldRanked = rankTier(should), maybeRanked = rankTier(maybe);
  const mustPg = paginateTier(mustRanked, offset, mustCap);
  const shouldPg = paginateTier(shouldRanked, offset, shouldCap);
  const maybePg = paginateTier(maybeRanked, offset, maybeCap);
  const mustR = mustPg.items, shouldR = shouldPg.items, maybeR = maybePg.items;
  const pagination = { mustRead: mustPg.page, shouldRead: shouldPg.page, maybeRead: maybePg.page };
  const anyMore = pagination.mustRead.has_more || pagination.shouldRead.has_more || pagination.maybeRead.has_more;
  const pagination_notice = anyMore
    ? `This is a ranked verified SEED, not the complete set. MUST_READ has ${pagination.mustRead.total_count} verified items; showing ${pagination.mustRead.returned_count} (offset ${offset}) ranked by verified coupling.` +
      (pagination.mustRead.has_more ? ` Call change_criterion_context again with offset=${pagination.mustRead.next_offset} for the next page.` : ` (SHOULD/MAYBE have more — raise offset/limit to retrieve.)`)
    : undefined;

  // evidence aggregation: distinct sourceTools + the criterion node
  const evidence: EvidenceRef[] = [ev({ symbolId: res.criterion.resolvedSymbolId, filePath: res.criterion.filePath, dataObjectId: res.criterion.dataObjectId, sourceTool: "resolveCriterion" })];

  // ---- COVERAGE LEDGER (additive; declares the boundary of Akasha's extraction method for THIS slice) ----
  const isFn = kind === "function" || kind === "symbol";
  const critSymId = isFn ? res.criterion.resolvedSymbolId : undefined;
  // Coverage ledger sees the FULL ranked MUST set (not just the returned page) so pagination never makes
  // the honesty/sufficiency assessment look better than it is.
  const mustFunctionIds = mustRanked.filter((m) => m.kind === "function").map((m) => parseNodeId(String(m.id)).payload).filter(Boolean);
  const coverage_ledger: CoverageLedger = buildCoverageLedger(
    { abstainsByCaller: l.abstainsByCaller, callersByCallee: l.callersByCallee, scan_run_id: meta.scan_run_id },
    { criterionSymbolId: critSymId, criterionFile: res.criterion.filePath, criterionName: res.node.label,
      mustFunctionIds, criterionHasResolvedCallers: isFn ? (l.callersByCallee.get(critSymId || "") || []).length > 0 : true },
  );
  if (coverage_ledger.sufficiency_status === "unsafe_as_complete" || coverage_ledger.sufficiency_status === "requires_manual_flow_review") {
    notClaimed.push("This pack is not sufficient as complete context for this criterion. See coverage_ledger.action_required.");
  }

  return {
    criterion: res.criterion,
    mustRead: mustR, shouldRead: shouldR, maybeRead: maybeR,
    pagination, ...(pagination_notice ? { pagination_notice } : {}),
    gaps, unavailable: Array.from(new Set(unavailable)), notClaimed: Array.from(new Set(notClaimed)),
    omitted_due_to_budget: omitted, // retained empty for back-compat; pagination is the source of truth
    evidence,
    coverage_ledger,
    repo_id: meta.repo_id, scan_run_id: meta.scan_run_id, commit_sha: meta.commit_sha,
    _meta: meta,
    canPresentAsCompleteGraph: false,
  };
}
