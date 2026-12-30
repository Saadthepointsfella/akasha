import fs from "node:fs";
import { fileCard, groupCard, readStoredGraph, resolveRef, type UnderstandIndex } from "./lib/understand-v1";
import { journeysResponse, readJourneys } from "./lib/understand-journeys-v1";
import path from "node:path";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import readline from "node:readline";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { brotliCompressSync, gzipSync, constants as zlibConstants } from "node:zlib";
import { diagnoseRepoScanManifest, inspectEmptyCallsHealth } from "./lib/repo-scan-manifest-v1";
import { buildContextPack } from "./akasha-context-pack-v0";
import { preflightForScanExecutionContext, type LaneOffer } from "./lib/akasha-capability-lanes-v0";
import { buildScanExecutionProfile, publicExecutionProfile, scanRunRoot, type ScanExecutionProfile } from "./lib/akasha-scan-execution-v0";
import { RENDER_COUNTS_SOURCE, renderCountsFromManifest, sha256File } from "./akasha-render-pack-v1";
import { cmds } from "./lib/akasha-command-emitter-v0";
import { readScanCompletion } from "./lib/scan-completion-v0";
import { decodeRepoAgentResponse } from "./lib/repo-agent-response-diet-v0";
import { publicErrorRecord, readPublicErrorRecord, PublicTransportRefusal } from "./lib/public-error-boundary-v1";
import { assertOperationIdentifier, PublicIntentRefusal } from "./lib/public-operation-schema-v1";
import { operationUiEventFile, operationUiMarkerFields, operationUiRuntimeDir, operationUiGlobalRuntimeDir } from "./lib/akasha-operation-ui-events-v0";
import { safeRepoSlug } from "./repo-source-resolver-v0";
import { buildChatContextEnvelope, type ChatContextEnvelope } from "./lib/chat-structural-intent-router-v1";
import { chatTurnCard, type TurnCard, type TurnCardMiss } from "./lib/chat-turn-card-v1";
export { chatTurnCard };
import { CHAT_TOOL_NAMES } from "./lib/chat-surface-v1";

export const UI_API_SCHEMA_VERSION = "akasha.ui_api.v0.2.8" as const;
export const AGENT_PROMPT_VERSION = "akasha.repo_agent_prompt.v5+structural_routing.v1+rust_trust.v1" as const;
export const DEFAULT_AGENT_IDLE_MS = 10 * 60_000;
const slash = (value: string): string => value.replaceAll("\\", "/");
const now = (): string => new Date().toISOString();
const DIST = process.env.AKASHA_DIST_DIR || null;
// Dev commands in this repo run from the Akasha workspace; packaged commands carry AKASHA_DIST_DIR.
// Avoid import.meta.url here because this module is bundled into scan-tree CJS entries as well as its own CLI.
const SOURCE_ROOT = process.env.AKASHA_SOURCE_ROOT || (DIST ? path.resolve(DIST, "..") : process.cwd());
// Installed packages always serve their sibling canonical Mosaic bundle. The override is intentionally
// dev-only so cwd, repo identity, ports, and neighbouring checkouts can never select packaged UI bytes.
const UI_FRONTEND_DIST = DIST
  ? path.join(DIST, "mosaic-v1")
  : path.resolve(process.env.AKASHA_UI_FRONTEND_DIST || path.join(SOURCE_ROOT, "dev", "mosaic-v1", "dist"));
const uiRuntimeDir = operationUiRuntimeDir;
/** Where the UI keeps per-repository runtime state (chat sessions, operation events). */
export const uiRuntimeDirFor = (repoPath: string): string => uiRuntimeDir(repoPath);
const uiServerMarkerPath = (repoPath: string): string => path.join(uiRuntimeDir(repoPath), "ui-server.json");
const globalUiRuntimeDir = operationUiGlobalRuntimeDir;
const globalUiServerMarkerPath = (): string => path.join(globalUiRuntimeDir(), "ui-server.global.json");
const encodedSectionCache = new Map<string, Buffer>();
const acceptedEncoding = (req: IncomingMessage): "br" | "gzip" | null => {
  const value = String(req.headers["accept-encoding"] ?? "").toLowerCase();
  return value.includes("br") ? "br" : value.includes("gzip") ? "gzip" : null;
};
const encodedFile = (absolute: string, sha256: string, encoding: "br" | "gzip"): Buffer => {
  const key = `${sha256}:${encoding}`; const cached = encodedSectionCache.get(key); if (cached) return cached;
  const source = fs.readFileSync(absolute); const value = encoding === "br" ? brotliCompressSync(source, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } }) : gzipSync(source, { level: 6 });
  encodedSectionCache.set(key, value); return value;
};
const UI_ASSET_MANIFEST_NAME = "canonical-ui-asset-manifest.json";
const FRONTEND_MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".map": "application/json; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml", ".ttf": "font/ttf", ".woff": "font/woff", ".woff2": "font/woff2" };
function uiAssetIdentity(): Record<string, unknown> | null {
  const manifestPath = path.join(UI_FRONTEND_DIST, UI_ASSET_MANIFEST_NAME);
  if (!fs.existsSync(manifestPath)) return null;
  try {
    const source = fs.readFileSync(manifestPath);
    const parsed = JSON.parse(source.toString("utf8")) as Record<string, unknown>;
    return { ...parsed, assetManifestSha256: createHash("sha256").update(source).digest("hex").toUpperCase() };
  } catch { return null; }
}
function serveFrontend(req: IncomingMessage, res: ServerResponse, pathname: string): void {
  const index = path.join(UI_FRONTEND_DIST, "index.html");
  if (!fs.existsSync(index)) {
    const html = "<!doctype html><meta charset=utf-8><title>Akasha</title><h1>Akasha backend ready</h1><p>The frontend bundle is not installed in this backend-only build.</p>";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(html); return;
  }
  const requested = pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1));
  const absolute = path.resolve(UI_FRONTEND_DIST, requested);
  const inside = absolute === index || absolute.startsWith(`${path.resolve(UI_FRONTEND_DIST)}${path.sep}`);
  if (!inside) { res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }); res.end("forbidden"); return; }
  if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(`frontend asset not found: ${requested}`); return;
  }
  const chosen = absolute;
  const source = fs.readFileSync(chosen); const hash = createHash("sha256").update(source).digest("hex").toUpperCase(); const etag = `"${hash}"`;
  const immutable = new URL(req.url ?? "/", "http://akasha.local").searchParams.get("v") === hash;
  const cacheControl = immutable ? "public, max-age=31536000, immutable" : chosen === index ? "no-cache" : "public, max-age=0, must-revalidate";
  if (req.headers["if-none-match"] === etag) { res.writeHead(304, { etag, "x-akasha-asset-sha256": hash, "cache-control": cacheControl, vary: "accept-encoding" }); res.end(); return; }
  const encoding = acceptedEncoding(req); const payload = encoding ? encodedFile(chosen, hash, encoding) : source;
  const identity = uiAssetIdentity();
  const headers: Record<string, string | number> = { "content-type": FRONTEND_MIME[path.extname(chosen).toLowerCase()] ?? "application/octet-stream", "content-length": payload.byteLength, "cache-control": cacheControl, etag, "x-akasha-asset-sha256": hash, vary: "accept-encoding" };
  if (typeof identity?.uiBuildId === "string") headers["x-akasha-ui-build-id"] = identity.uiBuildId;
  if (typeof identity?.assetManifestSha256 === "string") headers["x-akasha-ui-manifest-sha256"] = identity.assetManifestSha256;
  if (encoding) headers["content-encoding"] = encoding;
  res.writeHead(200, headers); if (req.method === "HEAD") res.end(); else res.end(payload);
}

export const ROOT_STATUS_VALUES = ["healthy", "degraded", "quarantined", "legacy", "suspect", "superseded"] as const;
type RootStatus = typeof ROOT_STATUS_VALUES[number];
type CountSource = "manifest" | "language_summary";
type CallsCountSource = "calls_summary" | "unavailable";
type UnavailableAggregate = { available: false; source: string; reason: string };
export type Root = {
  id: string; runRoot: string; repoPath: string; capturedAt: string | null; sourceCommit: string | null;
  sourceDirty: boolean | null; citable: boolean; active: boolean; scanVerdict: string | null;
  manifestSchemaVersion: string | null;
  pipelineVersion: { gitDescribe: string; bundleSha256: string; artifactKind: string } | null;
  statusPrimary: RootStatus; statusFlags: RootStatus[]; statusMessage: string;
  blockedTiers: Array<{ capabilityId: string; reason: string }>;
  supersession: { isSuperseded: boolean; supersededBy: string | null; at: string | null; reason: string | null };
  languages: Array<{
    language: string; evidenceTier: string | null;
    counts: ({ available: true; source: CountSource; files: number; symbols: number; references: number; unknowns: number } | UnavailableAggregate);
    calls: ({ available: true; source: "calls_summary"; callsSymbolEdges: number; provenSites: number } | UnavailableAggregate);
  }>;
  /** callsSymbolEdges is the symbol-grain CALLS count; the map draws render.callsEdges file-pair rows. */
  calls: ({ available: true; source: "calls_summary"; callsSymbolEdges: number; provenSites: number; uniqueCallers: number; uniqueCallees: number; abstainedSites: number; byReason: Record<string, number> } | UnavailableAggregate);
  render: ({ available: true; source: "render_pack_manifest.v1.json#sectionCounts"; fileTiles: number; dataStars: number; dataRays: number; callsEdges: number; callsAbstentions: number } | UnavailableAggregate);
  renderPackSha256: string | null;
  coverage: { canPresentAsCompleteGraph: boolean };
};
type EventRow = { seq: number; type: string; at: string; [key: string]: unknown };
export type ChatSelection = {
  id: string; kind: "file" | "symbol" | "data_node" | "data_ray" | "district" | "district_arc" | "abstention" | "coverage" | "unknown"; label: string;
  file: string | null; line: number | null; language: string | null; relatedFiles: string[]; memberFiles: string[];
};
export type ChatTurnPlan = {
  schemaVersion: "akasha.chat_turn_plan.v0"; selectionMode: "none" | "selection_first" | "explicit_repo_override";
  questionShape: "repo_overview" | "differential" | "causal_chain" | "selection_file_or_symbol" | "selection_data_node" | "selection_district" | "targeted_evidence";
  toolPlan: string[]; selection: ChatSelection | null;
};
type SessionMessage = { role: "user" | "assistant"; text: string; selection: ChatSelection | null; turnPlan: ChatTurnPlan | null; structuralContext: ChatContextEnvelope | null; card?: TurnCard | TurnCardMiss | null };
type Session = { threadId: string; backend: "codex" | "claude"; messages: SessionMessage[]; events: EventRow[]; clients: Set<ServerResponse>; process: ChildProcess | null; lastActivity: number; idleTimer: NodeJS.Timeout | null };
export type ParsedAgentOutput = { answer: string; claimSource: string; usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number } };

function readJson(file: string): any | null { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } }
function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8"); fs.renameSync(tmp, file);
}
function sha256(file: string): string { return createHash("sha256").update(fs.readFileSync(file)).digest("hex").toUpperCase(); }
function manifestFor(runRoot: string): any | null { return readJson(path.join(runRoot, "repo-scan-manifest.v0.json")); }
function sourceFor(runRoot: string): any | null { return readJson(path.join(runRoot, "akasha-repo-source.v0.json")); }

const nonnegative = (value: unknown): number => Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : 0;
function callsBreakdown(summary: any): Record<string, number> {
  return {
    unresolved_dynamic_dispatch: nonnegative(summary?.dynamicAbstainSites),
    external_callee: nonnegative(summary?.externalCalleeSites),
    unresolved_reference: nonnegative(summary?.unresolvedReferenceSites),
    coverage_excluded: nonnegative(summary?.coverageExcludedSites),
    caller_context_gap: nonnegative(summary?.callerContextGaps),
    non_callable_target: nonnegative(summary?.nonCallableTargetSites),
    dispatch_abstain: nonnegative(summary?.dispatchAbstainSites),
  };
}
function callsView(runRoot: string): Root["calls"] {
  const summaryPath = path.join(runRoot, "calls", "v1", "calls_summary.json");
  const summary = readJson(summaryPath);
  if (!summary) return { available: false, source: "calls_summary", reason: fs.existsSync(summaryPath) ? "calls_summary_invalid" : "calls_summary_missing" };
  const required = ["provenCallEdges", "provenCallSites", "uniqueCallers", "uniqueCallees", "dynamicAbstainSites", "externalCalleeSites", "unresolvedReferenceSites", "coverageExcludedSites", "callerContextGaps", "nonCallableTargetSites", "dispatchAbstainSites"];
  if (!required.every((key) => Number.isFinite(Number(summary[key])) && Number(summary[key]) >= 0)) return { available: false, source: "calls_summary", reason: "calls_summary_incomplete" };
  const byReason = callsBreakdown(summary);
  return {
    available: true, source: "calls_summary",
    callsSymbolEdges: nonnegative(summary.provenCallEdges), provenSites: nonnegative(summary.provenCallSites),
    uniqueCallers: nonnegative(summary.uniqueCallers), uniqueCallees: nonnegative(summary.uniqueCallees),
    abstainedSites: Object.values(byReason).reduce((sum, count) => sum + count, 0), byReason,
  };
}
function languageViews(runRoot: string, manifest: any): Root["languages"] {
  const languageRoot = path.join(runRoot, "language-substrate");
  if (!fs.existsSync(languageRoot)) return [];
  const prefixes: Record<string, string> = { python: "python", typescript: "typescript", rust: "rust" };
  const rows: Root["languages"] = [];
  const callsSummary = readJson(path.join(runRoot, "calls", "v1", "calls_summary.json"));
  for (const entry of fs.readdirSync(languageRoot, { withFileTypes: true }).filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const language = entry.name; const prefix = prefixes[language] ?? language;
    const summary = readJson(path.join(languageRoot, language, "merged", "v1", "language_substrate_summary.json")) ?? {};
    const manifestValues = ["FileCount", "SymbolCount", "ReferenceCount", "CallCount", "UnknownCount"].map((suffix) => manifest?.[`${prefix}Substrate${suffix}`]);
    const source: CountSource = manifestValues.every((value) => Number.isFinite(Number(value))) ? "manifest" : "language_summary";
    const values = source === "manifest" ? manifestValues : [summary?.counts?.files, summary?.counts?.symbols ?? summary?.symbols, summary?.counts?.references, summary?.counts?.calls, summary?.counts?.unknowns];
    const countsAvailable = [values[0], values[1], values[2], values[4]].every((value) => Number.isFinite(Number(value)) && Number(value) >= 0);
    const callsRow = callsSummary?.byLanguage?.[language];
    const callsAvailable = callsRow && Number.isFinite(Number(callsRow.provenEdges)) && Number.isFinite(Number(callsRow.provenCallSites));
    rows.push({
      language,
      evidenceTier: manifest?.[`${prefix}SubstrateEvidenceTier`] ?? (language === "rust" ? manifest?.substrateEvidenceTier : null) ?? summary?.substrateEvidenceTier ?? null,
      counts: countsAvailable
        ? { available: true, source, files: Number(values[0]), symbols: Number(values[1]), references: Number(values[2]), unknowns: Number(values[4]) }
        : { available: false, source: source === "manifest" ? "manifest" : "language_summary", reason: source === "manifest" ? "manifest_language_counts_incomplete" : "language_summary_missing_or_incomplete" },
      calls: callsAvailable
        ? { available: true, source: "calls_summary", callsSymbolEdges: Number(callsRow.provenEdges), provenSites: Number(callsRow.provenCallSites) }
        : { available: false, source: "calls_summary", reason: callsSummary ? "language_calls_missing_or_incomplete" : "calls_summary_missing" },
    });
  }
  return rows;
}
function supersessionFor(repoPath: string, runRoot: string): Root["supersession"] {
  const ledger = path.join(repoPath, ".akasha", "supersession-ledger.v1.ndjson");
  if (!repoPath || !fs.existsSync(ledger)) return { isSuperseded: false, supersededBy: null, at: null, reason: null };
  for (const line of fs.readFileSync(ledger, "utf8").split(/\r?\n/).filter(Boolean).reverse()) {
    try { const row = JSON.parse(line); if (row.previousRunRoot && path.resolve(row.previousRunRoot) === path.resolve(runRoot)) return { isSuperseded: true, supersededBy: slash(path.resolve(row.supersededBy)), at: typeof row.at === "string" ? row.at : null, reason: typeof row.reason === "string" ? row.reason : null }; } catch { /* an invalid ledger row is not promoted into status */ }
  }
  return { isSuperseded: false, supersededBy: null, at: null, reason: null };
}
function renderView(runRoot: string): Root["render"] {
  const manifestPath = path.join(runRoot, "render-pack", "v1", "render_pack_manifest.v1.json");
  const source = RENDER_COUNTS_SOURCE;
  if (!fs.existsSync(manifestPath)) return { available: false, source, reason: "render_pack_manifest_missing" };
  const counts = renderCountsFromManifest(runRoot);
  const values = [counts?.fileTiles, counts?.dataStars, counts?.dataRays, counts?.callsEdges, counts?.callsAbstentions];
  if (!values.every((value) => Number.isInteger(value))) return { available: false, source, reason: "render_pack_manifest_counts_incomplete" };
  return { available: true, source, fileTiles: values[0]!, dataStars: values[1]!, dataRays: values[2]!, callsEdges: values[3]!, callsAbstentions: values[4]! };
}

