// Akasha Merged Substrate Contract v0 — Pass 1 (CONTRACT ONLY, MINIMAL BEHAVIOR).
//
// This module FREEZES the consumer-facing merged substrate contract that Python,
// Rust, and TypeScript language substrates will conform to in later passes. It
// defines:
//   1. the frozen merged substrate row + summary/header types,
//   2. a PURE, deterministic merger function `mergeSubstrateRows`,
//   3. the cutover decision constants that bind later passes.
//
// It wires NOTHING. No IO. No builder/adapter changes. No live scan behavior is
// touched by importing or running this module. The pure merger is exercised only
// by its unit test (adapterization/merged-substrate-contract-v0-smoke-test.ts).
//
// PRODUCT PRINCIPLE (do not soften this wording):
//   AST / lexical owns OBSERVATION (existence).
//   SCIP owns PROOF (semantic resolution / containment).
//   merged/v1 owns the CONSUMER CONTRACT.
//
//   base syntax substrate
//     + optional SCIP semantic overlay
//     -> canonical merged substrate
//     -> adapters / render-pack / context packets / MCP
//
//   SCIP is semantically richer. AST/lexical is syntactically safer and preserves
//   unresolved/no-install residue. They complement each other ONLY when base syntax
//   survives and SCIP overlays proof on top of it. Enrichment is ADDITIVE: SCIP must
//   never erase base syntax rows; missing SCIP is never absence; unmatched syntax and
//   unmatched SCIP both survive; unknown does not mean absent.
//
// NON-NEGOTIABLE CLAIM SAFETY (enforced structurally below):
//   - No LLM facts. Static evidence only.
//   - Unknown != absent. No runtime-lineage claim. No safe-edit claim.
//   - No security verdict. No complete-graph / all-references claim.
//   - No unused/dead-code claim. No framework-completeness claim.
//   - `canPresentAsCompleteGraph` is ALWAYS false on the merged header.
//   - `dataEvidenceSubstrateBacked` defaults false and is NEVER flipped true here.
//   - `codeContextSubstrateBacked` is true ONLY with proven SCIP enclosing-symbol evidence.

// ---------------------------------------------------------------------------
// SCHEMA VERSION
// ---------------------------------------------------------------------------

export const MERGED_SUBSTRATE_ROW_SCHEMA_VERSION = "akasha.merged_substrate_row.v0" as const;
export const MERGED_SUBSTRATE_SUMMARY_SCHEMA_VERSION = "akasha.merged_substrate_summary.v0" as const;

// ---------------------------------------------------------------------------
// SHARED PRIMITIVES
// ---------------------------------------------------------------------------

export interface SubstrateRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

/** Where a syntactic OBSERVATION came from. "absent" = no syntactic observation. */
export type SyntaxSource = "ast" | "lexical" | "ts_morph" | "tree_sitter" | "absent";

/** Where a SEMANTIC PROOF came from. "absent" = no SCIP overlay for this row. */
export type SemanticSource = "scip_python" | "scip_rust" | "scip_typescript" | "absent";

/**
 * Honest resolution state. "absent" specifically means "no SCIP semantic evidence
 * present for this row" — it does NOT mean the referent does not exist.
 */
export type ResolutionState = "resolved" | "unresolved" | "ambiguous" | "external" | "absent";

export type MatchKind =
  | "exact_range_match"
  | "overlap_range_match"
  | "enclosing_range_match"
  | "name_kind_match"
  | "unmatched_syntax"
  | "unmatched_scip";

export type SyntaxEvidenceTier =
  | "python_ast"
  | "rust_lexical"
  | "typescript_syntax"
  | "absent";

export type SemanticEvidenceTier =
  | "scip_python"
  | "scip_rust"
  | "scip_typescript"
  | "absent";

// ---------------------------------------------------------------------------
// MERGED ROW (the frozen consumer contract row)
// ---------------------------------------------------------------------------

export interface MergedSyntaxLayer {
  observed: boolean;
  source: SyntaxSource;
  file: string | null;
  range: SubstrateRange | null;
  kind: string | null;
  observedName: string | null;
  evidenceRefs: string[];
}

export interface MergedSemanticLayer {
  source: SemanticSource;
  resolutionState: ResolutionState;
  resolvedSymbolId: string | null;
  enclosingSymbolId: string | null;
  evidenceRefs: string[];
}

