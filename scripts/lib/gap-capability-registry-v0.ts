// Akasha Gap Capability Registry v0 — the SINGLE SOURCE OF TRUTH for gap CEILINGS, the reason→kind map, and
// blocked_by reasons. Consumed by change-criterion-context-pack, eligible-gap-surface, the unified
// gap_capability_surface tool/CLI, the campaign runner, and the report.
//
// PRODUCT INVARIANT (enforced): every gap shown to an agent carries its ceiling; no surface may advertise
// fillability the verifier cannot deliver. Proposals are RECORDED and receive a VERDICT — never "added"/
// "accepted". A confirmed fact is served from independent static evidence; the proposal itself is never served
// as an edge and is never its own evidence. Akasha calls no LLM.
//
// GREP-GUARD: no CEILING / blocked_by string literal may live outside this module. Other modules import the
// constants/helpers below. (Enforced by gap-capability-registry-v0-test.ts.)

// ------------------------------------------------------------------ CEILING: closed set of five
export const CEILINGS = ["CONFIRMABLE", "REFUTABLE_ONLY", "ANNOTATION_ONLY", "NOT_PROPOSABLE", "NONE_POSSIBLE"] as const;
export type Ceiling = (typeof CEILINGS)[number];
// Named accessors so consuming logic references ceiling values through the registry (never a bare quoted
// literal) — this is what lets the grep-guard forbid ceiling string literals outside this module.
export const CEILING = { CONFIRMABLE: "CONFIRMABLE", REFUTABLE_ONLY: "REFUTABLE_ONLY", ANNOTATION_ONLY: "ANNOTATION_ONLY", NOT_PROPOSABLE: "NOT_PROPOSABLE", NONE_POSSIBLE: "NONE_POSSIBLE" } as const satisfies Record<string, Ceiling>;
/** Ceiling-first ordering rank (CONFIRMABLE=0 … NONE_POSSIBLE=4), derived from CEILINGS order. */
export function ceilingRank(c: Ceiling): number { return CEILINGS.indexOf(c); }
export function isCeiling(x: unknown): x is Ceiling { return typeof x === "string" && (CEILINGS as readonly string[]).includes(x); }
export function assertCeiling(x: unknown): Ceiling { if (!isCeiling(x)) throw new Error(`gap-capability-registry: unknown ceiling '${String(x)}' (closed set: ${CEILINGS.join(", ")})`); return x; }

/** A fill AFFORDANCE (propose button / writer) may render only for these ceilings. NONE_POSSIBLE and
 *  NOT_PROPOSABLE never render a fill action — reports and disabled cards only. */
export function rendersFillAffordance(ceiling: Ceiling): boolean {
  return ceiling === "CONFIRMABLE" || ceiling === "REFUTABLE_ONLY" || ceiling === "ANNOTATION_ONLY";
}

// ------------------------------------------------------------------ blocked_by: closed set
export const BLOCKED_BY_REASONS = [
  "candidate_implementor_verifier_unwired",
  "sql_function_body_resolver_v0_unbuilt",
  "no_verifier_attached_by_design",
  "absence_is_not_static_evidence",
  "unmapped_boundary_reason",
] as const;
export type BlockedBy = (typeof BLOCKED_BY_REASONS)[number];

// ------------------------------------------------------------------ confirmation_path: closed set
// HOW (if ever) a proposal of this class becomes confirmed. Distinct from verdict_timing (WHEN a verdict is
// computed) — this says by WHAT INDEPENDENT MECHANISM confirmation could arrive.
export const CONFIRMATION_PATHS = [
  "existing_evidence_check",              // synchronous — only if independent evidence already exists at the site
  "substrate_improvement_or_code_change", // only after a later independent substrate run produces evidence at the site
  "next_rescan_data_adapter",             // by a normal future rescan through the data adapter (render/data-ray evidence)
  "none",                                 // no confirmation path — annotation-only / not proposable / impossible by nature
] as const;
export type ConfirmationPath = (typeof CONFIRMATION_PATHS)[number];
export function isConfirmationPath(x: unknown): x is ConfirmationPath { return typeof x === "string" && (CONFIRMATION_PATHS as readonly string[]).includes(x); }

