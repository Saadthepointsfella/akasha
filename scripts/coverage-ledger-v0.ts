// Akasha Pack-Level Coverage Ledger + Safety Contract v0.
// Declares the boundary of Akasha's EXTRACTION METHOD at pack level (not repo semantics). Deterministic,
// framework-agnostic, slice-local. No LLM, no CPG, no new analyzer. Additive to change_criterion_context.
//
// Principle: Akasha does not claim "there is a 2FA bypass here". It claims "I model call/data/import/def
// edges; I do NOT model control-flow/middleware/runtime invocation/state-flow; in THIS slice I found located
// fingerprints of those unmodeled areas; therefore this pack must not be treated as complete."

export type ModeledEdgeKind = "call_edge" | "data_access" | "import" | "symbol_def" | "direct_reference";
export type UnmodeledEdgeKind =
  | "control_flow_guard" | "entrypoint_or_unresolved_invocation" | "decorator_interceptor"
  | "middleware_or_request_lifecycle" | "runtime_dispatch" | "external_library" | "reflection_dynamic"
  | "aliasing_or_state_flow" | "framework_registration" | "global_state_or_session_flow";
export type EvidenceRef = { filePath?: string; line?: number; symbolId?: string; sourceTool?: string; scan_run_id?: string };
export type Distance = "criterion" | "must_neighborhood" | "should_neighborhood" | "nearby" | "global";

export type LocalizedCoverageGap = {
  kind: "abstention" | "entrypoint_or_unresolved_invocation_gap" | "unmodeled_proximity" | "decorator_fingerprint" | "guard_fingerprint" | "external_boundary" | "dense_unresolved_region";
  category: UnmodeledEdgeKind;
  file: string; line?: number; symbol?: string;
  distance_from_criterion: Distance;
  evidence: EvidenceRef[];
  why: string;
};
export type SufficiencyStatus = "safe_as_direct_context" | "partial_structural_context" | "unsafe_as_complete" | "requires_manual_flow_review";
export type CoverageLedger = {
  modeled: ModeledEdgeKind[];
  unmodeled_static: Array<{ kind: UnmodeledEdgeKind; description: string }>;
  localized_gaps: LocalizedCoverageGap[];
  sufficiency_status: SufficiencyStatus;
  status_reasons: string[];
  action_required?: { severity: "notice" | "warning" | "blocking"; instruction: string; must_inspect: LocalizedCoverageGap[] };
  signals_available: Record<string, boolean>;
  canPresentAsCompleteGraph: false;
};

export const MODELED_EDGE_KINDS: ModeledEdgeKind[] = ["call_edge", "data_access", "import", "symbol_def", "direct_reference"];

export const AKASHA_UNMODELED_EDGE_TAXONOMY: Array<{ kind: UnmodeledEdgeKind; description: string }> = [
  { kind: "control_flow_guard", description: "Akasha does not model control dependence: branches, guards, early returns, auth checks, feature flags, or conditionally executed paths." },
  { kind: "entrypoint_or_unresolved_invocation", description: "Akasha may not resolve symbols invoked by framework/runtime machinery, registration, CLI hooks, route wiring, middleware, signals, tests, or external callers." },
  { kind: "decorator_interceptor", description: "Akasha does not fully model decorators/wrappers as behavior-changing interceptors unless represented by ordinary call/data edges." },
  { kind: "middleware_or_request_lifecycle", description: "Akasha does not model request/response lifecycle ordering or middleware invocation semantics." },
  { kind: "runtime_dispatch", description: "Akasha does not resolve dynamic dispatch/runtime target selection unless a deterministic edge exists." },
  { kind: "external_library", description: "Akasha does not model behavior inside unindexed external library code." },
  { kind: "reflection_dynamic", description: "Akasha does not resolve reflection, getattr, dynamic imports, computed property access, or runtime-generated calls." },
  { kind: "aliasing_or_state_flow", description: "Akasha does not fully model aliasing, shared mutable state, session propagation, or stateful value flow." },
  { kind: "framework_registration", description: "Akasha may not model framework registration mechanisms unless they appear as ordinary references/imports/calls." },
  { kind: "global_state_or_session_flow", description: "Akasha does not fully model global/session/request state propagation." },
];

export function getStaticUnmodeledTaxonomy() { return AKASHA_UNMODELED_EDGE_TAXONOMY; }

// abstain reason -> unmodeled category. external_callee is LOW severity (does not escalate status).
const ABSTAIN_CATEGORY: Record<string, UnmodeledEdgeKind> = {
  external_callee: "external_library",
  unresolved_reference: "entrypoint_or_unresolved_invocation",
  non_callable_target: "entrypoint_or_unresolved_invocation",
  caller_context_gap: "entrypoint_or_unresolved_invocation",
  unindexed_callee: "entrypoint_or_unresolved_invocation",
  coverage_excluded: "entrypoint_or_unresolved_invocation",
  unresolved_dynamic_dispatch: "runtime_dispatch",
  generic_type_dispatch: "runtime_dispatch",
  trait_object_dispatch: "runtime_dispatch",
  function_pointer_call: "runtime_dispatch",
  closure_variable_call: "runtime_dispatch",
};
export function mapFingerprintToUnmodeledCategory(reason: string): UnmodeledEdgeKind { return ABSTAIN_CATEGORY[reason] || "entrypoint_or_unresolved_invocation"; }