export interface MergedSubstrateRow {
  schemaVersion: typeof MERGED_SUBSTRATE_ROW_SCHEMA_VERSION;
  mergedId: string;
  /** Owning file path. Always present for queryability, even for unmatched_scip rows. */
  file: string;
  syntax: MergedSyntaxLayer;
  semantic: MergedSemanticLayer;
  matchKind: MatchKind;
  syntaxEvidenceTier: SyntaxEvidenceTier;
  semanticEvidenceTier: SemanticEvidenceTier;
  /** ALWAYS false from this generic merger. A data bridge — never this module — may set it. */
  dataEvidenceSubstrateBacked: boolean;
  /** True ONLY when proven SCIP enclosing-symbol/containment evidence exists. */
  codeContextSubstrateBacked: boolean;
}

// ---------------------------------------------------------------------------
// MERGED SUMMARY / HEADER
// ---------------------------------------------------------------------------

export interface MergedSubstrateCounts {
  syntaxRows: number;
  semanticRows: number;
  mergedRows: number;
  exactRangeMatches: number;
  overlapRangeMatches: number;
  enclosingRangeMatches: number;
  nameKindMatches: number;
  unmatchedSyntax: number;
  unmatchedScip: number;
  resolved: number;
  unresolved: number;
  ambiguous: number;
  external: number;
  absent: number;
}

export interface MergedSubstrateSummary {
  schemaVersion: typeof MERGED_SUBSTRATE_SUMMARY_SCHEMA_VERSION;
  language: string;
  stack: string;
  syntaxEvidenceTier: SyntaxEvidenceTier;
  semanticEvidenceTier: SemanticEvidenceTier;
  sourceMode: string;
  trustedBuildModeUsed: boolean;
  /** Structurally pinned to false. */
  canPresentAsCompleteGraph: false;
  counts: MergedSubstrateCounts;
  caveats: string[];
  generatedAt: string;
  inputPaths: string[];
  evidenceRefs: string[];
}

export const MERGED_SUBSTRATE_CAVEATS: readonly string[] = [
  "Merged substrate is static evidence only. It is not runtime lineage, safe-edit proof, or a complete dependency graph.",
  "AST/lexical owns observation (existence); SCIP owns proof (semantic resolution); merged/v1 owns the consumer contract.",
  "Enrichment is additive: SCIP overlays proof onto surviving syntax rows and never erases them.",
  "Missing SCIP is not absence. resolutionState='absent' means no SCIP evidence was present, not that the referent does not exist.",
  "Unknown means not determined from available accepted artifacts.",
  "Not a security verdict. Not an unused/dead-code claim. Not a framework-completeness claim. Not all references.",
];

// ---------------------------------------------------------------------------
// MERGER INPUTS
// ---------------------------------------------------------------------------

/**
 * A normalized syntactic-observation row (from python_ast / rust_lexical / ts syntax).
 * Builders map their language_symbols/language_references rows onto this shape in later
 * passes; this module stays language-neutral.
 */
export interface BaseSyntaxRow {
  rowId: string;
  file: string;
  range: SubstrateRange | null;
  kind: string | null;
  observedName: string | null;
  source: Exclude<SyntaxSource, "absent">;
  /**
   * Honest resolution state the base producer already recorded, if any (e.g. python_ast
   * marks ambiguous/unresolved locally). Carried through when no SCIP match exists so the
   * residue stays visible. NEVER upgraded to "resolved" by this merger.
   */
  resolutionState?: ResolutionState;
  evidenceRefs?: string[];
}

/**
 * A normalized SCIP semantic-occurrence row (from scip_python / scip_rust / scip_typescript).
 */
export interface ScipSemanticRow {
  rowId: string;
  file: string;
  range: SubstrateRange | null;
  kind?: string | null;
  observedName?: string | null;
  source: Exclude<SemanticSource, "absent">;
  resolutionState: ResolutionState;
  resolvedSymbolId?: string | null;
  enclosingSymbolId?: string | null;
  evidenceRefs?: string[];
}

