import { createHash, randomUUID } from "node:crypto";
import { fileCard, readStoredGraph, reach, resolveRef, shortestPath, type UnderstandIndex } from "./lib/understand-v1";
import { ask } from "./lib/understand-ask-v1";
import { explore } from "./lib/understand-explore-v1";
import { readFunctionTable } from "./lib/understand-functions-v1";
import { journeysResponse, journeyText, readJourneys } from "./lib/understand-journeys-v1";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { compileRenderPackV1, renderCountsFromManifest } from "./akasha-render-pack-v1";
import { ensureUiForCompletedScan, explicitUiPort, openBrowser, uiSessionTokenFor } from "./akasha-ui-backend-v0";
import { detectRepoSurfaces } from "./repo-detection-v0";
import { parseRepoSource, resolveRepoSource, safeRepoSlug } from "./repo-source-resolver-v0";
import * as pkgRuntime from "./lib/akasha-pkg-runtime-v0";
import { buildScanExecutionProfile } from "./lib/akasha-scan-execution-v0";
import { resolveExecutable, resolvePython, resolveRustAnalyzer, type ResolvedTool } from "./lib/akasha-tool-resolver-v0";
import { emitOperationUiEvent, operationUiRuntimeDir, operationUiGlobalRuntimeDir, type OperationUiEventType } from "./lib/akasha-operation-ui-events-v0";
import { resolvePackagedRustProfile, terminalExitCode, type AnalyzerMode, type InstallPolicy, type ProjectTrust, type RepositoryTerminalState } from "./lib/real-repo-scan-policy-v1";
import { capturePipelineVersion, REPO_SCAN_MANIFEST_V1, terminalContract, writeTerminalRepoScanManifest } from "./lib/repo-scan-manifest-v1";
import { expectationsLine, SCAN_EXPECTATIONS_FILE, type ScanExpectations } from "./lib/scan-expectations-v1";
import { takeEvidenceCensus } from "./lib/scan-evidence-census-v1";
import { bootPreflight, DEFAULT_SCAN_DEADLINE_MS, pythonSemanticDiskShortfall, nodeVersionDiagnostic, scanTimedOutDiagnostic, stageOverrunDiagnostic, STAGE_OVERRUN_FILE } from "./lib/boot-contract-v1";
import { assertPublicSchema, assertOperationIdentifier, PUBLIC_PLAN_CANDIDATE_LIST_SCHEMA, PUBLIC_PLAN_CANDIDATE_EXPLAIN_SCHEMA, PUBLIC_CAPABILITIES_SCHEMA, PUBLIC_TARGET_RESOLVE_SCHEMA, PUBLIC_OPERATION_INTENT_SCHEMA, PUBLIC_PATCH_INTENT_SCHEMA, PublicIntentRefusal } from "./lib/public-operation-schema-v1";
import { resolvePublicTarget, readResolvedTarget, containedPublicPath } from "./lib/public-target-v1";
import { projectPlanForRunRoot } from "./lib/plan-mosaic-projection-v1";
import { assertPublicCustomDefinition, bindPublicCustomParameters, instantiatePublicCustomIntents } from "./lib/public-custom-parameters-v1";
import { publicErrorRecord, PublicTransportRefusal } from "./lib/public-error-boundary-v1";
import {authorizeExactRustState, rustTrustStatus, requireRustTrust, RustTrustRefusal, assertRustAuthorizationInput, type TrustContext} from "./lib/rust-project-trust-v1";

const slash = (value: string): string => path.resolve(value).replaceAll("\\", "/");
const now = (): string => new Date().toISOString();
const hash = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex").toUpperCase();

export type CapabilityState = "AVAILABLE" | "SETUP_AVAILABLE" | "PERMISSION_REQUIRED" | "TRUST_REQUIRED" | "BLOCKED" | "UNSUPPORTED";
export type PublicScope = { kind: "REPOSITORY" | "DIRECTORY" | "PACKAGE" | "FILE_SET" | "SEMANTIC_NEIGHBORHOOD"; paths: string[] };
export type RepositoryIdentity = {
  canonicalRoot: string;
  gitRoot: string | null;
  commit: string | null;
  tree: string | null;
  dirty: boolean;
  dirtyFingerprint: string;
  relevantFileShas: Record<string, string>;
  identityHash: string;
};
export type OperationCapability = { state: CapabilityState; reason: string | null; requirements: string[] };
export type CapabilityMatrix = Record<"typescript" | "python" | "rust", Record<"rename" | "move" | "contract" | "migrateCalls", OperationCapability>>;
export type Inspection = {
  schemaVersion: "akasha.public_inspection.v0";
  repoId: string;
  stateRoot: string;
  identity: RepositoryIdentity;
  languages: string[];
  projectFiles: string[];
  packageManager: string | null;
  tools: Record<string, ResolvedTool>;
  capabilities: CapabilityMatrix;
  setupProposal: Array<Record<string, unknown>>;
  optionalEnrichment: Array<Record<string, unknown>>;
};
export type PublicIndex = {
  schemaVersion: "akasha.public_index.v0";
  indexId: string;
  repoId: string;
  repositoryIdentity: RepositoryIdentity;
  scope: PublicScope;
  profile: "BASE" | "SEMANTIC" | "DEEP";
  runRoot: string;
  /** The real terminal state class; PARTIAL_READY and TOPOLOGY_ONLY_READY are never collapsed into READY. */
  status: PublicIndexStatus;
  readinessState: PublicReadinessState;
  reused: boolean;
  createdAt: string;
  languages: string[];
  analyzerStatus: Record<string, unknown>;
  operationCapabilities: CapabilityMatrix;
  diagnostics: unknown[];
  repositoryStatus?: RepositoryTerminalState;
  runId?: string;
};

export type PublicIndexStatus = "READY" | "PARTIAL_READY" | "TOPOLOGY_ONLY_READY" | "INCOMPLETE" | "FAILED" | "STALE";
export type PublicReadinessState =
  | "INDEX_READY_PINNED" | "INDEX_READY_WORKTREE"
  | "INDEX_PARTIAL_PINNED" | "INDEX_PARTIAL_WORKTREE"
  | "INDEX_TOPOLOGY_ONLY_PINNED" | "INDEX_TOPOLOGY_ONLY_WORKTREE"
  | "INDEX_INCOMPLETE" | "INDEX_FAILED";

/** An index an operation or the UI can use: every ready class, including partial and topology-only maps. */
export function indexUsable(status: string | null | undefined): boolean {
  return status === "READY" || status === "PARTIAL_READY" || status === "TOPOLOGY_ONLY_READY";
}

/**
 * Public status for a finished scan. The terminal state is kept as is; only the dirty-worktree case that the
 * citation gate alone marked incomplete is promoted, and it is promoted to READY only when nothing else failed.
 */
export function publicIndexState(input: { repositoryStatus: RepositoryTerminalState; usableSubstrate: boolean; usableWorktree: boolean; dirty: boolean }): { status: PublicIndexStatus; readinessState: PublicReadinessState } {
  const status: PublicIndexStatus = indexUsable(input.repositoryStatus) ? input.repositoryStatus as PublicIndexStatus
    : input.usableWorktree ? "READY"
    : input.usableSubstrate ? "INCOMPLETE" : "FAILED";
  const where = input.dirty ? "WORKTREE" : "PINNED";
  const readinessState = (status === "READY" ? `INDEX_READY_${where}`
    : status === "PARTIAL_READY" ? `INDEX_PARTIAL_${where}`
    : status === "TOPOLOGY_ONLY_READY" ? `INDEX_TOPOLOGY_ONLY_${where}`
    : status === "INCOMPLETE" ? "INDEX_INCOMPLETE" : "INDEX_FAILED") as PublicReadinessState;
  return { status, readinessState };
}

/** init's exit code is its index's documented terminal exit code; a missing terminal state is a failure, never 0. */
export function publicInitExitCode(result: { status?: unknown; index?: { repositoryStatus?: unknown } | null }): number {
  if (!result.index) return 0;
  return terminalExitCode(String(result.index.repositoryStatus ?? "FAILED") as RepositoryTerminalState);
}

type ScanLifecycleRecord = {
  schemaVersion: "akasha.scan_run.v1";
  runId: string;
  repoId: string;
  repositoryIdentity: RepositoryIdentity;
  requestedScope: PublicScope;
  requestedProfile: string;
  requestedLanes: string[];
  state: "RUNNING" | RepositoryTerminalState;
  currentStage: string;
  completedStages: string[];
  incompleteStages: string[];
  lastActiveStage: string;
  diagnostics: unknown[];
  partialArtifactLocations: string[];
  indexId: string | null;
  renderability: boolean;
  startedAt: string;
  heartbeatAt: string;
  endedAt: string | null;
  ownerPid: number;
  runRoot: string;
};

function readJson(file: string): any | null {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}
function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(temporary, file);
}
function scanRunPath(stateRoot: string, runId: string): string { return path.join(stateRoot, "scans", "runs", `${runId}.json`); }
function writeScanRun(stateRoot: string, record: ScanLifecycleRecord): void {
  writeJson(scanRunPath(stateRoot, record.runId), record);
  writeJson(path.join(stateRoot, "scans", "current.json"), record);
}
function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function phaseState(runRoot: string): { current: string; completed: string[] } {
  const file = path.join(runRoot, "scan-diagnostics", "phase-progress.v0.ndjson");
  try {
    const open: string[] = []; const completed: string[] = [];
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean)) {
      const row = JSON.parse(line); const phase = String(row.phase ?? "unknown");
      if (row.event === "enter") open.push(phase);
      if (row.event === "exit") { completed.push(phase); const index = open.lastIndexOf(phase); if (index >= 0) open.splice(index, 1); }
    }
    return { current: open.at(-1) ?? completed.at(-1) ?? "source_discovery", completed: [...new Set(completed)] };
  } catch { return { current: "source_discovery", completed: [] }; }
}
type TerminalDiagnostic = { code: string; message: string; phase: string | null; nextStep?: string | null; evidence?: Record<string, unknown> };
function writePublicTerminalManifest(input: { runRoot: string; inspection: Inspection; state: RepositoryTerminalState; diagnostic: TerminalDiagnostic; diagnostics?: TerminalDiagnostic[]; scanEntry: string }): void {
  let pipelineVersion: any = null;
  try { pipelineVersion = capturePipelineVersion(path.resolve(__dirname, ".."), input.scanEntry); } catch { /* terminal diagnostics remain valid without a completed pipeline stamp */ }
  const contract = terminalContract({ state: input.state, usableSubstrate: false, diagnostics: input.diagnostics ?? [input.diagnostic] });
  writeTerminalRepoScanManifest(input.runRoot, {
    schemaVersion: REPO_SCAN_MANIFEST_V1,
    verdict: input.state,
    scanVerdict: input.state,
    ...contract,
    pipelineVersion,
    sourceCommit: input.inspection.identity.commit,
    sourceDirty: input.inspection.identity.dirty,
    capturedAt: now(),
    repo: { sourceKind: "local", originalInput: input.inspection.identity.canonicalRoot, workingTreePath: input.inspection.identity.canonicalRoot, safeRepoSlug: input.inspection.repoId, checkoutMode: "existing_local" },
    outputPaths: { root: slash(input.runRoot), source: "", detection: "", toolchain: "", unsupportedSurfaces: "", unknowns: "" },
    profile: "auto", allowNetwork: false, installMode: "none",
    detectedSurfaceCounts: { supported: 0, unsupported: 0, blocked: 0, unknown: 0 },
    supportedDispatchedCounts: { adapters: 0, renderPacks: 0, contextPackets: 0 },
    machineReadable: { citable: false, flags: ["SCAN_INCOMPLETE"], citationStatus: "INCOMPLETE_SCAN", health: { suspect: false, pythonSymbols: 0, callsEdges: null, threshold: 500, reason: input.diagnostic.message } },
    limitations: ["The scan ended before a citable index was completed; partial artifacts remain inspectable."], forbiddenClaimsNotMade: [], generatedAt: now(),
  });
}
function git(repo: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync("git", ["-c", `safe.directory=${slash(repo)}`, "-C", repo, ...args], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
  // Preserve the leading XY status columns in porcelain output. `trim()`
  // silently turned " M src/file.ts" into "M src/file.ts", corrupting the
  // first character of dirty-path identity records after slice(3).
  return { ok: result.status === 0, stdout: String(result.stdout ?? "").trimEnd(), stderr: String(result.stderr ?? "").trim() };
}
function existingRealpath(value: string): string {
  const absolute = path.resolve(value);
  if (!fs.existsSync(absolute) || !fs.statSync(absolute).isDirectory()) throw new Error(`REPOSITORY_NOT_FOUND: ${absolute}`);
  return fs.realpathSync.native(absolute);
}

export function publicStateRoot(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.AKASHA_STATE_ROOT || path.join(os.homedir(), ".akasha"));
}
export function repositoryState(repo: string, env: NodeJS.ProcessEnv = process.env): { repoId: string; root: string } {
  const canonical = existingRealpath(repo);
  const repoId = safeRepoSlug(canonical);
  return { repoId, root: path.join(publicStateRoot(env), "repos", repoId) };
}

const IDENTITY_FILES = [
  "package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb", "tsconfig.json",
  "pyproject.toml", "requirements.txt", "poetry.lock", "uv.lock", "Pipfile", "Pipfile.lock",
  "Cargo.toml", "Cargo.lock", "rust-toolchain", "rust-toolchain.toml",
];

