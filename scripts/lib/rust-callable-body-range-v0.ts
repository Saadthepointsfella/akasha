// Akasha Rust Caller Body-Range Attribution v0 — authoritative Rust function body range.
//
// scip_rust resolves Rust symbols/references correctly, but the served Rust consumer stranded most call
// sites at caller_gap because function CONTAINMENT ranges were signature-only: the lexical base emits
// every `fn` with a single-line range, and the scip overlay only brace-expanded the functions whose
// definition occurrence line its brace-anchor heuristic recognized (a small fraction at scale), leaving
// the rest as single-line `function` (lexical) or generic `symbol` (overlay, misclassified methods).
//
// PRINCIPLE (the Rust analog of the TS callable-range fix): scip owns IDENTITY; structural Rust brace
// expansion owns BODY EXTENT; the served consumer uses the structural body range for containment. This
// module computes one body-spanning callable symbol per Rust function (scip identity preferred over
// lexical), so the unchanged CALLS / function-grain containment join attributes call sites inside bodies.
//
// OVER-EXPANSION SAFETY: the body opener is the first `{` at paren/bracket depth 0 BEFORE any `;` (so a
// trait method declaration `fn f(&self);` gets NO body — never bleeds into a sibling); the end is the
// matching close brace via a Rust-aware scanner (raw strings, nested block comments, char vs lifetime).
// Ranges end exactly at the close brace — never a sibling, never EOF. No fabricated names.

type Json = Record<string, any>;

export interface Range { startLine: number; startColumn: number; endLine: number; endColumn: number; }

// ---- Rust-aware brace matcher (ported verbatim-equivalent from build-rust-scip-substrate-v0.ts) ----
export function findMatchingBraceRust(text: string, openOffset: number): number | null {
  let depth = 0; let i = openOffset; const n = text.length;
  while (i < n) {
    const ch = text[i]!; const ch2 = text[i + 1];
    if (ch === "/" && ch2 === "/") { const nl = text.indexOf("\n", i); if (nl < 0) return null; i = nl + 1; continue; }
    if (ch === "/" && ch2 === "*") { let bd = 1; i += 2; while (i < n && bd > 0) { if (text[i] === "/" && text[i + 1] === "*") { bd += 1; i += 2; } else if (text[i] === "*" && text[i + 1] === "/") { bd -= 1; i += 2; } else i += 1; } continue; }
    if (ch === "r" || (ch === "b" && ch2 === "r")) { let j = ch === "r" ? i + 1 : i + 2; let h = 0; while (text[j] === "#") { h += 1; j += 1; } if (text[j] === '"') { const cl = '"' + "#".repeat(h); const e = text.indexOf(cl, j + 1); if (e < 0) return null; i = e + cl.length; continue; } }
    if (ch === '"') { i += 1; while (i < n) { if (text[i] === "\\") i += 2; else if (text[i] === '"') { i += 1; break; } else i += 1; } continue; }
    if (ch === "'") { const w = text.slice(i, i + 12); const m = /^'(\\.|[^'\\\n])'/.exec(w); if (m) { i += m[0].length; continue; } i += 1; continue; }
    if (ch === "{") depth += 1; else if (ch === "}") { depth -= 1; if (depth === 0) return i; }
    i += 1;
  }
  return null;
}

// Find the function BODY open `{` after the signature, or null if the function has no body (a trait/
// extern declaration ending in `;`). Scans string/comment/char-aware; the body `{` is the first `{` at
// paren/bracket depth 0 encountered before any `;` at depth 0.
export function findRustBodyOpen(text: string, fromOffset: number): number | null {
  let i = fromOffset; const n = text.length; let paren = 0; let bracket = 0;
  while (i < n) {
    const ch = text[i]!; const ch2 = text[i + 1];
    if (ch === "/" && ch2 === "/") { const nl = text.indexOf("\n", i); if (nl < 0) return null; i = nl + 1; continue; }
    if (ch === "/" && ch2 === "*") { let bd = 1; i += 2; while (i < n && bd > 0) { if (text[i] === "/" && text[i + 1] === "*") { bd += 1; i += 2; } else if (text[i] === "*" && text[i + 1] === "/") { bd -= 1; i += 2; } else i += 1; } continue; }
    if (ch === "r" || (ch === "b" && ch2 === "r")) { let j = ch === "r" ? i + 1 : i + 2; let h = 0; while (text[j] === "#") { h += 1; j += 1; } if (text[j] === '"') { const cl = '"' + "#".repeat(h); const e = text.indexOf(cl, j + 1); if (e < 0) return null; i = e + cl.length; continue; } }
    if (ch === '"') { i += 1; while (i < n) { if (text[i] === "\\") i += 2; else if (text[i] === '"') { i += 1; break; } else i += 1; } continue; }
    if (ch === "'") { const w = text.slice(i, i + 12); const m = /^'(\\.|[^'\\\n])'/.exec(w); if (m) { i += m[0].length; continue; } i += 1; continue; }
    if (ch === "(") paren += 1; else if (ch === ")") paren -= 1;
    else if (ch === "[") bracket += 1; else if (ch === "]") bracket -= 1;
    else if (paren === 0 && bracket === 0) {
      if (ch === ";") return null;            // declaration / no body (trait/extern fn f(&self);)
      if (ch === "{") return i;               // body opener
    }
    i += 1;
  }
  return null;
}