export function rootSummary(runRoot: string, activeRoot: string | null): Root {
  const manifest = manifestFor(runRoot);
  const source = sourceFor(runRoot);
  const resolved = source?.resolvedRepoInput ?? manifest?.resolvedRepoInput ?? manifest?.repo ?? {};
  const uiSourceBinding = readJson(path.join(runRoot, "ui-source-binding.v0.json"));
  const diagnosis = diagnoseRepoScanManifest(runRoot);
  const repoPath = path.resolve(uiSourceBinding?.repoPath ?? resolved.workingTreePath ?? resolved.repoPath ?? "");
  const supersession = supersessionFor(repoPath, runRoot);
  const status = new Set<RootStatus>(); const verdict = String(manifest?.scanVerdict ?? manifest?.verdict ?? "");
  if (fs.existsSync(path.join(runRoot, "QUARANTINE.md"))) status.add("quarantined");
  if (diagnosis.flags.includes("SUSPECT_EMPTY_CALLS")) status.add("suspect");
  if (diagnosis.flags.includes("LEGACY_UNSTAMPED")) status.add("legacy");
  const blockedTiers = Array.isArray(manifest?.blockedTiers) ? manifest.blockedTiers.map((row: any) => ({ capabilityId: String(row?.capabilityId ?? "unknown"), reason: String(row?.reason ?? "unspecified") })) : [];
  if (blockedTiers.length || diagnosis.flags.some((flag) => !["LEGACY_UNSTAMPED", "SUSPECT_EMPTY_CALLS"].includes(flag)) || /BLOCKED|DEGRADED|FAILED/i.test(verdict)) status.add("degraded");
  if (supersession.isSuperseded) status.add("superseded");
  if (!status.size) status.add("healthy");
  const precedence: RootStatus[] = ["quarantined", "suspect", "legacy", "degraded", "superseded", "healthy"];
  const statusFlags = precedence.filter((flag) => status.has(flag)); const calls = callsView(runRoot);
  const render = renderView(runRoot); const callsSummary = readJson(path.join(runRoot, "calls", "v1", "calls_summary.json"));
  const stampedV1 = diagnosis.manifestSchemaVersion === "akasha.repo_scan_manifest.v1";
  const renderPackManifestPath = path.join(runRoot, "render-pack", "v1", "render_pack_manifest.v1.json");
  return {
    id: path.basename(runRoot), runRoot: slash(path.resolve(runRoot)), repoPath: slash(repoPath),
    capturedAt: stampedV1 ? manifest?.capturedAt ?? null : null, sourceCommit: stampedV1 ? manifest?.sourceCommit ?? null : null,
    sourceDirty: stampedV1 && typeof manifest?.sourceDirty === "boolean" ? manifest.sourceDirty : null,
    citable: diagnosis.citable, active: activeRoot != null && path.resolve(activeRoot) === path.resolve(runRoot), scanVerdict: verdict || null,
    manifestSchemaVersion: diagnosis.manifestSchemaVersion,
    pipelineVersion: stampedV1 && manifest?.pipelineVersion && typeof manifest.pipelineVersion.gitDescribe === "string" ? { gitDescribe: manifest.pipelineVersion.gitDescribe, bundleSha256: String(manifest.pipelineVersion.bundleSha256 ?? ""), artifactKind: String(manifest.pipelineVersion.artifactKind ?? "") } : null,
    statusPrimary: statusFlags[0]!, statusFlags, statusMessage: `${statusFlags.join(", ")}: ${diagnosis.message}`,
    blockedTiers, supersession, languages: languageViews(runRoot, manifest), calls, render,
    renderPackSha256: fs.existsSync(renderPackManifestPath) ? sha256File(renderPackManifestPath) : null,
    coverage: { canPresentAsCompleteGraph: callsSummary?.canPresentAsCompleteGraph === true },
  };
}

export function listUiRoots(repoPath: string, preferredRunRoot?: string | null, additionalRunRoots: string[] = []): Root[] {
  const topology = path.join(repoPath, ".akasha", "topology");
  const dirs = fs.existsSync(topology) ? fs.readdirSync(topology, { withFileTypes: true }).filter((row) => row.isDirectory()).map((row) => path.join(topology, row.name)) : [];
  if (preferredRunRoot && fs.existsSync(preferredRunRoot) && !dirs.some((dir) => path.resolve(dir) === path.resolve(preferredRunRoot))) dirs.push(path.resolve(preferredRunRoot));
  const configured = [readJson(path.join(repoPath, ".akasha", "config.json"))?.runRoot, ...((readJson(path.join(repoPath, ".akasha", "ui-roots.json"))?.runRoots ?? []) as unknown[])].filter((value): value is string => typeof value === "string" && fs.existsSync(value));
  for (const configuredRoot of [...configured, ...additionalRunRoots.filter((value) => fs.existsSync(value))]) if (!dirs.some((dir) => path.resolve(dir) === path.resolve(configuredRoot))) dirs.push(path.resolve(configuredRoot));
  const provisional = dirs.map((dir) => rootSummary(dir, null));
  const chosen = preferredRunRoot && fs.existsSync(preferredRunRoot) ? path.resolve(preferredRunRoot)
    : provisional.filter((root) => !root.statusFlags.some((flag) => ["degraded", "quarantined", "suspect", "legacy"].includes(flag))).sort((a, b) => String(b.capturedAt ?? "").localeCompare(String(a.capturedAt ?? "")) || b.id.localeCompare(a.id))[0]?.runRoot
      ?? null;
  return dirs.map((dir) => rootSummary(dir, chosen)).sort((a, b) => String(b.capturedAt ?? "").localeCompare(String(a.capturedAt ?? "")) || b.id.localeCompare(a.id));
}

function runGit(repoPath: string, args: string[]): { ok: boolean; text: string } {
  const result = spawnSync("git", ["-c", `safe.directory=${slash(path.resolve(repoPath))}`, "-C", repoPath, ...args], { encoding: "utf8", windowsHide: true });
  return { ok: result.status === 0, text: String(result.stdout ?? "").trim() };
}
export function computeStaleness(root: Root | null): { currentHead: string | null; manifestHead: string | null; aheadCount: number | null; dirtyCount: number | null; stale: boolean; reason: string | null } {
  if (!root || !root.repoPath) return { currentHead: null, manifestHead: root?.sourceCommit ?? null, aheadCount: null, dirtyCount: null, stale: true, reason: "source_repo_unavailable" };
  const head = runGit(root.repoPath, ["rev-parse", "HEAD"]); const status = runGit(root.repoPath, ["status", "--porcelain"]);
  const dirtyCount = status.ok ? status.text.split(/\r?\n/).filter(Boolean).length : null;
  let aheadCount: number | null = null;
  if (head.ok && root.sourceCommit) { const ahead = runGit(root.repoPath, ["rev-list", "--count", `${root.sourceCommit}..${head.text}`]); aheadCount = ahead.ok && /^\d+$/.test(ahead.text) ? Number(ahead.text) : null; }
  const stale = !head.ok || !root.sourceCommit || head.text !== root.sourceCommit || dirtyCount == null || dirtyCount > 0;
  const reason = !head.ok ? "git_head_unavailable" : !root.sourceCommit ? "manifest_commit_missing" : head.text !== root.sourceCommit ? "head_changed" : dirtyCount == null ? "git_status_unavailable" : dirtyCount > 0 ? "working_tree_dirty" : null;
  return { currentHead: head.ok ? head.text : null, manifestHead: root.sourceCommit, aheadCount, dirtyCount, stale, reason };
}

function commandCandidates(name: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const values: string[] = [];
  const add = (value: string | null | undefined): void => {
    if (!value) return;
    const absolute = path.resolve(value.trim());
    if (fs.existsSync(absolute) && !values.some((entry) => entry.toLowerCase() === absolute.toLowerCase())) values.push(absolute);
  };
  const extensions = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of String(env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean)) {
    for (const extension of extensions) add(path.join(dir, `${name}${extension}`));
  }
  const result = spawnSync(process.platform === "win32" ? "where.exe" : "which", [name], { encoding: "utf8", windowsHide: true, env });
  if (result.status === 0) for (const row of String(result.stdout).split(/\r?\n/)) add(row);
  return values;
}
function runDetectedCommand(executable: string, args: string[], env: NodeJS.ProcessEnv): ReturnType<typeof spawnSync> {
  if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(executable)) {
    return spawnSync(process.env.COMSPEC || "cmd.exe", ["/d", "/s", "/c", executable, ...args], { encoding: "utf8", windowsHide: true, timeout: 10_000, env });
  }
  return spawnSync(executable, args, { encoding: "utf8", windowsHide: true, timeout: 10_000, env });
}
export function detectBackends(repoPath = process.cwd(), sourceEnv: NodeJS.ProcessEnv = process.env): any {
  // Backend discovery uses the exact allowlisted PATH/HOME/tool context used by scan preflight and scanner
  // children. A shell-started server and a detached scan-started server therefore observe the same tools.
  const execution = buildScanExecutionProfile({ akashaRoot: SOURCE_ROOT, sourceRepo: repoPath, packaged: Boolean(DIST), networkPermission: false, env: sourceEnv });
  const env = execution.env;
  const codexPaths = commandCandidates("codex", env); const claudePaths = commandCandidates("claude", env);
  const probe = (candidates: string[], args: string[], accepts: (detail: string, status: number | null) => boolean): { result: ReturnType<typeof spawnSync> | null; detail: string; authenticated: boolean } => {
    let fallback: { result: ReturnType<typeof spawnSync>; detail: string } | null = null;
    for (const executable of candidates) {
      const result = runDetectedCommand(executable, args, env);
      const detail = `${result.stdout ?? ""}${result.stderr ?? ""}${result.error?.message ? `\n${result.error.message}` : ""}`.trim();
      if (!fallback || !result.error) fallback = { result, detail };
      if (accepts(detail, result.status)) return { result, detail, authenticated: true };
    }
    return { result: fallback?.result ?? null, detail: fallback?.detail ?? "not on PATH", authenticated: false };
  };
  const codexProbe = probe(codexPaths, ["login", "status"], (detail, status) => status === 0 && /logged in/i.test(detail));
  const claudeProbe = probe(claudePaths, ["auth", "status"], (detail, status) => status === 0 && !/logged out|not authenticated|"loggedIn"\s*:\s*false/i.test(detail));
  const codexDetail = codexProbe.detail; const claudeDetail = claudeProbe.detail;
  const row = (id: "codex" | "claude", onPath: boolean, authenticated: boolean, detail: string): Record<string, unknown> => ({
    id, onPath, authenticated, available: onPath && authenticated,
    state: !onPath ? "not_installed" : authenticated ? "available" : "logged_out",
    detail: detail || "status unavailable",
    installCopy: !onPath ? `${id === "codex" ? "Codex CLI" : "Claude Code"} is not installed or is not visible on PATH.` : null,
    loginCommand: onPath && !authenticated ? (id === "codex" ? cmds.codexLogin() : cmds.claudeLogin()) : null,
    recheckUrl: "/api/backends",
  });
  const codexAuthenticated = codexProbe.authenticated;
  const claudeAuthenticated = claudeProbe.authenticated;
  return { schemaVersion: "akasha.ui.backends.v0", backends: [
    row("codex", codexPaths.length > 0, codexAuthenticated, codexDetail),
    row("claude", claudePaths.length > 0, claudeAuthenticated, claudeDetail),
  ], detection: { execution: publicExecutionProfile(execution), envSource: "akasha.scan_execution_profile.v0" } };
}

function parseWindowsCsvRow(line: string): string[] {
  const fields: string[] = []; let value = ""; let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (quoted && line[i + 1] === '"') { value += '"'; i++; }
      else quoted = !quoted;
    } else if (char === "," && !quoted) { fields.push(value); value = ""; }
    else value += char;
  }
  fields.push(value); return fields;
}

// A run root is read-only (no file can be changed or added) but its owner can always delete it: the deny entry
// covers the write rights only. DE and DC (delete, delete child) are never denied, so a scan or test never leaves
// files the same user cannot remove. Older run roots that denied DE/DC are narrowed on their next activation.
// WA (write attributes) stays allowed: Node 22 opens a file with it to delete the file, so denying it made the tree undeletable.
const READ_ONLY_DENY_RIGHTS = ["WD", "AD", "WEA"];
export function windowsAclDenyPrincipal(aclText: string, user: string, groupCsv = ""): string | null {
  const principals = new Set<string>([user.trim()].filter(Boolean));
  for (const line of groupCsv.split(/\r?\n/).filter(Boolean)) {
    const fields = parseWindowsCsvRow(line);
    if (fields[0]?.trim()) principals.add(fields[0].trim());
    if (fields[2]?.trim()) principals.add(fields[2].trim());
  }
  const requiredRights = READ_ONLY_DENY_RIGHTS;
  for (const line of aclText.split(/\r?\n/)) {
    const normalized = line.toUpperCase();
    if (!normalized.includes("(DENY)")) continue;
    if (!requiredRights.every((right) => new RegExp(`\\b${right}\\b`).test(normalized))) continue;
    for (const principal of principals) if (normalized.includes(`${principal.toUpperCase()}:`)) return principal;
  }
  return null;
}

