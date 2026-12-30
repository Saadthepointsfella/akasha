// Akasha Operations Layer v0 — agent-pulled, deterministic structural operations.
//
// Every operation reads an existing scan and emits one context_pack.v0-compatible JSON object.
// Proven rows are exact calls/v1 facts; dispatch and abstains remain separately typed. No LLM,
// task classifier, repository special-case, or content push lives in this layer.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  definitionCoordinatesFromMergedStream,
  resolveSymbolFromMergedStream,
  resolveSymbolsAtPointsFromMergedStream,
  sameNameDefinitionsForTargetsFromMergedStream,
  whoCallsManyFromCallsV1Streamed,
  type CallsV1BatchTarget,
  type GraphNode,
} from "./akasha-call-graph-v0";
import {
  buildContextPack,
  contextPackCollisionBlock,
  contextPackCoverage,
  contextPackProvenance,
  contextPackTrustContract,
  stableContextPackJson,
  type ContextPackProfile,
} from "./akasha-context-pack-v0";
import { forEachNdjsonStreamed } from "./lib/ndjson-stream-writer-v0";

type Json = Record<string, any>;
export type OperationName = "who-calls" | "what-it-calls" | "blast-radius" | "safe-delete" | "edit-check" | "unknowns";
export interface SymbolInput { runRoot: string; symbolId?: string; filePath?: string; line?: number; column?: number; limit?: number; profile?: ContextPackProfile }

const POSIX = (value: string): string => value.replace(/\\/g, "/");
const absolute = (value: string): string => path.resolve(value);
const bounded = (value: unknown, fallback: number, min: number, max: number): number => {
  const parsed = Number(value); return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.trunc(parsed))) : fallback;
};
const sortedObject = (value: Record<string, number>): Record<string, number> => Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
const increment = (value: Record<string, number>, key: unknown): void => { const normalized = String(key || "unknown"); value[normalized] = (value[normalized] || 0) + 1; };

function resolveTarget(input: SymbolInput): { runRoot: string; node: GraphNode } {
  const runRoot = absolute(input.runRoot);
  const resolved = resolveSymbolFromMergedStream(runRoot, {
    ...(input.symbolId ? { symbolId: input.symbolId } : {}),
    ...(input.filePath ? { filePath: POSIX(input.filePath) } : {}),
    ...(input.line != null ? { line: input.line } : {}),
    ...(input.column != null ? { column: input.column } : {}),
  });
  if (!resolved.lookup.ok || !resolved.node) {
    const coordinate = input.symbolId || `${input.filePath || "<file>"}:${input.line ?? "<line>"}`;
    throw new Error(`OPS_TARGET_${resolved.lookup.reason.toUpperCase()}: ${coordinate}`);
  }
  return { runRoot, node: resolved.node };
}

function targetView(node: GraphNode, fallbackLine?: number): Json {
  return { symbolId: node.symbolId, file: node.file, line: (node.definitionRange ?? node.range)?.startLine ?? fallbackLine ?? null, name: node.name };
}

function finish(pack: Json, compact = false): { pack: Json; json: string } {
  return { pack, json: stableContextPackJson(pack, compact) };
}

function basePack(runRoot: string, operation: OperationName, profile: ContextPackProfile, target: Json | null, targetNode?: GraphNode): Json {
  return {
    schemaVersion: "akasha.context_pack.v0", profile, operation: { name: operation }, target,
    ...(targetNode ? contextPackCollisionBlock(runRoot, targetNode) : {}),
    provenance: contextPackProvenance(runRoot), coverage: contextPackCoverage(runRoot), trustContract: contextPackTrustContract(),
  };
}

function annotateOperation(result: { pack: Json; json: string }, name: OperationName): { pack: Json; json: string } {
  result.pack.operation = { name };
  return finish(result.pack);
}

export function buildWhoCallsOperation(input: SymbolInput): { pack: Json; json: string } {
  if (!input.filePath || !Number.isFinite(input.line)) {
    const resolved = resolveTarget(input);
    input = { ...input, filePath: resolved.node.file, line: (resolved.node.definitionRange ?? resolved.node.range)?.startLine ?? 1 };
  }
  return annotateOperation(buildContextPack({ runRoot: input.runRoot, filePath: input.filePath!, line: input.line!,
    ...(input.column != null ? { column: input.column } : {}), hops: 1, limit: input.limit, profile: input.profile }), "who-calls");
}

