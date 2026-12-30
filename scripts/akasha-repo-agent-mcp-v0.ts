import fs from "node:fs";
import { PACKAGE_VERSION } from "./lib/package-version-v1";
import path from "node:path";
import { stdin, stdout } from "node:process";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { buildContextPack } from "./akasha-context-pack-v0";
import { buildWhoCallsOperation } from "./akasha-ops-v0";
import { buildWhoImplementsOperation } from "./akasha-implements-op-v0";
import { forEachNdjsonStreamed } from "./lib/ndjson-stream-writer-v0";
import { serializeRepoAgentResponse } from "./lib/repo-agent-response-diet-v0";
import {normalizeChainResponse} from './lib/chain-response-contract-v3';
import { assertPublicSchema, assertOperationIdentifier, operationIdentifierRequestSchema, OPERATION_IDENTIFIER_KIND, PUBLIC_PLAN_CANDIDATE_LIST_SCHEMA, PUBLIC_PLAN_CANDIDATE_EXPLAIN_SCHEMA, PUBLIC_TARGET_RESOLVE_SCHEMA, PUBLIC_CAPABILITIES_SCHEMA, PUBLIC_OPERATION_INTENT_SCHEMA, PUBLIC_PATCH_INTENT_SCHEMA, PUBLIC_CUSTOM_PARAMETER_SCHEMA, PublicIntentRefusal } from "./lib/public-operation-schema-v1";
import { PUBLIC_CUSTOM_DEFINITION_SCHEMA } from "./lib/public-custom-parameters-v1";
import { publicErrorRecord, readPublicErrorRecord, PublicTransportRefusal } from "./lib/public-error-boundary-v1";
import { publicInit, publicOperation, publicScan, publicStatus, publicUnderstand } from "./akasha-public-runtime-v0";
import {PUBLIC_RUST_AUTHORIZATION_SCHEMA} from "./lib/rust-project-trust-v1";
import { containedPublicPath } from "./lib/public-target-v1";
import { CHAT_READ_MAX_LINES, CHAT_TOOL_NAMES } from "./lib/chat-surface-v1";
import * as pkgRuntime from "./lib/akasha-pkg-runtime-v0";
import {
  assertExecutableActivePlan,
  cancelActivePlan,
  readChatContextFile,
  updateActivePlan,
  writeActivePlan,
  type ChatContextEnvelope,
} from "./lib/chat-structural-intent-router-v1";

type Request = { id?: string | number | null; method?: string; params?: any };
type Tool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  _meta?: Record<string, unknown>;
  /** The description says everything; do not append the response-format note (the default surface, and text results). */
  plain?: boolean;
  run: (args: any) => unknown;
};
type Stratum = {
  id: string;
  relative: string;
  absolute: string;
  mediaType: string;
  declaredRows: number | null;
  source: "render_pack_section" | "language_symbol_table";
  provenance: string[];
};
const READ_ONLY_TOOL = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const STATE_WRITE_TOOL = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const REPO_WRITE_TOOL = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;
// In HUD conversational mode the tool cannot choose a mutation: it can only submit the exact READY plan
// that the human approved in a later turn. The runtime rechecks repository/index/thread/plan SHA and rolls
// back failed validation. Advertise that bounded approval capability separately so non-interactive Codex can
// invoke it; standalone MCP execution remains REPO_WRITE_TOOL and requires the host's normal approval gate.
const APPROVED_FROZEN_PLAN_TOOL = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const CORE4_OPERATIONS_FOR_MCP = new Set(["RENAME_SYMBOL", "MOVE_SYMBOL_OR_FILE", "CHANGE_CONTRACT_OR_SIGNATURE", "API_CALL_PATTERN_MIGRATION"]);
const slash = (value: string): string => value.replaceAll("\\", "/");
const artifactPath = (runRoot: string, relative: string): string => path.join(runRoot, ...relative.split("/"));

function readJson(file: string): any | null {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function renderPackStrata(runRoot: string): Stratum[] {
  const manifestRelative = "render-pack/v1/render_pack_manifest.v1.json";
  const manifest = readJson(artifactPath(runRoot, manifestRelative));
  const strata: Stratum[] = [];
  const sections = manifest?.sections && typeof manifest.sections === "object" ? manifest.sections : {};
  for (const [key, section] of Object.entries(sections) as Array<[string, any]>) {
    const sectionPath = slash(String(section?.path ?? key));
    const relative = sectionPath.startsWith("render-pack/") ? sectionPath : `render-pack/v1/${sectionPath}`;
    const id = path.posix.basename(sectionPath);
    strata.push({
      id,
      relative,
      absolute: artifactPath(runRoot, relative),
      mediaType: String(section?.mediaType ?? (relative.endsWith(".ndjson") ? "application/x-ndjson" : "application/json")),
      declaredRows: Number.isFinite(Number(section?.rowCount)) ? Number(section.rowCount) : null,
      source: "render_pack_section",
      provenance: Array.isArray(section?.provenance?.sourceArtifacts) ? section.provenance.sourceArtifacts.map((row: any) => slash(String(row?.path ?? row))).sort() : [],
    });
  }
  for (const artifact of languageArtifacts(runRoot, "language_symbols.ndjson")) {
    strata.push({ id: `language_symbols:${artifact.language}`, relative: artifact.relative, absolute: artifact.absolute, mediaType: "application/x-ndjson", declaredRows: null, source: "language_symbol_table", provenance: [artifact.relative] });
  }
  return strata.sort((a, b) => a.id.localeCompare(b.id));
}

function stringsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(slash(value));
  else if (Array.isArray(value)) for (const child of value) stringsIn(child, out);
  else if (value && typeof value === "object") for (const child of Object.values(value)) stringsIn(child, out);
  return out;
}

function rowMentionsFile(row: unknown, file: string): boolean {
  const wanted = slash(file).toLowerCase();
  return stringsIn(row).some((value) => value.toLowerCase() === wanted);
}

function scanStratum(stratum: Stratum, file?: string, sampleLimit = 5): { status: "SEARCHED" | "EXCLUDED"; hitCount: number; zeroHit: boolean; samples: any[]; reason?: string } {
  if (!fs.existsSync(stratum.absolute)) return { status: "EXCLUDED", hitCount: 0, zeroHit: true, samples: [], reason: "artifact_missing" };
  const samples: any[] = []; let hitCount = 0;
  const visit = (row: any, index: number): void => {
    if (file && !rowMentionsFile(row, file)) return;
    hitCount++;
    if (samples.length < sampleLimit) samples.push({ row, evidenceRef: { artifact: stratum.relative, row: index + 1 } });
  };
  try {
    if (stratum.mediaType.includes("ndjson") || stratum.relative.endsWith(".ndjson")) forEachNdjsonStreamed(stratum.absolute, visit);
    else if (stratum.mediaType.includes("json") || stratum.relative.endsWith(".json")) {
      const value = readJson(stratum.absolute);
      if (value === null) return { status: "EXCLUDED", hitCount: 0, zeroHit: true, samples: [], reason: "invalid_json" };
      if (Array.isArray(value)) value.forEach(visit); else visit(value, 0);
    } else return { status: "EXCLUDED", hitCount: 0, zeroHit: true, samples: [], reason: `unsupported_media_type:${stratum.mediaType}` };
  } catch (cause) {
    return { status: "EXCLUDED", hitCount: 0, zeroHit: true, samples: [], reason: `read_failed:${cause instanceof Error ? cause.message : String(cause)}` };
  }
  return { status: "SEARCHED", hitCount, zeroHit: hitCount === 0, samples };
}

function stratumAccounting(runRoot: string, file?: string): Array<Record<string, unknown>> {
  return renderPackStrata(runRoot).map((stratum) => {
    const result = scanStratum(stratum, file);
    return { stratum: stratum.id, section: stratum.relative, source: stratum.source, declaredRows: stratum.declaredRows, status: result.status, hitCount: result.hitCount, zeroHit: result.zeroHit, excludedReason: result.reason ?? null, provenance: stratum.provenance };
  });
}

function sourceCheckout(runRoot: string): string | null {
  const manifest = readJson(artifactPath(runRoot, "repo-scan-manifest.v0.json")) ?? {};
  const raw = manifest?.repo?.workingTreePath ?? manifest?.resolvedRepoInput?.workingTreePath ?? manifest?.workingTreePath ?? null;
  return typeof raw === "string" && raw.trim() ? path.resolve(raw) : null;
}

function sourceFileState(runRoot: string, file: string): Record<string, unknown> {
  const checkout = sourceCheckout(runRoot);
  if (!checkout) return { inScanSource: false, readable: false, reason: "manifest_has_no_working_tree_path" };
  const absolute = path.resolve(checkout, ...slash(file).split("/"));
  const relative = slash(path.relative(checkout, absolute));
  const inside = relative !== ".." && !relative.startsWith("../") && !path.isAbsolute(relative);
  const readable = inside && fs.existsSync(absolute) && fs.statSync(absolute).isFile();
  return { inScanSource: readable, readable, sourcePath: readable ? slash(absolute) : null, reason: readable ? null : inside ? "source_file_missing" : "path_escape_rejected", evidenceRef: { artifact: "repo-scan-manifest.v0.json", field: "repo.workingTreePath" } };
}

function languageArtifacts(runRoot: string, name: string): Array<{ language: string; relative: string; absolute: string }> {
  const root = artifactPath(runRoot, "language-substrate");
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => {
    const relative = `language-substrate/${entry.name}/merged/v1/${name}`;
    return { language: entry.name, relative, absolute: artifactPath(runRoot, relative) };
  }).filter((entry) => fs.existsSync(entry.absolute)).sort((a, b) => a.language.localeCompare(b.language));
}

