// Akasha MCP Coverage Tool v0 — additive, READ-ONLY presentation surface over the evidence classifier.
//
// Two tools: coverageEnvelope (compact whole-repo readiness) + coverageQuery (scoped coverage). Both reuse the
// SINGLE truth surface `classifyRepo` (which already applies ai_inferred dedupe + stale precedence + the
// verification trust gate); they never count raw sidecar rows, never duplicate classifier logic, never run
// scans/rescan/proposer, never write/mutate. Default output leads with the verified core + summarized gaps — it
// does NOT dump every abstention. canPresentAsCompleteGraph is always false.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { classifyRepo, type EnvelopeItem, type CoverageLayer } from "./evidence-classifier-v0";
import { callsPostpassState, RUST_CALLS_SUMMARY_REL } from "./rust-calls-postpass-v0";
import { callsAbstainBoundaryBreakdown, type CallsAbstainBoundaryBreakdown } from "./calls-abstain-family-map-v0";
import { STACK_ENGINE_PROFILES, type StackId } from "./stack-engine-profile-registry-v0";
import { STACK_INGEST_CONTRACT_SCHEMA, precisionLabel, type StackIngestResult, type StackCapabilitySummary, type StackDetectionView, type SemanticReadiness } from "./stack-ingest-contract-v0";
import { sharedCallsPostpassState, SHARED_CALLS_SUMMARY_REL, type SharedCallsPostpassSummary } from "./shared-calls-postpass-v0";