export interface BlastRadiusInput extends SymbolInput { hops?: number }
export function buildBlastRadiusOperation(input: BlastRadiusInput): { pack: Json; json: string } {
  const { runRoot, node } = resolveTarget(input); const profile = input.profile === "full" ? "full" : "consume";
  const requestedHops = bounded(input.hops, 2, 1, 4); const limit = bounded(input.limit, 200, 1, 5000);
  const pack = basePack(runRoot, "blast-radius", profile, targetView(node, input.line), node);
  const rowsByHop: Record<string, Json[]> = {}; const limitsByHop: Record<string, Json> = {};
  const allDispatch: Json[] = []; const allAbstains: Json[] = []; let frontier: CallsV1BatchTarget[] = [{ symbolId: node.symbolId, calleeNameHint: node.name }];
  const seen = new Set<string>([node.symbolId]);
  for (let hop = 1; hop <= requestedHops && frontier.length; hop += 1) {
    const results = whoCallsManyFromCallsV1Streamed(runRoot, frontier, limit, { includeDispatch: true, includeAbstainRows: true, includeDefinitionRows: true });
    const hopRows: Json[] = []; const next = new Map<string, CallsV1BatchTarget>(); let total = 0; let sourceTruncated = false;
    for (const target of frontier) {
      const result = results.get(target.symbolId)!; const via = hop === 1 ? null : { symbolId: target.symbolId };
      const definitions = result.definitionCallers || { total: 0, rows: [], truncated: false };
      total += Number(definitions.total || 0); sourceTruncated ||= Boolean(definitions.truncated);
      for (const row of definitions.rows || []) {
        const normalized = { callerDefFile: row.callerDefFile, callerDefLine: row.callerDefLine, callerName: row.callerName,
          callerSymbolId: row.callerSymbolId, callSites: row.callSites, confidence: row.confidence ?? "proven_static", ...(via ? { via } : {}) };
        hopRows.push(normalized);
        if (!seen.has(String(row.callerSymbolId))) { seen.add(String(row.callerSymbolId)); next.set(String(row.callerSymbolId), { symbolId: String(row.callerSymbolId), calleeNameHint: String(row.callerName || "") }); }
      }
      for (const row of result.dispatchCallers?.definitionRows?.rows || []) allDispatch.push({ ...row, hop, ...(via ? { via } : {}) });
      for (const row of result.typedAbstains?.rows || []) allAbstains.push({ reason: row.reason, file: row.file, line: row.line, callKind: row.callKind, calleeText: row.calleeText, hop, ...(via ? { via } : {}) });
    }
    hopRows.sort((a, b) => String(a.callerDefFile || "").localeCompare(String(b.callerDefFile || "")) || Number(a.callerDefLine || 0) - Number(b.callerDefLine || 0));
    const cap = hop === 1 || profile === "full" ? limit : Math.min(limit, 50);
    rowsByHop[`hop${hop}`] = hopRows.slice(0, cap);
    limitsByHop[`hop${hop}`] = { total, returned: Math.min(hopRows.length, cap), truncated: sourceTruncated || total > cap, beyond: Math.max(0, total - Math.min(hopRows.length, cap)) };
    frontier = [...next.values()];
  }
  const dispatchCap = profile === "full" ? limit : Math.min(limit, 20); const abstainCap = profile === "full" ? limit : Math.min(limit, 50);
  allDispatch.sort((a, b) => Number(a.hop) - Number(b.hop) || String(a.callerDefFile || "").localeCompare(String(b.callerDefFile || "")) || Number(a.callerDefLine || 0) - Number(b.callerDefLine || 0));
  allAbstains.sort((a, b) => Number(a.hop) - Number(b.hop) || String(a.file || "").localeCompare(String(b.file || "")) || Number(a.line || 0) - Number(b.line || 0));
  const dispatchFamilies: Record<string, number> = {}; const abstainFamilies: Record<string, number> = {};
  for (const row of allDispatch) increment(dispatchFamilies, row.family); for (const row of allAbstains) increment(abstainFamilies, row.reason);
  Object.assign(pack, { zeroCallers: Number(limitsByHop.hop1?.total || 0) === 0, hop1: rowsByHop.hop1 || [], hop2: rowsByHop.hop2 || [], hops: rowsByHop,
    dispatch: { familyRollups: sortedObject(dispatchFamilies), rows: allDispatch.slice(0, dispatchCap) },
    abstains: { total: allAbstains.length, rollups: { byReason: sortedObject(abstainFamilies) }, coordinateRows: allAbstains.slice(0, abstainCap) },
    limits: { requestedHops, rowLimit: limit, ...limitsByHop,
      dispatch: { total: allDispatch.length, returned: Math.min(allDispatch.length, dispatchCap), truncated: allDispatch.length > dispatchCap, beyond: Math.max(0, allDispatch.length - dispatchCap) },
      abstains: { total: allAbstains.length, returned: Math.min(allAbstains.length, abstainCap), truncated: allAbstains.length > abstainCap, beyond: Math.max(0, allAbstains.length - abstainCap) } } });
  return finish(pack);
}