export function captureRepositoryIdentity(repoInput: string): RepositoryIdentity {
  const canonicalRoot = existingRealpath(repoInput);
  const top = git(canonicalRoot, ["rev-parse", "--show-toplevel"]);
  const gitRoot = top.ok ? slash(existingRealpath(top.stdout)) : null;
  const commitResult = git(canonicalRoot, ["rev-parse", "HEAD"]);
  const treeResult = git(canonicalRoot, ["rev-parse", "HEAD^{tree}"]);
  const status = git(canonicalRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const dirtyText = status.ok ? status.stdout : "GIT_STATUS_UNAVAILABLE";
  const relevant = new Set(IDENTITY_FILES.filter((relative) => fs.existsSync(path.join(canonicalRoot, relative))));
  if (status.ok) {
    for (const row of status.stdout.split("\0").filter(Boolean).slice(0, 2_000)) {
      const relative = row.slice(3).split(" -> ").at(-1)?.replaceAll("\\", "/");
      if (relative && !relative.startsWith("../")) relevant.add(relative);
    }
  }
  const relevantFileShas: Record<string, string> = {};
  for (const relative of [...relevant].sort()) {
    const absolute = path.join(canonicalRoot, ...relative.split("/"));
    try { if (fs.statSync(absolute).isFile()) relevantFileShas[relative] = hash(fs.readFileSync(absolute)); } catch { relevantFileShas[relative] = "UNREADABLE_OR_REMOVED"; }
  }
  const base = {
    canonicalRoot: slash(canonicalRoot), gitRoot, commit: commitResult.ok ? commitResult.stdout : null,
    tree: treeResult.ok ? treeResult.stdout : null, dirty: dirtyText.length > 0,
    dirtyFingerprint: hash(dirtyText), relevantFileShas,
  };
  return { ...base, identityHash: hash(JSON.stringify(base)) };
}

function detectPackageManager(repo: string): string | null {
  if (fs.existsSync(path.join(repo, "pnpm-lock.yaml"))) return "pnpm";
  if (fs.existsSync(path.join(repo, "yarn.lock"))) return "yarn";
  if (fs.existsSync(path.join(repo, "bun.lock")) || fs.existsSync(path.join(repo, "bun.lockb"))) return "bun";
  if (fs.existsSync(path.join(repo, "package-lock.json"))) return "npm";
  return fs.existsSync(path.join(repo, "package.json")) ? "npm" : null;
}
function projectFiles(repo: string): string[] {
  const candidates = [...IDENTITY_FILES, "setup.py", "setup.cfg", "tox.ini", "Dockerfile", "docker-compose.yml", "compose.yml"];
  return candidates.filter((relative) => fs.existsSync(path.join(repo, relative)));
}
function languageIds(detection: any): string[] {
  const ids = new Set<string>();
  for (const row of detection?.detections ?? []) {
    if (row.surfaceKind !== "language") continue;
    if (row.name === "Rust") ids.add("rust");
    else if (row.name === "Python") ids.add("python");
    else if (row.name === "TypeScript/JavaScript") ids.add("typescript");
  }
  return [...ids].sort();
}
function op(state: CapabilityState, reason: string | null = null, requirements: string[] = []): OperationCapability { return { state, reason, requirements }; }

function trustState(stateRoot: string): any { return readJson(path.join(stateRoot, "manifest", "trust.v0.json")) ?? {}; }

function rustTrustContext(repo: string, env: NodeJS.ProcessEnv): TrustContext {
  const identity=captureRepositoryIdentity(repo), state=repositoryState(repo,env);
  return {repositoryId:state.repoId,repositoryRoot:identity.canonicalRoot,stateRoot:state.root,
    stateNamespace:publicStateRoot(env),repositoryIdentity:identity.identityHash,
    rustProjectRoot:identity.canonicalRoot,
    analyzerProvenance:{policy:"packaged-rust-profile",provider:"akasha.rust_semantic_provider.v0",
      providerSha256:hash(fs.readFileSync(path.join(path.dirname(operationServiceScript()),"rust_native_semantic_provider_v0.py")))}};
}

export function rustProjectLoadPreflight(repo:string,env:NodeJS.ProcessEnv=process.env) {
  const context=rustTrustContext(repo,env),authorizationState=rustTrustStatus(context);
  let providerInvocations:any[]=[],providerEvidenceState="RECORDED";
  try{providerInvocations=fs.readFileSync(path.join(context.stateRoot,"trust-events","provider-invocations.ndjson"),"utf8").split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line));}
  catch(error:any){providerEvidenceState=error?.code==="ENOENT"?"NO_RECORDS":"UNAVAILABLE";}
  const currentStateProviderInvocations=providerEvidenceState==="UNAVAILABLE"?null:providerInvocations.filter(row=>row.repositoryIdentity===context.repositoryIdentity).length;
  return {authorizationState,projectLoadRequiredForRustPreview:true,projectLoadPerformed:currentStateProviderInvocations===null?null:currentStateProviderInvocations>0,currentStateProviderInvocations,providerEvidenceState,
    nextPermissionAction:authorizationState.status==="CURRENT"?null:"akasha_authorize_rust_project_load"};
}

export function publicAuthorizeRustProjectLoad(repo:string,input:unknown,env:NodeJS.ProcessEnv=process.env) {
  assertRustAuthorizationInput(input);
  const receipt=authorizeExactRustState(input,()=>rustTrustContext(repo,env));
  const state=repositoryState(repo,env);
  writeJson(path.join(state.root,"trust-events",`${receipt.authorizationId}.json`),receipt);
  emitOperationUiEvent({repoPath:repo,repositoryId:state.repoId,type:"OPERATION_PERMISSION_GRANTED",command:"authorize-rust-project-load",payload:receipt,env});
  return receipt;
}

export function authorizeRustProjectLoad(repo: string, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  // Legacy explicit CLI consent entry, never called by preview or execute.
  return publicAuthorizeRustProjectLoad(repo,{expectedRepositoryIdentity:captureRepositoryIdentity(repo).identityHash,consent:true},env);
}

/**
 * Rust setup steps, each independent of the others: trust is proposed whenever it is missing (it gates the
 * semantic call graph even before an analyzer exists), the analyzer step names the pinned toolchain, and a
 * fallback to the default toolchain's analyzer is disclosed with the step that would use the pinned one.
 */
export function rustSetupProposal(input: { trustCurrent: boolean; rustupReady: boolean; analyzer: Pick<ResolvedTool, "status" | "reason" | "fallback"> }): Array<Record<string, unknown>> {
  const steps: Array<Record<string, unknown>> = [];
  const pinnedStep = input.analyzer.fallback?.nextStep ?? "rustup component add rust-analyzer";
  if (input.analyzer.status !== "READY" && input.rustupReady) steps.push({ id: "rust-analyzer", status: "PERMISSION_REQUIRED", reason: "RUST_ANALYZER_BINARY_MISSING", command: pinnedStep, enables: ["rust.rename", "rust.semantic-calls"], mutatesTarget: false });
  if (input.analyzer.status === "READY" && input.analyzer.fallback) steps.push({ id: "rust-analyzer-pinned-toolchain", status: "OPTIONAL", reason: input.analyzer.fallback.code, pinnedToolchain: input.analyzer.fallback.pinnedToolchain, detail: "The repository's pinned toolchain has no rust-analyzer; the default toolchain's analyzer is used instead.", command: pinnedStep, enables: ["rust analysis with the pinned toolchain's analyzer"], mutatesTarget: false });
  if (!input.trustCurrent) steps.push({ id: "rust-project-load", status: "TRUST_REQUIRED", reason: "RUST_PROJECT_LOAD_AUTHORIZATION_REQUIRED", command: "akasha init . --trust-rust-project-load", risk: "Cargo project loading may execute build.rs and procedural macros", enables: ["rust.rename", "rust.semantic-calls"], mutatesTarget: false });
  return steps;
}

export function inspectRepository(repoInput: string, env: NodeJS.ProcessEnv = process.env): Inspection {
  const identity = captureRepositoryIdentity(repoInput);
  const repo = identity.canonicalRoot;
  const state = repositoryState(repo, env);
  fs.mkdirSync(state.root, { recursive: true });
  const resolved = resolveRepoSource(parseRepoSource(repo), {});
  const detection = detectRepoSurfaces(resolved);
  const languages = languageIds(detection);
  const python = resolvePython(env);
  const rustAnalyzer = resolveRustAnalyzer(repo, env);
  const node = resolveExecutable("node", env);
  const gitTool = resolveExecutable("git", env);
  const cargo = resolveExecutable("cargo", env);
  const rustc = resolveExecutable("rustc", env);
  const rustup = resolveExecutable("rustup", env);
  const docker = resolveExecutable("docker", env);
  const packageManager = detectPackageManager(repo);
  const packageManagerTool = packageManager ? resolveExecutable(packageManager, env) : null;
  const tsconfig = fs.existsSync(path.join(repo, "tsconfig.json")) || fs.existsSync(path.join(repo, "tsconfig.base.json"));
  const nodeModules = fs.existsSync(path.join(repo, "node_modules"));
  const localTypeScript = fs.existsSync(path.join(repo, "node_modules", "typescript", "package.json"));
  const trusted = trustState(state.root);
  const serviceReady = python.status === "READY" && gitTool.status === "READY";
  const matrix: CapabilityMatrix = {
    typescript: { rename: op("UNSUPPORTED"), move: op("UNSUPPORTED"), contract: op("UNSUPPORTED"), migrateCalls: op("UNSUPPORTED") },
    python: { rename: op("UNSUPPORTED"), move: op("UNSUPPORTED"), contract: op("UNSUPPORTED"), migrateCalls: op("UNSUPPORTED") },
    rust: { rename: op("UNSUPPORTED"), move: op("UNSUPPORTED"), contract: op("UNSUPPORTED"), migrateCalls: op("UNSUPPORTED") },
  };
  if (languages.includes("python")) {
    for (const key of Object.keys(matrix.python) as Array<keyof typeof matrix.python>) matrix.python[key] = serviceReady ? op("AVAILABLE") : op("BLOCKED", python.reason || "GIT_RUNTIME_MISSING", ["python>=3.10", "git"]);
  }
  if (languages.includes("typescript")) {
    matrix.typescript.move = serviceReady && node.status === "READY" ? op("AVAILABLE") : op("BLOCKED", python.reason || node.reason || "GIT_RUNTIME_MISSING", ["python>=3.10", "node", "git"]);
    matrix.typescript.migrateCalls = matrix.typescript.move;
    const semanticReady = serviceReady && node.status === "READY" && tsconfig && nodeModules && localTypeScript;
    const tsReason = !nodeModules || !localTypeScript ? "TYPESCRIPT_REPOSITORY_DEPENDENCIES_MISSING" : !tsconfig ? "TYPESCRIPT_TSCONFIG_MISSING" : python.reason || node.reason || "GIT_RUNTIME_MISSING";
    matrix.typescript.rename = semanticReady ? op("AVAILABLE") : op(!nodeModules || !localTypeScript ? "PERMISSION_REQUIRED" : "BLOCKED", tsReason, ["repository-local typescript", "usable tsconfig", "repository dependencies"]);
    matrix.typescript.contract = matrix.typescript.rename;
  }
  if (languages.includes("rust")) {
    const sourceReady = serviceReady && cargo.status === "READY" && rustc.status === "READY";
    matrix.rust.move = sourceReady ? op("AVAILABLE") : op("BLOCKED", python.reason || cargo.reason || rustc.reason || "GIT_RUNTIME_MISSING", ["python>=3.10", "cargo", "rustc", "git"]);
    matrix.rust.contract = matrix.rust.move;
    matrix.rust.migrateCalls = matrix.rust.move;
    if (!sourceReady) matrix.rust.rename = op("BLOCKED", matrix.rust.move.reason, ["python>=3.10", "cargo", "rustc", "git", "rust-analyzer", "project-load trust"]);
    else if (rustAnalyzer.status !== "READY") matrix.rust.rename = op(rustup.status === "READY" ? "SETUP_AVAILABLE" : "BLOCKED", "RUST_ANALYZER_BINARY_MISSING", ["rust-analyzer"]);
    else if (rustTrustStatus(rustTrustContext(repo,env)).status !== "CURRENT") matrix.rust.rename = op("TRUST_REQUIRED", "RUST_PROJECT_LOAD_AUTHORIZATION_REQUIRED", ["authorize build.rs and procedural macro project loading"]);
    else matrix.rust.rename = op("AVAILABLE");
  }
  const setupProposal: Array<Record<string, unknown>> = [];
  if (languages.includes("typescript") && [matrix.typescript.rename.state, matrix.typescript.contract.state].includes("PERMISSION_REQUIRED")) setupProposal.push({ id: "typescript-repository-dependencies", status: "PERMISSION_REQUIRED", reason: "TYPESCRIPT_REPOSITORY_DEPENDENCIES_MISSING", packageManager, enables: ["typescript.rename", "typescript.contract"], mutatesTarget: true });
  if (languages.includes("rust")) setupProposal.push(...rustSetupProposal({ trustCurrent: rustTrustStatus(rustTrustContext(repo,env)).status === "CURRENT", rustupReady: rustup.status === "READY", analyzer: rustAnalyzer }));
  const optionalEnrichment = [{ id: "docker-semantic-enrichment", status: docker.status === "READY" ? "OPTIONAL" : "BLOCKED", reason: docker.status === "READY" ? null : "DOCKER_RUNTIME_MISSING", affectsCore4: false }];
  const inspection: Inspection = {
    schemaVersion: "akasha.public_inspection.v0", repoId: state.repoId, stateRoot: slash(state.root), identity,
    languages, projectFiles: projectFiles(repo), packageManager,
    tools: { python, node, git: gitTool, cargo, rustc, rustup, rustAnalyzer, docker, ...(packageManagerTool ? { packageManager: packageManagerTool } : {}) },
    capabilities: matrix, setupProposal, optionalEnrichment,
  };
  writeJson(path.join(state.root, "manifest", "repository.v0.json"), { ...inspection, capturedAt: now() });
  return inspection;
}

