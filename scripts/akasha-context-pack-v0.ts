// Akasha Context Pack v0 — deterministic, bounded, caller-definition-first context.
//
// Reads only existing scanned artifacts. Proven rows come from calls/v1; dispatch membership and
// typed abstains stay separate and explicitly require judgement. No inference and no repo-specific
// paths live here.

import fs from "node:fs";
import path from "node:path";
import {
  resolveSymbolFromMergedStream,
  sameNameDefinitionsForTargetsFromMergedStream,
  whoCallsManyFromCallsV1Streamed,
  type GraphNode,
  type CallsV1BatchTarget,
} from "./akasha-call-graph-v0";

type Json = Record<string, any>;
const ROOT = process.cwd();
const STACKS = ["typescript", "rust", "python"] as const;

export interface ContextPackInput {
  runRoot: string;
  filePath: string;
  line: number;
  column?: number;
  hops?: number;
  limit?: number;
  profile?: "consume" | "full" | "minimal";
}

export type ContextPackProfile = "consume" | "full" | "minimal";
const CONSUME_HOP2_CAP = 50;
const CONSUME_DISPATCH_CAP = 20;
const CONSUME_ABSTAIN_COORDINATE_CAP = 50;
const SAME_NAME_OTHER_DEFS_CAP = 50;
// PACK-TRIM-V1: caps for the FIRST_EDIT delivery profile. sameNameOtherDefs is deliberately NOT
// capped further here -- it is the collision guard and is measured, never trimmed for tokens.
const MINIMAL_DISPATCH_CAP = 10;
const MINIMAL_ABSTAIN_COORDINATE_CAP = 10;
export const SAME_NAME_TRUST_LINE = "Same-name definitions are SAME-NAME CANDIDATES; their relationship is unresolved without positive identity evidence. For an existing plan, its frozen candidate role and operation state are authoritative; generic name matches do not override them.";

function readJson(fp: string): Json | null {
  if (!fs.existsSync(fp)) return null;
  try { return JSON.parse(fs.readFileSync(fp, "utf8")); }
  catch (error) { throw new Error(`CONTEXT_PACK_ARTIFACT_READ_FAILED: ${fp}: ${error instanceof Error ? error.message : String(error)}`); }
}

function absoluteRunRoot(input: string): string { return path.isAbsolute(input) ? path.resolve(input) : path.resolve(ROOT, input); }
function clamp(value: unknown, fallback: number, min: number, max: number): number {
  const number = Number(value); return Number.isFinite(number) ? Math.max(min, Math.min(max, Math.trunc(number))) : fallback;
}
function sortDefinitionRows(rows: Json[]): Json[] {
  return rows.sort((a, b) => String(a.callerDefFile || "").localeCompare(String(b.callerDefFile || ""))
    || Number(a.callerDefLine || 0) - Number(b.callerDefLine || 0)
    || String(a.callerSymbolId || "").localeCompare(String(b.callerSymbolId || ""))
    || String(a.via?.symbolId || "").localeCompare(String(b.via?.symbolId || "")));
}
function sortDispatchRows(rows: Json[]): Json[] {
  return rows.sort((a, b) => String(a.implementorDefFile || "").localeCompare(String(b.implementorDefFile || ""))
    || Number(a.implementorDefLine || 0) - Number(b.implementorDefLine || 0)
    || String(a.callerSymbolId || "").localeCompare(String(b.callerSymbolId || ""))
    || String(a.via?.symbolId || "").localeCompare(String(b.via?.symbolId || "")));
}

function increment(rollup: Record<string, number>, key: unknown, amount = 1): void {
  const normalized = String(key || "unknown");
  rollup[normalized] = (rollup[normalized] || 0) + amount;
}

function sortedRollup(rollup: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(rollup).sort(([a], [b]) => a.localeCompare(b)));
}

