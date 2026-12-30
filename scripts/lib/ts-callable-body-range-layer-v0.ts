// Akasha Callable Range Body-Expansion v0 — pure range-layering.
//
// PROBLEM: scip-typescript records a callable's DEFINITION occurrence range — the identifier token, on
// the definition LINE. The old `expandedFunctionRange` heuristic only body-expanded that range when the
// callable kind was detectable on the definition line, so MULTI-LINE signatures (destructured/typed
// params, generics, multi-line return types, `export const f = async (\n …\n) => {`) left the recorded
// range stuck on the signature line. A DATA ray inside the real body then falls OUTSIDE the recorded
// callable range and the function-grain join (correctly) abstains -> file-grain instead of function-grain.
//
// FIX (this module): the ts-morph BASE substrate already records each named callable's range as the real
// AST node span (`node.getStart()` .. `node.getEnd()` = declaration start .. body close), which is correct
// for ALL signature shapes. This layers those AST body ranges onto the scip overlay symbols used by the
// function-grain join — WITHOUT changing join containment logic, DATA-ray semantics, or scip identity/tier,
// and WITHOUT fabricating names for anonymous callbacks.
//
// RANGE SAFETY: a layered range is always an EXACT base AST node range matched to the overlay
// symbol by (path + name + the base range CONTAINS the overlay definition position), choosing the
// INNERMOST such base node. It therefore can never run to EOF, into a sibling, or past the real body
// close. The exact AST range is authoritative even when it corrects an older heuristic range that grew
// past the real body close; the join still picks the innermost containing callable, so nested functions
// stay correctly attributed. A matching base class/property also refines SCIP's coarse
// `class_or_member` kind so non-callable containers cannot outrank a real method.
//
// RANGE CONVENTION (shared by DATA ray spans, TS symbol ranges, merged ranges, and join containment):
// 1-based line, 1-based column; containment is line-primary inclusive with column refinement on the
// boundary lines (see lib/data-ray-enclosing-symbol-join-v0.ts spanContains). `endColumn` is the position
// AFTER the last character (exclusive-ish), exactly as ts-morph getLineAndColumnAtPos(node.getEnd())
// and scip rangeFromScip both produce. This module preserves that convention; it never re-bases.

type Json = Record<string, any>;

export interface Range { startLine: number; startColumn: number; endLine: number; endColumn: number; }

// Coarse symbol kinds whose OVERLAY symbol is eligible to receive a body-expanded range.
const CALLABLE_KINDS = new Set(["function", "method", "constructor", "getter", "setter", "arrow_function", "class_or_member"]);
// ts-morph node kinds that actually have an executable body (so a base symbol is a valid body donor).
// Excludes Interface/TypeAlias/Enum (no body; no DATA ray can be inside them).
const BODY_TSMORPH_KINDS = new Set([
  "FunctionDeclaration", "FunctionExpression", "ArrowFunction",
  "MethodDeclaration", "Constructor", "GetAccessor", "SetAccessor",
  "ClassDeclaration", "ClassExpression", "PropertyDeclaration", "VariableDeclaration", "PropertyAssignment",
]);
// Base symbol kinds that are genuinely FUNCTION-VALUED (safe to promote a non-callable overlay symbol's
// kind to callable). Excludes plain class_or_member type/interface donors.
const FUNCTION_VALUED_KINDS = new Set(["function", "arrow_function", "method", "constructor", "getter", "setter"]);

export function asRange(loc: any): Range | null {
  if (!loc || typeof loc !== "object") return null;
  const sl = Number(loc.startLine), sc = Number(loc.startColumn);
  if (!Number.isFinite(sl)) return null;
  return {
    startLine: sl,
    startColumn: Number.isFinite(sc) ? sc : 1,
    endLine: Number.isFinite(Number(loc.endLine)) ? Number(loc.endLine) : sl,
    endColumn: Number.isFinite(Number(loc.endColumn)) ? Number(loc.endColumn) : (Number.isFinite(sc) ? sc : 1),
  };
}

function rangeSize(r: Range): number {
  return (r.endLine - r.startLine) * 100000 + (r.endColumn - r.startColumn);
}

// Does `outer` contain the position (line,col)? 1-based, line-primary, column refinement on start line.
function rangeContainsPos(outer: Range, line: number, col: number | null): boolean {
  if (line < outer.startLine || line > outer.endLine) return false;
  if (col != null && Number.isFinite(col)) {
    if (line === outer.startLine && col < outer.startColumn) return false;
    if (line === outer.endLine && col > outer.endColumn) return false;
  }
  return true;
}

// Strictly larger end position (so we only EXPAND, never shrink or no-op-rewrite).
function endsLater(candidate: Range, current: Range): boolean {
  if (candidate.endLine > current.endLine) return true;
  if (candidate.endLine === current.endLine && candidate.endColumn > current.endColumn) return true;
  return false;
}

export interface LayerStats {
  overlaySymbolCount: number;
  callableOverlaySymbols: number;
  expanded: number;
  unmatched: number;
  alreadyBodySpanning: number;
  // Callable Shape Expansion v0: non-callable overlay symbols promoted to callable because the matching
  // base donor is a function-valued binding (const-arrow component/handler that scip recorded as a term).
  kindPromoted: number;
  kindRefined: number;
  exactRangeReplaced: number;
  overExpansionCorrected: number;
}

/**
 * Layer ts-morph base AST body ranges onto scip overlay symbols. Pure: returns NEW symbol rows (input
 * arrays are not mutated). Only named callable overlay symbols are touched; everything else passes through.
 */