// Registry-sourced copy (reused by every surface; never duplicated as hardcoded strings elsewhere).
export const CONFIRMATION_PATH_ONE_LINERS: Readonly<Record<ConfirmationPath, string>> = {
  existing_evidence_check: "confirmable synchronously ONLY if independent evidence already exists at the site (verifier-smoke / already-proven sites — not the normal path for a genuine gap)",
  substrate_improvement_or_code_change: "confirmation can only arrive from a LATER sidecar-blind substrate run that produces independent evidence at the site (improved extraction, changed scan mode, restored source/toolchain, or a new commit) — never by re-proposing against the same evidence state",
  next_rescan_data_adapter: "confirmation arrives on a normal future rescan through the data adapter, using independent render/data-ray evidence — recorded now, verdict later",
  none: "no confirmation path exists: annotation-only, not proposable, or impossible by nature",
};

// The load-bearing semantics note for call-site classes (exported; reused by surfaces, never re-typed).
export const CALL_SITE_CONFIRMATION_SEMANTICS =
  "For call-site classes, verified_exact at propose time is STRUCTURALLY UNREACHABLE on genuine unresolved gaps: " +
  "a genuine unresolved_ref / unindexed_callee site is a gap precisely because the current verified CALLS substrate produced no first-party edge there. " +
  "So propose-time verification can normally only CONTRADICT (if a different independent edge exists) or leave it STILL_UNPROVEN. " +
  "Confirmation, if it ever arrives, comes from a later sidecar-blind rescan under improved independent evidence (improved substrate, changed scan mode, restored source/toolchain, or a new repo commit). " +
  "The June smoke confirmed already-proven sites to test the machinery; that is NOT the normal confirmation path for genuine gaps.";

// ------------------------------------------------------------------ gap classes: closed set
export const GAP_CLASSES = [
  "unresolved_ref", "unindexed_callee", "data_relevant_gap", "table_link",
  "dynamic_call", "rpc_to_table", "write_inferred_raw",
  "code_context_gap", "front_half", "external_or_noise", "dark_star_unused",
] as const;
export type GapClass = (typeof GAP_CLASSES)[number];

export type VerdictTiming = "synchronous" | "next_rescan" | "none";
export type CeilingRule = "static" | "cha_membership";

export interface ClassRecord {
  class: GapClass;
  default_ceiling: Ceiling;
  /** "static" — every instance serves default_ceiling. Named rule — per-instance ceiling is COMPUTED
   *  (see computeInstanceCeiling); until its verifier is wired, every instance still serves the default. */
  ceiling_rule: CeilingRule;
  writer_tool: string | null;
  verifier: string | null;
  blocked_by: BlockedBy | null;
  why_not_confirmable: string | null;
  future_verifier: string | null;
  verdict_timing: VerdictTiming;
  confirmation_path: ConfirmationPath;
}

// The proposable site/target gap_kinds that mint a gap_id and route to a writer.
export const PROPOSABLE_CALL_SITE_KINDS = ["unresolved_ref", "unindexed_callee", "dynamic_call"] as const;
export type ProposableCallSiteKind = (typeof PROPOSABLE_CALL_SITE_KINDS)[number];
/** Kept for compat with batch-gap-fill-driver's prior local Set (single-sourced here). */
export const ELIGIBLE_GAP_KINDS: ReadonlySet<string> = new Set(PROPOSABLE_CALL_SITE_KINDS);

// dynamic_call's per-instance verifier (Candidate Implementor Enumerator) is BUILT STANDALONE but NOT WIRED
// and cannot invoke without declared-receiver-type derivation. Until this is true, cha_membership resolves to
// the default (ANNOTATION_ONLY). Flipping this flag is a separate, gated build (Phase 4.1 forbids it here).
export const CANDIDATE_IMPLEMENTOR_VERIFIER_WIRED = false as const;

