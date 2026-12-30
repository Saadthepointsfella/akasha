// Akasha Function-Grain Data Access Join v0 — NEUTRAL span-within-resolved-symbol join.
//
// Attaches a PROVEN enclosing callable symbol to a DATA ray when, and only when, a resolved /
// substrate-backed callable symbol IN THE SAME FILE has a range that CONTAINS the ray span. This is
// deterministic wiring between two existing neutral contracts — NOT new extraction, NOT CALLS, NOT
// AST-walk-and-guess. If nothing provably contains the span, the ray stays code_context_gap.
//
// GENERALITY: this module is framework- AND language-NEUTRAL. It operates only over rays with
// {file, span} and symbols with {file, range, category}. The ONLY language-aware piece is the thin
// substrate-kind -> neutral-category map below (a symbol taxonomy, not framework logic): callable /
// class_or_type / module / unknown. The core join sees neutral categories only.

export type NeutralSymbolCategory = "callable" | "class_or_type" | "module" | "unknown";

// Thin neutral substrate-kind normalization (symbol taxonomy across languages; NO framework names).
// Built via fromEntries (not an object literal) so a substrate kind named "constructor" doesn't
// collide with Object.prototype.constructor. Keys are neutral symbol-taxonomy kinds, not framework names.
const KIND_CATEGORY: Record<string, NeutralSymbolCategory> = Object.fromEntries(([
  // callables
  ["function", "callable"], ["method", "callable"], ["arrow_function", "callable"], ["fn", "callable"], ["func", "callable"],
  ["member_function", "callable"], ["constructor", "callable"], ["getter", "callable"], ["setter", "callable"],
  ["class_or_member", "callable"], ["closure", "callable"], ["lambda", "callable"],
  // types
  ["class", "class_or_type"], ["struct", "class_or_type"], ["interface", "class_or_type"], ["enum", "class_or_type"],
  ["trait", "class_or_type"], ["type", "class_or_type"], ["type_alias", "class_or_type"], ["impl", "class_or_type"], ["record", "class_or_type"],
  // modules
  ["module", "module"], ["namespace", "module"], ["package", "module"],
] as Array<[string, NeutralSymbolCategory]>));

export function normalizeSymbolCategory(symbolKind: string | undefined | null): NeutralSymbolCategory {
  return KIND_CATEGORY[String(symbolKind || "").toLowerCase()] ?? "unknown";
}

export interface NeutralSpan { startLine: number; startColumn?: number | null; endLine?: number | null; endColumn?: number | null; }
export interface NeutralSymbol {
  symbolId: string;
  file: string;
  range: NeutralSpan;
  category: NeutralSymbolCategory;
  kind: string;        // original substrate kind (for evidence display only)
  name: string;
  external: boolean;   // unresolved / external (e.g. npm/std) — never attached as enclosing
  anonymous?: boolean; // source-backed anonymous callable container (callback/IIFE/JSX handler with no
                       // binding name). Used by the CALLS caller-containment fallback only; the DATA-ray
                       // join never receives these (they are not in the shared consumer symbol file).
}
export type SpanPrecision = "exact_column" | "line_only" | "unknown";
export type JoinAbstainReason =
  | "span_missing"
  | "scip_symbol_range_no_container"
  | "unresolved_symbol_only"
  | "no_callable_symbol_container"
  | "ambiguous_enclosing_symbol";

export interface JoinResult {
  joined: boolean;
  symbol: NeutralSymbol | null;
  parentSymbol: NeutralSymbol | null; // outer class/type context, when present (never the enclosing id)
  spanPrecision: SpanPrecision;
  reason: JoinAbstainReason | null;
  diagnostics: string[];
}

// rangeSize: smaller = more deeply nested. Same formula/convention as the existing render-pack join.
function rangeSize(r: NeutralSpan): number {
  const sl = Number(r?.startLine) || 0;
  const el = Number(r?.endLine) || sl;
  const sc = Number(r?.startColumn) || 0;
  const ec = Number(r?.endColumn) || sc;
  return (el - sl) * 100000 + (ec - sc);
}