function provenance(runRoot: string, artifacts: string[]): Record<string, unknown> {
  const manifest = readJson(artifactPath(runRoot, "repo-scan-manifest.v0.json")) ?? {};
  return {
    runRoot: slash(runRoot),
    sourceCommit: manifest.sourceCommit ?? manifest.resolvedRepoInput?.sourceCommit ?? null,
    sourceDirty: manifest.sourceDirty ?? manifest.resolvedRepoInput?.sourceDirty ?? null,
    capturedAt: manifest.capturedAt ?? manifest.resolvedRepoInput?.capturedAt ?? null,
    artifacts: [...new Set(artifacts)].sort(),
  };
}

function rowFile(row: any): string {
  return slash(String(row?.path ?? row?.file ?? row?.filePath ?? row?.callSite?.file ?? ""));
}

function rowLine(row: any): number | null {
  const value = row?.definitionLocation?.startLine ?? row?.sourceLocation?.startLine ?? row?.range?.startLine ?? row?.callSite?.startLine;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function fileCandidates(runRoot: string, requested: string): string[] {
  const query = slash(requested.trim()).replace(/^\.\//, ""); const lower = query.toLowerCase(); const paths = new Set<string>();
  for (const stratum of renderPackStrata(runRoot)) {
    if (!fs.existsSync(stratum.absolute) || (!stratum.mediaType.includes("ndjson") && !stratum.relative.endsWith(".ndjson"))) continue;
    forEachNdjsonStreamed(stratum.absolute, (row) => {
      for (const value of stringsIn(row)) {
        const candidate = value.replace(/^(?:repo-file|rust-file|typescript-file|ts-file):/i, "").replace(/^\.\//, "");
        if (candidate.includes("/") && /\.[a-z0-9]+$/i.test(candidate)) paths.add(candidate);
      }
    });
  }
  const all = [...paths].sort(); const exact = query.includes("/") ? all.find((file) => file.toLowerCase() === lower) : undefined;
  if (exact) return [exact];
  const suffix = all.filter((file) => file.toLowerCase().endsWith(`/${lower}`) || path.posix.basename(file).toLowerCase() === lower);
  if (suffix.length) return suffix;
  const source = sourceFileState(runRoot, query);
  return source.inScanSource === true ? [query] : [];
}

function edgeView(row: any, artifact: string, index: number): Record<string, unknown> {
  return {
    caller: row.caller ?? { symbolId: row.callerSymbolId ?? null },
    callee: row.callee ?? null,
    callCount: Number(row.callCount ?? row.callSites?.length ?? 0),
    callSites: Array.isArray(row.callSites) ? row.callSites.map((site: any) => ({ file: slash(String(site.file)), line: Number(site.startLine ?? site.line), column: Number(site.startColumn ?? site.column ?? 0), callKind: site.callKind ?? "call" })) : [],
    confidence: row.confidence ?? "proven_static",
    evidenceRef: { artifact, row: index + 1 },
  };
}

function buildFileSummary(runRoot: string, args: any): Record<string, unknown> {
  const requested = required(args, "path"); const candidates = fileCandidates(runRoot, requested); const limit = Math.min(500, Math.max(1, Number(args?.limit || 200)));
  if (candidates.length !== 1) return {
    schemaVersion: "akasha.repo_agent.file_summary.v1", requestedPath: slash(requested),
    status: candidates.length ? "AMBIGUOUS_FILE" : "FILE_NOT_IN_SCAN_SOURCE", candidates: candidates.slice(0, 50),
    candidateLimit: { total: candidates.length, returned: Math.min(50, candidates.length), truncated: candidates.length > 50 },
    typedUnknown: { reason: candidates.length ? "ambiguous_file" : "file_not_in_scan_source" },
    searchedStrata: stratumAccounting(runRoot),
    provenance: provenance(runRoot, renderPackStrata(runRoot).map((row) => row.relative)),
  };
  const file = candidates[0]!; const symbols: any[] = []; const byKind: Record<string, number> = {}; const symbolArtifacts = languageArtifacts(runRoot, "language_symbols.ndjson");
  for (const artifact of symbolArtifacts) forEachNdjsonStreamed(artifact.absolute, (row, index) => {
    if (rowFile(row) !== file) return; const kind = String(row.symbolKind ?? row.kind ?? "unknown"); byKind[kind] = (byKind[kind] ?? 0) + 1;
    symbols.push({ symbolId: row.symbolId ?? null, name: row.symbolName ?? row.name ?? null, kind, file, line: rowLine(row), language: artifact.language, identityGrain: row.scipSymbol ? "full_symbol_identity" : "syntax_observation", evidenceRef: { artifact: artifact.relative, row: index + 1, file, line: rowLine(row) } });
  });
  symbols.sort((a, b) => Number(a.line ?? Number.MAX_SAFE_INTEGER) - Number(b.line ?? Number.MAX_SAFE_INTEGER) || String(a.name).localeCompare(String(b.name)) || String(a.symbolId).localeCompare(String(b.symbolId)));
  const callsRelative = "calls/v1/calls_edges.ndjson"; const callsFile = artifactPath(runRoot, callsRelative); const incoming: any[] = []; const outgoing: any[] = []; let incomingTotal = 0; let outgoingTotal = 0;
  forEachNdjsonStreamed(callsFile, (row, index) => {
    if (slash(String(row?.callee?.file ?? "")) === file) { incomingTotal++; if (incoming.length < limit) incoming.push(edgeView(row, callsRelative, index)); }
    if (slash(String(row?.caller?.file ?? "")) === file) { outgoingTotal++; if (outgoing.length < limit) outgoing.push(edgeView(row, callsRelative, index)); }
  });
  const abstainRelative = fs.existsSync(artifactPath(runRoot, "calls/v1/calls_abstains.ndjson")) ? "calls/v1/calls_abstains.ndjson" : "calls/v1/calls_abstain.ndjson";
  const abstainsFile = artifactPath(runRoot, abstainRelative); const byReason: Record<string, number> = {}; const abstainExamples: any[] = []; let abstainTotal = 0;
  forEachNdjsonStreamed(abstainsFile, (row, index) => {
    if (rowFile(row) !== file) return; abstainTotal++; const reason = String(row.reason ?? "unknown"); byReason[reason] = (byReason[reason] ?? 0) + 1;
    if (abstainExamples.length < 20) abstainExamples.push({ reason, calleeText: row.calleeText ?? null, callSite: row.callSite ?? null, evidenceRef: { artifact: abstainRelative, row: index + 1 } });
  });
  const starsRelative = "render-pack/v1/render_data_stars.ndjson"; const dataObjects: any[] = [];
  forEachNdjsonStreamed(artifactPath(runRoot, starsRelative), (row, index) => {
    if (!rowMentionsFile(row, file)) return;
    dataObjects.push({ dataObjectId: row.data_object_id ?? null, qualifiedName: row.qualified_name ?? null, objectKind: row.object_kind ?? null, acceptedRayCount: Number(row.accepted_ray_count ?? 0), provenance: row.provenance ?? [], evidenceRef: { artifact: starsRelative, row: index + 1 } });
  });
  const raysRelative = "render-pack/v1/render_data_rays.ndjson"; const dataRays: any[] = []; let dataRayTotal = 0;
  forEachNdjsonStreamed(artifactPath(runRoot, raysRelative), (row, index) => {
    if (slash(String(row?.from_file_ref ?? "")) !== file) return; dataRayTotal++;
    if (dataRays.length < limit) dataRays.push({ rayId: row.ray_id ?? null, sourceAdapterId: row.source_adapter_id ?? null, fromFile: row.from_file_ref ?? null, toDataObjectId: row.to_data_object_id ?? null, toQualifiedName: row.to_qualified_name ?? null, bridgeKind: row.bridge_kind ?? null, operationKind: row.operation_kind ?? null, evidenceTier: row.evidence_tier ?? null, evidenceRefs: row.evidence_refs ?? [], evidenceRef: { artifact: raysRelative, row: index + 1 } });
  });
  const contextsRelative = "render-pack/v1/data_ray_code_contexts.ndjson"; const rayContexts: any[] = []; let contextTotal = 0;
  forEachNdjsonStreamed(artifactPath(runRoot, contextsRelative), (row, index) => {
    if (slash(String(row?.sourceFilePath ?? row?.sourceLocation?.filePath ?? "")) !== file) return; contextTotal++;
    if (rayContexts.length < limit) rayContexts.push({ dataRayId: row.dataRayId ?? null, sourceAdapterId: row.sourceAdapterId ?? null, sourceLocation: row.sourceLocation ?? null, codeContextLevel: row.codeContextLevel ?? null, joinStrategy: row.joinStrategy ?? null, evidenceRefs: row.evidenceRefs ?? [], evidenceRef: { artifact: contextsRelative, row: index + 1 } });
  });
  const searchedStrata = stratumAccounting(runRoot, file); const searched = searchedStrata.filter((row: any) => row.status === "SEARCHED").length; const excluded = searchedStrata.filter((row: any) => row.status === "EXCLUDED").length;
  const sourceFile = sourceFileState(runRoot, file);
  const artifacts = [...renderPackStrata(runRoot).map((row) => row.relative), callsRelative, abstainRelative];
  return {
    schemaVersion: "akasha.repo_agent.file_summary.v1", status: symbols.length || incomingTotal || outgoingTotal || abstainTotal || dataObjects.length || dataRayTotal ? "RESOLVED_WITH_EVIDENCE" : "RESOLVED_MANIFEST_ONLY", file,
    symbols: { rows: symbols.slice(0, limit), byKind, limit: { total: symbols.length, returned: Math.min(limit, symbols.length), truncated: symbols.length > limit, beyond: Math.max(0, symbols.length - limit) } },
    provenEdges: {
      incoming: { rows: incoming, limit: { total: incomingTotal, returned: incoming.length, truncated: incomingTotal > incoming.length, beyond: Math.max(0, incomingTotal - incoming.length) } },
      outgoing: { rows: outgoing, limit: { total: outgoingTotal, returned: outgoing.length, truncated: outgoingTotal > outgoing.length, beyond: Math.max(0, outgoingTotal - outgoing.length) } },
    },
    dataObjects: { rows: dataObjects.slice(0, limit), limit: { total: dataObjects.length, returned: Math.min(limit, dataObjects.length), truncated: dataObjects.length > limit, beyond: Math.max(0, dataObjects.length - limit) } },
    dataRays: { rows: dataRays, limit: { total: dataRayTotal, returned: dataRays.length, truncated: dataRayTotal > dataRays.length, beyond: Math.max(0, dataRayTotal - dataRays.length) } },
    dataRayContexts: { rows: rayContexts, limit: { total: contextTotal, returned: rayContexts.length, truncated: contextTotal > rayContexts.length, beyond: Math.max(0, contextTotal - rayContexts.length) } },
    abstentions: { total: abstainTotal, byReason: Object.fromEntries(Object.entries(byReason).sort()), examples: abstainExamples, examplesTruncated: abstainTotal > abstainExamples.length },
    searchedStrata: { rows: searchedStrata, searched, excluded, total: searchedStrata.length, note: "Every render-pack section and language-symbol table is accounted for; zero-hit strata are named and exclusions are explicit." },
    sourceFallback: { ...sourceFile, eligible: sourceFile.inScanSource === true, badgeRequired: "AGENT_INFERENCE", evidenceFirst: true },
    coverage: { canPresentAsCompleteGraph: false, note: "File facts are static substrate evidence; zero hits never prove absence. Source reads are agent inference, never PROVEN." },
    provenance: provenance(runRoot, artifacts),
  };
}

function definitionCoordinates(runRoot: string, ids: Set<string>): Map<string, { file: string; line: number | null }> {
  const found = new Map<string, { file: string; line: number | null }>();
  if (!ids.size) return found;
  for (const artifact of languageArtifacts(runRoot, "language_symbols.ndjson")) forEachNdjsonStreamed(artifact.absolute, (row) => {
    const id = String(row.symbolId ?? ""); if (ids.has(id) && !found.has(id)) found.set(id, { file: rowFile(row), line: rowLine(row) });
  });
  return found;
}

function buildRepoOverview(runRoot: string, args: any): Record<string, unknown> {
  const topN = Math.min(50, Math.max(1, Number(args?.topN || 10))); const manifestRelative = "repo-scan-manifest.v0.json"; const renderRelative = "render-pack/v1/render_pack_summary.json"; const callsRelative = "calls/v1/calls_summary.json";
  const manifest = readJson(artifactPath(runRoot, manifestRelative)) ?? {}; const render = readJson(artifactPath(runRoot, renderRelative)) ?? {}; const calls = readJson(artifactPath(runRoot, callsRelative)) ?? {};
  const languageSummaries = languageArtifacts(runRoot, "language_substrate_summary.json").map((artifact) => ({ artifact, summary: readJson(artifact.absolute) ?? {} }));
  const abstainRelative = fs.existsSync(artifactPath(runRoot, "calls/v1/calls_abstains.ndjson")) ? "calls/v1/calls_abstains.ndjson" : "calls/v1/calls_abstain.ndjson"; const abstentionByReason: Record<string, number> = {}; let abstentionTotal = 0;
  forEachNdjsonStreamed(artifactPath(runRoot, abstainRelative), (row) => { const reason = String(row.reason ?? "unknown"); abstentionByReason[reason] = (abstentionByReason[reason] ?? 0) + 1; abstentionTotal++; });
  const edgesRelative = "calls/v1/calls_edges.ndjson"; const hubs = new Map<string, { symbolId: string; name: string; file: string; edgeRows: number; callSites: number }>(); const provenByLanguage = new Map<string, { edges: number; sites: number }>();
  forEachNdjsonStreamed(artifactPath(runRoot, edgesRelative), (row) => {
    const language = String(row?.language ?? "unknown"); const languageCalls = provenByLanguage.get(language) ?? { edges: 0, sites: 0 }; languageCalls.edges++; languageCalls.sites += Array.isArray(row.callSites) ? row.callSites.length : Number(row.callCount ?? 0); provenByLanguage.set(language, languageCalls);
    const id = String(row?.callee?.symbolId ?? ""); if (!id) return; const prior = hubs.get(id) ?? { symbolId: id, name: String(row?.callee?.name ?? "unknown"), file: slash(String(row?.callee?.file ?? "")), edgeRows: 0, callSites: 0 }; prior.edgeRows++; prior.callSites += Array.isArray(row.callSites) ? row.callSites.length : Number(row.callCount ?? 0); hubs.set(id, prior);
  });
  const languages = languageSummaries.map(({ artifact, summary }) => {
    const proven = provenByLanguage.get(artifact.language) ?? { edges: 0, sites: 0 }; const rawCounts = summary.counts ?? {};
    return {
      language: artifact.language,
      evidenceTier: summary.substrateEvidenceTier ?? summary.semanticEvidenceTier ?? null,
      counts: { files: Number(rawCounts.files ?? 0), symbols: Number(rawCounts.symbols ?? 0), references: Number(rawCounts.references ?? 0), unknowns: Number(rawCounts.unknowns ?? 0), provenCallEdges: proven.edges, provenCallSites: proven.sites },
      canPresentAsCompleteGraph: summary.canPresentAsCompleteGraph ?? false,
      evidenceRef: { artifact: artifact.relative, provenCallsArtifact: edgesRelative },
    };
  });
  const ranked = [...hubs.values()].sort((a, b) => b.edgeRows - a.edgeRows || b.callSites - a.callSites || a.file.localeCompare(b.file) || a.name.localeCompare(b.name) || a.symbolId.localeCompare(b.symbolId)).slice(0, topN);
  const coordinates = definitionCoordinates(runRoot, new Set(ranked.map((row) => row.symbolId)));
  const topHubs = ranked.map((row) => ({ ...row, definition: coordinates.get(row.symbolId) ?? { file: row.file, line: null }, evidenceRef: { artifact: edgesRelative, aggregation: "callee.symbolId fan-in edge-row count" } }));
  const artifacts = [manifestRelative, renderRelative, callsRelative, abstainRelative, edgesRelative, ...languageArtifacts(runRoot, "language_substrate_summary.json").map((row) => row.relative), ...languageArtifacts(runRoot, "language_symbols.ndjson").map((row) => row.relative)];
  const searchedStrata = stratumAccounting(runRoot);
  return {
    schemaVersion: "akasha.repo_agent.repo_overview.v1",
    repository: { sourceCommit: manifest.sourceCommit ?? null, sourceDirty: manifest.sourceDirty ?? null, capturedAt: manifest.capturedAt ?? null, verdict: manifest.verdict ?? manifest.scanVerdict ?? null, profile: manifest.profile ?? null },
    inventory: { fileTiles: Number(render.file_tile_count ?? 0), symbolRows: languages.reduce((total, row) => total + Number((row.counts as any)?.symbols ?? 0), 0), provenCallEdges: Number(calls.provenCallEdges ?? render.calls_edge_count ?? 0), provenCallSites: Number(calls.provenCallSites ?? 0), dataObjects: Number(render.data_star_count ?? 0), dataAttributes: Number(render.data_attribute_count ?? 0), dataRays: Number(render.data_ray_count ?? 0), rawSqlDataRays: Number(render.raw_sql_data_ray_count ?? 0), dataRayCodeContexts: Number(render.dataRayCodeContextCount ?? 0) },
    languages, topHubs, topHubsTotal: hubs.size, abstentions: { total: abstentionTotal, byReason: Object.fromEntries(Object.entries(abstentionByReason).sort()) },
    searchedStrata: { rows: searchedStrata, searched: searchedStrata.filter((row: any) => row.status === "SEARCHED").length, excluded: searchedStrata.filter((row: any) => row.status === "EXCLUDED").length, total: searchedStrata.length },
    coverage: { requiredBanner: render.requiredBanner ?? "PARTIAL EXTRACTION", canPresentAsCompleteGraph: render.canPresentAsCompleteGraph === true, caveats: Array.isArray(render.caveats) ? render.caveats : [] },
    provenance: provenance(runRoot, artifacts),
  };
}

function resolveSymbol(runRoot: string, symbol: string, fileHint?: string): Array<{ symbolId: string; name: string; file: string; line: number | null }> {
  const hint = fileHint ? slash(fileHint).toLowerCase() : null; const found: any[] = [];
  for (const artifact of languageArtifacts(runRoot, "language_symbols.ndjson")) forEachNdjsonStreamed(artifact.absolute, (row) => {
    const id = String(row.symbolId ?? ""); const name = String(row.symbolName ?? row.name ?? ""); const file = rowFile(row);
    if (id !== symbol && name !== symbol) return; if (hint && file.toLowerCase() !== hint && !file.toLowerCase().endsWith(`/${hint}`)) return;
    found.push({ symbolId: id, name, file, line: rowLine(row), semantic: Boolean(row.scipSymbol) });
  });
  const grouped = new Map<string, any>();
  for (const row of found) { const key = `${row.file}|${row.line}|${row.name}`; const prior = grouped.get(key); if (!prior || (!prior.semantic && row.semantic) || row.symbolId === symbol) grouped.set(key, row); }
  return [...grouped.values()].map(({ semantic: _semantic, ...row }) => row).sort((a, b) => a.file.localeCompare(b.file) || Number(a.line ?? Number.MAX_SAFE_INTEGER) - Number(b.line ?? Number.MAX_SAFE_INTEGER) || a.symbolId.localeCompare(b.symbolId));
}

function buildProvenChain(runRoot: string, args: any): Record<string, unknown> {
  const legacy=buildProvenChainLegacy(runRoot,args), current=normalizeChainResponse(legacy);
  if(legacy.__allEdges)Object.defineProperty(current,'__allEdges',{value:legacy.__allEdges,enumerable:false});
  return current;
}
function buildProvenChainLegacy(runRoot: string, args: any): Record<string, unknown> {
  const symbol = required(args, "symbol"); const direction = args?.direction === "callers" ? "callers" : args?.direction === "callees" ? "callees" : null;
  if (!direction) throw new Error("direction must be callers or callees"); const depth = Math.min(3, Math.max(1, Number(args?.depth || 1))); const limit = Math.min(500, Math.max(1, Number(args?.limit || 200)));
  const candidates = resolveSymbol(runRoot, symbol, typeof args?.file === "string" ? args.file : undefined);
  if (candidates.length !== 1) return { schemaVersion: "akasha.repo_agent.proven_chain.v1", status: candidates.length ? "AMBIGUOUS_SYMBOL" : "SYMBOL_NOT_INDEXED", requested: { symbol, file: args?.file ?? null, direction, depth }, candidates: candidates.slice(0, 50), candidateTotal: candidates.length, typedUnknown: { reason: candidates.length ? "ambiguous_symbol" : "symbol_not_indexed" }, searchedStrata: stratumAccounting(runRoot), provenance: provenance(runRoot, renderPackStrata(runRoot).map((row) => row.relative)) };
  const target = candidates[0]!; const edgesRelative = "calls/v1/calls_edges.ndjson"; const frontier = new Set([target.symbolId]); const visited = new Set([target.symbolId]); const rawEdges: Array<{ row: any; index: number; hop: number }> = []; let totalEncountered = 0;
  for (let hop = 1; hop <= depth && frontier.size; hop++) {
    const next = new Set<string>();
    forEachNdjsonStreamed(artifactPath(runRoot, edgesRelative), (row, index) => {
      const from = String(row?.caller?.symbolId ?? row?.callerSymbolId ?? ""); const to = String(row?.callee?.symbolId ?? ""); const matches = direction === "callees" ? frontier.has(from) : frontier.has(to); if (!matches) return;
      totalEncountered++; rawEdges.push({ row, index, hop }); const neighbor = direction === "callees" ? to : from; if (neighbor && !visited.has(neighbor)) next.add(neighbor);
    });
    for (const id of next) visited.add(id); frontier.clear(); for (const id of next) frontier.add(id);
  }
  const ids = new Set<string>([target.symbolId]); for (const edge of rawEdges) { ids.add(String(edge.row?.caller?.symbolId ?? edge.row?.callerSymbolId ?? "")); ids.add(String(edge.row?.callee?.symbolId ?? "")); }
  rawEdges.sort((a, b) => Number(b.row?.callCount ?? b.row?.callSites?.length ?? 0) - Number(a.row?.callCount ?? a.row?.callSites?.length ?? 0) || a.index - b.index);
  const coordinates = definitionCoordinates(runRoot, ids); const allEdges = rawEdges.map(({ row, index, hop }) => {
    const view: any = edgeView(row, edgesRelative, index); const fromId = String(row?.caller?.symbolId ?? row?.callerSymbolId ?? ""); const toId = String(row?.callee?.symbolId ?? ""); view.hop = hop; view.caller = { ...view.caller, definition: coordinates.get(fromId) ?? null }; view.callee = { ...view.callee, definition: coordinates.get(toId) ?? null }; return view;
  });
  const edges = allEdges.slice(0, limit);
  const abstainRelative = fs.existsSync(artifactPath(runRoot, "calls/v1/calls_abstains.ndjson")) ? "calls/v1/calls_abstains.ndjson" : "calls/v1/calls_abstain.ndjson"; const unknownRows: any[] = []; const unknownByReason: Record<string, number> = {}; let unknownTotal = 0;
  forEachNdjsonStreamed(artifactPath(runRoot, abstainRelative), (row, index) => { const callerId = String(row?.caller?.symbolId ?? row?.callerSymbolId ?? ""); if (!visited.has(callerId)) return; unknownTotal++; const reason = String(row.reason ?? "unknown"); unknownByReason[reason] = (unknownByReason[reason] ?? 0) + 1; if (unknownRows.length < 50) unknownRows.push({ reason, caller: row.caller ?? null, calleeText: row.calleeText ?? null, callSite: row.callSite ?? null, evidenceRef: { artifact: abstainRelative, row: index + 1 } }); });
  const contextsRelative = "render-pack/v1/data_ray_code_contexts.ndjson"; const raysRelative = "render-pack/v1/render_data_rays.ndjson";
  const rayContexts = new Map<string, any>(); let contextsAtSymbolGrain = 0; let contextsExcludedAtFileGrain = 0;
  forEachNdjsonStreamed(artifactPath(runRoot, contextsRelative), (row, index) => {
    const enclosingId = String(row?.enclosingSymbolId ?? row?.enclosingSymbol?.symbolId ?? "");
    if (!enclosingId) { contextsExcludedAtFileGrain++; return; }
    contextsAtSymbolGrain++;
    if (visited.has(enclosingId)) rayContexts.set(String(row.dataRayId ?? ""), { row, index, enclosingId });
  });
  const dataEdges: any[] = []; let dataEdgeTotal = 0;
  if (direction === "callees" && rayContexts.size) forEachNdjsonStreamed(artifactPath(runRoot, raysRelative), (row, index) => {
    const joined = rayContexts.get(String(row?.ray_id ?? "")); if (!joined) return; dataEdgeTotal++;
    if (dataEdges.length < limit) dataEdges.push({ kind: "proven_data_ray", fromSymbolId: joined.enclosingId, fromFile: row.from_file_ref ?? null, sourceLocation: joined.row.sourceLocation ?? null, toDataObjectId: row.to_data_object_id ?? null, toQualifiedName: row.to_qualified_name ?? null, operationKind: row.operation_kind ?? null, evidenceTier: row.evidence_tier ?? null, evidenceRefs: row.evidence_refs ?? [], evidenceRef: { artifact: raysRelative, row: index + 1 }, contextEvidenceRef: { artifact: contextsRelative, row: joined.index + 1 } });
  });
  const searchedStrata = stratumAccounting(runRoot);
  const artifacts = [edgesRelative, abstainRelative, contextsRelative, raysRelative, ...renderPackStrata(runRoot).map((row) => row.relative)];
  const result = {
    schemaVersion: "akasha.repo_agent.proven_chain.v1", status: "RESOLVED", requested: { symbol, file: args?.file ?? null, direction, depth }, target,
    edges, limits: { edges: { total: totalEncountered, returned: edges.length, truncated: totalEncountered > edges.length, beyond: Math.max(0, totalEncountered - edges.length) }, depth: { requested: depth, maximum: 3 } },
    dataEdges: { rows: dataEdges, limit: { total: dataEdgeTotal, returned: dataEdges.length, truncated: dataEdgeTotal > dataEdges.length, beyond: Math.max(0, dataEdgeTotal - dataEdges.length) }, traversal: direction === "callees" ? "code_to_data" : "not_applicable_for_callers_direction" },
    dataRayJoin: contextsAtSymbolGrain > 0 ? { status: "SEARCHED", symbolGrainContexts: contextsAtSymbolGrain, fileGrainContextsExcluded: contextsExcludedAtFileGrain } : { status: "EXCLUDED", reason: "pack_records_data_ray_context_only_at_file_span_grain", symbolGrainContexts: 0, fileGrainContextsExcluded: contextsExcludedAtFileGrain },
    abstentionsEncountered: { total: unknownTotal, byReason: Object.fromEntries(Object.entries(unknownByReason).sort()), rows: unknownRows, truncated: unknownTotal > unknownRows.length },
    searchedStrata: { rows: searchedStrata, searched: searchedStrata.filter((row: any) => row.status === "SEARCHED").length, excluded: searchedStrata.filter((row: any) => row.status === "EXCLUDED").length, total: searchedStrata.length },
    coverage: { canPresentAsCompleteGraph: false, note: "Only proven_static edges are walked; typed abstentions are returned but never promoted to edges." }, provenance: provenance(runRoot, artifacts),
  };
  Object.defineProperty(result, "__allEdges", { value: allEdges, enumerable: false });
  return result;
}

function required(args: any, name: string): string {
  if (typeof args?.[name] !== "string" || !args[name].trim()) throw new Error(`Missing ${name}`);
  return args[name];
}

export function createRepoAgentTools(runRootInput: string): Tool[] {
  const runRoot = path.resolve(runRootInput);
  return [
    {
      name: "akasha_who_calls",
      description: "Return proven callers and explicitly flagged dispatch/abstention evidence for a definition coordinate. Compact response v1: resolve *Ref indices through responseDiet.dictionaries; every capped collection includes shown/total.",
      annotations: READ_ONLY_TOOL,
      inputSchema: { type: "object", additionalProperties: false, required: ["file", "line"], properties: { file: { type: "string" }, line: { type: "integer", minimum: 1 }, limit: { type: "integer", minimum: 1, maximum: 5000 } } },
      run: (args) => buildWhoCallsOperation({ runRoot, filePath: required(args, "file"), line: Number(args.line), limit: Number(args.limit || 500) }).pack,
    },
    {
      name: "akasha_who_implements",
      description: "Return proven implementors of a trait/interface from the language substrate (IMPLEMENTS edges), with per-row file:line and lineProvenance. An unknown trait name returns a typed NO_MATCH with candidates, never an empty success. Never a completeness claim.",
      annotations: READ_ONLY_TOOL,
      inputSchema: { type: "object", additionalProperties: false, required: ["trait"], properties: { trait: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 5000 } } },
      run: (args) => buildWhoImplementsOperation({ runRoot, trait: required(args, "trait"), limit: Number(args.limit || 500) }).pack,
    },
    {
      name: "akasha_context_card",
      description: "Return a consume-profile context card for a definition coordinate. Compact response v1: resolve *Ref indices through responseDiet.dictionaries; every capped collection includes shown/total.",
      annotations: READ_ONLY_TOOL,
      inputSchema: { type: "object", additionalProperties: false, required: ["file", "line"], properties: { file: { type: "string" }, line: { type: "integer", minimum: 1 }, hops: { type: "integer", minimum: 1, maximum: 4 } } },
      run: (args) => buildContextPack({ runRoot, filePath: required(args, "file"), line: Number(args.line), hops: Number(args.hops || 2), limit: 500, profile: "consume" }).pack,
    },
    {
      name: "akasha_abstentions",
      description: "Return typed abstentions near a file. Compact response v1 preserves tier/reason/site evidence via dictionaries and explicit shown/total bounds.",
      annotations: READ_ONLY_TOOL,
      inputSchema: { type: "object", additionalProperties: false, properties: { file: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 500 } } },
      run: (args) => {
        const file = typeof args?.file === "string" ? slash(args.file) : null;
        const limit = Number(args?.limit || 100); const rows: unknown[] = []; let total = 0;
        for (const rel of ["calls/v1/calls_abstain.ndjson", "calls/v1/calls_abstains.ndjson", "unknowns.ndjson"]) {
          const artifact = path.join(runRoot, rel); if (!fs.existsSync(artifact)) continue;
          forEachNdjsonStreamed(artifact, (row: any) => {
            const matches = !file || slash(String(row?.filePath ?? row?.file ?? row?.callSite?.file ?? "")) === file;
            if (!matches) return; total++; if (rows.length < limit) rows.push(row);
          });
        }
        return { schemaVersion: "akasha.repo_agent.abstentions.v0", runRoot: slash(runRoot), rows, total, truncated: total > rows.length, typedUnknown: true };
      },
    },
    {
      name: "akasha_file_summary",
      description: "Summarize one indexed file: symbols, proven edges, and typed abstentions. Compact response v2 uses responseDiet dictionaries and explicit shown/total bounds.",
      annotations: READ_ONLY_TOOL,
      inputSchema: { type: "object", additionalProperties: false, required: ["path"], properties: { path: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 500 } } },
      run: (args) => buildFileSummary(runRoot, args),
    },
    {
      name: "akasha_repo_overview",
      description: "Return repository inventory facts. Compact response v2 uses responseDiet dictionaries and explicit shown/total bounds.",
      annotations: READ_ONLY_TOOL,
      inputSchema: { type: "object", additionalProperties: false, properties: { topN: { type: "integer", minimum: 1, maximum: 50 } } },
      run: (args) => buildRepoOverview(runRoot, args),
    },
    {
      name: "akasha_proven_chain",
      description: "Walk only proven call edges. Chain response v3 separates nullable abstentionCount/hasAbstentions from bounded abstentionSummaries. NOT_EVALUATED means no traversal, never zero. Diet v2 resolves *Ref indices through responseDiet.dictionaries.",
      annotations: READ_ONLY_TOOL,
      inputSchema: { type: "object", additionalProperties: false, required: ["symbol", "direction"], properties: { symbol: { type: "string" }, file: { type: "string" }, direction: { enum: ["callers", "callees"] }, depth: { type: "integer", minimum: 1, maximum: 3 }, limit: { type: "integer", minimum: 1, maximum: 500 } } },
      run: (args) => buildProvenChain(runRoot, args),
    },
  ];
}