function currentIndexPath(stateRoot: string): string { return path.join(stateRoot, "index", "current.json"); }
function normalizeScope(scope?: Partial<PublicScope>): PublicScope {
  const kind = scope?.kind ?? "REPOSITORY";
  const paths = Array.isArray(scope?.paths) ? scope!.paths!.map((value) => value.replaceAll("\\", "/")) : [];
  if (kind !== "REPOSITORY" && paths.length === 0) throw new Error(`SCAN_SCOPE_PATHS_REQUIRED: ${kind}`);
  return { kind, paths } as PublicScope;
}
function scanEntrypoint(): { command: string; args: string[] } {
  const bundled = pkgRuntime.bundleFor("scripts/run-akasha-repo-scan-v0.ts");
  if (bundled) return { command: process.execPath, args: [bundled] };
  const sourceRoot = path.resolve(__dirname, "..");
  const loader = pathToFileURL(path.join(sourceRoot, "node_modules", "tsx", "dist", "loader.mjs")).href;
  return { command: process.execPath, args: ["--import", loader, path.join(sourceRoot, "scripts", "run-akasha-repo-scan-v0.ts")] };
}

export function publicScan(input: { repo: string; scope?: Partial<PublicScope>; profile?: "BASE" | "SEMANTIC" | "DEEP"; force?: boolean; env?: NodeJS.ProcessEnv; timeoutMs?: number; analyzerMode?: AnalyzerMode; installPolicy?: InstallPolicy }): PublicIndex {
  const env = input.env ?? process.env;
  const inspection = inspectRepository(input.repo, env);
  const state = repositoryState(input.repo, env);
  const scope = normalizeScope(input.scope);
  const profile = input.profile ?? "SEMANTIC";
  const existing = readJson(currentIndexPath(state.root)) as PublicIndex | null;
  // Only a usable index is reused: a refused, failed or timed-out attempt is retried (with the caller's new limits).
  if (!input.force && indexUsable(existing?.status) && existing?.repositoryIdentity?.identityHash === inspection.identity.identityHash && fs.existsSync(path.join(existing.runRoot, "repo-scan-manifest.v0.json"))) {
    const readinessState: PublicIndex["readinessState"] = existing.readinessState
      ?? publicIndexState({ repositoryStatus: (existing.repositoryStatus ?? (existing.status === "READY" ? "READY" : existing.status === "INCOMPLETE" ? "INCOMPLETE" : "FAILED")) as RepositoryTerminalState, usableSubstrate: existing.status !== "FAILED", usableWorktree: false, dirty: inspection.identity.dirty }).readinessState;
    return { ...existing, readinessState, reused: true };
  }
  const indexId = `IDX-${hash(JSON.stringify([inspection.identity.identityHash, scope, profile])).slice(0, 24)}`;
  const runRoot = path.join(state.root, "index", "runs", indexId);
  fs.mkdirSync(runRoot, { recursive: true });
  const executable = scanEntrypoint();
  const python = inspection.tools.python;
  const execution = buildScanExecutionProfile({ akashaRoot: path.resolve(__dirname, ".."), sourceRepo: inspection.identity.canonicalRoot, packaged: pkgRuntime.packaged(), networkPermission: profile === "DEEP", env });
  const trust = trustState(state.root);
  const trustStateValue: ProjectTrust = rustTrustStatus(rustTrustContext(input.repo,env)).status === "CURRENT" ? "TRUSTED" : "TRUST_REQUIRED";
  const rustProfile = resolvePackagedRustProfile({
    rustPresent: inspection.languages.includes("rust"), requestedMode: input.analyzerMode ?? "AUTO",
    installPolicy: input.installPolicy ?? "NEVER", trustState: trustStateValue,
    rustAnalyzer: inspection.tools.rustAnalyzer, cargo: inspection.tools.cargo, rustc: inspection.tools.rustc,
  });
  const census = takeEvidenceCensus(inspection.identity.canonicalRoot);
  const freeBytesUnder = (dir: string): number | null => { try { const disk = fs.statfsSync(dir); return Number(disk.bavail) * Number(disk.bsize); } catch { return null; } };
  // Room for a syntax scan but not for semantic Python: scan Python in syntax mode and say why (a typed lane).
  const pythonSemanticFallback = pythonSemanticDiskShortfall({ sourceBytes: census.sourceBytes, pythonBytes: census.sourceBytesByLanguage.python, freeBytes: freeBytesUnder(state.root) });
  // Without install permission no child may let rustup download a pinned toolchain (cargo metadata inside
  // rust-analyzer would otherwise do it); a missing toolchain becomes a typed lane blocker instead.
  const scanEnv = { ...execution.env, ...(rustProfile.installPolicy === "ALLOWED" ? {} : { RUSTUP_AUTO_INSTALL: "0" }), AKASHA_EXTERNAL_STATE_ROOT: publicStateRoot(env), ...(pythonSemanticFallback ? { AKASHA_PYTHON_SEMANTIC_FALLBACK: pythonSemanticFallback } : {}), AKASHA_RUST_REQUESTED_MODE: rustProfile.requestedMode, AKASHA_RUST_EFFECTIVE_MODE: rustProfile.effectiveMode, AKASHA_RUST_TRUST_STATE: rustProfile.trustState, AKASHA_INSTALL_POLICY: rustProfile.installPolicy, AKASHA_RUST_FALLBACK_REASON: rustProfile.fallbackReason ?? "", AKASHA_RUST_FALLBACK_REASONS: rustProfile.fallbackReasons.join(","),
    // The lanes this scan is asked for; the scan's expectation check reports any that never ran.
    AKASHA_REQUESTED_LANES: inspection.languages.map((language) => `${language}:semantic`).join(","), ...(pkgRuntime.distDir() ? { AKASHA_DIST_DIR: pkgRuntime.distDir()! } : {}), ...(python.path ? { AKASHA_PYTHON_PATH: python.path } : {}), ...(inspection.tools.rustAnalyzer.path ? { AKASHA_RUST_ANALYZER_PATH: inspection.tools.rustAnalyzer.path } : {}) };
  const args = [...executable.args, "--repo", inspection.identity.canonicalRoot, "--out", runRoot, "--profile", "auto", "--python-scan-mode", pythonSemanticFallback ? "ast" : "semantic", "--rust-scan-mode", rustProfile.downstreamMode, "--no-install", "--no-ui-autoboot", "--agent-mode"];
  const startedAt = now();
  const lifecycle: ScanLifecycleRecord = {
    schemaVersion: "akasha.scan_run.v1", runId: indexId, repoId: state.repoId, repositoryIdentity: inspection.identity,
    requestedScope: scope, requestedProfile: profile, requestedLanes: inspection.languages.map((language) => `${language}:semantic`),
    state: "RUNNING", currentStage: "source_discovery", completedStages: [], incompleteStages: [], lastActiveStage: "source_discovery",
    diagnostics: [], partialArtifactLocations: [], indexId: null, renderability: false, startedAt, heartbeatAt: startedAt, endedAt: null,
    ownerPid: process.pid, runRoot: slash(runRoot),
  };
  writeScanRun(state.root, lifecycle);
  const timeoutMs = Math.max(1_000, input.timeoutMs ?? DEFAULT_SCAN_DEADLINE_MS);
  const scanEntry = executable.args.at(-1) ?? executable.command;
  // A previous run's terminal files are never read as this run's.
  for (const stale of ["repo-scan-manifest.v0.json", STAGE_OVERRUN_FILE]) fs.rmSync(path.join(runRoot, stale), { force: true });
  // Boot preflight: refuse what cannot finish (old Node, a missing runtime the only language needs, a repository
  // too large for the deadline) before the scan child spends any minutes. The census is one git ls-files.
  const preflight = bootPreflight({ nodeVersion: process.versions.node, sourceFiles: census.sourceFiles, trackedFiles: census.trackedFiles, deadlineMs: timeoutMs, python: inspection.tools.python, cargo: inspection.tools.cargo, rustc: inspection.tools.rustc, sourceBytes: census.sourceBytes, freeBytes: freeBytesUnder(state.root), stateRoot: slash(state.root) });
  const preflightDiagnostics: TerminalDiagnostic[] = preflight.diagnostics.map((row) => ({ code: row.code, message: row.message, phase: "preflight", nextStep: row.nextStep, evidence: row.evidence }));
  let result: ReturnType<typeof spawnSync> | null = null;
  if (preflight.verdict === "REFUSE") {
    writePublicTerminalManifest({ runRoot, inspection, state: "FAILED", diagnostic: preflightDiagnostics[0]!, diagnostics: preflightDiagnostics, scanEntry });
  } else {
    result = spawnSync(executable.command, args, { cwd: execution.childCwd, env: scanEnv, encoding: "utf8", windowsHide: true, maxBuffer: 128 * 1024 * 1024, timeout: timeoutMs });
    fs.mkdirSync(path.join(state.root, "index", "logs"), { recursive: true });
    fs.writeFileSync(path.join(state.root, "index", "logs", `${indexId}.stdout.log`), String(result.stdout ?? ""));
    fs.writeFileSync(path.join(state.root, "index", "logs", `${indexId}.stderr.log`), String(result.stderr ?? ""));
  }
  let manifest = readJson(path.join(runRoot, "repo-scan-manifest.v0.json"));
  const overrun = result ? readJson(path.join(runRoot, STAGE_OVERRUN_FILE)) : null;
  const timedOut = Boolean(result?.error && (result.error as any).code === "ETIMEDOUT");
  if (overrun?.code === "SCAN_STAGE_OVER_BUDGET") {
    const row = stageOverrunDiagnostic({ phase: String(overrun.phase), elapsedMs: Number(overrun.elapsedMs), budgetMs: Number(overrun.budgetMs) });
    writePublicTerminalManifest({ runRoot, inspection, state: "TIMED_OUT", diagnostic: { ...row, phase: String(overrun.phase) }, scanEntry });
    manifest = readJson(path.join(runRoot, "repo-scan-manifest.v0.json"));
  } else if (timedOut) {
    const phase = phaseState(runRoot).current;
    writePublicTerminalManifest({ runRoot, inspection, state: "TIMED_OUT", diagnostic: { ...scanTimedOutDiagnostic({ timeoutMs, phase }), phase }, scanEntry });
    manifest = readJson(path.join(runRoot, "repo-scan-manifest.v0.json"));
  } else if (result && !manifest) {
    const stderrLog = slash(path.join(state.root, "index", "logs", `${indexId}.stderr.log`));
    writePublicTerminalManifest({ runRoot, inspection, state: "FAILED", diagnostic: { code: "SCAN_PROCESS_FAILED", message: `The scan process exited ${result.status ?? result.signal} without a terminal manifest.`, phase: phaseState(runRoot).current, nextStep: `Read ${stderrLog}, then akasha rescan .`, evidence: { exitCode: result.status, signal: result.signal, stderrTail: String(result.stderr ?? "").slice(-2_000) } }, scanEntry });
    manifest = readJson(path.join(runRoot, "repo-scan-manifest.v0.json"));
  }
  // A dirty worktree cannot be Git-pinned/citable, but UNPINNED_SOURCE alone
  // does not make an otherwise usable index incomplete.  Preserve genuinely
  // incomplete diagnostic states; promote only this explicit worktree case.
  const usableWorktree = inspection.identity.dirty
    && manifest?.usableSubstrate === true
    && manifest?.verdict === "UNPINNED_SOURCE"
    && manifest?.renderPackProduced === true
    && Array.isArray(manifest?.diagnostics)
    && manifest.diagnostics.every((row: any) => row?.code === "SCAN_NOT_CITABLE" && String(row?.message ?? "").includes("UNPINNED_SOURCE"));
  const repositoryStatus = String(manifest?.terminalState ?? (manifest?.completionTier === "complete" ? "READY" : "INCOMPLETE")) as RepositoryTerminalState;
  const { status, readinessState } = publicIndexState({ repositoryStatus, usableSubstrate: manifest?.usableSubstrate === true, usableWorktree, dirty: inspection.identity.dirty });
  const index: PublicIndex = {
    schemaVersion: "akasha.public_index.v0", indexId, repoId: state.repoId, repositoryIdentity: inspection.identity, scope, profile,
    runRoot: slash(runRoot), status, readinessState, reused: false, createdAt: startedAt, languages: inspection.languages,
    analyzerStatus: Object.fromEntries(Object.entries(inspection.tools).map(([key, value]) => [key, { status: value.status, version: value.version, provenance: value.provenance, reason: value.reason, ...(value.fallback ? { fallback: value.fallback } : {}) }])),
    // Preflight findings that did not refuse the boot (a missing runtime beside a mappable language) are kept.
    operationCapabilities: inspection.capabilities, diagnostics: [...(manifest?.diagnostics ?? []), ...(preflight.verdict === "REFUSE" ? [] : preflightDiagnostics.filter((row) => !(manifest?.diagnostics ?? []).some((other: any) => other?.code === row.code)))],
    repositoryStatus, runId: indexId,
  };
  writeJson(currentIndexPath(state.root), index);
  const phases = phaseState(runRoot);
  writeScanRun(state.root, { ...lifecycle, state: repositoryStatus, currentStage: phases.current, lastActiveStage: phases.current, completedStages: phases.completed, incompleteStages: repositoryStatus === "READY" ? [] : [phases.current], diagnostics: index.diagnostics, partialArtifactLocations: manifest?.usableSubstrate ? [slash(runRoot)] : [], indexId, renderability: Boolean(manifest?.renderPackProduced), heartbeatAt: now(), endedAt: now() });
  return index;
}