// Does symbolRange CONTAIN raySpan? 1-based, inclusive, line-primary with column refinement on the
// boundary lines (matches scripts/build-repo-render-pack-v0.ts locationContains). Fails closed on
// missing/impossible spans.
export function spanContains(symbolRange: NeutralSpan, raySpan: NeutralSpan): boolean {
  const sStart = Number(symbolRange?.startLine);
  const sEnd = Number(symbolRange?.endLine);
  const rStart = Number(raySpan?.startLine);
  const rEnd = Number.isFinite(Number(raySpan?.endLine)) ? Number(raySpan?.endLine) : rStart;
  if (!Number.isFinite(sStart) || !Number.isFinite(sEnd) || !Number.isFinite(rStart)) return false;
  if (sStart > rStart || sEnd < rEnd) return false;
  const rCol = Number(raySpan?.startColumn);
  if (Number.isFinite(rCol)) {
    const sCol = Number(symbolRange?.startColumn);
    const eCol = Number(symbolRange?.endColumn);
    if (rStart === sStart && Number.isFinite(sCol) && rCol < sCol) return false;
    const rEndCol = Number.isFinite(Number(raySpan?.endColumn)) ? Number(raySpan?.endColumn) : rCol;
    if (rEnd === sEnd && Number.isFinite(eCol) && rEndCol > eCol) return false;
  }
  return true;
}

export function spanPrecisionOf(raySpan: NeutralSpan | null | undefined): SpanPrecision {
  if (!raySpan || !Number.isFinite(Number(raySpan.startLine))) return "unknown";
  return Number.isFinite(Number(raySpan.startColumn)) ? "exact_column" : "line_only";
}

/**
 * Join ONE ray span to its proven enclosing callable symbol among the symbols of the SAME file.
 * Returns joined=true with the INNERMOST callable container, or joined=false with a precise reason.
 * Never guesses; never returns an external/unresolved symbol; abstains on ties.
 */
export function joinRayToEnclosingSymbol(raySpan: NeutralSpan | null | undefined, symbolsInFile: NeutralSymbol[]): JoinResult {
  const base = (reason: JoinAbstainReason, diagnostics: string[]): JoinResult =>
    ({ joined: false, symbol: null, parentSymbol: null, spanPrecision: spanPrecisionOf(raySpan), reason, diagnostics });

  if (!raySpan || !Number.isFinite(Number(raySpan.startLine))) return base("span_missing", ["source_span_missing"]);

  const containing = symbolsInFile.filter((s) => spanContains(s.range, raySpan));
  if (containing.length === 0) return base("scip_symbol_range_no_container", ["no_containing_symbol_in_substrate"]);

  const resolved = containing.filter((s) => !s.external);
  if (resolved.length === 0) return base("unresolved_symbol_only", ["only_unresolved_or_external_container"]);

  const callables = resolved.filter((s) => s.category === "callable");
  if (callables.length === 0) return base("no_callable_symbol_container", ["containing_symbol_is_class_type_or_module_not_callable"]);

  const sorted = callables.slice().sort((a, b) => rangeSize(a.range) - rangeSize(b.range));
  const best = sorted[0]!;
  const bestSize = rangeSize(best.range);
  const ties = sorted.filter((s) => rangeSize(s.range) === bestSize);
  if (ties.length > 1) return base("ambiguous_enclosing_symbol", [`ambiguous_enclosing_symbol_tie:${ties.map((s) => s.symbolId).join(",")}`]);

  // Optional parent context: the innermost class/type that contains the chosen callable.
  const parents = resolved
    .filter((s) => s.category === "class_or_type" && spanContains(s.range, best.range))
    .sort((a, b) => rangeSize(a.range) - rangeSize(b.range));

  return { joined: true, symbol: best, parentSymbol: parents[0] ?? null, spanPrecision: spanPrecisionOf(raySpan), reason: null, diagnostics: ["symbol_range_contains_ray_span"] };
}