export interface MergeOptions {
  language: string;
  stack: string;
  syntaxEvidenceTier: SyntaxEvidenceTier;
  semanticEvidenceTier: SemanticEvidenceTier;
  sourceMode: string;
  trustedBuildModeUsed: boolean;
  inputPaths?: string[];
  evidenceRefs?: string[];
  /** Injected for determinism (the merger never reads the clock). */
  generatedAt?: string;
}

export interface MergeResult {
  rows: MergedSubstrateRow[];
  summary: MergedSubstrateSummary;
  diagnostics: string[];
}

// ---------------------------------------------------------------------------
// PURE HELPERS (deterministic)
// ---------------------------------------------------------------------------

function normalizeName(name: string | null | undefined): string {
  if (!name) return "";
  return name.replace(/[_-]+/g, "").toLowerCase();
}

/** kinds are compatible when either is unknown, or they normalize equally / are known aliases. */
function kindCompatible(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return true;
  const na = a.toLowerCase();
  const nb = b.toLowerCase();
  if (na === nb) return true;
  const fnLike = new Set(["fn", "function", "method", "arrow_function", "constructor"]);
  if (fnLike.has(na) && fnLike.has(nb)) return true;
  const typeLike = new Set(["class", "struct", "enum", "trait", "interface", "type", "class_or_member"]);
  if (typeLike.has(na) && typeLike.has(nb)) return true;
  return false;
}

/** names are compatible when either is unknown/empty, or they normalize equally. */
function nameCompatible(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (!na || !nb) return true;
  return na === nb;
}

function rangesEqual(a: SubstrateRange, b: SubstrateRange): boolean {
  return a.startLine === b.startLine
    && a.startColumn === b.startColumn
    && a.endLine === b.endLine
    && a.endColumn === b.endColumn;
}

/** position comparison: returns <0 if p before q, 0 if equal, >0 if after. */
function comparePosition(aLine: number, aCol: number, bLine: number, bCol: number): number {
  if (aLine !== bLine) return aLine - bLine;
  return aCol - bCol;
}

/** true when ranges share at least one position. */
function rangesOverlap(a: SubstrateRange, b: SubstrateRange): boolean {
  // a.start <= b.end && b.start <= a.end
  const aStartBeforeBEnd = comparePosition(a.startLine, a.startColumn, b.endLine, b.endColumn) <= 0;
  const bStartBeforeAEnd = comparePosition(b.startLine, b.startColumn, a.endLine, a.endColumn) <= 0;
  return aStartBeforeBEnd && bStartBeforeAEnd;
}

/** true when `outer` fully contains `inner`. */
function rangeEncloses(outer: SubstrateRange, inner: SubstrateRange): boolean {
  const startOk = comparePosition(outer.startLine, outer.startColumn, inner.startLine, inner.startColumn) <= 0;
  const endOk = comparePosition(inner.endLine, inner.endColumn, outer.endLine, outer.endColumn) <= 0;
  return startOk && endOk;
}

/** line-distance proxy for "nearest range proximity" tie-breaking. */
function rangeProximity(a: SubstrateRange, b: SubstrateRange): number {
  return Math.abs(a.startLine - b.startLine) * 1000 + Math.abs(a.startColumn - b.startColumn);
}

const MATCH_RANK: Record<Exclude<MatchKind, "unmatched_syntax" | "unmatched_scip">, number> = {
  exact_range_match: 0,
  overlap_range_match: 1,
  enclosing_range_match: 2,
  name_kind_match: 3,
};

interface Candidate {
  scipIndex: number;
  matchKind: Exclude<MatchKind, "unmatched_syntax" | "unmatched_scip">;
  proximity: number;
  scipRowId: string;
}

/** Classify the best match kind between a base row and a scip row, or null if incompatible. */
function classifyMatch(base: BaseSyntaxRow, scip: ScipSemanticRow): Candidate["matchKind"] | null {
  if (base.file !== scip.file) return null;
  const kindOk = kindCompatible(base.kind, scip.kind);
  const nameOk = nameCompatible(base.observedName, scip.observedName);

  if (base.range && scip.range) {
    if (rangesEqual(base.range, scip.range) && kindOk && nameOk) return "exact_range_match";
    if (rangeEncloses(base.range, scip.range) || rangeEncloses(scip.range, base.range)) {
      if (kindOk && nameOk) return "enclosing_range_match";
    }
    if (rangesOverlap(base.range, scip.range) && kindOk && nameOk) return "overlap_range_match";
  }
  // name/kind fallback (same file already guaranteed). Requires a real name agreement,
  // not the permissive "either empty" pass, so we do not fabricate matches.
  if (kindOk && normalizeName(base.observedName) !== "" && normalizeName(base.observedName) === normalizeName(scip.observedName)) {
    return "name_kind_match";
  }
  return null;
}