function abstainConsumeView(rows: Json[], nearFiles: Set<string>, cap: number): { value: Json; eligible: number } {
  const byReason: Record<string, number> = {}; const byFile: Record<string, number> = {};
  for (const row of rows) { increment(byReason, row.reason); increment(byFile, row.file); }
  const byFileTop10 = Object.fromEntries(Object.entries(byFile)
    .sort(([fileA, countA], [fileB, countB]) => countB - countA || fileA.localeCompare(fileB)).slice(0, 10));
  const coordinateRows = rows.filter((row) => nearFiles.has(String(row.file || "")));
  return { eligible: coordinateRows.length, value: {
    total: rows.length,
    rollups: { byReason: sortedRollup(byReason), byFileTop10, distinctFiles: Object.keys(byFile).length },
    coordinateRows: coordinateRows.slice(0, cap),
  } };
}

export function contextPackProvenance(runRoot: string): Json {
  const source = readJson(path.join(runRoot, "akasha-repo-source.v0.json"));
  const resolved = source?.resolvedRepoInput || source || {};
  return {
    sourceCommit: resolved.sourceCommit ?? null,
    sourceDirty: typeof resolved.sourceDirty === "boolean" ? resolved.sourceDirty : null,
    capturedAt: resolved.capturedAt ?? null,
    runRoot: runRoot.replace(/\\/g, "/"),
  };
}

export function contextPackCoverage(runRoot: string): Json {
  let configsIndexed = 0; let configsFailed = 0; let configsSeen = false;
  const stacks: Json[] = [];
  for (const stack of STACKS) {
    const candidates = [
      path.join(runRoot, `language-substrate/${stack}/merged/v1/language_substrate_summary.json`),
      path.join(runRoot, `language-substrate/${stack}/scip-overlay/v1/language_substrate_summary.json`),
      path.join(runRoot, `language-substrate/${stack}/base/v1/language_substrate_summary.json`),
    ];
    const summary = candidates.map(readJson).find(Boolean);
    if (!summary) continue;
    const indexed = Number(summary.configsIndexed); const failed = Number(summary.configsFailed);
    if (Number.isFinite(indexed) || Number.isFinite(failed)) {
      configsSeen = true; configsIndexed += Number.isFinite(indexed) ? indexed : 0; configsFailed += Number.isFinite(failed) ? failed : 0;
    }
    stacks.push({ stack, evidenceTier: summary.substrateEvidenceTier ?? summary.semanticEvidenceTier ?? "unknown",
      configsIndexed: Number.isFinite(indexed) ? indexed : null, configsFailed: Number.isFinite(failed) ? failed : null });
  }
  return { configsIndexed: configsSeen ? configsIndexed : null, configsFailed: configsSeen ? configsFailed : null,
    stacks, canPresentAsCompleteGraph: false };
}

export function contextPackTrustContract(): Json {
  return {
    machine: { provenRows: "no_reverification_required", abstains: "judgement_required", dispatch: "judgement_required",
      sameNameOtherDefs: "unrelated_do_not_modify", canPresentAsCompleteGraph: false },
    human: `Proven rows need no re-verification; abstains and dispatch candidates require judgement. ${SAME_NAME_TRUST_LINE}`,
  };
}

export function contextPackCollisionBlock(runRoot: string, node: GraphNode, cap = SAME_NAME_OTHER_DEFS_CAP): Json {
  const census = sameNameDefinitionsForTargetsFromMergedStream(runRoot, [{ symbolId: node.symbolId, name: node.name }], cap).get(node.symbolId)
    || { count: 0, returned: 0, truncated: false, beyond: 0, rows: [] };
  return { sameNameOtherDefs: census.rows.map(({ file, line, kind, stack }) => ({ file, line, kind, stack })), sameNameOtherDefsCount: census.count,
    sameNameOtherDefsLimit: { cap, returned: census.returned, truncated: census.truncated, beyond: census.beyond } };
}

function abstainRows(result: Json, hop: number, via: Json | null): Json[] {
  const total = Number(result.typedAbstains?.total || 0); const families = result.typedAbstains?.families || {};
  return (result.typedAbstains?.rows || []).map((row: Json) => ({ reason: row.reason, file: row.file, line: row.line,
    callKind: row.callKind, calleeText: row.calleeText, hop, ...(via ? { via } : {}),
    countRollups: { reason: Number(families[row.reason] || 0), target: total } }));
}

