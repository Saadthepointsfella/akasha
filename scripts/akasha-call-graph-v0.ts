// Akasha Call-Graph Slice v0 — one traversable symbol graph + scoped queries.
//
// ADDITIVE. Reads the EXISTING merged substrate (scip symbols + resolved references) from a scanned
// run root. No scanner/promote/extractor/moat change. Akasha calls no LLM and invents nothing.
//
// INVARIANT: resolved means proven; unresolved means declared; unknown is never silently dropped;
// no graph presents as complete. Every graph response carries callGraphComplete:false.
//
// EDGE SOURCE (honest framing): scip_typescript v0 does NOT populate language_calls.ndjson (callsite
// classification is deferred). The proven semantic edges live in language_references.ndjson —
// resolved scip occurrences carrying resolvedSymbolId/targetSymbolId. This graph's edges are those
// RESOLVED SYMBOL REFERENCES: caller = the enclosing symbol whose body range contains the reference
// (range join to language_symbols.ndjson), callee = the resolved target symbol. Edges are tagged
// call-like when the target is a callable (its scip symbol ends in "()." or its kind is callable);
// the call tools default to call-like edges. These are static resolved-reference edges, NOT runtime
// calls and NOT a complete call graph.

import fs from "node:fs";
import path from "node:path";
import { joinCallsites, type JoinedCallRow } from "./build-callsite-joined-surface-v0";
import { forEachNdjsonStreamed, readNdjsonStreamed } from "./lib/ndjson-stream-writer-v0";
import { resolveRunRoot, inspectRunRoot } from "./lib/akasha-run-root-resolver-v0";
import { cmds, remediation, nextActionFrom } from "./lib/akasha-command-emitter-v0";
import { diagnoseRepoScanManifest } from "./lib/repo-scan-manifest-v1";
import { buildWhoImplementsOperation } from "./akasha-implements-op-v0";

type Json = Record<string, any>;
const ROOT = process.cwd();
const STACKS = ["typescript", "rust", "python"] as const;
type Stack = (typeof STACKS)[number];

export type EdgeState = "resolved_internal" | "resolved_external" | "unresolved";
export type CallGraphEdgeSource = "language_calls" | "joined_callsite_surface" | "references_fallback";
export interface Range { startLine: number; startColumn: number; endLine: number; endColumn: number }

export interface GraphNode {
  symbolId: string;
  name: string | null;
  kind: string | null;          // substrate symbolKind; no invented types/signatures
  file: string;
  range: Range | null;          // body range (brace-expanded for scip definitions)
  definitionRange: Range | null;
  stack: Stack;
  scipSymbol: string | null;
  exported: any;
  visibility: any;
  provenanceIds: string[];
  callable: boolean;
}
export interface SameNameDefinitionRow { file: string; line: number | null; kind: string | null; stack: Stack; symbolId: string }
export interface SameNameDefinitionCensus { count: number; returned: number; truncated: boolean; beyond: number; rows: SameNameDefinitionRow[] }
export interface GraphEdge {
  callerSymbolId: string | null; // null only for file-level coarse edges (kept separate)
  calleeSymbolId: string | null; // null when unresolved
  calleeText: string | null;
  callKind: string | null;       // function_call | method_call | constructor_call | optional_call | unknown_call
  callsiteFile: string;
  callsiteRange: Range | null;
  calleeOccurrenceRange: Range | null;
  state: EdgeState;
  callLike: boolean;
  evidenceRefs: string[];
}
// A resolved reference (separate surface backing references(); NOT a call edge).
export interface RefEdge { targetSymbolId: string | null; callerSymbolId: string | null; refText: string | null; file: string; range: Range | null; state: string; referenceId: string }

export interface SymbolGraph {
  runRoot: string;
  nodes: Map<string, GraphNode>;
  edgesByCaller: Map<string, GraphEdge[]>;   // callerSymbolId -> out call edges
  edgesByCallee: Map<string, GraphEdge[]>;   // calleeSymbolId -> in call edges (internal only)
  fileLevelCoarseEdges: GraphEdge[];         // calls with no joinable enclosing caller (NOT call graph)
  referenceEdges: RefEdge[];                 // resolved scip references (backs references(), never calls)
  edgeSource: CallGraphEdgeSource;
  referenceGraphAvailable: boolean;
  counts: { totalCallsites: number; resolvedInternalEdges: number; resolvedExternalEdges: number; unresolvedEdges: number; nodes: number; callEdgesTotal: number; referenceEdgesTotal: number };
  stacksLoaded: Stack[];
}

// ---- IO ----
function resolveTarget(t: string): string { return path.isAbsolute(t) ? t : path.join(ROOT, t); }
function readNdjson(fp: string): Json[] { return readNdjsonStreamed(fp); }
function asRange(loc: any): Range | null {
  if (!loc || typeof loc !== "object") return null;
  const sl = Number(loc.startLine), sc = Number(loc.startColumn);
  if (!Number.isFinite(sl) || !Number.isFinite(sc)) return null;
  return { startLine: sl, startColumn: sc, endLine: Number.isFinite(Number(loc.endLine)) ? Number(loc.endLine) : sl, endColumn: Number.isFinite(Number(loc.endColumn)) ? Number(loc.endColumn) : sc };
}
function rangeContainsPoint(o: Range, line: number, col: number): boolean {
  const afterStart = o.startLine < line || (o.startLine === line && o.startColumn <= col);
  const beforeEnd = o.endLine > line || (o.endLine === line && o.endColumn >= col);
  return afterStart && beforeEnd;
}
function rangeSize(r: Range): number { return (r.endLine - r.startLine) * 100000 + (r.endColumn - r.startColumn); }
function rangesEqual(a: Range | null, b: Range | null): boolean { return Boolean(a && b && a.startLine === b.startLine && a.startColumn === b.startColumn && a.endLine === b.endLine && a.endColumn === b.endColumn); }
function isCallableScipSymbol(scip: string | null | undefined, kind: string | null | undefined): boolean {
  // When a scip symbol is present it is AUTHORITATIVE: only function/method descriptors end in "()."
  // (a parameter like `getMembership().(customerId)` ends in ")", so it is NOT callable). The coarse
  // `kind` ("function" when the string merely contains "().") would over-include params — so kind is
  // only a fallback for non-scip substrate (rust lexical / python ast) that has no scip descriptor.
  if (scip != null && scip !== "") return /\(\)\.?$/.test(scip.trim());
  const k = String(kind || "").toLowerCase();
  return ["function", "method", "arrow_function", "constructor", "associated_function"].includes(k);
}

/**
 * A merged substrate is committed when its symbol rows and a summary marker exist. Older and
 * stack-specific mergers use language_substrate_summary.json; TypeScript's merger also writes
 * merged_substrate_summary.json. Accept both honest commit markers instead of silently treating
 * the former shape as absent.
 */
function hasCommittedMergedSymbols(mergedRoot: string): boolean {
  if (!fs.existsSync(path.join(mergedRoot, "language_symbols.ndjson"))) return false;
  return fs.existsSync(path.join(mergedRoot, "merged_substrate_summary.json"))
    || fs.existsSync(path.join(mergedRoot, "language_substrate_summary.json"));
}