export function publicStatus(repo: string, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const inspection = inspectRepository(repo, env);
  const state = repositoryState(repo, env);
  let scanRun = readJson(path.join(state.root, "scans", "current.json")) as ScanLifecycleRecord | null;
  if (scanRun?.state === "RUNNING") {
    const phase = phaseState(scanRun.runRoot);
    if (!processAlive(scanRun.ownerPid)) {
      const diagnostic = { code: "SCAN_INTERRUPTED", message: "The recorded scan owner is no longer running.", phase: phase.current, nextStep: "akasha rescan ." };
      writePublicTerminalManifest({ runRoot: scanRun.runRoot, inspection, state: "FAILED_INTERRUPTED", diagnostic, scanEntry: scanEntrypoint().args.at(-1) ?? scanEntrypoint().command });
      scanRun = { ...scanRun, state: "FAILED_INTERRUPTED", currentStage: phase.current, lastActiveStage: phase.current, completedStages: phase.completed, incompleteStages: [phase.current], diagnostics: [diagnostic], partialArtifactLocations: [scanRun.runRoot], heartbeatAt: now(), endedAt: now() };
      writeScanRun(state.root, scanRun);
    } else scanRun = { ...scanRun, currentStage: phase.current, lastActiveStage: phase.current, completedStages: phase.completed, heartbeatAt: now() };
  }
  const index = readJson(currentIndexPath(state.root)) as PublicIndex | null;
  const fresh = Boolean(index && index.repositoryIdentity?.identityHash === inspection.identity.identityHash);
  return { schemaVersion: "akasha.public_status.v0", repoId: state.repoId, repositoryIdentity: inspection.identity, scanRun, index: index ? { ...index, fresh, status: fresh ? index.status : "STALE" } : null,
    // Same source as the render JSON and the UI header: the compiled render-pack manifest section rowCounts.
    mapCounts: index?.runRoot ? renderCountsFromManifest(index.runRoot) : null,
    // What the scan expected from the repository's tracked files against what it produced.
    expectations: index?.runRoot ? readScanExpectations(index.runRoot) : null, operationCapabilities: inspection.capabilities, setupProposal: inspection.setupProposal, optionalEnrichment: inspection.optionalEnrichment, rustTrust:rustProjectLoadPreflight(repo,env) };
}

/** The run's scan expectations; null when the run recorded none (an older or interrupted scan). */
export function readScanExpectations(runRoot: string): ScanExpectations | null {
  const value = readJson(path.join(runRoot, SCAN_EXPECTATIONS_FILE));
  return value?.schemaVersion === "akasha.scan_expectations.v1" ? value as ScanExpectations : null;
}

/** The current index's map facts for `akasha doctor`: state, counts and expectations, without re-inspecting tools. */
export function doctorMapSection(repo: string, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  let state: { repoId: string; root: string };
  try { state = repositoryState(repo, env); } catch (cause) { return { indexId: null, reason: "REPOSITORY_NOT_FOUND", detail: cause instanceof Error ? cause.message : String(cause), nextStep: null }; }
  const index = readJson(currentIndexPath(state.root)) as PublicIndex | null;
  if (!index?.runRoot) return { repoId: state.repoId, indexId: null, reason: "INDEX_NOT_FOUND", nextStep: "akasha init ." };
  const expectations = readScanExpectations(index.runRoot);
  return {
    repoId: state.repoId, indexId: index.indexId, status: index.status, repositoryStatus: index.repositoryStatus ?? null, runRoot: index.runRoot,
    mapCounts: renderCountsFromManifest(index.runRoot), expectations,
    diagnosticCodes: (Array.isArray(index.diagnostics) ? index.diagnostics : []).map((row: any) => row?.code).filter(Boolean),
    line: expectationsLine(expectations),
  };
}

/** status exits with its index's terminal exit code; no index or a stale one is not ready (2). */
export type UnderstandQuery = { kind: "brief" } | { kind: "card"; ref: string } | { kind: "path"; from: string; to: string } | { kind: "reach"; target: string } | { kind: "ask"; question: string; budget?: number } | { kind: "explore"; question: string } | { kind: "journeys"; from?: string | null; entryKind?: string | null; tier?: string | null; all?: boolean; page?: number | null };

/** brief / card / path / reach: read the understanding the scan stored for the current index; never scans. */
export function publicUnderstand(repo: string, query: UnderstandQuery, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const state = repositoryState(repo, env);
  const index = readJson(currentIndexPath(state.root)) as PublicIndex | null;
  if (!index?.runRoot) return { status: "INDEX_REQUIRED", code: "INDEX_REQUIRED", nextStep: "akasha init ." };
  const store = path.join(index.runRoot, "understand", "v1", "cards.json");
  if (!fs.existsSync(store)) return { status: "UNDERSTAND_NOT_BUILT", code: "UNDERSTAND_NOT_BUILT", indexId: index.indexId, nextStep: "akasha rescan . (this index predates the understanding layer)" };
  const cards = readJson(store) as UnderstandIndex;
  const base = { schemaVersion: "akasha.public_understand.v1", indexId: index.indexId, grouping: cards.grouping };
  if (query.kind === "journeys") {
    if (query.entryKind && !["declared", "handoff", "test"].includes(query.entryKind)) return { ...base, status: "INVALID_INPUT", code: "JOURNEYS_KIND_INVALID", nextStep: "--kind declared | handoff | test" };
    if (query.tier && !["declared", "resolved", "by_import", "attribute_unresolved"].includes(query.tier)) return { ...base, status: "INVALID_INPUT", code: "JOURNEYS_TIER_INVALID", nextStep: "--tier declared | resolved | by_import | attribute_unresolved" };
    const stored = readJourneys(index.runRoot);
    if (!stored) return { ...base, status: "UNDERSTAND_NOT_BUILT", code: "JOURNEYS_NOT_BUILT", nextStep: "akasha rescan . (this index predates journeys)" };
    const response = journeysResponse(stored, { from: query.from ?? null, kind: query.entryKind ?? null, tier: query.tier ?? null, all: Boolean(query.all), page: query.page ?? null });
    return { ...base, ...response, journeys: true };
  }
  if (query.kind === "brief") return { ...base, status: "READY", card: cards.repo, groups: cards.groups.map((g) => ({ id: g.id, what: g.what, tokens: g.tokens })) };
  if (query.kind === "explore") {
    const root = index.repositoryIdentity?.canonicalRoot ?? repo;
    return { ...base, status: "READY", explore: explore(readFunctionTable(index.runRoot, root), root, query.question) };
  }
  const graph = readStoredGraph(index.runRoot);
  if (query.kind === "card") {
    const group = cards.groups.find((g) => g.id === query.ref);
    if (group) return { ...base, status: "READY", card: group };
    const files = resolveRef(graph, query.ref);
    if (files.length === 1) return { ...base, status: "READY", card: fileCard(graph, files[0]!) };
    return { ...base, status: files.length ? "AMBIGUOUS" : "NOT_FOUND", code: files.length ? "UNDERSTAND_REF_AMBIGUOUS" : "UNDERSTAND_REF_NOT_FOUND", candidates: files.slice(0, 20), total: files.length };
  }
  if (query.kind === "path") return { ...base, status: "READY", path: shortestPath(graph, query.from, query.to) };
  if (query.kind === "ask") return { ...base, status: "READY", ask: ask(graph, index.repositoryIdentity?.canonicalRoot ?? repo, query.question, query.budget) };
  return { ...base, status: "READY", reach: reach(graph, query.target) };
}

function printUnderstand(result: any): void {
  if (result.journeys) {
    const s = result.summary;
    for (const n of result.notices) console.log(`${n.language}: ${n.reason}${n.detail ? ` (${n.detail})` : ""}.`);
    if (result.status !== "READY") { console.log(`No journeys: ${result.reason}.`); return; }
    console.log(`${s.total} journey(s). ${s.wording}${s.hiddenTests ? ` ${s.hiddenTests} from tests hidden (--kind test).` : ""}${s.hiddenByImport ? ` ${s.hiddenByImport} by import, not resolved, hidden (--tier by_import).` : ""}`);
    console.log(`by receiving package: ${Object.entries(s.byReceivingPackage).map(([k, v]: any) => `${k} ${v.entries} (${v.write} write, ${v.stop} stop)`).join("; ")}`);
    console.log(`by ending: ${Object.entries(s.byEnding).map(([k, v]) => `${k} ${v}`).join("; ")}`);
    for (const [lang, n] of Object.entries(s.nestedHandoffs) as any) if (n.total) console.log(`${lang}: ${n.total} functions handed over inside another function are followed as links, not entries; ${n.holderUnreachable} sit in functions no entry reaches.`);
    console.log("");
    for (const item of result.items) console.log(`${journeyText(item)}\n`);
    if (s.page?.next) console.log(`page ${s.page.page} of ${s.page.pages}: --page ${s.page.next} for more, --all for every journey.`);
    return;
  }
  if (result.explore) { console.log(result.explore.text); return; }
  if (result.ask) { console.log(result.ask.text); console.log(`(${result.ask.tokens} / ${result.ask.budget} tokens)`); return; }
  if (result.card) { console.log(result.card.text); if (result.groups) console.log(`\ngroups: ${result.groups.map((g: any) => g.id).join(", ")} (akasha card <group>)`); return; }
  if (result.path) {
    const p = result.path;
    if (p.direction === "none") { console.log(`No path between ${p.from} and ${p.to} in calls, imports or shared data.`); return; }
    console.log(`${p.from} ${p.direction === "forward" ? "→" : "←"} ${p.to}: ${p.hops.length} hop(s), ${p.weakHops} weak`);
    for (const h of p.hops) console.log(`  ${h.from} → ${h.to}  ${h.kind} ×${h.count} [${h.tier}]${h.weak ? "  weak" : ""}`);
    return;
  }
  if (result.reach) {
    const r = result.reach;
    console.log(`A change to ${r.target} reaches ${r.files.length} file(s): ${Object.entries(r.groups).map(([g, n]) => `${g} ${n}`).join(", ") || "none"}`);
    for (const f of r.files.slice(0, 40)) console.log(`  ${f.path}  depth ${f.depth} [${f.tier}; ${f.via}]`);
    if (r.files.length > 40) console.log(`  … ${r.files.length - 40} more (--json for all)`);
    console.log(`Unknown boundary: ${r.unresolvedTotal} unresolved call(s) in ${r.boundary.length} file(s) can hide more dependents.`);
    return;
  }
  console.log(`${result.code ?? result.status}${result.nextStep ? ` — next: ${result.nextStep}` : ""}${result.candidates ? `: ${result.candidates.join(", ")}` : ""}`);
}

export function publicStatusExitCode(status: any): number {
  const index = status?.index;
  if (!index || index.status === "STALE") return 2;
  return terminalExitCode(String(index.repositoryStatus ?? index.status ?? "FAILED") as RepositoryTerminalState);
}

/** `akasha status` in one line: index state, map counts and expectations. */
export function publicStatusLine(status: any): string {
  const index = status?.index;
  if (!index) return `Akasha status: ${status?.repoId ?? "repository"} has no index — next: akasha init .`;
  const counts = status.mapCounts;
  const map = counts ? ` · map ${Number(counts.fileTiles ?? 0)} tiles, ${Number(counts.callsEdges ?? 0)} call rows, ${Number(counts.dataStars ?? 0)} data, ${Number(counts.dataRays ?? 0)} rays` : " · no render pack";
  const running = status.scanRun?.state === "RUNNING" ? ` · scan running (${status.scanRun.currentStage})` : "";
  const stale = index.status === "STALE" ? " — next: akasha rescan ." : "";
  return `Akasha status: ${index.indexId} ${index.repositoryStatus ?? index.status}${index.status === "STALE" ? " (STALE)" : ""}${map} · ${expectationsLine(status.expectations)}${running}${stale}`;
}

export function publicCancelScan(repo: string, runId?: string, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const state = repositoryState(repo, env);
  const inspection = inspectRepository(repo, env);
  const record = readJson(runId ? scanRunPath(state.root, runId) : path.join(state.root, "scans", "current.json")) as ScanLifecycleRecord | null;
  if (!record) throw new Error("SCAN_RUN_NOT_FOUND");
  if (record.state !== "RUNNING") return { schemaVersion: "akasha.scan_cancel.v1", status: "ALREADY_TERMINAL", run: record };
  const phase = phaseState(record.runRoot);
  const diagnostic = { code: "SCAN_CANCELLED", message: "Cancellation requested through the public scan lifecycle API.", phase: phase.current, nextStep: "akasha rescan ." };
  writePublicTerminalManifest({ runRoot: record.runRoot, inspection, state: "CANCELLED", diagnostic, scanEntry: scanEntrypoint().args.at(-1) ?? scanEntrypoint().command });
  const cancelled: ScanLifecycleRecord = { ...record, state: "CANCELLED", currentStage: phase.current, lastActiveStage: phase.current, completedStages: phase.completed, incompleteStages: [phase.current], diagnostics: [diagnostic], partialArtifactLocations: [record.runRoot], heartbeatAt: now(), endedAt: now() };
  writeScanRun(state.root, cancelled);
  if (record.ownerPid !== process.pid && processAlive(record.ownerPid)) {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(record.ownerPid), "/T", "/F"], { encoding: "utf8", windowsHide: true });
    else { try { process.kill(record.ownerPid, "SIGTERM"); } catch { /* terminal state already stamped */ } }
  }
  return { schemaVersion: "akasha.scan_cancel.v1", status: "CANCELLED", run: cancelled };
}