export function stableContextPackJson(pack: Json, compact = false): string {
  pack.size = pack.profile === "minimal"
    ? { bytes: 0, tokenEstimate: 0 }
    : { bytes: 0, tokenEstimate: 0, tokenEstimateMethod: "ceil(utf8_bytes/4)" };
  let output = "";
  for (let iteration = 0; iteration < 12; iteration += 1) {
    output = `${JSON.stringify(pack, null, compact ? undefined : 2)}\n`;
    const bytes = Buffer.byteLength(output, "utf8"); const tokenEstimate = Math.ceil(bytes / 4);
    if (pack.size.bytes === bytes && pack.size.tokenEstimate === tokenEstimate) return output;
    pack.size.bytes = bytes; pack.size.tokenEstimate = tokenEstimate;
  }
  return `${JSON.stringify(pack, null, compact ? undefined : 2)}\n`;
}

export function buildContextPack(input: ContextPackInput): { pack: Json; json: string } {
  const runRoot = absoluteRunRoot(input.runRoot);
  const hops = clamp(input.hops, 2, 1, 2); const limit = clamp(input.limit, 200, 1, 5000);
  const profile: ContextPackProfile = input.profile === "full" ? "full" : input.profile === "minimal" ? "minimal" : "consume";
  const lookupInput = { filePath: input.filePath.replace(/\\/g, "/"), line: input.line,
    ...(input.column != null ? { column: input.column } : {}) };
  const resolved = resolveSymbolFromMergedStream(runRoot, lookupInput);
  if (!resolved.lookup.ok) throw new Error(`CONTEXT_PACK_TARGET_${resolved.lookup.reason.toUpperCase()}: ${input.filePath}:${input.line}`);
  if (!resolved.node) throw new Error(`CONTEXT_PACK_TARGET_NOT_FOUND: ${input.filePath}:${input.line}`);
  const targetNode = resolved.node; const targetLine = (targetNode.definitionRange ?? targetNode.range)?.startLine ?? input.line;

  const direct = whoCallsManyFromCallsV1Streamed(runRoot,
    [{ symbolId: targetNode.symbolId, calleeNameHint: targetNode.name }], limit,
    { includeDispatch: true, includeAbstainRows: true, includeDefinitionRows: true }).get(targetNode.symbolId)!;
  const hop1Meta = direct.definitionCallers || { total: 0, returned: 0, truncated: false, rows: [] };
  const hop1All = (hop1Meta.rows || []).map((row: Json) => ({ callerDefFile: row.callerDefFile, callerDefLine: row.callerDefLine,
    callerName: row.callerName, callerSymbolId: row.callerSymbolId, callSites: row.callSites, confidence: row.confidence ?? "proven_static" }));
  const directDispatchMeta = direct.dispatchCallers?.definitionRows || { total: 0, returned: 0, truncated: false, rows: [] };
  const directDispatchAll = (directDispatchMeta.rows || []).map((row: Json) => ({ ...row, hop: 1 }));

  const viaBySymbol = new Map<string, Json>();
  for (const row of hop1All) viaBySymbol.set(String(row.callerSymbolId), { symbolId: row.callerSymbolId, file: row.callerDefFile, line: row.callerDefLine, name: row.callerName });
  for (const row of directDispatchAll) if (!viaBySymbol.has(String(row.callerSymbolId))) {
    viaBySymbol.set(String(row.callerSymbolId), { symbolId: row.callerSymbolId, file: row.callerDefFile, line: row.callerDefLine, name: row.callerName });
  }

  let hop2All: Json[] = []; let hop2Total = 0; let hop2SourceTruncated = false;
  let hop2DispatchAll: Json[] = []; let hop2DispatchTotal = 0; let hop2DispatchSourceTruncated = false;
  let allAbstains = abstainRows(direct, 1, null);
  if (hops === 2 && viaBySymbol.size) {
    const targets: CallsV1BatchTarget[] = [...viaBySymbol.values()].map((via) => ({ symbolId: via.symbolId, calleeNameHint: via.name }));
    const hop2Results = whoCallsManyFromCallsV1Streamed(runRoot, targets, limit,
      { includeDispatch: true, includeAbstainRows: true, includeDefinitionRows: true });
    for (const [symbolId, result] of hop2Results) {
      const via = viaBySymbol.get(symbolId)!; const definitionMeta = result.definitionCallers || { total: 0, returned: 0, truncated: false, rows: [] };
      hop2Total += Number(definitionMeta.total || 0); hop2SourceTruncated ||= Boolean(definitionMeta.truncated);
      hop2All.push(...(definitionMeta.rows || []).map((row: Json) => ({ callerDefFile: row.callerDefFile, callerDefLine: row.callerDefLine,
        callerName: row.callerName, callerSymbolId: row.callerSymbolId, callSites: row.callSites, confidence: row.confidence ?? "proven_static", via })));
      const dispatchMeta = result.dispatchCallers?.definitionRows || { total: 0, returned: 0, truncated: false, rows: [] };
      hop2DispatchTotal += Number(dispatchMeta.total || 0); hop2DispatchSourceTruncated ||= Boolean(dispatchMeta.truncated);
      hop2DispatchAll.push(...(dispatchMeta.rows || []).map((row: Json) => ({ ...row, hop: 2, via })));
      allAbstains.push(...abstainRows(result, 2, via));
    }
  }

  sortDefinitionRows(hop1All); sortDefinitionRows(hop2All);
  const dispatchAll = sortDispatchRows([...directDispatchAll, ...hop2DispatchAll]);
  allAbstains.sort((a, b) => String(a.file).localeCompare(String(b.file)) || Number(a.line) - Number(b.line) || String(a.reason).localeCompare(String(b.reason)));
  const section = (total: number, rows: Json[], sourceTruncated = false): Json => ({ total, returned: Math.min(rows.length, limit),
    truncated: sourceTruncated || total > limit, beyond: Math.max(0, total - Math.min(rows.length, limit)) });
  const dispatchTotal = Number(directDispatchMeta.total || 0) + hop2DispatchTotal;

  const hop1Limit = limit;
  const hop2Limit = profile === "minimal" ? 0 : profile === "consume" ? Math.min(limit, CONSUME_HOP2_CAP) : limit;
  const dispatchLimit = profile === "minimal" ? MINIMAL_DISPATCH_CAP : profile === "consume" ? Math.min(limit, CONSUME_DISPATCH_CAP) : limit;
  const abstainLimit = profile === "minimal" ? MINIMAL_ABSTAIN_COORDINATE_CAP : profile === "consume" ? Math.min(limit, CONSUME_ABSTAIN_COORDINATE_CAP) : limit;
  const dispatchFamilies: Record<string, number> = {};
  for (const row of dispatchAll) increment(dispatchFamilies, row.family);
  // Calls/v1 currently has one dispatch family. If an upstream per-target limit prevented rows
  // from being retained, its exact total still belongs to that declared family.
  const retainedDispatchFamilies = Object.values(dispatchFamilies).reduce((sum, count) => sum + count, 0);
  if (retainedDispatchFamilies < dispatchTotal) increment(dispatchFamilies, "dispatch_implements", dispatchTotal - retainedDispatchFamilies);
  const nearFiles = new Set<string>([String(targetNode.file || ""), ...hop1All.map((row) => String(row.callerDefFile || ""))]);
  const consumeAbstains = abstainConsumeView(allAbstains, nearFiles, abstainLimit);
  const dispatchValue = profile === "minimal"
    ? { total: dispatchTotal, rows: dispatchAll.slice(0, dispatchLimit).map((row) => ({ callerDefFile: row.callerDefFile, callerDefLine: row.callerDefLine, callerName: row.callerName })) }
    : profile === "consume"
      ? { familyRollups: sortedRollup(dispatchFamilies), rows: dispatchAll.slice(0, dispatchLimit) }
      : dispatchAll.slice(0, dispatchLimit);
  const abstainValue = profile === "minimal" || profile === "consume" ? consumeAbstains.value : allAbstains.slice(0, abstainLimit);

  const pack: Json = {
    schemaVersion: "akasha.context_pack.v0",
    profile,
    target: { symbolId: targetNode.symbolId, file: targetNode.file, line: targetLine, name: targetNode.name },
    ...contextPackCollisionBlock(runRoot, targetNode),
    zeroCallers: Number(hop1Meta.total || 0) === 0,
    provenance: profile === "minimal"
      ? { sourceCommit: contextPackProvenance(runRoot).sourceCommit, runRoot: runRoot.replace(/\\/g, "/") }
      : contextPackProvenance(runRoot),
    hop1: profile === "minimal"
      ? hop1All.slice(0, hop1Limit).map((row) => ({ callerDefFile: row.callerDefFile, callerDefLine: row.callerDefLine,
        callerName: row.callerName, callSiteCount: Array.isArray(row.callSites) ? row.callSites.length : 0 }))
      : hop1All.slice(0, hop1Limit),
    // Uniform across every proven row, so it is stated once instead of per row.
    ...(profile === "minimal" ? { hop1Confidence: "proven_static" } : {}),
    hop2: hops === 2 && profile !== "minimal" ? hop2All.slice(0, hop2Limit) : [],
    dispatch: dispatchValue,
    abstains: abstainValue,
    coverage: contextPackCoverage(runRoot),
    limits: { requestedHops: hops, rowLimit: limit,
      hop1: { total: Number(hop1Meta.total || 0), returned: Math.min(hop1All.length, hop1Limit),
        truncated: Boolean(hop1Meta.truncated) || Number(hop1Meta.total || 0) > hop1Limit,
        beyond: Math.max(0, Number(hop1Meta.total || 0) - Math.min(hop1All.length, hop1Limit)) },
      hop2: { total: hop2Total, returned: hops === 2 ? Math.min(hop2All.length, hop2Limit) : 0,
        truncated: hops === 2 && (hop2SourceTruncated || hop2Total > hop2Limit),
        beyond: hops === 2 ? Math.max(0, hop2Total - Math.min(hop2All.length, hop2Limit)) : 0 },
      dispatch: { total: dispatchTotal, returned: Math.min(dispatchAll.length, dispatchLimit),
        truncated: Boolean(directDispatchMeta.truncated) || hop2DispatchSourceTruncated || dispatchTotal > dispatchLimit,
        beyond: Math.max(0, dispatchTotal - Math.min(dispatchAll.length, dispatchLimit)) },
      abstains: profile === "consume"
        ? { total: allAbstains.length, coordinateEligible: consumeAbstains.eligible,
          returned: Math.min(consumeAbstains.eligible, abstainLimit), truncated: consumeAbstains.eligible > abstainLimit,
          beyond: Math.max(0, consumeAbstains.eligible - abstainLimit) }
        : section(allAbstains.length, allAbstains) },
    trustContract: profile === "minimal"
      ? `Proven rows need no re-verification; abstains and dispatch need judgement. ${SAME_NAME_TRUST_LINE}`
      : contextPackTrustContract(),
  };
  const json = stableContextPackJson(pack);
  return { pack, json };
}