// ---- Build ONE graph from scip symbols (nodes) + resolved references (edges) ----
export function buildSymbolGraph(runRootInput: string): SymbolGraph {
  const runRoot = resolveTarget(runRootInput);
  const nodes = new Map<string, GraphNode>();
  const stacksLoaded: Stack[] = [];
  // Per stack: load merged/v1 symbols (nodes) + references (edges) + base calls (unresolved).
  const perStack: Array<{ stack: Stack; symbols: Json[]; references: Json[]; baseCalls: Json[] }> = [];
  for (const stack of STACKS) {
    const mergedRoot = path.join(runRoot, `language-substrate/${stack}/merged/v1`);
    if (!hasCommittedMergedSymbols(mergedRoot)) continue;
    stacksLoaded.push(stack);
    const symbols = readNdjson(path.join(mergedRoot, "language_symbols.ndjson"));
    const references = readNdjson(path.join(mergedRoot, "language_references.ndjson"));
    const baseCalls = readNdjson(path.join(runRoot, `language-substrate/${stack}/base/v1/language_calls.ndjson`));
    perStack.push({ stack, symbols, references, baseCalls });
    for (const s of symbols) {
      const id = String(s.symbolId);
      if (!id || nodes.has(id)) continue;
      nodes.set(id, {
        symbolId: id, name: s.symbolName ?? null, kind: s.symbolKind ?? null, file: String(s.path || ""),
        range: asRange(s.sourceLocation), definitionRange: asRange(s.definitionLocation),
        stack, scipSymbol: s.scipSymbol ?? null, exported: s.exported ?? null, visibility: s.visibility ?? null,
        provenanceIds: [id], callable: isCallableScipSymbol(s.scipSymbol, s.symbolKind),
      });
    }
  }

  // Symbols-by-file for the enclosing-caller range join (narrowest containing wins).
  const symbolsByFile = new Map<string, GraphNode[]>();
  for (const n of nodes.values()) { const list = symbolsByFile.get(n.file) || []; list.push(n); symbolsByFile.set(n.file, list); }
  function enclosingSymbol(file: string, r: Range): GraphNode | null {
    const cands = (symbolsByFile.get(file) || []).filter((n) => n.range && rangeContainsPoint(n.range, r.startLine, r.startColumn));
    if (!cands.length) return null;
    cands.sort((a, b) => rangeSize(a.range!) - rangeSize(b.range!));
    return cands[0];
  }

  const edgesByCaller = new Map<string, GraphEdge[]>();
  const edgesByCallee = new Map<string, GraphEdge[]>();
  const fileLevelCoarseEdges: GraphEdge[] = [];
  const referenceEdges: RefEdge[] = [];
  const counts = { totalCallsites: 0, resolvedInternalEdges: 0, resolvedExternalEdges: 0, unresolvedEdges: 0, nodes: nodes.size, callEdgesTotal: 0, referenceEdgesTotal: 0 };

  // ---- REFERENCE surface (separate; backs references(), NEVER call edges) ----
  for (const { references } of perStack) {
    for (const ref of references) {
      if (ref.resolutionState !== "resolved" && ref.resolutionState !== "external") continue;
      const target = ref.resolvedSymbolId || ref.targetSymbolId;
      const r = asRange(ref.sourceLocation);
      const calleeNode = target ? nodes.get(String(target)) : undefined;
      if (calleeNode && rangesEqual(calleeNode.definitionRange, r)) continue; // skip definition-site
      const caller = r ? enclosingSymbol(file_of(ref), r) : null;
      referenceEdges.push({ targetSymbolId: target ? String(target) : null, callerSymbolId: caller ? caller.symbolId : null, refText: ref.referenceText ?? null, file: String(ref.path || ""), range: r, state: String(ref.resolutionState), referenceId: String(ref.referenceId || "") });
    }
  }
  counts.referenceEdgesTotal = referenceEdges.length;

  // ---- CALL edges: prefer the AST×SCIP exact-range JOINED callsite surface ----
  const join = joinCallsites(runRoot);
  const hasJoined = join.stacksJoined.length > 0;
  const edgeSource: CallGraphEdgeSource = hasJoined ? "joined_callsite_surface" : (referenceEdges.length ? "references_fallback" : "joined_callsite_surface");

  const addCallEdge = (e: GraphEdge): void => {
    counts.totalCallsites += 1; counts.callEdgesTotal += 1;
    if (e.state === "resolved_internal") counts.resolvedInternalEdges += 1;
    else if (e.state === "resolved_external") counts.resolvedExternalEdges += 1;
    else counts.unresolvedEdges += 1;
    if (e.callerSymbolId) { const l = edgesByCaller.get(e.callerSymbolId) || []; l.push(e); edgesByCaller.set(e.callerSymbolId, l); }
    else fileLevelCoarseEdges.push(e);
    if (e.calleeSymbolId) { const l = edgesByCallee.get(e.calleeSymbolId) || []; l.push(e); edgesByCallee.set(e.calleeSymbolId, l); }
  };

  if (hasJoined) {
    const fromJoined = (row: JoinedCallRow): GraphEdge => ({
      callerSymbolId: row.callerSymbolId, calleeSymbolId: row.resolvedCalleeSymbolId, calleeText: row.calleeText,
      callKind: row.callKind, callsiteFile: row.file, callsiteRange: row.callRange as any, calleeOccurrenceRange: row.calleeOccurrenceRange as any,
      state: row.resolutionState, callLike: true, evidenceRefs: row.evidenceRefs,
    });
    for (const row of join.rows) addCallEdge(fromJoined(row));
    for (const row of join.fileLevelCoarseCalls) fileLevelCoarseEdges.push(fromJoined(row));
  } else {
    // FALLBACK (explicit, never silent): no AST call facts present — derive call-like edges from
    // resolved references. Reported via callGraphEdgeSource:"references_fallback".
    for (const re of referenceEdges) {
      const calleeNode = re.targetSymbolId ? nodes.get(re.targetSymbolId) : undefined;
      if (!(calleeNode ? calleeNode.callable : false)) continue;
      addCallEdge({ callerSymbolId: re.callerSymbolId, calleeSymbolId: calleeNode ? calleeNode.symbolId : null, calleeText: re.refText, callKind: "unknown_call", callsiteFile: re.file, callsiteRange: re.range, calleeOccurrenceRange: re.range, state: calleeNode ? "resolved_internal" : "resolved_external", callLike: true, evidenceRefs: [re.referenceId] });
    }
  }

  return { runRoot, nodes, edgesByCaller, edgesByCallee, fileLevelCoarseEdges, referenceEdges, edgeSource, referenceGraphAvailable: referenceEdges.length > 0, counts, stacksLoaded };
}
function file_of(ref: Json): string { return String(ref.path || ""); }

// ---- Exact symbol resolution: ID, or file+line/col -> enclosing symbol (NEVER substring) ----
export type LookupResult = { ok: true; symbolId: string } | { ok: false; reason: "not_found" | "ambiguous"; candidates?: string[] };
export function resolveSymbol(graph: SymbolGraph, input: { symbolId?: string; filePath?: string; line?: number; column?: number }): LookupResult {
  if (input.symbolId) {
    return graph.nodes.has(input.symbolId) ? { ok: true, symbolId: input.symbolId } : { ok: false, reason: "not_found" };
  }
  if (input.filePath && Number.isFinite(input.line)) {
    const line = Number(input.line);
    const col = input.column != null && Number.isFinite(input.column) ? Number(input.column) : null;
    // A symbol COVERS the line when its body range spans it (startLine <= line <= endLine). The
    // declaration line (e.g. `export function f(` whose body starts mid-line) still resolves to f
    // without requiring a column. When a column is given, refine to point containment if any
    // candidate contains it; otherwise fall back to the line-covering set (never guess a wrong file).
    const onFile = [...graph.nodes.values()].filter((n) => n.file === input.filePath && n.range);
    let cands = onFile.filter((n) => n.range!.startLine <= line && n.range!.endLine >= line);
    if (col != null) { const pc = cands.filter((n) => rangeContainsPoint(n.range!, line, col)); if (pc.length) cands = pc; }
    // Prefer the callable/primary symbol over a leaf param/local that happens to sit on the line
    // (a parameter's tiny range would otherwise win "narrowest"). Fall back to all if none callable.
    const primary = cands.filter((n) => n.callable);
    if (primary.length) cands = primary;
    if (!cands.length) return { ok: false, reason: "not_found" };
    cands.sort((a, b) => rangeSize(a.range!) - rangeSize(b.range!));
    const best = cands[0]; const ties = cands.filter((c) => rangeSize(c.range!) === rangeSize(best.range!));
    if (ties.length > 1) return { ok: false, reason: "ambiguous", candidates: ties.map((t) => t.symbolId) };
    return { ok: true, symbolId: best.symbolId };
  }
  return { ok: false, reason: "not_found" };
}

const CAVEATS = [
  "Static callsite evidence only. Call edges are AST-proven call expressions whose callee occurrence was resolved by an EXACT AST×SCIP range join. Not runtime calls.",
  "callGraphComplete is false. This is a bounded, partial, static graph. Unknown does not mean absence.",
  "Unresolved calls (e.g. SDK/member-chain calls SCIP cannot resolve) are declared and counted, never dropped or fabricated.",
];
// Edge-source provenance stamped on EVERY graph response (never a silent fallback).
function sourceMeta(graph: SymbolGraph): Json {
  return { callGraphEdgeSource: graph.edgeSource, referenceGraphAvailable: graph.referenceGraphAvailable, referenceEdgesTotal: graph.counts.referenceEdgesTotal, callEdgesTotal: graph.counts.callEdgesTotal };
}
function nodeView(n: GraphNode): Json {
  return { symbolId: n.symbolId, name: n.name, kind: n.kind, file: n.file, range: n.range, stack: n.stack, scipSymbol: n.scipSymbol, exported: n.exported, visibility: n.visibility, callable: n.callable, provenanceIds: n.provenanceIds };
}
function edgeView(e: GraphEdge): Json {
  return { callerSymbolId: e.callerSymbolId, calleeSymbolId: e.calleeSymbolId, calleeText: e.calleeText, callKind: e.callKind, callsiteFile: e.callsiteFile, callsiteRange: e.callsiteRange, calleeOccurrenceRange: e.calleeOccurrenceRange, state: e.state, evidenceRefs: e.evidenceRefs };
}
function refView(e: RefEdge): Json {
  return { targetSymbolId: e.targetSymbolId, callerSymbolId: e.callerSymbolId, refText: e.refText, file: e.file, range: e.range, state: e.state, referenceId: e.referenceId };
}
function edgeCounts(edges: GraphEdge[]): Json {
  return {
    totalCallsites: edges.length,
    resolvedInternalEdges: edges.filter((e) => e.state === "resolved_internal").length,
    resolvedExternalEdges: edges.filter((e) => e.state === "resolved_external").length,
    unresolvedEdges: edges.filter((e) => e.state === "unresolved").length,
  };
}