export function publicInit(input: { repo: string; inspectOnly?: boolean; scope?: Partial<PublicScope>; profile?: "BASE" | "SEMANTIC" | "DEEP"; force?: boolean; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Record<string, unknown> {
  const before = captureRepositoryIdentity(input.repo);
  const inspection = inspectRepository(input.repo, input.env);
  const index = input.inspectOnly ? null : publicScan({ repo: input.repo, scope: input.scope, profile: input.profile, force: input.force, env: input.env, ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}) });
  const customOperations = publicOperation({ repo: input.repo, command: "list-custom", env: input.env });
  const after = captureRepositoryIdentity(input.repo);
  if (before.identityHash !== after.identityHash) throw new Error("TARGET_REPOSITORY_MUTATED_DURING_INIT");
  return { schemaVersion: "akasha.public_init.v0", status: index ? index.readinessState : "INSPECTED", zeroTargetWrites: true, inspection, index, customOperations };
}

function operationServiceScript(): string {
  const dist = pkgRuntime.distDir();
  const candidate = dist ? path.join(dist, "core4", "akasha_operation_service_v0.py") : path.join(path.resolve(__dirname, ".."), "scripts", "akasha_operation_service_v0.py");
  if (!fs.existsSync(candidate)) throw new Error(`PACKAGED_OPERATION_SERVICE_MISSING: ${candidate}`);
  return candidate;
}
function demoBackendScript(): string {
  const dist = pkgRuntime.distDir();
  const candidate = dist ? path.join(dist, "core4", "akasha_demo_backend_v1.py") : path.join(path.resolve(__dirname, ".."), "scripts", "akasha_demo_backend_v1.py");
  if (!fs.existsSync(candidate)) throw new Error(`PACKAGED_DEMO_BACKEND_MISSING: ${candidate}`);
  return candidate;
}
function demoTemplateRoot(): string {
  const dist = pkgRuntime.distDir();
  const root = dist ? path.resolve(dist, "..") : path.resolve(__dirname, "..");
  const candidate = path.join(root, "examples", "akasha-v1-demo");
  if (!fs.existsSync(path.join(candidate, "demo-manifest.json"))) throw new Error(`PACKAGED_DEMO_TEMPLATE_MISSING: ${candidate}`);
  return candidate;
}
// Pass the probed binary to Python, including on standalone installs without
// rustup. A fallback for an unavailable project pin is scan-only.
function rustOperationEnv(tool: ResolvedTool): NodeJS.ProcessEnv {
  return tool.status === "READY" && tool.path && !tool.fallback ? { AKASHA_RUST_ANALYZER: tool.path } : {};
}
function operationInput(stateRoot: string, payload: unknown): string {
  const file = path.join(stateRoot, "sessions", "inputs", `${Date.now()}-${process.pid}.json`);
  writeJson(file, payload);
  return file;
}
function acquireExecutionLock(stateRoot: string, repo: string): () => void {
  const file = path.join(stateRoot, "sessions", "execution.lock");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let descriptor: number;
  try { descriptor = fs.openSync(file, "wx"); }
  catch (cause: any) { if (cause?.code === "EEXIST") throw new Error("REPOSITORY_EXECUTION_LOCKED"); throw cause; }
  fs.writeFileSync(descriptor, `${JSON.stringify({ pid: process.pid, repo: slash(repo), acquiredAt: now() })}\n`);
  return () => { try { fs.closeSync(descriptor); } catch { /* closed */ } try { fs.rmSync(file, { force: true }); } catch { /* surfaced by next execute */ } };
}