// ---------------------------------------------------------------------------
// PURE MERGER
// ---------------------------------------------------------------------------

/**
 * Deterministically merge base syntax rows with SCIP semantic rows.
 *
 * Matching priority (per base row): exact range > overlap range > enclosing range > name/kind.
 * Preservation invariants (all structurally enforced here):
 *   - Every base row appears in output (as enriched or unmatched_syntax).
 *   - Every scip row either enriches exactly one base row or appears as unmatched_scip.
 *   - No input row is dropped.
 *   - SCIP overlays proof; it never overwrites syntax existence.
 *   - Missing SCIP never becomes absence of syntax.
 *   - resolvedSymbolId / enclosingSymbolId are never fabricated.
 *   - unresolved is never converted to resolved unless a SCIP row carried that proof.
 *   - dataEvidenceSubstrateBacked is never set true.
 *   - codeContextSubstrateBacked is true only with a real enclosingSymbolId.
 *   - Output order is deterministic.
 */
export function mergeSubstrateRows(
  baseRows: BaseSyntaxRow[],
  scipRows: ScipSemanticRow[],
  options: MergeOptions,
): MergeResult {
  const diagnostics: string[] = [];

  // Stable input ordering so matching + output are deterministic regardless of caller order.
  const sortedBase = [...baseRows].sort(compareBaseRows);
  const sortedScip = [...scipRows].sort(compareScipRows);
  const scipConsumed = new Array<boolean>(sortedScip.length).fill(false);

  // Candidate search by file and name. Every match kind needs compatible names (equal, or one of them empty), so a
  // named base row is compared with the scip rows of its own name and the unnamed ones, not with the whole file.
  const scipByFile = new Map<string, { all: number[]; byName: Map<string, number[]> }>();
  sortedScip.forEach((row, idx) => {
    let bucket = scipByFile.get(row.file);
    if (!bucket) scipByFile.set(row.file, bucket = { all: [], byName: new Map() });
    bucket.all.push(idx);
    const name = normalizeName(row.observedName), list = bucket.byName.get(name);
    if (list) list.push(idx);
    else bucket.byName.set(name, [idx]);
  });
  const candidatesFor = (base: BaseSyntaxRow): number[] => {
    const bucket = scipByFile.get(base.file), name = normalizeName(base.observedName);
    if (!bucket) return [];
    if (!name) return bucket.all;
    const named = bucket.byName.get(name) ?? [], unnamed = bucket.byName.get("") ?? [];
    return unnamed.length ? [...named, ...unnamed].sort((a, b) => a - b) : named;
  };

  const merged: MergedSubstrateRow[] = [];

  for (const base of sortedBase) {
    const candidateIndices = candidatesFor(base);
    let best: Candidate | null = null;
    for (const scipIndex of candidateIndices) {
      if (scipConsumed[scipIndex]) continue;
      const scip = sortedScip[scipIndex]!;
      const matchKind = classifyMatch(base, scip);
      if (!matchKind) continue;
      const proximity = base.range && scip.range ? rangeProximity(base.range, scip.range) : Number.MAX_SAFE_INTEGER;
      const candidate: Candidate = { scipIndex, matchKind, proximity, scipRowId: scip.rowId };
      if (!best || isBetterCandidate(candidate, best)) best = candidate;
    }

    if (best) {
      scipConsumed[best.scipIndex] = true;
      merged.push(buildMatchedRow(base, sortedScip[best.scipIndex]!, best.matchKind, options));
    } else {
      merged.push(buildUnmatchedSyntaxRow(base, options));
    }
  }

  // Any scip row that enriched nothing survives as semantic-only evidence.
  sortedScip.forEach((scip, idx) => {
    if (!scipConsumed[idx]) merged.push(buildUnmatchedScipRow(scip, options));
  });

  // Deterministic output order.
  merged.sort(compareMergedRows);

  const counts = computeCounts(baseRows.length, scipRows.length, merged);
  if (counts.mergedRows !== baseRows.length + counts.unmatchedScip) {
    diagnostics.push(
      `row_conservation_warning: mergedRows=${counts.mergedRows} expected baseRows(${baseRows.length}) + unmatchedScip(${counts.unmatchedScip})`,
    );
  }

  const summary: MergedSubstrateSummary = {
    schemaVersion: MERGED_SUBSTRATE_SUMMARY_SCHEMA_VERSION,
    language: options.language,
    stack: options.stack,
    syntaxEvidenceTier: options.syntaxEvidenceTier,
    semanticEvidenceTier: options.semanticEvidenceTier,
    sourceMode: options.sourceMode,
    trustedBuildModeUsed: options.trustedBuildModeUsed,
    canPresentAsCompleteGraph: false,
    counts,
    caveats: [...MERGED_SUBSTRATE_CAVEATS],
    generatedAt: options.generatedAt || "unknown",
    inputPaths: options.inputPaths ? [...options.inputPaths] : [],
    evidenceRefs: options.evidenceRefs ? [...options.evidenceRefs] : [],
  };

  return { rows: merged, summary, diagnostics };
}

