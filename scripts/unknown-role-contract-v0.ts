// Akasha Universal UnknownRole Contract v0.
//
// A stack-neutral classification of unknown stop-points so the MCP unknowns surface can rank
// DATA-first WITHOUT any framework-specific pattern sniffing.
//
// CORE PRINCIPLE: adapters/role-builders may understand framework-specific evidence; the MCP ranker
// must not. Adapters translate stack-specific evidence into this universal enum. The ranker reads
// ONLY `unknownRole` + neutral ordering fields (file/span/unknownId/resolutionState/matchKind).
//
// `unknownRole` is PRIORITIZATION METADATA ONLY. It is not proof of truth. It never makes an
// unknown verified, never makes an inferred row verified, never changes accepted DATA rays, DATA
// target evidence, extraction semantics, or merged substrate semantics, and never sets
// dataEvidenceSubstrateBacked true. It is deterministic.

export type UnknownRole =
  | "data_relevant_gap"
  | "code_context_gap"
  | "structural_gap"
  | "external_or_noise";

export const UNKNOWN_ROLES: readonly UnknownRole[] = [
  "data_relevant_gap",
  "code_context_gap",
  "structural_gap",
  "external_or_noise",
];

// How a role was assigned to an unknown item:
//   emitted          — an adapter artifact carried the role inline (reserved; not produced this slice)
//   sidecar          — the universal role builder classified it using adapter/cross-artifact evidence
//   derived_fallback — the MCP reader derived it from neutral fields only (no sidecar/emitted role)
export type UnknownRoleSource = "emitted" | "sidecar" | "derived_fallback";
export const UNKNOWN_ROLE_SOURCES: readonly UnknownRoleSource[] = ["emitted", "sidecar", "derived_fallback"];

export const UNKNOWN_ROLE_SCHEMA_VERSION = "akasha.unknown_role.v0" as const;
export const UNKNOWN_ROLE_SIDECAR_REL = "unknown-roles/unknown_roles.v0.ndjson";

// Priority order (lower rank = higher priority). data_relevant_gap is surfaced first.
const RANK: Record<UnknownRole, number> = {
  data_relevant_gap: 0,
  code_context_gap: 1,
  structural_gap: 2,
  external_or_noise: 3,
};

export function unknownRoleRank(role: UnknownRole | null | undefined): number {
  if (role && role in RANK) return RANK[role];
  return RANK.structural_gap; // unknown/garbage roles sort as conservative structural
}

// ---- Neutral hotness tie-break (within a role band; NEVER crosses bands) --------------------------
// hotness is a neutral integer + a neutral kind. It is computed in the materialization layer from
// already-classified gaps and reverse-index accepted-ray counts ONLY. The comparator reads hotnessScore
// + hotnessKind but NEVER a framework/adapter/table/method/source-text signal. Null hotness sorts last.
export type HotnessKind = "related_object_fan_in" | "same_file_data_gap_density" | "none";
const HOTNESS_KIND_RANK: Record<HotnessKind, number> = {
  related_object_fan_in: 0,       // proven object fan-in is the strongest neutral signal
  same_file_data_gap_density: 1,  // unresolved DATA-gap cluster density (no object guessed)
  none: 2,                        // no neutral hotness signal -> falls through to existing keys
};
export function hotnessKindRank(kind: HotnessKind | null | undefined): number {
  return kind && kind in HOTNESS_KIND_RANK ? HOTNESS_KIND_RANK[kind] : HOTNESS_KIND_RANK.none;
}

export function normalizeUnknownRole(value: any): UnknownRole | null {
  if (typeof value !== "string") return null;
  return (UNKNOWN_ROLES as readonly string[]).includes(value) ? (value as UnknownRole) : null;
}

export interface UnknownRoleRow {
  schemaVersion: typeof UNKNOWN_ROLE_SCHEMA_VERSION;
  targetId: string;
  unknownId: string;
  unknownRole: UnknownRole;
  roleSource: UnknownRoleSource;
  roleEvidenceRefs: string[];
  roleCaveats: string[];
  sourceArtifact: string;
  sourceAdapterId?: string | null;
  file?: string | null;
  range?: { startLine: number; startColumn: number; endLine?: number; endColumn?: number } | null;
  // Optional neutral fields the reader uses to materialize sidecar-only items as ranked unknowns.
  origin?: "dispatch_unknown" | "code_context_gap" | "merged_row" | "detected_data_surface_unmapped"
    | "front_half_detection_scope_partial" | "front_half_file_enumeration_truncated" | "front_half_symbol_coverage_gap" | "front_half_ray_file_unmatched";
  resolutionStateHint?: string | null;
  relatedDataRayIds?: string[];
}

export const UNKNOWN_ROLE_CAVEAT = "unknownRole is prioritization metadata only, not proof. It does not make an unknown or inferred row verified, and does not change accepted DATA rays or extraction semantics.";

/**
 * NEUTRAL conservative fallback (no framework strings, no adapter IDs, no language). Used by the
 * MCP reader when no emitted/sidecar role exists for an item. DATA-relevant and code-context roles
 * are NEVER produced here — they require cross-artifact/adapter evidence and come from the sidecar.
 *
 * Rules:
 *   - explicit external resolutionState                                  -> external_or_noise
 *   - unmatched_syntax / unmatched_scip / unresolved / ambiguous / absent -> structural_gap
 *   - otherwise                                                          -> structural_gap
 */
export function deriveFallbackRole(neutral: { resolutionState?: string | null; matchKind?: string | null }): UnknownRole {
  const rs = neutral.resolutionState;
  if (rs === "external") return "external_or_noise";
  return "structural_gap";
}