export type PublicOperationCommand = "authorize-rust-project-load" | "capabilities" | "preview" | "execute" | "verify" | "preview-patch" | "execute-patch" | "verify-patch" | "list-custom" | "get-custom" | "validate-custom" | "preview-custom" | "save-custom" | "execute-custom" | "verify-custom" | "delete-custom" | "list-plan-candidates" | "explain-plan-candidate" | "resolve-target";
export function publicOperation(input: { repo: string; command: PublicOperationCommand; payload?: any; id?: string; refresh?: boolean; confirm?: string; env?: NodeJS.ProcessEnv }): any {
  // Wrong-kind lookups cannot inspect/spawn or enter any UI lifecycle.
  assertOperationIdentifier(input.command, input.id);
  // A confirmation names UNKNOWN candidates of one plan; the service checks each id against the frozen plan.
  if (input.confirm !== undefined && (input.command !== "execute" || !/^[A-Za-z0-9][A-Za-z0-9_.:,-]{0,8191}$/.test(input.confirm)))
    throw new PublicIntentRefusal("CONFIRM_INPUT_INVALID", "Pass --confirm <candidateId>[:keep][,...] to akasha execute.");
  const confirmArgs = input.confirm !== undefined ? ["--confirm", input.confirm] : [];
  const publicIntent = input.command === "preview";
  const publicPatch = input.command === "preview-patch";
  // Reject injected engine authority before inspection, lifecycle events or spawn.
  if (publicIntent) assertPublicSchema(PUBLIC_OPERATION_INTENT_SCHEMA, input.payload);
  if (publicPatch) assertPublicSchema(PUBLIC_PATCH_INTENT_SCHEMA, input.payload);
  if (input.command === "capabilities") assertPublicSchema(PUBLIC_CAPABILITIES_SCHEMA,input.payload??{});
  if (input.command === "preview-custom" && input.payload && Object.hasOwn(input.payload, "resolvedTargets"))
    throw new PublicIntentRefusal("PUBLIC_INTENT_FORBIDDEN_AUTHORITY", "resolvedTargets is server-owned.");
  if (["preview-custom","validate-custom","save-custom"].includes(input.command) && input.payload?.definition)
    assertPublicCustomDefinition(input.payload.definition);
  const inlineCustomValues = input.command === "preview-custom" && input.payload?.definition
    ? bindPublicCustomParameters(input.payload.definition, input.payload.parameterValues ?? {}) : undefined;
  const inlineCustomIntents = inlineCustomValues
    ? instantiatePublicCustomIntents(input.payload.definition, inlineCustomValues) : undefined;
  const env = input.env ?? process.env;
  if(input.command==="authorize-rust-project-load")return publicAuthorizeRustProjectLoad(input.repo,input.payload,env);
  if (input.command === "resolve-target") {
    assertPublicSchema(PUBLIC_TARGET_RESOLVE_SCHEMA, input.payload);
    const binding = repositoryState(input.repo, env), index = readJson(currentIndexPath(binding.root));
    if (input.payload?.useSelection) throw new Error("CHAT_CONTEXT_UNAVAILABLE_IN_NATIVE_MCP: supply a typed target or explicit selection");
    if (input.payload?.selection?.kind === "other") return { status: "TARGET_NOT_STRUCTURALLY_ACTIONABLE", reason: "SELECTION_KIND_UNSUPPORTED", choices: [], shown: 0, total: 0 };
    return resolvePublicTarget({ repo: input.repo, repositoryId: binding.repoId, stateRoot: binding.root, indexId: index?.indexId ?? null, runRoot: index?.runRoot ?? null }, input.payload);
  }
  const evidenceRead = input.command === "list-plan-candidates" || input.command === "explain-plan-candidate";
  const receiptRead = input.command === "verify" || input.command === "verify-patch" || input.command === "verify-custom";
  if (evidenceRead) assertPublicSchema(input.command === "list-plan-candidates" ? PUBLIC_PLAN_CANDIDATE_LIST_SCHEMA : PUBLIC_PLAN_CANDIDATE_EXPLAIN_SCHEMA, input.payload);
  const inspection = inspectRepository(input.repo, env);
  const state = repositoryState(input.repo, env);
  const currentIndex = readJson(currentIndexPath(state.root));
  let terminalEmitted = false;
  const requestId = env.AKASHA_UI_REQUEST_ID || randomUUID();
  if(!/^[A-Za-z0-9_-]{1,128}$/.test(requestId))throw new PublicIntentRefusal("PUBLIC_REQUEST_ID_INVALID","Request identity must be a bounded opaque identifier.");
  const emit = (type: OperationUiEventType, payload?: unknown): void => {
    if (evidenceRead || receiptRead) return; // Reads never change a plan card, including refusals.
    const value: any = payload && typeof payload === "object" ? payload : {};
    emitOperationUiEvent({
      repoPath: inspection.identity.canonicalRoot,
      repositoryId: inspection.repoId,
      indexId: currentIndex?.indexId ?? null,
      type,
      command: input.command,
      payload: payload ?? null,
      planId: value.planId ?? (input.command === "execute" ? input.id : null) ?? null,
      patchPlanId: value.patchPlanId ?? (input.command === "execute-patch" || input.command === "execute-custom" ? input.id : null) ?? null,
      receiptId: value.receiptId ?? (receiptRead ? input.id : null) ?? null,
      threadId: env.AKASHA_UI_THREAD_ID ?? null,
      requestId,
      env,
    });
    if (["OPERATION_PREVIEW", "OPERATION_NO_OP", "OPERATION_REFUSED", "OPERATION_FAILED", "OPERATION_VERIFIED", "OPERATION_ROLLED_BACK"].includes(type)) terminalEmitted = true;
  };
  if (input.command === "capabilities") {
    const capabilities: Record<string,any> = { schemaVersion: "akasha.public_capabilities.v0", repoId: inspection.repoId, matrix: inspection.capabilities, setupProposal: inspection.setupProposal, rustTrust:rustProjectLoadPreflight(input.repo,env) };
    if(input.payload?.target){
      const resolved=resolvePublicTarget({repo:input.repo,repositoryId:state.repoId,stateRoot:state.root,indexId:currentIndex?.indexId??null,runRoot:currentIndex?.runRoot??null},{target:input.payload.target});
      if(resolved.status!=='TARGET_RESOLVED')return {...capabilities,status:resolved.status,target:null,reason:resolved.reason??null};
      const lane=inspection.capabilities[resolved.language as keyof CapabilityMatrix];
      Object.assign(capabilities,{status:'ACTIONABLE',target:resolved.target,targetRef:resolved.targetRef,language:resolved.language,canonicalIdentity:resolved.canonicalIdentity,
        targetCapabilities:Object.fromEntries(Object.entries(lane).map(([key,value])=>[key,resolved.kind==='FILE'&&key!=='move'?{state:'UNSUPPORTED',reason:'Resolve a symbol in this file for this operation.',requirements:['SYMBOL_TARGET']}:value]))});
    }
    emit("OPERATION_CAPABILITIES", capabilities);
    return capabilities;
  }
  const requestedLanguage = String(input.payload?.language ?? "").toLowerCase();
  const requestedOperation = String(input.payload?.operation ?? input.payload?.operationFamily ?? "").toLowerCase().replaceAll("_", "");
  const operationKey = requestedOperation.includes("rename") ? "rename" : requestedOperation.includes("move") ? "move" : requestedOperation.includes("contract") ? "contract" : requestedOperation.includes("migrate") || requestedOperation.includes("call") ? "migrateCalls" : null;
  if (operationKey && ["typescript", "python", "rust"].includes(requestedLanguage)) {
    const capability = inspection.capabilities[requestedLanguage as keyof CapabilityMatrix][operationKey];
    if (capability.state !== "AVAILABLE") throw new Error(`OPERATION_NOT_READY: ${requestedLanguage}.${operationKey}: ${capability.state}: ${capability.reason ?? "requirements unmet"}`);
  }
  const python = inspection.tools.python;
  if (python.status !== "READY" || !python.path) throw new Error(python.reason || "PYTHON_RUNTIME_MISSING");
  let servicePayload = input.payload;
  let rustDependent=false;
  if (input.command === "preview-custom") {
    const definition = input.payload?.definition ?? publicOperation({repo: input.repo, command: "get-custom", id: input.payload?.name ?? input.payload?.operationId, env}).definition;
    assertPublicCustomDefinition(definition);
    const parameterValues = inlineCustomValues ?? bindPublicCustomParameters(definition, input.payload?.parameterValues ?? {});
    const identityValue=(value:any):any=>Array.isArray(value)?value.map(identityValue):value&&typeof value==="object"?Object.fromEntries(Object.keys(value).sort().map(key=>[key,identityValue(value[key])])):value;
    const definitionSha=hash(JSON.stringify(identityValue(definition)));
    const parameterBindingSha=hash(JSON.stringify(identityValue(parameterValues)));
    const publicIntentSha=hash(JSON.stringify([definitionSha,parameterBindingSha]));
    const retryOf=input.payload?.retryOfRequestId;
    if(retryOf!==undefined){
      if(typeof retryOf!=="string"||!/^[A-Za-z0-9-]{1,128}$/.test(retryOf))throw new PublicIntentRefusal("RUST_TRUST_RETRY_INVALID","Supply the blocked request ID.");
      const pending=readJson(path.join(state.root,"sessions","rust-trust-requests",`${retryOf}.json`));
      if(!pending||pending.publicIntentSha!==publicIntentSha||pending.repositoryId!==state.repoId)
        throw new PublicIntentRefusal("RUST_TRUST_RETRY_INTENT_CHANGED","Retry must preserve the exact blocked definition and parameter bindings.");
    }
    servicePayload = {...input.payload, definition, parameterValues};
    delete servicePayload.retryOfRequestId;
    if (["akasha.custom_operation.v2", "akasha.custom_operation.v3", "akasha.custom_operation.v4"].includes(definition?.schema)) {
      const binding = { repo: input.repo, repositoryId: state.repoId, stateRoot: state.root, indexId: currentIndex?.indexId ?? null, runRoot: currentIndex?.runRoot ?? null };
      const resolvedTargets: Record<string, unknown> = {};
      for (const {step,intent} of inlineCustomIntents ?? instantiatePublicCustomIntents(definition,parameterValues)) {
        const target=intent.target;
        const resolved = resolvePublicTarget(binding, {target});
        if (resolved.status !== "TARGET_RESOLVED") throw new PublicIntentRefusal(resolved.status, "Resolve all Custom Operation targets first.");
        let record = readResolvedTarget(binding, resolved.targetRef);
        if (record.language !== step.language) throw new PublicIntentRefusal("TARGET_LANGUAGE_MISMATCH", "Custom step language differs from its resolved target.");
        if (record.language === "rust") {
          rustDependent=true;
          try{requireRustTrust(rustTrustContext(input.repo,env));}catch(cause){
            if(cause instanceof RustTrustRefusal){
              cause.requestId=requestId;
              cause.intentIdentity={customOperationId:definition.customOperationId??definition.id??definition.name,
                definitionSha,parameterBindingSha,publicIntentSha,repositoryIdentity:inspection.identity.identityHash};
              writeJson(path.join(state.root,"sessions","rust-trust-requests",`${requestId}.json`),{
                ...cause.intentIdentity,requestId,repositoryId:state.repoId,definition,parameterValues});
            }
            throw cause;
          }
        }
        if(retryOf && record.sourceSha256!==hash(fs.readFileSync(containedPublicPath(input.repo,record.path)))){
          // A consent-linked retry may refresh the bytes behind the SAME identity,
          // but only from a current index and an identical declaration anchor.
          // Ordinary stale previews retain their existing refusal behavior.
          if(currentIndex?.repositoryIdentity?.identityHash!==captureRepositoryIdentity(input.repo).identityHash)
            throw new PublicIntentRefusal("INDEX_REQUIRED","Refresh the current index before retrying the unchanged target.");
          const rebound=resolvePublicTarget(binding,{target:{kind:"SYMBOL_QUERY",path:record.path,
            symbolName:record.canonicalSymbol??record.name,...(record.line1Based?{line1Based:record.line1Based}:{})}});
          if(rebound.status!=="TARGET_RESOLVED"||rebound.targetRef!==record.targetRef)
            throw new PublicIntentRefusal("RUST_TRUST_RETRY_INTENT_CHANGED","Current declaration no longer resolves to the identical blocked target.");
          record=readResolvedTarget(binding,rebound.targetRef);
        }
        resolvedTargets[resolved.targetRef] = record;
      }
      servicePayload = {...servicePayload, resolvedTargets};
    }
  }
  if (publicIntent || publicPatch) {
    const binding = { repo: input.repo, repositoryId: state.repoId, stateRoot: state.root, indexId: currentIndex?.indexId ?? null, runRoot: currentIndex?.runRoot ?? null };
    const bind = (intent: any): any => {
      if (intent.operation === "MOVE_SYMBOL_OR_FILE") {
        const sourcePath = intent.target.kind === "FILE" ? intent.target.path
          : intent.target.kind === "SYMBOL" ? readResolvedTarget(binding, intent.target.targetRef, false).path : null;
        if (sourcePath) {
          const source = containedPublicPath(input.repo, sourcePath, false);
          const destination = containedPublicPath(input.repo, intent.destination, false);
          if (!fs.existsSync(source) && fs.existsSync(destination) && fs.statSync(destination).isFile())
            throw new PublicIntentRefusal("MOVE_SOURCE_ABSENT_DESTINATION_PRESENT", "Move is non-applicable: source is absent and destination exists; no second relocation is planned.");
        }
      }
      const resolved = resolvePublicTarget(binding, { target: intent.target });
      if (resolved.status !== "TARGET_RESOLVED") throw new PublicIntentRefusal(resolved.status, "Resolve one canonical target before previewing.");
      const target = readResolvedTarget(binding, resolved.targetRef);
      if (target.kind !== "SYMBOL" && intent.operation !== "MOVE_SYMBOL_OR_FILE") throw new PublicIntentRefusal("TARGET_KIND_MISMATCH", "This operation requires a symbol.");
      if (target.language === "rust") {
        rustDependent=true;
        requireRustTrust(rustTrustContext(input.repo,env));
      }
      return { intent, resolvedTarget: target };
    };
    servicePayload = publicPatch ? {steps: input.payload.intents.map(bind)} : bind(input.payload);
  }
  const args = [...python.argsPrefix, operationServiceScript(), publicIntent ? "preview-public" : publicPatch ? "preview-public-patch" : input.command, "--repo", inspection.identity.canonicalRoot, "--state-dir", state.root];
  if (servicePayload !== undefined) args.push("--input", operationInput(state.root, servicePayload));
  if (input.id) args.push("--id", input.id);
  args.push(...confirmArgs);
  const mutating = input.command === "execute" || input.command === "execute-patch" || input.command === "execute-custom" || input.command === "save-custom" || input.command === "delete-custom";
  let release: (()=>void)|null = null;
  try {
    release = mutating ? acquireExecutionLock(state.root, input.repo) : null;
    if (input.command === "execute" || input.command === "execute-patch" || input.command === "execute-custom") {
      emit("OPERATION_EXECUTION_STARTED", { id: input.id ?? null });
      const preflight=spawnSync(python.path,[...python.argsPrefix,operationServiceScript(),"execution-preflight","--repo",inspection.identity.canonicalRoot,"--state-dir",state.root,"--id",input.id!,...confirmArgs],{cwd:inspection.identity.canonicalRoot,env:{...env,AKASHA_PYTHON_PATH:python.path},encoding:"utf8",windowsHide:true,maxBuffer:4*1024*1024});
      let report:any;try{report=JSON.parse(String(preflight.stdout));}catch{throw new Error(`SERVER_PREFLIGHT_INVALID_RESPONSE: ${String(preflight.stderr)}`);}
      if(preflight.status!==0||report.status!=="READY")throw new PublicIntentRefusal(report.reason||"SERVER_PREFLIGHT_REFUSED",report.detail||"Execution preflight refused.");
      emit("OPERATION_PREFLIGHT_COMPLETE", { ...report, id: input.id ?? null, mutationEndpointAvailable:true, lockPathWritable:true, noActiveLock:true, exclusiveLockHeld:true });
      emit("OPERATION_TRANSACTION_STARTED", { id: input.id ?? null });
    }
    // Final recapture immediately before the provider-capable service boundary.
    // Never carry an earlier successful check across intermediate target binding.
    const providerTrust=rustDependent?rustTrustContext(input.repo,env):null;
    if(providerTrust)requireRustTrust(providerTrust);
    const providerAuthorization=providerTrust?rustTrustStatus(providerTrust):null;
    const result = spawnSync(python.path, args, { cwd: inspection.identity.canonicalRoot, env: { ...env, AKASHA_PYTHON_PATH: python.path, AKASHA_PUBLIC_STATE_ROOT: state.root,
      ...(providerAuthorization ? rustOperationEnv(inspection.tools.rustAnalyzer) : {}),
      ...(providerAuthorization?{AKASHA_RUST_AUTHORIZATION_ID:providerAuthorization.previousAuthorizationId!,AKASHA_RUST_AUTHORIZED_IDENTITY:providerAuthorization.currentRepositoryIdentity}:{}) }, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    const text = String(result.stdout ?? "").trim();
    let parsed: any;
    try { parsed = JSON.parse(text); } catch { throw new Error(`OPERATION_SERVICE_INVALID_RESPONSE: ${String(result.stderr ?? text).slice(-4_000)}`); }
    if(input.command==="preview-custom"&&input.payload?.retryOfRequestId)parsed.retryOfRequestId=input.payload.retryOfRequestId;
    // Refused plans still carry candidate evidence. Project them through the same
    // loaded-pack authority as READY plans before publishing either verdict.
    const previewCommand = input.command === "preview" || input.command === "preview-patch" || input.command === "preview-custom";
    if (previewCommand && (parsed?.planId || parsed?.patchPlanId)) {
      parsed.mosaicProjection = projectPlanForRunRoot(parsed, currentIndex?.runRoot ?? null, parsed.repositoryIdentity?.commit ?? inspection.identity.commit);
    }
    if (result.status !== 0 || parsed?.status === "REFUSED") {
      const refusal = publicErrorRecord(new PublicIntentRefusal(parsed?.reason || parsed?.executionReadiness?.reason || "OPERATION_SERVICE_REFUSED", parsed?.detail || parsed?.executionReadiness?.state || "Operation service refused the request.", parsed?.expectedInput, parsed?.diagnostic), env);
      // Retain frozen plan evidence, but never expose native diagnostic prose.
      const { detail: _detail, message: _message, expectedInput: _expectedInput, diagnostic: _diagnostic, ...evidence } = parsed;
      if (!receiptRead) emit("OPERATION_REFUSED", { ...evidence, ...refusal });
      const frozen = previewCommand && parsed?.planId ? { planId: parsed.planId, unknownCandidates: (parsed.candidates ?? [])
        .filter((row: any) => row.role === "UNKNOWN")
        .map((row: any) => ({ candidateId: row.candidateId, path: row.path, line1Based: row.sourceLocation?.line1Based ?? null,
          column1Based: row.sourceLocation?.column1Based ?? null, reason: row.reason ?? null, lineText: row.lineText ?? null,
          suggestion: row.suggestion ?? null, ...(row.suggestionDiagnostic ? { suggestionDiagnostic: row.suggestionDiagnostic } : {}) })),
        ...(parsed.siteScorer ? { siteScorer: parsed.siteScorer } : {}) } : {};
      throw new PublicTransportRefusal({ ...refusal, ...frozen });
    }
    // A receipt lookup is not a new plan verdict. Invalid/missing receipts must
    // leave the existing READY/terminal card untouched, including chat state.
    if (receiptRead && (parsed?.status !== "VERIFIED" || parsed?.receiptShaValid === false)) throw new Error("RECEIPT_VERIFICATION_FAILED: receipt was not verified");
    if (previewCommand) {
      const noOp = parsed?.textualEdits === 0 || parsed?.aggregateStatus === "NO_OP_ALREADY_COMPLIANT";
      emit(noOp ? "OPERATION_NO_OP" : "OPERATION_PREVIEW", parsed);
    }
    if (input.command === "execute" || input.command === "execute-patch" || input.command === "execute-custom") {
      emit("OPERATION_VALIDATION_STARTED", { planId: parsed?.planId ?? input.id ?? null, patchPlanId: parsed?.patchPlanId ?? input.id ?? null });
      const steps = Array.isArray(parsed?.validationResult?.steps) ? parsed.validationResult.steps : Array.isArray(parsed?.validation?.steps) ? parsed.validation.steps : [];
      steps.forEach((step: unknown, index: number) => emit("OPERATION_VALIDATION_STEP", { index: index + 1, total: steps.length, step }));
      if (parsed?.status === "ROLLED_BACK" || parsed?.rollback?.status === "ROLLED_BACK") emit("OPERATION_ROLLED_BACK", parsed);
      else emit("OPERATION_VERIFIED", parsed);
    } else if (receiptRead) {
      emit("OPERATION_VERIFYING", { receiptId: input.id });
      emit("OPERATION_VERIFIED", parsed);
    }
    const targetRepositoryWrite = input.command === "execute" || input.command === "execute-patch" || input.command === "execute-custom" || parsed?.targetRepositoryWrite === true;
    if (targetRepositoryWrite) {
      const current = readJson(currentIndexPath(state.root));
      if (current) writeJson(currentIndexPath(state.root), { ...current, status: "STALE", staleReason: "operation_executed", staleAt: now() });
      if (input.refresh !== false) {
        try { parsed.indexRefresh = publicScan({ repo: input.repo, profile: "SEMANTIC", force: true, env }); }
        catch(cause) { parsed.indexRefresh = { ...publicErrorRecord(cause,env),status:"STALE" }; }
        emit("OPERATION_INDEX_REFRESHED", { status: indexUsable(parsed.indexRefresh?.status) ? "READY" : "STALE", repositoryStatus: parsed.indexRefresh?.repositoryStatus ?? null, indexId: parsed.indexRefresh?.indexId ?? null, receiptId: parsed.receiptId ?? null });
      }
    }
    return parsed;
  } catch (cause) {
    if (!receiptRead && !terminalEmitted) emit("OPERATION_FAILED", { ...publicErrorRecord(cause,env), id: input.id ?? null });
    throw cause;
  } finally { release?.(); }
}

export async function publicRender(input: { repo: string; indexId?: string; customOperationPreviewId?: string; patchPlanId?: string; noOpen?: boolean; agentMode?: boolean; port?: number; env?: NodeJS.ProcessEnv }): Promise<Record<string, unknown>> {
  const state = repositoryState(input.repo, input.env);
  const current = readJson(currentIndexPath(state.root)) as PublicIndex | null;
  if (!current) throw new Error("INDEX_NOT_FOUND: run akasha init first");
  if (input.indexId && current.indexId !== input.indexId) throw new Error(`INDEX_NOT_CURRENT: requested ${input.indexId}, current ${current.indexId}`);
  const before = fs.statSync(path.join(current.runRoot, "repo-scan-manifest.v0.json")).mtimeMs;
  const projection = compileRenderPackV1({ runRoot: current.runRoot });
  const ui = await ensureUiForCompletedScan({ repoPath: captureRepositoryIdentity(input.repo).canonicalRoot, runRoot: current.runRoot, noOpen: input.noOpen, agentMode: input.agentMode, ttyEligible: !input.noOpen, explicitRender:true, ...(input.port === undefined ? {} : { port: input.port }) });
  const after = fs.statSync(path.join(current.runRoot, "repo-scan-manifest.v0.json")).mtimeMs;
  const requestedPlan = input.customOperationPreviewId || input.patchPlanId;
  const plan = requestedPlan ? readJson(path.join(state.root, "plans", `${requestedPlan}.json`)) : null;
  if (requestedPlan && !plan) throw new Error(`PATCH_PLAN_NOT_FOUND: ${requestedPlan}`);
  const operationProjection = plan ? {
    schemaVersion: "akasha.custom_operation_mosaic_projection.v1",
    patchPlanId: plan.patchPlanId,
    customOperation: plan.customOperation ?? null,
    steps: (plan.customSteps ?? plan.operationSubplans ?? []).map((step: any) => ({ stepId: step.stepId ?? step.planId, language: step.language ?? null, operation: step.operation, semanticClosure: step.preview?.semanticClosure ?? step.candidateUniverseSummary ?? null, affectedFiles: step.preview?.affectedFiles ?? [] })),
    aggregate: plan.aggregate ?? plan.semanticClosure,
    classes: { mustChange: "MUST_CHANGE", doNotTouch: "DO_NOT_TOUCH", unknown: "UNKNOWN", alreadyCompliant: "ALREADY_COMPLIANT" },
  } : null;
  const renderId = `RENDER-${hash(JSON.stringify([current.indexId, projection.manifestSha256, requestedPlan ?? null])).slice(0, 24)}`;
  let acknowledgement: Record<string, unknown> | null = null;
  if (ui.ui_url) {
    try {
      // A UI server that accepts but never answers must not hang render: each request has a deadline.
      const uiHeaders: Record<string, string> = {}; const uiToken = uiSessionTokenFor(String(ui.ui_url)); if (uiToken) uiHeaders["x-akasha-token"] = uiToken;
      const [rootResponse, packResponse] = await Promise.all([fetch(new URL("/api/root", ui.ui_url), { headers: uiHeaders, signal: AbortSignal.timeout(RENDER_ACK_TIMEOUT_MS) }), fetch(new URL("/api/render-pack", ui.ui_url), { headers: uiHeaders, signal: AbortSignal.timeout(RENDER_ACK_TIMEOUT_MS) })]);
      const rootPayload: any = await rootResponse.json(); const packPayload: any = await packResponse.json();
      const activeRunRoot = path.resolve(String(rootPayload?.root?.runRoot ?? ""));
      const confirmed = rootResponse.ok && packResponse.ok && activeRunRoot === path.resolve(current.runRoot) && packPayload?.manifestSha256 === projection.manifestSha256;
      acknowledgement = { confirmed, repositoryId: current.repoId, indexId: current.indexId, renderId, rootId: rootPayload?.root?.id ?? null, manifestSha256: packPayload?.manifestSha256 ?? null, requestedManifestSha256: projection.manifestSha256 };
    } catch (cause) { acknowledgement = { confirmed: false, error: cause instanceof Error ? cause.message : String(cause), ...((cause as any)?.name === "TimeoutError" ? { code: "UI_SERVER_NOT_RESPONDING" } : {}) }; }
  }
  const renderReady = ui.ui_url && acknowledgement?.confirmed === true;
  // A typed UI start failure (UI_PORT_IN_USE, UI_SERVER_EXITED) is the render's failure code, with its next step.
  const uiFailure = !renderReady && typeof ui.reason === "string" ? /^UI_[A-Z_]+/.exec(ui.reason)?.[0] ?? null : null;
  const ackFailure = acknowledgement?.code === "UI_SERVER_NOT_RESPONDING" ? "UI_SERVER_NOT_RESPONDING" : null;
  const failure = renderReady ? {} : uiFailure === "UI_PORT_IN_USE"
    ? { failureCode: uiFailure, nextStep: "akasha render --port <free port>" }
    : uiFailure ? { failureCode: uiFailure, nextStep: `Read ${slash(path.join(operationUiRuntimeDir(captureRepositoryIdentity(input.repo).canonicalRoot, input.env ?? process.env), "ui-server.log"))}, then akasha render . --port <free port>` }
    : ackFailure ? { failureCode: ackFailure, nextStep: "akasha render . --port <free port> (starts a fresh UI server)" }
    : { failureCode: "RENDER_PACK_SWITCH_FAILED", nextStep: "akasha render . --port <free port>" };
  const result = { schemaVersion: "akasha.public_render.v0", status: renderReady ? "READY" : "DEGRADED", renderId, indexId: current.indexId, indexReused: true, scanTriggered: false, sourceManifestUnchanged: before === after, url: renderReady ? ui.ui_url : null, ui, acknowledgement, projection, operationProjection, expectations: readScanExpectations(current.runRoot), ...failure };
  writeJson(path.join(state.root, "renders", `${renderId}.json`), result);
  return result;
}

const RENDER_ACK_TIMEOUT_MS = 15_000;

function provisionalUiMarker(repo: string, env: NodeJS.ProcessEnv): string {
  return path.join(operationUiRuntimeDir(repo, env), "ui-server.json");
}

function globalUiMarker(env: NodeJS.ProcessEnv): string {
  return path.join(operationUiGlobalRuntimeDir(env), "ui-server.global.json");
}

async function healthyUiMarker(markerPath: string): Promise<any | null> {
  const marker = readJson(markerPath);
  if (!marker?.url || !processAlive(Number(marker.pid))) return null;
  try {
    const response = await fetch(new URL("/api/root", marker.url), { headers: typeof marker.sessionToken === "string" ? { "x-akasha-token": marker.sessionToken } : {}, signal: AbortSignal.timeout(2_000) });
    return response.ok ? marker : null;
  } catch {
    return null;
  }
}

async function startUiBeforeScan(repo: string, noOpen: boolean, agentMode: boolean, env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  const dist = pkgRuntime.distDir();
  if (!dist) return { status: "deferred_in_source_mode", url: null };
  const markerPath = provisionalUiMarker(repo, env);
  // The completion path owns the workspace-global single-instance lock.  The
  // pre-scan convenience path must join the same healthy server rather than
  // blindly racing it on the default port.
  const existing = await healthyUiMarker(globalUiMarker(env)) ?? await healthyUiMarker(markerPath);
  if (existing) return { status: "reused", url: existing.url, pid: existing.pid };
  const entry = path.join(dist, "akasha-ui-backend-v0.cjs");
  if (!fs.existsSync(entry)) return { status: "frontend_runtime_missing", url: null };
  const runtime = path.dirname(markerPath); fs.mkdirSync(runtime, { recursive: true });
  const logPath = path.join(runtime, "open-progress.log"); const output = fs.openSync(logPath, "a");
  const child = spawn(process.execPath, [entry, "--repo", repo, "--no-open"], { cwd: runtime, detached: true, windowsHide: true, stdio: ["ignore", output, output], env: { ...env, AKASHA_DIST_DIR: dist } });
  child.unref(); fs.closeSync(output);
  for (let attempt = 0; attempt < 60; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const marker = readJson(markerPath);
    if (!marker?.url || !processAlive(Number(marker.pid))) continue;
    if (!noOpen && !agentMode && process.stdout.isTTY) {
      openBrowser(marker.url);
    }
    return { status: "started", url: marker.url, pid: marker.pid, logPath: slash(logPath) };
  }
  return { status: "start_timeout", url: null, pid: child.pid ?? null, logPath: slash(logPath) };
}

export async function publicOpen(input: { repo: string; noOpen?: boolean; agentMode?: boolean; profile?: "BASE" | "SEMANTIC" | "DEEP"; timeoutMs?: number; env?: NodeJS.ProcessEnv }): Promise<Record<string, unknown>> {
  const env = input.env ?? process.env;
  const repo = captureRepositoryIdentity(input.repo).canonicalRoot;
  const progressUi = await startUiBeforeScan(repo, Boolean(input.noOpen), Boolean(input.agentMode), env);
  const index = publicScan({ repo, profile: input.profile ?? "SEMANTIC", ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}), env });
  if (!indexUsable(index.status)) {
    return { schemaVersion: "akasha.public_open.v1", status: "INCOMPLETE", repositoryId: index.repoId, indexId: index.indexId, renderId: null, url: progressUi.url ?? null, capabilityMatrix: index.operationCapabilities, index, progressUi };
  }
  const render = await publicRender({ repo, indexId: index.indexId, ...(input.noOpen === undefined ? {} : { noOpen: input.noOpen }), ...(input.agentMode === undefined ? {} : { agentMode: input.agentMode }), env });
  return { schemaVersion: "akasha.public_open.v1", status: render.status, indexStatus: index.status, repositoryId: index.repoId, indexId: index.indexId, renderId: render.renderId ?? null, url: render.url ?? progressUi.url ?? null, capabilityMatrix: index.operationCapabilities, indexReused: index.reused, progressUi, render };
}