function lineStarts(text: string): number[] { const s = [0]; for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) s.push(i + 1); return s; }
function offsetToLoc(starts: number[], offset: number): { line: number; column: number } {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid]! <= offset) lo = mid; else hi = mid - 1; }
  return { line: lo + 1, column: offset - starts[lo]! + 1 };
}

// Compute the structural body range for a function whose declaration starts at (startLine, startColumn).
// Returns null when there is no body (declaration only) or the body brace is unbalanced.
export function rustFunctionBodyRange(text: string, name: string, startLine: number, startColumn: number): Range | null {
  const starts = lineStarts(text);
  if (startLine < 1 || startLine > starts.length) return null;
  const declOffset = (starts[startLine - 1] ?? 0) + Math.max(0, startColumn - 1);
  // begin the body search just past the `fn <name>` token so a stray `;`/`{` before the name is ignored
  const fnIdx = text.indexOf(name, declOffset);
  const searchFrom = fnIdx >= 0 ? fnIdx + name.length : declOffset;
  const open = findRustBodyOpen(text, searchFrom);
  if (open === null) return null;
  const close = findMatchingBraceRust(text, open);
  if (close === null) return null;
  const end = offsetToLoc(starts, close + 1);
  return { startLine, startColumn, endLine: end.line, endColumn: end.column };
}