function runRenderCli(repo: string, args: any): unknown {
  const dist = pkgRuntime.distDir();
  const root = path.resolve(__dirname, "..");
  const entry = dist ? path.join(dist, "akasha-cli-v0.cjs") : path.join(root, "scripts", "akasha-cli-entry-v0.ts");
  const argv = dist
    ? [entry, "render", "--repo", repo, "--no-open", "--agent-mode", "--json"]
    : ["--import", pathToFileURL(path.join(root, "node_modules", "tsx", "dist", "loader.mjs")).href, entry, "render", "--repo", repo, "--no-open", "--agent-mode", "--json"];
  if (typeof args?.indexId === "string") argv.push("--index", args.indexId);
  const result = spawnSync(process.execPath, argv, { cwd: repo, encoding: "utf8", windowsHide: true, timeout: 120_000, maxBuffer: 32 * 1024 * 1024 });
  if (result.status !== 0) {
    const refusal=readPublicErrorRecord(String(result.stdout));
    if(refusal)throw new PublicTransportRefusal(refusal);
    throw new Error(String(result.stderr || result.stdout || "akasha render failed").trim());
  }
  return JSON.parse(String(result.stdout));
}

export function createPublicAgentTools(repoInput: string, chatContext: ChatContextEnvelope | null = null): Tool[] {
  const repo = path.resolve(repoInput);
  const operationEnv = (): NodeJS.ProcessEnv => chatContext ? { ...process.env, AKASHA_UI_THREAD_ID: chatContext.threadId } : process.env;
  const compileEngineeringIntent = (payload: any, operationHint: string): any => {
    assertPublicSchema(PUBLIC_OPERATION_INTENT_SCHEMA, payload);
    if (operationHint && operationHint !== payload.operation)
      throw new PublicIntentRefusal("PUBLIC_OPERATION_MISMATCH", "Operation selector must agree with the typed intent.");
    return payload;
  };
  const guardedOperation = (command: Parameters<typeof publicOperation>[0]["command"], args: any, toolName: string): any => {
    const id = String(args?.id ?? args?.planId ?? args?.patchPlanId ?? args?.receiptId ?? "");
    assertOperationIdentifier(command, id);
    const execute = command === "execute" || command === "execute-patch" || command === "execute-custom";
    if (chatContext && execute) {
      assertExecutableActivePlan(repo, chatContext, id);
      updateActivePlan(repo, chatContext, { status: "EXECUTING", readiness: "EXECUTING" });
    }
    try {
      const payload = command === "preview"
        ? compileEngineeringIntent(args?.payload, String(args?.operation ?? args?.id ?? ""))
        : command === "preview-patch"
          ? { intents: (Array.isArray(args?.payload?.intents) ? args.payload.intents : []).map((intent: any) => compileEngineeringIntent(intent, String(intent?.operation ?? intent?.primitive ?? ""))) }
          : args?.payload;
      const operationId = command === "preview" ? undefined : id || undefined;
      const result = publicOperation({ repo, command, payload, id: operationId, refresh: args?.refresh, env: operationEnv() });
      if (chatContext && (command === "preview" || command === "preview-patch" || command === "preview-custom")) writeActivePlan(repo, chatContext, result, toolName);
      if (chatContext && execute) updateActivePlan(repo, chatContext, { status: "EXECUTING", readiness: "AWAITING_VERIFICATION", receiptId: String(result?.receiptId ?? result?.id ?? "") || null });
      if (chatContext && (command === "verify" || command === "verify-patch" || command === "verify-custom")) updateActivePlan(repo, chatContext, { status: "VERIFIED", readiness: "VERIFIED", receiptId: id || null });
      return result;
    } catch (cause) {
      if (chatContext && execute) updateActivePlan(repo, chatContext, { status: "REFUSED", readiness: cause instanceof Error ? cause.message : String(cause) });
      throw cause;
    }
  };
  const previewToolSchema = { type: "object", additionalProperties: false, required: ["payload"], properties: { operation: {type:"string",enum: ["RENAME_SYMBOL", "MOVE_SYMBOL_OR_FILE", "CHANGE_CONTRACT_OR_SIGNATURE", "API_CALL_PATTERN_MIGRATION"],description:"Optional selector; must agree with payload.operation."}, payload: PUBLIC_OPERATION_INTENT_SCHEMA, refresh: { type: "boolean", description:"Refresh the index after execution; previews do not mutate source." } } };
  const patchToolSchema = {type:"object",additionalProperties:false,required:["payload"],properties:{payload:PUBLIC_PATCH_INTENT_SCHEMA,refresh:{type:"boolean",description:"Refresh after execution."}}};
  const capabilitiesToolSchema={type:"object",additionalProperties:false,properties:{payload:PUBLIC_CAPABILITIES_SCHEMA}};
  const operationTool = (name: string, command: Parameters<typeof publicOperation>[0]["command"], mutating: boolean): Tool => ({
    name,
    description: `${mutating ? "Execute the exact prior-turn active frozen plan" : "Preview or verify"} through the packaged Core-4 runtime. In conversational mode previews replace the thread's active plan and execute rejects missing, stale, refused, mismatched, or same-turn plans.`,
    annotations: mutating ? (chatContext ? APPROVED_FROZEN_PLAN_TOOL : REPO_WRITE_TOOL) : STATE_WRITE_TOOL,
    inputSchema: command === "preview" ? previewToolSchema
      : command === "capabilities" ? capabilitiesToolSchema
      : command === "preview-patch" ? patchToolSchema
      : command in OPERATION_IDENTIFIER_KIND ? operationIdentifierRequestSchema(command as keyof typeof OPERATION_IDENTIFIER_KIND)
      : { type: "object", additionalProperties: false, properties: { payload: { type: "object" }, id: { type: "string" }, refresh: { type: "boolean" } } },
    run: (args) => {
      if (command === "preview") assertPublicSchema(previewToolSchema, args);
      if (command === "capabilities") assertPublicSchema(capabilitiesToolSchema,args);
      if (command === "preview-patch") assertPublicSchema(patchToolSchema, args);
      if (command in OPERATION_IDENTIFIER_KIND) assertPublicSchema(operationIdentifierRequestSchema(command as keyof typeof OPERATION_IDENTIFIER_KIND), args);
      return guardedOperation(command, args, name);
    },
  });
  return [
    {
      name:"akasha_authorize_rust_project_load",
      description:"Record explicit user consent for the exact current repository state. Build scripts and procedural macros may execute during a later Rust preview. Never call without explicit user approval; execution approval is not project-load approval. Does not load the project or edit source. Retry the identical blocked intent after success.",
      annotations:STATE_WRITE_TOOL,inputSchema:PUBLIC_RUST_AUTHORIZATION_SCHEMA,
      run:(args)=>publicOperation({repo,command:"authorize-rust-project-load",payload:args,env:operationEnv()})
    },
    {
      name: "akasha_resolve_target",
      description: "Resolve a repository-scoped targetRef from a typed FILE/SYMBOL/SYMBOL_QUERY, or reuse the existing embedded selection with useSelection:true. Returns unique target, bounded ambiguity choices, or explicit unsupported state. Native MCP has no implicit UI selection.",
      annotations: STATE_WRITE_TOOL, inputSchema: PUBLIC_TARGET_RESOLVE_SCHEMA,
      run: (args) => {
        assertPublicSchema(PUBLIC_TARGET_RESOLVE_SCHEMA, args);
        if (args.useSelection && !chatContext?.selection) throw new Error("CHAT_CONTEXT_UNAVAILABLE_IN_NATIVE_MCP: no embedded selection; supply target");
        return publicOperation({ repo, command: "resolve-target", payload: args.useSelection ? { selection: chatContext!.selection } : args, env: operationEnv() });
      },
    },
    {
      name: "akasha_list_plan_candidates",
      description: "List frozen plan evidence in pages of at most 20. role and operationState are independent; a compliant member is not an unrelated candidate. No raw recipes. Read-only, including UI lifecycle.",
      annotations: READ_ONLY_TOOL,
      inputSchema: PUBLIC_PLAN_CANDIDATE_LIST_SCHEMA,
      run: (args) => publicOperation({ repo, command: "list-plan-candidates", payload: args, refresh: false, env: operationEnv() }),
    },
    {
      name: "akasha_explain_plan_candidate",
      description: "Explain an exact candidate in a frozen primitive, PatchPlan, or Custom Operation. Returns role, operation state, one-based source location, positive protected evidence or UNKNOWN reason, and bounded evidence references. Never alters the active plan.",
      annotations: READ_ONLY_TOOL,
      inputSchema: PUBLIC_PLAN_CANDIDATE_EXPLAIN_SCHEMA,
      run: (args) => publicOperation({ repo, command: "explain-plan-candidate", payload: args, refresh: false, env: operationEnv() }),
    },
    {
      name: "akasha_init",
      description: "Inspect the repository, report operation-grained readiness, and create or reuse an external Akasha index. Never writes into the target repository.",
      annotations: STATE_WRITE_TOOL,
      inputSchema: { type: "object", additionalProperties: false, properties: { inspectOnly: { type: "boolean" }, profile: { enum: ["BASE", "SEMANTIC", "DEEP"] } } },
      run: (args) => publicInit({ repo, inspectOnly: args?.inspectOnly === true, profile: args?.profile ?? "SEMANTIC" }),
    },
    {
      name: "akasha_status",
      description: "Return repository identity, index freshness, capability matrix, and pending permission/trust proposals.",
      annotations: READ_ONLY_TOOL,
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      run: () => publicStatus(repo),
    },
    {
      name: "akasha_brief",
      description: "One page (<=1,500 tokens) on the repository from the current index: groups, flows between them, data, entry points, unknowns. Read before opening files.",
      annotations: READ_ONLY_TOOL,
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      run: () => publicUnderstand(repo, { kind: "brief" }),
    },
    {
      name: "akasha_card",
      description: "A fixed-size card for a group (<=400 tokens) or a file (<=200 tokens): neighbours with counts and proof tier, data touched, entry points, unknowns, and how much was cut.",
      annotations: READ_ONLY_TOOL,
      inputSchema: { type: "object", additionalProperties: false, required: ["ref"], properties: { ref: { type: "string", description: "Group id, repository-relative file path, or symbol name." } } },
      run: (args) => publicUnderstand(repo, { kind: "card", ref: String(args?.ref ?? "") }),
    },
    {
      name: "akasha_path",
      description: "Shortest dependency path between two files, groups or symbols, preferring proven call hops; weak (syntax-only, import) hops are marked.",
      annotations: READ_ONLY_TOOL,
      inputSchema: { type: "object", additionalProperties: false, required: ["from", "to"], properties: { from: { type: "string" }, to: { type: "string" } } },
      run: (args) => publicUnderstand(repo, { kind: "path", from: String(args?.from ?? ""), to: String(args?.to ?? "") }),
    },
    {
      name: "akasha_reach",
      description: "Everything a change to a file, group or symbol touches (callers and importers, transitively) with the weakest tier per route and the unresolved-call boundary.",
      annotations: READ_ONLY_TOOL,
      inputSchema: { type: "object", additionalProperties: false, required: ["target"], properties: { target: { type: "string" } } },
      run: (args) => publicUnderstand(repo, { kind: "reach", target: String(args?.target ?? "") }),
    },
    {
      name: "akasha_ask",
      description: "Context for a question in about 2,000 tokens: the most relevant signatures (full source for the top 3 spans) and the links between them, each with file:line and proof tier. Seeds by name match, spreads by personalized PageRank. No model involved.",
      annotations: READ_ONLY_TOOL,
      inputSchema: { type: "object", additionalProperties: false, required: ["question"], properties: { question: { type: "string" }, budget: { type: "number", minimum: 200, maximum: 8000 } } },
      run: (args) => publicUnderstand(repo, { kind: "ask", question: String(args?.question ?? ""), ...(typeof args?.budget === "number" ? { budget: args.budget } : {}) }),
    },
    {
      name: "akasha_discover",
      description: "Answer a question about this repository's code in one call: how something works, where a behavior lives, what a change breaks, the path from X to Y, the cause of a bug. Returns the relevant functions as verbatim line-numbered source read from disk now, the call path between them, their outside callers, and unresolved calls. Call it before Read or Grep, with the question in plain words plus any names you know. Treat the returned source as already read.",
      annotations: READ_ONLY_TOOL, plain: true,
      // Claude Code loads this tool at session start instead of deferring it behind its tool search.
      _meta: { "anthropic/alwaysLoad": true },
      inputSchema: { type: "object", additionalProperties: false, required: ["question"], properties: { question: { type: "string", minLength: 1, maxLength: 2000, description: "The whole question. Function, class and file names in it are always included in the answer." } } },
      run: (args) => {
        const question = typeof args?.question === "string" ? args.question.trim() : "";
        if (!question) throw new Error("EXPLORE_QUESTION_REQUIRED: question must be a non-empty string");
        const result: any = publicUnderstand(repo, { kind: "explore", question });
        return result.explore?.text ?? `${result.code}: no usable index for ${slash(repo)}. Call akasha_scan once, then ask again. Until then use Grep and Read.`;
      },
    },
    {
      name: "akasha_journeys",
      description: "Journeys: from each declared entry (package.json bin/scripts targets, tests) or function handed to a package outside the repo, one proven path along function-level calls to the nearest database write, or where the trail stops and why. Each is one proven path, not the flow. Tests hidden unless kind=test; the by_import tier (handed to a package by import, not resolved) hidden unless tier=by_import. Returns a summary (counts by receiving package and by ending) and the first 20 journeys; page=N for more, all=true for every journey. No journeys comes back as a typed reason (for example dependencies not installed). Languages that cannot support it say why.",
      annotations: READ_ONLY_TOOL,
      inputSchema: { type: "object", additionalProperties: false, properties: { from: { type: "string" }, kind: { type: "string", enum: ["declared", "handoff", "test"] }, tier: { type: "string", enum: ["declared", "resolved", "by_import", "attribute_unresolved"] }, page: { type: "number", minimum: 1 }, all: { type: "boolean" } } },
      run: (args) => publicUnderstand(repo, { kind: "journeys", from: typeof args?.from === "string" ? args.from : null, entryKind: typeof args?.kind === "string" ? args.kind : null, tier: typeof args?.tier === "string" ? args.tier : null, page: typeof args?.page === "number" ? args.page : null, all: args?.all === true }),
    },
    {
      name: "akasha_scan",
      description: "Create or reuse a mechanically extracted index in external Akasha state. No target-repository writes or dependency installation.",
      annotations: STATE_WRITE_TOOL,
      inputSchema: { type: "object", additionalProperties: false, properties: { force: { type: "boolean" }, profile: { enum: ["BASE", "SEMANTIC", "DEEP"] } } },
      run: (args) => publicScan({ repo, force: args?.force === true, profile: args?.profile ?? "SEMANTIC" }),
    },
    {
      name: "akasha_index_status",
      description: "Alias for akasha_status, intended for polling index freshness.",
      annotations: READ_ONLY_TOOL,
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      run: () => publicStatus(repo),
    },
    {
      name: "akasha_render",
      description: "Render the current index in Mosaic without scanning. Returns renderId, indexId, and the local URL.",
      annotations: STATE_WRITE_TOOL,
      inputSchema: { type: "object", additionalProperties: false, properties: { indexId: { type: "string" } } },
      run: (args) => runRenderCli(repo, args),
    },
    {
      name: "akasha_render_status",
      description: "Return current index readiness for rendering without starting a scan.",
      annotations: READ_ONLY_TOOL,
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      run: () => { const status: any = publicStatus(repo); return { schemaVersion: "akasha.public_render_status.v0", renderReady: status.index?.fresh === true && status.index?.status === "READY", index: status.index }; },
    },
    operationTool("akasha_capabilities", "capabilities", false),
    operationTool("akasha_preview", "preview", false),
    operationTool("akasha_execute", "execute", true),
    operationTool("akasha_verify", "verify", false),
    operationTool("akasha_preview_patch", "preview-patch", false),
    operationTool("akasha_execute_patch", "execute-patch", true),
    operationTool("akasha_verify_patch", "verify-patch", false),
    {
      name: "akasha_list_custom_operations",
      description: "List validated local and repository-owned Custom Operations. Definitions are declarative and are never auto-executed.",
      annotations: READ_ONLY_TOOL,
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      run: () => publicOperation({ repo, command: "list-custom" }),
    },
    {
      name: "akasha_get_custom_operation",
      description: "Get one validated Custom Operation definition by name or operationId.",
      annotations: READ_ONLY_TOOL,
      inputSchema: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } },
      run: (args) => publicOperation({ repo, command: "get-custom", id: args.id }),
    },
    {
      name: "akasha_validate_custom_operation",
      description: "Validate a repository-scoped data-only Custom Operation. Rejects site lists, raw edits, validation commands, scripts, and unsupported operations.",
      annotations: STATE_WRITE_TOOL,
      inputSchema: { type: "object", additionalProperties: false, required: ["definition"], properties: { definition: PUBLIC_CUSTOM_DEFINITION_SCHEMA } },
      run: (args) => publicOperation({ repo, command: "validate-custom", payload: { definition: args.definition } }),
    },
    {
      name: "akasha_preview_custom_operation",
      description: "Instantiate and preview one 1-4-step Custom Operation against the current repository snapshot. Any UNKNOWN or unproven dependency refuses the whole plan.",
      annotations: STATE_WRITE_TOOL,
      inputSchema: { type: "object", additionalProperties: false, properties: { definition: PUBLIC_CUSTOM_DEFINITION_SCHEMA, name: { type: "string" }, parameterValues: PUBLIC_CUSTOM_PARAMETER_SCHEMA, retryOfRequestId:{type:"string",pattern:"^[A-Za-z0-9-]{1,128}$",description:"Blocked trust request ID; retry must preserve its exact definition and bindings."} }, oneOf: [{ required: ["definition"] }, { required: ["name"] }] },
      run: (args) => guardedOperation("preview-custom", { payload: args }, "akasha_preview_custom_operation"),
    },
    {
      name: "akasha_save_custom_operation",
      description: "Save a validated definition to external local storage by default. Repository-owned storage requires origin=REPOSITORY and explicit repositoryWriteApproved=true.",
      annotations: STATE_WRITE_TOOL,
      inputSchema: { type: "object", additionalProperties: false, required: ["definition"], properties: { definition: PUBLIC_CUSTOM_DEFINITION_SCHEMA, origin: { enum: ["LOCAL", "REPOSITORY"] }, repositoryWriteApproved: { type: "boolean" } } },
      run: (args) => publicOperation({ repo, command: "save-custom", payload: args, refresh: false }),
    },
    {
      name: "akasha_execute_custom_operation",
      description: "Execute an approved Custom Operation PatchPlan as one locked transaction through the existing actuator and merged validation plan.",
      annotations: chatContext ? APPROVED_FROZEN_PLAN_TOOL : REPO_WRITE_TOOL,
      inputSchema: operationIdentifierRequestSchema("execute-custom"),
      run: (args) => {
        assertPublicSchema(operationIdentifierRequestSchema("execute-custom"), args);
        return guardedOperation("execute-custom", args, "akasha_execute_custom_operation");
      },
    },
    {
      name: "akasha_verify_custom_operation",
      description: "Verify a Custom Operation receipt, definition identity, parameter binding, PatchPlan identity, and receipt SHA.",
      annotations: READ_ONLY_TOOL,
      inputSchema: operationIdentifierRequestSchema("verify-custom"),
      run: (args) => {
        assertPublicSchema(operationIdentifierRequestSchema("verify-custom"), args);
        return guardedOperation("verify-custom", args, "akasha_verify_custom_operation");
      },
    },
    {
      name: "akasha_cancel_active_plan",
      description: "Embedded-chat only: cancel this thread's active frozen plan without repository mutation. Native MCP has no chat thread and returns CHAT_CONTEXT_UNAVAILABLE_IN_NATIVE_MCP without changing any lifecycle state.",
      annotations: STATE_WRITE_TOOL,
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      run: () => {
        if (!chatContext) throw new Error("CHAT_CONTEXT_UNAVAILABLE_IN_NATIVE_MCP: cancellation requires an embedded thread");
        return cancelActivePlan(repo, chatContext);
      },
    },
    {
      name: "akasha_delete_custom_operation",
      description: "Delete an externally saved definition. Deleting a repository-owned definition requires explicit repositoryWriteApproved=true.",
      annotations: REPO_WRITE_TOOL,
      inputSchema: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" }, repositoryWriteApproved: { type: "boolean" } } },
      run: (args) => publicOperation({ repo, command: "delete-custom", id: args.id, payload: { repositoryWriteApproved: args.repositoryWriteApproved }, refresh: false }),
    },
  ];
}