// ---- Queries (each returns callGraphComplete:false + callGraphEdgeSource) ----
export function symbolDefinition(graph: SymbolGraph, input: any): Json {
  const r = resolveSymbol(graph, input);
  if (!r.ok) return { callGraphComplete: false, canPresentAsCompleteGraph: false, ...sourceMeta(graph), found: false, lookup: r, caveats: CAVEATS };
  return { callGraphComplete: false, canPresentAsCompleteGraph: false, ...sourceMeta(graph), found: true, node: nodeView(graph.nodes.get(r.symbolId)!), caveats: CAVEATS };
}

export function whatItCalls(graph: SymbolGraph, input: any): Json {
  const r = resolveSymbol(graph, input);
  if (!r.ok) return { callGraphComplete: false, canPresentAsCompleteGraph: false, ...sourceMeta(graph), found: false, lookup: r, caveats: CAVEATS };
  const limit = clampLimit(input.limit, 25, 200);
  const all = graph.edgesByCaller.get(r.symbolId) || []; // all rows are real call expressions
  const ranked = rankEdges(all);
  return {
    callGraphComplete: false, canPresentAsCompleteGraph: false, ...sourceMeta(graph), symbolId: r.symbolId,
    ...edgeCounts(all), total: all.length, returned: Math.min(all.length, limit), truncated: all.length > limit, limit,
    edges: ranked.slice(0, limit).map(edgeView),
    note: all.some((e) => e.state === "unresolved") ? "This symbol has UNRESOLVED out-calls (declared, not dropped)." : undefined,
    caveats: CAVEATS,
  };
}

export function whoCalls(graph: SymbolGraph, input: any): Json {
  const r = resolveSymbol(graph, input);
  if (!r.ok) return { callGraphComplete: false, canPresentAsCompleteGraph: false, ...sourceMeta(graph), found: false, lookup: r, caveats: CAVEATS };
  const limit = clampLimit(input.limit, 25, 5000);
  // Prefer the proven calls/v1 post-pass surface wherever it exists (the SAME source the callers_of tool
  // and MCP serving read). The base reference/joined surface below is a fallback for repos without calls/v1
  // (e.g. scip_typescript where the calls post-pass has not run). Grep-guard: no callers path may read the
  // base calls surface when calls/v1 is present.
  if (fs.existsSync(path.join(graph.runRoot, "calls/v1/calls_edges.ndjson"))) {
    return whoCallsFromCallsV1(graph.runRoot, r.symbolId, limit, input.includeDispatch !== false);
  }
  const all = (graph.edgesByCallee.get(r.symbolId) || []).filter((e) => e.callerSymbolId);
  return {
    callGraphComplete: false, canPresentAsCompleteGraph: false, ...sourceMeta(graph), symbolId: r.symbolId,
    callGraphEdgeSource: graph.edgeSource,
    total: all.length, returned: Math.min(all.length, limit), truncated: all.length > limit, limit,
    internalCallers: all.slice(0, limit).map(edgeView),
    externalCallersKnowable: false,
    externalCallersNote: "External callers are NOT knowable from repo-only static analysis; absence here is not proof of no external callers.",
    caveats: CAVEATS,
  };
}

// Callers from the proven calls/v1 post-pass. Reuses load() (the one calls reader). Emits EVERY proven
// call site (file:line + caller symbol), not truncated, plus typed abstains for this target (unresolved
// call sites whose syntactic callee text matches, grouped by reason family) — "verify those yourself".
function whoCallsFromCallsV1(runRoot: string, symbolId: string, limit: number, includeDispatch = true): Json {
  return whoCallsFromCallsV1Streamed(runRoot, symbolId, limit, null, includeDispatch);
}

export type DefinitionCoordinate = { file: string; line: number };