export function layerBodyRanges(overlaySymbols: Json[], baseSymbols: Json[]): { symbols: Json[]; stats: LayerStats } {
  // Index base body-donor symbols by path -> [{ name, range, kind, functionValued }].
  const baseByPath = new Map<string, Array<{ name: string; range: Range; kind: string; functionValued: boolean }>>();
  for (const b of baseSymbols) {
    // Caller Gap Symbol Extraction v0: anonymous source-backed callable containers (synthesized
    // `<anonymous>` name) are consumed ONLY by the CALLS caller-containment fallback, never as a
    // body-range donor for a named overlay symbol. Skipping them here keeps the shared consumer
    // `language_symbols.ndjson` (and the DATA-ray function-grain join that reads it) byte-identical.
    if (b.anonymous) continue;
    const name = String(b.symbolName || b.name || "");
    if (!name || name === "unknown" || name === "<anonymous>") continue;
    const tsmk = String(b.tsMorphKind || "");
    const coarse = String(b.symbolKind || "");
    const hasBody = (tsmk && BODY_TSMORPH_KINDS.has(tsmk)) || FUNCTION_VALUED_KINDS.has(coarse);
    if (!hasBody) continue;
    const r = asRange(b.sourceLocation || b.range);
    if (!r) continue;
    const p = String(b.path || b.filePath || "");
    if (!p) continue;
    // function-valued: the binding's VALUE is a function (so promoting a non-callable overlay symbol to
    // callable is safe). True for emitted `function`/`arrow_function`/`method` kinds and for the explicit
    // `function_valued_binding` callable-shape flag (const-arrow / object-property arrow).
    const functionValued = FUNCTION_VALUED_KINDS.has(coarse) || b.callableShape === "function_valued_binding";
    (baseByPath.get(p) || baseByPath.set(p, []).get(p)!).push({ name, range: r, kind: coarse, functionValued });
  }

  const stats: LayerStats = { overlaySymbolCount: overlaySymbols.length, callableOverlaySymbols: 0, expanded: 0, unmatched: 0, alreadyBodySpanning: 0, kindPromoted: 0, kindRefined: 0, exactRangeReplaced: 0, overExpansionCorrected: 0 };

  const symbols = overlaySymbols.map((sym) => {
    const kind = String(sym.symbolKind || "");
    const name = String(sym.symbolName || "");
    if (!name || name === "unknown") return sym;
    const cur = asRange(sym.sourceLocation);
    if (!cur) return sym;
    const cands = (baseByPath.get(String(sym.path || "")) || [])
      .filter((b) => b.name === name && rangeContainsPos(b.range, cur.startLine, cur.startColumn));
    const overlayCallable = CALLABLE_KINDS.has(kind);
    if (cands.length === 0) { if (overlayCallable) stats.unmatched += 1; return sym; }
    // innermost base node that still contains the overlay definition position
    const best = cands.slice().sort((a, b) => rangeSize(a.range) - rangeSize(b.range))[0]!;
    if (overlayCallable) {
      stats.callableOverlaySymbols += 1;
      // SCIP's `class_or_member` is deliberately coarse. The exact ts-morph donor tells us whether
      // this row is a method (callable) or a class/property (not callable). Without this refinement a
      // class span can win the nearest-callable join over its own method.
      const refinedKind = kind === "class_or_member" && best.kind ? best.kind : kind;
      const refinedCallable = CALLABLE_KINDS.has(refinedKind);
      if (refinedKind !== kind) stats.kindRefined += 1;
      const sameRange = best.range.startLine === cur.startLine && best.range.startColumn === cur.startColumn
        && best.range.endLine === cur.endLine && best.range.endColumn === cur.endColumn;
      if (sameRange && refinedKind === kind) { stats.alreadyBodySpanning += 1; return { ...sym, callableScope: refinedCallable }; }
      stats.exactRangeReplaced += 1;
      if (endsLater(best.range, cur)) stats.expanded += 1;
      else if (endsLater(cur, best.range)) stats.overExpansionCorrected += 1;
      return {
        ...sym, symbolKind: refinedKind, callableScope: refinedCallable, sourceLocation: best.range,
        rangeProvenance: "akasha_exact_ast_body_range", bodyExpanded: endsLater(best.range, cur),
        bodyRangeCorrected: endsLater(cur, best.range), rangeSource: "ast_body_node", originalRange: cur, expandedRange: best.range,
        provenance: { ...(sym.provenance || {}), bodyExpansion: "ts_morph_exact_ast_body_node", ...(refinedKind !== kind ? { kindRefinement: "ts_morph_exact_node_kind" } : {}), caveat: "Callable containment range and coarse symbol kind reconciled to the exact ts-morph AST node; scip identity/tier unchanged." },
      };
    }
    // Non-callable overlay symbol (e.g. scip recorded `const X = () => {}` as a `local`/term): PROMOTE
    // to callable ONLY when the matching base donor is genuinely function-valued. Range -> body range.
    if (!best.functionValued) return sym;
    stats.kindPromoted += 1;
    return {
      ...sym, symbolKind: "function", callableScope: true, callableShape: "function_valued_binding", kindPromoted: true, originalSymbolKind: kind,
      sourceLocation: best.range, rangeProvenance: "akasha_ast_body_expansion", bodyExpanded: endsLater(best.range, cur), rangeSource: "ast_body_node", originalRange: cur, expandedRange: best.range,
      provenance: { ...(sym.provenance || {}), callableShapePromotion: "function_valued_binding_base_donor", caveat: "scip recorded this named binding as a term/local; the ts-morph base proves its value is a function, so it is classified callable with the base body range. Name from the stable binding; not a fabricated name." },
    };
  });

  return { symbols, stats };
}