// ---------------------------------------------------------------------------
// ROW BUILDERS (pure)
// ---------------------------------------------------------------------------

function buildMatchedRow(
  base: BaseSyntaxRow,
  scip: ScipSemanticRow,
  matchKind: Exclude<MatchKind, "unmatched_syntax" | "unmatched_scip">,
  options: MergeOptions,
): MergedSubstrateRow {
  const enclosingSymbolId = scip.enclosingSymbolId ?? null;
  // SCIP overlays proof additively. resolutionState comes from the SCIP row (the proof
  // source). resolvedSymbolId is only what SCIP actually carried — never fabricated.
  return {
    schemaVersion: MERGED_SUBSTRATE_ROW_SCHEMA_VERSION,
    mergedId: `merged:${base.rowId}+${scip.rowId}`,
    file: base.file,
    syntax: {
      observed: true,
      source: base.source,
      file: base.file,
      range: base.range,
      kind: base.kind,
      observedName: base.observedName,
      evidenceRefs: base.evidenceRefs ? [...base.evidenceRefs] : [],
    },
    semantic: {
      source: scip.source,
      resolutionState: scip.resolutionState,
      resolvedSymbolId: scip.resolvedSymbolId ?? null,
      enclosingSymbolId,
      evidenceRefs: scip.evidenceRefs ? [...scip.evidenceRefs] : [],
    },
    matchKind,
    syntaxEvidenceTier: options.syntaxEvidenceTier,
    semanticEvidenceTier: options.semanticEvidenceTier,
    dataEvidenceSubstrateBacked: false,
    codeContextSubstrateBacked: enclosingSymbolId !== null,
  };
}

function buildUnmatchedSyntaxRow(base: BaseSyntaxRow, options: MergeOptions): MergedSubstrateRow {
  // Missing SCIP is NOT absence of syntax. The syntax row survives fully. The semantic
  // layer is "absent" UNLESS the base producer already carried an honest unresolved/ambiguous
  // /external residue, which we keep visible (but never promote to resolved).
  const honest = base.resolutionState;
  const carriedResidue = honest === "unresolved" || honest === "ambiguous" || honest === "external";
  return {
    schemaVersion: MERGED_SUBSTRATE_ROW_SCHEMA_VERSION,
    mergedId: `merged:${base.rowId}`,
    file: base.file,
    syntax: {
      observed: true,
      source: base.source,
      file: base.file,
      range: base.range,
      kind: base.kind,
      observedName: base.observedName,
      evidenceRefs: base.evidenceRefs ? [...base.evidenceRefs] : [],
    },
    semantic: {
      source: "absent",
      resolutionState: carriedResidue ? honest! : "absent",
      resolvedSymbolId: null,
      enclosingSymbolId: null,
      evidenceRefs: [],
    },
    matchKind: "unmatched_syntax",
    syntaxEvidenceTier: options.syntaxEvidenceTier,
    semanticEvidenceTier: "absent",
    dataEvidenceSubstrateBacked: false,
    codeContextSubstrateBacked: false,
  };
}

