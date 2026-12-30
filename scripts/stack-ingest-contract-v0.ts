// Akasha Stack Ingest Contract v0 — a normalized, READ-SIDE reporting contract across Rust / Python /
// TypeScript ingest. This is a CONTRACT EXTRACTION pass, not a scanner rewrite. It normalizes how each
// stack's ingest result, semantic readiness, precision tier, degradation, and (stack-local) capabilities
// are DESCRIBED. It does not move CALLS orchestration, does not refactor DATA dispatch, does not change
// classification truth, and never sets canPresentAsCompleteGraph:true.
//
// Portable capability vocabulary (product-facing): search_based / precise / partial_precise / unavailable.
// Stack-specific tier names (lexical_only, python_ast, typescript_syntax, rust_semantic_scip, scip_python,
// scip_typescript, rust_semantic_partial, …) remain PROVENANCE and are preserved verbatim in *Tier fields.
//   precise        != complete.   search_based != useless.
// "semantic" stays inside stack-specific tier names / blocker codes; it is NOT the portable category.

export type StackId = "rust" | "python" | "typescript";

export type PrecisionClass = "search_based" | "precise" | "partial_precise" | "unavailable";

export type SemanticReadiness =
  | { kind: "pre_gated"; possible: boolean; blockerCode: string | null; blockerMessage?: string }
  | { kind: "attempt_then_report"; reason: "base_always_available_optional_precise_overlay" }
  | { kind: "none"; reason: "base_only_stack" | "not_supported" };

export type StackDetectionView = {
  stack: StackId;
  present: boolean;
  confidence: "high" | "medium" | "low" | "absent";
  signals: string[];
  frameworks?: string[];
  dataSurfaces?: string[];
};

export type StackIngestResult = {
  stack: StackId;

  baseTier: string | null;       // always-available substrate tier name (provenance)
  semanticTier: string | null;   // precise/indexer-backed tier name if produced (provenance)
  effectiveTier: string | null;  // the tier actually served (provenance)

  precisionClass: PrecisionClass;

  baseAvailable: boolean;
  semanticAttempted: boolean;
  semanticAvailable: boolean;

  degraded: boolean;
  blockerCode: string | null;
  blockerMessage?: string;

  symbols?: number;
  references?: number;
  files?: number;

  provenance: {
    substrateRoot?: string;
    summaryArtifact?: string;
    capabilityEvent?: string;
  };
};

export type StackCapabilitySummary = {
  stack: StackId;

  precisionClass: PrecisionClass;
  effectiveTier: string | null;

  canAnswer: {
    symbolRefs: boolean;
    callerCallee: boolean;
    dataAccess: boolean;
  };

  limitations: Array<{
    code: string;
    message: string;
    scope: "detect" | "base" | "semantic" | "calls" | "data" | "coverage";
  }>;
};

export type StackEngineProfile = {
  stack: StackId;
  detectView(detection: unknown): StackDetectionView;
  semanticReadiness(input: unknown): SemanticReadiness;
  normalizeIngestResult(input: unknown): StackIngestResult;
  capabilities(input: {
    ingest: StackIngestResult;
    callsPresent?: boolean;
    dataFactsPresent?: boolean;
    dataFactsVerified?: boolean;
  }): StackCapabilitySummary;
};

export const STACK_INGEST_CONTRACT_SCHEMA = "akasha.stack_ingest_contract.v0" as const;

// ----------------------------------------------------------------- shared precision mapping
// Canonical stack-specific-tier -> portable precision class. A tier NOT listed here is treated per its
// stack's base-tier default by the profile; unknown/empty -> unavailable. Kept as the single source of truth.
// NOTE: two Rust tier vocabularies exist and both appear in real artifacts — the substrate-artifact tier
// (`scip_rust`, written by build-rust-scip-substrate) and the policy tier (`rust_semantic_scip`, from
// rust-ingest-policy). Both are mapped. Same for Python's bare `ast` fallback vs `python_ast`.
export const TIER_PRECISION_CLASS: Readonly<Record<string, PrecisionClass>> = {
  // Rust — artifact vocabulary + policy vocabulary
  lexical_only: "search_based",
  rust_lexical: "search_based", // merged-summary syntaxEvidenceTier (build-rust-merged-substrate)
  scip_rust: "precise",
  rust_semantic_scip: "precise",
  rust_semantic_rust_analyzer: "precise",
  rust_semantic_partial: "partial_precise",
  // Python — merged-summary vocabulary + capability-report fallback (`ast`)
  ast: "search_based",
  python_ast: "search_based",
  scip_python: "precise",
  // TypeScript
  typescript_syntax: "search_based",
  scip_typescript: "precise",
};

/** Portable precision class for a stack-specific tier. Unknown/empty/blocked -> "unavailable". */
export function precisionClassForTier(tier: string | null | undefined): PrecisionClass {
  if (!tier || tier === "blocked" || tier === "unknown") return "unavailable";
  return TIER_PRECISION_CLASS[tier] ?? "unavailable";
}

/** Portable one-word capability label for a precision class (used only for the brief envelope summary). */
export function precisionLabel(pc: PrecisionClass): string {
  return pc === "precise" ? "precise" : pc === "partial_precise" ? "partial-precise" : pc === "search_based" ? "search-based" : "absent";
}