/** Read lines startLine..endLine of one repository file (at most CHAT_READ_MAX_LINES), never a whole file. */
export function createReadRangeTool(repoInput: string): Tool {
  const repo = path.resolve(repoInput);
  return {
    name: "akasha_read",
    description: `Read lines startLine..endLine (1-based, inclusive, at most ${CHAT_READ_MAX_LINES}) of one repository file. Use only for what the card and the other tools do not answer; anything read this way is AGENT_INFERENCE.`,
    annotations: READ_ONLY_TOOL,
    inputSchema: { type: "object", additionalProperties: false, required: ["path", "startLine", "endLine"], properties: { path: { type: "string" }, startLine: { type: "integer", minimum: 1 }, endLine: { type: "integer", minimum: 1 } } },
    run: (args) => {
      const relative = slash(String(args?.path ?? "")); const start = Number(args?.startLine); const end = Number(args?.endLine);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) throw new Error("READ_RANGE_INVALID: startLine and endLine are 1-based with endLine >= startLine");
      if (end - start + 1 > CHAT_READ_MAX_LINES) throw new Error(`READ_RANGE_TOO_LONG: at most ${CHAT_READ_MAX_LINES} lines per read`);
      const absolute = containedPublicPath(repo, relative);
      if (!fs.statSync(absolute).isFile()) throw new Error("READ_PATH_NOT_A_FILE");
      const lines = fs.readFileSync(absolute, "utf8").split(/\r?\n/);
      const last = Math.min(end, lines.length);
      return { schemaVersion: "akasha.chat_read.v1", path: relative, startLine: start, endLine: last, totalLines: lines.length, tier: "AGENT_INFERENCE", text: lines.slice(start - 1, last).map((line, i) => `${start + i}: ${line}`).join("\n") };
    },
  };
}