export function buildWhatItCallsOperation(input: SymbolInput): { pack: Json; json: string } {
  const { runRoot, node } = resolveTarget(input); const profile = input.profile === "full" ? "full" : "consume"; const limit = bounded(input.limit, 200, 1, 5000);
  const edgeRows: Json[] = []; const unknownRows: Json[] = [];
  const edgesPath = path.join(runRoot, "calls/v1/calls_edges.ndjson"); const abstainsPath = path.join(runRoot, "calls/v1/calls_abstains.ndjson");
  for (const required of [edgesPath, abstainsPath]) if (!fs.existsSync(required)) throw new Error(`OPS_ARTIFACT_MISSING: ${required}`);
  forEachNdjsonStreamed(edgesPath, (row) => { if (String(row.caller?.symbolId || row.callerSymbolId || "") === node.symbolId) edgeRows.push(row); });
  forEachNdjsonStreamed(abstainsPath, (row) => { if (String(row.caller?.symbolId || "") === node.symbolId) unknownRows.push(row); });
  const calleeIds = new Set(edgeRows.map((row) => String(row.callee?.symbolId || "")).filter(Boolean));
  const definitions = definitionCoordinatesFromMergedStream(runRoot, calleeIds); const grouped = new Map<string, Json>();
  for (const edge of edgeRows) {
    const id = String(edge.callee?.symbolId || ""); const definition = definitions.get(id) ?? null;
    const existing = grouped.get(id) || { calleeDefFile: definition?.file ?? null, calleeDefLine: definition?.line ?? null,
      calleeName: String(edge.callee?.name || ""), calleeSymbolId: id, callSites: [], confidence: String(edge.confidence || "proven_static") };
    for (const site of edge.callSites || []) { const normalized = { file: String(site.file || ""), line: Number(site.startLine), callKind: String(site.callKind || "") };
      if (!existing.callSites.some((candidate: Json) => candidate.file === normalized.file && candidate.line === normalized.line)) existing.callSites.push(normalized); }
    grouped.set(id, existing);
  }
  const callees = [...grouped.values()].sort((a, b) => String(a.calleeDefFile || "").localeCompare(String(b.calleeDefFile || "")) || Number(a.calleeDefLine || 0) - Number(b.calleeDefLine || 0));
  const abstains = unknownRows.map((row) => ({ reason: String(row.reason || "unknown"), file: String(row.callSite?.file || ""), line: Number(row.callSite?.startLine),
    callKind: String(row.callSite?.callKind || ""), calleeText: String(row.calleeText || "") })).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  const families: Record<string, number> = {}; for (const row of abstains) increment(families, row.reason);
  const pack = basePack(runRoot, "what-it-calls", profile, targetView(node, input.line), node);
  Object.assign(pack, { hop1: [], hop2: [], callees: callees.slice(0, limit), externals: { total: abstains.length, rollups: { byReason: sortedObject(families) }, rows: abstains.slice(0, profile === "full" ? limit : Math.min(limit, 50)) },
    limits: { callees: { total: callees.length, returned: Math.min(callees.length, limit), truncated: callees.length > limit, beyond: Math.max(0, callees.length - limit) },
      externals: { total: abstains.length, returned: Math.min(abstains.length, profile === "full" ? limit : Math.min(limit, 50)), truncated: abstains.length > (profile === "full" ? limit : Math.min(limit, 50)), beyond: Math.max(0, abstains.length - (profile === "full" ? limit : Math.min(limit, 50))) } } });
  return finish(pack);
}

export function buildUnknownsOperation(input: SymbolInput): { pack: Json; json: string } {
  const runRoot = absolute(input.runRoot); const profile = input.profile === "full" ? "full" : "consume"; const limit = bounded(input.limit, 200, 1, 5000);
  let target: Json | null = null; let targetNode: GraphNode | undefined; let targetName = ""; let targetFile = input.filePath ? POSIX(input.filePath) : "";
  const nearFiles = new Set<string>();
  if (input.symbolId || (input.filePath && Number.isFinite(input.line))) {
    const resolved = resolveTarget(input); targetNode = resolved.node; target = targetView(resolved.node, input.line); targetName = String(resolved.node.name || ""); targetFile = resolved.node.file; nearFiles.add(targetFile);
    // Name-only abstain rows cannot identify one definition under collisions. Restrict incoming
    // name matches to files already proven to contain callers of this exact symbol.
    const callers = whoCallsManyFromCallsV1Streamed(runRoot, [{ symbolId: resolved.node.symbolId, calleeNameHint: resolved.node.name }], limit,
      { includeDispatch: true, includeAbstainRows: true, includeDefinitionRows: true }).get(resolved.node.symbolId)!;
    for (const row of callers.definitionCallers?.rows || []) if (row.callerDefFile) nearFiles.add(String(row.callerDefFile));
    for (const row of callers.dispatchCallers?.definitionRows?.rows || []) if (row.callerDefFile) nearFiles.add(String(row.callerDefFile));
  }
  if (!targetFile && !targetName) throw new Error("unknowns requires --symbol, --file, or --file with --line");
  const rows: Json[] = []; const abstainsPath = path.join(runRoot, "calls/v1/calls_abstains.ndjson");
  if (!fs.existsSync(abstainsPath)) throw new Error(`OPS_ARTIFACT_MISSING: ${abstainsPath}`);
  forEachNdjsonStreamed(abstainsPath, (row) => {
    const file = String(row.callSite?.file || ""); const matches = targetName
      ? (String(row.calleeText || "") === targetName && nearFiles.has(file)) || file === targetFile
      : file === targetFile;
    if (matches) rows.push({ reason: String(row.reason || "unknown"), file, line: Number(row.callSite?.startLine), callKind: String(row.callSite?.callKind || ""), calleeText: String(row.calleeText || ""), callerSymbolId: String(row.caller?.symbolId || "") });
  });
  rows.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.reason.localeCompare(b.reason)); const byReason: Record<string, number> = {}; const byFile: Record<string, number> = {};
  for (const row of rows) { increment(byReason, row.reason); increment(byFile, row.file); }
  const cap = profile === "full" ? limit : Math.min(limit, 50); const pack = basePack(runRoot, "unknowns", profile, target, targetNode);
  Object.assign(pack, { hop1: [], hop2: [], abstains: { total: rows.length, rollups: { byReason: sortedObject(byReason), byFile: sortedObject(byFile) }, coordinateRows: rows.slice(0, cap) },
    limits: { abstains: { total: rows.length, returned: Math.min(rows.length, cap), truncated: rows.length > cap, beyond: Math.max(0, rows.length - cap) } } });
  return finish(pack);
}