type Json = Record<string, any>;
const ROOT = process.cwd();
const resolveTarget = (t: string) => (path.isAbsolute(t) ? t : path.join(ROOT, t));
const normPath = (p: string) => String(p || "").replace(/\\/g, "/").replace(/^\.\//, "");
const DATA_FAMILIES = new Set(["orm_data_access", "rpc_call", "detection_gap"]);

export type CoverageMode = "verified_only" | "verified_plus_inferred";
export type CoverageScope =
  | { type: "file"; path: string } | { type: "symbol"; symbolId: string } | { type: "table"; dataObjectId: string }
  | { type: "role"; role: string } | { type: "gap_kind"; gap_kind: string } | { type: "gap_id"; gap_id: string };

export type CoverageToolError = {
  schemaVersion: "akasha.mcp.coverage_error.v0";
  error: "REPO_ROOT_NOT_FOUND" | "CLASSIFIER_FAILED" | "SCOPE_NOT_FOUND" | "INVALID_SCOPE" | "ROW_LIMIT_EXCEEDED";
  message: string; canPresentAsCompleteGraph: false;
};
const err = (e: CoverageToolError["error"], message: string): CoverageToolError => ({ schemaVersion: "akasha.mcp.coverage_error.v0", error: e, message, canPresentAsCompleteGraph: false });

type Resolved = { runRoot: string; items: EnvelopeItem[]; cov: ReturnType<typeof classifyRepo>["coverage"] };
function resolveAndClassify(input: { repo_id?: string; run_root?: string }, defaultTarget?: string): Resolved | CoverageToolError {
  const target = input.run_root ?? defaultTarget;
  if (!target) return err("REPO_ROOT_NOT_FOUND", "No run_root provided and no default target configured.");
  const runRoot = resolveTarget(target);
  if (!existsSync(runRoot)) return err("REPO_ROOT_NOT_FOUND", `Run root does not exist: ${runRoot}`);
  try { const env = classifyRepo(runRoot, "full_with_abstentions"); return { runRoot, items: env.items, cov: env.coverage }; }
  catch (e: any) { return err("CLASSIFIER_FAILED", `Classifier failed: ${String(e?.message ?? e).slice(0, 200)}`); }
}
const isErr = (x: any): x is CoverageToolError => x && x.schemaVersion === "akasha.mcp.coverage_error.v0";

// --- row -> output-row mapping (one shape for both tools) ---
function mapRow(it: EnvelopeItem): Json {
  const file = it.subject?.file ?? null;
  const line = Array.isArray(it.subject?.span) ? it.subject.span[0] : null;
  const dataObjectId = DATA_FAMILIES.has(it.family) ? (it.target?.id ?? null) : null;
  const gap_id = it.descriptor?.gap_id ?? null;
  const symbolId = it.subject?.symbol_id ?? null;
  return {
    layer: it.classification.layer, id: gap_id ?? symbolId ?? (file ? `${file}:${line ?? 0}` : null),
    gap_id, file: file ? normPath(file) : null, line, symbolId, dataObjectId,
    role: it.descriptor?.role ?? null, gap_kind: it.descriptor?.gap_kind ?? null,
    reason: it.verification?.failure_reason ?? null, verifier: it.verification?.verifier ?? null,
    evidence_refs: Array.isArray(it.verification?.evidence) ? it.verification.evidence : [],
  };
}

// --- Rust evidence-tier metadata (Step 6): read-only; makes lexical-only OBVIOUS. Does NOT change classifier truth.
function readJsonSafe(fp: string): any { try { return JSON.parse(readFileSync(fp, "utf8")); } catch { return null; } }
function readNdjsonSafe(fp: string): any[] | null { try { const t = readFileSync(fp, "utf8").trim(); return t ? t.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []; } catch { return null; } }
function lineCount(fp: string): number | undefined { try { const t = readFileSync(fp, "utf8").trim(); return t ? t.split(/\r?\n/).filter(Boolean).length : 0; } catch { return undefined; } }
function rustEvidenceTier(runRoot: string): Json | null {
  const cap = readJsonSafe(path.join(runRoot, "akasha-capability-report.v0.json"));
  const rs = cap?.rustSubstrate;
  if (!rs) return null;   // no Rust substrate in this run
  const references = Number(rs?.counts?.references ?? 0);
  const calls_edges = lineCount(path.join(runRoot, "calls/v1/calls_edges.ndjson"));
  const calls_abstains = lineCount(path.join(runRoot, "calls/v1/calls_abstains.ndjson"));
  const pre = readJsonSafe(path.join(runRoot, "akasha-rust-semantic-preflight.v0.json"));
  const blockedReason = pre?.preflight?.blocked_reason ?? pre?.route?.blockerCode ?? rs?.blockedReason ?? null;
  // which SCIP runner produced the index (host_native vs docker), when semantic.
  const runnerRep = readJsonSafe(path.join(runRoot, "language-substrate/rust/scip-overlay/v1/rust-scip-runner-report.v0.json"));
  const runner = runnerRep?.backend === "host" ? "host_native" : runnerRep?.backend === "docker" ? "docker" : null;
  const callsPresent = typeof calls_edges === "number" && calls_edges > 0;
  // CALLS post-pass state (auto-wiring): succeeded | failed | skipped | disabled. Read from the summary artifact.
  const postpass = readJsonSafe(path.join(runRoot, RUST_CALLS_SUMMARY_REL));
  const callsPostpass = postpass ? callsPostpassState(postpass) : (callsPresent ? "succeeded" : "skipped");
  const skipReason = postpass?.skipReason ?? (postpass && postpass.attempted && !postpass.succeeded ? "calls_postpass_failed" : null);
  const substrate = references > 0 && callsPresent ? "rust_semantic_scip" : references > 0 ? "rust_semantic_partial" : "lexical_only";
  // HARD RULE: never imply call graph availability unless callsPostpass === "succeeded".
  const note = substrate === "lexical_only"
    ? "Rust substrate is lexical-only; call graph and reference coverage are unavailable or degraded. This is the degraded path, not Akasha's ceiling — enable semantic ingest (rustup component add rust-analyzer for the host-native SCIP runner) for references + CALLS."
    : callsPostpass === "disabled"
    ? "Rust CALLS post-pass disabled by operator; caller/callee questions are not answerable from this run."
    : callsPostpass === "succeeded"
    ? `Rust semantic substrate and call graph present: ${calls_edges} verified call edge(s), ${calls_abstains} call abstain(s).`
    : `Rust semantic references are present, but call graph is unavailable (${skipReason ?? "calls_postpass_failed"}); caller/callee questions are not answerable from this run.`;
  return { substrate, references, ...(calls_edges !== undefined ? { calls_edges } : {}), ...(calls_abstains !== undefined ? { calls_abstains } : {}), ...(runner ? { runner } : {}), callsPostpass, ...(blockedReason ? { blockedReason } : {}), note };
}

function stackEvidenceTier(runRoot: string, stack: "python" | "typescript"): Json | null {
  const mergedSummaryPath = path.join(runRoot, `language-substrate/${stack}/merged/v1/merged_substrate_summary.json`);
  const mss = readJsonSafe(mergedSummaryPath);
  if (!mss) return null;
  const tier = String(mss.semanticEvidenceTier || mss.substrateEvidenceTier || "unknown");
  const references = Number(mss.counts?.resolved ?? mss.counts?.mergedRows ?? 0);
  const calls_edges = lineCount(path.join(runRoot, "calls/v1/calls_edges.ndjson"));
  const calls_abstains = lineCount(path.join(runRoot, "calls/v1/calls_abstains.ndjson"));
  const note = `${stack} substrate: ${tier}, ${references} reference(s).` +
    (typeof calls_edges === "number" && calls_edges > 0 ? ` ${calls_edges} call edge(s), ${calls_abstains ?? 0} abstain(s).` : "");
  return { substrate: tier, references, ...(calls_edges !== undefined ? { calls_edges } : {}), ...(calls_abstains !== undefined ? { calls_abstains } : {}), note };
}

function coldTablesFromRenderPack(runRoot: string): { count: number; sample_ids: string[]; source: string } | null {
  const starsPath = path.join(runRoot, "render-pack/v1/render_data_stars.ndjson");
  const stars = readNdjsonSafe(starsPath);
  if (!stars || stars.length === 0) return null;
  const cold = stars.filter((s: Json) => s && (s as Record<string, unknown>).dark_star_state !== "lit_accepted_bridge");
  return {
    count: cold.length,
    sample_ids: cold.slice(0, 10).map((s: Json) => String((s as Record<string, unknown>).data_object_id || "")),
    source: "render_data_stars.dark_star_state",
  };
}

// --- Stack ingest contract (Step 9): READ-ONLY normalized per-stack ingest view. Additive; reads the capability
// report + rust preflight artifact + classifier items. Does NOT change counts/classification/evidence_tiers.
function fileStack(file: any): StackId | null {
  const f = String(file || "").toLowerCase();
  if (f.endsWith(".rs")) return "rust";
  if (f.endsWith(".py")) return "python";
  if (/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(f)) return "typescript";
  return null;
}
type StackIngest = { schemaVersion: typeof STACK_INGEST_CONTRACT_SCHEMA; stacks: StackCapabilitySummary[]; readiness: Record<string, SemanticReadiness>; detection: StackDetectionView[] };
function buildStackIngest(runRoot: string, items: EnvelopeItem[]): { stack_ingest: StackIngest; stack_ingest_results: StackIngestResult[] } | null {
  const cap = readJsonSafe(path.join(runRoot, "akasha-capability-report.v0.json"));
  if (!cap) return null;
  const detection = { detectedSignals: Array.isArray(cap.detectedSignals) ? cap.detectedSignals : [] };
  const pre = readJsonSafe(path.join(runRoot, "akasha-rust-semantic-preflight.v0.json")) ?? {};
  const pyCap = Array.isArray(cap.capabilities) ? cap.capabilities.find((c: any) => c?.id === "python-scip-language-substrate") : null;
  const substrateInput: Record<StackId, any> = {
    rust: cap.rustSubstrate ?? null,
    typescript: cap.typescriptSubstrate ?? null,
    python: pyCap ? { substrateEvidenceTier: pyCap.substrateEvidenceTier, blockedReason: pyCap.blockedReason, counts: pyCap.counts } : null,
  };
  const readinessInput: Record<StackId, any> = { rust: pre, python: {}, typescript: {} };
  const stacks: StackCapabilitySummary[] = []; const results: StackIngestResult[] = []; const readiness: Record<string, SemanticReadiness> = {}; const views: StackDetectionView[] = [];
  for (const stack of ["rust", "python", "typescript"] as StackId[]) {
    const profile = STACK_ENGINE_PROFILES[stack];
    const view = profile.detectView(detection);
    if (!view.present) continue;
    const ingest = profile.normalizeIngestResult(substrateInput[stack] ?? {});
    const callsPresent = items.some((i) => i.claim_kind === "calls" && i.classification.layer === "verified.direct_static" && fileStack(i.subject?.file) === stack);
    const dataFactsPresent = items.some((i) => (i.family === "orm_data_access" || i.family === "rpc_call") && fileStack(i.subject?.file) === stack);
    const dataFactsVerified = items.some((i) => (i.family === "orm_data_access" || i.family === "rpc_call") && i.classification.layer === "verified.direct_static" && fileStack(i.subject?.file) === stack);
    stacks.push(profile.capabilities({ ingest, callsPresent, dataFactsPresent, dataFactsVerified }));
    results.push(ingest);
    readiness[stack] = profile.semanticReadiness(readinessInput[stack]);
    views.push(view);
  }
  if (!stacks.length) return null;
  return { stack_ingest: { schemaVersion: STACK_INGEST_CONTRACT_SCHEMA, stacks, readiness, detection: views }, stack_ingest_results: results };
}

// --- Shared run-level CALLS postpass (Step 10): read-only. Surfaces the run-level trigger result for all stacks.
function sharedCallsPostpassView(runRoot: string): Json | null {
  const s = readJsonSafe(path.join(runRoot, SHARED_CALLS_SUMMARY_REL)) as SharedCallsPostpassSummary | null;
  if (!s) return null;
  return {
    state: sharedCallsPostpassState(s),
    calls_edges: Number(s.calls_edges ?? 0),
    calls_abstains: Number(s.calls_abstains ?? 0),
    summaryArtifact: SHARED_CALLS_SUMMARY_REL,
    input_summary: s.input_summary ?? null,
    diagnostics: Array.isArray(s.diagnostics) ? s.diagnostics : [],
  };
}

const LAYER_COUNTS = (items: EnvelopeItem[]) => {
  const c = (l: CoverageLayer) => items.filter((i) => i.classification.layer === l).length;
  return {
    verified_direct_static: c("verified.direct_static"), verified_ai_guided_static: c("verified.ai_guided_static"),
    inferred_candidate: c("not_verified.inferred_candidate"), abstained: c("not_verified.abstained"), contradicted: c("not_verified.contradicted"),
  };
};
const VERIFIED_LAYERS = new Set<CoverageLayer>(["verified.direct_static", "verified.ai_guided_static"]);

// --- abstain domain partition (read-side aggregation; sum == counts.abstained by construction) ---
export type AbstainedByDomain = { calls: number; data: number; unknown_roles: number; front_half: number; ai_inferred: number; other: number };
// Domain of an abstained row. Determined by its source artifact (unambiguous), except front-half
// gaps (unknown-role origin front_half_*) which are carved out as a distinct, mutually-exclusive slice.
function abstainDomain(it: EnvelopeItem): keyof AbstainedByDomain {
  if (String(it.descriptor?.gap_kind ?? "").startsWith("front_half_")) return "front_half";
  const src = String(it.source_artifact ?? "");
  if (src.startsWith("calls/")) return "calls";
  if (src.startsWith("render-pack/") || src.includes("adapter-outputs")) return "data";
  if (src.startsWith("unknown-roles/")) return "unknown_roles";
  if (src.startsWith("inferred/")) return "ai_inferred";
  return "other";
}
// Bare CALLS reason for the family map: strip the ":callerGapSubreason" the classifier composes into
// failure_reason, so the family map sees the typed reason enum only (e.g. "caller_context_gap").
function bareCallsReason(it: EnvelopeItem): string {
  const fr = String(it.verification?.failure_reason ?? "");
  const i = fr.indexOf(":");
  return i >= 0 ? fr.slice(0, i) : fr;
}
// Short labels for the boundary shape in the summary one-liner / Rust note.
const FAMILY_SHORT: Record<CallsAbstainBoundaryBreakdown["by_family"][number]["family"], string> = {
  LEAVES_REPO: "leaves-repo", NOT_FIRST_PARTY: "not-first-party/non-call",
  IRREDUCIBLY_DYNAMIC: "dynamic", CALLER_UNNAMEABLE: "caller-gap", OTHER: "other",
};
function boundaryShape(b: CallsAbstainBoundaryBreakdown): string {
  return b.by_family.map((f) => `${f.pct}% ${FAMILY_SHORT[f.family]}`).join(", ");
}

// ================================================================= Tool 1: whole-repo envelope
export type CoverageEnvelopeInput = { repo_id?: string; run_root?: string; coverage_mode?: CoverageMode; include_top_gaps?: boolean; top_gap_limit?: number };
export function coverageEnvelope(input: CoverageEnvelopeInput, defaultTarget?: string): Json | CoverageToolError {
  const r = resolveAndClassify(input, defaultTarget); if (isErr(r)) return r;
  const mode: CoverageMode = input.coverage_mode === "verified_only" ? "verified_only" : "verified_plus_inferred";
  const includeTop = input.include_top_gaps !== false;
  const topLimit = Math.max(0, Math.min(100, Number(input.top_gap_limit ?? 10) | 0));
  const k = LAYER_COUNTS(r.items);
  const total = r.items.length;

  // Abstain domain partition + CALLS boundary breakdown (read-side aggregation over existing rows).
  const abstainedItems = r.items.filter((i) => i.classification.layer === "not_verified.abstained");
  const abstained_by_domain: AbstainedByDomain = { calls: 0, data: 0, unknown_roles: 0, front_half: 0, ai_inferred: 0, other: 0 };
  for (const it of abstainedItems) abstained_by_domain[abstainDomain(it)] += 1;
  const callAbstainRows = abstainedItems.filter((i) => abstainDomain(i) === "calls").map((i) => ({ reason: bareCallsReason(i) }));
  const calls_abstained_boundary: CallsAbstainBoundaryBreakdown | undefined =
    callAbstainRows.length > 0 ? callsAbstainBoundaryBreakdown(callAbstainRows) : undefined;

  const contradicted = k.contradicted, inferred = k.inferred_candidate;
  const recommendation = contradicted > 0 ? "inspect_gaps_first" : inferred > 0 ? "use_verified_plus_labeled_inferred" : "use_verified_core_only";
  const verifiedTotal = k.verified_direct_static + k.verified_ai_guided_static;

  // top gaps: contradicted first, then inferred, then abstained — the rows worth inspecting (never the full dump).
  const order: CoverageLayer[] = ["not_verified.contradicted", "not_verified.inferred_candidate", "not_verified.abstained"];
  const gapItems = order.flatMap((l) => r.items.filter((i) => i.classification.layer === l));
  const top_gaps = includeTop ? gapItems.slice(0, topLimit).map((it, i) => { const m = mapRow(it); return { rank: i, gap_id: m.gap_id, role: m.role, gap_kind: m.gap_kind, file: m.file, line: m.line, reason: m.reason, source: it.source_artifact }; }) : undefined;

  const out: Json = {
    schemaVersion: "akasha.mcp.coverage_envelope.v0",
    repo: { repo_id: input.repo_id ?? null, run_root: r.runRoot, scan_run_id: null, commit_sha: null, generated_at: null },
    coverage_mode: mode,
    counts: { ...k, stale: 0, total_known_rows: total, abstained_by_domain, ...(calls_abstained_boundary ? { calls_abstained_boundary } : {}) },
    readiness: {
      canPresentAsCompleteGraph: false, completeForVerifiedLayer: r.cov.completeForVerifiedLayer,
      safeToUseVerifiedCore: verifiedTotal > 0,
      safeToUseInferredCandidates: inferred > 0 && mode === "verified_plus_inferred",
      defaultAgentRecommendation: recommendation,
    },
    summary: {
      one_line: calls_abstained_boundary
        ? `${verifiedTotal} verified row(s); ${calls_abstained_boundary.total_abstains} call abstain(s): ${boundaryShape(calls_abstained_boundary)}. Total abstained rows across all surfaces: ${k.abstained}. Not a complete graph.`
        : `${verifiedTotal} verified row(s) (${k.verified_direct_static} direct, ${k.verified_ai_guided_static} ai-guided), ${inferred} inferred candidate(s), ${k.abstained} abstained/gap, ${contradicted} contradicted. Not a complete graph.`,
      verified_core_note: verifiedTotal > 0 ? "Use verified rows for grounded context; they are independently proven." : "No verified rows in this run; treat all context as unproven.",
      inferred_note: inferred > 0 ? "Inferred candidates are AI-guided suggestions, not facts — use only when labeled as inferred." : "No inferred candidates.",
      gap_note: `${k.abstained} abstained/gap row(s) are first-class unknowns (not absence). Inspect relevant gaps before broad claims.`,
      ...(contradicted > 0 ? { contradiction_note: `${contradicted} contradicted row(s): independent evidence disagrees with a proposal. Inspect before trusting that scope.` } : {}),
    },
    ...(top_gaps ? { top_gaps } : {}),
    canPresentAsCompleteGraph: false,
  };
  // Evidence tiers for all present stacks (not just Rust)
  const evidenceTiers: Record<string, Json> = {};
  const rustTier = rustEvidenceTier(r.runRoot);
  if (rustTier) {
    if (calls_abstained_boundary && Number(rustTier.calls_abstains) > 0) {
      rustTier.calls_abstained_boundary = calls_abstained_boundary;
      rustTier.note = `${rustTier.note} Boundary: ${boundaryShape(calls_abstained_boundary)}.`;
    }
    evidenceTiers.rust = rustTier;
  }
  const pythonTier = stackEvidenceTier(r.runRoot, "python");
  if (pythonTier) evidenceTiers.python = pythonTier;
  const tsTier = stackEvidenceTier(r.runRoot, "typescript");
  if (tsTier) evidenceTiers.typescript = tsTier;
  if (Object.keys(evidenceTiers).length > 0) out.evidence_tiers = evidenceTiers;
  // Cold tables from render-pack dark_star_state
  const coldTables = coldTablesFromRenderPack(r.runRoot);
  if (coldTables) out.cold_tables = coldTables;
  // Shared run-level CALLS postpass (Step 10): additive, read-only.
  const cpp = sharedCallsPostpassView(r.runRoot);
  if (cpp) out.calls_postpass = cpp;
  // Stack ingest contract (Step 9): additive, read-only. Does not touch counts/classification/evidence_tiers/boundary.
  const si = buildStackIngest(r.runRoot, r.items);
  if (si) {
    out.stack_ingest = si.stack_ingest;
    out.stack_ingest_results = si.stack_ingest_results;
    const NAME: Record<StackId, string> = { rust: "Rust", python: "Python", typescript: "TypeScript" };
    (out.summary as Json).stack_note =
      "Stacks: " + si.stack_ingest_results.map((s) => `${NAME[s.stack]} ${precisionLabel(s.precisionClass)}${s.degraded ? " (degraded)" : ""}`).join(", ") + ". Not a complete graph.";
  }
  return out;
}

// ================================================================= Tool 2: scoped query
export type CoverageQueryInput = { repo_id?: string; run_root?: string; scope: CoverageScope; coverage_mode?: CoverageMode; include_rows?: boolean; row_limit?: number; include_neighbors_hint?: boolean };
function matchesScope(it: EnvelopeItem, scope: CoverageScope): boolean {
  switch (scope.type) {
    case "file": return normPath(it.subject?.file ?? "") === normPath(scope.path);
    case "symbol": return (it.subject?.symbol_id ?? null) === scope.symbolId;                       // exact id, no name fuzzing
    case "table": return DATA_FAMILIES.has(it.family) && (it.target?.id ?? null) === scope.dataObjectId;
    case "role": return (it.descriptor?.role ?? null) === scope.role;
    case "gap_kind": return (it.descriptor?.gap_kind ?? null) === scope.gap_kind;
    case "gap_id": return (it.descriptor?.gap_id ?? null) === scope.gap_id;
    default: return false;
  }
}
export function coverageQuery(input: CoverageQueryInput, defaultTarget?: string): Json | CoverageToolError {
  const scope = input.scope;
  if (!scope || typeof scope !== "object" || typeof (scope as any).type !== "string") return err("INVALID_SCOPE", "scope must be an object with a recognized `type`.");
  if (!["file", "symbol", "table", "role", "gap_kind", "gap_id"].includes(scope.type)) return err("INVALID_SCOPE", `Unrecognized scope type: ${(scope as any).type}`);
  const r = resolveAndClassify(input, defaultTarget); if (isErr(r)) return r;
  const mode: CoverageMode = input.coverage_mode === "verified_only" ? "verified_only" : "verified_plus_inferred";
  const includeRows = input.include_rows === true;
  const includeNeighbors = input.include_neighbors_hint !== false;
  const reqLimit = Number(input.row_limit ?? 25) | 0;
  const rowLimit = Math.max(0, Math.min(100, reqLimit));   // hard cap 100 (§7)

  const scoped = r.items.filter((it) => matchesScope(it, scope));
  const k = LAYER_COUNTS(scoped);
  const total = scoped.length;
  const verifiedTotal = k.verified_direct_static + k.verified_ai_guided_static;

  let recommendation: string;
  if (total === 0) recommendation = "scope_not_found";
  else if (k.contradicted > 0 || k.abstained > 0) recommendation = "inspect_scope_gaps_first";
  else if (k.inferred_candidate > 0) recommendation = "use_verified_plus_labeled_inferred";
  else recommendation = "use_verified_core_only";

  const completeForScope = total > 0 && scoped.every((i) => VERIFIED_LAYERS.has(i.classification.layer));

  const out: Json = {
    schemaVersion: "akasha.mcp.coverage_query.v0",
    repo: { repo_id: input.repo_id ?? null, run_root: r.runRoot, scan_run_id: null, commit_sha: null },
    scope, coverage_mode: mode,
    counts: { ...k, stale: 0, total_scope_rows: total },
    readiness: {
      canPresentAsCompleteGraph: false, completeForScope,
      safeToUseVerifiedCore: verifiedTotal > 0,
      safeToUseInferredCandidates: k.inferred_candidate > 0 && mode === "verified_plus_inferred",
      recommendation,
    },
    canPresentAsCompleteGraph: false,
  };

  if (total === 0) {
    out.note = "No classified rows were found for this scope in the current artifacts. This is not proof that the scope has no dependencies/gaps — only that the current artifacts classify nothing here.";
  } else if (includeRows) {
    const returned = scoped.slice(0, rowLimit);
    out.rows = returned.map(mapRow);
    out.pagination = { row_limit: rowLimit, returned: returned.length, truncated: total > rowLimit, next_cursor: total > rowLimit ? String(rowLimit) : null };
  }
  if (includeNeighbors && total > 0) {
    out.neighbors_hint = {
      suggested_tool: "akasha.get_neighbors",
      suggested_scope: scope.type === "file" ? { file: (scope as any).path } : scope.type === "symbol" ? { symbolId: (scope as any).symbolId } : scope,
      note: "For verified relationships around this scope, query the topology neighbors tool. Coverage here reflects classified evidence only, not a complete dependency graph.",
    };
  }
  return out;
}

// ================================================================= MCP ToolSpec registration (additive)
export function createCoverageToolSpecs(defaultTarget?: string): Array<{ name: string; description: string; inputSchema: Json; handler: (input: any) => any }> {
  return [
    {
      name: "akasha.coverageEnvelope",
      description: "Read-only repo-level coverage/readiness envelope from the evidence classifier. Leads with the verified core + summarized gaps (does not dump abstentions). canPresentAsCompleteGraph:false.",
      inputSchema: { type: "object", additionalProperties: false, properties: {
        repo_id: { type: "string" }, run_root: { type: "string" },
        coverage_mode: { type: "string", enum: ["verified_only", "verified_plus_inferred"] },
        include_top_gaps: { type: "boolean" }, top_gap_limit: { type: "number" } } },
      handler: (input: any) => coverageEnvelope(input ?? {}, defaultTarget),
    },
    {
      name: "akasha.coverageQuery",
      description: "Read-only scoped coverage query (file/symbol/table/role/gap_kind/gap_id) from the evidence classifier. Rows only on request, capped at 100. Scope-not-found means no classified rows in current artifacts, not absence. canPresentAsCompleteGraph:false.",
      inputSchema: { type: "object", additionalProperties: false, required: ["scope"], properties: {
        repo_id: { type: "string" }, run_root: { type: "string" }, scope: { type: "object" },
        coverage_mode: { type: "string", enum: ["verified_only", "verified_plus_inferred"] },
        include_rows: { type: "boolean" }, row_limit: { type: "number" }, include_neighbors_hint: { type: "boolean" } } },
      handler: (input: any) => coverageQuery(input ?? {}, defaultTarget),
    },
  ];
}

// CLI: `tsx scripts/mcp-coverage-tool-v0.ts --run-root <root> [--scope-file <path>]`
function isMain(): boolean { try { return path.resolve(process.argv[1] ?? "") === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")); } catch { return false; } }
if (isMain()) {
  const a = process.argv.slice(2); const get = (f: string) => { const i = a.indexOf(f); return i >= 0 ? a[i + 1] : undefined; };
  const run_root = get("--run-root"); const scopeFile = get("--scope-file");
  if (scopeFile) process.stdout.write(JSON.stringify(coverageQuery({ run_root, scope: { type: "file", path: scopeFile }, include_rows: a.includes("--rows") }), null, 2) + "\n");
  else process.stdout.write(JSON.stringify(coverageEnvelope({ run_root }), null, 2) + "\n");
}