function cliValue(argv: string[], flag: string): string | undefined { const index = argv.indexOf(flag); return index >= 0 ? argv[index + 1] : undefined; }
function parseDurationMs(value: string): number {
  const match = /^([0-9]+(?:\.[0-9]+)?)(ms|s|m|h)?$/i.exec(value.trim());
  if (!match) throw new Error(`SCAN_TIMEOUT_INVALID: ${value}`);
  const amount = Number(match[1]); const unit = (match[2] ?? "ms").toLowerCase();
  const scale = unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : unit === "s" ? 1_000 : 1;
  return Math.max(1_000, Math.floor(amount * scale));
}
function cliPayload(argv: string[]): any {
  const file = cliValue(argv, "--input");
  if (file) return JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
  const raw = cliValue(argv, "--json-input");
  if (raw) return JSON.parse(raw);
  if (!process.stdin.isTTY) { const text = fs.readFileSync(0, "utf8").trim(); if (text) return JSON.parse(text); }
  return undefined;
}
function printHuman(value: any): void {
  if (String(value?.status || "").startsWith("INDEX_") && value?.index) {
    const label = String(value.status).startsWith("INDEX_READY") ? "ready" : String(value.status).startsWith("INDEX_PARTIAL") ? "partial" : String(value.status).startsWith("INDEX_TOPOLOGY_ONLY") ? "topology only (no call edges)" : "not ready";
    const blocking = !indexUsable(value.index.status) ? (Array.isArray(value.index.diagnostics) ? value.index.diagnostics : []).find((row: any) => row?.code && row.code !== "SCAN_NOT_CITABLE") : null;
    const reason = blocking ? ` · ${blocking.code}${blocking.nextStep ? ` — next: ${blocking.nextStep}` : ""}` : ` · ${expectationsLine(value.index.runRoot ? readScanExpectations(value.index.runRoot) : null)}`;
    console.log(`Akasha index ${label}: ${value.index.indexId} — ${value.status} (${value.inspection.languages.join(", ") || "no supported language"})${reason}`);
    for (const row of Array.isArray(value.index.diagnostics) ? value.index.diagnostics : []) {
      if (row?.code === "SCAN_NOT_CITABLE") continue;
      console.log(`  ${row.code}: ${row.message ?? ""}`);
      if (row.nextStep) console.log(`    next: ${row.nextStep}`);
    }
  }
  else if (value?.schemaVersion === "akasha.public_status.v0") console.log(publicStatusLine(value));
  else if (value?.failureCode) console.log(`Akasha render ${value.status}: ${value.failureCode}${value.nextStep ? ` — next: ${value.nextStep}` : ""}`);
  else if (value?.schemaVersion === "akasha.public_render.v0") {
    const counts = value.projection?.counts ?? {};
    const expectations = value.expectations ?? null;
    console.log(`Akasha render ${value.status}: ${value.url} · ${Number(counts.fileTiles ?? 0)} tiles, ${Number(counts.callsEdges ?? 0)} call rows, ${Number(counts.dataStars ?? 0)} data, ${Number(counts.dataRays ?? 0)} rays · ${expectationsLine(expectations)}`);
  }
  else if (value?.schemaVersion === "akasha.public_open.v1") console.log(`Akasha open ${value.status}: ${value.url ?? "no map"}${value.indexStatus ? ` · index ${value.indexStatus}` : value.index?.repositoryStatus ? ` · index ${value.index.repositoryStatus}` : ""}`);
  else if (value?.indexId && value?.runRoot) console.log(`Akasha index: ${value.indexId} — ${value.repositoryStatus ?? value.status}${value.reused ? " (reused)" : ""} · ${expectationsLine(readScanExpectations(value.runRoot))}`);
  else if (value?.indexId) console.log(`Akasha index: ${value.indexId} — ${value.status}${value.reused ? " (reused)" : ""}`);
  else if (value?.url) console.log(`Akasha Mosaic: ${value.url}`);
  else console.log(JSON.stringify(value, null, 2));
}