const R = (rec: ClassRecord): ClassRecord => rec;
export const CLASS_REGISTRY: Readonly<Record<GapClass, ClassRecord>> = {
  unresolved_ref: R({ class: "unresolved_ref", confirmation_path: "substrate_improvement_or_code_change", default_ceiling: "CONFIRMABLE", ceiling_rule: "static",
    writer_tool: "propose_resolution", verifier: "verifiedCalleeAtSite", blocked_by: null, why_not_confirmable: null,
    future_verifier: null, verdict_timing: "synchronous" }),
  unindexed_callee: R({ class: "unindexed_callee", confirmation_path: "substrate_improvement_or_code_change", default_ceiling: "CONFIRMABLE", ceiling_rule: "static",
    writer_tool: "propose_resolution", verifier: "verifiedCalleeAtSite", blocked_by: null, why_not_confirmable: null,
    future_verifier: null, verdict_timing: "synchronous" }),
  data_relevant_gap: R({ class: "data_relevant_gap", confirmation_path: "next_rescan_data_adapter", default_ceiling: "CONFIRMABLE", ceiling_rule: "static",
    writer_tool: "fill_inferred", verifier: "verifiedTableAtSite", blocked_by: null, why_not_confirmable: null,
    future_verifier: null, verdict_timing: "next_rescan" }),
  table_link: R({ class: "table_link", confirmation_path: "next_rescan_data_adapter", default_ceiling: "CONFIRMABLE", ceiling_rule: "static",
    writer_tool: "fill_inferred", verifier: "verifiedTableAtSite", blocked_by: null, why_not_confirmable: null,
    future_verifier: null, verdict_timing: "next_rescan" }),
  dynamic_call: R({ class: "dynamic_call", confirmation_path: "none", default_ceiling: "ANNOTATION_ONLY", ceiling_rule: "cha_membership",
    writer_tool: "propose_resolution", verifier: null, blocked_by: "candidate_implementor_verifier_unwired",
    why_not_confirmable: "dynamic dispatch has no static callee without runtime type information; the candidate-implementor verifier is built but not wired and cannot invoke without declared-receiver-type derivation",
    future_verifier: "Candidate Implementor Enumerator + declared-receiver-type derivation", verdict_timing: "synchronous" }),
  rpc_to_table: R({ class: "rpc_to_table", confirmation_path: "none", default_ceiling: "ANNOTATION_ONLY", ceiling_rule: "static",
    writer_tool: "write_inferred", verifier: null, blocked_by: "sql_function_body_resolver_v0_unbuilt",
    why_not_confirmable: "resolving which tables a db function touches requires reading the SQL function body; no such resolver exists in v0",
    future_verifier: "SQL Function Body Resolver v0", verdict_timing: "none" }),
  write_inferred_raw: R({ class: "write_inferred_raw", confirmation_path: "none", default_ceiling: "ANNOTATION_ONLY", ceiling_rule: "static",
    writer_tool: "write_inferred", verifier: null, blocked_by: "no_verifier_attached_by_design",
    why_not_confirmable: "a raw annotation attaches no verifier by design; it stays unproven forever",
    future_verifier: null, verdict_timing: "none" }),
  code_context_gap: R({ class: "code_context_gap", confirmation_path: "none", default_ceiling: "NOT_PROPOSABLE", ceiling_rule: "static",
    writer_tool: null, verifier: null, blocked_by: null,
    why_not_confirmable: "no fillable gap_kind is derivable from a code-context gap", future_verifier: null, verdict_timing: "none" }),
  front_half: R({ class: "front_half", confirmation_path: "none", default_ceiling: "NOT_PROPOSABLE", ceiling_rule: "static",
    writer_tool: null, verifier: null, blocked_by: null,
    why_not_confirmable: "front-half coverage gaps are detection-scope gaps, not site-addressable fills", future_verifier: null, verdict_timing: "none" }),
  external_or_noise: R({ class: "external_or_noise", confirmation_path: "none", default_ceiling: "NOT_PROPOSABLE", ceiling_rule: "static",
    writer_tool: null, verifier: null, blocked_by: null,
    why_not_confirmable: "the target leaves the first-party graph or is not a callable target; there is nothing first-party to resolve", future_verifier: null, verdict_timing: "none" }),
  dark_star_unused: R({ class: "dark_star_unused", confirmation_path: "none", default_ceiling: "NONE_POSSIBLE", ceiling_rule: "static",
    writer_tool: null, verifier: null, blocked_by: "absence_is_not_static_evidence",
    why_not_confirmable: "absence of accepted rays is not static evidence of non-use; 'unused/dead/safe-to-delete' is a forbidden claim", future_verifier: null, verdict_timing: "none" }),
};