// Does the source line that begins this symbol look like a Rust `fn <name>` definition? Used to recover
// scip-overlay rows misclassified as the generic `symbol` kind (impl methods scip's heuristic missed).
export function lineIsRustFnDef(line: string, name: string): boolean {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\bfn\\s+${esc}\\b`).test(String(line || ""));
}

const FUNCTION_KINDS = new Set(["function", "method", "associated_function"]);
const BRACE_PROVENANCE = "scip_definition_plus_deterministic_source_brace_range";

export interface BodyRangeStats {
  totalFunctionLike: number;
  bodyExpanded: number;
  noBodyDeclaration: number;
  failedToExpand: number;
  reclassifiedFromSymbol: number;
  dedupedDuplicates: number;
  byAnchor: Record<string, number>;
}

/**
 * Rust body-range authority pass over the merged consumer symbol union. Produces ONE body-spanning
 * callable symbol per function (scip identity preferred over lexical), non-function symbols pass through.
 * Pure given a `readSource(relPath) => string|null`. Over-expansion-safe (exact close brace; no sibling/EOF).
 */
export function rustBodyRangeAuthority(symbols: Json[], readSource: (rel: string) => string | null): { symbols: Json[]; stats: BodyRangeStats } {
  const stats: BodyRangeStats = { totalFunctionLike: 0, bodyExpanded: 0, noBodyDeclaration: 0, failedToExpand: 0, reclassifiedFromSymbol: 0, dedupedDuplicates: 0, byAnchor: {} };
  const passthrough: Json[] = [];
  // group function-like symbols by (file, declStartLine); a group is one Rust function (lexical + scip dup)
  const groups = new Map<string, Json[]>();
  const srcCache = new Map<string, string | null>();
  const src = (rel: string) => { if (!srcCache.has(rel)) srcCache.set(rel, readSource(rel)); return srcCache.get(rel)!; };
  const lineCache = new Map<string, string[]>();
  const lineAt = (rel: string, line: number): string => { if (!lineCache.has(rel)) { const t = src(rel); lineCache.set(rel, t ? t.split(/\r?\n/) : []); } return lineCache.get(rel)![line - 1] || ""; };

  // MERGE-TWIN-FIX-V0 — identity is COORDINATE + NAME, not tier or kind. A Rust callable observed by more
  // than one tier at the same (file, declStartLine, name) is ONE definition and must unify to a single
  // canonical row (SCIP preferred), so who-calls resolves the anchor to the edge-bearing symbol. This is
  // general: no trait-method special-casing. Robustness gap this closes — the SCIP overlay emits some
  // methods as generic kind "symbol" (misclassified); recognizing those needs a source read (lineIsRustFnDef),
  // which is unavailable in source-pruned runs. So we SEED the callable coordinates from any tier that DOES
  // classify (the lexical `fn`, always kind "function"), then fold co-located same-name rows of any kind/tier
  // into that identity even when their own row can't self-classify.
  const coordKey = (file: string, line: number, name: string): string => `${file}::${line}::${name}`;
  const selfIsFnKind = (kind: string, file: string, name: string, loc: Json): boolean =>
    FUNCTION_KINDS.has(kind) || (kind === "symbol" && Boolean(file) && Boolean(name) && Boolean(loc) && lineIsRustFnDef(lineAt(file, Number(loc.startLine)), name));
  const callableCoords = new Set<string>();
  for (const s of symbols) {
    const file = String(s.path || s.filePath || "");
    const name = String(s.symbolName || s.name || "");
    const loc = s.sourceLocation || s.range;
    if (!file || !name || !loc || !Number.isFinite(Number(loc.startLine))) continue;
    if (selfIsFnKind(String(s.symbolKind || ""), file, name, loc)) callableCoords.add(coordKey(file, Number(loc.startLine), name));
  }

  for (const s of symbols) {
    const kind = String(s.symbolKind || "");
    const file = String(s.path || s.filePath || "");
    const name = String(s.symbolName || s.name || "");
    const loc = s.sourceLocation || s.range;
    const hasCoords = Boolean(file) && Boolean(name) && Boolean(loc) && Number.isFinite(Number(loc.startLine));
    // Grouped if this row is itself callable, OR it is a co-located same-name twin of a callable (any tier/kind).
    const isFn = hasCoords && (selfIsFnKind(kind, file, name, loc) || callableCoords.has(coordKey(file, Number(loc.startLine), name)));
    if (!isFn) { passthrough.push(s); continue; }
    if (kind === "symbol") stats.reclassifiedFromSymbol += 1;
    const key = coordKey(file, Number(loc.startLine), name); // coordinate + NAME identity (was file::startLine only)
    (groups.get(key) || groups.set(key, []).get(key)!).push(s);
  }

  const out: Json[] = [...passthrough];
  for (const [, members] of groups) {
    stats.totalFunctionLike += 1;
    // prefer a scip-identity member (has scipSymbol) for identity; any member for the (shared) position
    const scipMember = members.find((m) => m.scipSymbol);
    const rep = scipMember ?? members[0]!;
    stats.dedupedDuplicates += members.length - 1;
    // Absorbed twins: same callable seen by another tier. Recorded on the canonical for provenance so the
    // shadowed lexical id is traceable (its call edges are keyed on the SCIP identity we keep as canonical).
    const absorbedTwinSymbolIds = members.filter((m) => m !== rep).map((m) => String(m.symbolId)).filter(Boolean);
    const file = String(rep.path || rep.filePath || "");
    const name = String(rep.symbolName || rep.name || "");
    const loc = rep.sourceLocation || rep.range;
    const text = src(file);
    const body = text ? rustFunctionBodyRange(text, name, Number(loc.startLine), Number(loc.startColumn || 1)) : null;
    const anchor = scipMember ? "scip" : "lexical";
    if (body) {
      stats.bodyExpanded += 1; stats.byAnchor[anchor] = (stats.byAnchor[anchor] || 0) + 1;
      out.push({
        ...rep, symbolKind: "function", sourceLocation: body,
        rangeProvenance: BRACE_PROVENANCE, bodyExpanded: true, bodyRangeAnchor: anchor,
        originalServedRange: { startLine: Number(loc.startLine), startColumn: Number(loc.startColumn || 1), endLine: Number(loc.endLine || loc.startLine), endColumn: Number(loc.endColumn || loc.startColumn || 1) },
        ...(scipMember ? { scipSymbol: scipMember.scipSymbol } : {}),
        ...(absorbedTwinSymbolIds.length ? { absorbedTwinSymbolIds } : {}),
        provenance: { ...(rep.provenance || {}), bodyExtent: "rust_structural_brace_range", identity: scipMember ? "scip" : "lexical", caveat: "Rust function containment range is the structural brace-matched body (declaration start -> body close). scip provides identity/resolution; structural scan provides body extent." },
      });
    } else {
      // no body found: declaration-only (trait/extern) or unbalanced. Keep single-line, honest reason.
      const reason = text ? "no_body_declaration" : "source_unavailable";
      if (reason === "no_body_declaration") stats.noBodyDeclaration += 1; else stats.failedToExpand += 1;
      out.push({ ...rep, bodyExpanded: false, expansionFailureReason: reason, ...(absorbedTwinSymbolIds.length ? { absorbedTwinSymbolIds } : {}) });
    }
  }
  // A closure or nested item keeps pointing at its parent when the parent's row was folded into its twin.
  const canonicalId = new Map(out.flatMap((s) => ((s.absorbedTwinSymbolIds ?? []) as string[]).map((id) => [id, String(s.symbolId)] as const)));
  for (const [i, s] of out.entries()) { const parent = canonicalId.get(String(s.parentSymbolId)); if (parent) out[i] = { ...s, parentSymbolId: parent }; }
  return { symbols: out, stats };
}
