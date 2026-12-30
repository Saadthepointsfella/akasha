// Akasha True Callsite Graph — AST×SCIP exact-range join v0.
//
// ADDITIVE, DERIVED surface. Produces trustworthy call rows by joining EXISTING AST call facts
// (ts-morph base `language_calls.ndjson`: callRange + calleeOccurrenceRange) with EXISTING SCIP
// resolution facts (`language_references.ndjson`: occurrence range + resolvedSymbolId). It overwrites
// NO raw layer; it writes a clearly-named derived surface `language_callsite_joined.ndjson`.
//
// Invariant: AST proves CALLNESS; SCIP proves SYMBOL IDENTITY. A resolved call edge is earned ONLY
// by an EXACT range equality (same start, same end) between the AST callee-occurrence range and a
// SCIP occurrence range in the same file. Not overlap, not nearest, not "looks callable". Unjoined
// AST calls are emitted as unresolved (never dropped). Unmatched SCIP references stay references.

import fs from "node:fs";
import path from "node:path";
import { readNdjsonStreamed } from "./lib/ndjson-stream-writer-v0";

type Json = Record<string, any>;
const ROOT = process.cwd();
const STACKS = ["typescript", "rust", "python"] as const;
type Stack = (typeof STACKS)[number];

export interface JRange { startLine: number; startColumn: number; endLine: number; endColumn: number }
export type CallState = "resolved_internal" | "resolved_external" | "unresolved";
export interface JoinedCallRow {
  schemaVersion: "akasha.callsite_joined.v0";
  callId: string;
  stack: Stack;
  file: string;
  callRange: JRange | null;
  calleeOccurrenceRange: JRange | null;
  calleeText: string | null;
  callKind: string;
  callerSymbolId: string | null;
  enclosingSymbolId: string | null;
  callerKind: string | null;
  resolutionState: CallState;
  resolvedCalleeSymbolId: string | null;
  resolvedExternalSymbolId: string | null;
  evidenceRefs: string[];
  syntaxEvidenceTier: string;
  semanticEvidenceTier: string;
}

export interface JoinResult {
  rows: JoinedCallRow[];
  fileLevelCoarseCalls: JoinedCallRow[];
  counts: { totalCallExpressions: number; resolvedInternal: number; resolvedExternal: number; unresolved: number; fileLevelCoarse: number; astCallFacts: number; scipOccurrences: number };
  stacksJoined: Stack[];
}

function resolveTarget(t: string): string { return path.isAbsolute(t) ? t : path.join(ROOT, t); }
function readNdjson(fp: string): Json[] { return readNdjsonStreamed(fp); }
function asRange(loc: any): JRange | null {
  if (!loc || typeof loc !== "object") return null;
  const sl = Number(loc.startLine), sc = Number(loc.startColumn);
  if (!Number.isFinite(sl) || !Number.isFinite(sc)) return null;
  return { startLine: sl, startColumn: sc, endLine: Number(loc.endLine ?? sl), endColumn: Number(loc.endColumn ?? sc) };
}
// EXACT range key — same start AND same end. This is the whole join: no overlap, no fuzz.
function rangeKey(file: string, r: JRange): string { return `${file}:${r.startLine}:${r.startColumn}:${r.endLine}:${r.endColumn}`; }
function rangeContainsPoint(o: JRange, line: number, col: number): boolean {
  const afterStart = o.startLine < line || (o.startLine === line && o.startColumn <= col);
  const beforeEnd = o.endLine > line || (o.endLine === line && o.endColumn >= col);
  return afterStart && beforeEnd;
}
function rangeSize(r: JRange): number { return (r.endLine - r.startLine) * 100000 + (r.endColumn - r.startColumn); }
function isCallableScip(scip: string | null | undefined): boolean { return Boolean(scip && /\(\)\.?$/.test(String(scip).trim())); }