/** Closed-set class lookup: throws a typed error on an unknown class. */
export function getClassRecord(cls: string): ClassRecord {
  const rec = (CLASS_REGISTRY as Record<string, ClassRecord>)[cls];
  if (!rec) throw new Error(`gap-capability-registry: unknown gap class '${cls}' (closed set: ${GAP_CLASSES.join(", ")})`);
  return rec;
}

/** A class is proposable iff a writer exists for it. */
export function isProposable(cls: GapClass): boolean { return getClassRecord(cls).writer_tool !== null; }

/** The COMPUTED per-instance ceiling. Static classes return their default. `cha_membership` returns the default
 *  (ANNOTATION_ONLY) until CANDIDATE_IMPLEMENTOR_VERIFIER_WIRED flips — then a real per-instance CHA computation
 *  would run here. Agents read this instance value, never the class default directly. */
export function computeInstanceCeiling(cls: GapClass, _instanceCtx?: unknown): Ceiling {
  const rec = getClassRecord(cls);
  if (rec.ceiling_rule === "cha_membership" && !CANDIDATE_IMPLEMENTOR_VERIFIER_WIRED) return rec.default_ceiling;
  // (No other named rule is wired in v0; a static rule always returns the default.)
  return rec.default_ceiling;
}

// ------------------------------------------------------------------ unified reason → class map (§0.3)
// ONE mapping consumed by BOTH change-criterion-context-pack and eligible-gap-surface. Divergence resolved:
//   - non_callable_target → external_or_noise class → NOT_PROPOSABLE in BOTH (never shown as unresolved_ref).
//   - unindexed_callee stays a DISTINCT proposable kind (not collapsed into unresolved_ref).
const REASON_CLASS: Readonly<Record<string, GapClass>> = {
  // irreducibly-dynamic dispatch family → dynamic_call
  unresolved_dynamic_dispatch: "dynamic_call", generic_type_dispatch: "dynamic_call", trait_object_dispatch: "dynamic_call",
  function_pointer_call: "dynamic_call", closure_variable_call: "dynamic_call", unresolved_dynamic_call: "dynamic_call",
  // first-party resolvable reference → unresolved_ref
  unresolved_reference: "unresolved_ref", caller_context_gap: "unresolved_ref",
  // non-call / unindexed syntax → unindexed_callee (DISTINCT)
  unindexed_callee: "unindexed_callee", coverage_excluded: "unindexed_callee", unmatched_syntax: "unindexed_callee", unmatched_scip: "unindexed_callee",
  // not proposable — leaves the graph / not a callable target / unclassified
  external_callee: "external_or_noise", non_callable_target: "external_or_noise", unknown_reference_role: "external_or_noise",
};

// GapItem display kind (faithful to the reason; wider than the proposable kind set). Used by change-criterion.
export type GapDisplayKind = "dynamic_call" | "unresolved_ref" | "unindexed_callee" | "external" | "non_callable_target";
const REASON_DISPLAY: Readonly<Record<string, GapDisplayKind>> = {
  external_callee: "external", non_callable_target: "non_callable_target", unknown_reference_role: "external",
};