export function buildSafeDeleteOperation(input: SymbolInput): { pack: Json; json: string } {
  const result = buildWhoCallsOperation(input); result.pack.operation = { name: "safe-delete" };
  const callerCount = Number(result.pack.limits?.hop1?.total || 0); const dispatchCount = Number(result.pack.limits?.dispatch?.total || 0);
  const abstainCount = Number(result.pack.abstains?.total ?? result.pack.limits?.abstains?.total ?? 0); const reasons: string[] = [];
  if (dispatchCount) reasons.push("dispatch_candidates_require_judgement"); if (abstainCount) reasons.push("nearby_typed_abstains_require_judgement");
  const status = callerCount > 0 ? "has_callers" : reasons.length ? "unknowable" : "no_proven_callers";
  result.pack.verdict = { status, noProvenCallers: callerCount === 0, cannotProveSafe: true, reasons: callerCount > 0 ? ["proven_callers_exist"] : [...reasons, "external_callers_not_knowable_from_repo_graph"] };
  return finish(result.pack);
}

interface DiffFile { file: string; lines: number[] }
export interface DecodedUnifiedDiff { text: string; encoding: "utf8" | "utf8_bom" | "utf16le" | "utf16be"; hadBom: boolean }

function decodeUtf16Be(value: Buffer): string {
  const swapped = Buffer.allocUnsafe(value.length - (value.length % 2));
  for (let index = 0; index + 1 < value.length; index += 2) { swapped[index] = value[index + 1]!; swapped[index + 1] = value[index]!; }
  return swapped.toString("utf16le");
}