function buildUnmatchedScipRow(scip: ScipSemanticRow, options: MergeOptions): MergedSubstrateRow {
  // SCIP occurrence with no matched syntax row survives as semantic-only evidence.
  const enclosingSymbolId = scip.enclosingSymbolId ?? null;
  return {
    schemaVersion: MERGED_SUBSTRATE_ROW_SCHEMA_VERSION,
    mergedId: `merged:scip-only:${scip.rowId}`,
    file: scip.file,
    syntax: {
      observed: false,
      source: "absent",
      file: null,
      range: null,
      kind: null,
      observedName: null,
      evidenceRefs: [],
    },
    semantic: {
      source: scip.source,
      resolutionState: scip.resolutionState,
      resolvedSymbolId: scip.resolvedSymbolId ?? null,
      enclosingSymbolId,
      evidenceRefs: scip.evidenceRefs ? [...scip.evidenceRefs] : [],
    },
    matchKind: "unmatched_scip",
    syntaxEvidenceTier: "absent",
    semanticEvidenceTier: options.semanticEvidenceTier,
    dataEvidenceSubstrateBacked: false,
    codeContextSubstrateBacked: enclosingSymbolId !== null,
  };
}

// ---------------------------------------------------------------------------
// COUNTS + DETERMINISTIC ORDERING
// ---------------------------------------------------------------------------

function computeCounts(syntaxRows: number, semanticRows: number, merged: MergedSubstrateRow[]): MergedSubstrateCounts {
  const counts: MergedSubstrateCounts = {
    syntaxRows,
    semanticRows,
    mergedRows: merged.length,
    exactRangeMatches: 0,
    overlapRangeMatches: 0,
    enclosingRangeMatches: 0,
    nameKindMatches: 0,
    unmatchedSyntax: 0,
    unmatchedScip: 0,
    resolved: 0,
    unresolved: 0,
    ambiguous: 0,
    external: 0,
    absent: 0,
  };
  for (const row of merged) {
    switch (row.matchKind) {
      case "exact_range_match": counts.exactRangeMatches += 1; break;
      case "overlap_range_match": counts.overlapRangeMatches += 1; break;
      case "enclosing_range_match": counts.enclosingRangeMatches += 1; break;
      case "name_kind_match": counts.nameKindMatches += 1; break;
      case "unmatched_syntax": counts.unmatchedSyntax += 1; break;
      case "unmatched_scip": counts.unmatchedScip += 1; break;
    }
    switch (row.semantic.resolutionState) {
      case "resolved": counts.resolved += 1; break;
      case "unresolved": counts.unresolved += 1; break;
      case "ambiguous": counts.ambiguous += 1; break;
      case "external": counts.external += 1; break;
      case "absent": counts.absent += 1; break;
    }
  }
  return counts;
}

function rangeStartKey(range: SubstrateRange | null): string {
  if (!range) return "~"; // sorts after any real position
  return `${String(range.startLine).padStart(8, "0")}:${String(range.startColumn).padStart(8, "0")}`;
}

function compareBaseRows(a: BaseSyntaxRow, b: BaseSyntaxRow): number {
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  const ra = rangeStartKey(a.range);
  const rb = rangeStartKey(b.range);
  if (ra !== rb) return ra < rb ? -1 : 1;
  return a.rowId < b.rowId ? -1 : a.rowId > b.rowId ? 1 : 0;
}

function compareScipRows(a: ScipSemanticRow, b: ScipSemanticRow): number {
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  const ra = rangeStartKey(a.range);
  const rb = rangeStartKey(b.range);
  if (ra !== rb) return ra < rb ? -1 : 1;
  return a.rowId < b.rowId ? -1 : a.rowId > b.rowId ? 1 : 0;
}

function isBetterCandidate(candidate: Candidate, current: Candidate): boolean {
  const cr = MATCH_RANK[candidate.matchKind];
  const rr = MATCH_RANK[current.matchKind];
  if (cr !== rr) return cr < rr;
  if (candidate.proximity !== current.proximity) return candidate.proximity < current.proximity;
  return candidate.scipRowId < current.scipRowId;
}