export async function runPublicCli(verb: string, argv: string[]): Promise<void> {
  if (verb === "scan" && argv[0] === "cancel") {
    const cancelRepo = path.resolve(cliValue(argv, "--repo") ?? process.cwd());
    const cancelled = publicCancelScan(cancelRepo, cliValue(argv, "--run-id"));
    if (argv.includes("--json")) console.log(JSON.stringify(cancelled, null, 2)); else printHuman(cancelled);
    return;
  }
  if (["brief", "card", "path", "reach", "ask", "explore", "journeys"].includes(verb)) {
    const positional = argv.filter((value, i) => !value.startsWith("-") && !(i > 0 && ["--repo", "--from", "--kind", "--budget", "--page"].includes(argv[i - 1]!)));
    const query: UnderstandQuery | null = verb === "brief" ? { kind: "brief" }
      : verb === "journeys" ? { kind: "journeys", from: cliValue(argv, "--from") ?? null, entryKind: cliValue(argv, "--kind") ?? null, tier: cliValue(argv, "--tier") ?? null, all: argv.includes("--all"), page: cliValue(argv, "--page") ? Number(cliValue(argv, "--page")) : null }
      : verb === "card" && positional[0] ? { kind: "card", ref: positional[0] }
      : verb === "path" && positional[1] ? { kind: "path", from: positional[0]!, to: positional[1] }
      : verb === "reach" && positional[0] ? { kind: "reach", target: positional[0] }
      : verb === "explore" && positional.length ? { kind: "explore", question: positional.join(" ") }
      : verb === "ask" && positional.length ? { kind: "ask", question: positional.join(" "), ...(cliValue(argv, "--budget") ? { budget: Number(cliValue(argv, "--budget")) } : {}) } : null;
    if (!query) throw new Error(`USAGE: akasha ${verb} ${verb === "path" ? "<from> <to>" : verb === "brief" ? "" : verb === "ask" || verb === "explore" ? "\"<question>\"" : "<file|group|symbol>"} [--repo <dir>] [--json]`);
    const result = publicUnderstand(path.resolve(cliValue(argv, "--repo") ?? process.cwd()), query);
    if (argv.includes("--json")) console.log(JSON.stringify(result, null, 2)); else printUnderstand(result);
    if (result.status !== "READY") process.exitCode = 2;
    return;
  }
  const repo = path.resolve(cliValue(argv, "--repo") ?? (argv[0] && !argv[0].startsWith("-") ? argv[0] : process.cwd()));
  const json = argv.includes("--json");
  let result: any;
  if (verb === "init") {
    const trust = argv.includes("--trust-rust-project-load") ? authorizeRustProjectLoad(repo) : null;
    const duration = cliValue(argv, "--timeout");
    result = publicInit({ repo, inspectOnly: argv.includes("--inspect-only"), profile: argv.includes("--deep") ? "DEEP" : "SEMANTIC", force: Boolean(trust), ...(duration ? { timeoutMs: parseDurationMs(duration) } : {}) });
    if (trust) result.trustAuthorization = trust;
    process.exitCode = publicInitExitCode(result);
  }
  else if (verb === "open") {
    const duration = cliValue(argv, "--timeout");
    result = await publicOpen({ repo, noOpen: argv.includes("--no-open"), agentMode: argv.includes("--agent-mode"), profile: argv.includes("--deep") ? "DEEP" : argv.includes("--profile") ? String(cliValue(argv, "--profile") ?? "SEMANTIC").toUpperCase() as "BASE" | "SEMANTIC" | "DEEP" : "SEMANTIC", timeoutMs: duration ? parseDurationMs(duration) : undefined });
    if (result.status !== "READY") process.exitCode = 2;
  }
  else if (verb === "scan" || verb === "rescan") {
    const duration = cliValue(argv, "--timeout");
    const timeoutMs = duration ? parseDurationMs(duration) : undefined;
    const requested = String(cliValue(argv, "--analyzer-mode") ?? "AUTO").toUpperCase() as AnalyzerMode;
    result = publicScan({ repo, profile: argv.includes("--deep") ? "DEEP" : "SEMANTIC", force: verb === "rescan" || argv.includes("--force"), ...(timeoutMs ? { timeoutMs } : {}), analyzerMode: requested, installPolicy: argv.includes("--allow-install") ? "ALLOWED" : argv.includes("--ask-install") ? "ASK" : "NEVER" });
    process.exitCode = terminalExitCode((result.repositoryStatus ?? "FAILED") as RepositoryTerminalState);
  }
  else if (verb === "status" || verb === "index-status") {
    result = publicStatus(repo);
    process.exitCode = publicStatusExitCode(result);
  }
  else if (verb === "render") {
    const port = explicitUiPort(argv, "render");
    result = await publicRender({ repo, indexId: cliValue(argv, "--index"), customOperationPreviewId: cliValue(argv, "--custom-operation-preview"), patchPlanId: cliValue(argv, "--patch-plan"), noOpen: argv.includes("--no-open"), agentMode: argv.includes("--agent-mode"), ...(port === undefined ? {} : { port }) });
    if (result.status !== "READY") process.exitCode = 2;
  }
  else {
    const map: Record<string, Parameters<typeof publicOperation>[0]["command"]> = { "authorize-rust-project-load":"authorize-rust-project-load", capabilities: "capabilities", preview: "preview", execute: "execute", verify: "verify", "preview-patch": "preview-patch", "execute-patch": "execute-patch", "verify-patch": "verify-patch", "list-plan-candidates": "list-plan-candidates", "explain-plan-candidate": "explain-plan-candidate", "resolve-target": "resolve-target" };
    const command = map[verb]; if (!command) throw new Error(`UNKNOWN_PUBLIC_VERB: ${verb}`);
    const payload = cliPayload(argv);
    result = command === "authorize-rust-project-load" && payload === undefined
      ? authorizeRustProjectLoad(repo)
      : publicOperation({ repo, command, payload, id: cliValue(argv, "--id"), refresh: !argv.includes("--no-refresh"),
        ...(argv.includes("--confirm") ? { confirm: cliValue(argv, "--confirm") ?? "" } : {}) });
  }
  if (json) console.log(JSON.stringify(result, null, 2)); else printHuman(result);
}

export async function runCustomCli(argv: string[]): Promise<void> {
  const subcommand = argv[0] || "list";
  const repo = path.resolve(cliValue(argv, "--repo") ?? process.cwd());
  const json = argv.includes("--json");
  const positional = argv.slice(1).find((value) => !value.startsWith("-"));
  const paramsRaw = cliValue(argv, "--params");
  const parameterValues = paramsRaw ? JSON.parse(fs.existsSync(path.resolve(paramsRaw)) ? fs.readFileSync(path.resolve(paramsRaw), "utf8") : paramsRaw) : {};
  let result: any;
  if (subcommand === "list") result = publicOperation({ repo, command: "list-custom" });
  else if (subcommand === "show") result = publicOperation({ repo, command: "get-custom", id: positional });
  else if (subcommand === "validate") {
    if (!positional) throw new Error("CUSTOM_OPERATION_FILE_REQUIRED");
    result = publicOperation({ repo, command: "validate-custom", payload: { definition: JSON.parse(fs.readFileSync(path.resolve(positional), "utf8")) } });
  } else if (subcommand === "preview") {
    if (!positional) throw new Error("CUSTOM_OPERATION_NAME_OR_FILE_REQUIRED");
    const payload = fs.existsSync(path.resolve(positional)) ? { definition: JSON.parse(fs.readFileSync(path.resolve(positional), "utf8")), parameterValues } : { name: positional, parameterValues };
    result = publicOperation({ repo, command: "preview-custom", payload:{...payload,...(cliValue(argv,"--retry-of-request")?{retryOfRequestId:cliValue(argv,"--retry-of-request")}: {})} });
  } else if (subcommand === "save") {
    if (!positional) throw new Error("CUSTOM_OPERATION_FILE_REQUIRED");
    result = publicOperation({ repo, command: "save-custom", payload: { definition: JSON.parse(fs.readFileSync(path.resolve(positional), "utf8")), origin: argv.includes("--repository") ? "REPOSITORY" : "LOCAL", repositoryWriteApproved: argv.includes("--approve-repository-write") }, refresh: false });
  } else if (subcommand === "execute") result = publicOperation({ repo, command: "execute-custom", id: positional });
  else if (subcommand === "verify") result = publicOperation({ repo, command: "verify-custom", id: positional, refresh: false });
  else if (subcommand === "delete") result = publicOperation({ repo, command: "delete-custom", id: positional, payload: { repositoryWriteApproved: argv.includes("--approve-repository-write") }, refresh: false });
  else throw new Error(`UNKNOWN_CUSTOM_SUBCOMMAND: ${subcommand}`);
  if (json) console.log(JSON.stringify(result, null, 2)); else printHuman(result);
}

export async function runDemoCli(argv: string[]): Promise<void> {
  const subcommand = argv[0] || "start";
  const json = argv.includes("--json");
  const demoHome = path.resolve(cliValue(argv, "--demo-home") ?? path.join(publicStateRoot(), "demo"));
  const repo = path.join(demoHome, "akasha-v1-demo");
  const stateDir = path.join(demoHome, "state");
  const python = resolvePython(process.env);
  if (python.status !== "READY" || !python.path) throw new Error(python.reason || "PYTHON_RUNTIME_MISSING");
  const scenario = subcommand === "reset" ? (argv[1] && !argv[1].startsWith("-") ? argv[1] : "all") : "all";
  if (!new Set(["start", "reset", "smoke"]).has(subcommand)) throw new Error(`UNKNOWN_DEMO_SUBCOMMAND: ${subcommand}`);
  fs.mkdirSync(demoHome, { recursive: true });
  const args = [...python.argsPrefix, demoBackendScript(), subcommand === "smoke" ? "smoke" : "reset", scenario, "--repo", repo, "--state-dir", stateDir];
  const outputPath = cliValue(argv, "--output");
  if (outputPath) args.push("--output", path.resolve(outputPath));
  const template = demoTemplateRoot();
  const result = spawnSync(python.path, args, {
    cwd: demoHome,
    env: { ...process.env, ...(subcommand === "smoke" ? rustOperationEnv(resolveRustAnalyzer(template)) : {}),
      AKASHA_DEMO_TEMPLATE: template, AKASHA_DEMO_ROOT: repo, AKASHA_DEMO_STATE: stateDir, AKASHA_PYTHON_PATH: python.path },
    encoding: "utf8", windowsHide: true, maxBuffer: 128 * 1024 * 1024,
  });
  let backend: any;
  try { backend = JSON.parse(String(result.stdout ?? "").trim()); }
  catch { throw new Error(`DEMO_BACKEND_INVALID_RESPONSE: ${String(result.stderr || result.stdout).slice(-4000)}`); }
  if (result.status !== 0 || backend.status === "FAIL") throw new Error(`${backend.reason || "DEMO_BACKEND_FAILED"}: ${backend.detail || result.stderr || ""}`);
  if (subcommand === "smoke") {
    const rendered = { ...backend, marker: backend.markers?.AKASHA_DEMO_BACKEND_FULL_SMOKE_PASS ? "AKASHA_DEMO_BACKEND_FULL_SMOKE_PASS" : "AKASHA_DEMO_BACKEND_FULL_SMOKE_FAIL" };
    console.log(JSON.stringify(rendered, null, 2));
    if (!backend.markers?.AKASHA_DEMO_BACKEND_FULL_SMOKE_PASS) process.exitCode = 1;
    return;
  }
  // This trust record is scoped to the freshly materialized package-owned
  // fixture, which contains no build.rs or procedural macros.
  authorizeRustProjectLoad(repo);
  const initialized = publicInit({ repo, profile: "SEMANTIC" }) as any;
  const demoManifest = readJson(path.join(repo, "demo-manifest.json"));
  const definition = readJson(path.join(repo, "custom-operations", `${demoManifest.customOperation}.json`));
  const customOperation = publicOperation({ repo, command: "save-custom", payload: { definition, origin: "LOCAL" }, refresh: false });
  let render: any = null;
  if (argv.includes("--render")) render = await publicRender({ repo, indexId: initialized.index?.indexId, noOpen: argv.includes("--no-open"), agentMode: argv.includes("--no-open") });
  const capabilities = publicOperation({ repo, command: "capabilities" });
  const ready = indexUsable(initialized.index?.status);
  const output = {
    schemaVersion: "akasha.demo_start.v1", status: ready ? "READY" : "DEGRADED", scenario: backend.scenario,
    repository: repo.replaceAll("\\", "/"), indexId: initialized.index?.indexId ?? null, index: initialized.index,
    capabilityMatrix: capabilities.matrix, customOperation, mosaicUrl: render?.url ?? null, render,
    normalPublicPaths: ["init", "capabilities", "preview", "execute", "verify", "preview-patch", "execute-patch", "custom validate", "custom preview", "custom execute", "custom verify"],
  };
  if (outputPath) {
    fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
    fs.writeFileSync(path.resolve(outputPath), `${JSON.stringify(output, null, 2)}\n`, "utf8");
  }
  if (json) console.log(JSON.stringify(output, null, 2));
  else {
    console.log(`Akasha V1 demo ${subcommand === "start" ? "ready" : "reset"}: ${repo}`);
    console.log(`Index: ${output.indexId} (${output.status})`);
    if (output.mosaicUrl) console.log(`Mosaic: ${output.mosaicUrl}`);
  }
  if (!ready) process.exitCode = 2;
}