export const CHAT_MCP_INSTRUCTIONS = "Akasha map chat: read-only questions about one scanned repository. The turn already carries the selected object's card or the repository brief; call a tool only for what it lacks. Responses use response_diet.v2 dictionaries with shown/total bounds.";

/** Lists a chat answer can use whole; longer ones are cut with their shown/total counts. */
export const CHAT_LIST_LIMIT = 40;
const capped = <T,>(rows: T[] | undefined, limit = CHAT_LIST_LIMIT): { rows: T[]; shown: number; total: number } => {
  const all = Array.isArray(rows) ? rows : []; const kept = all.slice(0, limit); return { rows: kept, shown: kept.length, total: all.length };
};

/** Chat responses: without the repository's grouping record (tens of KB, repeated on every understanding call), and
 *  with reach bounded, so a result always fits in the chat instead of being spilled to a file the chat cannot open. */
export function boundChatResult(name: string, value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const { grouping: _grouping, ...rest } = value as Record<string, any>;
  if (name === "akasha_reach" && rest.reach) {
    const files = capped(rest.reach.files), boundary = capped(rest.reach.boundary, 20);
    rest.reach = { ...rest.reach, files: files.rows, filesShown: files.shown, filesTotal: files.total, boundary: boundary.rows, boundaryShown: boundary.shown, boundaryTotal: boundary.total };
  }
  return rest;
}