export function joinCallsites(runRootInput: string): JoinResult {
  const runRoot = resolveTarget(runRootInput);
  const rows: JoinedCallRow[] = [];
  const fileLevelCoarseCalls: JoinedCallRow[] = [];
  const counts = { totalCallExpressions: 0, resolvedInternal: 0, resolvedExternal: 0, unresolved: 0, fileLevelCoarse: 0, astCallFacts: 0, scipOccurrences: 0 };
  const stacksJoined: Stack[] = [];

  for (const stack of STACKS) {
    const mergedRoot = path.join(runRoot, `language-substrate/${stack}/merged/v1`);
    const baseCallsFp = path.join(runRoot, `language-substrate/${stack}/base/v1/language_calls.ndjson`);
    if (!fs.existsSync(path.join(mergedRoot, "merged_substrate_summary.json"))) continue;
    const baseCalls = readNdjson(baseCallsFp);
    if (!baseCalls.length) continue;
    stacksJoined.push(stack);

    const symbols = readNdjson(path.join(mergedRoot, "language_symbols.ndjson"));
    const references = readNdjson(path.join(mergedRoot, "language_references.ndjson"));
    const symbolIds = new Set(symbols.map((s) => String(s.symbolId)));
    // Symbols-by-file with body ranges for the enclosing-callable caller join.
    const symbolsByFile = new Map<string, Array<{ id: string; range: JRange; kind: string | null; callable: boolean }>>();
    for (const s of symbols) {
      const r = asRange(s.sourceLocation); if (!r) continue;
      const list = symbolsByFile.get(String(s.path)) || [];
      list.push({ id: String(s.symbolId), range: r, kind: s.symbolKind ?? null, callable: isCallableScip(s.scipSymbol) });
      symbolsByFile.set(String(s.path), list);
    }
    // SCIP occurrence index: EXACT range -> {target, state, referenceId, scipSymbol}.
    const occByRange = new Map<string, { target: string | null; state: string; referenceId: string; scipSymbol: string | null }>();
    for (const ref of references) {
      const r = asRange(ref.sourceLocation); if (!r) continue;
      counts.scipOccurrences += 1;
      occByRange.set(rangeKey(String(ref.path), r), {
        target: (ref.resolvedSymbolId || ref.targetSymbolId) ? String(ref.resolvedSymbolId || ref.targetSymbolId) : null,
        state: String(ref.resolutionState || ""), referenceId: String(ref.referenceId || ""), scipSymbol: ref.scipSymbol ?? null,
      });
    }
    function enclosingCallable(file: string, p: JRange): { id: string; kind: string | null } | null {
      const cands = (symbolsByFile.get(file) || []).filter((n) => rangeContainsPoint(n.range, p.startLine, p.startColumn));
      const callable = cands.filter((n) => n.callable);
      const pool = callable.length ? callable : cands;
      if (!pool.length) return null;
      pool.sort((a, b) => rangeSize(a.range) - rangeSize(b.range));
      return { id: pool[0].id, kind: pool[0].kind };
    }

    for (const call of baseCalls) {
      counts.astCallFacts += 1; counts.totalCallExpressions += 1;
      const file = String(call.path);
      const callRange = asRange(call.sourceLocation);
      const occRange = asRange(call.calleeOccurrenceRange) || callRange;
      const caller = callRange ? enclosingCallable(file, callRange) : null;
      // EXACT-range join to a SCIP occurrence at the callee token.
      const scip = occRange ? occByRange.get(rangeKey(file, occRange)) : undefined;
      let resolutionState: CallState = "unresolved";
      let resolvedCalleeSymbolId: string | null = null;
      let resolvedExternalSymbolId: string | null = null;
      let semanticEvidenceTier = "absent";
      const evidenceRefs: string[] = [String(call.callId || "")];
      // A SCIP occurrence resolves a callee via resolvedSymbolId (internal) OR scipSymbol (external
      // dependency/SDK/builtin — external refs carry null resolvedSymbolId but a scipSymbol descriptor).
      if (scip && (scip.target || scip.scipSymbol)) {
        const internal = scip.state === "resolved" && scip.target != null && symbolIds.has(scip.target);
        if (internal) { resolutionState = "resolved_internal"; resolvedCalleeSymbolId = scip.target; }
        else { resolutionState = "resolved_external"; resolvedExternalSymbolId = scip.scipSymbol || scip.target; }
        semanticEvidenceTier = "scip_typescript";
        if (scip.referenceId) evidenceRefs.push(scip.referenceId);
      }
      const row: JoinedCallRow = {
        schemaVersion: "akasha.callsite_joined.v0",
        callId: String(call.callId), stack, file, callRange, calleeOccurrenceRange: occRange,
        calleeText: call.calleeText ?? null, callKind: String(call.callKind || "unknown_call"),
        callerSymbolId: caller ? caller.id : null, enclosingSymbolId: caller ? caller.id : null, callerKind: caller ? caller.kind : null,
        resolutionState, resolvedCalleeSymbolId, resolvedExternalSymbolId, evidenceRefs,
        syntaxEvidenceTier: "typescript_syntax", semanticEvidenceTier,
      };
      if (!caller) { fileLevelCoarseCalls.push(row); counts.fileLevelCoarse += 1; continue; }
      rows.push(row);
      if (resolutionState === "resolved_internal") counts.resolvedInternal += 1;
      else if (resolutionState === "resolved_external") counts.resolvedExternal += 1;
      else counts.unresolved += 1;
    }
  }
  return { rows, fileLevelCoarseCalls, counts, stacksJoined };
}

/** Materialize the derived joined surface into the run's merged root (per stack), with provenance. */
export function materializeJoinedSurface(runRootInput: string): { written: string[]; counts: JoinResult["counts"] } {
  const runRoot = resolveTarget(runRootInput);
  const res = joinCallsites(runRoot);
  const written: string[] = [];
  for (const stack of res.stacksJoined) {
    const out = path.join(runRoot, `language-substrate/${stack}/merged/v1/language_callsite_joined.ndjson`);
    const stackRows = [...res.rows, ...res.fileLevelCoarseCalls].filter((r) => r.stack === stack);
    fs.writeFileSync(out, stackRows.map((r) => JSON.stringify(r)).join("\n") + (stackRows.length ? "\n" : ""), "utf8");
    written.push(path.relative(ROOT, out).replace(/\\/g, "/"));
  }
  return { written, counts: res.counts };
}

const invokedDirect = (() => { try { return Boolean(process.argv[1] && /build-callsite-joined-surface-v0.(ts|cjs|mjs)$/.test(process.argv[1])); } catch { return false; } })();
if (invokedDirect) {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const i = argv.indexOf("--run"); const runRoot = i >= 0 ? argv[i + 1] : "";
  const write = argv.includes("--write");
  if (write) { const r = materializeJoinedSurface(runRoot); console.log(JSON.stringify({ verdict: "JOINED_SURFACE_WRITTEN", ...r }, null, 2)); }
  else { const r = joinCallsites(runRoot); console.log(JSON.stringify({ verdict: "JOINED_SURFACE_PREVIEW", counts: r.counts, stacks: r.stacksJoined, sample: r.rows.slice(0, 4) }, null, 2)); }
}