const HIGH_RISK = new Set<UnmodeledEdgeKind>(["runtime_dispatch", "reflection_dynamic", "entrypoint_or_unresolved_invocation", "aliasing_or_state_flow", "global_state_or_session_flow"]);
// STRONG boundary keywords only (broad words like user/request/admin are deliberately excluded to avoid overfire).
const STRONG_BOUNDARY = /(auth|login|logout|signin|signout|session|token|permission|[^a-z]2fa|otp|csrf|credential|secret|webauthn|totp|password|oauth|sudo|middleware)/i;
export function isBoundarySensitive(symbol?: string, file?: string): boolean {
  const hay = `${symbol || ""} ${file || ""}`.toLowerCase().replace(/[_./-]/g, " ");
  return STRONG_BOUNDARY.test(` ${hay} `);
}

type Abstain = { caller?: { symbolId?: string }; calleeText?: string; reason?: string; callSite?: { file?: string; startLine?: number } };
export interface LedgerSubstrate {
  abstainsByCaller: Map<string, Abstain[]>;
  callersByCallee: Map<string, unknown[]>;
  scan_run_id?: string;
}
export interface LedgerSlice {
  criterionSymbolId?: string; criterionFile?: string; criterionName?: string;
  mustFunctionIds: string[];       // symbolIds of MUST functions (callers/callees/touchers)
  criterionHasResolvedCallers: boolean;
}

const DENSE_THRESHOLD = 15;        // high-risk abstains at the criterion's OWN callees -> dense region (rare; pathological)
const PER_CATEGORY_CAP = 6;        // located evidence cap per category (counts still summarized in why)

function abstainGaps(sub: LedgerSubstrate, slice: LedgerSlice): LocalizedCoverageGap[] {
  const out: LocalizedCoverageGap[] = [];
  const seen = new Map<UnmodeledEdgeKind, number>();
  const push = (a: Abstain, distance: Distance) => {
    const cat = mapFingerprintToUnmodeledCategory(String(a.reason || ""));
    const n = seen.get(cat) || 0; if (n >= PER_CATEGORY_CAP) { seen.set(cat, n + 1); return; }
    seen.set(cat, n + 1);
    out.push({
      kind: cat === "external_library" ? "external_boundary" : "abstention", category: cat,
      file: String(a.callSite?.file || ""), line: a.callSite?.startLine, symbol: String(a.calleeText || ""),
      distance_from_criterion: distance,
      evidence: [{ filePath: a.callSite?.file, line: a.callSite?.startLine, sourceTool: "calls_abstains", scan_run_id: sub.scan_run_id }],
      why: cat === "external_library"
        ? "An unresolved/external callee near this point — Akasha does not model behavior inside unindexed external code."
        : `An ${a.reason} boundary near this point — Akasha did not resolve this invocation; its target/behavior is outside the modeled edges.`,
    });
  };
  for (const a of sub.abstainsByCaller.get(slice.criterionSymbolId || "") || []) push(a, "criterion");
  for (const fid of slice.mustFunctionIds) if (fid !== slice.criterionSymbolId) for (const a of sub.abstainsByCaller.get(fid) || []) push(a, "must_neighborhood");
  return out;
}

function entrypointGaps(slice: LedgerSlice): LocalizedCoverageGap[] {
  if (slice.criterionHasResolvedCallers) return [];
  return [{
    kind: "entrypoint_or_unresolved_invocation_gap", category: "entrypoint_or_unresolved_invocation",
    file: String(slice.criterionFile || ""), symbol: slice.criterionName,
    distance_from_criterion: "criterion",
    evidence: [{ filePath: slice.criterionFile, symbolId: slice.criterionSymbolId, sourceTool: "callersByCallee" }],
    why: "This symbol is referenced or registered but has no resolved caller in Akasha's call graph. Its invocation context may be outside the modeled call edges (framework entrypoint, middleware/hook/signal, CLI, test, decorator registration, exported API, external usage, or unmodeled invocation).",
  }];
}

