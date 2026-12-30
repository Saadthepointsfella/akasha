/**
 * Transplant Slice Engine v0 — Registry Constants
 *
 * Closed sets for all transplant engine vocabulary. Every output schema
 * uses these values. No duplicated strings outside registry/docs/test fixtures.
 */

// ── Traversal modes ──
export type TraversalMode =
  | "calls_first"
  | "calls_plus_resolved_reference_usage"
  | "reverse_usage_summary"
  | "file_grain_fallback";

export const TRAVERSAL_MODES: readonly TraversalMode[] = [
  "calls_first",
  "calls_plus_resolved_reference_usage",
  "reverse_usage_summary",
  "file_grain_fallback",
];

// ── Member provenance ──
export type MemberProvenance = "closure_walk" | "agent_include";
export const MEMBER_PROVENANCES: readonly MemberProvenance[] = ["closure_walk", "agent_include"];

// ── Member via (how a member was added) ──
export type MemberVia =
  | "call_edge"
  | "resolved_reference_usage"
  | "data_ray"
  | "seed"
  | "agent_include"
  | "file_grain_fallback";

export const MEMBER_VIAS: readonly MemberVia[] = [
  "call_edge",
  "resolved_reference_usage",
  "data_ray",
  "seed",
  "agent_include",
  "file_grain_fallback",
];

// ── Frontier kinds ──
export type FrontierKind =
  | "external"
  | "abstain"
  | "unresolved_ref"
  | "data_object"
  | "repo_uses_slice"
  | "import_module"
  | "license_notice"
  | "unmodeled_boundary";

export const FRONTIER_KINDS: readonly FrontierKind[] = [
  "external",
  "abstain",
  "unresolved_ref",
  "data_object",
  "repo_uses_slice",
  "import_module",
  "license_notice",
  "unmodeled_boundary",
];

// ── Session decision states ──
export type SessionDecisionState =
  | "undecided"
  | "included"
  | "excluded"
  | "marked_rewire";

export const SESSION_DECISION_STATES: readonly SessionDecisionState[] = [
  "undecided",
  "included",
  "excluded",
  "marked_rewire",
];

// ── Source-symbol resolution confidence ──
export type SourceSymbolResolution =
  | "exact"
  | "narrowest_callable"
  | "ambiguous"
  | "none";

export const SOURCE_SYMBOL_RESOLUTIONS: readonly SourceSymbolResolution[] = [
  "exact",
  "narrowest_callable",
  "ambiguous",
  "none",
];

// ── Truncation kinds ──
export type TruncationKind =
  | "max_depth"
  | "max_symbols"
  | "max_files"
  | "max_frontier_rows"
  | "max_reference_samples";

export const TRUNCATION_KINDS: readonly TruncationKind[] = [
  "max_depth",
  "max_symbols",
  "max_files",
  "max_frontier_rows",
  "max_reference_samples",
];

// ── Standard caveat (single-sourced) ──
export const TRANSPLANT_CAVEAT =
  "This slice is a bounded evidence-backed projection, not a complete " +
  "dependency graph. Membership may be proven by verified artifacts or " +
  "added by agent judgment. Frontier items are retained because unresolved " +
  "boundaries are part of the result. No emitted files are rewritten. " +
  "No output is turnkey.";

// ── Unmodeled declarations (always disclosed) ──
export const UNMODELED_DECLARATIONS: readonly string[] = [
  "config/env reads",
  "symbol-grain imports",
  "runtime behavior",
  "unresolved refs not traversed",
  "module imports not closure edges",
  "slice not complete",
];

// ── Engine caps ──
export interface EngineCapDefaults {
  maxDepth: number;
  maxSymbols: number;
  maxFiles: number;
  maxFrontierRows: number;
  maxReferenceSamplesPerFile: number;
}

export const ENGINE_CAP_DEFAULTS: Readonly<EngineCapDefaults> = {
  maxDepth: 2,
  maxSymbols: 300,
  maxFiles: 100,
  maxFrontierRows: 500,
  maxReferenceSamplesPerFile: 20,
};

export const ENGINE_CAP_HARD: Readonly<EngineCapDefaults> = {
  maxDepth: 5,
  maxSymbols: 2000,
  maxFiles: 500,
  maxFrontierRows: 5000,
  maxReferenceSamplesPerFile: 50,
};

// ── Provenance note (for manifests) ──
export const PROVENANCE_NOTE =
  "Proven closure membership comes from Akasha verified artifacts. " +
  "Agent-included members and frontier decisions are agent judgment. " +
  "This slice is not a complete graph and is not a turnkey transplant.";