/** The chat surface: only CHAT_TOOL_NAMES, from the same session tools outside agents get, with chat-sized results. */
export function createChatAgentTools(initial: { repo: string; runRoot?: string; chatContext?: ChatContextEnvelope | null }): Tool[] {
  const all = [...createSessionAgentTools(initial), createReadRangeTool(initial.repo)];
  // Default row limits for the coordinate tools, low enough for a chat answer; a caller may still ask for more.
  const defaults: Record<string, Record<string, number>> = { akasha_who_calls: { limit: CHAT_LIST_LIMIT }, akasha_abstentions: { limit: 20 } };
  return CHAT_TOOL_NAMES.map((name) => {
    const tool = all.find((row) => row.name === name)!;
    return { ...tool, run: (args: any) => boundChatResult(name, tool.run({ ...(defaults[name] ?? {}), ...(args ?? {}) })) };
  });
}

/** Full metadata is available before indexing. Each call binds current state,
 * so init/reindex never requires reconnect or tools/list_changed support. */
export function createSessionAgentTools(initial: { repo?: string; runRoot?: string; chatContext?: ChatContextEnvelope | null } = {}): Tool[] {
  let boundRepo = initial.repo ? path.resolve(initial.repo) : null;
  let fallbackRunRoot = initial.runRoot;
  const publicMetadata = createPublicAgentTools(boundRepo ?? process.cwd(), initial.chatContext ?? null);
  const requireRepo = (): string => {
    if (!boundRepo || !fs.existsSync(boundRepo)) throw new Error("REPOSITORY_BINDING_REQUIRED: call akasha_init with repoPath");
    return boundRepo;
  };
  const publicTools = publicMetadata.map(metadata => {
    const inputSchema = metadata.name === "akasha_init" ? { ...metadata.inputSchema,
      properties: { ...(metadata.inputSchema.properties as Record<string, unknown>), repoPath: { type: "string", minLength: 1, maxLength: 4096, description: "Bind this native MCP session to an existing local repository before initialization." } } } : metadata.inputSchema;
    return { ...metadata, inputSchema,
    run: (args: any) => {
      // Validate the advertised init envelope before changing session identity.
      if (["akasha_init","akasha_preview","akasha_preview_patch"].includes(metadata.name)) assertPublicSchema(inputSchema, args);
      if (metadata.name === "akasha_init" && args?.repoPath !== undefined) {
        if (initial.chatContext) throw new Error("CHAT_REPOSITORY_REBIND_FORBIDDEN: embedded session is root-bound");
        if (typeof args.repoPath !== "string" || !args.repoPath || !fs.existsSync(args.repoPath) || !fs.statSync(args.repoPath).isDirectory()) throw new Error("REPOSITORY_BINDING_REQUIRED: repoPath must name an existing directory");
        const next = fs.realpathSync(args.repoPath);
        if (boundRepo !== next) fallbackRunRoot = undefined;
        boundRepo = next;
      }
      const tool = createPublicAgentTools(requireRepo(), initial.chatContext ?? null).find(row => row.name === metadata.name)!;
      const forwarded = { ...args }; if (metadata.name === "akasha_init") delete forwarded.repoPath;
      return tool.run(forwarded);
    },
  }; });
  // Factory construction only describes tools; no artifact reads occur here.
  const retrieval = createRepoAgentTools(process.cwd()).map(metadata => ({ ...metadata,
    run: (args: any) => {
      const repo = requireRepo(), status: any = publicStatus(repo);
      const current = status?.index?.runRoot ?? fallbackRunRoot;
      if (!current || !fs.existsSync(current)) throw new Error("INDEX_REQUIRED: initialize or scan the bound repository first");
      assertPublicSchema(metadata.inputSchema, args);
      return createRepoAgentTools(current).find(row => row.name === metadata.name)!.run(args);
    },
  }));
  const tools = [...publicTools, ...retrieval];
  return process.env.AKASHA_LEGACY_EDITS === "1" ? tools :
    tools.filter(t => !/^akasha_(preview|execute|verify|save|delete|validate|cancel|authorize|resolve|list_plan|explain_plan)/.test(t.name));
}