/** Resolve a bounded set of exact substrate symbol ids to their declaration coordinates. */
export function definitionCoordinatesFromMergedStream(runRoot: string, symbolIds: Set<string>): Map<string, DefinitionCoordinate> {
  const found = new Map<string, DefinitionCoordinate>();
  if (!symbolIds.size) return found;
  for (const stack of STACKS) {
    const symbolPaths = [
      path.join(runRoot, `language-substrate/${stack}/merged/v1/language_symbols.ndjson`),
      path.join(runRoot, `language-substrate/${stack}/base/v1/language_symbols.ndjson`),
    ];
    for (const symbolsPath of symbolPaths) {
      if (!fs.existsSync(symbolsPath)) continue;
      try {
        forEachNdjsonStreamed(symbolsPath, (row) => {
          const id = String(row.symbolId ?? "");
          if (!symbolIds.has(id) || found.has(id)) return;
          // definitionLocation is the exact declaration token when supplied. sourceLocation is the
          // nearest-grain callable span and is the honest fallback for base/Python/Rust symbols.
          const definition = asRange(row.definitionLocation) ?? asRange(row.sourceLocation);
          const file = String(row.path ?? "");
          if (definition && file) found.set(id, { file, line: definition.startLine });
        });
      } catch (error) {
        throw new Error(`SYMBOL_ARTIFACT_READ_FAILED: ${symbolsPath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return found;
}

/** Bounded-memory calls/v1 query: retain only rows for one exact callee symbol/name. */
// GATED-INIT-V0, found by the agent replay: the typedAbstains join compared the RESOLVED callee name
// (qualified, e.g. "[Byte]category") against the abstain rows' syntactic `calleeText` (bare, "category").
// For every method it therefore matched nothing and then asserted "no unresolved call sites match this
// callee name" — a FALSE claim, with 6 matching abstains sitting on disk. That is the one thing this
// surface may never do: state absence it has not established. Both sides are now reduced to the trailing
// identifier before matching, and the note says the match is by bare syntactic name.
export function bareCalleeName(n: string | null | undefined): string {
  const m = String(n ?? "").match(/[A-Za-z_][A-Za-z0-9_]*$/);
  return m ? m[0] : String(n ?? "");
}

// The typed empty. Same shape as a real answer so a consumer never branches on presence, with the tier
// stated so "no callers" can never be mistaken for "no proven CALLS layer exists".
function degradedEmptyWhoCalls(runRoot: string, symbolId: string, calleeNameHint: string | null, limit: number, includeDispatch: boolean, missing: string[]): Json {
  const tier = readEvidenceTier(runRoot);
  return {
    callGraphComplete: false, canPresentAsCompleteGraph: false, referenceGraphAvailable: false,
    callGraphEdgeSource: "calls_v1_proven_postpass", source: "calls/v1/calls_edges.ndjson",
    symbolId, calleeName: String(calleeNameHint ?? ""), provenCallerEdges: 0,
    total: 0, returned: 0, truncated: false, limit, callers: [],
    dispatchCallers: { enabled: includeDispatch, edgeKind: "dispatch_implements", source: "calls/v1/calls_dispatch_edges.ndjson", totalEdges: 0, total: 0, returned: 0, truncated: false, callers: [] },
    typedAbstains: { total: 0, families: {}, note: "no CALLS layer in this run root — nothing was abstained because nothing was attempted" },
    emptyReason: "RUN_ROOT_DEGRADED_NO_CALLS_LAYER",
    evidenceTier: tier,
    degraded: true,
    degradedExplanation:
      `This run root has no proven CALLS layer (${missing.map((p) => path.basename(p)).join(", ")} absent), so who-calls cannot answer for ANY symbol here. ` +
      `This is NOT evidence that '${calleeNameHint ?? symbolId}' has no callers — it is the scan tier reporting that it never resolved references. ` +
      `Distinct from NO_EDGES_FOR_SYMBOL, which means the layer exists and was searched.`,
    remediation: "Run `akasha doctor --repo .` to see which toolchain is missing, install it, then `akasha rescan --repo . --yes`.",
    externalCallersKnowable: false,
    externalCallersNote: "External callers are NOT knowable from repo-only static analysis; absence here is not proof of no external callers.",
    caveats: CAVEATS,
  };
}

// Best-effort tier read for the typed empty. Never throws: a missing manifest is itself informative.
function readEvidenceTier(runRoot: string): string {
  for (const rel of ["akasha-capability-report.v0.json", "repo-scan-manifest.v0.json"]) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(runRoot, rel), "utf8"));
      const t = j?.semanticEvidenceTier ?? j?.coverage?.semanticEvidenceTier ?? j?.tier;
      if (typeof t === "string" && t) return t;
    } catch { /* try the next one */ }
  }
  return "absent";
}

function whoCallsFromCallsV1StreamedLegacy(runRoot: string, symbolId: string, limit: number, calleeNameHint: string | null, includeDispatch = true): Json {
  const edgesPath = path.join(runRoot, "calls/v1/calls_edges.ndjson");
  const abstainsPath = path.join(runRoot, "calls/v1/calls_abstains.ndjson");
  // A lexical-degraded scan never creates calls/v1 at all. Throwing CALLS_ARTIFACT_READ_FAILED there
  // reported a TIER FACT as a tool error, contradicting the shipped promise that an empty answer is
  // typed and that RUN_ROOT_DEGRADED is distinct from NO_EDGES_FOR_SYMBOL. The 0.2.2 acceptance agent
  // hit exactly this. Absent layer => typed empty; a layer that exists but cannot be READ is still an
  // error, because that is a real failure rather than a statement about the tier.
  const missing = [edgesPath, abstainsPath].filter((p) => !fs.existsSync(p));
  if (missing.length) return degradedEmptyWhoCalls(runRoot, symbolId, calleeNameHint, limit, includeDispatch, missing);
  const edges: any[] = [];
  let calleeName = String(calleeNameHint ?? "");
  try {
    forEachNdjsonStreamed(edgesPath, (row) => {
      if (String(row.callee?.symbolId ?? "") !== symbolId) return;
      edges.push(row);
      if (!calleeName) calleeName = String(row.callee?.name ?? "");
    });
  } catch (error) {
    throw new Error(`CALLS_ARTIFACT_READ_FAILED: ${edgesPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const dispatchPath = path.join(runRoot, "calls/v1/calls_dispatch_edges.ndjson");
  const dispatchEdges: Json[] = [];
  if (includeDispatch && fs.existsSync(dispatchPath)) {
    try { forEachNdjsonStreamed(dispatchPath, (row) => { if (String(row.callee?.symbolId || "") === symbolId) dispatchEdges.push(row); }); }
    catch (error) { throw new Error(`CALLS_ARTIFACT_READ_FAILED: ${dispatchPath}: ${error instanceof Error ? error.message : String(error)}`); }
  }

  const definitionIds = new Set<string>();
  for (const e of edges) { const id = String(e.caller?.symbolId || ""); if (id) definitionIds.add(id); }
  for (const e of dispatchEdges) {
    const callerId = String(e.caller?.symbolId || ""); const implementorId = String(e.implementor?.symbolId || "");
    if (callerId) definitionIds.add(callerId); if (implementorId) definitionIds.add(implementorId);
  }
  const definitions = definitionCoordinatesFromMergedStream(runRoot, definitionIds);

  const directCallSitesByCaller = new Map<string, Json[]>();
  for (const e of edges) {
    const callerId = String(e.caller?.symbolId || ""); const list = directCallSitesByCaller.get(callerId) || [];
    for (const cs of Array.isArray(e.callSites) ? e.callSites : []) {
      const site = { file: String(cs.file), line: Number(cs.startLine), callKind: String(cs.callKind || "") };
      if (!list.some((row) => row.file === site.file && row.line === site.line)) list.push(site);
    }
    directCallSitesByCaller.set(callerId, list);
  }
  for (const list of directCallSitesByCaller.values()) list.sort((a, b) => a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file));

  const sites: Json[] = [];
  const seen = new Set<string>();
  for (const e of edges) {
    const callerId = String(e.caller?.symbolId || ""); const callerDef = definitions.get(callerId) ?? null;
    const css = Array.isArray(e.callSites) ? e.callSites : [];
    for (const cs of css) {
      const key = `${cs.file}:${cs.startLine}`;
      if (seen.has(key)) continue; // one row per unique call site (legacy cardinality)
      seen.add(key);
      sites.push({ callerDefFile: callerDef?.file ?? null, callerDefLine: callerDef?.line ?? null,
        callSites: directCallSitesByCaller.get(callerId) || [],
        // Legacy call-site coordinate remains additive/backward compatible.
        file: String(cs.file), line: Number(cs.startLine), callKind: String(cs.callKind || ""),
        callerSymbolId: callerId, callerName: String(e.caller?.name || ""), callerFile: String(e.caller?.file || ""), tier: String(e.tier || "") });
    }
  }
  sites.sort((a, b) => a.file === b.file ? Number(a.line) - Number(b.line) : String(a.file).localeCompare(String(b.file)));

  const dispatchCallSitesByCaller = new Map<string, Json[]>();
  for (const e of dispatchEdges) {
    const callerId = String(e.caller?.symbolId || ""); const list = dispatchCallSitesByCaller.get(callerId) || [];
    for (const cs of Array.isArray(e.callSites) ? e.callSites : []) {
      const site = { file: String(cs.file), line: Number(cs.startLine), callKind: String(cs.callKind || "") };
      if (!list.some((row) => row.file === site.file && row.line === site.line)) list.push(site);
    }
    dispatchCallSitesByCaller.set(callerId, list);
  }
  for (const list of dispatchCallSitesByCaller.values()) list.sort((a, b) => a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file));

  const dispatchSites: Json[] = []; const dispatchSeen = new Set<string>();
  for (const e of dispatchEdges) for (const cs of Array.isArray(e.callSites) ? e.callSites : []) {
    const key = `${cs.file}:${cs.startLine}:${e.implementor?.symbolId || ""}:${e.dispatchProjection || ""}`; if (dispatchSeen.has(key)) continue; dispatchSeen.add(key);
    const callerId = String(e.caller?.symbolId || ""); const implementorId = String(e.implementor?.symbolId || "");
    const callerDef = definitions.get(callerId) ?? null; const implementorDef = definitions.get(implementorId) ?? null;
    dispatchSites.push({ implementorDefFile: implementorDef?.file ?? null, implementorDefLine: implementorDef?.line ?? null,
      callerDefFile: callerDef?.file ?? null, callerDefLine: callerDef?.line ?? null,
      callSites: dispatchCallSitesByCaller.get(callerId) || [],
      // Legacy call-site coordinate remains additive/backward compatible.
      file: String(cs.file), line: Number(cs.startLine), callKind: String(cs.callKind || ""), edgeKind: "dispatch_implements",
      dispatchProjection: String(e.dispatchProjection || ""), callerSymbolId: callerId, callerName: String(e.caller?.name || ""), callerFile: String(e.caller?.file || ""),
      implementorSymbolId: implementorId, implementorName: String(e.implementor?.name || ""), contractSymbolId: String(e.contract?.symbolId || ""),
      runtimeTargetProven: false, tier: String(e.tier || "") });
  }
  dispatchSites.sort((a, b) => a.file === b.file ? Number(a.line) - Number(b.line) : String(a.file).localeCompare(String(b.file)));
  const families: Record<string, number> = {};
  let abstainTotal = 0;
  if (calleeName) {
    try {
      forEachNdjsonStreamed(abstainsPath, (a) => {
        if (bareCalleeName(a.calleeText) !== bareCalleeName(calleeName)) return;
        const fam = String(a.reason || a.callSite?.callKind || "unknown");
        families[fam] = (families[fam] || 0) + 1; abstainTotal += 1;
      });
    } catch (error) {
      throw new Error(`CALLS_ARTIFACT_READ_FAILED: ${abstainsPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return {
    callGraphComplete: false, canPresentAsCompleteGraph: false, referenceGraphAvailable: true,
    callGraphEdgeSource: "calls_v1_proven_postpass", source: "calls/v1/calls_edges.ndjson",
    symbolId, calleeName, provenCallerEdges: edges.length,
    total: sites.length, returned: Math.min(sites.length, limit), truncated: sites.length > limit, limit,
    callers: sites.slice(0, limit),
    dispatchCallers: { enabled: includeDispatch, edgeKind: "dispatch_implements", source: "calls/v1/calls_dispatch_edges.ndjson", totalEdges: dispatchEdges.length,
      total: dispatchSites.length, returned: Math.min(dispatchSites.length, limit), truncated: dispatchSites.length > limit, callers: dispatchSites.slice(0, limit),
      caveat: "Separate static dispatch-family evidence: implementation membership is proven; the runtime receiver target is not." },
    typedAbstains: { total: abstainTotal, families, note: abstainTotal ? `${abstainTotal} unresolved call site(s) whose syntactic callee is '${bareCalleeName(calleeName)}' (matched by bare name) — the index could not prove these; verify them yourself.` : `no unresolved call site in this run root has the bare syntactic callee '${bareCalleeName(calleeName)}'` },
    externalCallersKnowable: false,
    externalCallersNote: "External callers are NOT knowable from repo-only static analysis; absence here is not proof of no external callers.",
    caveats: CAVEATS,
  };
}

export interface CallsV1BatchTarget { symbolId: string; calleeNameHint?: string | null }
export interface CallsV1BatchOptions { includeDispatch?: boolean; includeAbstainRows?: boolean; includeDefinitionRows?: boolean }

interface CallsV1BatchState {
  symbolId: string;
  calleeName: string;
  edges: Json[];
  dispatchEdges: Json[];
  abstainTotal: number;
  families: Record<string, number>;
  abstainRows: Json[];
}

/**
 * Bounded-memory batched form of who-calls. This lifts the experiment fixture's hop-2 strategy:
 * each large calls artifact is streamed once for the complete target set, rather than once per
 * hop-1 caller. A one-target query delegates to the established implementation byte-for-byte.
 */
export function whoCallsManyFromCallsV1Streamed(
  runRoot: string,
  requestedTargets: CallsV1BatchTarget[],
  limit: number,
  options: CallsV1BatchOptions = {},
): Map<string, Json> {
  const includeDispatch = options.includeDispatch !== false;
  const uniqueTargets = new Map<string, CallsV1BatchState>();
  for (const requested of requestedTargets) {
    const symbolId = String(requested.symbolId || "");
    if (!symbolId || uniqueTargets.has(symbolId)) continue;
    uniqueTargets.set(symbolId, { symbolId, calleeName: String(requested.calleeNameHint ?? ""), edges: [], dispatchEdges: [], abstainTotal: 0, families: {}, abstainRows: [] });
  }
  if (uniqueTargets.size === 1 && !options.includeAbstainRows) {
    const target = [...uniqueTargets.values()][0]!;
    return new Map([[target.symbolId, whoCallsFromCallsV1StreamedLegacy(runRoot, target.symbolId, limit, target.calleeName, includeDispatch)]]);
  }

  const edgesPath = path.join(runRoot, "calls/v1/calls_edges.ndjson");
  const abstainsPath = path.join(runRoot, "calls/v1/calls_abstains.ndjson");
  // Same tier-fact-vs-failure split as the single-target path above. The MCP context-pack composer reaches
  // who-calls through THIS function, which is why fixing only the legacy path left the 0.2.2 defect alive
  // on the surface that actually matters.
  const missingBatch = [edgesPath, abstainsPath].filter((p) => !fs.existsSync(p));
  if (missingBatch.length) {
    return new Map([...uniqueTargets.values()].map((t) => [t.symbolId, degradedEmptyWhoCalls(runRoot, t.symbolId, t.calleeName, limit, includeDispatch, missingBatch)]));
  }
  try {
    forEachNdjsonStreamed(edgesPath, (row) => {
      const target = uniqueTargets.get(String(row.callee?.symbolId || ""));
      if (!target) return;
      target.edges.push(row);
      if (!target.calleeName) target.calleeName = String(row.callee?.name || "");
    });
  } catch (error) {
    throw new Error(`CALLS_ARTIFACT_READ_FAILED: ${edgesPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const dispatchPath = path.join(runRoot, "calls/v1/calls_dispatch_edges.ndjson");
  if (includeDispatch && fs.existsSync(dispatchPath)) try {
    forEachNdjsonStreamed(dispatchPath, (row) => {
      const target = uniqueTargets.get(String(row.callee?.symbolId || ""));
      if (target) target.dispatchEdges.push(row);
    });
  } catch (error) {
    throw new Error(`CALLS_ARTIFACT_READ_FAILED: ${dispatchPath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const definitionIds = new Set<string>();
  for (const target of uniqueTargets.values()) {
    for (const row of target.edges) { const id = String(row.caller?.symbolId || ""); if (id) definitionIds.add(id); }
    for (const row of target.dispatchEdges) {
      const caller = String(row.caller?.symbolId || ""); const implementor = String(row.implementor?.symbolId || "");
      if (caller) definitionIds.add(caller); if (implementor) definitionIds.add(implementor);
    }
  }
  const definitions = definitionCoordinatesFromMergedStream(runRoot, definitionIds);

  const targetsByName = new Map<string, CallsV1BatchState[]>();
  for (const target of uniqueTargets.values()) if (target.calleeName) {
    const key = bareCalleeName(target.calleeName); const list = targetsByName.get(key) || []; list.push(target); targetsByName.set(key, list);
  }
  if (targetsByName.size) try {
    forEachNdjsonStreamed(abstainsPath, (row) => {
      const targets = targetsByName.get(bareCalleeName(row.calleeText)); if (!targets) return;
      const family = String(row.reason || row.callSite?.callKind || "unknown");
      for (const target of targets) {
        target.abstainTotal += 1; target.families[family] = (target.families[family] || 0) + 1;
        if (options.includeAbstainRows) target.abstainRows.push({ reason: family, file: String(row.callSite?.file || ""), line: Number(row.callSite?.startLine), callKind: String(row.callSite?.callKind || ""), calleeText: String(row.calleeText || "") });
      }
    });
  } catch (error) {
    throw new Error(`CALLS_ARTIFACT_READ_FAILED: ${abstainsPath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const results = new Map<string, Json>();
  for (const target of uniqueTargets.values()) {
    const directByCaller = new Map<string, Json[]>();
    for (const edge of target.edges) {
      const callerId = String(edge.caller?.symbolId || ""); const sites = directByCaller.get(callerId) || [];
      for (const cs of Array.isArray(edge.callSites) ? edge.callSites : []) {
        const site = { file: String(cs.file), line: Number(cs.startLine), callKind: String(cs.callKind || "") };
        if (!sites.some((existing) => existing.file === site.file && existing.line === site.line)) sites.push(site);
      }
      directByCaller.set(callerId, sites);
    }
    for (const sites of directByCaller.values()) sites.sort((a, b) => a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file));
    const callers: Json[] = []; const directSeen = new Set<string>();
    for (const edge of target.edges) for (const cs of Array.isArray(edge.callSites) ? edge.callSites : []) {
      const key = `${cs.file}:${cs.startLine}`; if (directSeen.has(key)) continue; directSeen.add(key);
      const callerId = String(edge.caller?.symbolId || ""); const definition = definitions.get(callerId) ?? null;
      callers.push({ callerDefFile: definition?.file ?? null, callerDefLine: definition?.line ?? null, callSites: directByCaller.get(callerId) || [],
        file: String(cs.file), line: Number(cs.startLine), callKind: String(cs.callKind || ""), callerSymbolId: callerId,
        callerName: String(edge.caller?.name || ""), callerFile: String(edge.caller?.file || ""), tier: String(edge.tier || "") });
    }
    callers.sort((a, b) => a.file === b.file ? Number(a.line) - Number(b.line) : String(a.file).localeCompare(String(b.file)));
    const definitionCallers = [...directByCaller.entries()].map(([callerId, callSites]) => {
      const edge = target.edges.find((candidate) => String(candidate.caller?.symbolId || "") === callerId)!;
      const definition = definitions.get(callerId) ?? null;
      return { callerDefFile: definition?.file ?? null, callerDefLine: definition?.line ?? null,
        callerName: String(edge.caller?.name || ""), callerSymbolId: callerId, callSites, confidence: String(edge.confidence || "proven_static") };
    }).sort((a, b) => String(a.callerDefFile || "").localeCompare(String(b.callerDefFile || "")) || Number(a.callerDefLine || 0) - Number(b.callerDefLine || 0) || a.callerSymbolId.localeCompare(b.callerSymbolId));

    const dispatchByCaller = new Map<string, Json[]>();
    for (const edge of target.dispatchEdges) {
      const callerId = String(edge.caller?.symbolId || ""); const sites = dispatchByCaller.get(callerId) || [];
      for (const cs of Array.isArray(edge.callSites) ? edge.callSites : []) {
        const site = { file: String(cs.file), line: Number(cs.startLine), callKind: String(cs.callKind || "") };
        if (!sites.some((existing) => existing.file === site.file && existing.line === site.line)) sites.push(site);
      }
      dispatchByCaller.set(callerId, sites);
    }
    for (const sites of dispatchByCaller.values()) sites.sort((a, b) => a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file));
    const dispatchCallers: Json[] = []; const dispatchSeen = new Set<string>();
    for (const edge of target.dispatchEdges) for (const cs of Array.isArray(edge.callSites) ? edge.callSites : []) {
      const key = `${cs.file}:${cs.startLine}:${edge.implementor?.symbolId || ""}:${edge.dispatchProjection || ""}`;
      if (dispatchSeen.has(key)) continue; dispatchSeen.add(key);
      const callerId = String(edge.caller?.symbolId || ""); const implementorId = String(edge.implementor?.symbolId || "");
      const callerDef = definitions.get(callerId) ?? null; const implementorDef = definitions.get(implementorId) ?? null;
      dispatchCallers.push({ implementorDefFile: implementorDef?.file ?? null, implementorDefLine: implementorDef?.line ?? null,
        callerDefFile: callerDef?.file ?? null, callerDefLine: callerDef?.line ?? null, callSites: dispatchByCaller.get(callerId) || [],
        file: String(cs.file), line: Number(cs.startLine), callKind: String(cs.callKind || ""), edgeKind: "dispatch_implements",
        dispatchProjection: String(edge.dispatchProjection || ""), callerSymbolId: callerId, callerName: String(edge.caller?.name || ""), callerFile: String(edge.caller?.file || ""),
        implementorSymbolId: implementorId, implementorName: String(edge.implementor?.name || ""), contractSymbolId: String(edge.contract?.symbolId || ""), runtimeTargetProven: false, tier: String(edge.tier || "") });
    }
    dispatchCallers.sort((a, b) => a.file === b.file ? Number(a.line) - Number(b.line) : String(a.file).localeCompare(String(b.file)));
    const dispatchDefinitionMap = new Map<string, Json>();
    for (const row of dispatchCallers) {
      const key = `${row.callerSymbolId}:${row.implementorSymbolId}:${row.dispatchProjection}`;
      const existing = dispatchDefinitionMap.get(key);
      if (existing) {
        for (const site of row.callSites || []) if (!existing.callSites.some((candidate: Json) => candidate.file === site.file && candidate.line === site.line)) existing.callSites.push(site);
      } else dispatchDefinitionMap.set(key, { implementorDefFile: row.implementorDefFile, implementorDefLine: row.implementorDefLine,
        callerDefFile: row.callerDefFile, callerDefLine: row.callerDefLine, callerName: row.callerName, callerSymbolId: row.callerSymbolId,
        implementorName: row.implementorName, implementorSymbolId: row.implementorSymbolId, contractSymbolId: row.contractSymbolId,
        callSites: [...(row.callSites || [])], confidence: "proven_static_implementation_membership", runtimeTargetProven: false,
        family: "dispatch_implements", dispatchProjection: row.dispatchProjection });
    }
    const dispatchDefinitions = [...dispatchDefinitionMap.values()].sort((a, b) => String(a.implementorDefFile || "").localeCompare(String(b.implementorDefFile || "")) || Number(a.implementorDefLine || 0) - Number(b.implementorDefLine || 0) || String(a.callerSymbolId).localeCompare(String(b.callerSymbolId)));
    target.abstainRows.sort((a, b) => a.file === b.file ? Number(a.line) - Number(b.line) || String(a.reason).localeCompare(String(b.reason)) : String(a.file).localeCompare(String(b.file)));
    results.set(target.symbolId, {
      callGraphComplete: false, canPresentAsCompleteGraph: false, referenceGraphAvailable: true,
      callGraphEdgeSource: "calls_v1_proven_postpass", source: "calls/v1/calls_edges.ndjson", symbolId: target.symbolId,
      calleeName: target.calleeName, provenCallerEdges: target.edges.length, total: callers.length, returned: Math.min(callers.length, limit),
      truncated: callers.length > limit, limit, callers: callers.slice(0, limit),
      ...(options.includeDefinitionRows ? { definitionCallers: { total: definitionCallers.length, returned: Math.min(definitionCallers.length, limit),
        truncated: definitionCallers.length > limit,
        callerFiles: [...new Set(definitionCallers.map((row) => String(row.callerDefFile || "")).filter(Boolean))].sort(),
        rows: definitionCallers.slice(0, limit) } } : {}),
      dispatchCallers: { enabled: includeDispatch, edgeKind: "dispatch_implements", source: "calls/v1/calls_dispatch_edges.ndjson",
        totalEdges: target.dispatchEdges.length, total: dispatchCallers.length, returned: Math.min(dispatchCallers.length, limit),
        truncated: dispatchCallers.length > limit, callers: dispatchCallers.slice(0, limit),
        ...(options.includeDefinitionRows ? { definitionRows: { total: dispatchDefinitions.length, returned: Math.min(dispatchDefinitions.length, limit),
          truncated: dispatchDefinitions.length > limit, rows: dispatchDefinitions.slice(0, limit) } } : {}),
        caveat: "Separate static dispatch-family evidence: implementation membership is proven; the runtime receiver target is not." },
      typedAbstains: { total: target.abstainTotal, families: target.families, ...(options.includeAbstainRows ? { rows: target.abstainRows } : {}),
        note: target.abstainTotal ? `${target.abstainTotal} unresolved call site(s) whose syntactic callee is '${bareCalleeName(target.calleeName)}' (matched by bare name) — the index could not prove these; verify them yourself.` : `no unresolved call site in this run root has the bare syntactic callee '${bareCalleeName(target.calleeName)}'` },
      externalCallersKnowable: false,
      externalCallersNote: "External callers are NOT knowable from repo-only static analysis; absence here is not proof of no external callers.", caveats: CAVEATS,
    });
  }
  return results;
}

/** Bounded-memory calls/v1 query: retain only rows for one exact callee symbol/name. */
export function whoCallsFromCallsV1Streamed(runRoot: string, symbolId: string, limit: number, calleeNameHint: string | null, includeDispatch = true): Json {
  return whoCallsManyFromCallsV1Streamed(runRoot, [{ symbolId, calleeNameHint }], limit, { includeDispatch }).get(symbolId)!;
}

/** Resolve only the requested symbol from merged symbol files, retaining no unrelated rows. */
export function resolveSymbolFromMergedStream(runRootInput: string, input: { symbolId?: string; filePath?: string; line?: number; column?: number }): { lookup: LookupResult; node: GraphNode | null } {
  const runRoot = resolveTarget(runRootInput);
  const candidates: GraphNode[] = [];
  const seen = new Set<string>();
  for (const stack of STACKS) {
    const mergedRoot = path.join(runRoot, `language-substrate/${stack}/merged/v1`);
    if (!hasCommittedMergedSymbols(mergedRoot)) continue;
    const symbolsPath = path.join(mergedRoot, "language_symbols.ndjson");
    try {
      forEachNdjsonStreamed(symbolsPath, (s) => {
        const id = String(s.symbolId ?? "");
        if (!id || seen.has(id)) return;
        seen.add(id);
        const file = String(s.path || "");
        if (input.symbolId ? id !== input.symbolId : file !== input.filePath) return;
        candidates.push({
          symbolId: id, name: s.symbolName ?? null, kind: s.symbolKind ?? null, file,
          range: asRange(s.sourceLocation), definitionRange: asRange(s.definitionLocation),
          stack, scipSymbol: s.scipSymbol ?? null, exported: s.exported ?? null, visibility: s.visibility ?? null,
          provenanceIds: [id], callable: isCallableScipSymbol(s.scipSymbol, s.symbolKind),
        });
      });
    } catch (error) {
      throw new Error(`SYMBOL_ARTIFACT_READ_FAILED: ${symbolsPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (input.symbolId) {
    const node = candidates[0] ?? null;
    return node ? { lookup: { ok: true, symbolId: node.symbolId }, node } : { lookup: { ok: false, reason: "not_found" }, node: null };
  }
  if (!input.filePath || !Number.isFinite(input.line)) return { lookup: { ok: false, reason: "not_found" }, node: null };
  const line = Number(input.line);
  const col = input.column != null && Number.isFinite(input.column) ? Number(input.column) : null;
  let covering = candidates.filter((n) => n.range && n.range.startLine <= line && n.range.endLine >= line);
  if (col != null) { const point = covering.filter((n) => rangeContainsPoint(n.range!, line, col)); if (point.length) covering = point; }
  const primary = covering.filter((n) => n.callable);
  if (primary.length) covering = primary;
  if (!covering.length) return { lookup: { ok: false, reason: "not_found" }, node: null };
  covering.sort((a, b) => rangeSize(a.range!) - rangeSize(b.range!));
  const best = covering[0]!;
  const ties = covering.filter((candidate) => rangeSize(candidate.range!) === rangeSize(best.range!));
  if (ties.length > 1) return { lookup: { ok: false, reason: "ambiguous", candidates: ties.map((candidate) => candidate.symbolId) }, node: null };
  return { lookup: { ok: true, symbolId: best.symbolId }, node: best };
}

export interface SymbolPointInput { filePath: string; line: number; column?: number }

/** Resolve many source points while streaming each merged symbol artifact exactly once. */
export function resolveSymbolsAtPointsFromMergedStream(
  runRootInput: string,
  inputs: SymbolPointInput[],
): Map<string, { lookup: LookupResult; node: GraphNode | null }> {
  const runRoot = resolveTarget(runRootInput);
  const keyOf = (input: SymbolPointInput): string => `${input.filePath}:${input.line}:${input.column ?? ""}`;
  const unique = new Map<string, { input: SymbolPointInput; candidates: GraphNode[] }>(); const byFile = new Map<string, Array<{ input: SymbolPointInput; candidates: GraphNode[] }>>();
  for (const raw of inputs) {
    const input = { ...raw, filePath: String(raw.filePath || "").replace(/\\/g, "/") };
    if (!input.filePath || !Number.isFinite(input.line)) continue; const key = keyOf(input); if (unique.has(key)) continue;
    const state = { input, candidates: [] as GraphNode[] }; unique.set(key, state); const list = byFile.get(input.filePath) || []; list.push(state); byFile.set(input.filePath, list);
  }
  const seen = new Set<string>();
  for (const stack of STACKS) {
    const mergedRoot = path.join(runRoot, `language-substrate/${stack}/merged/v1`); if (!hasCommittedMergedSymbols(mergedRoot)) continue;
    const symbolsPath = path.join(mergedRoot, "language_symbols.ndjson");
    try {
      forEachNdjsonStreamed(symbolsPath, (row) => {
        const symbolId = String(row.symbolId || ""); const file = String(row.path || ""); const points = byFile.get(file);
        if (!symbolId || seen.has(symbolId) || !points) return; seen.add(symbolId); const range = asRange(row.sourceLocation); if (!range) return;
        const node: GraphNode = { symbolId, name: row.symbolName ?? null, kind: row.symbolKind ?? null, file, range,
          definitionRange: asRange(row.definitionLocation), stack, scipSymbol: row.scipSymbol ?? null, exported: row.exported ?? null,
          visibility: row.visibility ?? null, provenanceIds: [symbolId], callable: isCallableScipSymbol(row.scipSymbol, row.symbolKind) };
        for (const point of points) {
          if (range.startLine > point.input.line || range.endLine < point.input.line) continue;
          if (point.input.column != null && !rangeContainsPoint(range, point.input.line, point.input.column)) continue;
          point.candidates.push(node);
        }
      });
    } catch (error) {
      throw new Error(`SYMBOL_ARTIFACT_READ_FAILED: ${symbolsPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const result = new Map<string, { lookup: LookupResult; node: GraphNode | null }>();
  for (const [key, state] of unique) {
    let candidates = state.candidates; const callable = candidates.filter((node) => node.callable); if (callable.length) candidates = callable;
    if (!candidates.length) { result.set(key, { lookup: { ok: false, reason: "not_found" }, node: null }); continue; }
    candidates.sort((a, b) => rangeSize(a.range!) - rangeSize(b.range!)); const best = candidates[0]!;
    const ties = candidates.filter((candidate) => rangeSize(candidate.range!) === rangeSize(best.range!));
    result.set(key, ties.length > 1 ? { lookup: { ok: false, reason: "ambiguous", candidates: ties.map((candidate) => candidate.symbolId) }, node: null }
      : { lookup: { ok: true, symbolId: best.symbolId }, node: best });
  }
  return result;
}

/**
 * Exact-name collision census for already-resolved targets. Each merged symbol artifact is
 * streamed once for the whole target set; no fuzzy matching or repository-specific filtering is
 * permitted. The selected definition is excluded by stable symbol id.
 */
export function sameNameDefinitionsForTargetsFromMergedStream(
  runRootInput: string,
  targets: Array<{ symbolId: string; name: string | null }>,
  cap = 50,
): Map<string, SameNameDefinitionCensus> {
  const runRoot = resolveTarget(runRootInput);
  const boundedCap = Math.max(1, Math.min(500, Math.trunc(Number(cap) || 50)));
  const targetsByName = new Map<string, Array<{ symbolId: string; rows: SameNameDefinitionRow[]; seen: Set<string> }>>();
  for (const target of targets) {
    const symbolId = String(target.symbolId || ""); const name = String(target.name || "");
    if (!symbolId || !name) continue;
    const list = targetsByName.get(name) || [];
    list.push({ symbolId, rows: [], seen: new Set<string>() }); targetsByName.set(name, list);
  }
  for (const stack of STACKS) {
    const mergedRoot = path.join(runRoot, `language-substrate/${stack}/merged/v1`);
    if (!hasCommittedMergedSymbols(mergedRoot)) continue;
    const symbolsPath = path.join(mergedRoot, "language_symbols.ndjson");
    try {
      forEachNdjsonStreamed(symbolsPath, (row) => {
        const candidates = targetsByName.get(String(row.symbolName || "")); if (!candidates) return;
        const symbolId = String(row.symbolId || ""); if (!symbolId) return;
        const location = asRange(row.definitionLocation) ?? asRange(row.sourceLocation);
        for (const target of candidates) {
          if (symbolId === target.symbolId || target.seen.has(symbolId)) continue;
          target.seen.add(symbolId); target.rows.push({ file: String(row.path || ""), line: location?.startLine ?? null,
            kind: row.symbolKind == null ? null : String(row.symbolKind), stack, symbolId });
        }
      });
    } catch (error) {
      throw new Error(`SYMBOL_ARTIFACT_READ_FAILED: ${symbolsPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const result = new Map<string, SameNameDefinitionCensus>();
  for (const targetsForName of targetsByName.values()) for (const target of targetsForName) {
    target.rows.sort((a, b) => a.file.localeCompare(b.file) || Number(a.line || 0) - Number(b.line || 0)
      || String(a.kind || "").localeCompare(String(b.kind || "")) || a.symbolId.localeCompare(b.symbolId));
    result.set(target.symbolId, { count: target.rows.length, returned: Math.min(target.rows.length, boundedCap),
      truncated: target.rows.length > boundedCap, beyond: Math.max(0, target.rows.length - boundedCap), rows: target.rows.slice(0, boundedCap) });
  }
  return result;
}

export function references(graph: SymbolGraph, input: any): Json {
  const r = resolveSymbol(graph, input);
  if (!r.ok) return { callGraphComplete: false, canPresentAsCompleteGraph: false, ...sourceMeta(graph), found: false, lookup: r, caveats: CAVEATS };
  const limit = clampLimit(input.limit, 25, 200);
  // The REFERENCE surface (scip references), SEPARATE from call edges. Exact resolved-target only:
  // a reference counts iff its resolved targetSymbolId === requested symbol id. Never name matching;
  // imports/type-refs/bare-mentions may be references but are never call edges.
  const resolved = graph.referenceEdges.filter((e) => e.state === "resolved" && e.targetSymbolId === r.symbolId);
  return {
    callGraphComplete: false, canPresentAsCompleteGraph: false, ...sourceMeta(graph), symbolId: r.symbolId,
    surface: "references", matching: "exact_resolved_target_symbol_id_only", isCallEdges: false,
    total: resolved.length, returned: Math.min(resolved.length, limit), truncated: resolved.length > limit, limit,
    references: resolved.slice(0, limit).map(refView),
    caveats: [...CAVEATS, "References are resolved-target-symbol-id matches only and are a SEPARATE surface from call edges."],
  };
}

export function reachability(graph: SymbolGraph, input: any): Json {
  const r = resolveSymbol(graph, input);
  if (!r.ok) return { callGraphComplete: false, found: false, lookup: r, caveats: CAVEATS };
  const direction = (["callers", "callees", "both"].includes(input.direction) ? input.direction : null);
  if (!direction) throw new Error("reachability requires direction: 'callers' | 'callees' | 'both'");
  const maxDepth = 4;
  const depth = Math.max(1, Math.min(Number(input.depth ?? 1), maxDepth)); // default 1
  const nodeCap = clampLimit(input.limit, 50, 500);
  const seen = new Map<string, number>(); seen.set(r.symbolId, 0);
  let frontier = [r.symbolId];
  let unresolvedSeen = 0, externalSeen = 0, truncated = false;
  for (let d = 1; d <= depth && !truncated; d++) {
    const next: string[] = [];
    for (const sym of frontier) {
      const outs = direction === "callers" ? (graph.edgesByCallee.get(sym) || []) : direction === "callees" ? (graph.edgesByCaller.get(sym) || []) : [...(graph.edgesByCaller.get(sym) || []), ...(graph.edgesByCallee.get(sym) || [])];
      for (const e of outs) {
        if (e.state === "unresolved") { unresolvedSeen++; continue; }
        if (e.state === "resolved_external") { externalSeen++; continue; }
        const nbr = direction === "callers" ? e.callerSymbolId : e.calleeSymbolId;
        if (!nbr || !e.callLike) continue;
        if (!seen.has(nbr)) {
          if (seen.size >= nodeCap) { truncated = true; break; }
          seen.set(nbr, d); next.push(nbr);
        }
      }
      if (truncated) break;
    }
    frontier = next;
  }
  // Rank by hop distance first, then symbolId.
  const reached = [...seen.entries()].filter(([s]) => s !== r.symbolId).sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
  return {
    callGraphComplete: false, canPresentAsCompleteGraph: false, ...sourceMeta(graph), symbolId: r.symbolId, direction, depth, maxDepth, nodeCap,
    total: reached.length, returned: Math.min(reached.length, nodeCap), truncated,
    unresolvedEdgesEncountered: unresolvedSeen, externalEdgesEncountered: externalSeen,
    reached: reached.slice(0, nodeCap).map(([symbolId, hop]) => ({ symbolId, hop, name: graph.nodes.get(symbolId)?.name ?? null, file: graph.nodes.get(symbolId)?.file ?? null })),
    note: "Bounded, static, partial reachability — NOT full impact analysis. External/unresolved edges are counted, not traversed.",
    caveats: CAVEATS,
  };
}

function clampLimit(v: any, def: number, max: number): number { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(n, max) : def; }
function rankEdges(edges: GraphEdge[]): GraphEdge[] {
  const order: Record<EdgeState, number> = { resolved_internal: 0, resolved_external: 1, unresolved: 2 };
  return [...edges].sort((a, b) => order[a.state] - order[b.state] || (a.callsiteRange?.startLine ?? 0) - (b.callsiteRange?.startLine ?? 0));
}

export function graphSummary(graph: SymbolGraph): Json {
  return { callGraphComplete: false, canPresentAsCompleteGraph: false, ...sourceMeta(graph), runRoot: path.relative(ROOT, graph.runRoot).replace(/\\/g, "/"), stacks: graph.stacksLoaded, ...graph.counts, fileLevelCoarseEdges: graph.fileLevelCoarseEdges.length, caveats: CAVEATS };
}

// ---- CLI ----
// UX-FIX-WAVE-V0 / FIX 2. Every exit here is TYPED. The pre-fix code resolved a missing --run to
// `path.join(process.cwd(), "")`, built an empty graph from it, and printed `found:false, callEdgesTotal:0`
// — indistinguishable from a proven "nothing calls this". Four causes now have four distinct answers,
// each carrying a next action rendered by the command emitter.
const CALL_GRAPH_VERBS = ["summary", "definition", "who-calls", "who-implements", "what-it-calls", "references", "reachability"] as const;
const NEEDS_TARGET = new Set(["definition", "who-calls", "what-it-calls", "references", "reachability"]);

function verbHelp(verb: string): string {
  const common = [
    `  --run <runRoot>    the scan output dir. OPTIONAL: with one scanned run root in this repo it is`,
    `                     resolved automatically and named in the answer (runRootResolution).`,
    `  --file <f> --line <n>   locate the symbol by definition site (or --symbol <symbolId>)`,
    `  --limit <n>        cap returned rows`,
  ];
  const perVerb: Record<string, string[]> = {
    "who-calls": [`${cmds.whoCalls({ file: "<file>", line: "<line>" })}`, "  proven callers of the definition at <file>:<line>."],
    "who-implements": ["akasha who-implements --trait <Trait>", "  proven implementors of <Trait>, with file:line and lineProvenance per row.", "  an unknown trait name returns NO_MATCH with candidates, never an empty list."],
    "references": [`${cmds.summary("<runRoot>").replace("summary", "references")}`, "  reference occurrences (not only calls)."],
    "what-it-calls": [`  what the definition at <file>:<line> calls.`],
    "reachability": [`  bounded transitive callers/callees: --direction callers|callees|both --depth <1-4>.`],
    "summary": [`${cmds.summary("<runRoot>")}`, "  graph counts + tier provenance for a run root."],
    "definition": [`  resolve a definition to its symbolId + range.`],
  };
  return [`akasha ${verb} — verified code topology.`, "", ...(perVerb[verb] ?? []), "", ...(NEEDS_TARGET.has(verb) ? common : [common[0], common[1]])].join("\n");
}

function typedExit(payload: Json, code: number): void {
  console.log(JSON.stringify({ callGraphComplete: false, canPresentAsCompleteGraph: false, ...payload, caveats: CAVEATS }, null, 2));
  if (code !== 0) process.exitCode = code;
}

export function cli(): void {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const cmd = argv[0];
  const arg = (n: string): string | undefined => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };

  if (!cmd || !(CALL_GRAPH_VERBS as readonly string[]).includes(cmd)) {
    return typedExit({
      status: "UNKNOWN_VERB", found: false, verb: cmd ?? null,
      explanation: `Not an akasha topology verb: ${cmd ?? "(none)"}.`,
      knownVerbs: [...CALL_GRAPH_VERBS],
      nextAction: nextActionFrom(remediation({ description: `Use one of: ${CALL_GRAPH_VERBS.join(", ")}.`, commands: [cmds.whoCalls({ file: "<file>", line: "<line>" })] }), ""),
    }, 2);
  }
  // Per-verb help: asking for help must never look like an empty answer (the pre-fix
  // `who-calls --help` printed found:false with 0 edges — a fabricated negative).
  if (argv.includes("--help") || argv.includes("-h")) { console.log(verbHelp(cmd)); return; }

  const input: any = { symbolId: arg("--symbol"), filePath: arg("--file"), line: arg("--line") ? Number(arg("--line")) : undefined, column: arg("--col") ? Number(arg("--col")) : undefined, limit: arg("--limit") ? Number(arg("--limit")) : undefined, direction: arg("--direction"), depth: arg("--depth") ? Number(arg("--depth")) : undefined, includeDispatch: !argv.includes("--no-dispatch") };

  if (NEEDS_TARGET.has(cmd) && !input.symbolId && !(input.filePath && Number.isFinite(input.line))) {
    return typedExit({
      status: "MISSING_TARGET", found: false,
      explanation: `${cmd} needs a target: --file <f> --line <n> (the definition site) or --symbol <symbolId>.`,
      nextAction: nextActionFrom(remediation({ description: `Supply the definition site.`, commands: [cmds.whoCalls({ file: "<file>", line: "<line>" })] }), ""),
    }, 2);
  }

  const resolution = resolveRunRoot({ explicit: arg("--run") ?? null, cwd: ROOT });
  if (resolution.status !== "OK") {
    return typedExit({
      status: resolution.status, found: false,
      explanation: resolution.explanation,
      runRootCandidates: resolution.candidates,
      remediation: resolution.remediation,
      nextAction: resolution.nextAction,
    }, 3);
  }
  const runRoot = resolution.runRoot;
  const manifestDiagnosis = diagnoseRepoScanManifest(runRoot);
  const runRootResolution = {
    runRoot,
    resolvedFrom: resolution.resolvedFrom,
    note: resolution.note,
    manifestDiagnosis,
  };
  const info = inspectRunRoot(runRoot);

  // IMPLEMENTS is served from the language substrate, not from calls/v1, so it is answered before the
  // CALLS-tier gate below: a run root with no proven CALLS layer can still have proven implements.
  if (cmd === "who-implements") {
    const trait = arg("--trait");
    if (!trait) {
      return typedExit({
        status: "MISSING_TARGET", found: false, runRootResolution,
        explanation: "who-implements needs a trait: --trait <Trait>.",
        nextAction: "Re-run with --trait <Trait>.",
      }, 2);
    }
    const res = buildWhoImplementsOperation({ runRoot, trait, limit: input.limit ?? 500 });
    console.log(JSON.stringify({ ...res.pack, citable: manifestDiagnosis.citable, citationReason: manifestDiagnosis.message, runRootResolution }, null, 2));
    if (res.exitCode !== 0) process.exitCode = res.exitCode;
    return;
  }

  // A CALLS question against a run root with no proven CALLS layer is a TIER GAP, never "no callers".
  if (!info.ready && (cmd === "who-calls" || cmd === "what-it-calls" || cmd === "reachability")) {
    const rem = remediation({
      description: "This run root has no proven CALLS layer, so caller/callee questions cannot be answered from proven edges.",
      instructions: ["The scan reached a tier that emits no CALLS edges (lexical/DEGRADED). Nothing may be concluded about callers from this state."],
      commands: [cmds.agentScan(".", { network: true }), cmds.scanStatus()],
    });
    return typedExit({
      status: "RUN_ROOT_DEGRADED", found: false, runRootResolution,
      explanation: `${runRoot} has no non-empty calls/v1/calls_edges.ndjson (${info.degradedReason}).`,
      remediation: rem, nextAction: nextActionFrom(rem, ""),
    }, 3);
  }

  let out: Json;
  // calls/v1 who-calls needs one exact target, not a retained copy of every merged reference/call row.
  // Resolve that target and filter its CALLS rows in bounded memory; all other commands keep the full graph.
  if (cmd === "who-calls" && info.ready) {
    const resolved = resolveSymbolFromMergedStream(runRoot, input);
    if (!resolved.lookup.ok) {
      const rem = remediation({
        description: "No definition was found at that location, so there is nothing to ask about — this is NOT a statement that the symbol has no callers.",
        instructions: ["Point --file/--line at the definition line of a function or method (not a call site, import, or blank line)."],
        commands: [cmds.summary(runRoot)],
      });
      return typedExit({
        status: resolved.lookup.reason === "ambiguous" ? "TARGET_AMBIGUOUS" : "SYMBOL_NOT_FOUND_AT_LOCATION",
        callGraphEdgeSource: "calls_v1_proven_postpass", source: "calls/v1/calls_edges.ndjson",
        referenceGraphAvailable: true, found: false, lookup: resolved.lookup, runRootResolution,
        explanation: `No definition covers ${input.filePath ?? input.symbolId}:${input.line ?? ""} in this run root; the CALLS layer itself is present and non-empty (${info.callsBytes} bytes).`,
        remediation: rem, nextAction: nextActionFrom(rem, ""),
      }, 0);
    }
    const answer = whoCallsFromCallsV1Streamed(runRoot, resolved.lookup.symbolId, clampLimit(input.limit, 25, 5000), resolved.node?.name ?? null, input.includeDispatch) as any;
    const total = Number(answer?.total ?? answer?.provenCallerEdges ?? 0);
    out = {
      ...answer,
      citable: manifestDiagnosis.citable,
      citationReason: manifestDiagnosis.message,
      runRootResolution,
      // A resolved target with zero proven callers is a REAL negative — and it says so in its own words.
      status: total > 0 ? "OK" : "NO_EDGES_FOR_SYMBOL",
      ...(total > 0 ? {} : {
        explanation: "The target resolved and the proven CALLS layer was searched; no proven caller edge names it. Unknown-but-unresolved call sites are counted separately and are NOT absence.",
        nextAction: nextActionFrom(remediation({ description: "Treat as 'no PROVEN caller found', not 'no caller exists'.", commands: [cmds.summary(runRoot)] }), ""),
      }),
    };
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  const g = buildSymbolGraph(runRoot);
  switch (cmd) {
    case "summary": out = graphSummary(g); break;
    case "definition": out = symbolDefinition(g, input); break;
    case "what-it-calls": out = whatItCalls(g, input); break;
    case "who-calls": out = whoCalls(g, input); break;
    case "references": out = references(g, input); break;
    case "reachability": out = reachability(g, input); break;
    default: out = { status: "UNKNOWN_VERB", error: `usage: ${CALL_GRAPH_VERBS.join("|")} --run <runRoot> [--symbol|--file --line --col]` };
  }
  console.log(JSON.stringify({ ...(out as any), citable: manifestDiagnosis.citable, citationReason: manifestDiagnosis.message, runRootResolution }, null, 2));
}
const invokedDirect = (() => { try { return Boolean(process.argv[1] && /akasha-call-graph-v0.(ts|cjs|mjs)$/.test(process.argv[1])); } catch { return false; } })();
if (invokedDirect) cli();
