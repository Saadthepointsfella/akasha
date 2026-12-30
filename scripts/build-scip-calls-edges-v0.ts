// Akasha SCIP Calls Serving v0 — build verified function→function CALLS edges.
//
// Deterministic post-pass over EXISTING substrate (no scan, no new extraction). For each language's
// merged substrate:
//   - call-ness comes ONLY from substrate CALL rows (ts-morph CallExpression/NewExpression, Python
//     ast.Call, Rust lexical call observation) — never from language_references directly.
//   - the callee is the resolved definition: a call row's resolvedCalleeSymbolId (Python) OR a RESOLVED
//     language_reference at the callee occurrence span (TS/Rust). No name matching.
//   - the caller is the INNERMOST proven callable containing the call-site span (named or anonymous,
//     reusing the function-grain containment join over body-expanded merged/base symbols).
// A proven edge requires: proven invocation + resolved callable callee + resolved caller. Everything
// else (dynamic dispatch, external/unindexed callee, unresolved reference, caller-less call site) becomes
// a TYPED ABSTAIN — never a fabricated concrete edge. CALLS is additive: it reads, but never writes,
// DATA rays / ACCESS edges / data_ray_code_contexts.
//
//   pnpm akasha:calls:build:v0 -- --target <runRoot>
//   pnpm akasha:calls:build:v0 -- --repo-id <id>

import fs from "node:fs";
import path from "node:path";
import { joinRayToEnclosingSymbol, normalizeSymbolCategory, type NeutralSymbol } from "./lib/data-ray-enclosing-symbol-join-v0";
import { callKindToRole, isCallsCandidateRole, classifyAbstainReason, type CallSiteRole } from "./lib/scip-callsite-classifier-v0";
import { createAtomicNdjsonSink, forEachNdjsonStreamed, writeNdjsonStreamed, readNdjsonStreamed } from "./lib/ndjson-stream-writer-v0";

// Append every element of `source` to `target` WITHOUT spread-into-arguments or apply: at behemoth scale
// (hundreds of thousands of abstains) spreading an array as function arguments exceeds the JS engine
// argument/call-stack limit -> `RangeError: Maximum call stack size exceeded`. A bounded loop has no such
// ceiling, preserves order, and is safe for empty/small/huge sources.
function appendManyBounded<T>(target: T[], source: readonly T[]): void {
  for (let i = 0; i < source.length; i += 1) target.push(source[i]!);
}

type Json = Record<string, any>;
const ROOT = process.cwd();