export function enforceRunRootReadOnly(runRootInput: string): { enforced: boolean; mechanism: string; detail: string } {
  const runRoot = path.resolve(runRootInput);
  if (!fs.existsSync(runRoot)) throw new Error(`RUN_ROOT_MISSING: ${slash(runRoot)}`);
  if (process.platform === "win32") {
    const who = spawnSync("whoami", [], { encoding: "utf8", windowsHide: true });
    const user = String(who.stdout ?? "").trim();
    if (who.status !== 0 || !user) throw new Error("RUN_ROOT_READONLY_IDENTITY_FAILED");
    const current = spawnSync("icacls", [runRoot], { encoding: "utf8", windowsHide: true });
    if (current.status !== 0) throw new Error(`RUN_ROOT_READONLY_ACL_INSPECTION_FAILED: ${String(current.stderr || current.stdout).trim()}`);
    const groups = spawnSync("whoami", ["/groups", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
    const existingPrincipal = windowsAclDenyPrincipal(String(current.stdout ?? ""), user, groups.status === 0 ? String(groups.stdout ?? "") : "");
    const undeletable = String(current.stdout ?? "").split(/\r?\n/).some((line) => /\(DENY\)/i.test(line) && line.toUpperCase().includes(`${user.toUpperCase()}:`) && /\b(DE|DC|WA)\b/.test(line.toUpperCase()));
    if (undeletable) {
      const removed = spawnSync("icacls", [runRoot, "/remove:d", user, "/T", "/C", "/Q"], { encoding: "utf8", windowsHide: true });
      if (removed.status !== 0) throw new Error(`RUN_ROOT_READONLY_ACL_NARROW_FAILED: ${String(removed.stderr || removed.stdout).trim()}`);
    } else if (existingPrincipal) return { enforced: true, mechanism: existingPrincipal.toUpperCase() === user.toUpperCase() ? "windows_acl_deny_write_existing" : "windows_acl_group_deny_write_existing", detail: `${existingPrincipal}: existing ${READ_ONLY_DENY_RIGHTS.join(",")} deny covers ${user}` };
    const deny = spawnSync("icacls", [runRoot, "/deny", `${user}:(OI)(CI)(${READ_ONLY_DENY_RIGHTS.join(",")})`], { encoding: "utf8", windowsHide: true });
    if (deny.status !== 0) throw new Error(`RUN_ROOT_READONLY_ACL_FAILED: ${String(deny.stderr || deny.stdout).trim()}`);
    return { enforced: true, mechanism: "windows_acl_deny_write", detail: `${user}: ${READ_ONLY_DENY_RIGHTS.join(",")} denied recursively; delete stays allowed` };
  }
  const walk = (entry: string): void => {
    const stat = fs.lstatSync(entry);
    // Directories stay owner-writable so the tree can be removed; files cannot be changed in place.
    if (stat.isDirectory()) { for (const name of fs.readdirSync(entry)) walk(path.join(entry, name)); fs.chmodSync(entry, 0o755); }
    else fs.chmodSync(entry, 0o444);
  };
  walk(runRoot);
  return { enforced: true, mechanism: "posix_mode", detail: "directories=0755 files=0444" };
}

function body(req: IncomingMessage): Promise<any> { return new Promise((resolve, reject) => { let raw = ""; req.setEncoding("utf8"); req.on("data", (chunk) => { raw += chunk; if (raw.length > 1_000_000) reject(new Error("request_too_large")); }); req.on("end", () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error("invalid_json")); } }); req.on("error", reject); }); }
function json(res: ServerResponse, status: number, value: unknown): void { const text = `${JSON.stringify(value)}\n`; res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text), "cache-control": "no-store" }); res.end(text); }
function cookieValue(header: string | undefined, name: string): string | null {
  for (const part of String(header ?? "").split(";")) { const i = part.indexOf("="); if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim(); }
  return null;
}
function tokenMatches(supplied: string, expected: string): boolean {
  const a = Buffer.from(supplied, "utf8"), b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
function apiError(res: ServerResponse, status: number, error: string, message: string): void { json(res, status, { schemaVersion: "akasha.ui.error.v0", error, message }); }

async function readNdjsonBounded(file: string, limit: number, tail = false): Promise<any[]> {
  if (!fs.existsSync(file)) return [];
  const rows: any[] = []; const input = fs.createReadStream(file, { encoding: "utf8" });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  for await (const value of lines) {
    if (!value.trim()) continue;
    try { const row = JSON.parse(value); if (tail) { rows.push(row); if (rows.length > limit) rows.shift(); } else { rows.push(row); if (rows.length >= limit) { lines.close(); input.destroy(); break; } } } catch { /* invalid diagnostic rows are not served as facts */ }
  }
  return rows;
}

const RENDER_PACK_SECTIONS = {
  "file-tiles": "render_file_tiles.ndjson",
  "module-edges": "render_module_edges.ndjson",
  "calls-edges": "render_calls_edges.ndjson",
  "data-stars": "render_data_stars.ndjson",
  "data-attributes": "render_data_attributes.ndjson",
  "db-internal-functions": "render_db_internal_functions.ndjson",
  "data-rays": "render_data_rays.ndjson",
  "data-ray-contexts": "data_ray_code_contexts.ndjson",
  "calls-abstentions": "render_calls_abstentions.json",
  "coverage-overlay": "render_coverage_overlay.json",
  "coverage-ledger": "render_coverage_ledger.json",
  "summary": "render_pack_summary.json",
  "districts": "render_districts.ndjson",
  "district-edges": "render_district_edges.ndjson",
} as const;
type RenderPackSectionName = keyof typeof RENDER_PACK_SECTIONS;
type RenderPackValidation = { manifest: any; discovery: any; files: Map<RenderPackSectionName, { absolute: string; mediaType: string; sha256: string; bytes: number }> };

function renderPackValidation(root: Root): RenderPackValidation {
  const renderRoot = path.join(root.runRoot, "render-pack", "v1");
  const manifestPath = path.join(renderRoot, "render_pack_manifest.v1.json");
  if (!fs.existsSync(manifestPath)) throw new Error("RENDER_PACK_V1_MANIFEST_MISSING");
  const manifest = readJson(manifestPath);
  if (manifest?.schemaVersion !== "akasha.render_pack_manifest.v1") throw new Error("RENDER_PACK_V1_MANIFEST_INVALID");
  if (manifest.sourceCommit !== root.sourceCommit) throw new Error("RENDER_PACK_SOURCE_COMMIT_MISMATCH");
  const byFile = new Map((manifest.sections ?? []).map((row: any) => [String(row.path), row]));
  const files = new Map<RenderPackSectionName, { absolute: string; mediaType: string; sha256: string; bytes: number }>();
  const layers: Record<string, any> = {};
  for (const [name, fileName] of Object.entries(RENDER_PACK_SECTIONS) as Array<[RenderPackSectionName, string]>) {
    const section = byFile.get(fileName) as any; if (!section) throw new Error(`RENDER_PACK_SECTION_UNDECLARED:${fileName}`);
    const absolute = path.join(renderRoot, fileName); if (!fs.existsSync(absolute)) throw new Error(`RENDER_PACK_SECTION_MISSING:${fileName}`);
    const actual = sha256File(absolute); if (actual !== section.sha256) throw new Error(`RENDER_PACK_SECTION_SHA_MISMATCH:${fileName}`);
    const mediaType = String(section.mediaType); const bytes = fs.statSync(absolute).size;
    files.set(name, { absolute, mediaType, sha256: actual, bytes });
    layers[name] = { url: `/api/render-pack/sections/${name}?rootId=${encodeURIComponent(root.id)}&sha256=${actual}`, mediaType, rowCount: section.rowCount, bytes, sha256: actual };
  }
  return { manifest, files, discovery: { schemaVersion: "akasha.ui.render_pack.v0.2", rootId: root.id, sourceCommit: root.sourceCommit, manifestSha256: sha256File(manifestPath), requiredBanner: manifest.requiredBanner, canPresentAsCompleteGraph: false, compilerVersion: manifest.compilerVersion, sourceRootSha256: manifest.sourceRootSha256, lod: manifest.lod, layers } };
}
function detectedAdapters(runRoot: string): string[] {
  const detection = readJson(path.join(runRoot, "akasha-repo-detection.v0.json"));
  const map: Record<string, string> = { Rust: "rust", Python: "python", "TypeScript/JavaScript": "typescript" };
  return [...new Set((detection?.detections ?? []).filter((row: any) => row?.surfaceKind === "language").map((row: any) => map[String(row.name)]).filter(Boolean))] as string[];
}
type ScanTreatment = { pythonScanMode: string; rustFull: boolean; allowNetwork: boolean };
type TierForecastRow = {
  language: string; currentTier: string; forecastTier: string; status: "EQUAL_OR_STRONGER" | "DOWNGRADE";
  laneStatus: "AVAILABLE" | "LOCKED" | "UNKNOWN"; blockedBy: string[]; unlock: string[];
};
type RescanPreflight = {
  schemaVersion: "akasha.scan_preflight.v0"; at: string; trigger: "ui_rescan"; sourcePath: string; sourceCommit: string;
  activeRootId: string; currentTiers: Record<string, string>; requestedLanes: string[]; execution: Omit<ScanExecutionProfile, "env">;
  lanes: Record<string, unknown>; forecast: TierForecastRow[]; weakerThanCurrent: boolean; decisionToken: string;
};
const tierStrength = (tier: string): number => /scip_(?:typescript|python|rust)/.test(tier) ? 3 : /python_ast|\bast\b|semantic_build_check/.test(tier) ? 2 : /syntax|lexical|absent|blocked|unknown/.test(tier) ? 1 : 1;
function treatmentFor(root: Root, repoPath: string): ScanTreatment {
  const marker = readJson(path.join(repoPath, ".akasha", "scan.json")); const manifest = manifestFor(root.runRoot);
  return {
    pythonScanMode: String(marker?.pythonScanMode ?? manifest?.pythonScanMode ?? "ast"),
    rustFull: Boolean(marker?.rustFull ?? manifest?.rustScanMode === "build-scip"),
    allowNetwork: Boolean(marker?.allowNetwork ?? manifest?.allowNetwork === true),
  };
}
function unlockCommands(offer: LaneOffer | undefined): string[] {
  const value: any = offer?.unlock; return Array.isArray(value?.commands) ? value.commands.map(String) : [];
}
export function forecastRows(root: Root, adapters: string[], offers: LaneOffer[], treatment: ScanTreatment): TierForecastRow[] {
  const laneFor: Record<string, string> = { typescript: "semantic-ts", rust: "semantic-rust", python: "semantic-python" };
  const fallback: Record<string, string> = { typescript: "typescript_syntax", rust: "rust_lexical", python: "python_ast" };
  const semantic: Record<string, string> = { typescript: "scip_typescript", rust: "scip_rust", python: "scip_python" };
  return adapters.sort().map((language) => {
    const currentTier = root.languages.find((row) => row.language === language)?.evidenceTier ?? "unknown";
    const offer = offers.find((row) => row.lane.id === laneFor[language]);
    const requested = language === "typescript" ? treatment.allowNetwork : language === "rust" ? treatment.rustFull : treatment.pythonScanMode === "build-scip";
    const laneStatus = (offer?.gate.status ?? "LOCKED") as TierForecastRow["laneStatus"];
    const forecastTier = requested && laneStatus === "AVAILABLE" ? semantic[language]! : fallback[language]!;
    const blockedBy = offer?.gate.checks.filter((check) => check.state !== "AVAILABLE").map((check) => `${check.check}: ${check.detail}`) ?? [];
    const status = laneStatus === "UNKNOWN" || tierStrength(forecastTier) < tierStrength(currentTier) ? "DOWNGRADE" : "EQUAL_OR_STRONGER";
    return { language, currentTier, forecastTier, status, laneStatus, blockedBy, unlock: unlockCommands(offer) };
  });
}

const selectionKinds = new Set<ChatSelection["kind"]>(["file", "symbol", "data_node", "data_ray", "district", "district_arc", "abstention", "coverage", "unknown"]);
const cleanPathList = (value: unknown): string[] => Array.isArray(value)
  ? [...new Set(value.filter((row): row is string => typeof row === "string" && row.trim().length > 0).map((row) => slash(row.trim())))].slice(0, 24)
  : [];
export function normalizeChatSelection(value: unknown): ChatSelection | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (typeof row.id !== "string" || !row.id.trim() || typeof row.label !== "string" || !row.label.trim()) return null;
  const rawKind = row.kind === "data" ? "data_node" : String(row.kind ?? "unknown");
  const kind = selectionKinds.has(rawKind as ChatSelection["kind"]) ? rawKind as ChatSelection["kind"] : "unknown";
  const line = Number(row.line);
  return {
    id: row.id.trim(), kind, label: row.label.trim(),
    file: typeof row.file === "string" && row.file.trim() ? slash(row.file.trim()) : null,
    line: Number.isInteger(line) && line > 0 ? line : null,
    language: typeof row.language === "string" && row.language.trim() ? row.language.trim() : null,
    relatedFiles: cleanPathList(row.relatedFiles), memberFiles: cleanPathList(row.memberFiles),
  };
}