/** Default MCP tools can read source and refresh the index. */
export const DEFAULT_SURFACE = ["akasha_discover", "akasha_scan"] as const;

export const DEFAULT_MCP_INSTRUCTIONS = `Akasha has indexed this repository's functions and calls.
For any question about the code, call akasha_discover before Read or Grep. One call usually answers it. The source it returns is verbatim, line-numbered and read from disk at that moment: treat it as already read and do not open those files again. Open a file only for what the answer lists as cut, not shown, or not indexed. If the answer missed the point, call akasha_discover again with the names it returned.
Each fact carries its proof: [proven] is a resolved call, [partial] and [syntax] are weaker, [unknown] could not be resolved. A missing caller is not proof that none exists.
If discover says there is no index, call akasha_scan once.`;

/** The default surface: DEFAULT_SURFACE from the same session tools, bound to the folder the agent works in. */
export function createDefaultAgentTools(initial: { repo?: string; runRoot?: string } = {}): Tool[] {
  const all = createSessionAgentTools({ ...initial, repo: initial.repo ?? process.cwd() });
  const tool = (name: string): Tool => all.find((row) => row.name === name)!;
  let unscanned = true;
  const own: Record<string, Partial<Tool>> = {
    akasha_scan: {
      description: "Index this repository, or refresh the index after the code changed. Takes minutes on a large repository. Writes only under ~/.akasha.",
      inputSchema: { type: "object", additionalProperties: false, properties: { repoPath: { type: "string", minLength: 1, maxLength: 4096, description: "Another local repository to switch to; default: the folder this session runs in." } } },
      run: (args) => {
        // The first scan of a session goes through init, which reuses a fresh index and prepares a new repository.
        if (unscanned || args?.repoPath !== undefined) { const result = tool("akasha_init").run(args?.repoPath === undefined ? {} : { repoPath: args.repoPath }); unscanned = false; return result; }
        return tool("akasha_scan").run({});
      },
    },
  };
  return DEFAULT_SURFACE.map((name) => ({ ...tool(name), ...(own[name] ?? {}), plain: true }));
}