export interface ReasonMapping {
  reason: string;
  class: GapClass;
  /** proposable gap_kind minted into a gap_id, or null when NOT_PROPOSABLE. */
  proposable_kind: ProposableCallSiteKind | null;
  /** faithful display kind for context surfaces. */
  display_kind: GapDisplayKind;
  proposable: boolean;
  ceiling: Ceiling;
  writer_tool: string | null;
  blocked_by: BlockedBy | null;
  why_not_confirmable: string | null;
  future_verifier: string | null;
  verdict_timing: VerdictTiming;
}

/** Map a CALLS abstain reason to its class/kind/ceiling. Unknown reasons resolve to NOT_PROPOSABLE (surfaced,
 *  never silently dropped, but never advertised as fillable). */
export function mapReason(reasonRaw: string): ReasonMapping {
  const reason = String(reasonRaw || "");
  const cls = REASON_CLASS[reason] ?? "external_or_noise";
  const rec = getClassRecord(cls);
  const ceiling = computeInstanceCeiling(cls);
  const proposable = rendersFillAffordance(ceiling) && rec.writer_tool !== null && (cls === "unresolved_ref" || cls === "unindexed_callee" || cls === "dynamic_call");
  const proposable_kind: ProposableCallSiteKind | null =
    cls === "unresolved_ref" ? "unresolved_ref" : cls === "unindexed_callee" ? "unindexed_callee" : cls === "dynamic_call" ? "dynamic_call" : null;
  const display_kind: GapDisplayKind = REASON_DISPLAY[reason]
    ?? (cls === "dynamic_call" ? "dynamic_call" : cls === "unindexed_callee" ? "unindexed_callee" : cls === "unresolved_ref" ? "unresolved_ref" : "external");
  const unmappedBlocked: BlockedBy | null = REASON_CLASS[reason] ? rec.blocked_by : "unmapped_boundary_reason";
  return {
    reason, class: cls, proposable_kind, display_kind, proposable, ceiling,
    writer_tool: proposable ? rec.writer_tool : null,
    blocked_by: unmappedBlocked, why_not_confirmable: rec.why_not_confirmable, future_verifier: rec.future_verifier,
    verdict_timing: proposable ? rec.verdict_timing : "none",
  };
}

// ------------------------------------------------------------------ per-verdict agent guidance (registry-sourced copy)
// Consumed by tool descriptions and the report so no ceiling/verdict copy is hand-written at call sites.
export const VERDICT_GUIDANCE: Readonly<Record<string, string>> = {
  verified_exact: "the fact is served from independent static evidence, not from your proposal; your proposal is never served as an edge",
  contradicted: "independent evidence disagrees with your proposal; it is recorded as contradicted, never served",
  still_unproven: "recorded and labeled unproven; re-checked on future rescans; do not treat as usable context; keep_inferred_only to persist, discard_inferred to withdraw",
  stale: "the proposal referenced a different scan run than the one served; recorded as stale and never served",
};

// Guidance shown when a proven edge exists at the site but the proposal did not pin identity (strict-identity
// backport). Single-sourced here; the grep-guard forbids duplicating this text in other modules.
export const IDENTITY_INSUFFICIENT_GUIDANCE =
  "An edge exists at this site, but your proposal did not pin identity to the same first-party symbol. Re-propose with a symbolId or definition site if the source makes it visible.";

export const CEILING_ONE_LINERS: Readonly<Record<Ceiling, string>> = {
  CONFIRMABLE: "an independent verifier can confirm or contradict this proposal",
  REFUTABLE_ONLY: "an independent verifier can only contradict this proposal, never confirm it",
  ANNOTATION_ONLY: "recordable only; no verifier can move it off unproven",
  NOT_PROPOSABLE: "shown for context; no writer exists for this class",
  NONE_POSSIBLE: "no static verifier for this claim class can exist; no fill action is offered",
};