export function decodeUnifiedDiff(value: Buffer): DecodedUnifiedDiff {
  let encoding: DecodedUnifiedDiff["encoding"] = "utf8"; let hadBom = false; let text = "";
  if (value.length >= 2 && value[0] === 0xff && value[1] === 0xfe) { encoding = "utf16le"; hadBom = true; text = value.subarray(2).toString("utf16le"); }
  else if (value.length >= 2 && value[0] === 0xfe && value[1] === 0xff) { encoding = "utf16be"; hadBom = true; text = decodeUtf16Be(value.subarray(2)); }
  else if (value.length >= 3 && value[0] === 0xef && value[1] === 0xbb && value[2] === 0xbf) { encoding = "utf8_bom"; hadBom = true; text = value.subarray(3).toString("utf8"); }
  else {
    const sample = value.subarray(0, Math.min(value.length, 8192)); let evenNuls = 0; let oddNuls = 0; let pairs = 0;
    for (let index = 0; index + 1 < sample.length; index += 2) { pairs += 1; if (sample[index] === 0) evenNuls += 1; if (sample[index + 1] === 0) oddNuls += 1; }
    if (pairs && oddNuls / pairs >= 0.2 && evenNuls / pairs < 0.1) { encoding = "utf16le"; text = value.toString("utf16le"); }
    else if (pairs && evenNuls / pairs >= 0.2 && oddNuls / pairs < 0.1) { encoding = "utf16be"; text = decodeUtf16Be(value); }
    else text = value.toString("utf8");
  }
  return { text: text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n"), encoding, hadBom };
}

export function parseUnifiedDiff(diffText: string): DiffFile[] {
  // Changed lines are attributed in OLD-file coordinates so they line up with the pre-edit substrate graph
  // (whose def ranges are old-file coords). Deletions record their old line; a pure insertion is attributed to
  // the def enclosing the insertion point (the last old line seen), NOT to whatever def happens to sit at the
  // shifted NEW-file line number \u2014 that new-file-vs-old-graph mismatch mis-attributes insertions to neighbouring
  // defs once an earlier insertion shifts subsequent line numbers. anchor = the running old-file position.
  const byFile = new Map<string, Set<number>>(); let current = ""; let oldLine = 0; let anchor = 0; let active = false;
  for (const rawLine of diffText.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n")) {
    if (rawLine.startsWith("+++ ")) { const candidate = rawLine.slice(4).trim().replace(/^b\//, ""); current = candidate === "/dev/null" ? "" : POSIX(candidate); if (current && !byFile.has(current)) byFile.set(current, new Set()); active = false; continue; }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(rawLine); if (hunk) { oldLine = Number(hunk[1]); anchor = Math.max(1, oldLine - 1); active = current !== ""; continue; }
    if (!current || !active || rawLine.startsWith("diff --git") || rawLine.startsWith("--- ")) continue;
    if (rawLine.startsWith("+")) { byFile.get(current)!.add(anchor); /* insertion: attribute to enclosing old position; no old line consumed */ }
    else if (rawLine.startsWith("-")) { byFile.get(current)!.add(oldLine); anchor = oldLine; oldLine += 1; /* deletion: the def at this old line changed */ }
    else { anchor = oldLine; oldLine += 1; /* context: advance old counter; becomes the running insertion anchor */ }
  }
  return [...byFile.entries()].map(([file, lines]) => ({ file, lines: [...lines].sort((a, b) => a - b) })).sort((a, b) => a.file.localeCompare(b.file));
}

function compactEditCheckCoordinates(pack: Json): void {
  const files = new Set<string>(); const add = (value: unknown): void => { const file = String(value || ""); if (file) files.add(file); };
  for (const row of pack.changedDefinitions || []) {
    add(row.file); for (const caller of row.callers || []) add(caller.callerDefFile); for (const file of row.untouchedCallerFiles || []) add(file);
    for (const dispatch of row.dispatch || []) { add(dispatch.callerDefFile); add(dispatch.implementorDefFile); }
    for (const abstain of row.abstains?.coordinateRows || []) add(abstain.file);
    for (const file of Object.keys(row.abstains?.rollups?.byFileTop10 || {})) add(file);
  }
  for (const group of pack.sameNameCollisionGroups || []) {
    for (const row of group.changedDefinitions || []) add(row.file); for (const row of group.sameNameOtherDefs || []) add(row.file);
  }
  const fileTable = [...files].sort(); const refs = new Map(fileTable.map((file, index) => [file, index])); const ref = (value: unknown): number | null => refs.get(String(value || "")) ?? null;
  const replaceFile = (row: Json, key: string, refKey: string): void => { if (row[key]) { row[refKey] = ref(row[key]); delete row[key]; } };
  pack.fileTable = fileTable; pack.coordinateEncoding = { fileRef: "zero-based index into fileTable; combine with the adjacent definition line" };
  pack.diff.touchedFileCount = (pack.diff.touchedFiles || []).length; delete pack.diff.touchedFiles;
  for (const row of pack.changedDefinitions || []) {
    replaceFile(row, "file", "fileRef");
    for (const caller of row.callers || []) replaceFile(caller, "callerDefFile", "fileRef");
    for (const dispatch of row.dispatch || []) { replaceFile(dispatch, "callerDefFile", "callerFileRef"); replaceFile(dispatch, "implementorDefFile", "implementorFileRef"); }
    for (const abstain of row.abstains?.coordinateRows || []) replaceFile(abstain, "file", "fileRef");
    if (row.abstains?.rollups?.byFileTop10) {
      row.abstains.rollups.byFileTop10 = Object.entries(row.abstains.rollups.byFileTop10).map(([file, count]) => ({ fileRef: ref(file), count }));
    }
  }
  for (const group of pack.sameNameCollisionGroups || []) {
    for (const row of group.changedDefinitions || []) replaceFile(row, "file", "fileRef");
    for (const row of group.sameNameOtherDefs || []) replaceFile(row, "file", "fileRef");
  }
}

export interface EditCheckInput { runRoot: string; diffPath?: string; diffFromGit?: string; limit?: number; profile?: ContextPackProfile }
export function buildEditCheckOperation(input: EditCheckInput): { pack: Json; json: string } {
  const runRoot = absolute(input.runRoot); const profile = input.profile === "full" ? "full" : "consume"; const limit = bounded(input.limit, 200, 1, 5000);
  if (Boolean(input.diffPath) === Boolean(input.diffFromGit)) throw new Error("edit-check requires exactly one of --diff <file> or --diff-from-git <repo-cwd>");
  let raw: Buffer; let source: string;
  if (input.diffFromGit) {
    const repoCwd = absolute(input.diffFromGit); const result = spawnSync("git", ["-c", `safe.directory=${POSIX(repoCwd)}`, "diff", "--no-ext-diff", "--binary", "HEAD", "--"],
      { cwd: repoCwd, encoding: "buffer", maxBuffer: 256 * 1024 * 1024, windowsHide: true });
    if (result.error || result.status !== 0) throw new Error(`EDIT_CHECK_GIT_DIFF_FAILED: cwd=${repoCwd}: ${result.error?.message || Buffer.from(result.stderr || []).toString("utf8")}`);
    raw = Buffer.from(result.stdout || []); source = `git:${POSIX(repoCwd)}`;
  } else { const diffPath = absolute(input.diffPath!); raw = fs.readFileSync(diffPath); source = POSIX(diffPath); }
  const decoded = decodeUnifiedDiff(raw); const nonempty = decoded.text.trim().length > 0; const touched = parseUnifiedDiff(decoded.text);
  const touchedFiles = new Set(touched.map((row) => row.file)); const definitions = new Map<string, GraphNode>(); const changedLinesByDefinition = new Map<string, Set<number>>();
  const pointInputs = touched.flatMap((file) => file.lines.map((line) => ({ filePath: file.file, line })));
  const resolvedPoints = resolveSymbolsAtPointsFromMergedStream(runRoot, pointInputs);
  for (const point of pointInputs) {
    const resolved = resolvedPoints.get(`${point.filePath}:${point.line}:`); if (!resolved?.lookup.ok || !resolved.node) continue;
    definitions.set(resolved.node.symbolId, resolved.node); const lines = changedLinesByDefinition.get(resolved.node.symbolId) || new Set<number>(); lines.add(point.line); changedLinesByDefinition.set(resolved.node.symbolId, lines);
  }
  const targets: CallsV1BatchTarget[] = [...definitions.values()].map((node) => ({ symbolId: node.symbolId, calleeNameHint: node.name }));
  const queried = targets.length ? whoCallsManyFromCallsV1Streamed(runRoot, targets, 5000, { includeDispatch: true, includeAbstainRows: true, includeDefinitionRows: true }) : new Map<string, Json>();
  const definitionChanged = [...definitions.values()].filter((node) => {
    const range = node.definitionRange ?? node.range; return Boolean(range && [...(changedLinesByDefinition.get(node.symbolId) || [])].some((line) => range.startLine <= line && line <= range.endLine));
  });
  const definitionChangedIds = new Set(definitionChanged.map((node) => node.symbolId));
  const collisions = sameNameDefinitionsForTargetsFromMergedStream(runRoot, definitionChanged.map((node) => ({ symbolId: node.symbolId, name: node.name })), 50);
  const changedDefinitions: Json[] = [];
  for (const node of [...definitions.values()].sort((a, b) => a.file.localeCompare(b.file) || Number(a.definitionRange?.startLine || 0) - Number(b.definitionRange?.startLine || 0))) {
    const result = queried.get(node.symbolId)!; const callerMeta = result.definitionCallers || { total: 0, rows: [], callerFiles: [], truncated: false };
    const allCallers = callerMeta.rows || []; const callerFiles = [...new Set((callerMeta.callerFiles || allCallers.map((row: Json) => row.callerDefFile)).map(String).filter(Boolean))].sort();
    const untouchedCallerFiles = callerFiles.filter((file) => !touchedFiles.has(file)); const allDispatch = result.dispatchCallers?.definitionRows?.rows || [];
    const allAbstains = result.typedAbstains?.rows || []; const callerCap = profile === "full" ? limit : Math.min(limit, 30);
    const dispatchCap = profile === "full" ? limit : Math.min(limit, 20); const abstainCap = profile === "full" ? limit : Math.min(limit, 20);
    const isDefinitionChanged = definitionChangedIds.has(node.symbolId);
    const collision = collisions.get(node.symbolId) || { count: 0, returned: 0, truncated: false, beyond: 0, rows: [] };
    const byReason: Record<string, number> = {}; const nearFiles = new Set<string>([node.file, ...callerFiles]);
    for (const row of allAbstains) increment(byReason, row.reason);
    const nearAbstains = allAbstains.filter((row: Json) => nearFiles.has(String(row.file || "")));
    const abstains = profile === "full" ? allAbstains.slice(0, abstainCap) : { total: Number(result.typedAbstains?.total || allAbstains.length),
      rollups: { byReason: sortedObject(byReason) },
      coordinateRows: nearAbstains.slice(0, abstainCap).map((row: Json) => ({ reason: row.reason, file: row.file, line: row.line })) };
    const callerTotal = Number(callerMeta.total || allCallers.length); const dispatchTotal = Number(result.dispatchCallers?.definitionRows?.total || allDispatch.length);
    const abstainTotal = Number(result.typedAbstains?.total || allAbstains.length);
    const callers = profile === "full" ? allCallers.slice(0, callerCap) : allCallers.slice(0, callerCap).map((row: Json) => ({ callerDefFile: row.callerDefFile, callerDefLine: row.callerDefLine }));
    const dispatch = profile === "full" ? allDispatch.slice(0, dispatchCap) : [];
    const callerTruncated = Boolean(callerMeta.truncated) || callerTotal > callerCap; const callersBeyond = Math.max(0, callerTotal - Math.min(allCallers.length, callerCap));
    const dispatchTruncated = Boolean(result.dispatchCallers?.definitionRows?.truncated) || dispatchTotal > dispatchCap;
    if (profile === "full") changedDefinitions.push({ ...targetView(node), definitionChanged: isDefinitionChanged,
      sameNameOtherDefs: collision.rows.map(({ file, line, kind, stack }) => ({ file, line, kind, stack })), sameNameOtherDefsCount: collision.count,
      callers, callerTotal, callersTruncated: callerTruncated, callersBeyond, untouchedCallerFiles, dispatch, dispatchTotal, dispatchTruncated,
      abstains, abstainTotal, completeAgainstProvenCallers: untouchedCallerFiles.length === 0,
      sameNameOtherDefsTruncated: collision.truncated, sameNameOtherDefsBeyond: collision.beyond });
    else {
      const compact: Json = { file: node.file, line: (node.definitionRange ?? node.range)?.startLine ?? null, name: node.name,
        definitionChanged: isDefinitionChanged, callerTotal, completeAgainstProvenCallers: untouchedCallerFiles.length === 0 };
      if (isDefinitionChanged) Object.assign(compact, { symbolId: node.symbolId, sameNameOtherDefsCount: collision.count,
        sameNameOtherDefsRef: collision.count ? `sameNameCollisionGroups:${String(node.name || "")}` : null });
      if (callers.length && (isDefinitionChanged || untouchedCallerFiles.length > 0)) compact.callers = callers;
      if (callerTruncated && (isDefinitionChanged || untouchedCallerFiles.length > 0)) Object.assign(compact, { callersTruncated: true, callersBeyond });
      if (untouchedCallerFiles.length) compact.untouchedCallerFiles = untouchedCallerFiles;
      if (dispatchTotal) Object.assign(compact, { dispatchFamilyRollups: { dispatch_implements: dispatchTotal }, dispatchTotal,
        runtimeTargetProven: false, ...(dispatchTruncated ? { dispatchTruncated: true } : {}) });
      if (abstainTotal) Object.assign(compact, { abstains, abstainTotal });
      changedDefinitions.push(compact);
    }
  }
  const collisionGroups: Json[] = [];
  if (profile === "consume") {
    const byName = new Map<string, GraphNode[]>(); for (const node of definitionChanged) { const name = String(node.name || ""); if (!name) continue; const list = byName.get(name) || []; list.push(node); byName.set(name, list); }
    for (const [name, nodes] of [...byName.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const selected = nodes.sort((a, b) => a.file.localeCompare(b.file) || Number(a.definitionRange?.startLine || 0) - Number(b.definitionRange?.startLine || 0))[0]!;
      const census = collisions.get(selected.symbolId) || { count: 0, returned: 0, truncated: false, beyond: 0, rows: [] };
      const multipleSameNameDefinitionsChanged = nodes.length > 1;
      if (!census.count && !multipleSameNameDefinitionsChanged) continue;
      collisionGroups.push({ name, changedDefinitions: nodes.map((node) => ({ file: node.file, line: (node.definitionRange ?? node.range)?.startLine ?? null, kind: node.kind, stack: node.stack })),
        sameNameOtherDefs: census.rows.map(({ file, line, kind, stack }) => ({ file, line, kind, stack })), count: census.count,
        returned: census.returned, truncated: census.truncated, beyond: census.beyond,
        ...(multipleSameNameDefinitionsChanged ? { risk: "multiple_same_name_definitions_changed", requiresJudgement: true } : {}) });
    }
  }
  let diagnostic: string | null = null;
  if (nonempty && touched.length === 0) diagnostic = `nonempty_diff_parsed_zero_files; encoding=${decoded.encoding}; expected unified diff headers (+++ and @@)`;
  else if (nonempty && definitions.size === 0) diagnostic = `nonempty_diff_resolved_zero_definitions; encoding=${decoded.encoding}; parsedFiles=${touched.length}; verify diff paths/format and substrate coverage`;
  const allChangedDefinitions = changedDefinitions; const incomplete = allChangedDefinitions.filter((row) => !row.completeAgainstProvenCallers);
  const presentedDefinitions = profile === "full" ? allChangedDefinitions : allChangedDefinitions.filter((row) => row.definitionChanged || !row.completeAgainstProvenCallers || Number(row.dispatchTotal || 0) > 0 || Number(row.abstainTotal || 0) > 0);
  const summarizedCompleteDefinitions = allChangedDefinitions.length - presentedDefinitions.length;
  const pack = basePack(runRoot, "edit-check", profile, null);
  const collisionRiskGroups = collisionGroups.filter((group) => group.requiresJudgement === true);
  const hasJudgementRows = allChangedDefinitions.some((row) => Number(row.abstainTotal ?? row.abstains?.total ?? row.abstains?.length ?? 0) > 0 || Number(row.dispatchTotal || 0) > 0);
  Object.assign(pack, { hop1: [], hop2: [], diff: { source, encoding: decoded.encoding, hadBom: decoded.hadBom, touchedFiles: [...touchedFiles].sort(), changedLineCount: touched.reduce((sum, row) => sum + row.lines.length, 0), ...(diagnostic ? { error: diagnostic } : {}) },
    changedDefinitions: presentedDefinitions, ...(profile === "consume" ? { sameNameCollisionGroups: collisionGroups,
      changedDefinitionRollup: { total: allChangedDefinitions.length, presented: presentedDefinitions.length, summarizedCompleteNoJudgement: summarizedCompleteDefinitions,
        summaryRule: "Definitions with every proven caller file touched and no declaration change, dispatch, or abstain are counted here rather than repeated as empty rows." } } : {}),
    verdict: { status: diagnostic ? "unable_to_verify" : incomplete.length || collisionRiskGroups.length ? "incomplete" : allChangedDefinitions.length ? "no_missing_proven_caller_files" : "no_changed_definitions",
      cannotProveComplete: Boolean(diagnostic) || hasJudgementRows || collisionRiskGroups.length > 0,
      definitionsChecked: allChangedDefinitions.length, definitionsWithUntouchedCallers: incomplete.length,
      sameNameCollisionRiskGroups: collisionRiskGroups.length },
    limits: { changedDefinitions: { total: allChangedDefinitions.length, returned: presentedDefinitions.length, truncated: false, beyond: 0,
      summarized: summarizedCompleteDefinitions } } });
  if (profile === "consume") compactEditCheckCoordinates(pack);
  return finish(pack, profile === "consume");
}

function headlineCounts(pack: Json): string {
  const operation = String(pack.operation?.name || "unknown");
  if (operation === "edit-check") return `definitions=${Number(pack.verdict?.definitionsChecked || 0)} untouchedCallerFiles=${(pack.changedDefinitions || []).reduce((sum: number, row: Json) => sum + Number(row.untouchedCallerFiles?.length || 0), 0)}`;
  if (operation === "what-it-calls") return `callees=${Number(pack.limits?.callees?.total || 0)} externals=${Number(pack.limits?.externals?.total || 0)}`;
  if (operation === "unknowns") return `abstains=${Number(pack.limits?.abstains?.total || pack.abstains?.total || 0)} sameNameOtherDefs=${Number(pack.sameNameOtherDefsCount || 0)}`;
  return `hop1=${Number(pack.limits?.hop1?.total || 0)} dispatch=${Number(pack.limits?.dispatch?.total || 0)} abstains=${Number(pack.limits?.abstains?.total || pack.abstains?.total || 0)} sameNameOtherDefs=${Number(pack.sameNameOtherDefsCount || 0)}`;
}

export function writeOperationOutput(result: { pack: Json; json: string }, outPathInput: string): string {
  const outPath = absolute(outPathInput); fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const temporary = `${outPath}.tmp-${process.pid}`; fs.writeFileSync(temporary, result.json); fs.renameSync(temporary, outPath);
  const target = result.pack.target ? `${result.pack.target.name || "<anonymous>"}@${result.pack.target.file}:${result.pack.target.line}` : `changed-definitions:${Number(result.pack.verdict?.definitionsChecked || 0)}`;
  return [
    `operation=${String(result.pack.operation?.name || "unknown")}`,
    `target=${target}`,
    `headline=${headlineCounts(result.pack)}`,
    `verdict=${String(result.pack.verdict?.status || "not_applicable")}`,
    `outPath=${POSIX(outPath)} tokenEstimate=${Number(result.pack.size?.tokenEstimate || 0)}`,
  ].join("\n") + "\n";
}

export function cli(argv = process.argv.slice(2)): void {
  const args = argv.filter((arg) => arg !== "--"); const operation = args[0] as OperationName;
  const value = (name: string): string | undefined => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
  const runRoot = value("--run"); if (!runRoot) throw new Error("akasha:ops:v0 requires --run <root>");
  const profileArg = value("--profile"); if (profileArg && profileArg !== "consume" && profileArg !== "full" && profileArg !== "minimal") throw new Error("--profile must be consume|full|minimal");
  const common: SymbolInput = { runRoot, ...(value("--symbol") ? { symbolId: value("--symbol") } : {}), ...(value("--file") ? { filePath: value("--file") } : {}),
    ...(value("--line") ? { line: Number(value("--line")) } : {}), ...(value("--col") ? { column: Number(value("--col")) } : {}),
    ...(value("--limit") ? { limit: Number(value("--limit")) } : {}), ...(profileArg ? { profile: profileArg } : {}) };
  let result: { pack: Json; json: string };
  switch (operation) {
    case "who-calls": result = buildWhoCallsOperation(common); break;
    case "what-it-calls": result = buildWhatItCallsOperation(common); break;
    case "blast-radius": result = buildBlastRadiusOperation({ ...common, ...(value("--hops") ? { hops: Number(value("--hops")) } : {}) }); break;
    case "safe-delete": result = buildSafeDeleteOperation(common); break;
    case "unknowns": result = buildUnknownsOperation(common); break;
    case "edit-check": { const diffPath = value("--diff"); const diffFromGit = value("--diff-from-git"); result = buildEditCheckOperation({ runRoot, ...(diffPath ? { diffPath } : {}), ...(diffFromGit ? { diffFromGit } : {}),
      ...(common.limit != null ? { limit: common.limit } : {}), ...(common.profile ? { profile: common.profile } : {}) }); break; }
    default: throw new Error("usage: akasha:ops:v0 <who-calls|what-it-calls|blast-radius|safe-delete|edit-check|unknowns> --run <root> [--symbol <id>|--file <file> --line <line>] [--hops N] [--diff file|--diff-from-git repo-cwd] [--limit N] [--profile consume|full|minimal] [--out file]");
  }
  const outPath = value("--out"); process.stdout.write(outPath ? writeOperationOutput(result, outPath) : result.json);
}

const invokedDirect = (() => { try { return Boolean(process.argv[1] && /akasha-ops-v0\.(?:ts|cjs)$/.test(POSIX(process.argv[1]))); } catch { return false; } })();
if (invokedDirect) cli();