// Stream-read NDJSON line-by-line: a large consumer file (sympy language_calls is well past the V8
// ~512MB single-string ceiling) cannot be read with a whole-file readFileSync("utf8"). readNdjsonStreamed
// reads incrementally and never builds the whole-file string.
function readNd(fp: string): Json[] { if (!fs.existsSync(fp)) return []; return readNdjsonStreamed(fp); }
function readJson(fp: string): Json | null { if (!fs.existsSync(fp)) return null; try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return null; } }
// Streamed NDJSON write (no whole-output `rows.map(JSON.stringify).join("\n")` single string — which would
// hit V8's ~536MB max-string ceiling on a behemoth's CALLS abstains). Byte-identical to the legacy writer:
// non-empty -> `JSON.stringify(row)\n` per row; empty -> 0-byte file.
function writeNd(fp: string, rows: Json[]): void { writeNdjsonStreamed(fp, rows); }
function writeJson(fp: string, v: unknown): void { fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, `${JSON.stringify(v, null, 2)}\n`, "utf8"); }
function normPath(p: string): string { return String(p || "").replace(/\\/g, "/").replace(/^\.\//, ""); }

function resolveRunRoot(argv: string[]): { runRoot: string; repoId: string } {
  const get = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const target = get("--target");
  if (target) return { runRoot: path.isAbsolute(target) ? target : path.join(ROOT, target), repoId: path.basename(target) || "repo" };
  const repoId = get("--repo-id");
  const currentPath = repoId ? path.join(ROOT, "topology/dogfood/repos", repoId, "current.json") : "";
  if (!currentPath) throw new Error("Provide --target <runRoot> or --repo-id <id>");
  const current = readJson(currentPath);
  if (!current?.paths?.runRoot) throw new Error(`Could not resolve runRoot from ${currentPath}`);
  return { runRoot: path.isAbsolute(current.paths.runRoot) ? current.paths.runRoot : path.join(ROOT, current.paths.runRoot), repoId: String(current.repoId || repoId || "repo") };
}

const CALLABLE_TARGET = (kind: string): boolean => normalizeSymbolCategory(kind) === "callable";

interface CalleeRef { calleeSymbolId: string | null; resolutionState: string; }
interface LanguageCallsEmitters {
  proven(row: Json): void;
  abstain(row: Json): void;
  dispatch(row: Json): void;
  dispatchAbstain(row: Json): void;
  entry?(row: Json): void;
}

// The package a SCIP symbol belongs to: `scip-typescript npm <package> <version> <descriptors>`.
// Methods the repo reaches through their trait or interface: a decorator on one wraps it, it is not a way in.
// TypeScript: the projected implementor of a proven call to the contract. Rust: rust-analyzer names an impl
// method `impl#[Type][Trait]m().` with no target symbol, so it is reached when a proven call targets `Trait#m().`.
// A method in a macro-built impl (#[async_trait]) has no SCIP symbol; the syntax pass records its impl's trait
// (`implTrait`), matched against these `Trait#method` keys.
export function calledContractKeys(symbolsById: Map<string, Json>, directEdges: Json[]): Set<string> {
  const keys = new Set<string>();
  for (const e of directEdges) { const m = /([A-Za-z_]\w*)#([A-Za-z_]\w*)\(\)\.$/.exec(String(symbolsById.get(String(e.callee?.symbolId))?.scipSymbol || "")); if (m) keys.add(`${m[1]}#${m[2]}`); }
  return keys;
}
export function traitReachedSymbols(symbolsById: Map<string, Json>, directEdges: Json[], dispatch: Json[], calledContracts = calledContractKeys(symbolsById, directEdges)): Set<string> {
  const reached = new Set<string>();
  for (const d of dispatch) if (d.dispatchProjection === "contract_to_implementor_candidate") reached.add(String(d.callee.symbolId));
  if (calledContracts.size) for (const [id, s] of symbolsById) {
    const m = /impl#\[[^\]]*\]\[`?([A-Za-z_]\w*)[^\]]*\]([A-Za-z_]\w*)\(\)\.$/.exec(String(s.scipSymbol || ""));
    if (m && calledContracts.has(`${m[1]}#${m[2]}`)) reached.add(id);
  }
  return reached;
}

export function scipPackage(scipSymbol: string): string | null {
  const parts = String(scipSymbol || "").split(" ");
  if (parts.length < 5 || parts[0] === "local") return null;
  return parts[2] && parts[2] !== "." ? parts[2] : null;
}

// Callable-scope attribution v0. Named and anonymous scopes participate in one containment set;
// the smallest proven source span wins. The old named-only result is retained separately as legacy
// top-level evidence. A genuine smallest-span tie remains an honest abstain.
/** Tiers whose references a compiler-grade indexer resolved. Every other tier is a parser or a text search. */
const SEMANTIC_TIERS = new Set(["scip_typescript", "scip_python", "scip_rust", "rust_semantic_scip", "rust_semantic_rust_analyzer"]);
/** An edge is proven_static only on a semantic tier; a syntax-tier edge says so in its confidence. */
export function edgeConfidenceForTier(tier: string): "proven_static" | "syntax_inferred" {
  return SEMANTIC_TIERS.has(tier) ? "proven_static" : "syntax_inferred";
}

export interface CallerResolution { symbol: NeutralSymbol | null; enclosingTopLevelSymbol: NeutralSymbol | null; anonymous: boolean; tier: "named" | "anonymous" | "none"; failReason: string | null; }
export function resolveCaller(span: { startLine: number; startColumn: number | null }, named: NeutralSymbol[], supplemental: NeutralSymbol[]): CallerResolution {
  // The old named-only result remains evidence on the edge, but no longer outranks a smaller nested
  // callable. One neutral containment join selects the nearest callable across both sets.
  const legacyNamed = joinRayToEnclosingSymbol(span, named.filter((symbol) => !symbol.anonymous));
  const nearest = joinRayToEnclosingSymbol(span, [...named, ...supplemental]);
  if (nearest.joined) {
    const symbol = nearest.symbol!;
    return {
      symbol,
      enclosingTopLevelSymbol: legacyNamed.joined ? legacyNamed.symbol : symbol,
      anonymous: Boolean(symbol.anonymous),
      tier: symbol.anonymous ? "anonymous" : "named",
      failReason: null,
    };
  }
  return { symbol: null, enclosingTopLevelSymbol: legacyNamed.joined ? legacyNamed.symbol : null, anonymous: false, tier: "none", failReason: nearest.reason };
}

// Map a failed two-tier resolution to an internal caller-gap subreason (Step 5 honesty split). The
// EXTERNAL abstain reason stays `caller_context_gap` for consumer compatibility; this is additive detail.
function callerGapSubreason(res: CallerResolution): string {
  if (res.failReason === "ambiguous_enclosing_symbol") return "ambiguous_callable_container";
  if (res.failReason === "no_callable_symbol_container") return "non_callable_container_only";
  if (res.failReason === "unresolved_symbol_only") return "external_container_only";
  // scip_symbol_range_no_container / span_missing / null → genuinely no callable scope encloses the call
  return "top_level_or_module_scope";
}

// Build the CALLS layer for one language merged substrate. Returns proven edges + abstains + counters.
export function buildLanguageCalls(langRoot: string, lang: string, emitters?: LanguageCallsEmitters): {
  proven: Json[]; abstains: Json[]; dispatch: Json[]; dispatchAbstains: Json[];
  counters: Record<string, number>;
} {
  // Consumer view: prefer merged/v1; fall back to scip-overlay/v1 when the merged consumer is absent
  // (large-repo partial-merged delivery — the Pass-1 contract may be skipped at scale, but the enriched
  // overlay carries the same consumer language_* files). The fallback is recorded in the counters/source.
  const mergedDir = path.join(langRoot, "merged", "v1");
  const overlayDir = path.join(langRoot, "scip-overlay", "v1");
  const baseDir = path.join(langRoot, "base", "v1");
  const consumerDir = fs.existsSync(path.join(mergedDir, "language_symbols.ndjson")) ? mergedDir
    : (fs.existsSync(path.join(overlayDir, "language_symbols.ndjson")) ? overlayDir : mergedDir);
  const usedOverlayFallback = consumerDir === overlayDir;
  // The base tier can observe call syntax in files outside every accepted semantic config. Record
  // that boundary explicitly so these rows never disappear into a generic unresolved-reference zero.
  const semanticIndexedFiles = new Set<string>();
  const semanticFilesPath = path.join(consumerDir, "language_files.ndjson");
  if (fs.existsSync(semanticFilesPath)) forEachNdjsonStreamed(semanticFilesPath, (row) => {
    const file = normPath(row.path || row.filePath || "");
    if (file) semanticIndexedFiles.add(file);
  });
  const relationshipPath = fs.existsSync(path.join(consumerDir, "language_relationships.ndjson"))
    ? path.join(consumerDir, "language_relationships.ndjson") : path.join(overlayDir, "language_relationships.ndjson");
  const relationships = readNd(relationshipPath);
  // calls: prefer the consumer view (Python carries resolved callee there); fall back to base (TS overlay
  // calls are empty; TS/Rust call-ness lives in the base/lexical substrate).
  let callsPath = path.join(consumerDir, "language_calls.ndjson");
  if (!fs.existsSync(callsPath) || fs.statSync(callsPath).size === 0) callsPath = path.join(baseDir, "language_calls.ndjson");
  // Sentinel fallback: absent/blocked/unknown/"" fall through (semantic → syntax → substrate → "unknown").
  const _tierSentinels = new Set(["absent", "blocked", "unknown", ""]);
  const _mss = readJson(path.join(consumerDir, "merged_substrate_summary.json"));
  const _lss = readJson(path.join(consumerDir, "language_substrate_summary.json")) ?? readJson(path.join(baseDir, "language_substrate_summary.json"));
  const _sem = String(_mss?.semanticEvidenceTier ?? "");
  const _syn = String(_mss?.syntaxEvidenceTier ?? "");
  const _sub = String(_lss?.substrateEvidenceTier ?? "");
  const tier = !_tierSentinels.has(_sem) ? _sem : !_tierSentinels.has(_syn) ? _syn : !_tierSentinels.has(_sub) ? _sub : "unknown";
  // Files the semantic indexer skipped (Pyright crashed on them) keep syntax-tier rows: their edges say so.
  const semanticSkippedFiles = new Set<string>(((readJson(path.join(overlayDir, "python-scip-index-report.v0.json"))?.skippedFiles ?? []) as Array<{ file: string }>).map((row) => normPath(row.file)));
  const tierForCaller = (file: string): string => semanticSkippedFiles.has(normPath(file)) && !_tierSentinels.has(_syn) ? _syn : tier;

  // index symbols by id and by file (for caller containment), with body-expanded ranges.
  const symbolsById = new Map<string, Json>();
  const symbolsByFile = new Map<string, NeutralSymbol[]>();
  // Packages that define symbols in this index are the repo's own (workspace packages), never "outside".
  const repoPackages = new Set<string>();
  forEachNdjsonStreamed(path.join(consumerDir, "language_symbols.ndjson"), (s) => {
    const ownPackage = s.scipSymbol ? scipPackage(String(s.scipSymbol)) : null;
    if (ownPackage) repoPackages.add(ownPackage);
    const id = String(s.symbolId || "");
    const file = normPath(s.path || s.filePath || "");
    const range = s.sourceLocation || s.range;
    if (id) symbolsById.set(id, { symbolId: id, symbolName: String(s.symbolName || s.name || ""), symbolKind: String(s.symbolKind || s.kind || "unknown"), path: file, ...(s.scipSymbol ? { scipSymbol: String(s.scipSymbol) } : {}) });
    if (!file || !range || !Number.isFinite(Number(range.startLine))) return;
    const ns: NeutralSymbol = {
      symbolId: id, file,
      range: { startLine: Number(range.startLine), startColumn: range.startColumn ?? null, endLine: range.endLine ?? null, endColumn: range.endColumn ?? null },
      category: normalizeSymbolCategory(s.symbolKind || s.kind),
      kind: String(s.symbolKind || s.kind || "unknown"), name: String(s.symbolName || s.name || ""),
      external: /(^|\/)(node_modules|\.venv|venv|vendor)\//.test(file),
      anonymous: Boolean(s.anonymous),
    };
    if (id) (symbolsByFile.get(file) || symbolsByFile.set(file, []).get(file)!).push(ns);
  });

  // Callable-scope supplement: source-backed callable containers that are NOT in the shared consumer
  // symbol file are loaded here and participate in the same nearest-span containment join:
  //   - TS base: anonymous arrow/function-expression callbacks (IIFEs / JSX handlers), `anonymous:true`.
  //   - Python base (Anonymous Callable Scope Extraction v0): lambda containers — `lambda_callback` /
  //     `lambda_returned` / `anonymous_function` are `anonymous:true`; `lambda_assigned` carries its
  //     binding name (`anonymous:false`) and is resolved by that name.
  // New base producers use callableScope across all stacks; legacy anonymous/lambda shapes remain readable.
  const isLambdaShape = (s: Json): boolean => typeof s.callableShape === "string" && s.callableShape.startsWith("lambda");
  const supplementalByFile = new Map<string, NeutralSymbol[]>();
  let anonContainerCount = 0;
  forEachNdjsonStreamed(path.join(baseDir, "language_symbols.ndjson"), (s) => {
    if (s.callableScope !== true && !s.anonymous && !isLambdaShape(s) && s.callableShape !== "anonymous_function") return;
    const file = normPath(s.path || s.filePath || "");
    const range = s.sourceLocation || s.range;
    if (!file || !range || !Number.isFinite(Number(range.startLine))) return;
    if (normalizeSymbolCategory(s.symbolKind || s.kind) !== "callable") return; // never promote a non-function shape
    const anonymous = Boolean(s.anonymous);
    const ctx = s.anonymousContext ? String(s.anonymousContext) : "";
    const realName = String(s.symbolName || s.name || "");
    const existing = symbolsByFile.get(file) || [];
    const sameRange = (x: NeutralSymbol): boolean => Number(x.range.startLine) === Number(range.startLine)
      && Number(x.range.startColumn ?? -1) === Number(range.startColumn ?? -1)
      && Number(x.range.endLine ?? -1) === Number(range.endLine ?? -1)
      && Number(x.range.endColumn ?? -1) === Number(range.endColumn ?? -1);
    const sourceId = String(s.symbolId || "");
    const alreadyRepresented = existing.some((x) => (sourceId && x.symbolId === sourceId)
      || (anonymous ? sameRange(x) : (x.name === realName
        && Number(x.range.startLine) <= Number(range.startLine) && Number(x.range.endLine) >= Number(range.startLine))));
    if (alreadyRepresented) return;
    anonContainerCount += anonymous ? 1 : 0;
    (supplementalByFile.get(file) || supplementalByFile.set(file, []).get(file)!).push({
      symbolId: String(s.symbolId || ""), file,
      range: { startLine: Number(range.startLine), startColumn: range.startColumn ?? null, endLine: range.endLine ?? null, endColumn: range.endColumn ?? null },
      category: "callable", kind: String(s.symbolKind || "arrow_function"),
      // Named binding (lambda_assigned) -> its real name; anonymous -> synthesized <anonymous[:ctx]>.
      name: realName || (ctx ? `<anonymous:${ctx}>` : "<anonymous>"),
      external: false, anonymous,
    });
  });
  // resolved-reference index by callee occurrence position. `resolveCallee` only consults this for calls
  // that are NOT pre-resolved (TS/Rust, where the callee symbol is recovered from a resolved language_reference
  // at the callee-occurrence position). Python calls carry `resolvedCalleeSymbolId`, so they never hit it.
  //
  // To avoid whole-reading language_references.ndjson (1.83GB+ on a large repo → V8 ~536MB string ceiling),
  // first compute the EXACT set of callee-occurrence position keys the calls would look up, then STREAM
  // references keeping only those — and SKIP the reference file entirely when no call needs it (the Python
  // all-resolved case). Output is identical: refByPos.get() only ever queries keys in `neededRefPositions`.
  const neededRefPositions = new Set<string>();
  forEachNdjsonStreamed(callsPath, (call) => {
    if (call.resolvedCalleeSymbolId && String(call.resolutionState || "").toLowerCase() === "resolved") return;
    const occ = call.calleeOccurrenceRange || call.sourceLocation;
    if (!occ) return;
    const file = normPath(call.path || call.filePath || "");
    if (!file) return;
    neededRefPositions.add(`${file}:${occ.startLine}:${occ.startColumn}`);
  });
  // Journeys entry evidence from the syntax pass: the receiving call/decorator name token and a function
  // passed by reference are resolved against the same reference index.
  const entryEvidencePath = path.join(baseDir, "language_entry_evidence.ndjson");
  const entryEvidence: Json[] = fs.existsSync(entryEvidencePath) ? readNd(entryEvidencePath) : [];
  for (const ev of entryEvidence) {
    const file = normPath(ev.path || "");
    for (const r of [ev.receiver?.occurrenceRange, ev.referenceRange]) if (r) neededRefPositions.add(`${file}:${r.startLine}:${r.startColumn}`);
  }
  // Keep ALL references at each needed position (not last-wins): at a method-call site the receiver and the
  // member/method expression share the callee-occurrence position, so we must disambiguate by TEXT, not
  // position, to avoid joining a `method_call` to its receiver reference (python-method-ref-join-v0).
  const refByPos = new Map<string, Json[]>();
  let referenceRowsStreamed = 0;
  let referenceReadSkipped = false;
  if (neededRefPositions.size === 0) {
    referenceReadSkipped = true; // no call consults references (e.g. Python: callees pre-resolved)
  } else {
    forEachNdjsonStreamed(path.join(consumerDir, "language_references.ndjson"), (r) => {
      referenceRowsStreamed += 1;
      const loc = r.sourceLocation; const file = normPath(r.path || r.filePath || "");
      if (!loc || !file) return;
      const key = `${file}:${loc.startLine}:${loc.startColumn}`;
      if (neededRefPositions.has(key)) (refByPos.get(key) ?? refByPos.set(key, []).get(key)!).push(r);
    });
  }
  const refText = (r: Json) => String(r.referenceText ?? r.text ?? "");
  const refCallee = (r: Json): CalleeRef => { const id = r.resolvedSymbolId || r.targetSymbolId || null; return { calleeSymbolId: id ? String(id) : null, resolutionState: String(r.resolutionState || "unresolved") }; };

  function resolveCallee(call: Json, file: string): CalleeRef {
    if (call.resolvedCalleeSymbolId && String(call.resolutionState || "").toLowerCase() === "resolved") {
      return { calleeSymbolId: String(call.resolvedCalleeSymbolId), resolutionState: "resolved" };
    }
    const occ = call.calleeOccurrenceRange || call.sourceLocation;
    if (!occ) return { calleeSymbolId: null, resolutionState: "unknown" };
    const refs = refByPos.get(`${file}:${occ.startLine}:${occ.startColumn}`);
    if (!refs || refs.length === 0) return { calleeSymbolId: null, resolutionState: "unknown" };

    // PYTHON method_call: never join through the receiver reference. A method call's verified callee must come
    // from the method-side reference — the full member expression (`recv.method`) or the terminal method name
    // (`method`) — never the receiver segment (`recv`). If no method-side reference exists, abstain.
    const callKind = String(call.callKind || "");
    if (lang === "python" && callKind === "method_call") {
      const calleeText = String(call.calleeText || "");
      const segs = calleeText.split(".");
      const receiver = segs[0] || "";
      const method = segs[segs.length - 1] || "";
      const isReceiverOnly = (r: Json) => refText(r) === receiver && receiver !== calleeText;
      const full = refs.find((r) => !isReceiverOnly(r) && refText(r) === calleeText);   // (1) full member expr
      const term = refs.find((r) => !isReceiverOnly(r) && refText(r) === method);        // (2) terminal method
      const chosen = full || term;
      // (3) no method-side reference -> abstain (do NOT fall back to the receiver reference).
      return chosen ? refCallee(chosen) : { calleeSymbolId: null, resolutionState: "unresolved" };
    }

    // function_call / non-python: preserve prior behavior. Prefer a reference whose text matches the callee
    // text, else the last reference at the position (equivalent to the previous last-wins single-ref map).
    const ct = String(call.calleeText || "");
    const byText = ct ? refs.find((r) => refText(r) === ct) : undefined;
    return refCallee(byText ?? refs[refs.length - 1]!);
  }

  const proven: Json[] = [];
  const abstains: Json[] = [];
  const entryRows: Json[] = [];
  const c: Record<string, number> = { callRows: 0, nonCallSkipped: 0, provenCallSites: 0, dynamicAbstain: 0, externalCallee: 0, unresolvedRef: 0, coverageExcluded: 0, callerGap: 0, nonCallableTarget: 0, unindexedCallee: 0, anonymousCallerEdgeSites: 0, anonymousContainers: anonContainerCount, callerGapTopLevel: 0, callerGapAmbiguous: 0, callerGapNonCallableOnly: 0 };
  const emitAbstain = (row: Json): void => { c.abstainRows = (c.abstainRows || 0) + 1; if (emitters) emitters.abstain(row); else abstains.push(row); };
  // aggregate proven edges by caller->callee
  const edgeAgg = new Map<string, Json>();

  forEachNdjsonStreamed(callsPath, (call) => {
    c.callRows += 1;
    const file = normPath(call.path || call.filePath || "");
    const role: CallSiteRole = call.callKind ? callKindToRole(call.callKind) : "INVOCATION";
    if (!isCallsCandidateRole(role)) { c.nonCallSkipped += 1; return; }
    const span = call.sourceLocation;
    if (!span || !Number.isFinite(Number(span.startLine))) { c.nonCallSkipped += 1; return; }

    // caller = innermost proven callable containing the call-site span, across named, nested, and
    // anonymous scopes. The legacy named-only result is retained on the edge separately.
    const callerRes = resolveCaller({ startLine: span.startLine, startColumn: span.startColumn }, symbolsByFile.get(file) || [], supplementalByFile.get(file) || []);
    const caller = callerRes.symbol;
    const callerIsAnonymous = callerRes.anonymous;

    const callee = resolveCallee(call, file);
    const calleeSym = callee.calleeSymbolId ? symbolsById.get(callee.calleeSymbolId) : undefined;
    const calleeIsCallable = callee.calleeSymbolId == null ? null : (calleeSym ? CALLABLE_TARGET(String(calleeSym.symbolKind || calleeSym.kind)) : null);
    const calleeResolvedCallable = callee.resolutionState === "resolved" && callee.calleeSymbolId != null && calleeIsCallable === true;

    const callSite = { file, startLine: span.startLine, startColumn: span.startColumn ?? null, callKind: call.callKind || "call", role };

    if (!caller) {
      c.callerGap += 1;
      const subreason = callerGapSubreason(callerRes);
      if (subreason === "top_level_or_module_scope") c.callerGapTopLevel += 1;
      else if (subreason === "ambiguous_callable_container") c.callerGapAmbiguous += 1;
      else if (subreason === "non_callable_container_only") c.callerGapNonCallableOnly += 1;
      // A module-scope call whose callee resolved: kept on the abstain (still no caller is claimed) so a
      // declared entry file's module scope can be followed. It is not counted as an edge anywhere.
      const resolvedCallee = calleeResolvedCallable && subreason === "top_level_or_module_scope"
        ? { resolvedCallee: { symbolId: String(callee.calleeSymbolId), name: String(calleeSym!.symbolName || calleeSym!.name || ""), file: normPath(calleeSym!.path || "") } } : {};
      emitAbstain({ edgeType: "CALLS_UNRESOLVED", language: lang, tier, caller: null, calleeText: String(call.calleeText || ""),
        reason: "caller_context_gap", callerGapSubreason: subreason, callSite, ...resolvedCallee, not_claimed: "call site is not inside a resolved named callable nor a source-backed callable scope; no caller fabricated", canPresentAsCompleteGraph: false });
      // still continue: a caller-less call can't be a CALLS edge
      return;
    }
    if (callerIsAnonymous) c.anonymousCallerEdgeSites += 1;

    if (calleeResolvedCallable) {
      c.provenCallSites += 1;
      const callerNode = `function:${caller.symbolId}`;
      const calleeNode = `function:${callee.calleeSymbolId}`;
      const key = `${callerNode}->${calleeNode}`;
      let edge = edgeAgg.get(key);
      if (!edge) {
        const enclosingTopLevelSymbolId = callerRes.enclosingTopLevelSymbol?.symbolId ?? caller.symbolId;
        const edgeTier = tierForCaller(caller.file);
        edge = {
          edgeType: "CALLS", language: lang, tier: edgeTier,
          callerSymbolId: caller.symbolId,
          enclosingTopLevelSymbolId,
          caller: { symbolId: caller.symbolId, name: caller.name, file: caller.file, ...(callerIsAnonymous ? { anonymous: true } : {}) },
          callee: { symbolId: String(callee.calleeSymbolId), name: String(calleeSym!.symbolName || calleeSym!.name || ""), file: normPath(calleeSym!.path || "") },
          callCount: 0, callSites: [],
          confidence: edgeConfidenceForTier(edgeTier), canPresentAsCompleteGraph: false,
          ...(callerIsAnonymous ? { anonymousCaller: true } : {}),
          evidence: { source: "substrate_call_row + resolved_reference + nearest_callable_containment", joinEvidence: "nearest_callable_scope_range_contains_call_span" },
        };
        edgeAgg.set(key, edge);
      }
      edge.callCount += 1;
      if (edge.callSites.length < 25) edge.callSites.push(callSite); else edge.callSitesOmitted = (edge.callSitesOmitted || 0) + 1;
      return;
    }

    // typed abstain (never a concrete edge)
    const semanticCoverageExcluded = tier === "scip_typescript" && semanticIndexedFiles.size > 0 && !semanticIndexedFiles.has(file);
    const reason = semanticCoverageExcluded ? "coverage_excluded" : classifyAbstainReason({ role, resolutionState: callee.resolutionState, calleeFound: callee.calleeSymbolId != null, calleeIsCallable });
    if (reason === "external_callee") c.externalCallee += 1;
    else if (reason === "non_callable_target") c.nonCallableTarget += 1;
    else if (reason === "unindexed_callee") c.unindexedCallee += 1;
    else if (reason === "unresolved_dynamic_dispatch" || reason === "generic_type_dispatch" || reason === "trait_object_dispatch" || reason === "function_pointer_call" || reason === "closure_variable_call") c.dynamicAbstain += 1;
    else if (reason === "coverage_excluded") c.coverageExcluded += 1;
    else c.unresolvedRef += 1;
    emitAbstain({
      edgeType: "CALLS_UNRESOLVED", language: lang, tier,
      caller: { symbolId: caller.symbolId, name: caller.name, file: caller.file, ...(callerIsAnonymous ? { anonymous: true } : {}) },
      calleeText: String(call.calleeText || ""), reason, callSite,
      not_claimed: "dynamic dispatch / unresolved / external callee — no concrete CALLS edge claimed",
      canPresentAsCompleteGraph: false,
    });
  });

  // Record the reference-read disposition (proof that the large-repo whole-file read is gone): either the
  // references file was skipped (no call needed it — Python pre-resolved), or it was streamed and filtered to
  // the needed callee-occurrence subset (peak memory = refByPos size, not the 2GB+ file).
  c.referenceReadSkipped = referenceReadSkipped ? 1 : 0;
  c.referenceRowsStreamed = referenceRowsStreamed;
  c.referenceRowsKept = refByPos.size;
  c.usedOverlayConsumerFallback = usedOverlayFallback ? 1 : 0; // consumed scip-overlay/v1 (merged contract skipped at scale)
  const directEdges = Array.from(edgeAgg.values());

  // Resolve entry evidence. Receiver: the call or decorator that takes the function. Function: the callable
  // scope at the evidence anchor (inline/decorated) or the resolved reference (passed by name).
  const provenCallees = new Set<string>(directEdges.map((e) => String(e.callee.symbolId)));
  const resolveOccurrence = (file: string, range: Json | undefined, text: string): Json => {
    if (!range) return { state: "unresolved" };
    const refs = refByPos.get(`${file}:${range.startLine}:${range.startColumn}`) || [];
    const ref = refs.find((r) => refText(r) === text) ?? refs[refs.length - 1];
    if (!ref) return { state: "unresolved" };
    const id = ref.resolvedSymbolId || ref.targetSymbolId;
    if (id && String(ref.resolutionState) === "resolved") return { state: "repo", symbolId: String(id) };
    const pkg = String(ref.resolutionState) === "external" ? scipPackage(String(ref.scipSymbol || "")) : null;
    if (pkg && repoPackages.has(pkg)) return { state: "repo_unindexed", package: pkg };
    return pkg ? { state: "external", package: pkg, scipSymbol: String(ref.scipSymbol) } : { state: "unresolved" };
  };
  for (const ev of entryEvidence) {
    const file = normPath(ev.path || "");
    const base = { schemaVersion: "akasha.calls_entry_evidence.v1", language: lang, tier, evidenceKind: ev.evidenceKind, file, line: ev.line, testFile: Boolean(ev.testFile) };
    if (ev.evidenceKind === "manifest") { entryRows.push({ ...base, reason: ev.reason, manifest: ev.manifest, manifestKey: ev.manifestKey, command: ev.command, function: { symbolId: `module:${file}`, name: `module ${file}`, file } }); continue; }
    let fn: Json | null = null;
    if (ev.functionShape === "reference") {
      const r = resolveOccurrence(file, ev.referenceRange, String(ev.referenceText || ""));
      const sym = r.state === "repo" ? symbolsById.get(r.symbolId) : undefined;
      if (sym && CALLABLE_TARGET(String(sym.symbolKind || ""))) fn = { symbolId: r.symbolId, name: String(sym.symbolName || ""), file: normPath(sym.path || "") };
    } else if (ev.anchor) {
      const res = resolveCaller({ startLine: Number(ev.anchor.startLine), startColumn: Number(ev.anchor.startColumn) }, symbolsByFile.get(file) || [], supplementalByFile.get(file) || []);
      if (res.symbol && Number(res.symbol.range.startLine) <= Number(ev.anchor.startLine) && Number(res.symbol.range.startLine) >= Number(ev.functionRange?.startLine ?? ev.anchor.startLine))
        fn = { symbolId: res.symbol.symbolId, name: res.symbol.name, file: res.symbol.file };
    }
    if (!fn) { c.entryFunctionUnresolved = (c.entryFunctionUnresolved || 0) + 1; continue; }
    const receiver = resolveOccurrence(file, ev.receiver?.occurrenceRange, String(ev.receiver?.text || ""));
    // The function that contains the handing call (a callback runs inside it when the receiver is a builtin).
    const holder = ev.callRange ? resolveCaller({ startLine: Number(ev.callRange.startLine), startColumn: Number(ev.callRange.startColumn) }, symbolsByFile.get(file) || [], supplementalByFile.get(file) || []).symbol : null;
    entryRows.push({ ...base, functionShape: ev.functionShape ?? null, function: fn, provenCallers: provenCallees.has(fn.symbolId) ? 1 : 0,
      // Carried through for the walk: a declared entry's reason (Rust fn main in a Cargo bin target), the attribute
      // path and builtin #[test], and (TypeScript) the package a directly called import binding comes from.
      ...(ev.reason ? { reason: ev.reason } : {}), ...(ev.attributePath ? { attributePath: ev.attributePath } : {}), ...(ev.builtinTest ? { builtinTest: true } : {}), ...(ev.implTrait ? { implTrait: ev.implTrait } : {}),
      ...(ev.receiver?.importedPackage ? { imported: { package: ev.receiver.importedPackage, listed: Boolean(ev.receiver.importListed), workspace: Boolean(ev.receiver.importWorkspace) } } : {}),
      receiver: { text: String(ev.receiver?.text || ""), rootIdentifier: String(ev.receiver?.rootIdentifier || ""), ...receiver, ...(ev.receiver?.resultBound ? { resultBound: true } : {}) },
      holder: holder && holder.symbolId !== fn.symbolId ? { symbolId: holder.symbolId, name: holder.name, file: holder.file } : null });
  }
  entryRows.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : Number(a.line) - Number(b.line) || String(a.function?.symbolId).localeCompare(String(b.function?.symbolId)) || String(a.evidenceKind).localeCompare(String(b.evidenceKind))));
  c.entryEvidenceRows = entryRows.length;
  const dispatchAgg = new Map<string, Json>(); const dispatchAbstains: Json[] = [];
  const relBySource = new Map<string, Json[]>(); const relByTarget = new Map<string, Json[]>();
  for (const rel of relationships) {
    if (rel.relationshipKind !== "overrides") continue;
    const source = String(rel.sourceSymbolId || ""); const target = String(rel.targetSymbolId || "");
    if (!source || !target) { dispatchAbstains.push({ edgeType: "CALLS_VIA_DISPATCH_UNRESOLVED", edgeKind: "dispatch_implements", language: lang, reason: "dispatch_relationship_endpoint_unresolved", relationshipId: rel.relationshipId, canPresentAsCompleteGraph: false }); continue; }
    (relBySource.get(source) || relBySource.set(source, []).get(source)!).push(rel);
    (relByTarget.get(target) || relByTarget.set(target, []).get(target)!).push(rel);
  }
  const symbolView = (id: string): Json | null => { const s = symbolsById.get(id); return s ? { symbolId: id, name: String(s.symbolName || s.name || ""), file: normPath(s.path || s.filePath || "") } : null; };
  const emitDispatch = (direct: Json, rel: Json, projectedId: string, projection: "implementor_to_contract" | "contract_to_implementor_candidate") => {
    const sourceId = String(rel.sourceSymbolId); const targetId = String(rel.targetSymbolId);
    const implementor = symbolView(sourceId); const contract = symbolView(targetId); const callee = symbolView(projectedId);
    if (!implementor || !contract || !callee) { dispatchAbstains.push({ edgeType: "CALLS_VIA_DISPATCH_UNRESOLVED", edgeKind: "dispatch_implements", language: lang, reason: "dispatch_local_symbol_missing", relationshipId: rel.relationshipId, directCalleeSymbolId: direct.callee?.symbolId, canPresentAsCompleteGraph: false }); return; }
    const key = `${direct.caller.symbolId}->${projectedId}:${sourceId}->${targetId}:${projection}`;
    if (dispatchAgg.has(key)) return;
    dispatchAgg.set(key, { edgeType: "CALLS_VIA_DISPATCH", edgeKind: "dispatch_implements", language: lang, tier: direct.tier,
      callerSymbolId: direct.callerSymbolId || direct.caller.symbolId, enclosingTopLevelSymbolId: direct.enclosingTopLevelSymbolId || direct.caller.symbolId,
      caller: direct.caller, callee, implementor, contract, dispatchProjection: projection,
      callCount: direct.callCount, callSites: direct.callSites, ...(direct.callSitesOmitted ? { callSitesOmitted: direct.callSitesOmitted } : {}),
      relationshipId: rel.relationshipId, relationshipKind: rel.relationshipKind,
      confidence: "proven_static_implementation_membership", runtimeTargetProven: false, canPresentAsCompleteGraph: false,
      evidence: { source: "proven_direct_call + scip_is_implementation_relationship", caveat: "SCIP proves implementation membership, not the runtime receiver target." },
    });
  };
  for (const direct of directEdges) {
    const calleeId = String(direct.callee?.symbolId || "");
    for (const rel of relBySource.get(calleeId) || []) emitDispatch(direct, rel, String(rel.targetSymbolId), "implementor_to_contract");
    for (const rel of relByTarget.get(calleeId) || []) emitDispatch(direct, rel, String(rel.sourceSymbolId), "contract_to_implementor_candidate");
  }
  const dispatch = Array.from(dispatchAgg.values());
  const calledContracts = calledContractKeys(symbolsById, directEdges);
  const traitReached = traitReachedSymbols(symbolsById, directEdges, dispatch, calledContracts);
  for (const row of entryRows) if (row.function?.symbolId && (traitReached.has(String(row.function.symbolId)) || (row.implTrait && calledContracts.has(`${row.implTrait}#${row.function.name}`)))) row.reachedThroughTrait = true;
  c.entryReachedThroughTrait = entryRows.filter((r) => r.reachedThroughTrait).length;
  c.provenEdges = directEdges.length; c.dispatchRelationships = relationships.length; c.dispatchEdges = dispatch.length; c.dispatchAbstains = dispatchAbstains.length;
  if (emitters) {
    for (const row of directEdges) emitters.proven(row);
    for (const row of dispatch) emitters.dispatch(row);
    for (const row of dispatchAbstains) emitters.dispatchAbstain(row);
    for (const row of entryRows) emitters.entry?.(row);
    return { proven: [], abstains: [], dispatch: [], dispatchAbstains: [], counters: c };
  }
  return { proven: directEdges, abstains, dispatch, dispatchAbstains, counters: c };
}

export function buildCallsForRun(runRoot: string): Json {
  const langRootDir = path.join(runRoot, "language-substrate");
  const byLanguage: Record<string, Json> = {};
  const byTier: Record<string, number> = {};
  const outDir = path.join(runRoot, "calls", "v1");
  const sinks = {
    proven: createAtomicNdjsonSink(path.join(outDir, "calls_edges.ndjson")),
    abstain: createAtomicNdjsonSink(path.join(outDir, "calls_abstains.ndjson")),
    dispatch: createAtomicNdjsonSink(path.join(outDir, "calls_dispatch_edges.ndjson")),
    dispatchAbstain: createAtomicNdjsonSink(path.join(outDir, "calls_dispatch_abstains.ndjson")),
    entry: createAtomicNdjsonSink(path.join(outDir, "calls_entry_evidence.ndjson")),
  };
  const uniqueCallers = new Set<string>(); const uniqueCallees = new Set<string>();
  let provenCallSites = 0, dynamicAbstainSites = 0, externalCalleeSites = 0, unresolvedReferenceSites = 0;
  let coverageExcludedSites = 0, callerContextGaps = 0, nonCallableTargetSites = 0, anonymousCallerEdges = 0;
  const callerContextGapSubreasons: Record<string, number> = {};
  const dynamicReasons = new Set(["unresolved_dynamic_dispatch", "generic_type_dispatch", "trait_object_dispatch", "function_pointer_call", "closure_variable_call"]);
  try {
    if (fs.existsSync(langRootDir)) {
      for (const lang of fs.readdirSync(langRootDir)) {
        const langRoot = path.join(langRootDir, lang);
        // Consume merged/v1 if present, else the scip-overlay/v1 consumer view (partial-merged delivery).
        if (!fs.existsSync(path.join(langRoot, "merged", "v1", "language_symbols.ndjson"))
          && !fs.existsSync(path.join(langRoot, "scip-overlay", "v1", "language_symbols.ndjson"))) continue;
        const r = buildLanguageCalls(langRoot, lang, {
          proven(row) {
            sinks.proven.write(row); provenCallSites += Number(row.callCount || 0);
            uniqueCallers.add(String(row.caller?.symbolId || "")); uniqueCallees.add(String(row.callee?.symbolId || ""));
            byTier[String(row.tier || "unknown")] = (byTier[String(row.tier || "unknown")] || 0) + 1;
            if (row.anonymousCaller) anonymousCallerEdges += 1;
          },
          abstain(row) {
            sinks.abstain.write(row); const reason = String(row.reason || "");
            if (dynamicReasons.has(reason)) dynamicAbstainSites += 1;
            else if (reason === "external_callee") externalCalleeSites += 1;
            else if (reason === "unresolved_reference" || reason === "unindexed_callee") unresolvedReferenceSites += 1;
            else if (reason === "coverage_excluded") coverageExcludedSites += 1;
            else if (reason === "caller_context_gap") {
              callerContextGaps += 1; const sub = String(row.callerGapSubreason || "unspecified"); callerContextGapSubreasons[sub] = (callerContextGapSubreasons[sub] || 0) + 1;
            } else if (reason === "non_callable_target") nonCallableTargetSites += 1;
          },
          dispatch(row) { sinks.dispatch.write(row); },
          dispatchAbstain(row) { sinks.dispatchAbstain.write(row); },
          entry(row) { sinks.entry.write(row); },
        });
        byLanguage[lang] = { provenEdges: r.counters.provenEdges || 0, ...r.counters };
      }
    }
    sinks.proven.finish(); sinks.abstain.finish(); sinks.dispatch.finish(); sinks.dispatchAbstain.finish(); sinks.entry.finish();
  } catch (error) {
    sinks.proven.abort(); sinks.abstain.abort(); sinks.dispatch.abort(); sinks.dispatchAbstain.abort(); sinks.entry.abort();
    throw error;
  }
  const summary = {
    schemaVersion: "akasha.calls_summary.v0",
    provenCallEdges: sinks.proven.rowsWritten,
    provenCallSites,
    uniqueCallers: uniqueCallers.size, uniqueCallees: uniqueCallees.size,
    dispatchEdges: sinks.dispatch.rowsWritten,
    dispatchAbstainSites: sinks.dispatchAbstain.rowsWritten,
    dynamicAbstainSites,
    externalCalleeSites,
    unresolvedReferenceSites,
    coverageExcludedSites,
    callerContextGaps,
    nonCallableTargetSites,
    // Caller Gap Symbol Extraction v0: edges whose caller is a source-backed anonymous callable scope
    // (callback / IIFE / JSX handler) rather than a named callable. Honest containment, additive only.
    anonymousCallerEdges,
    callerContextGapSubreasons,
    byLanguage, byTier,
    canPresentAsCompleteGraph: false,
    caveats: [
      "Verified static CALLS only: proven edges require a substrate-confirmed invocation + a resolved callable callee + a body-expanded enclosing caller.",
      "Dynamic dispatch, external/unindexed callees, and unresolved references are typed abstains, NOT edges.",
      "Not a runtime call graph, not a complete call graph, not name-matched.",
      "Caller attribution is the nearest source-backed callable scope by span containment across named and anonymous/nested callables; enclosingTopLevelSymbolId retains the legacy named-only attribution.",
    ],
  };
  writeJson(path.join(outDir, "calls_summary.json"), summary);
  return summary;
}

function main(): void {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const { runRoot, repoId } = resolveRunRoot(argv);
  const summary = buildCallsForRun(runRoot);
  console.log(JSON.stringify({ verdict: "SCIP_CALLS_EDGES_BUILT", repoId, runRoot: path.relative(ROOT, runRoot).replace(/\\/g, "/"), ...summary }, null, 2));
}

const invokedDirect = (() => { try { return Boolean(process.argv[1] && /build-scip-calls-edges-v0.(ts|cjs|mjs)$/.test(process.argv[1])); } catch { return false; } })();
if (invokedDirect) main();