function denseRegion(abst: LocalizedCoverageGap[]): LocalizedCoverageGap[] {
  const highCrit = abst.filter((g) => HIGH_RISK.has(g.category) && (g.distance_from_criterion === "criterion" || g.distance_from_criterion === "must_neighborhood"));
  // count includes capped overflow approximation via per-category; use the located count as a floor
  if (highCrit.length < DENSE_THRESHOLD) return [];
  const file = highCrit[0]!.file;
  return [{ kind: "dense_unresolved_region", category: "entrypoint_or_unresolved_invocation", file, distance_from_criterion: "must_neighborhood",
    evidence: highCrit.slice(0, 3).flatMap((g) => g.evidence),
    why: `${highCrit.length}+ unresolved/dynamic boundaries cluster in this region — the structural slice is likely incomplete here.` }];
}

export function buildCoverageLedger(sub: LedgerSubstrate, slice: LedgerSlice): CoverageLedger {
  const signals_available = { abstentions: true, entrypoint_gap_query: true, dense_region: true, decorator_fingerprint: false, guard_fingerprint: false };
  const abst = abstainGaps(sub, slice);
  const entry = entrypointGaps(slice);
  const dense = denseRegion(abst);
  const localized_gaps = [...entry, ...dense, ...abst];
  const inCritMust = (g: LocalizedCoverageGap) => g.distance_from_criterion === "criterion" || g.distance_from_criterion === "must_neighborhood";

  // Escalation is driven by the CRITERION'S OWN unmodeled invocations (raw, not capped) — NOT the
  // MUST-neighborhood callers' abstains, which are pervasive in any framework code and would overfire.
  const critOwnRaw = sub.abstainsByCaller.get(slice.criterionSymbolId || "") || [];
  const critOwnHighRisk = critOwnRaw.filter((a) => HIGH_RISK.has(mapFingerprintToUnmodeledCategory(String(a.reason || "")))).length;
  const boundary = isBoundarySensitive(slice.criterionName, slice.criterionFile);
  const critEntrypoint = entry.length > 0;
  const denseCrit = critOwnHighRisk >= DENSE_THRESHOLD;
  const mustHasFingerprint = localized_gaps.some((g) => g.distance_from_criterion === "must_neighborhood" && g.category !== "external_library");

  let status: SufficiencyStatus, reasons: string[] = [];
  if (boundary && (critOwnHighRisk > 0 || critEntrypoint)) {
    status = "requires_manual_flow_review";
    reasons = [`criterion is boundary-sensitive (auth/session/token/2fa-class name) AND ${critOwnHighRisk} unmodeled-invocation/dynamic fingerprint(s) sit at the criterion itself`, "state/session/middleware/control-flow that Akasha does not model is exactly what governs this kind of code"];
  } else if (critEntrypoint || denseCrit) {
    status = "unsafe_as_complete";
    reasons = [critEntrypoint ? "the criterion has no resolved caller — its caller set is definitionally incomplete (invoked via unmodeled machinery)" : `a dense cluster (${critOwnHighRisk}) of unresolved/dynamic boundaries sits at the criterion itself`];
  } else if (critOwnHighRisk > 0) {
    status = "partial_structural_context";
    reasons = [`${critOwnHighRisk} unresolved/dynamic boundary fingerprint(s) at the criterion — useful but not complete; verify if the change depends on those invocations`];
  } else if (mustHasFingerprint || localized_gaps.some((g) => g.category !== "external_library")) {
    status = "partial_structural_context";
    reasons = ["located gaps exist in the MUST neighborhood (callers/touchers have unresolved/dynamic invocations) — pack is useful but not complete; the criterion itself is clean"];
  } else {
    status = "safe_as_direct_context";
    reasons = ["no unmodeled-invocation/control-flow fingerprints at the criterion (still not a complete graph)"];
  }

  const ledger: CoverageLedger = {
    modeled: MODELED_EDGE_KINDS.slice(),
    unmodeled_static: AKASHA_UNMODELED_EDGE_TAXONOMY,
    localized_gaps, sufficiency_status: status, status_reasons: reasons,
    signals_available, canPresentAsCompleteGraph: false,
  };

  if (status === "requires_manual_flow_review" || status === "unsafe_as_complete") {
    ledger.action_required = {
      severity: "blocking",
      instruction: "Do not treat MUST_READ as complete. Akasha resolved direct call/data/import edges but found located unmodeled invocation/control-flow fingerprints near this criterion. Before making an impact or security claim, inspect the listed gaps and verify request/session/middleware/decorator/control-flow paths manually (e.g. consumers that read shared/session state, middleware/entrypoints that bypass this code, and guarded branches).",
      must_inspect: localized_gaps.filter((g) => inCritMust(g) && (HIGH_RISK.has(g.category) || g.kind === "entrypoint_or_unresolved_invocation_gap" || g.kind === "dense_unresolved_region")).slice(0, 12),
    };
  } else if (status === "partial_structural_context") {
    ledger.action_required = {
      severity: "warning",
      instruction: "This pack is useful structural context but not complete. If your change depends on the flagged regions, verify them with the repository tools before concluding.",
      must_inspect: localized_gaps.filter((g) => inCritMust(g) && g.category !== "external_library").slice(0, 8),
    };
  }
  return ledger;
}