function compareMergedRows(a: MergedSubstrateRow, b: MergedSubstrateRow): number {
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  const ra = rangeStartKey(a.syntax.range || null);
  const rb = rangeStartKey(b.syntax.range || null);
  if (ra !== rb) return ra < rb ? -1 : 1;
  // unmatched_scip rows (null syntax range) carry their own position context only in id; stabilize by mergedId.
  return a.mergedId < b.mergedId ? -1 : a.mergedId > b.mergedId ? 1 : 0;
}

// ---------------------------------------------------------------------------
// CUTOVER DECISION — binds later passes (STEP 3)
// ---------------------------------------------------------------------------
//
// DECISION: "B during migration, A as final state."
//
//   Option B (migration): old per-stack raw substrate path may remain; merged/v1 sits
//     beside it; adapters cut over per stack EXPLICITLY; each stack declares its single
//     active consumer substrate path.
//   Option A (final): adapters read merged/v1 ONLY. The old raw flat per-stack summary
//     is not a consumer path. Base + overlay may remain as internal inputs/artifacts,
//     never adapter-facing contracts.
//
// HARD ANTI-SHADOW RULE: a stack may expose EITHER the legacy raw substrate OR the merged
// substrate as its active consumer substrate — NEVER both implicitly. There is NO implicit
// fallback. If a stack is marked migrated and merged/v1 is absent, consumers FAIL CLEANLY
// (they must not silently read the legacy path). This is the central protection against the
// shadowed-builder / stale-alias failure mode that the structural audits already found
// (python enrichment-v0 vs v0-1 shadow).

export type CutoverPhase = "B_migration" | "A_final";

export const MERGED_SUBSTRATE_CUTOVER_PHASE: CutoverPhase = "B_migration";

export type ActiveSubstrateKind = "legacy_raw" | "merged_v1";

export interface StackCutoverState {
  stack: string;
  migratedToMerged: boolean;
  /** The single declared active consumer path for this stack. No heuristic selection. */
  activeLanguageSubstratePath: string;
  activeSubstrateKind: ActiveSubstrateKind;
}

/**
 * Per-stack cutover ledger. In Pass 1 NO stack is migrated yet — every stack still declares
 * the legacy raw substrate as active, so this pass changes zero live behavior. Pass 2 flips
 * Rust to merged_v1; later passes flip Python and (conditionally) TypeScript.
 */
export const STACK_CUTOVER_LEDGER: Readonly<Record<"python" | "rust" | "typescript", StackCutoverState>> = {
  python: {
    stack: "python",
    migratedToMerged: false,
    activeLanguageSubstratePath: "language-substrate/python/v1",
    activeSubstrateKind: "legacy_raw",
  },
  rust: {
    stack: "rust",
    migratedToMerged: false,
    activeLanguageSubstratePath: "language-substrate/rust/v1",
    activeSubstrateKind: "legacy_raw",
  },
  typescript: {
    stack: "typescript",
    migratedToMerged: false,
    activeLanguageSubstratePath: "language-substrate/typescript/v1",
    activeSubstrateKind: "legacy_raw",
  },
};

/**
 * Resolve the single active substrate path for a stack with NO implicit fallback.
 *
 * Half-migrated-state handling (the anti-shadow contract):
 *   - unmigrated stack            -> active path = legacy raw substrate.
 *   - migrated stack              -> active path = merged/v1.
 *   - migrated but merged absent  -> throw (fail clearly; do NOT fall back to legacy).
 *   - both legacy and merged exist-> use ONLY the declared active path.
 *   - no active path declared     -> throw (a validator must fail).
 *   - never choose between paths heuristically.
 *
 * `mergedV1Exists` is supplied by the caller (a validator/consumer) from the filesystem;
 * this function performs NO IO and stays pure.
 */
export function resolveActiveSubstratePath(state: StackCutoverState, mergedV1Exists: boolean): string {
  if (!state.activeLanguageSubstratePath) {
    throw new Error(`No active substrate path declared for stack '${state.stack}'. Validator must fail; no heuristic selection allowed.`);
  }
  if (state.migratedToMerged) {
    if (!mergedV1Exists) {
      throw new Error(
        `Stack '${state.stack}' is migrated to merged/v1 but merged/v1 is absent at '${state.activeLanguageSubstratePath}'. Failing clearly; no silent fallback to legacy raw substrate.`,
      );
    }
    return state.activeLanguageSubstratePath;
  }
  return state.activeLanguageSubstratePath;
}