// ------------------------------------------------------------------ tool-description builders (§ Cell 3)
// Compose MCP tool descriptions FROM the registry constants so no ceiling/verdict/blocked_by copy is
// hand-written at the registration site. The grep-guard asserts the MCP file references these, never copies.
function ceilingLine(c: Ceiling): string { return `${c} — ${CEILING_ONE_LINERS[c]}`; }
function timingPhrase(t: VerdictTiming): string { return t === "synchronous" ? "verdict is SYNCHRONOUS (returned on the call)" : t === "next_rescan" ? "verdict lands on the NEXT sidecar-blind rescan (not synchronous)" : "no verifier verdict (annotation only)"; }
function classLine(cls: GapClass): string { const r = getClassRecord(cls); return `${cls}: ${ceilingLine(r.default_ceiling)}; ${timingPhrase(r.verdict_timing)}; confirmation_path=${r.confirmation_path}${r.blocked_by ? `; blocked_by=${r.blocked_by}` : ""}`; }
function verdictGuidanceBlock(keys: string[]): string { return keys.map((k) => `${k} → ${VERDICT_GUIDANCE[k]}`).join(" | "); }
/** One-line confirmation-path phrase for a class, registry-sourced. */
export function confirmationPathLine(cls: GapClass): string { const p = getClassRecord(cls).confirmation_path; return `confirmation_path=${p}: ${CONFIRMATION_PATH_ONE_LINERS[p]}`; }

/** propose_resolution description — call-site classes; registry-sourced ceilings + verdict guidance + confirmation path. */
export function describeProposeResolution(): string {
  return "Record an external agent's resolution for a call-site GAP (from change_criterion_context / the gap capability surface). RECORDED to the ai_inferred sidecar and given a VERDICT — never added/accepted, never served as an edge, never its own evidence. Classes + ceilings: "
    + [ "unresolved_ref", "unindexed_callee", "dynamic_call" ].map((c) => classLine(c as GapClass)).join("  //  ")
    + ". Verdicts: " + verdictGuidanceBlock(["verified_exact", "contradicted", "still_unproven", "stale"])
    + ". STRICT IDENTITY: verified_exact requires candidate.symbolId to EQUAL the independent edge's callee.symbolId — a name-only candidate is never confirmed (failure_reason=identity_insufficient); multiple distinct callees at a site => failure_reason=ambiguous_site. " + IDENTITY_INSUFFICIENT_GUIDANCE
    + " STILL_UNPROVEN guidance: the proposal is recorded with its verdict; for genuine call-site gaps confirmation does NOT arrive by re-proposing against the same evidence state — if it ever arrives it arrives via a future sidecar-blind rescan under improved independent substrate evidence or changed code. " + CALL_SITE_CONFIRMATION_SEMANTICS + " canPresentAsCompleteGraph:false.";
}
/** fill_inferred description — data classes; verdict lands next rescan. */
export function describeFillInferred(): string {
  return "Record an external agent's data-target fill (RECORDED to the ai_inferred sidecar, never accepted/served). Classes + ceilings: "
    + [ "data_relevant_gap", "table_link" ].map((c) => classLine(c as GapClass)).join("  //  ")
    + ". Data/table classes use " + confirmationPathLine("data_relevant_gap") + " — the proposal is recorded now; the verdict arrives AFTER a later sidecar-blind rescan through the data adapter (verifiedTableAtSite). table_link REQUIRES a concrete site (file+line) plus the target dataObjectId; the table alone is never a gap. Verdicts: "
    + verdictGuidanceBlock(["verified_exact", "contradicted", "still_unproven", "stale"]) + ". canPresentAsCompleteGraph:false.";
}
/** write_inferred description — raw annotation, no verifier by design. */
export function describeWriteInferred(): string {
  return "Record a RAW ai_inferred annotation against an unknownId on a separate sidecar tier. " + classLine("write_inferred_raw")
    + ". Raw inferred annotations have " + confirmationPathLine("write_inferred_raw") + " — no verifier attaches; the annotation remains unproven unless a separate class-specific path exists. Preserves the unknown; never mutates verified/DATA artifacts. Caller supplies the timestamp.";
}

export const GAP_CAPABILITY_REGISTRY_SCHEMA = "akasha.gap_capability_registry.v0" as const;