export function cli(argv = process.argv.slice(2)): void {
  const args = argv.filter((arg) => arg !== "--");
  const value = (name: string): string | undefined => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
  const runRoot = value("--run"); const filePath = value("--file"); const line = Number(value("--line"));
  if (!runRoot || !filePath || !Number.isFinite(line)) throw new Error("usage: akasha:context-pack:v0 --run <root> --file <definition-file> --line <definition-line> [--hops 2] [--limit N] [--profile consume|full|minimal]");
  const columnArg = value("--col"); const hopsArg = value("--hops"); const limitArg = value("--limit"); const profileArg = value("--profile");
  if (profileArg && profileArg !== "consume" && profileArg !== "full" && profileArg !== "minimal") throw new Error(`invalid --profile ${profileArg}; expected consume|full|minimal`);
  const result = buildContextPack({ runRoot, filePath, line,
    ...(columnArg ? { column: Number(columnArg) } : {}), ...(hopsArg ? { hops: Number(hopsArg) } : {}),
    ...(limitArg ? { limit: Number(limitArg) } : {}), ...(profileArg ? { profile: profileArg } : {}) });
  process.stdout.write(result.json);
}

const invokedDirect = (() => { try { return Boolean(process.argv[1] && /akasha-context-pack-v0\.(?:ts|cjs)$/.test(process.argv[1].replace(/\\/g, "/"))); } catch { return false; } })();
if (invokedDirect) cli();