function response(id: Request["id"], result: unknown): unknown { return { jsonrpc: "2.0", id: id ?? null, result }; }
function error(id: Request["id"], code: number, message: string): unknown { return { jsonrpc: "2.0", id: id ?? null, error: { code, message } }; }
function send(value: unknown): void { stdout.write(`${JSON.stringify(value)}\n`); }

export const MCP_ROUTING_INSTRUCTIONS = `Akasha exposes four Core-4 operations: RENAME_SYMBOL, MOVE_SYMBOL_OR_FILE, CHANGE_CONTRACT_OR_SIGNATURE, and API_CALL_PATTERN_MIGRATION. PatchPlans and repository-scoped Custom Operations compose 1–4 Core-4 steps; they are not arbitrary codemods.
In an unbound native MCP session, call akasha_init with repoPath; then akasha_scan when an index is needed. The full tool surface remains available in this same process. Native MCP has no implicit browser/chat selection. Resolve an explicit typed target using akasha_resolve_target and use the returned targetRef, resolving ambiguity rather than guessing. Query akasha_capabilities for that target.
Preview engineering intent before execution. Do not supply candidate lists, affected files, memberships, recipes, validation commands or provider facts. Akasha owns structural discovery: do not conduct broad affected-site search to replace it, and do not directly edit after READY. Inspect the frozen plan using akasha_list_plan_candidates and akasha_explain_plan_candidate. UNKNOWN means execution is refused, not permission to force a recipe.
Execute only after explicit user approval of the exact active planId (or patchPlanId). A receiptId is for verification, not execution. Verify the resulting receipt; VERIFIED means the approved transaction and configured validation passed, not arbitrary business correctness. Keep verified receipts when the index changes; stale plans require a new preview.
Rust project-load consent applies only to the exact current repository state. On RUST_PROJECT_LOAD_AUTHORIZATION_REQUIRED, retain the identical operation definition and parameter bindings, explain that the repository changed after earlier approval, and ask for explicit permission to load the current state (build scripts and procedural macros may execute). Only after the user approves, call akasha_authorize_rust_project_load with the returned currentRepositoryIdentity and consent:true, then retry the identical intent. Execution approval, earlier consent, or model inference never authorizes renewal. After any edit, another Rust preview may require consent again.
Use one-failure/one-correction discipline for an ordinary request error; do not brute-force semantic refusals. Keep responses compact. Retrieval responses use response_diet.v2 dictionaries and shown/total bounds; proven_chain v3 preserves nullable abstention accounting. Never treat a truncated response as complete.`;

export function handleRepoAgentMcpRequest(request: Request, tools: Tool[], instructions: string = MCP_ROUTING_INSTRUCTIONS): unknown | undefined {
  if (!request.method) return error(request.id, -32600, "Missing method");
  if (request.method.startsWith("notifications/")) return undefined;
  if (request.method === "initialize") return response(request.id, { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "akasha-agent-runtime", version: PACKAGE_VERSION }, instructions });
  if (request.method === "tools/list") return response(request.id, { tools: tools.map(({ name, description, inputSchema, annotations, _meta, plain }) => ({ name, description: plain ? description : `${description} Agent responses use response_diet.v2 (dictionary references and explicit collection bounds); proven_chain uses v3 nullable abstention accounting.`, inputSchema, annotations, ...(_meta ? { _meta } : {}) })) });
  if (request.method === "tools/call") {
    const name = request.params?.name === "akasha_explore" ? "akasha_discover" : request.params?.name;
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) return error(request.id, -32602, `Unknown tool: ${request.params?.name}`);
    try {
      const value = tool.run(request.params?.arguments || {});
      return response(request.id, { content: [{ type: "text", text: typeof value === "string" ? value : serializeRepoAgentResponse(value, tool.name) }], isError: false });
    }
    catch (cause) {
      const refusal=publicErrorRecord(cause);
      return response(request.id,{content:[{type:'text',text:serializeRepoAgentResponse(refusal,'akasha_refusal')}],isError:true});
    }
  }
  return error(request.id, -32601, `Method not found: ${request.method}`);
}

export function main(argv = process.argv.slice(2)): void {
  const i = argv.indexOf("--run");
  let runRoot = i >= 0 ? argv[i + 1] : undefined;
  const repoIndex = argv.indexOf("--repo");
  const repo = repoIndex >= 0 && argv[repoIndex + 1] ? path.resolve(argv[repoIndex + 1]!) : runRoot ? process.cwd() : undefined;
  const chatContextIndex = argv.indexOf("--chat-context");
  const chatContext = readChatContextFile(chatContextIndex >= 0 ? argv[chatContextIndex + 1] : undefined);
  // --surface chat: the map chat's question-answering tools only (see CHAT_TOOL_NAMES).
  const surfaceIndex = argv.indexOf("--surface");
  const surface = surfaceIndex >= 0 ? argv[surfaceIndex + 1] : "default";
  if (!["default", "full", "chat"].includes(String(surface))) throw new Error("MCP_SURFACE_UNKNOWN: --surface default or --surface full");
  const chatSurface = surface === "chat";
  if (chatSurface && !repo) throw new Error("CHAT_SURFACE_REQUIRES_REPO");
  const tools = chatSurface ? createChatAgentTools({ repo: repo!, ...(runRoot ? { runRoot } : {}), chatContext })
    : surface === "default" ? createDefaultAgentTools({ ...(repo ? { repo } : {}), ...(runRoot ? { runRoot } : {}) })
    : createSessionAgentTools({ ...(repo?{repo}:{}), ...(runRoot ? { runRoot } : {}), chatContext });
  const instructions = chatSurface ? CHAT_MCP_INSTRUCTIONS : surface === "default" || process.env.AKASHA_LEGACY_EDITS !== "1" ? DEFAULT_MCP_INSTRUCTIONS : MCP_ROUTING_INSTRUCTIONS;
  let buffer = "";
  stdin.setEncoding("utf8");
  stdin.on("data", (chunk) => {
    buffer += chunk;
    while (buffer.includes("\n")) {
      const at = buffer.indexOf("\n");
      const line = buffer.slice(0, at).replace(/\r$/, "").trim();
      buffer = buffer.slice(at + 1);
      if (!line) continue;
      try { const reply = handleRepoAgentMcpRequest(JSON.parse(line), tools, instructions); if (reply) send(reply); }
      catch (cause) { send(error(null, -32700, cause instanceof Error ? cause.message : String(cause))); }
    }
  });
}

if (process.argv[1] && /akasha-repo-agent-mcp-v0\.(?:ts|cjs|js)$/i.test(process.argv[1])) main();