export function buildChatTurnPlan(question: string, selectionValue: unknown): ChatTurnPlan {
  const selection = normalizeChatSelection(selectionValue);
  const text = question.toLowerCase();
  const explicitRepoOverride = Boolean(selection && (/\b(?:ignore|clear|without)\b.{0,24}\bselection\b/.test(text) || /\b(?:whole|entire)\s+(?:repo|repository|project|codebase)\b/.test(text) || /\brepository[- ]wide\b/.test(text)));
  if (selection && !explicitRepoOverride) {
    if (selection.kind === "data_node" || selection.kind === "data_ray") return {
      schemaVersion: "akasha.chat_turn_plan.v0", selectionMode: "selection_first", questionShape: "selection_data_node", selection,
      toolPlan: ["answer from AKASHA_CARD (the data object's card)", "akasha_card or akasha_reach on a touching file only for what the card lacks"],
    };
    if (selection.kind === "district" || selection.kind === "district_arc") return {
      schemaVersion: "akasha.chat_turn_plan.v0", selectionMode: "selection_first", questionShape: "selection_district", selection,
      toolPlan: ["answer from AKASHA_CARD (the district's card)", "akasha_path or akasha_reach only for how or why questions the card does not answer", "report district facts as an aggregate, never as one file"],
    };
    return {
      schemaVersion: "akasha.chat_turn_plan.v0", selectionMode: "selection_first", questionShape: "selection_file_or_symbol", selection,
      toolPlan: ["answer from AKASHA_CARD (the file's card)", "akasha_reach, akasha_who_calls or akasha_abstentions only for what the card lacks", "akasha_read a line range only when no tool answers"],
    };
  }
  const selectionMode: ChatTurnPlan["selectionMode"] = explicitRepoOverride ? "explicit_repo_override" : "none";
  if (/\bwhat(?:'s| is)\s+(?:special|unusual|distinctive)\b/.test(text)) return { schemaVersion: "akasha.chat_turn_plan.v0", selectionMode, questionShape: "differential", selection: explicitRepoOverride ? null : selection, toolPlan: ["answer from AKASHA_CARD (the repository brief)", "report only distinctive measured facts"] };
  if (/\b(?:why|how|flow|chain|entry point|request path)\b/.test(text)) return { schemaVersion: "akasha.chat_turn_plan.v0", selectionMode, questionShape: "causal_chain", selection: explicitRepoOverride ? null : selection, toolPlan: ["anchor on the brief or a card", "akasha_path or akasha_reach for the chain", "akasha_card for files encountered"] };
  if (/\b(?:repo|repository|project|codebase)\b/.test(text)) return { schemaVersion: "akasha.chat_turn_plan.v0", selectionMode, questionShape: "repo_overview", selection: explicitRepoOverride ? null : selection, toolPlan: ["answer from AKASHA_CARD (the repository brief)"] };
  return { schemaVersion: "akasha.chat_turn_plan.v0", selectionMode, questionShape: "targeted_evidence", selection: explicitRepoOverride ? null : selection, toolPlan: ["akasha_card or akasha_ask on the named target", "do not substitute the brief for a targeted question"] };
}

/** One user turn as the agent sees it: where the question points, the card akasha already holds for it, the question. */
export function agentTurnMessage(message: SessionMessage): string {
  if (message.role === "assistant") return `ASSISTANT: ${message.text}`;
  const plan = message.turnPlan ?? buildChatTurnPlan(message.text, message.selection);
  const sel = plan.selection;
  const context = { questionShape: plan.questionShape, selectionMode: plan.selectionMode, selection: sel ? { kind: sel.kind, label: sel.label, file: sel.file, line: sel.line } : null };
  const card = message.card;
  const cardBlock = !card ? "" : card.source === "none" ? `\nAKASHA_CARD none (${card.code}${card.ref ? `: ${card.ref}` : ""})` : `\nAKASHA_CARD level=${card.level} ref=${card.ref} evidenceRef:${card.evidenceRef}\n${card.text}\nAKASHA_CARD_END`;
  return `USER_TURN_CONTEXT ${JSON.stringify(context)}${cardBlock}\nUSER_QUESTION: ${message.text}`;
}

/** Tool calls the agent made in one turn's transcript. */
export function countToolCalls(stdoutText: string): number {
  let calls = 0;
  for (const line of stdoutText.split(/\r?\n/).filter(Boolean)) {
    let row: any; try { row = JSON.parse(line); } catch { continue; }
    if (row?.type === "assistant") for (const block of row?.message?.content ?? []) if (block?.type === "tool_use") calls++;
    if (row?.type === "item.completed" && /tool|mcp/.test(String(row?.item?.type ?? ""))) calls++;
  }
  return calls;
}

/** What an answer was built from: the card alone, the card plus tools, tools alone, or neither. */
export type AnswerSource = "card_only" | "card_and_tools" | "tools_only" | "no_evidence";
export function answerSource(card: TurnCard | TurnCardMiss | null | undefined, toolCalls: number): AnswerSource {
  const hasCard = Boolean(card && card.source !== "none");
  return hasCard ? (toolCalls ? "card_and_tools" : "card_only") : (toolCalls ? "tools_only" : "no_evidence");
}

/** The card handed to a turn warrants what it states, exactly as a verb result would: its proven artifact and its
 *  abstention reasons. Nothing the agent writes is added here. */
export function withCardWarrant(warrant: WarrantLedger, card: TurnCard | TurnCardMiss | null | undefined): WarrantLedger {
  if (!card || card.source === "none") return { ...warrant, cards: 0 };
  return { ...warrant, cards: 1, abstentions: [...new Set([...warrant.abstentions, ...card.unknownReasons])] };
}

export type ParsedChatClaim = { kind: "spanned"; file: string; line: number } | { kind: "source_read"; file: string; line: number } | { kind: "evidence_ref_only"; evidenceRefId: string } | { kind: "typed_unknown"; reason: string };
export function parseClaims(text: string): ParsedChatClaim[] {
  const claims: ParsedChatClaim[] = [];
  const strings: string[] = [text];
  for (const line of text.split(/\r?\n/)) {
    try {
      const visit = (value: unknown): void => { if (typeof value === "string") strings.push(value); else if (Array.isArray(value)) value.forEach(visit); else if (value && typeof value === "object") { for (const [key, child] of Object.entries(value)) { if (/^evidenceRef(?:Id)?$/i.test(key) && typeof child === "string") claims.push({ kind: "evidence_ref_only", evidenceRefId: child }); visit(child); } } };
      visit(JSON.parse(line));
    } catch { /* plain output is scanned below */ }
  }
  for (const value of strings) {
    for (const match of value.matchAll(/\bPROVEN\s+([^\s:]+(?:\/[^\s:]+)*):(\d+)\b/g)) claims.push({ kind: "spanned", file: slash(match[1]!), line: Number(match[2]) });
    for (const match of value.matchAll(/\bAGENT_INFERENCE\s+([^\s:]+(?:\/[^\s:]+)*):(\d+)\b/g)) claims.push({ kind: "source_read", file: slash(match[1]!), line: Number(match[2]) });
    for (const match of value.matchAll(/\bevidence[_ ]?ref(?:erence)?(?:Id)?\s*[:=]\s*["']?([A-Za-z0-9_./:-]+)/gi)) claims.push({ kind: "evidence_ref_only", evidenceRefId: match[1]! });
    for (const match of value.matchAll(/\bTYPED_UNKNOWN\(([^)]+)\)/gi)) claims.push({ kind: "typed_unknown", reason: match[1]!.trim() || "unknown" });
  }
  const seen = new Set<string>(); return claims.filter((claim) => { const key = JSON.stringify(claim); if (seen.has(key)) return false; seen.add(key); return true; });
}

function stringContent(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((part: any) => typeof part?.text === "string" ? [part.text] : []);
}

/** Parse only provider protocol records from one turn's stdout.
 * Tool output, diagnostics, stderr, and earlier turns are never answer text. */
/**
 * WARRANT LEDGER — the single source of provenance authority for a turn.
 *
 * Badges are VERB-ATTESTED. Narration cannot mint provenance. Only akasha MCP verb RESULTS write here;
 * anything the agent types is an assertion, never a warrant. The renderer may render PROVEN only for a
 * span this ledger contains, and TYPED_UNKNOWN only for an abstention reason this ledger contains.
 *
 * Scanned from tool_result blocks whose originating tool is `mcp__akasha__*`. Assistant prose is
 * deliberately NOT scanned — that is the whole point of the fix.
 */
export type WarrantLedger = { provenSpans: string[]; abstentions: string[]; verbCalls: number; cards?: number };

export function parseWarrant(backend: "codex" | "claude", stdoutText: string): WarrantLedger {
  const provenSpans = new Set<string>();
  const abstentions = new Set<string>();
  let verbCalls = 0;
  const AKASHA_VERB = /mcp__akasha__/;

  const harvest = (text: string): void => {
    const harvestObject = (input: unknown): void => {
      let value: any = input;
      if (typeof value === "string" && /^[\[{]/.test(value.trim())) {
        try { value = JSON.parse(value); } catch { return; }
      }
      if (Array.isArray(value)) { value.forEach(harvestObject); return; }
      if (!value || typeof value !== "object") return;
      if (value?.responseDiet?.dictionaries) value = decodeRepoAgentResponse(value);
      const file = value.file ?? value.filePath ?? value.path ?? value.repo_relative_path ?? value.callerDefFile;
      const line = value.line ?? value.startLine ?? value.callerDefLine;
      if (typeof file === "string" && Number.isFinite(Number(line))) provenSpans.add(`${slash(file)}:${Number(line)}`);
      const reason = value.reason ?? value.abstainReason ?? value.unknownReason;
      if (typeof reason === "string" && reason.trim()) abstentions.add(reason.trim());
      for (const child of Object.values(value)) harvestObject(child);
    };
    try { harvestObject(JSON.parse(text)); } catch { /* legacy/provider wrappers use the regex fallback below */ }
    for (const m of text.matchAll(/"?(?:file|filePath|path|repo_relative_path)"?\s*[:=]\s*"([^"]+)"[^}]*?"?(?:line|startLine|callerDefLine)"?\s*[:=]\s*(\d+)/g)) {
      provenSpans.add(`${slash(m[1]!)}:${m[2]}`);
    }
    for (const m of text.matchAll(/"?(?:reason|abstainReason|unknownReason)"?\s*[:=]\s*"([^"]+)"/g)) abstentions.add(m[1]!.trim());
  };

  for (const line of stdoutText.split(/\r?\n/).filter(Boolean)) {
    let row: any;
    try { row = JSON.parse(line); } catch { continue; }
    // claude: user-role messages carry tool_result blocks; match them to akasha verb calls by id.
    const blocks: any[] = Array.isArray(row?.message?.content) ? row.message.content : [];
    for (const b of blocks) {
      if (b?.type === "tool_use" && AKASHA_VERB.test(String(b?.name ?? ""))) verbCalls++;
      if (b?.type === "tool_result") {
        const payload = typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? "");
        if (AKASHA_VERB.test(String(b?.tool_use_id ?? "")) || AKASHA_VERB.test(payload) || /proven|callerDefLine|abstain/i.test(payload)) harvest(payload);
      }
    }
    // codex: verb output arrives as completed items carrying the tool name.
    if (row?.item?.type === "tool_result" && AKASHA_VERB.test(String(row?.item?.tool_name ?? ""))) { verbCalls++; harvest(JSON.stringify(row.item)); }
  }
  return { provenSpans: [...provenSpans], abstentions: [...abstentions], verbCalls };
}

export function parseAgentOutput(backend: "codex" | "claude", stdoutText: string): ParsedAgentOutput {
  const agentMessages: Array<{ text: string; source: string }> = [];
  const resultMessages: Array<{ text: string; source: string }> = [];
  let inputTokens = 0, outputTokens = 0, cachedInputTokens = 0;
  for (const line of stdoutText.split(/\r?\n/).filter(Boolean)) {
    let row: any;
    try { row = JSON.parse(line); } catch { continue; }
    if (backend === "codex" && row?.type === "item.completed" && row?.item?.type === "agent_message" && typeof row.item.text === "string") agentMessages.push({ text: row.item.text, source: row.item.text });
    if (backend === "claude" && row?.type === "assistant") agentMessages.push(...stringContent(row?.message?.content).map((text) => ({ text, source: text })));
    if (typeof row?.answer === "string") resultMessages.push({ text: row.answer, source: JSON.stringify(row) });
    if (backend === "claude" && row?.type === "result" && typeof row?.result === "string") resultMessages.push({ text: row.result, source: JSON.stringify(row) });
    // claude: only the result row's usage is the turn total (it already includes cache reads and writes); each
    // assistant row repeats its response's usage once per content block. codex: turn.completed rows carry usage.
    const usage = backend === "claude" ? (row?.type === "result" ? row?.usage : null) : (row?.usage ?? row?.result?.usage ?? row?.message?.usage);
    if (usage && typeof usage === "object") {
      inputTokens += Number(usage.input_tokens ?? usage.inputTokens ?? 0) + Number(usage.cache_creation_input_tokens ?? 0) + Number(usage.cache_read_input_tokens ?? 0);
      outputTokens += Number(usage.output_tokens ?? usage.outputTokens ?? 0);
      cachedInputTokens += Number(usage.cached_input_tokens ?? usage.cache_read_input_tokens ?? 0);
    }
  }
  const selected = resultMessages.at(-1) ?? agentMessages.at(-1) ?? { text: "", source: "" };
  const answer = selected.text.trim();
  return { answer, claimSource: selected.source, usage: { inputTokens, outputTokens, cachedInputTokens } };
}

function nextTurnTranscript(sessionDir: string): { stdout: string; stderr: string } {
  const existing = fs.existsSync(sessionDir) ? fs.readdirSync(sessionDir) : [];
  const next = existing.reduce((highest, name) => {
    const match = /^turn-(\d+)\.stdout\.jsonl$/.exec(name); return match ? Math.max(highest, Number(match[1])) : highest;
  }, 0) + 1;
  const stem = `turn-${String(next).padStart(4, "0")}`;
  return { stdout: path.join(sessionDir, `${stem}.stdout.jsonl`), stderr: path.join(sessionDir, `${stem}.stderr.log`) };
}

function promptFile(): string {
  const candidates = [path.join(DIST ?? "", "akasha-chat-system-prompt.v1.md"), path.join(SOURCE_ROOT, "scripts", "prompts", "akasha-chat-system-prompt.v1.md")];
  const found = candidates.find((candidate) => candidate && fs.existsSync(candidate)); if (!found) throw new Error("AGENT_PROMPT_MISSING"); return found;
}
function mcpEntry(): string { const candidate = DIST ? path.join(DIST, "akasha-repo-agent-mcp-v0.cjs") : path.join(SOURCE_ROOT, "scripts", "akasha-repo-agent-mcp-v0.ts"); if (!fs.existsSync(candidate)) throw new Error(`MCP_ENTRY_MISSING: ${candidate}`); return candidate; }
function mcpNodeArgs(runRoot: string, repoPath: string, chatContextFile?: string): string[] {
  const entry = mcpEntry(); const args = DIST ? [entry, "--run", runRoot, "--repo", repoPath] : ["--import", "tsx", entry, "--run", runRoot, "--repo", repoPath];
  if (chatContextFile) args.push("--chat-context", chatContextFile);
  args.push("--surface", "chat");
  return args;
}

function quoteToml(value: string): string { return JSON.stringify(slash(value)); }
/** The map chat's agent: the chat prompt, the chat tool surface, and none of the user's own Claude Code settings. */
export function buildAgentSpawn(backend: "codex" | "claude", repoPath: string, runRoot: string, sessionDir: string, prompt: string, chatContext?: ChatContextEnvelope): { command: string; args: string[]; env: NodeJS.ProcessEnv; stdin: string | null } {
  const chatContextFile = chatContext ? path.join(sessionDir, "chat-context.v1.json") : undefined;
  if (chatContextFile && chatContext) writeJsonAtomic(chatContextFile, chatContext);
  const mcpArgs = mcpNodeArgs(runRoot, repoPath, chatContextFile);
  const systemPrompt = fs.readFileSync(promptFile(), "utf8");
  const execution = buildScanExecutionProfile({ akashaRoot: SOURCE_ROOT, sourceRepo: repoPath, packaged: Boolean(DIST), networkPermission: false });
  const env = { ...execution.env }; delete env.OPENAI_API_KEY; delete env.CODEX_API_KEY; delete env.ANTHROPIC_API_KEY;
  if (backend === "codex") {
    const configs = [
      `mcp_servers.akasha.command=${quoteToml(process.execPath)}`,
      `mcp_servers.akasha.args=${JSON.stringify(mcpArgs.map(slash))}`,
      "approval_policy=\"never\"", "web_search=\"disabled\"",
    ];
    return { command: "codex", args: ["exec", "--ephemeral", "--json", "--ignore-user-config", "--ignore-rules", "--disable", "multi_agent", "--sandbox", "read-only", "--cd", repoPath, ...configs.flatMap((value) => ["-c", value]), "-"], env, stdin: `${systemPrompt}\n\n${prompt}` };
  }
  const mcpConfig = path.join(sessionDir, "mcp.json");
  writeJsonAtomic(mcpConfig, { mcpServers: { akasha: { command: process.execPath, args: mcpArgs } } });
  // `--tools ""` exposes no built-in tool: file reads go through akasha_read, which takes a line range. The akasha
  // tools come from --mcp-config and are listed directly, because the chat surface is small (Claude Code moves a
  // large MCP surface behind ToolSearch, which a --tools filter then hides: measured with the 39-tool surface).
  // `--setting-sources ""` keeps the user's own hooks, skills and settings out of the map chat.
  // No plan mode: the chat has no tool that writes, and plan mode adds instructions about exiting it to every turn.
  const allowed = CHAT_TOOL_NAMES.map((name) => `mcp__akasha__${name}`);
  return { command: "claude", args: ["-p", "--output-format", "stream-json", "--verbose", "--setting-sources", "", "--disable-slash-commands", "--tools", "", "--allowedTools", allowed.join(","), "--disallowedTools", "Write,Edit,Bash,Task,Agent", "--strict-mcp-config", "--mcp-config", mcpConfig, "--system-prompt", systemPrompt], env, stdin: prompt };
}

type BrowserOperationCommand = "authorize-rust-project-load" | "capabilities" | "preview" | "execute" | "verify" | "preview-patch" | "execute-patch" | "verify-patch" | "list-custom" | "get-custom" | "preview-custom" | "execute-custom" | "verify-custom" | "list-plan-candidates" | "explain-plan-candidate" | "resolve-target";

function operationCliInvocation(repoPath: string, command: BrowserOperationCommand, input: any, runtimeDir: string): { args: string[]; cleanup: string[] } {
  const entry = DIST ? path.join(DIST, "akasha-cli-v0.cjs") : path.join(SOURCE_ROOT, "scripts", "akasha-cli-entry-v0.ts");
  const args = DIST ? [entry] : ["--import", pathToFileURL(path.join(SOURCE_ROOT, "node_modules", "tsx", "dist", "loader.mjs")).href, entry];
  const cleanup: string[] = [];
  const tempJson = (label: string, value: unknown): string => {
    const file = path.join(runtimeDir, "operation-inputs", `${label}-${randomUUID()}.json`);
    writeJsonAtomic(file, value); cleanup.push(file); return file;
  };
  if (command.endsWith("-custom") || command === "list-custom" || command === "get-custom") {
    const subcommand = command === "list-custom" ? "list" : command === "get-custom" ? "show" : command.replace("-custom", "");
    args.push("custom", subcommand);
    if (command === "get-custom" || command === "execute-custom" || command === "verify-custom") args.push(String(input?.id || ""));
    if (command === "preview-custom") {
      const payload = input?.payload ?? {};
      if (payload.definition) args.push(tempJson("custom-definition", payload.definition));
      else args.push(String(payload.name || ""));
      args.push("--params", tempJson("custom-params", payload.parameterValues ?? {}));
      if(payload.retryOfRequestId)args.push("--retry-of-request",String(payload.retryOfRequestId));
    }
  } else {
    args.push(command);
    if (input?.payload !== undefined) args.push("--input", tempJson("operation", input.payload));
    if (input?.id) args.push("--id", String(input.id));
  }
  args.push("--repo", repoPath, "--json");
  if (input?.refresh === false) args.push("--no-refresh");
  return { args, cleanup };
}

function parseOperationCliResult(result: { status: number | null; stdout: string | Buffer | null; stderr: string | Buffer | null }): any {
  const stdout = String(result.stdout ?? "").trim();
  if (result.status !== 0) {
    const refusal=readPublicErrorRecord(stdout);
    if(refusal)throw new PublicTransportRefusal(refusal);
    throw new Error(String(result.stderr || stdout || `operation exited ${result.status}`).trim());
  }
  try { return JSON.parse(stdout); } catch { throw new Error(`OPERATION_FACADE_INVALID_RESPONSE: ${stdout.slice(-4_000)}`); }
}

export class AkashaUiBackend {
  repoPath: string; readonly host: string; readonly port: number; readonly noOpen: boolean; readonly agentMode: boolean;
  readonly agentIdleMs: number;
  activeRunRoot: string | null; server: http.Server | null = null; readonly rescanEvents: EventRow[] = []; readonly rescanClients = new Set<ServerResponse>(); readonly sessions = new Map<string, Session>();
  private readonly knownRunRoots = new Set<string>();
  private rescanProcess: ChildProcess | null = null; private seq = 0; private lanesCache: { at: number; value: Record<string, unknown> } | null = null;
  private readonly renderPackCache = new Map<string, { stamp: string; value: RenderPackValidation }>();
  private readonly operationSessionId = randomUUID();
  /** This run's token. Every /api route and event stream requires it: the page receives it as an HttpOnly,
   *  SameSite=Strict cookie; local tools read it from the server marker file and send x-akasha-token. */
  readonly sessionToken = randomBytes(32).toString("hex");
  private listeningPort: number | null = null;
  private sessionCookieName(): string { return `akasha_session_${this.listeningPort ?? this.port}`; }
  private ownHosts(): Set<string> {
    const port = this.listeningPort ?? this.port;
    return new Set([this.host, "127.0.0.1", "localhost", "[::1]"].map((h) => `${h.toLowerCase()}:${port}`));
  }
  /** Why a request is refused, or null. Host must be this server's own (DNS rebinding); for /api an Origin, when
   *  sent, must be this server's own, Sec-Fetch-Site must be same-origin or none, and the session token must match. */
  requestRefusal(req: IncomingMessage, url: URL): { code: string; message: string } | null {
    const hosts = this.ownHosts();
    if (!hosts.has(String(req.headers.host ?? "").toLowerCase())) return { code: "HOST_NOT_ALLOWED", message: "the Host header is not this server's own address" };
    if (url.pathname !== "/api" && !url.pathname.startsWith("/api/")) return null;
    const origin = req.headers.origin;
    if (origin !== undefined && !hosts.has(String(origin).toLowerCase().replace(/^http:\/\//, ""))) return { code: "ORIGIN_NOT_ALLOWED", message: "requests from another origin are refused" };
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none") return { code: "CROSS_SITE_REQUEST", message: "requests from another site are refused" };
    const supplied = String(req.headers["x-akasha-token"] ?? cookieValue(req.headers.cookie, this.sessionCookieName()) ?? "");
    if (!tokenMatches(supplied, this.sessionToken)) return { code: "SESSION_TOKEN_REQUIRED", message: "this server's session token is required" };
    return null;
  }
  constructor(options: { repoPath: string; runRoot?: string | null; host?: string; port?: number; noOpen?: boolean; agentMode?: boolean; agentIdleMs?: number }) {
    this.repoPath = path.resolve(options.repoPath); this.activeRunRoot = options.runRoot ? path.resolve(options.runRoot) : null; if (this.activeRunRoot) this.knownRunRoots.add(this.activeRunRoot); this.host = options.host ?? "127.0.0.1"; this.port = options.port ?? 7331; this.noOpen = Boolean(options.noOpen); this.agentMode = Boolean(options.agentMode); this.agentIdleMs = options.agentIdleMs ?? DEFAULT_AGENT_IDLE_MS;
  }
  roots(): Root[] { const roots = listUiRoots(this.repoPath, this.activeRunRoot, [...this.knownRunRoots]); for (const root of roots) this.knownRunRoots.add(root.runRoot); this.activeRunRoot = roots.find((root) => root.active)?.runRoot ?? null; return roots; }
  private persistActiveRootMarker(root: Root): void {
    const markerPath = uiServerMarkerPath(this.repoPath); const local = readJson(markerPath); const global = readJson(globalUiServerMarkerPath());
    const address = this.server?.address(); const port = typeof address === "object" && address ? address.port : this.port;
    const marker = local?.pid === process.pid ? local : global?.pid === process.pid ? global : { schemaVersion: "akasha.ui_server.v1", url: `http://${this.host}:${port}`, port, pid: process.pid, startedAt: now(), apiSchemaVersion: UI_API_SCHEMA_VERSION };
    const updated = { ...marker, repoPath: slash(this.repoPath), runRoot: root.runRoot, rootId: root.id, indexId: root.id, activatedAt: now() };
    writeJsonAtomic(markerPath, updated); writeJsonAtomic(globalUiServerMarkerPath(), updated);
  }
  activateRoot(rootId: string): Root | null {
    const roots = this.roots(); const selected = roots.find((root) => root.id === rootId);
    if (!selected) return null;
    this.activeRunRoot = selected.runRoot;
    this.lanesCache = null;
    const active = this.roots().find((root) => root.active) ?? null; if (active) this.persistActiveRootMarker(active); return active;
  }
  activateRunRoot(runRootInput: string, explicitRender = false): Root | null {
    const runRoot = path.resolve(runRootInput); const completion = readScanCompletion(runRoot);
    if (!fs.existsSync(runRoot) || (!(completion?.status === "COMPLETE" && completion.canAutoboot === true) && !(explicitRender && terminalPackCanRender(runRoot)))) return null;
    const candidate = rootSummary(runRoot, runRoot);
    const nextRepoPath = path.resolve(candidate.repoPath); const previousRepoPath = this.repoPath;
    if (nextRepoPath.toLowerCase() !== previousRepoPath.toLowerCase()) {
      this.repoPath = nextRepoPath; this.knownRunRoots.clear(); this.sessions.clear(); this.renderPackCache.clear(); this.lanesCache = null;
      const previousMarker = readJson(uiServerMarkerPath(previousRepoPath));
      if (previousMarker?.pid === process.pid) fs.rmSync(uiServerMarkerPath(previousRepoPath), { force: true });
    }
    this.knownRunRoots.add(runRoot); this.activeRunRoot = runRoot; this.lanesCache = null;
    const active = this.roots().find((root) => root.active) ?? null; if (active) this.persistActiveRootMarker(active); return active;
  }
  rescanPreGate(rootId: string): { ok: true; root: Root; currentHead: string; dirtyCount: 0 } | { ok: false; status: number; error: string; message: string; currentHead: string | null; dirtyCount: number | null; reason: string } {
    const active = this.roots().find((root) => root.active) ?? null;
    if (!active || active.id !== rootId) return { ok: false, status: 409, error: "root_not_active", message: "The requested action root is not the server-active root.", currentHead: null, dirtyCount: null, reason: "display_action_root_mismatch" };
    const head = runGit(this.repoPath, ["rev-parse", "HEAD"]); const status = runGit(this.repoPath, ["status", "--porcelain"]);
    const dirtyCount = status.ok ? status.text.split(/\r?\n/).filter(Boolean).length : null;
    if (!head.ok || !status.ok || dirtyCount !== 0) return { ok: false, status: 409, error: "source_not_clean", message: "Rescan refused before scan work: source checkout must have a resolvable HEAD and an empty git status.", currentHead: head.ok ? head.text : null, dirtyCount, reason: !head.ok ? "git_head_unavailable" : !status.ok ? "git_status_unavailable" : "working_tree_dirty" };
    return { ok: true, root: active, currentHead: head.text, dirtyCount: 0 };
  }
  async rescanCapabilityPreflight(root: Root, sourceCommit: string): Promise<{ preflight: RescanPreflight; treatment: ScanTreatment; execution: ScanExecutionProfile }> {
    const treatment = treatmentFor(root, this.repoPath);
    const execution = buildScanExecutionProfile({ akashaRoot: SOURCE_ROOT, sourceRepo: this.repoPath, packaged: Boolean(DIST), networkPermission: treatment.allowNetwork });
    const adapters = detectedAdapters(root.runRoot);
    const context = { repo: slash(this.repoPath), runRoot: root.runRoot, lang: adapters[0] ?? null, execution: { cwd: execution.childCwd, env: execution.env, networkPermission: execution.networkPermission, toolPaths: { pnpm: execution.tools.pnpm, rustAnalyzer: execution.tools.rustAnalyzer, docker: execution.tools.docker } } };
    const { offers, payload } = await preflightForScanExecutionContext(adapters, context);
    const forecast = forecastRows(root, adapters, offers, treatment);
    const requestedLanes = [treatment.allowNetwork && adapters.includes("typescript") ? "semantic-ts" : null, treatment.rustFull && adapters.includes("rust") ? "semantic-rust" : null, treatment.pythonScanMode === "build-scip" && adapters.includes("python") ? "semantic-python" : null].filter((value): value is string => Boolean(value));
    const tokenInput = { activeRootId: root.id, sourceCommit, forecast, tools: execution.tools, childCwd: execution.childCwd, requestedLanes };
    const decisionToken = createHash("sha256").update(JSON.stringify(tokenInput)).digest("hex").toUpperCase();
    return { treatment, execution, preflight: { schemaVersion: "akasha.scan_preflight.v0", at: now(), trigger: "ui_rescan", sourcePath: slash(this.repoPath), sourceCommit, activeRootId: root.id, currentTiers: Object.fromEntries(root.languages.map((row) => [row.language, row.evidenceTier ?? "unknown"])), requestedLanes, execution: publicExecutionProfile(execution), lanes: payload, forecast, weakerThanCurrent: forecast.some((row) => row.status === "DOWNGRADE"), decisionToken } };
  }
  validatedRenderPack(root: Root): RenderPackValidation {
    const manifestPath = path.join(root.runRoot, "render-pack", "v1", "render_pack_manifest.v1.json");
    const stat = fs.statSync(manifestPath); const stamp = `${stat.size}:${stat.mtimeMs}`; const cached = this.renderPackCache.get(root.id);
    if (cached?.stamp === stamp) return cached.value;
    const value = renderPackValidation(root); this.renderPackCache.set(root.id, { stamp, value }); return value;
  }
  emitRescan(type: string, fields: Record<string, unknown> = {}): void { const event = { seq: ++this.seq, type, at: now(), stage: null, event: null, channel: null, line: null, code: null, runRoot: null, previousRootId: null, error: null, ...fields }; this.rescanEvents.push(event); for (const client of this.rescanClients) client.write(`id: ${event.seq}\nevent: ${type}\ndata: ${JSON.stringify(event)}\n\n`); }
  emitSession(session: Session, type: string, fields: Record<string, unknown> = {}): void { const event = { seq: ++this.seq, type, at: now(), ...fields }; session.events.push(event); for (const client of session.clients) client.write(`id: ${event.seq}\nevent: ${type}\ndata: ${JSON.stringify(event)}\n\n`); }
  startRescan(preflight: RescanPreflight, treatment: ScanTreatment, execution: ScanExecutionProfile, proceedWeak: boolean): "started" | "already_running" {
    if (this.rescanProcess) return "already_running";
    const previous = this.roots().find((root) => root.active) ?? null; const stamp = now().replace(/[-:.TZ]/g, "").slice(0, 14);
    const out = scanRunRoot(execution, `${path.basename(this.repoPath)}-${stamp}`);
    fs.mkdirSync(out, { recursive: true });
    writeJsonAtomic(path.join(out, "scan-preflight.v0.json"), { ...preflight, operatorDecision: preflight.weakerThanCurrent ? (proceedWeak ? "proceed_weak" : "not_authorized") : "not_required" });
    const scanEntry = DIST ? path.join(DIST, "run-akasha-repo-scan-v0.cjs") : path.join(SOURCE_ROOT, "scripts", "run-akasha-repo-scan-v0.ts");
    const modeArgs = ["--python-scan-mode", treatment.pythonScanMode, "--rust-scan-mode", treatment.rustFull ? "build-scip" : "no-install", ...(treatment.allowNetwork ? ["--allow-network", "true"] : []), "--no-install"];
    // The already-running rescan owner performs the wrapper's stronger validation and hot-swap.
    // Suppress the child's generic autoboot to avoid activation racing the wrapper's terminal predicate.
    const scanLoader = pathToFileURL(path.join(SOURCE_ROOT, "node_modules", "tsx", "dist", "loader.mjs")).href;
    const args = DIST ? [scanEntry, "--", "--repo", this.repoPath, "--out", out, ...modeArgs, "--no-ui-autoboot"] : ["--import", scanLoader, scanEntry, "--", "--repo", this.repoPath, "--out", out, ...modeArgs, "--no-ui-autoboot"];
    this.emitRescan("started", { previousRootId: previous?.id ?? null, runRoot: slash(out), stage: "preflight_complete", forecast: preflight.forecast, execution: preflight.execution });
    const childEnv = { ...execution.env, ...(DIST ? { AKASHA_DIST_DIR: DIST } : {}), AKASHA_SOURCE_ROOT: SOURCE_ROOT };
    const child = spawn(process.execPath, args, { cwd: execution.childCwd, env: childEnv, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); this.rescanProcess = child;
    const phaseFile = path.join(out, "scan-diagnostics", "phase-progress.v0.ndjson"); let phaseRowsSeen = 0; let terminalDiagnostic: string | null = null;
    const emitPhaseRows = (): void => { if (!fs.existsSync(phaseFile)) return; const lines = fs.readFileSync(phaseFile, "utf8").split(/\r?\n/).filter(Boolean); for (const value of lines.slice(phaseRowsSeen)) { try { const row = JSON.parse(value); this.emitRescan("progress", { at: typeof row.ts === "string" ? row.ts : now(), stage: String(row.phase), event: String(row.event) }); } catch { /* phase diagnostics remain raw on stdout/stderr */ } } phaseRowsSeen = lines.length; };
    const phaseTimer = setInterval(emitPhaseRows, 250);
    const consume = (channel: string, chunk: Buffer): void => { for (const line of chunk.toString("utf8").split(/\r?\n/).filter(Boolean)) { if (channel === "stderr") terminalDiagnostic = line; this.emitRescan("progress", { channel, line }); } emitPhaseRows(); };
    child.stdout?.on("data", (chunk) => consume("stdout", chunk)); child.stderr?.on("data", (chunk) => consume("stderr", chunk));
    child.on("close", (code) => {
      clearInterval(phaseTimer); emitPhaseRows(); this.rescanProcess = null;
      const completedManifest = manifestFor(out);
      const citable = completedManifest?.machineReadable?.citable === true;
      const provenanceComplete = typeof completedManifest?.sourceCommit === "string" && completedManifest.sourceCommit.length > 0 && completedManifest?.sourceDirty === false && typeof completedManifest?.capturedAt === "string";
      const renderPackComplete = fs.existsSync(path.join(out, "render-pack", "v1", "render_pack_manifest.v1.json"));
      const completedRoot = completedManifest ? rootSummary(out, out) : null;
      const runtimeDowngrades = completedRoot ? preflight.forecast.filter((row) => {
        const actual = completedRoot.languages.find((language) => language.language === row.language)?.evidenceTier ?? "unknown";
        return tierStrength(actual) < tierStrength(row.forecastTier);
      }).map((row) => ({ language: row.language, forecastTier: row.forecastTier, actualTier: completedRoot.languages.find((language) => language.language === row.language)?.evidenceTier ?? "unknown" })) : [];
      if (runtimeDowngrades.length) this.emitRescan("runtime_downgrade", { code, runRoot: slash(out), stage: "runtime_tier_check", forecast: preflight.forecast, runtimeDowngrades, authorized: proceedWeak });
      // Exit 3 is Akasha's loud scoped-degradation verdict, not necessarily a
      // failed scan. Hot-swap only when the emitted root independently proves
      // clean provenance, citability, and a complete render pack. Exit 1 and
      // provenance-incomplete/dirty roots remain terminal failures.
      const completedUsable = (code === 0 || code === 3) && citable && provenanceComplete && renderPackComplete && (runtimeDowngrades.length === 0 || proceedWeak);
      if (completedUsable) {
        enforceRunRootReadOnly(out); this.activeRunRoot = out; const cfgPath = path.join(this.repoPath, ".akasha", "config.json"); const cfg = readJson(cfgPath) ?? {}; cfg.runRoot = slash(out); cfg.target = { ...(cfg.target ?? {}), workingTreePath: slash(this.repoPath), sourceCommit: completedManifest?.sourceCommit ?? null, sourceDirty: completedManifest?.sourceDirty ?? null, resolvedAt: completedManifest?.capturedAt ?? now() }; writeJsonAtomic(cfgPath, cfg);
        fs.appendFileSync(path.join(this.repoPath, ".akasha", "supersession-ledger.v1.ndjson"), `${JSON.stringify({ schemaVersion: "akasha.root_supersession.v1", at: now(), previousRunRoot: previous?.runRoot ?? null, supersededBy: slash(out), reason: "manual_ui_rescan" })}\n`);
        this.emitRescan("completed", { code, degraded: code === 3, runRoot: slash(out), previousRootId: previous?.id ?? null });
      } else this.emitRescan("failed", { code, runRoot: slash(out), error: terminalDiagnostic ?? `scan exited with code ${code ?? "unknown"}` });
    }); child.on("error", (cause) => { clearInterval(phaseTimer); this.rescanProcess = null; this.emitRescan("failed", { error: String(cause), runRoot: slash(out) }); }); return "started";
  }
  startChat(backend: "codex" | "claude", text: string, threadId?: string, selectionValue?: unknown): { threadId: string; status: "started" | "revived" | "busy"; turnCursor: number; turnPlan: ChatTurnPlan; structuralContext: ChatContextEnvelope } {
    const id = threadId || randomUUID(); let session = this.sessions.get(id); const revived = Boolean(session);
    const turnCursor = this.seq;
    const turnPlan = buildChatTurnPlan(text, selectionValue);
    const root = this.roots().find((row) => row.active); if (!root) throw new Error("NO_ACTIVE_RUN_ROOT");
    const card = chatTurnCard(root.runRoot, turnPlan.selection);
    const structuralContext = buildChatContextEnvelope({ repoPath: this.repoPath, repositoryId: safeRepoSlug(fs.realpathSync.native(this.repoPath)), indexId: root.id, threadId: id, turnId: session?.messages.filter((row) => row.role === "user").length + 1 || 1, selection: turnPlan.selection });
    if (session?.process) return { threadId: id, status: "busy", turnCursor, turnPlan, structuralContext };
    if (!session) { session = { threadId: id, backend, messages: [], events: [], clients: new Set(), process: null, lastActivity: Date.now(), idleTimer: null }; this.sessions.set(id, session); }
    session.backend = backend; session.messages.push({ role: "user", text, selection: turnPlan.selection, turnPlan, structuralContext, card });
    const replay = session.messages.map(agentTurnMessage).join("\n\n");
    const readOnly = enforceRunRootReadOnly(root.runRoot);
    const sessionDir = path.join(uiRuntimeDir(this.repoPath), "sessions", id); fs.mkdirSync(sessionDir, { recursive: true });
    const spawnSpec = process.env.AKASHA_UI_FAKE_AGENT ? { command: process.execPath, args: [process.env.AKASHA_UI_FAKE_AGENT, backend, replay], env: { ...process.env }, stdin: null } : buildAgentSpawn(backend, this.repoPath, root.runRoot, sessionDir, replay, structuralContext);
    writeJsonAtomic(path.join(sessionDir, "spawn-audit.json"), { schemaVersion: "akasha.ui.agent_spawn_audit.v0", backend, command: spawnSpec.command, args: spawnSpec.args, inputTransport: spawnSpec.stdin == null ? "argv" : "stdin", inputBytes: spawnSpec.stdin == null ? 0 : Buffer.byteLength(spawnSpec.stdin), cwd: slash(this.repoPath), runRoot: slash(root.runRoot), sandbox: "read-only", runRootReadOnly: readOnly, promptVersion: AGENT_PROMPT_VERSION, promptSha256: sha256(promptFile()), at: now() });
    const child = spawn(spawnSpec.command, spawnSpec.args, { cwd: this.repoPath, env: { ...spawnSpec.env, AKASHA_UI_THREAD_ID: id }, windowsHide: true, stdio: [spawnSpec.stdin == null ? "ignore" : "pipe", "pipe", "pipe"] });
    if (spawnSpec.stdin != null) child.stdin?.end(spawnSpec.stdin);
    session.process = child; session.lastActivity = Date.now(); this.emitSession(session, revived ? "revived" : "started", { backend });
    const transcript = nextTurnTranscript(sessionDir); let stdoutText = "";
    const consumeStdout = (chunk: Buffer): void => { session!.lastActivity = Date.now(); fs.appendFileSync(transcript.stdout, chunk); stdoutText += chunk.toString("utf8"); };
    const consumeStderr = (chunk: Buffer): void => { session!.lastActivity = Date.now(); fs.appendFileSync(transcript.stderr, chunk); };
    child.stdout?.on("data", consumeStdout); child.stderr?.on("data", consumeStderr);
    session.idleTimer = setInterval(() => { if (session?.process && Date.now() - session.lastActivity >= this.agentIdleMs) { session.process.kill(); this.emitSession(session, "idle_timeout", { idleMs: this.agentIdleMs }); } }, Math.min(10_000, Math.max(25, this.agentIdleMs / 4)));
    child.on("close", (code) => {
      if (session!.idleTimer) clearInterval(session!.idleTimer); session!.idleTimer = null; session!.process = null;
      const parsed = parseAgentOutput(backend, stdoutText);
      if (parsed.answer) session!.messages.push({ role: "assistant", text: parsed.answer, selection: null, turnPlan: null, structuralContext: null });
      writeJsonAtomic(path.join(sessionDir, "history.json"), { threadId: id, messages: session!.messages });
      if (!parsed.answer && code !== 0) { this.emitSession(session!, "error", { error: `agent exited with code ${code ?? "unknown"}; diagnostics: ${slash(transcript.stderr)}` }); return; }
      this.emitSession(session!, "output", { channel: "assistant", text: parsed.answer });
      const toolCalls = countToolCalls(stdoutText);
      this.emitSession(session!, "completed", { code, usage: parsed.usage, toolCalls, answerSource: answerSource(card, toolCalls), card: card.source === "none" ? { source: "none", code: card.code } : { source: card.source, level: card.level, ref: card.ref, tokens: card.tokens }, claims: parseClaims(parsed.claimSource), warrant: withCardWarrant(parseWarrant(backend, stdoutText), card) });
    });
    child.on("error", (cause) => { session!.process = null; this.emitSession(session!, "error", { error: String(cause) }); }); return { threadId: id, status: revived ? "revived" : "started", turnCursor, turnPlan, structuralContext };
  }
  private operationEnvironment(threadId: string | null): NodeJS.ProcessEnv {
    return { ...process.env, AKASHA_UI_THREAD_ID: threadId || "browser", ...(DIST ? { AKASHA_DIST_DIR: DIST } : {}), AKASHA_SOURCE_ROOT: SOURCE_ROOT };
  }
  private invokeOperation(command: BrowserOperationCommand, input: any): any {
    const runtime = uiRuntimeDir(this.repoPath); const invocation = operationCliInvocation(this.repoPath, command, input, runtime);
    try {
      return parseOperationCliResult(spawnSync(process.execPath, invocation.args, { cwd: this.repoPath, env: this.operationEnvironment(typeof input?.threadId === "string" ? input.threadId : null), encoding: "utf8", windowsHide: true, timeout: 20 * 60_000, maxBuffer: 64 * 1024 * 1024 }));
    } finally { for (const file of invocation.cleanup) try { fs.rmSync(file, { force: true }); } catch { /* next call uses a unique file */ } }
  }
  private startOperation(command: BrowserOperationCommand, input: any): { requestId: string; status: "started" } {
    assertOperationIdentifier(command,input?.id);
    const runtime = uiRuntimeDir(this.repoPath); const invocation = operationCliInvocation(this.repoPath, command, input, runtime); const requestId = randomUUID();
    const child = spawn(process.execPath, invocation.args, { cwd: this.repoPath, env: { ...this.operationEnvironment(typeof input?.threadId === "string" ? input.threadId : null), AKASHA_UI_REQUEST_ID: requestId }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const logDir = path.join(runtime, "operation-requests"); fs.mkdirSync(logDir, { recursive: true });
    const stdout = path.join(logDir, `${requestId}.stdout.log`), stderr = path.join(logDir, `${requestId}.stderr.log`);
    child.stdout?.on("data", (chunk) => fs.appendFileSync(stdout, chunk)); child.stderr?.on("data", (chunk) => fs.appendFileSync(stderr, chunk));
    child.once("close", () => { for (const file of invocation.cleanup) try { fs.rmSync(file, { force: true }); } catch { /* unique file */ } });
    return { requestId, status: "started" };
  }
  private openOperationEvents(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const requestedSession = url.searchParams.get("sessionId");
    if (requestedSession !== this.operationSessionId) { apiError(res, 409, "operation_session_mismatch", "Operation events are scoped to the current UI server session."); return; }
    const requestedThread = url.searchParams.get("threadId"); let offset = 0; const sent = new Set<string>();
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" }); res.flushHeaders();
    const pump = (): void => {
      let raw = ""; try { raw = fs.readFileSync(operationUiEventFile(this.repoPath), "utf8"); } catch { return; }
      const chunk = raw.slice(offset); offset = raw.length;
      for (const line of chunk.split(/\r?\n/).filter(Boolean)) {
        let event: any; try { event = JSON.parse(line); } catch { continue; }
        if (event.sessionId !== this.operationSessionId || (requestedThread && event.threadId !== requestedThread) || sent.has(event.eventId)) continue;
        if (event.type === "OPERATION_INDEX_REFRESHED" && event.payload?.status === "READY") {
          try {
          // Bind from the current server-owned repository index, never a client path.
          const currentPath=path.join(path.dirname(operationUiGlobalRuntimeDir()),"repos",safeRepoSlug(fs.realpathSync.native(this.repoPath)),"index","current.json");
          const current=readJson(currentPath);
          const candidate=current?.indexId===event.payload.indexId&&typeof current.runRoot==="string"?rootSummary(current.runRoot,null):null;
          const sameRepo=candidate&&path.resolve(candidate.repoPath).toLowerCase()===path.resolve(this.repoPath).toLowerCase();
          const activated=sameRepo?this.activateRunRoot(current.runRoot,true):null;
          event={...event,payload:{...event.payload,status:activated?"READY":"STALE",rootId:activated?.id??null}};
          } catch { event={...event,payload:{...event.payload,status:"STALE",rootId:null}}; }
        }
        sent.add(event.eventId); res.write(`id: ${event.eventId}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
    };
    pump(); const timer = setInterval(pump, 125); req.once("close", () => clearInterval(timer));
  }
  async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${this.host}`); res.setHeader("x-content-type-options", "nosniff");
    const refusal = this.requestRefusal(req, url); if (refusal) return apiError(res, 403, refusal.code, refusal.message);
    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/api/ui/identity") {
      const identity = uiAssetIdentity();
      if (!identity) return apiError(res, 404, "ui_asset_manifest_missing", `Missing or invalid ${UI_ASSET_MANIFEST_NAME}`);
      if (req.method === "HEAD") { res.writeHead(200, { "cache-control": "no-store", "content-type": "application/json; charset=utf-8" }); res.end(); return; }
      return json(res, 200, identity);
    }
    if (req.method === "GET" && url.pathname === "/api/roots") { const roots = this.roots(); const activeRootId = roots.find((root) => root.active)?.id ?? null; return json(res, 200, { schemaVersion: "akasha.ui.roots.v0.2.1", roots, activeRootId, selectionStatus: activeRootId ? "ACTIVE" : "NO_SERVABLE_ROOT" }); }
    if (req.method === "GET" && url.pathname === "/api/root") { const root = this.roots().find((row) => row.active) ?? null; return json(res, 200, { schemaVersion: "akasha.ui.root.v0.2.1", root, staleness: computeStaleness(root), selectionStatus: root ? "ACTIVE" : "NO_SERVABLE_ROOT" }); }
    if (req.method === "POST" && url.pathname === "/api/root/activate") {
      const input = await body(req); if (typeof input?.rootId !== "string" && typeof input?.runRoot !== "string") return apiError(res, 400, "invalid_root_activation", "rootId or runRoot is required");
      const root = typeof input.runRoot === "string" ? this.activateRunRoot(input.runRoot, input.explicitRender === true) : this.activateRoot(input.rootId); if (!root) return apiError(res, 404, "root_not_found", "No eligible terminal root matches the activation request");
      return json(res, 200, { schemaVersion: "akasha.ui.root_activation.v0.2.1", status: "activated", rootId: root.id, root, staleness: computeStaleness(root) });
    }
    if (req.method === "GET" && (url.pathname === "/api/render-pack" || url.pathname === "/api/render-pack/manifest")) {
      const roots = this.roots(); const requested = url.searchParams.get("rootId"); const root = requested ? roots.find((row) => row.id === requested) : roots.find((row) => row.active);
      if (!root) return apiError(res, 404, "root_not_found", "No listed root matches rootId");
      try { const pack = this.validatedRenderPack(root); return json(res, 200, url.pathname.endsWith("/manifest") ? pack.manifest : pack.discovery); }
      catch (cause) { return apiError(res, 409, "render_pack_invalid", cause instanceof Error ? cause.message : String(cause)); }
    }
    if (req.method === "GET" && url.pathname.startsWith("/api/render-pack/sections/")) {
      const section = url.pathname.slice("/api/render-pack/sections/".length) as RenderPackSectionName;
      if (!Object.hasOwn(RENDER_PACK_SECTIONS, section)) return apiError(res, 404, "render_pack_section_unknown", section);
      const roots = this.roots(); const requested = url.searchParams.get("rootId"); const root = requested ? roots.find((row) => row.id === requested) : roots.find((row) => row.active);
      if (!root) return apiError(res, 404, "root_not_found", "No listed root matches rootId");
      try {
        const file = this.validatedRenderPack(root).files.get(section)!;
        const etag = `"${file.sha256}"`;
        if (req.headers["if-none-match"] === etag) { res.writeHead(304, { etag, "cache-control": "public, max-age=31536000, immutable", vary: "accept-encoding" }); res.end(); return; }
        const encoding = acceptedEncoding(req);
        if (encoding) {
          const payload = encodedFile(file.absolute, file.sha256, encoding);
          res.writeHead(200, { "content-type": `${file.mediaType}; charset=utf-8`, "content-length": payload.byteLength, "content-encoding": encoding, etag, "cache-control": "public, max-age=31536000, immutable", vary: "accept-encoding" });
          res.end(payload); return;
        }
        res.writeHead(200, { "content-type": `${file.mediaType}; charset=utf-8`, "content-length": file.bytes, etag, "cache-control": "public, max-age=31536000, immutable", vary: "accept-encoding" });
        fs.createReadStream(file.absolute).pipe(res); return;
      } catch (cause) { return apiError(res, 409, "render_pack_invalid", cause instanceof Error ? cause.message : String(cause)); }
    }
    if (req.method === "GET" && url.pathname === "/api/root/abstentions") {
      const root = this.roots().find((row) => row.active); if (!root) return apiError(res, 404, "root_not_found", "No active scan root");
      const limit = Math.max(0, Math.min(500, Number(url.searchParams.get("limit") ?? 50))); const rows = await readNdjsonBounded(path.join(root.runRoot, "calls", "v1", "calls_abstains.ndjson"), limit);
      if (!root.calls.available) return json(res, 200, { schemaVersion: "akasha.ui.abstentions.v0.2.1", rootId: root.id, available: false, source: root.calls.source, reason: root.calls.reason });
      return json(res, 200, { schemaVersion: "akasha.ui.abstentions.v0.2.1", rootId: root.id, available: true, source: root.calls.source, total: root.calls.abstainedSites, byReason: root.calls.byReason, rows, truncated: root.calls.abstainedSites > rows.length });
    }
    if (req.method === "GET" && url.pathname === "/api/understand/journeys") {
      const root = this.roots().find((row) => row.active); if (!root) return apiError(res, 404, "root_not_found", "No active scan root");
      const stored = readJourneys(root.runRoot);
      if (!stored) return json(res, 200, { status: "UNDERSTAND_NOT_BUILT", code: "JOURNEYS_NOT_BUILT", nextStep: "akasha rescan . (this index predates journeys)" });
      const kind = url.searchParams.get("kind");
      if (kind && !["declared", "handoff", "test"].includes(kind)) return apiError(res, 400, "JOURNEYS_KIND_INVALID", "kind is declared, handoff or test");
      const page = url.searchParams.get("page");
      return json(res, 200, journeysResponse(stored, { from: url.searchParams.get("from"), kind, tier: url.searchParams.get("tier"), all: url.searchParams.get("all") === "1", page: page ? Number(page) : null }));
    }
    if (req.method === "GET" && (url.pathname === "/api/understand/brief" || url.pathname === "/api/understand/card")) {
      const root = this.roots().find((row) => row.active); if (!root) return apiError(res, 404, "root_not_found", "No active scan root");
      const store = path.join(root.runRoot, "understand", "v1", "cards.json");
      if (!fs.existsSync(store)) return json(res, 200, { status: "UNDERSTAND_NOT_BUILT", code: "UNDERSTAND_NOT_BUILT", nextStep: "akasha rescan . (this index predates the understanding layer)" });
      const cards = JSON.parse(fs.readFileSync(store, "utf8")) as UnderstandIndex;
      if (url.pathname === "/api/understand/brief") return json(res, 200, { status: "READY", card: cards.repo, groups: cards.groups.map((g) => ({ id: g.id, what: g.what })) });
      const ref = url.searchParams.get("ref") ?? "";
      const group = cards.groups.find((g) => g.id === ref); if (group) return json(res, 200, { status: "READY", card: group });
      const graph = readStoredGraph(root.runRoot);
      // A map district is a top-level folder; when the cards split it (packages/<name>), its card covers all of them.
      const nested = [...graph.groups.keys()].filter((id) => id.startsWith(`${ref}/`));
      if (nested.length) { graph.groups.set(ref, nested.flatMap((id) => graph.groups.get(id)!)); return json(res, 200, { status: "READY", card: groupCard(graph, ref) }); }
      const files = resolveRef(graph, ref);
      if (files.length === 1) return json(res, 200, { status: "READY", card: fileCard(graph, files[0]!) });
      return json(res, 200, { status: files.length ? "AMBIGUOUS" : "NOT_FOUND", code: files.length ? "UNDERSTAND_REF_AMBIGUOUS" : "UNDERSTAND_REF_NOT_FOUND", candidates: files.slice(0, 20) });
    }
    if (req.method === "GET" && url.pathname === "/api/symbol-context") {
      const root = this.roots().find((row) => row.active); const file = url.searchParams.get("file"); const line = Number(url.searchParams.get("line"));
      if (!root || !file || !Number.isInteger(line) || line < 1) return apiError(res, 400, "invalid_symbol_context_request", "active root, file, and positive line are required");
      try { return json(res, 200, buildContextPack({ runRoot: root.runRoot, filePath: file, line, profile: "consume" })); } catch (cause) { return apiError(res, 422, "symbol_context_unavailable", cause instanceof Error ? cause.message : String(cause)); }
    }
    if (req.method === "GET" && url.pathname === "/api/activity") { const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? 50))); const journal = path.join(this.repoPath, ".akasha", "live-journal.jsonl"); const rows = await readNdjsonBounded(journal, limit, true); return json(res, 200, { schemaVersion: "akasha.ui.activity.v0.1", freshness: "event_stream", journal: slash(journal), rows }); }
    if (req.method === "GET" && url.pathname === "/api/lanes") {
      const root = this.roots().find((row) => row.active); if (!root) return apiError(res, 404, "root_not_found", "No active scan root"); const requestedAt = now();
      if (!this.lanesCache || Date.now() - this.lanesCache.at > 30_000) {
        const treatment = treatmentFor(root, this.repoPath); const execution = buildScanExecutionProfile({ akashaRoot: SOURCE_ROOT, sourceRepo: this.repoPath, packaged: Boolean(DIST), networkPermission: treatment.allowNetwork }); const adapters = detectedAdapters(root.runRoot);
        const shared = await preflightForScanExecutionContext(adapters, { repo: this.repoPath, runRoot: root.runRoot, lang: adapters[0] ?? null, execution: { cwd: execution.childCwd, env: execution.env, networkPermission: execution.networkPermission, toolPaths: { pnpm: execution.tools.pnpm, rustAnalyzer: execution.tools.rustAnalyzer, docker: execution.tools.docker } } });
        this.lanesCache = { at: Date.now(), value: shared.payload };
      }
      return json(res, 200, { ...this.lanesCache.value, requestedAt, cacheTtlMs: 30_000 });
    }
    if (req.method === "POST" && url.pathname === "/api/rescan") {
      const input = await body(req); if (typeof input?.rootId !== "string") return apiError(res, 400, "invalid_rescan_request", "rootId is required");
      const gate = this.rescanPreGate(input.rootId); if (!gate.ok) return json(res, gate.status, { schemaVersion: "akasha.ui.rescan_refusal.v0.2.1", status: "refused", error: gate.error, message: gate.message, currentHead: gate.currentHead, dirtyCount: gate.dirtyCount, reason: gate.reason });
      const shared = await this.rescanCapabilityPreflight(gate.root, gate.currentHead);
      if (shared.preflight.weakerThanCurrent) {
        if (!input?.decision) return json(res, 200, { schemaVersion: "akasha.ui.rescan.v0.2.2", status: "confirmation_required", eventUrl: null, previousRootId: gate.root.id, preflight: shared.preflight, choices: ["proceed_weak", "fix_tools_first", "abort"] });
        if (input.decisionToken !== shared.preflight.decisionToken) return apiError(res, 409, "stale_rescan_decision", "Capability state changed; review the new forecast before deciding.");
        if (input.decision === "fix_tools_first") return json(res, 200, { schemaVersion: "akasha.ui.rescan.v0.2.2", status: "fix_tools_first", eventUrl: null, previousRootId: gate.root.id, preflight: shared.preflight, unlock: shared.preflight.forecast.flatMap((row) => row.unlock) });
        if (input.decision === "abort") return json(res, 200, { schemaVersion: "akasha.ui.rescan.v0.2.2", status: "aborted", eventUrl: null, previousRootId: gate.root.id, preflight: shared.preflight });
        if (input.decision !== "proceed_weak") return apiError(res, 400, "invalid_rescan_decision", "decision must be proceed_weak, fix_tools_first, or abort");
      }
      const status = this.startRescan(shared.preflight, shared.treatment, shared.execution, shared.preflight.weakerThanCurrent && input.decision === "proceed_weak");
      return json(res, status === "started" ? 202 : 409, { schemaVersion: "akasha.ui.rescan.v0.2.2", status, eventUrl: "/api/rescan/events", previousRootId: gate.root.id, preflight: shared.preflight });
    }
    if (req.method === "GET" && url.pathname === "/api/rescan/events") return openSse(res, this.rescanEvents, this.rescanClients);
    if (req.method === "GET" && url.pathname === "/api/operations/session") {
      const root = this.roots().find((row) => row.active) ?? null;
      return json(res, 200, { schemaVersion: "akasha.ui_operation_session.v1", sessionId: this.operationSessionId, repositoryId: safeRepoSlug(fs.realpathSync.native(this.repoPath)), indexId: root?.id ?? null, rootId: root?.id ?? null, eventUrl: `/api/operations/events?sessionId=${encodeURIComponent(this.operationSessionId)}` });
    }
    if (req.method === "GET" && url.pathname === "/api/operations/events") { this.openOperationEvents(req, res, url); return; }
    if (req.method === "GET" && url.pathname === "/api/operations/custom") {
      try { return json(res, 200, this.invokeOperation("list-custom", { threadId: url.searchParams.get("threadId") })); }
      catch (cause) { const refusal=publicErrorRecord(cause); return json(res,422,{schemaVersion:"akasha.ui.error.v0",error:refusal.code,...refusal}); }
    }
    if (req.method === "POST" && url.pathname.startsWith("/api/operations/")) {
      const routeName = url.pathname.slice("/api/operations/".length);
      if (process.env.AKASHA_LEGACY_EDITS !== "1" && /preview|execute|verify/.test(routeName))
        return apiError(res, 403, "legacy_edits_disabled", "Legacy edit tools are disabled.");
      const routeCommands: Record<string, BrowserOperationCommand> = { "authorize-rust-project-load":"authorize-rust-project-load", capabilities: "capabilities", preview: "preview", execute: "execute", verify: "verify", "preview-patch": "preview-patch", "execute-patch": "execute-patch", "verify-patch": "verify-patch", "custom-get": "get-custom", "custom-preview": "preview-custom", "custom-execute": "execute-custom", "custom-verify": "verify-custom", "list-plan-candidates": "list-plan-candidates", "explain-plan-candidate": "explain-plan-candidate", "resolve-target": "resolve-target" };
      const command = routeCommands[routeName]; if (!command) return apiError(res, 404, "operation_route_unknown", routeName);
      const input = await body(req); const active = this.roots().find((row) => row.active) ?? null;
      if (!active) return apiError(res, 409, "no_active_root", "An active indexed root is required for operations.");
      if (input?.rootId && input.rootId !== active.id) return apiError(res, 409, "operation_root_mismatch", "Operation requests are scoped to the active root and index.");
      if (command === "capabilities" && !input?.payload?.target) {
        const selection = input?.selection ?? null; const kind = String(selection?.kind ?? "").toLowerCase();
        if (!selection || !["file", "symbol"].includes(kind)) return json(res, 200, { schemaVersion: "akasha.ui_selection_capabilities.v1", status: "TARGET_NOT_STRUCTURALLY_ACTIONABLE", target: null, capabilities: null });
        input.payload = { target: kind === "file" ? { kind:"FILE",path:selection.file||selection.label } : { kind:"SYMBOL_QUERY",path:selection.file,symbolName:selection.label,...(selection.line?{line1Based:selection.line}:{}) } };
      }
      try {
        if (["execute", "execute-patch", "execute-custom"].includes(command)) return json(res, 202, { schemaVersion: "akasha.ui_operation_request.v1", command, ...this.startOperation(command, input) });
        const result = this.invokeOperation(command, input);
        return json(res, 200, command === "capabilities" ? { schemaVersion: "akasha.ui_selection_capabilities.v1", status: result.status, target: result.target, targetRef:result.targetRef, language:result.language, capabilities: result } : result);
      } catch (cause) { const refusal=publicErrorRecord(cause); return json(res,422,{schemaVersion:"akasha.ui.error.v0",error:refusal.code,...refusal}); }
    }
    if (req.method === "GET" && url.pathname === "/api/backends") return json(res, 200, detectBackends(this.repoPath));
    if (req.method === "GET" && url.pathname === "/api/threads") {
      const threads = [...this.sessions.values()].map((session) => ({
        threadId: session.threadId,
        title: session.messages.find((message) => message.role === "user")?.text.slice(0, 42) || "new thread",
        tokens: session.events.filter((event) => event.type === "completed").reduce((total, event) => {
          const usage = event.usage as Record<string, unknown> | undefined;
          return total + nonnegative(usage?.inputTokens) + nonnegative(usage?.outputTokens);
        }, 0),
        lastActivity: new Date(session.lastActivity).toISOString(),
        historyMode: "explicit",
      })).sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
      return json(res, 200, { schemaVersion: "akasha.ui.threads.v0.2.4", persistence: "server_memory", threads });
    }
    if (req.method === "POST" && url.pathname === "/api/chat") { try { const input = await body(req); if (!input?.message || !["codex", "claude"].includes(input?.backend) || typeof input?.rootId !== "string") return apiError(res, 400, "invalid_chat_request", "backend, message, and rootId are required"); const active = this.roots().find((root) => root.active); if (!active || active.id !== input.rootId) return apiError(res, 409, "root_not_active", "The requested action root is not the server-active root."); const started = this.startChat(input.backend, String(input.message), typeof input.threadId === "string" ? input.threadId : undefined, input.selection); return json(res, started.status === "busy" ? 409 : 202, { schemaVersion: "akasha.ui.chat.v0.2.7", ...started, eventUrl: `/api/chat/events?threadId=${encodeURIComponent(started.threadId)}&mode=turn&afterSeq=${started.turnCursor}`, backend: input.backend, rootId: active.id }); } catch (cause) { return apiError(res, 500, "chat_start_failed", cause instanceof Error ? cause.message : String(cause)); } }
    if (req.method === "GET" && url.pathname === "/api/chat/events") {
      const session = this.sessions.get(url.searchParams.get("threadId") ?? ""); if (!session) return apiError(res, 404, "thread_not_found", "No chat thread with that id");
      const mode = url.searchParams.get("mode") === "history" ? "history" : "turn";
      const headerCursor = req.headers["last-event-id"];
      const rawCursor = url.searchParams.get("afterSeq") ?? (Array.isArray(headerCursor) ? headerCursor[0] : headerCursor) ?? "0";
      const afterSeq = Number(rawCursor);
      if (mode === "turn" && (!Number.isInteger(afterSeq) || afterSeq < 0)) return apiError(res, 400, "invalid_chat_cursor", "afterSeq must be a non-negative integer");
      return openSse(res, session.events, session.clients, { afterSeq: mode === "turn" ? afterSeq : 0, historySnapshot: mode === "history" });
    }
    if (req.method === "GET" && url.pathname === "/api/health") { const root = this.roots().find((row) => row.active) ?? null; const manifest = root ? manifestFor(root.runRoot) : null; const diagnosis = root ? diagnoseRepoScanManifest(root.runRoot) : null; const emptyCalls = root ? inspectEmptyCallsHealth(root.runRoot, manifest) : null; return json(res, 200, { schemaVersion: "akasha.ui.health.v0.1", ok: Boolean(root && diagnosis && !diagnosis.flags.includes("MANIFEST_INVALID") && !diagnosis.flags.includes("MANIFEST_MISSING")), rootId: root?.id ?? null, diagnosis, checks: { emptyCalls, staleness: computeStaleness(root) } }); }
    if (req.method === "GET" || req.method === "HEAD") { res.setHeader("set-cookie", `${this.sessionCookieName()}=${this.sessionToken}; HttpOnly; SameSite=Strict; Path=/`); serveFrontend(req, res, url.pathname); return; }
    return apiError(res, 404, "not_found", `${req.method} ${url.pathname}`);
  }
  async listen(): Promise<{ url: string; port: number }> {
    if (this.server) throw new Error("SERVER_ALREADY_STARTED"); this.server = http.createServer((req, res) => { this.route(req, res).catch((cause) => apiError(res, 500, "internal_error", String(cause))); });
    const selected = this.port;
    try { await new Promise<void>((resolve, reject) => { const onError = (cause: any) => { this.server!.off("listening", onListening); reject(cause); }; const onListening = () => { this.server!.off("error", onError); resolve(); }; this.server!.once("error", onError); this.server!.once("listening", onListening); this.server!.listen(selected, this.host); }); }
    catch (cause: any) { if (cause?.code === "EADDRINUSE" || cause?.code === "EACCES") throw uiPortInUse(selected, "ui"); throw cause; }
    const address = this.server.address();
    const actualPort = typeof address === "object" && address ? address.port : selected;
    this.listeningPort = actualPort;
    const url = `http://${this.host}:${actualPort}`;
    fs.mkdirSync(uiRuntimeDir(this.repoPath), { recursive: true }); fs.writeFileSync(operationUiEventFile(this.repoPath), "", "utf8");
    const active = this.roots().find((row) => row.active) ?? null;
    const marker = { schemaVersion: "akasha.ui_server.v1", url, port: actualPort, pid: process.pid, sessionToken: this.sessionToken, repoPath: slash(this.repoPath), runRoot: this.activeRunRoot ? slash(this.activeRunRoot) : null, rootId: active?.id ?? null, indexId: active?.id ?? null, startedAt: now(), apiSchemaVersion: UI_API_SCHEMA_VERSION, ...operationUiMarkerFields(this.repoPath, this.operationSessionId) };
    writeJsonAtomic(uiServerMarkerPath(this.repoPath), marker); writeJsonAtomic(globalUiServerMarkerPath(), marker);
    if (!this.noOpen && !this.agentMode && process.stdout.isTTY) openBrowser(url); return { url, port: actualPort };
  }
  async close(): Promise<void> { for (const session of this.sessions.values()) session.process?.kill(); await new Promise<void>((resolve) => this.server ? this.server.close(() => resolve()) : resolve()); this.server = null; }
}

function parseUsage(text: string): unknown {
  let input = 0, output = 0, cached = 0; for (const line of text.split(/\r?\n/)) { try { const row = JSON.parse(line); const usage = row.usage ?? row.result?.usage ?? row.message?.usage ?? {}; input += Number(usage.input_tokens ?? usage.inputTokens ?? 0); output += Number(usage.output_tokens ?? usage.outputTokens ?? 0); cached += Number(usage.cached_input_tokens ?? usage.cache_read_input_tokens ?? 0); } catch { /* transcript may include text */ } } return { inputTokens: input, outputTokens: output, cachedInputTokens: cached };
}
export function openSse(res: ServerResponse, history: EventRow[], clients: Set<ServerResponse>, options: { afterSeq?: number; historySnapshot?: boolean } = {}): void {
  const afterSeq = options.afterSeq ?? 0;
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: options.historySnapshot ? "close" : "keep-alive" }); res.flushHeaders();
  const replay = history.filter((event) => event.seq > afterSeq);
  for (const event of replay) res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  if (options.historySnapshot) {
    const lastSeq = replay.at(-1)?.seq ?? 0;
    const end = { seq: lastSeq + 1, type: "history_end", at: now(), replayedEvents: replay.length, throughSeq: lastSeq };
    res.write(`event: history_end\ndata: ${JSON.stringify(end)}\n\n`); res.end(); return;
  }
  clients.add(res); res.on("close", () => clients.delete(res));
}
export function openBrowser(url: string): void {
  const command = process.platform === "win32" ? "cmd.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  const child = spawn(command, args, { detached: true, windowsHide: true, stdio: "ignore" });
  child.once("error", () => console.error("Could not start the browser. Open " + url));
  child.unref();
}
/** The session token of the UI server at `url`, from the marker files the servers write in the user's runtime folder. */
export function uiSessionTokenFor(url: string): string | null {
  const root = globalUiRuntimeDir();
  const files = [globalUiServerMarkerPath()];
  try { for (const entry of fs.readdirSync(root, { withFileTypes: true })) if (entry.isDirectory()) files.push(path.join(root, entry.name, "ui-server.json")); } catch { /* no runtime folder yet */ }
  for (const file of files) { const marker = readJson(file); if (marker?.url === url && typeof marker.sessionToken === "string") return marker.sessionToken; }
  return null;
}
const tokenHeader = (url: string): Record<string, string> => { const token = uiSessionTokenFor(url); return token ? { "x-akasha-token": token } : {}; };
async function reachable(url: string): Promise<boolean> { return new Promise((resolve) => { const req = http.get(`${url}/api/health`, { timeout: 1000, headers: tokenHeader(url) }, (res) => { res.resume(); resolve(res.statusCode === 200); }); req.on("error", () => resolve(false)); req.on("timeout", () => { req.destroy(); resolve(false); }); }); }

export const UI_DEFAULT_PORT = 7331;
/** A port held by any other process is a typed refusal with the next step, never a start timeout. */
function uiPortInUse(port: number, verb: "ui" | "render"): PublicIntentRefusal {
  return new PublicIntentRefusal("UI_PORT_IN_USE", `Port ${port} on 127.0.0.1 is already in use by another process. Next: akasha ${verb} --port <free port>`);
}
/** Parses an explicit --port; absent means the default and is not an explicit request. */
export function explicitUiPort(argv: string[], verb: "ui" | "render"): number | undefined {
  const index = argv.indexOf("--port"); if (index < 0) return undefined;
  const raw = argv[index + 1] ?? ""; const port = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(port) || port < 1 || port > 65_535) throw new PublicIntentRefusal("UI_PORT_INVALID", `--port must be an integer from 1 to 65535. Next: akasha ${verb} --port <free port>`);
  return port;
}
/** Binds and releases host:port to learn whether a UI server could listen there. */
export async function uiPortPreflight(host: string, port: number): Promise<"free" | "in_use"> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", (cause: any) => cause?.code === "EADDRINUSE" || cause?.code === "EACCES" ? resolve("in_use") : reject(cause));
    probe.listen(port, host, () => probe.close(() => resolve("free")));
  });
}

export const UI_AUTOBOOT_FILE = "ui-autoboot.v0.json" as const;
export type UiAutobootResult = {
  schemaVersion: "akasha.ui_autoboot.v0";
  status: "started" | "reused" | "skipped" | "failed";
  at: string;
  ui_url: string | null;
  ui_root_id: string | null;
  runRoot: string;
  serverPid: number | null;
  reason: string | null;
  canonicalCompletionStatus: "COMPLETE" | "INCOMPLETE" | "MISSING";
};

function writeUiAutoboot(runRoot: string, value: UiAutobootResult): UiAutobootResult { writeJsonAtomic(path.join(runRoot, UI_AUTOBOOT_FILE), value); return value; }
function pidAlive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch (cause: any) { return cause?.code === "EPERM"; } }
async function activateAt(url: string, runRoot: string, explicitRender = false): Promise<{ ok: boolean; rootId: string | null }> {
  return new Promise((resolve) => {
    const payload = Buffer.from(JSON.stringify({ runRoot, ...(explicitRender ? { explicitRender: true } : {}) })); const target = new URL("/api/root/activate", url);
    const request = http.request({ hostname: target.hostname, port: Number(target.port), path: target.pathname, method: "POST", timeout: 3000, headers: { "content-type": "application/json", "content-length": payload.length, ...tokenHeader(url) } }, (response) => {
      let text = ""; response.setEncoding("utf8"); response.on("data", (chunk) => { text += chunk; }); response.on("end", () => { try { const parsed = JSON.parse(text); resolve({ ok: response.statusCode === 200 && parsed?.status === "activated", rootId: typeof parsed?.rootId === "string" ? parsed.rootId : null }); } catch { resolve({ ok: false, rootId: null }); } });
    });
    request.on("error", () => resolve({ ok: false, rootId: null })); request.on("timeout", () => { request.destroy(); resolve({ ok: false, rootId: null }); }); request.end(payload);
  });
}

/** Autoboot trusts canonical completion; explicit render may display a terminal usable pack without promoting citability. */
export function terminalPackCanRender(runRoot: string): boolean {
  const completion=readScanCompletion(runRoot),manifest=readJson(path.join(runRoot,'repo-scan-manifest.v0.json'));
  return manifest?.schemaVersion==='akasha.repo_scan_manifest.v1' && manifest.completionTier==='complete' && completion?.usableSubstrate===true && manifest.sourceCommit===completion.sourceCommit && manifest.terminalState===completion.terminalState && ['READY','PARTIAL_READY','TOPOLOGY_ONLY_READY'].includes(completion.terminalState) && completion.components.stamped.pass && completion.components.renderPackReady.pass;
}
/** An explicit port is honored: only a server on that port is reused, and a foreign-held port fails as UI_PORT_IN_USE before any spawn. */
export async function ensureUiForCompletedScan(input: { repoPath: string; runRoot: string; noOpen?: boolean; agentMode?: boolean; ttyEligible?: boolean; disabledReason?: string | null; explicitRender?: boolean; port?: number }): Promise<UiAutobootResult> {
  const repoPath = path.resolve(input.repoPath); const runRoot = path.resolve(input.runRoot); const completion = readScanCompletion(runRoot);
  const base = { schemaVersion: "akasha.ui_autoboot.v0" as const, at: now(), runRoot: slash(runRoot), ui_url: null, ui_root_id: null, serverPid: null, reason: null, canonicalCompletionStatus: completion?.status ?? "MISSING" as const };
  if (input.disabledReason) return writeUiAutoboot(runRoot, { ...base, status: "skipped", reason: input.disabledReason });
  const explicitReadyRender=input.explicitRender===true && terminalPackCanRender(runRoot);
  if (!explicitReadyRender && (completion?.status !== "COMPLETE" || completion.canAutoboot !== true)) return writeUiAutoboot(runRoot, { ...base, status: "skipped", reason: "canonical_scan_completion_not_complete" });
  // Dogfood scans intentionally index an ephemeral clean worktree. This UI-only binding records the durable
  // action checkout without mutating source provenance or any substrate artifact.
  writeJsonAtomic(path.join(runRoot, "ui-source-binding.v0.json"), { schemaVersion: "akasha.ui_source_binding.v0", repoPath: slash(repoPath), sourceCommit: completion!.sourceCommit, reason: explicitReadyRender ? "explicit_terminal_pack_render" : "canonical_completion_autoboot_action_checkout", at: now() });
  const markerPath = uiServerMarkerPath(repoPath); const globalMarkerPath = globalUiServerMarkerPath(); const shouldOpen = !input.noOpen && !input.agentMode && (input.ttyEligible ?? Boolean(process.stdout.isTTY));
  const reuse = async (): Promise<UiAutobootResult | null> => {
    const candidates = [readJson(globalMarkerPath), readJson(markerPath)].filter(Boolean); const marker = candidates.find((row) => row?.url && Number.isInteger(row?.pid) && pidAlive(row.pid) && (input.port === undefined || Number(row.port) === input.port));
    if (!marker?.url || !await reachable(marker.url)) return null;
    const activated = await activateAt(marker.url, runRoot, explicitReadyRender); if (!activated.ok) return writeUiAutoboot(runRoot, { ...base, status: "failed", serverPid: marker.pid, ui_url: marker.url, reason: `UI_ROOT_ACTIVATION_REFUSED:${marker.url}` });
    if (shouldOpen) openBrowser(marker.url);
    return writeUiAutoboot(runRoot, { ...base, status: "reused", serverPid: marker.pid, ui_url: marker.url, ui_root_id: activated.rootId, reason: null });
  };
  const existing = await reuse(); if (existing) return existing;

  const runtime = uiRuntimeDir(repoPath); fs.mkdirSync(runtime, { recursive: true }); fs.mkdirSync(globalUiRuntimeDir(), { recursive: true }); const lockPath = path.join(globalUiRuntimeDir(), "ui-server.lock"); let lockFd: number | null = null;
  try {
    try { lockFd = fs.openSync(lockPath, "wx"); fs.writeFileSync(lockFd, `${JSON.stringify({ pid: process.pid, at: now(), runRoot: slash(runRoot) })}\n`); }
    catch (cause: any) {
      if (cause?.code !== "EEXIST") throw cause;
      for (let i = 0; i < 100; i++) { await new Promise((resolve) => setTimeout(resolve, 100)); const joined = await reuse(); if (joined) return joined; }
      return writeUiAutoboot(runRoot, { ...base, status: "failed", reason: `UI_SERVER_LOCK_HELD:${slash(lockPath)}` });
    }
    const afterLock = await reuse(); if (afterLock) return afterLock;
    const port = input.port ?? UI_DEFAULT_PORT;
    if (await uiPortPreflight("127.0.0.1", port) === "in_use") return writeUiAutoboot(runRoot, { ...base, status: "failed", reason: `UI_PORT_IN_USE:127.0.0.1:${port}` });
    const entry = DIST ? path.join(DIST, "akasha-ui-backend-v0.cjs") : path.join(SOURCE_ROOT, "scripts", "akasha-ui-backend-v0.ts");
    // The detached server must not hold the scanned repository as its process cwd.
    // On Windows that open-directory handle prevents deterministic demo resets and
    // source replacement. Repository-bound children receive repoPath explicitly;
    // the long-lived server belongs in Akasha's external runtime directory.
    // Resolve the dev loader from Akasha itself; a bare `--import tsx` incorrectly resolves from the target.
    const devTsxLoader = pathToFileURL(path.join(SOURCE_ROOT, "node_modules", "tsx", "dist", "loader.mjs")).href;
    const args = DIST ? [entry, "--repo", repoPath, "--run", runRoot, "--port", String(port), "--no-open"] : ["--import", devTsxLoader, entry, "--repo", repoPath, "--run", runRoot, "--port", String(port), "--no-open"];
    if (input.agentMode) args.push("--agent-mode");
    const log = path.join(runtime, "ui-server.log"); const out = fs.openSync(log, "a");
    const execution = buildScanExecutionProfile({ akashaRoot: SOURCE_ROOT, sourceRepo: repoPath, packaged: Boolean(DIST), networkPermission: false });
    const child = spawn(process.execPath, args, { cwd: runtime, detached: true, windowsHide: true, stdio: ["ignore", out, out], env: { ...execution.env, ...(DIST ? { AKASHA_DIST_DIR: DIST } : {}), AKASHA_SOURCE_ROOT: SOURCE_ROOT } }); let exitCode: number | null = null; child.once("exit", (code) => { exitCode = code ?? -1; }); child.unref(); fs.closeSync(out);
    for (let i = 0; i < 100; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (exitCode !== null) return writeUiAutoboot(runRoot, { ...base, status: "failed", serverPid: child.pid ?? null, reason: `UI_SERVER_EXITED:${exitCode}:${slash(log)}` });
      const marker = readJson(globalMarkerPath) ?? readJson(markerPath);
      if (marker?.pid === child.pid && marker?.url && await reachable(marker.url)) {
        const activated = await activateAt(marker.url, runRoot, explicitReadyRender); if (!activated.ok) return writeUiAutoboot(runRoot, { ...base, status: "failed", serverPid: child.pid ?? null, ui_url: marker.url, reason: `UI_ROOT_ACTIVATION_REFUSED:${marker.url}` });
        if (shouldOpen) openBrowser(marker.url);
        return writeUiAutoboot(runRoot, { ...base, status: "started", serverPid: child.pid ?? null, ui_url: marker.url, ui_root_id: activated.rootId, reason: null });
      }
    }
    return writeUiAutoboot(runRoot, { ...base, status: "failed", serverPid: child.pid ?? null, reason: `UI_SERVER_START_TIMEOUT:${slash(log)}` });
  } finally {
    if (lockFd !== null) { try { fs.closeSync(lockFd); } catch { /* closed */ } try { fs.rmSync(lockPath, { force: true }); } catch { /* next start reports the held lock */ } }
  }
}

export async function runUiCli(argv = process.argv.slice(2)): Promise<void> {
  const value = (flag: string): string | undefined => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };
  const repoPath = path.resolve(value("--repo") ?? process.cwd()); const marker = readJson(uiServerMarkerPath(repoPath));
  // An explicit --port is honored: a running server is reused only when it listens on that port.
  const port = explicitUiPort(argv, "ui");
  if (marker?.url && (port === undefined || Number(marker.port) === port) && await reachable(marker.url)) { console.log(argv.includes("--json") ? JSON.stringify({ schemaVersion: "akasha.ui_server.v1", status: "REUSED", url: marker.url }) : `Akasha UI: ${marker.url} (already running)`); if (!argv.includes("--no-open") && !argv.includes("--agent-mode") && process.stdout.isTTY) openBrowser(marker.url); return; }
  const backend = new AkashaUiBackend({ repoPath, runRoot: value("--run") ?? null, port: port ?? UI_DEFAULT_PORT, noOpen: argv.includes("--no-open"), agentMode: argv.includes("--agent-mode") });
  const listening = await backend.listen();
  // Boot contract: JSON with --json, one status line without it.
  if (argv.includes("--json")) console.log(JSON.stringify({ schemaVersion: "akasha.ui_server.v1", status: "LISTENING", url: listening.url, apiSchema: UI_API_SCHEMA_VERSION }));
  else console.log(`Akasha UI: ${listening.url} (API ${UI_API_SCHEMA_VERSION})`);
}

export async function launchUiDetached(repoPath: string, runRoot: string, options: { noOpen?: boolean; agentMode?: boolean } = {}): Promise<void> {
  const result = await ensureUiForCompletedScan({ repoPath, runRoot, noOpen: options.noOpen, agentMode: options.agentMode });
  if (result.ui_url) console.log(`Akasha UI: ${result.ui_url}`); else console.log(`Akasha UI autoboot ${result.status}: ${result.reason}`);
}

if (process.argv[1] && /akasha-ui-backend-v0\.(?:ts|cjs|js)$/i.test(process.argv[1])) runUiCli().catch((cause) => { console.error(cause); process.exitCode = 1; });
