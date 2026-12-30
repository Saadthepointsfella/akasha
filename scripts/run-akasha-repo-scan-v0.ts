import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { compileRenderPackV1 } from "./akasha-render-pack-v1";
import { indexedSourceFiles } from "./build-repo-render-pack-v0";
import { discoverDataInventoryFromSql, type DataInventoryDiscoveryResult, type RepoDataAttribute, type RepoDataObject } from "./repo-data-inventory-discovery-v0";
import { baseCapabilityEvent, hasDetection, REPO_CAPABILITIES, repoScanFixtureEvents, toolAvailable, type CapabilityEvent } from "./repo-capability-registry-v0";
import { detectRepoSurfaces, unknownsFromDetection, unsupportedSurfacesFromDetection } from "./repo-detection-v0";
import { discoverDataInventoryFromPrisma } from "./repo-prisma-inventory-discovery-v0";
import {
  buildAdapterPlanForResolvedRepo,
  buildOrchestrationReport,
  orchestrationUnknowns,
  runEligibleAdapterPlanEntries,
} from "./repo-orchestrator-plan-v0";
import {
  BASE_REPO_SCAN_CAVEATS,
  REPO_SCAN_FORBIDDEN_CLAIMS,
  type AdapterDispatchResult,
  type OrchestrationReport,
  type RepoScanManifest,
  type ToolchainCheck,
  type ToolchainReport,
} from "./repo-scan-artifacts-v0";
import { runRepoRawSqlDispatch } from "./repo-raw-sql-dispatch-v0";
import { runRepoRustSqlxDispatch } from "./repo-rust-sqlx-dispatch-v0";
import { discoverDieselInventory, discoverSeaormInventory, runRepoDieselDispatch, runRepoSeaormDispatch, type RustOrmDiscovery } from "./repo-rust-orm-dispatch-v0";
import { runRepoSupabaseDispatch } from "./repo-supabase-dispatch-v0";
import { runRepoPrismaDispatch } from "./repo-prisma-dispatch-v0";
import { runRepoPythonOrmDispatch, semanticPythonRequiredCode, type PythonOrmSubstrateTier } from "./repo-python-orm-dispatch-v0";
import { assertSafeOutputRoot, parseRepoSource, resolveRepoSource, safeRepoSlug, toRepoPath } from "./repo-source-resolver-v0";
import { computeDataCoverage } from "./lib/data-coverage-status-v0";
import { computePythonAstTimeoutMs, classifyPythonAstOutcome, astTimeoutRemediation, type PythonAstSubstrateStatus, type AstTimeoutPolicy } from "./lib/python-ast-timeout-policy-v0";
import { computePythonNodeHeapMb, nodeOptionsForHeap, type PythonHeapPolicy } from "./lib/python-large-repo-heap-policy-v0";
import { isNodeOutOfMemory } from "./lib/scip-python-native-v1";
import { runRustScipIndex } from "./rust-scip-runner-v0";
import { runSharedCallsPostpassAsync, sharedCallsPostpassState, type CallsPostpassMode, type StackName } from "./shared-calls-postpass-v0";
import { computeFrontHalfCoverage, languageOfFile, detectionScopePartialFrom, type LanguageCoverageInput } from "./lib/front-half-coverage-v0";
import * as pkgRuntime from "./lib/akasha-pkg-runtime-v0";
import { capturePipelineVersion, finalizeRepoScanManifestV1, REPO_SCAN_MANIFEST_V1, terminalContract, writeTerminalRepoScanManifest, type ScanManifestDiagnostic } from "./lib/repo-scan-manifest-v1";
import { ensureUiForCompletedScan } from "./akasha-ui-backend-v0";
import { emitScanCompletion } from "./lib/scan-completion-v0";
import { chooseRepositoryTerminalState, classifyScanLanes, frameworkFailures, laneDiagnostics, zeroEdgeDiagnostic } from "./lib/real-repo-scan-policy-v1";
import { pinnedRustToolchain } from "./lib/akasha-tool-resolver-v0";
import { checkScanExpectations, SCAN_EXPECTATIONS_FILE } from "./lib/scan-expectations-v1";
import { readProducedEvidence, takeEvidenceCensus } from "./lib/scan-evidence-census-v1";
import { scanStageBudgetsMs } from "./lib/boot-contract-v1";
import { stageBudgetsFromEnv, startStageWatchdog } from "./lib/scan-stage-watchdog-v1";

const ROOT = process.cwd();
const REPORT_DIR = path.join(ROOT, "agent-context-readiness/repo-source-resolver-v0");

type ActiveScanTerminalContext = {
  outRoot: string;
  args: Args;
  resolved: any | null;
};

let activeScanTerminalContext: ActiveScanTerminalContext | null = null;

// Cross-platform pnpm spawn: Windows needs cmd /c; macOS/Linux call pnpm directly via shell.
// PACKAGED MODE (AKASHA_DIST_DIR set): route `tsx scripts/X.ts` spawns to the bundled `node <dist>/X.cjs`
// instead — no pnpm/tsx, no user-cwd resolution. Every scan child must be a bundled `tsx scripts/X.ts`
// (scripts/packaged-scan-children-v1-test.ts); one with no bundle fails with a typed reason instead of
// pretending to succeed.
function pnpmSpawn(args: string[], opts: Parameters<typeof spawnSync>[2] & { encoding?: BufferEncoding }): ReturnType<typeof spawnSync> {
  if (pkgRuntime.packaged()) {
    const bundle = args[0] === "tsx" && args[1] ? pkgRuntime.bundleFor(args[1]) : null;
    if (bundle) return spawnSync(process.execPath, [bundle, ...args.slice(2)], opts as any);
    const stderr = `AKASHA_PACKAGED_BUNDLE_MISSING: ${args.slice(0, 2).join(" ")} has no bundle in ${pkgRuntime.distDir()}`;
    return { status: 127, stdout: "", stderr, signal: null, output: [null, "", stderr], pid: 0 } as any;
  }
  // Dev-mode TypeScript children do not need a package-manager hop. Running
  // tsx through Node keeps the entry module intact, avoids pnpm's workspace
  // install/bootstrap side effects, and matches the parent process runtime.
  if (args[0] === "tsx" && args[1]) {
    return spawnSync(process.execPath, ["--import", "tsx", args[1], ...args.slice(2)], opts as any);
  }
  if (process.platform === "win32") {
    return spawnSync("cmd", ["/c", "pnpm", ...args], opts as any);
  }
  return spawnSync("pnpm", args, { ...opts, shell: true } as any);
}

type Args = {
  repo?: string;
  out?: string;
  profile: "auto" | "rust" | "python" | "ts" | "sql";
  allowNetwork: boolean;
  noInstall: boolean;
  installMode: "none" | "guarded" | "explicit";
  rustScanMode: "no-install" | "cargo-fetch" | "build-check" | "build-scip";
  rustScipRunner: "auto" | "host" | "docker";   // WHICH backend produces index.scip (default auto = host-if-available-else-docker)
  rustCallsMode: "auto" | "required" | "off";    // LEGACY (Rust-scoped): maps to callsPostpassMode when the shared flag is unset
  callsPostpassMode: "auto" | "required" | "off" | null;   // shared run-level CALLS trigger; null = not explicitly set
  // semantic (default): native scip-python, falls back to the AST tier with a typed reason. ast: syntax only.
  // build-scip: the explicit Docker opt-in that pip-installs dependencies in a container first.
  pythonScanMode: "ast" | "semantic" | "build-scip";
  pythonAstTimeoutMs: number | null;
  pythonNodeHeapMb: number | null;
  pythonScipEnvironment: string | null;
  dryRun: boolean;
  force: boolean;
  serveUi: boolean;
  noOpen: boolean;
  openUi: boolean;
  agentMode: boolean;
  noUiAutoboot: boolean;
};

function parseArgs(): Args {
  const out: Args = {
    profile: "auto",
    allowNetwork: false,
    noInstall: true,
    installMode: "none",
    rustScanMode: "no-install",
    rustScipRunner: "auto",
    rustCallsMode: "auto",
    callsPostpassMode: null,
    pythonScanMode: "semantic",
    pythonAstTimeoutMs: (() => { const e = Number(process.env.AKASHA_PYTHON_AST_TIMEOUT_MS); return Number.isFinite(e) && e > 0 ? e : null; })(),
    pythonNodeHeapMb: (() => { const e = Number(process.env.AKASHA_PYTHON_NODE_HEAP_MB); return Number.isFinite(e) && e > 0 ? e : null; })(),
    pythonScipEnvironment: process.env.AKASHA_PYTHON_SCIP_ENVIRONMENT || null,
    dryRun: false,
    force: false,
    serveUi: false,
    noOpen: false,
    openUi: false,
    agentMode: false,
    noUiAutoboot: false,
  };
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--repo") out.repo = args[++i];
    else if (arg === "--out") out.out = args[++i];
    else if (arg === "--profile") out.profile = (args[++i] || "auto") as Args["profile"];
    else if (arg === "--allow-network") out.allowNetwork = String(args[++i] || "false").toLowerCase() === "true";
    else if (arg === "--no-install") out.noInstall = true;
    else if (arg === "--install-mode") out.installMode = (args[++i] || "none") as Args["installMode"];
    else if (arg === "--rust-scan-mode") out.rustScanMode = (args[++i] || "no-install") as Args["rustScanMode"];
    else if (arg === "--rust-scip-runner") out.rustScipRunner = (args[++i] || "auto") as Args["rustScipRunner"];
    else if (arg === "--rust-calls-mode") out.rustCallsMode = (args[++i] || "auto") as Args["rustCallsMode"];
    else if (arg === "--calls-postpass-mode") out.callsPostpassMode = (args[++i] || "auto") as Args["callsPostpassMode"];
    else if (arg === "--python-scan-mode") out.pythonScanMode = (args[++i] || "ast") as Args["pythonScanMode"];
    else if (arg === "--python-ast-timeout-ms") { const v = Number(args[++i]); out.pythonAstTimeoutMs = Number.isFinite(v) && v > 0 ? v : out.pythonAstTimeoutMs; }
    else if (arg === "--python-node-heap-mb") { const v = Number(args[++i]); out.pythonNodeHeapMb = Number.isFinite(v) && v > 0 ? v : out.pythonNodeHeapMb; }
    else if (arg === "--python-scip-environment") out.pythonScipEnvironment = args[++i] || out.pythonScipEnvironment;
    else if (arg === "--cargo-fetch") out.rustScanMode = "cargo-fetch";
    else if (arg === "--build-mode" && args[i + 1] === "check") {
      out.rustScanMode = "build-check";
      i += 1;
    }
    else if (arg === "--dry-run") out.dryRun = true;
    else if (arg === "--force") out.force = true;
    else if (arg === "--serve-ui") out.serveUi = true;
    else if (arg === "--no-open") out.noOpen = true;
    else if (arg === "--open-ui") out.openUi = true;
    else if (arg === "--agent-mode") out.agentMode = true;
    else if (arg === "--no-ui-autoboot") out.noUiAutoboot = true;
  }
  if (!out.repo) throw new Error("--repo is required.");
  if (!["ast", "semantic", "build-scip"].includes(out.pythonScanMode)) throw new Error(`Unsupported --python-scan-mode: ${out.pythonScanMode}`);
  if (out.pythonScanMode === "build-scip") {
    out.noInstall = false;
    out.installMode = "explicit";
  }
  if (out.noInstall && out.installMode !== "none") throw new Error("--no-install requires --install-mode none.");
  if (!["no-install", "cargo-fetch", "build-check", "build-scip"].includes(out.rustScanMode)) throw new Error(`Unsupported --rust-scan-mode: ${out.rustScanMode}`);
  if (out.rustScanMode === "cargo-fetch" && !out.allowNetwork) {
    // The runner still records this as a blocked capability; do not throw.
  }
  return out;
}

function repoRel(fullPath: string): string {
  return path.relative(ROOT, fullPath).replace(/\\/g, "/");
}

// Lightweight UNCAPPED count of *.py files (skipping vendored/build dirs), used only to size the
// scale-aware Python AST timeout. Cheap (no parse). Mirrors the python builder's SKIP_DIRS intent.
const PY_COUNT_SKIP_DIRS = new Set([
  "node_modules", ".git", ".venv", "venv", "env", "__pycache__", ".mypy_cache", ".pytest_cache",
  ".tox", "dist", "build", ".next", "target", "out", "coverage", ".cache", "site-packages",
]);
function countPythonFiles(repoRoot: string): number {
  let count = 0;
  const stack: string[] = [repoRoot];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isDirectory()) { if (!PY_COUNT_SKIP_DIRS.has(e.name)) stack.push(path.join(dir, e.name)); }
      else if (e.isFile() && e.name.endsWith(".py")) count += 1;
    }
  }
  return count;
}

const TS_BASE_COUNT_SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", ".next", "out", "coverage", ".turbo", ".cache", "vendor",
]);
function countTypeScriptBaseFiles(repoRoot: string): number {
  let count = 0;
  const stack = [repoRoot];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (TS_BASE_COUNT_SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && /\.(c|m)?[jt]sx?$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) count += 1;
    }
  }
  return count;
}

function typescriptBaseTimeoutPolicy(repoRoot: string): { timeoutMs: number; fileCount: number; source: "env" | "scale_policy" } {
  const fileCount = countTypeScriptBaseFiles(repoRoot);
  const explicit = Number(process.env.AKASHA_TYPESCRIPT_BASE_TIMEOUT_MS);
  if (Number.isFinite(explicit) && explicit > 0) return { timeoutMs: Math.floor(explicit), fileCount, source: "env" };
  // Base parsing is CPU-heavy and scales with first-party JS/TS files. Keep the historical 240s floor,
  // budget 250ms/file, and cap at one hour. vscode: 11,596 files -> 2,899,000ms (~48m19s).
  return { timeoutMs: Math.min(3_600_000, Math.max(240_000, Math.ceil(fileCount * 250))), fileCount, source: "scale_policy" };
}

// Scale-aware TypeScript merge timeout. The merge streams every semantic row at least once; a fixed
// 120s ceiling is not honest for million-row overlays. Preserve the 120s default floor, budget 0.3ms
// per overlay row, cap at the existing 20-minute TypeScript semantic-index ceiling, and allow an
// operator override through the same environment-policy pattern used by the Python scan controls.
function typescriptMergeTimeoutMs(overlaySummary: any): number {
  const explicit = Number(process.env.AKASHA_TYPESCRIPT_MERGE_TIMEOUT_MS);
  if (Number.isFinite(explicit) && explicit > 0) return Math.floor(explicit);
  const counts = overlaySummary?.counts || {};
  const inputRows = ["files", "symbols", "references", "calls", "imports", "assignments", "unknowns"]
    .reduce((sum, key) => sum + Math.max(0, Number(counts[key]) || 0), 0);
  return Math.min(1_200_000, Math.max(120_000, Math.ceil(inputRows * 0.3)));
}

function ensureOutputRoot(outRoot: string, force: boolean): void {
  if (fs.existsSync(outRoot)) {
    if (!force) return;
  } else {
    fs.mkdirSync(outRoot, { recursive: true });
  }
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeNdjson(filePath: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, rows.length ? `${rows.map((row) => JSON.stringify(row)).join("\n")}\n` : "", "utf8");
}

function readJsonIfPresent(filePath: string): any | null {
  try { return JSON.parse(fs.readFileSync(filePath, "utf8")); } catch { return null; }
}

function lastOpenScanPhase(outRoot: string): string | null {
  const progressPath = path.join(outRoot, "scan-diagnostics", "phase-progress.v0.ndjson");
  try {
    const open: string[] = [];
    for (const line of fs.readFileSync(progressPath, "utf8").split(/\r?\n/).filter(Boolean)) {
      const event = JSON.parse(line);
      if (event.event === "enter") open.push(String(event.phase));
      else if (event.event === "exit") {
        const index = open.lastIndexOf(String(event.phase));
        if (index >= 0) open.splice(index, 1);
      }
    }
    return open[open.length - 1] ?? null;
  } catch { return null; }
}

function hasUsableSubstrate(outRoot: string): boolean {
  const candidates = [
    "calls/v1/calls_edges.ndjson",
    "calls/v1/calls_abstains.ndjson",
    "language-substrate/rust/merged/v1/language_symbols.ndjson",
    "language-substrate/typescript/merged/v1/language_symbols.ndjson",
    "language-substrate/python/merged/v1/language_symbols.ndjson",
    "data-inventory/akasha-data-objects.json",
  ];
  return candidates.some((relative) => {
    try { return fs.statSync(path.join(outRoot, relative)).size > 0; } catch { return false; }
  });
}

function errorCode(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  return (/^[A-Z][A-Z0-9_]+/.exec(message)?.[0] ?? "SCAN_UNHANDLED_FAILURE");
}

/**
 * The terminal manifest is the root contract, including failure paths. It is deliberately emitted
 * by the scanner (where the failure and partial artifacts are known), not synthesized by a UI/CLI
 * consumer. The orchestrator may classify it, but never invents completion.
 */
function finalizeUnhandledScanFailure(cause: unknown): void {
  const context = activeScanTerminalContext;
  if (!context) throw cause;
  const { outRoot, args, resolved } = context;
  const message = cause instanceof Error ? cause.message : String(cause);
  const phase = lastOpenScanPhase(outRoot);
  const diagnostic: ScanManifestDiagnostic = { code: errorCode(cause), message, phase };
  const source = readJsonIfPresent(path.join(outRoot, "akasha-repo-source.v0.json"));
  const resolvedSource = resolved ?? source?.resolvedRepoInput ?? null;
  const capturedAt = String(resolvedSource?.capturedAt ?? new Date().toISOString());
  const usableSubstrate = hasUsableSubstrate(outRoot);
  let pipelineVersion: any = null;
  try { pipelineVersion = capturePipelineVersion(ROOT); }
  catch (pipelineError) {
    diagnostic.message += `; pipeline stamp failed: ${pipelineError instanceof Error ? pipelineError.message : String(pipelineError)}`;
  }
  const contract = terminalContract({ complete: false, usableSubstrate, diagnostics: [diagnostic] });
  const safeSlug = String(resolvedSource?.safeRepoSlug ?? safeRepoSlug(args.repo!));
  const manifest: any = {
    schemaVersion: REPO_SCAN_MANIFEST_V1,
    verdict: "INCOMPLETE_WITH_DIAGNOSTICS",
    scanVerdict: "INCOMPLETE_WITH_DIAGNOSTICS",
    ...contract,
    pipelineVersion,
    sourceCommit: typeof resolvedSource?.sourceCommit === "string" ? resolvedSource.sourceCommit : null,
    sourceDirty: typeof resolvedSource?.sourceDirty === "boolean" ? resolvedSource.sourceDirty : true,
    capturedAt,
    repo: {
      sourceKind: resolvedSource?.sourceKind ?? "local",
      originalInput: resolvedSource?.originalInput ?? args.repo!,
      workingTreePath: resolvedSource?.workingTreePath ?? path.resolve(args.repo!),
      safeRepoSlug: safeSlug,
      checkoutMode: resolvedSource?.checkoutMode ?? "not_performed",
    },
    outputPaths: {
      root: repoRel(outRoot),
      source: repoRel(path.join(outRoot, "akasha-repo-source.v0.json")),
      detection: repoRel(path.join(outRoot, "akasha-repo-detection.v0.json")),
      toolchain: repoRel(path.join(outRoot, "akasha-toolchain-report.v0.json")),
      unsupportedSurfaces: repoRel(path.join(outRoot, "unsupported-surfaces.ndjson")),
      unknowns: repoRel(path.join(outRoot, "unknowns.ndjson")),
      renderPack: repoRel(path.join(outRoot, "render-pack/v1")),
      contextPackets: repoRel(path.join(outRoot, "context-packets")),
    },
    profile: args.profile,
    allowNetwork: args.allowNetwork,
    installMode: args.installMode,
    detectedSurfaceCounts: readJsonIfPresent(path.join(outRoot, "akasha-repo-detection.v0.json"))?.counts ?? { supported: 0, unsupported: 0, blocked: 0, unknown: 0 },
    supportedDispatchedCounts: { adapters: 0, renderPacks: 0, contextPackets: 0 },
    renderPackProduced: fs.existsSync(path.join(outRoot, "render-pack/v1/render_pack_manifest.v1.json")),
    contextPacketsProduced: fs.existsSync(path.join(outRoot, "context-packets/context-packet-manifest.v0.json")),
    machineReadable: {
      citable: false,
      flags: ["SCAN_INCOMPLETE"],
      citationStatus: "INCOMPLETE_SCAN",
      health: { suspect: false, pythonSymbols: 0, callsEdges: null, threshold: 500, reason: "Scan incomplete; health is not asserted." },
    },
    limitations: ["The scan ended incomplete. Partial artifacts may be usable for exploration but are not citable."],
    forbiddenClaimsNotMade: REPO_SCAN_FORBIDDEN_CLAIMS,
    generatedAt: new Date().toISOString(),
  };
  writeTerminalRepoScanManifest(outRoot, manifest);
  writeJson(path.join(outRoot, "scan-diagnostics", "terminal-state.v0.json"), contract);
  emitScanCompletion({ runRoot: outRoot, manifest, substrateDegraded: false, diagnostics: [diagnostic] });
}

function emptyDataInventoryReport(caveat: string): DataInventoryDiscoveryResult {
  return {
    objects: [],
    attributes: [],
    unknowns: [],
    report: {
      schemaVersion: "akasha.data_inventory_report.v0",
      generatedFromSourceReadOnly: true,
      objectCount: 0,
      attributeCount: 0,
      sqlFileCount: 0,
      unknownCount: 0,
      unknownReasonCounts: {},
      supportedDdlSubset: [],
      caveats: [caveat],
    },
  };
}

function mergeDataInventories(sqlInventory: DataInventoryDiscoveryResult, prismaInventory: DataInventoryDiscoveryResult): DataInventoryDiscoveryResult {
  const byQualified = new Map<string, RepoDataObject>();
  const attributesByKey = new Map<string, RepoDataAttribute>();
  for (const source of [sqlInventory, prismaInventory]) {
    for (const object of source.objects) {
      const existing = byQualified.get(object.qualified_name);
      if (!existing) {
        byQualified.set(object.qualified_name, { ...object, evidence_refs: [...object.evidence_refs], provenance: [...object.provenance] });
        continue;
      }
      if (existing.object_kind !== object.object_kind) {
        continue;
      }
      for (const evidenceRef of object.evidence_refs) {
        if (!existing.evidence_refs.includes(evidenceRef)) existing.evidence_refs.push(evidenceRef);
      }
      existing.provenance.push(...object.provenance);
    }
    for (const attribute of source.attributes) {
      const key = `${attribute.parent_qualified_name}.${attribute.attribute_name}`;
      const existing = attributesByKey.get(key);
      if (!existing) {
        const parent = byQualified.get(attribute.parent_qualified_name);
        attributesByKey.set(key, {
          ...attribute,
          parent_data_object_id: parent?.data_object_id || attribute.parent_data_object_id,
          evidence_refs: [...attribute.evidence_refs],
          provenance: [...attribute.provenance],
        });
        continue;
      }
      for (const evidenceRef of attribute.evidence_refs) {
        if (!existing.evidence_refs.includes(evidenceRef)) existing.evidence_refs.push(evidenceRef);
      }
      existing.provenance.push(...attribute.provenance);
    }
  }
  const objects = [...byQualified.values()].sort((a, b) => a.qualified_name.localeCompare(b.qualified_name));
  const attributes = [...attributesByKey.values()].sort((a, b) => a.parent_qualified_name.localeCompare(b.parent_qualified_name) || a.attribute_name.localeCompare(b.attribute_name));
  const unknowns = [...sqlInventory.unknowns, ...prismaInventory.unknowns];
  const unknownReasonCounts = unknowns.reduce<Record<string, number>>((acc, row) => {
    acc[row.reason] = (acc[row.reason] || 0) + 1;
    return acc;
  }, {});
  return {
    objects,
    attributes,
    unknowns,
    report: {
      schemaVersion: "akasha.data_inventory_report.v0",
      generatedFromSourceReadOnly: true,
      objectCount: objects.length,
      attributeCount: attributes.length,
      sqlFileCount: sqlInventory.report.sqlFileCount,
      unknownCount: unknowns.length,
      unknownReasonCounts,
      supportedDdlSubset: [...sqlInventory.report.supportedDdlSubset, ...prismaInventory.report.supportedDdlSubset],
      caveats: [
        ...sqlInventory.report.caveats,
        ...prismaInventory.report.caveats,
        "Inventory sources are merged by qualified DATA name when object kind matches; conflicting evidence remains unknown and is not treated as absence.",
      ],
      sourceCounts: {
        sql: { objects: sqlInventory.objects.length, attributes: sqlInventory.attributes.length, unknowns: sqlInventory.unknowns.length },
        prisma: { objects: prismaInventory.objects.length, attributes: prismaInventory.attributes.length, unknowns: prismaInventory.unknowns.length },
      },
    } as DataInventoryDiscoveryResult["report"] & { sourceCounts: Record<string, { objects: number; attributes: number; unknowns: number }> },
  };
}

function mergeAdapterDataObjects(base: DataInventoryDiscoveryResult, adapterObjects: any[], caveat: string, adapterAttributes: RepoDataAttribute[] = []): DataInventoryDiscoveryResult {
  const existing = new Map(base.objects.map((row) => [row.qualified_name, row]));
  const added = new Set<string>();
  for (const object of adapterObjects) {
    const qualified = String(object.qualified_name || `${object.schema_name || "public"}.${object.object_name}`);
    if (existing.has(qualified)) continue;
    added.add(String(object.data_object_id));
    existing.set(qualified, {
      data_object_id: String(object.data_object_id),
      schema_name: String(object.schema_name || qualified.split(".")[0] || "public"),
      object_name: String(object.object_name || qualified.split(".").pop() || qualified),
      qualified_name: qualified,
      object_kind: "table",
      ray_eligible: true,
      evidence_refs: Array.isArray(object.evidence_refs) ? object.evidence_refs.map(String) : [`repo-python-orm:data-object:${qualified}`],
      provenance: [{
        evidence_id: Array.isArray(object.evidence_refs) ? String(object.evidence_refs[0] || `repo-python-orm:data-object:${qualified}`) : `repo-python-orm:data-object:${qualified}`,
        source_file_ref: String(object.source_file_ref || "python_orm_model_inventory"),
        startLine: 1,
        startColumn: 1,
        discoveryMethod: "python_orm_model",
      }],
      source_family: "python_orm",
      ...(object.table_name_policy ? { table_name_policy: String(object.table_name_policy) } : {}),
      ...(typeof object.table_name_is_convention_derived === "boolean" ? { table_name_is_convention_derived: object.table_name_is_convention_derived } : {}),
    });
  }
  const objects = [...existing.values()].sort((a, b) => a.qualified_name.localeCompare(b.qualified_name));
  // Attributes come along only for objects this adapter introduced, so a star and its columns agree.
  const attributeKeys = new Set(base.attributes.map((row) => `${row.parent_qualified_name}.${row.attribute_name}`));
  const attributes = [...base.attributes];
  for (const attribute of adapterAttributes) {
    const key = `${attribute.parent_qualified_name}.${attribute.attribute_name}`;
    if (!added.has(attribute.parent_data_object_id) || attributeKeys.has(key)) continue;
    attributeKeys.add(key);
    attributes.push(attribute);
  }
  attributes.sort((a, b) => a.parent_qualified_name.localeCompare(b.parent_qualified_name) || a.attribute_name.localeCompare(b.attribute_name));
  return {
    ...base,
    objects,
    attributes,
    report: {
      ...base.report,
      objectCount: objects.length,
      attributeCount: attributes.length,
      caveats: Array.from(new Set([...(base.report.caveats || []), caveat])),
    },
  };
}

function runVersion(tool: string, args: string[], requiredFor: string[]): ToolchainCheck {
  try {
    const command = process.platform === "win32" && tool === "pnpm" ? "cmd" : tool;
    const finalArgs = process.platform === "win32" && tool === "pnpm" ? ["/c", "pnpm", ...args] : args;
    const result = spawnSync(command, finalArgs, { cwd: ROOT, encoding: "utf8", timeout: 15000 });
    if (result.status === 0) {
      const version = `${result.stdout || result.stderr}`.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
      return { tool, requiredFor, status: "available", ...(version ? { version } : {}), doesFailureBlock: [] };
    }
    return {
      tool,
      requiredFor,
      status: "missing",
      diagnostic: (result.stderr || result.stdout || `status=${result.status}`).trim(),
      doesFailureBlock: requiredFor,
    };
  } catch (error) {
    return {
      tool,
      requiredFor,
      status: "missing",
      diagnostic: error instanceof Error ? error.message : String(error),
      doesFailureBlock: requiredFor,
    };
  }
}

function buildToolchainReport(installMode: Args["installMode"], rustScanMode: Args["rustScanMode"], pythonScanMode: Args["pythonScanMode"], allowNetwork: boolean): ToolchainReport {
  const checks: ToolchainCheck[] = [
    runVersion("node", ["--version"], ["repo runner", "TypeScript scripts"]),
    runVersion("pnpm", ["--version"], ["Akasha package scripts"]),
    runVersion("git", ["--version"], ["GitHub/git URL source resolution when network is enabled"]),
    runVersion(process.platform === "win32" ? "python" : "python3", ["--version"], pythonScanMode === "build-scip" ? ["Python AST substrate", "Python SCIP build-scip orchestration"] : ["Python AST substrate"]),
    runVersion("docker", ["--version"], pythonScanMode === "build-scip" ? ["Python SCIP build-scip Docker/Linux sandbox"] : ["Python SCIP optional build-scip mode"]),
    runVersion("cargo", ["--version"], rustScanMode === "no-install" ? ["Rust substrate optional cargo modes"] : ["Rust substrate cargo-fetch/build-check mode"]),
    runVersion("rustc", ["--version"], rustScanMode === "build-check" ? ["Rust substrate build-check mode"] : ["Rust substrate optional build-check mode"]),
    runVersion(process.env.AKASHA_RUST_ANALYZER_PATH || "rust-analyzer", ["--version"], rustScanMode === "build-scip" ? ["Rust semantic SCIP provider"] : ["Rust optional semantic provider"]),
  ];
  return {
    schemaVersion: "akasha.toolchain_report.v0",
    installMode,
    noInstallDefault: installMode === "none",
    rustScanMode,
    pythonScanMode,
    networkAllowed: allowNetwork,
    buildExecutionAllowed: rustScanMode === "build-check" || pythonScanMode === "build-scip",
    checks,
    counts: {
      available: checks.filter((row) => row.status === "available").length,
      missing: checks.filter((row) => row.status === "missing").length,
      blocked: checks.filter((row) => row.status === "blocked").length,
      notChecked: checks.filter((row) => row.status === "not_checked").length,
    },
    caveats: [
      ...BASE_REPO_SCAN_CAVEATS,
      "Toolchain checks do not install tools or run scanned repo build scripts.",
      "Rust cargo-fetch and build-check modes are opt-in; no-install mode does not run cargo fetch or cargo check.",
    ],
  } as ToolchainReport & { rustScanMode: Args["rustScanMode"]; networkAllowed: boolean; buildExecutionAllowed: boolean };
}

function readOrchestratorParameterizationNote(): string {
  const p = path.join(ROOT, "scripts/akasha-adapter-orchestrator-v0.ts");
  if (!fs.existsSync(p)) return "ORCHESTRATOR_NOT_FOUND";
  const text = fs.readFileSync(p, "utf8");
  const fixtureResidue = text.includes("packets-prisma-orchestrated") || text.includes("adapter-test-prisma");
  return fixtureResidue ? "ORCHESTRATOR_NEEDS_PARAMETERIZATION" : "ORCHESTRATOR_AVAILABLE_FOR_FUTURE_DISPATCH";
}

function manifestVerdict(report: OrchestrationReport): RepoScanManifest["verdict"] {
  return report.verdict;
}

// A child that dies before printing its JSON (an exception, an out-of-memory) leaves stdout empty: its reason is the
// error line on stderr, reported instead of a bare exit status.
function childFailure(result: ReturnType<typeof spawnSync>): string {
  const lines = String(result.stderr || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return (lines.find((line) => /^([A-Z]\w*Error|Error)\b|^AKASHA_[A-Z_]+:/.test(line)) ?? lines.at(-1) ?? `exit ${result.status ?? result.signal}`).slice(0, 300);
}

function runTargetValidation(renderPackPath: string): { verdict: string; passed: boolean; diagnostic?: string; detail?: string } {
  const result = pnpmSpawn(["tsx", "scripts/validate-akasha-target-v0.ts", "--target", renderPackPath], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 60000,
  });
  try {
    const parsed = JSON.parse(result.stdout || "{}");
    const errors: string[] = [...(parsed.languageSubstrate?.errors ?? []), ...(parsed.dataRayCodeContexts?.errors ?? [])];
    const mismatches: any[] = parsed.counts?.countMismatches ?? [];
    const detail = errors.length ? `${errors.length} error(s), e.g. ${errors[0]}`
      : mismatches.length ? `count mismatch, e.g. ${mismatches[0].key} expected ${mismatches[0].expected} got ${mismatches[0].actual}` : undefined;
    return { verdict: parsed.verdict || `STATUS_${result.status}`, passed: result.status === 0 && parsed.verdict === "TARGET_VALIDATION_READY", ...(detail ? { detail } : {}), ...(result.status !== 0 ? { diagnostic: childFailure(result) } : {}) };
  } catch {
    return {
      verdict: `STATUS_${result.status}`,
      passed: false,
      diagnostic: (result.stderr || result.stdout || "").trim(),
    };
  }
}

function runContextPacketAssembly(renderPackPath: string, outDir: string): { verdict: string; produced: boolean; packetCount: number; diagnostic?: string } {
  const result = pnpmSpawn(["tsx", "scripts/build-agent-context-packets.ts", "--target", renderPackPath, "--out", outDir], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 60000,
  });
  try {
    const parsed = JSON.parse(result.stdout || "{}");
    const manifestPath = path.join(outDir, "context-packet-manifest.v0.json");
    const packetManifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")) : {};
    return {
      verdict: parsed.verdict || `STATUS_${result.status}`,
      produced: result.status === 0 && parsed.verdict === "MCP_PACKET_ASSEMBLER_READY" && fs.existsSync(manifestPath),
      packetCount: Number(packetManifest.packetCount || 0),
      ...(result.status !== 0 ? { diagnostic: childFailure(result) } : {}),
    };
  } catch {
    return {
      verdict: `STATUS_${result.status}`,
      produced: false,
      packetCount: 0,
      diagnostic: (result.stderr || result.stdout || "").trim(),
    };
  }
}

// Additive phase breadcrumbs for the orchestration spine's hang-guard. Writes enter/exit markers to
// <outRoot>/scan-diagnostics/phase-progress.v0.ndjson. Purely diagnostic: it never changes scan
// outputs, validation, or semantics. The orchestrator reads the last unpaired "enter" to localize a
// hang after killing a timed-out scan child.
function emitScanPhase(outRoot: string, phase: string, event: "enter" | "exit"): void {
  try {
    const dir = path.join(outRoot, "scan-diagnostics");
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "phase-progress.v0.ndjson"), `${JSON.stringify({ phase, event, ts: new Date().toISOString() })}\n`, "utf8");
  } catch { /* diagnostics are best-effort; never block the scan */ }
}

// Typed diagnostic for merge/substrate failures — emitted to a separate NDJSON so silent failures are visible.
function emitScanDiagnostic(outRoot: string, diagnostic: { kind: string; stack: string; [key: string]: unknown }): void {
  try {
    const dir = path.join(outRoot, "scan-diagnostics");
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "substrate-diagnostics.v0.ndjson"), `${JSON.stringify({ ...diagnostic, ts: new Date().toISOString() })}\n`, "utf8");
  } catch { /* diagnostics are best-effort */ }
}

async function main(): Promise<void> {
  // Set when a semantic overlay was killed/degraded; surfaced in scan output and exit code so a
  // tier downgrade can never pass as a clean run.
  let substrateDegraded = false;
  const args = parseArgs();
  const provisionalOut = args.out || path.join("topology", "repos", safeRepoSlug(args.repo!));
  const outRoot = assertSafeOutputRoot(provisionalOut);
  ensureOutputRoot(outRoot, args.force);
  // A prior run's expectations must never be read as this run's (a run that dies early writes none).
  fs.rmSync(path.join(outRoot, SCAN_EXPECTATIONS_FILE), { force: true });
  activeScanTerminalContext = { outRoot, args, resolved: null };
  emitScanPhase(outRoot, "source_resolve", "enter");
  const source = parseRepoSource(args.repo!);
  const resolved = resolveRepoSource(source, {
    allowNetwork: args.allowNetwork,
    installMode: args.installMode,
    cacheRoot: ".tmp/repo-source-cache",
  });
  activeScanTerminalContext.resolved = resolved;
  emitScanPhase(outRoot, "source_resolve", "exit");
  // One evidence census per scan (git ls-files, independent of detection): it sizes the phase budgets the stage
  // watchdog enforces and is the expectation baseline compared with what the scan produced.
  const evidenceCensus = takeEvidenceCensus(resolved.workingTreePath);
  startStageWatchdog({ runRoot: outRoot, budgets: stageBudgetsFromEnv(scanStageBudgetsMs(evidenceCensus.sourceFiles, Number(process.env.AKASHA_SCAN_STAGE_BUDGET_SCALE || 1))) });
  emitScanPhase(outRoot, "detection", "enter");

  const sourcePath = path.join(outRoot, "akasha-repo-source.v0.json");
  const detectionPath = path.join(outRoot, "akasha-repo-detection.v0.json");
  const toolchainPath = path.join(outRoot, "akasha-toolchain-report.v0.json");
  const unsupportedPath = path.join(outRoot, "unsupported-surfaces.ndjson");
  const unknownsPath = path.join(outRoot, "unknowns.ndjson");
  const dataInventoryRoot = path.join(outRoot, "data-inventory");
  const dataInventoryPath = path.join(dataInventoryRoot, "akasha-data-objects.json");
  const dataAttributesPath = path.join(dataInventoryRoot, "akasha-data-attributes.ndjson");
  const dataInventoryReportPath = path.join(dataInventoryRoot, "akasha-data-inventory-report.v0.json");
  const dataInventoryUnknownsPath = path.join(dataInventoryRoot, "data-inventory-unknowns.ndjson");
  const orchestrationPlanPath = path.join(outRoot, "akasha-orchestration-plan.v0.json");
  const dispatchResultsPath = path.join(outRoot, "adapter-dispatch-results.ndjson");
  const orchestrationReportPath = path.join(outRoot, "akasha-orchestration-report.v0.json");
  const capabilityReportPath = path.join(outRoot, "akasha-capability-report.v0.json");
  const capabilityEventsPath = path.join(outRoot, "capability-events.ndjson");
  const capabilityEvents: CapabilityEvent[] = [];

  const detection = resolved.checkoutMode === "not_performed" && !fs.existsSync(resolved.workingTreePath)
    ? {
        schemaVersion: "akasha.repo_detection.v0" as const,
        generatedFromSourceReadOnly: true as const,
        repo: { safeRepoSlug: resolved.safeRepoSlug, workingTreePath: resolved.workingTreePath },
        detections: [],
        counts: { supported: 0, unsupported: 0, blocked: resolved.warnings.length > 0 ? 1 : 0, unknown: 0 },
        caveats: BASE_REPO_SCAN_CAVEATS,
      }
    : detectRepoSurfaces(resolved);
  const unsupported = unsupportedSurfacesFromDetection(detection);
  const unknowns = unknownsFromDetection(detection);
  for (const warning of resolved.warnings) {
    unknowns.push({
      id: `unknown:repo-source:${warning.replace(/[^A-Za-z0-9_.-]+/g, "-")}`,
      kind: "repo source resolution",
      source: resolved.originalInput,
      reason: warning,
      evidenceRefs: ["akasha-repo-source.v0.json"],
      status: "unknown",
      consequence: "Repository source could not be fully resolved; no absence claim is allowed.",
    });
  }
  emitScanPhase(outRoot, "detection", "exit");
  emitScanPhase(outRoot, "toolchain_guard", "enter");
  const toolchain = buildToolchainReport(args.installMode, args.rustScanMode, args.pythonScanMode, args.allowNetwork);
  emitScanPhase(outRoot, "toolchain_guard", "exit");
  capabilityEvents.push({
    ...baseCapabilityEvent("repo-source-resolver", "ran", "Repo source was resolved or a source-resolution unknown was recorded."),
    outputArtifacts: [repoRel(sourcePath)],
    diagnostics: resolved.warnings,
  });
  capabilityEvents.push({
    ...baseCapabilityEvent("repo-detection", "ran", "Repo surfaces were detected from static repo files."),
    outputArtifacts: [repoRel(detectionPath)],
    evidenceRefs: detection.detections.flatMap((row) => row.evidenceRefs).slice(0, 40),
    unknownCount: detection.counts.unknown,
  });
  capabilityEvents.push({
    ...baseCapabilityEvent("toolchain-guard", "ran", "Toolchain availability was checked without installing dependencies."),
    outputArtifacts: [repoRel(toolchainPath)],
    unknownCount: toolchain.counts.missing + toolchain.counts.blocked,
  });
  const shouldDiscoverSqlDataInventory = detection.detections.some((row) => row.name === "Raw SQL files");
  const shouldDiscoverPrismaDataInventory = detection.detections.some((row) => row.name === "Prisma schema");
  const shouldDiscoverDataInventory = shouldDiscoverSqlDataInventory || shouldDiscoverPrismaDataInventory;
  const sqlDataInventory = shouldDiscoverSqlDataInventory
    ? discoverDataInventoryFromSql(resolved.workingTreePath)
    : emptyDataInventoryReport("SQL DATA inventory discovery did not run because no SQL schema source was detected.");
  const prismaDataInventory = shouldDiscoverPrismaDataInventory
    ? discoverDataInventoryFromPrisma(resolved.workingTreePath)
    : emptyDataInventoryReport("Prisma DATA inventory discovery did not run because no Prisma schema was detected.");
  emitScanPhase(outRoot, "data_inventory", "enter");
  let dataInventory = shouldDiscoverDataInventory
    ? mergeDataInventories(sqlDataInventory, prismaDataInventory)
    : emptyDataInventoryReport("DATA inventory discovery did not run because no supported schema source was detected.");
  let dataInventoryProduced = shouldDiscoverDataInventory;
  capabilityEvents.push({
    ...baseCapabilityEvent(
      "sql-data-inventory",
      shouldDiscoverSqlDataInventory ? "ran" : "skipped",
      shouldDiscoverSqlDataInventory ? "SQL schema files were detected and static SQL DATA inventory discovery ran." : "No SQL schema source was detected.",
    ),
    inputArtifacts: shouldDiscoverSqlDataInventory ? detection.detections.find((row) => row.name === "Raw SQL files")?.matchedFiles || [] : [],
    outputArtifacts: shouldDiscoverSqlDataInventory ? [repoRel(dataInventoryPath), repoRel(dataAttributesPath), repoRel(dataInventoryReportPath), repoRel(dataInventoryUnknownsPath)] : [],
    acceptedRayCount: 0,
    unknownCount: sqlDataInventory.report.unknownCount,
  });
  capabilityEvents.push({
    ...baseCapabilityEvent(
      "prisma-data-inventory",
      shouldDiscoverPrismaDataInventory ? "ran" : "skipped",
      shouldDiscoverPrismaDataInventory ? "A Prisma schema was detected and static Prisma DATA inventory discovery ran." : "No Prisma schema was detected.",
    ),
    inputArtifacts: shouldDiscoverPrismaDataInventory ? detection.detections.find((row) => row.name === "Prisma schema")?.matchedFiles || [] : [],
    outputArtifacts: shouldDiscoverPrismaDataInventory ? [repoRel(dataInventoryPath), repoRel(dataAttributesPath), repoRel(dataInventoryReportPath), repoRel(dataInventoryUnknownsPath)] : [],
    acceptedRayCount: 0,
    unknownCount: prismaDataInventory.report.unknownCount,
  });
  if (shouldDiscoverDataInventory) {
    writeJson(dataInventoryPath, dataInventory.objects);
    writeNdjson(dataAttributesPath, dataInventory.attributes);
    writeJson(dataInventoryReportPath, dataInventory.report);
    writeNdjson(dataInventoryUnknownsPath, dataInventory.unknowns);
    unknowns.push(...dataInventory.unknowns);
  }
  // Rust ORM DATA inventory discovery from static Rust source (Diesel table! macros, SeaORM
  // DeriveEntityModel). Table evidence is lexical/structural; merged into the DATA inventory so
  // Diesel/SeaORM dispatch can match query call-sites against it.
  let seaormEntities: NonNullable<RustOrmDiscovery["seaormEntities"]> = [];
  let rustOrmInventoryAdded = false;
  if (hasDetection(detection, "Rust Diesel")) {
    const d = discoverDieselInventory(resolved.workingTreePath);
    dataInventory.objects.push(...d.objects);
    dataInventory.attributes.push(...d.attributes);
    unknowns.push(...d.unknowns);
    rustOrmInventoryAdded = rustOrmInventoryAdded || d.objects.length > 0;
  }
  if (hasDetection(detection, "Rust SeaORM")) {
    const s = discoverSeaormInventory(resolved.workingTreePath);
    dataInventory.objects.push(...s.objects);
    dataInventory.attributes.push(...s.attributes);
    unknowns.push(...s.unknowns);
    seaormEntities = s.seaormEntities || [];
    rustOrmInventoryAdded = rustOrmInventoryAdded || s.objects.length > 0;
  }
  if (rustOrmInventoryAdded) {
    dataInventory.objects.sort((a, b) => a.qualified_name.localeCompare(b.qualified_name));
    (dataInventory.report as any).objectCount = dataInventory.objects.length;
    (dataInventory.report as any).attributeCount = dataInventory.attributes.length;
    (dataInventory.report.caveats ||= []).push("DATA inventory includes Rust ORM source-derived objects (Diesel table! macros / SeaORM DeriveEntityModel). Table evidence is lexical/structural, not runtime database proof.");
    writeJson(dataInventoryPath, dataInventory.objects);
    writeNdjson(dataAttributesPath, dataInventory.attributes);
    writeJson(dataInventoryReportPath, dataInventory.report);
    writeNdjson(dataInventoryUnknownsPath, dataInventory.unknowns);
    dataInventoryProduced = true;
  }
  emitScanPhase(outRoot, "data_inventory", "exit");
  emitScanPhase(outRoot, "capability_plan", "enter");
  const orchestrationPlan = buildAdapterPlanForResolvedRepo({ resolved, detection, toolchain, outRoot });
  emitScanPhase(outRoot, "capability_plan", "exit");
  emitScanPhase(outRoot, "data_dispatch", "enter");
  emitScanPhase(outRoot, "data_dispatch.plan_entries", "enter");
  const dispatchResults: AdapterDispatchResult[] = runEligibleAdapterPlanEntries(orchestrationPlan);
  emitScanPhase(outRoot, "data_dispatch.plan_entries", "exit");
  // A dispatch that did not run states the plan's actual reason (adapter id, support status, missing
  // inputs) instead of a guessed one; "DATA inventory not available" was reported even when the cause
  // was an unresolved adapter (candidateAdapterId "none").
  const dispatchNotRunReason = (surfaceName: string): string => {
    const entry = orchestrationPlan.entries.find((row) => row.surfaceName === surfaceName && row.adapterSlot === "data_bridge")
      || orchestrationPlan.entries.find((row) => row.surfaceName === surfaceName);
    if (!entry) return `${surfaceName} detected but no orchestration plan entry was produced.`;
    const missing = entry.missingInputs.length ? `; missing inputs: ${entry.missingInputs.join(", ")}` : "";
    return `${surfaceName} detected but dispatch did not run (adapter=${entry.candidateAdapterId}, status=${entry.supportStatus}, decision=${entry.dispatchDecision}${missing}): ${entry.reason}`;
  };
  const rawSqlEntry = orchestrationPlan.entries.find((entry) => entry.candidateAdapterId === "raw-sql" && entry.dispatchDecision === "run");
  let rawSqlAcceptedRayCount = 0;
  let rawSqlUnknownCount = 0;
  let rawSqlCandidateCount = 0;
  if (rawSqlEntry) {
    emitScanPhase(outRoot, "data_dispatch.raw_sql", "enter");
    const dispatch = runRepoRawSqlDispatch({
      repoRoot: resolved.workingTreePath,
      dataObjects: dataInventory.objects,
      outputRoot: path.join(outRoot, "adapter-outputs/raw-sql"),
      planEntryId: rawSqlEntry.id,
      evidenceRefs: rawSqlEntry.evidenceRefs,
    });
    emitScanPhase(outRoot, "data_dispatch.raw_sql", "exit");
    const index = dispatchResults.findIndex((row) => row.planEntryId === rawSqlEntry.id);
    if (index >= 0) dispatchResults[index] = dispatch.result;
    else dispatchResults.push(dispatch.result);
    rawSqlAcceptedRayCount = dispatch.summary.acceptedDataRays;
    rawSqlUnknownCount = dispatch.summary.unknowns;
    rawSqlCandidateCount = dispatch.summary.references;
    unknowns.push(...dispatch.unknowns);
  }
  capabilityEvents.push({
    ...baseCapabilityEvent(
      "raw-sql-dispatch",
      rawSqlEntry ? "ran" : hasDetection(detection, "Raw SQL files") ? "blocked" : "skipped",
      rawSqlEntry ? "Raw SQL repo dispatch ran against discovered DATA inventory." : hasDetection(detection, "Raw SQL files") ? dispatchNotRunReason("Raw SQL files") : "No Raw SQL files signal was detected.",
    ),
    inputArtifacts: rawSqlEntry ? [repoRel(dataInventoryPath)] : [],
    outputArtifacts: rawSqlEntry ? [repoRel(path.join(outRoot, "adapter-outputs/raw-sql/repo_raw_sql_data_rays.ndjson"))] : [],
    evidenceRefs: rawSqlEntry?.evidenceRefs || [],
    acceptedRayCount: rawSqlAcceptedRayCount,
    unknownCount: rawSqlUnknownCount,
  });
  const supabaseEntry = orchestrationPlan.entries.find((entry) => entry.candidateAdapterId === "supabase-postgres" && entry.dispatchDecision === "run");
  let supabaseAcceptedRayCount = 0;
  let supabaseUnknownCount = 0;
  if (supabaseEntry) {
    emitScanPhase(outRoot, "data_dispatch.supabase", "enter");
    const dispatch = runRepoSupabaseDispatch({
      repoRoot: resolved.workingTreePath,
      dataObjects: dataInventory.objects,
      outputRoot: path.join(outRoot, "adapter-outputs/supabase-postgres"),
      planEntryId: supabaseEntry.id,
      evidenceRefs: supabaseEntry.evidenceRefs,
    });
    const index = dispatchResults.findIndex((row) => row.planEntryId === supabaseEntry.id);
    if (index >= 0) dispatchResults[index] = dispatch.result;
    else dispatchResults.push(dispatch.result);
    supabaseAcceptedRayCount = dispatch.summary.acceptedDataRays;
    supabaseUnknownCount = dispatch.summary.unknowns;
    unknowns.push(...dispatch.unknowns);
    emitScanPhase(outRoot, "data_dispatch.supabase", "exit");
  }
  capabilityEvents.push({
    ...baseCapabilityEvent(
      "supabase-postgres-dispatch",
      supabaseEntry ? "ran" : hasDetection(detection, "Supabase JS") ? "blocked" : "skipped",
      supabaseEntry ? "Supabase/PostgREST repo dispatch ran against discovered DATA inventory." : hasDetection(detection, "Supabase JS") ? dispatchNotRunReason("Supabase JS") : "No Supabase JS signal was detected.",
    ),
    inputArtifacts: supabaseEntry ? [repoRel(dataInventoryPath)] : [],
    outputArtifacts: supabaseEntry ? [
      repoRel(path.join(outRoot, "adapter-outputs/supabase-postgres/repo_supabase_data_rays.ndjson")),
      repoRel(path.join(outRoot, "adapter-outputs/supabase-postgres/repo_supabase_rpc_rays.ndjson")),
    ] : [],
    evidenceRefs: supabaseEntry?.evidenceRefs || [],
    acceptedRayCount: supabaseAcceptedRayCount,
    unknownCount: supabaseUnknownCount,
  });
  // Prisma call-site dispatch: literal prisma.<model>.<op>() / tx.<model>.<op>() -> DATA rays, matched
  // against the discovered Prisma DATA inventory. Runs whenever the Prisma data_bridge surface is
  // detected and DATA inventory is available (the dispatch_ready plan entry). Its placeholder dispatch
  // row is replaced with the real result, mirroring the raw-sql/supabase wiring.
  const prismaEntry = orchestrationPlan.entries.find((entry) => entry.candidateAdapterId === "prisma" && entry.adapterSlot === "data_bridge" && entry.dispatchDecision === "run");
  let prismaAcceptedRayCount = 0;
  let prismaUnknownCount = 0;
  let prismaDispatchProduced = false;
  let prismaDispatchSummary: ReturnType<typeof runRepoPrismaDispatch>["summary"] | null = null;
  if (prismaEntry && shouldDiscoverPrismaDataInventory) {
    emitScanPhase(outRoot, "data_dispatch.prisma", "enter");
    const dispatch = runRepoPrismaDispatch({
      repoRoot: resolved.workingTreePath,
      dataObjects: dataInventory.objects,
      outputRoot: path.join(outRoot, "adapter-outputs/prisma"),
      planEntryId: prismaEntry.id,
      evidenceRefs: prismaEntry.evidenceRefs,
    });
    emitScanPhase(outRoot, "data_dispatch.prisma", "exit");
    const index = dispatchResults.findIndex((row) => row.planEntryId === prismaEntry.id);
    if (index >= 0) dispatchResults[index] = dispatch.result;
    else dispatchResults.push(dispatch.result);
    prismaAcceptedRayCount = dispatch.summary.acceptedDataRays;
    prismaUnknownCount = dispatch.summary.unknowns;
    prismaDispatchProduced = true;
    prismaDispatchSummary = dispatch.summary;
    unknowns.push(...dispatch.unknowns);
  }
  capabilityEvents.push({
    ...baseCapabilityEvent(
      "prisma-data-bridge",
      prismaDispatchProduced ? "ran" : hasDetection(detection, "Prisma") ? "blocked" : "skipped",
      prismaDispatchProduced
        ? "Prisma call-site repo dispatch ran against discovered Prisma DATA inventory (literal prisma.<model>.<op> and transaction-client tx.<model>.<op>)."
        : hasDetection(detection, "Prisma")
        ? dispatchNotRunReason("Prisma")
        : "No Prisma signal was detected.",
    ),
    inputArtifacts: prismaDispatchProduced ? [repoRel(dataInventoryPath)] : [],
    outputArtifacts: prismaDispatchProduced ? [repoRel(path.join(outRoot, "adapter-outputs/prisma/repo_prisma_data_rays.ndjson"))] : [],
    evidenceRefs: prismaEntry?.evidenceRefs || [],
    acceptedRayCount: prismaAcceptedRayCount,
    unknownCount: prismaUnknownCount,
    diagnostics: prismaDispatchSummary ? [
      `schemaModels=${prismaDispatchSummary.schemaModelCount}`,
      `prismaClientRays=${prismaDispatchSummary.prismaClientRays}`,
      `txClientRays=${prismaDispatchSummary.txClientRays}`,
      `dynamicModelAccessor=${prismaDispatchSummary.dynamicModelAccessor}`,
      `unresolvedReceiver=${prismaDispatchSummary.unresolvedReceiver}`,
      `rawQueryUnmapped=${prismaDispatchSummary.rawQueryUnmapped}`,
      "dataEvidenceSubstrateBacked=false; scip_typescript backs only the enclosing-symbol code context.",
    ] : [],
  });
  const rustSqlxEntry = orchestrationPlan.entries.find((entry) => entry.candidateAdapterId === "rust-sqlx" && entry.dispatchDecision === "run");
  let rustSqlxAcceptedRayCount = 0;
  let rustSqlxUnknownCount = 0;
  if (rustSqlxEntry) {
    emitScanPhase(outRoot, "data_dispatch.rust_sqlx", "enter");
    const dispatch = runRepoRustSqlxDispatch({
      repoRoot: resolved.workingTreePath,
      dataObjects: dataInventory.objects,
      outputRoot: path.join(outRoot, "adapter-outputs/rust-sqlx"),
      planEntryId: rustSqlxEntry.id,
      evidenceRefs: rustSqlxEntry.evidenceRefs,
    });
    emitScanPhase(outRoot, "data_dispatch.rust_sqlx", "exit");
    const index = dispatchResults.findIndex((row) => row.planEntryId === rustSqlxEntry.id);
    if (index >= 0) dispatchResults[index] = dispatch.result;
    else dispatchResults.push(dispatch.result);
    rustSqlxAcceptedRayCount = dispatch.summary.acceptedDataRays;
    rustSqlxUnknownCount = dispatch.summary.unknowns;
    unknowns.push(...dispatch.unknowns);
  }
  capabilityEvents.push({
    ...baseCapabilityEvent(
      "rust-sqlx-data-bridge",
      rustSqlxEntry ? "ran" : hasDetection(detection, "Rust SQLx") ? (shouldDiscoverDataInventory ? "blocked" : "blocked") : "skipped",
      rustSqlxEntry
        ? "Rust SQLx lexical repo dispatch ran against discovered DATA inventory."
        : hasDetection(detection, "Rust SQLx") && !shouldDiscoverDataInventory
        ? "Rust SQLx detected but dispatch was blocked because no DATA inventory was available."
        : hasDetection(detection, "Rust SQLx")
        ? dispatchNotRunReason("Rust SQLx")
        : "No Rust SQLx signal was detected.",
    ),
    inputArtifacts: rustSqlxEntry ? [repoRel(dataInventoryPath)] : [],
    outputArtifacts: rustSqlxEntry ? [repoRel(path.join(outRoot, "adapter-outputs/rust-sqlx/repo_rust_sqlx_data_rays.ndjson"))] : [],
    evidenceRefs: rustSqlxEntry?.evidenceRefs || [],
    acceptedRayCount: rustSqlxAcceptedRayCount,
    unknownCount: rustSqlxUnknownCount,
    diagnostics: ["substrateBacked=false", "Lexical SQLx bridge does not require Rust semantic substrate."],
  });
  let dieselAcceptedRayCount = 0;
  let dieselUnknownCount = 0;
  let dieselDispatchProduced = false;
  if (hasDetection(detection, "Rust Diesel")) {
    emitScanPhase(outRoot, "data_dispatch.diesel", "enter");
    const dispatch = runRepoDieselDispatch({
      repoRoot: resolved.workingTreePath,
      dataObjects: dataInventory.objects,
      outputRoot: path.join(outRoot, "adapter-outputs/rust-diesel"),
      planEntryId: "repo-rust-diesel",
      evidenceRefs: detection.detections.find((row) => row.name === "Rust Diesel")?.evidenceRefs || [],
    });
    emitScanPhase(outRoot, "data_dispatch.diesel", "exit");
    dieselAcceptedRayCount = dispatch.summary.acceptedDataRays;
    dieselUnknownCount = dispatch.summary.unknowns;
    dieselDispatchProduced = true;
    unknowns.push(...dispatch.unknowns);
  }
  capabilityEvents.push({
    ...baseCapabilityEvent(
      "rust-diesel-data-bridge",
      dieselDispatchProduced ? "ran" : "skipped",
      dieselDispatchProduced
        ? "Diesel lexical table! inventory and static query-site dispatch ran against discovered DATA inventory."
        : "No Diesel signal was detected.",
    ),
    inputArtifacts: dieselDispatchProduced ? [repoRel(dataInventoryPath)] : [],
    outputArtifacts: dieselDispatchProduced ? [repoRel(path.join(outRoot, "adapter-outputs/rust-diesel"))] : [],
    acceptedRayCount: dieselAcceptedRayCount,
    unknownCount: dieselUnknownCount,
    diagnostics: ["dataEvidenceSubstrateBacked=false", "Diesel table evidence is lexical table! macro source; scip_rust only backs enclosing-symbol code context."],
  });
  let seaormAcceptedRayCount = 0;
  let seaormUnknownCount = 0;
  let seaormDispatchProduced = false;
  if (hasDetection(detection, "Rust SeaORM")) {
    emitScanPhase(outRoot, "data_dispatch.seaorm", "enter");
    const dispatch = runRepoSeaormDispatch({
      repoRoot: resolved.workingTreePath,
      dataObjects: dataInventory.objects,
      seaormEntities,
      outputRoot: path.join(outRoot, "adapter-outputs/rust-seaorm"),
      planEntryId: "repo-rust-seaorm",
      evidenceRefs: detection.detections.find((row) => row.name === "Rust SeaORM")?.evidenceRefs || [],
    });
    emitScanPhase(outRoot, "data_dispatch.seaorm", "exit");
    seaormAcceptedRayCount = dispatch.summary.acceptedDataRays;
    seaormUnknownCount = dispatch.summary.unknowns;
    seaormDispatchProduced = true;
    unknowns.push(...dispatch.unknowns);
  }
  capabilityEvents.push({
    ...baseCapabilityEvent(
      "rust-seaorm-data-bridge",
      seaormDispatchProduced ? "ran" : "skipped",
      seaormDispatchProduced
        ? "SeaORM structural entity inventory and static query-site dispatch ran against discovered DATA inventory."
        : "No SeaORM signal was detected.",
    ),
    inputArtifacts: seaormDispatchProduced ? [repoRel(dataInventoryPath)] : [],
    outputArtifacts: seaormDispatchProduced ? [repoRel(path.join(outRoot, "adapter-outputs/rust-seaorm"))] : [],
    acceptedRayCount: seaormAcceptedRayCount,
    unknownCount: seaormUnknownCount,
    diagnostics: ["dataEvidenceSubstrateBacked=false", "SeaORM table evidence is structural DeriveEntityModel source; scip_rust only backs enclosing-symbol code context."],
  });
  let orchestrationReport = buildOrchestrationReport(orchestrationPlan, dispatchResults);
  unknowns.push(...orchestrationUnknowns(orchestrationPlan));
  let acceptedRayCountTotal = rawSqlAcceptedRayCount + supabaseAcceptedRayCount + prismaAcceptedRayCount + rustSqlxAcceptedRayCount + dieselAcceptedRayCount + seaormAcceptedRayCount;
  const orchestratorStatus = readOrchestratorParameterizationNote();
  const blockedCount = toolchain.counts.missing + detection.counts.blocked + orchestrationReport.dispatchBlockedCount;
  emitScanPhase(outRoot, "data_dispatch", "exit");
  emitScanPhase(outRoot, "language_substrate", "enter");
  // Pass 3 merged-substrate migration: Python AST base and scip_python overlay are written to
  // SEPARATE directories and merged into the active merged/v1 consumer path. The in-place
  // enrichment is reproduced by enriching a COPY of base (the overlay), never base itself.
  const pythonBasePath = path.join(outRoot, "language-substrate/python/base/v1");
  const pythonOverlayPath = path.join(outRoot, "language-substrate/python/scip-overlay/v1");
  const pythonSubstratePath = path.join(outRoot, "language-substrate/python/merged/v1"); // active consumer path
  let pythonSubstrateSummary: any = null;
  let pythonScipIndexReport: any = null;
  let pythonScipEnrichmentReport: any = null;
  let pythonScipReady = false;
  // Python AST substrate scale-honesty tracking (Behemoth Substrate Timeout v0): the AST base build is the
  // upstream gate for scip_python -> Django/SQLAlchemy dispatch. On a behemoth it can exceed a fixed timeout;
  // we record the scale-aware timeout used, the elapsed time, and a TYPED outcome so a timeout is reported as
  // a timeout (not a generic parse failure) and propagates as blocked-upstream (not fixture-bound).
  let pythonAstStatus: PythonAstSubstrateStatus = "PYTHON_AST_SUBSTRATE_BLOCKED";
  let pythonAstTimeoutPolicy: AstTimeoutPolicy | null = null;
  let pythonAstElapsedMs = 0;
  let pythonFileCount = 0;
  let pythonAstOutcomeReason = "python toolchain unavailable or no Python detected";
  let pythonAstTimedOut = false;
  // Scale-aware Node heap for the Python SEMANTIC stages (scip index / enrichment / merge). Default Node
  // heap OOMs at behemoth scale and silently zeroed the merged consumer; sized from file/ref counts.
  let pythonScipHeapPolicy: PythonHeapPolicy | null = null;
  let pythonMergeHeapPolicy: PythonHeapPolicy | null = null;
  // When non-null, the Python semantic substrate was UNAVAILABLE because an upstream step failed; this is the
  // blocked-upstream reason propagated to data coverage for Python ORM adapters (NOT fixture-bound).
  let pythonSubstrateUpstreamBlock: { reason: string; detail: string } | null = null;
  // Semantic Python is the default; the AST tier serves alone only when it is turned off or cannot run.
  const pythonSemanticRequested = args.pythonScanMode !== "ast";
  let pythonSemanticFailure: string | null = null;
  let pythonSemanticStageOom: string | null = null;
  const pythonToolName = process.platform === "win32" ? "python" : "python3";
  if (hasDetection(detection, "Python") && toolAvailable(toolchain, pythonToolName)) {
    // Anti-shadow: remove any stale legacy python/v1 from a prior pre-migration scan.
    fs.rmSync(path.join(outRoot, "language-substrate/python/v1"), { recursive: true, force: true });
    // Scale-aware AST timeout: derive from the python file count (explicit --python-ast-timeout-ms /
    // AKASHA_PYTHON_AST_TIMEOUT_MS overrides). The fixed 120s cap killed Sentry (needs ~242s) -> collapse.
    pythonFileCount = countPythonFiles(resolved.workingTreePath);
    pythonAstTimeoutPolicy = computePythonAstTimeoutMs({ pythonFileCount, overrideMs: args.pythonAstTimeoutMs });
    // AST observation runs into base/v1 (never mutated by SCIP).
    const astStart = Date.now();
    const pythonCmd = process.platform === "win32" ? "python" : "python3";
    // Packaged mode ships the builder as a dist asset (absolute path); dev mode resolves it relative to cwd.
    const pyBuilder = pkgRuntime.assetFor("build-python-language-substrate-v0.py") || "scripts/build-python-language-substrate-v0.py";
    const pythonRun = spawnSync(pythonCmd, [pyBuilder, "--", "--repo", resolved.workingTreePath, "--out", pythonBasePath], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: pythonAstTimeoutPolicy.timeoutMs,
    });
    pythonAstElapsedMs = Date.now() - astStart;
    const baseSummaryPath = path.join(pythonBasePath, "language_substrate_summary.json");
    const astOutcome = classifyPythonAstOutcome({
      toolAvailable: true,
      spawnStatus: pythonRun.status,
      spawnSignal: pythonRun.signal ? String(pythonRun.signal) : null,
      spawnErrorCode: (pythonRun.error as any)?.code ?? null,
      summaryExists: fs.existsSync(baseSummaryPath),
    });
    pythonAstStatus = astOutcome.astStatus;
    pythonAstTimedOut = astOutcome.timedOut;
    pythonAstOutcomeReason = astOutcome.reason;
    if (astOutcome.astStatus === "PYTHON_AST_SUBSTRATE_READY") {
      const baseSummary = JSON.parse(fs.readFileSync(baseSummaryPath, "utf8"));
      const baseRefCount = Number(baseSummary?.counts?.references || 0);
      // Scale-aware Node heap for the Python semantic stages (Large-Repo Heap Provisioning v0). Behemoth
      // (Sentry: 8k+ files / >1.5M refs) needs >=9216MB; default heap OOMs and zeroed the merged consumer.
      pythonScipHeapPolicy = computePythonNodeHeapMb({ pythonFileCount, referenceCount: baseRefCount, overrideMb: args.pythonNodeHeapMb, stage: "scip_index" });
      pythonMergeHeapPolicy = computePythonNodeHeapMb({ pythonFileCount, referenceCount: baseRefCount, overrideMb: args.pythonNodeHeapMb, stage: "merge" });
      const enrichmentHeapPolicy = computePythonNodeHeapMb({ pythonFileCount, referenceCount: baseRefCount, overrideMb: args.pythonNodeHeapMb, stage: "enrichment" });
      const enrichEnv = { ...process.env, NODE_OPTIONS: nodeOptionsForHeap(enrichmentHeapPolicy.heapMb, process.env.NODE_OPTIONS) };
      const mergeEnv = { ...process.env, NODE_OPTIONS: nodeOptionsForHeap(pythonMergeHeapPolicy.heapMb, process.env.NODE_OPTIONS) };
      let overlayReady = false;
      if (pythonSemanticRequested) {
        // scip_python index generation writes into scip-overlay/v1 (never over base). Native by default; the
        // Docker provider (memory cap, dependency install) only for an explicit --python-scan-mode build-scip.
        const scipRun = pnpmSpawn([
          "tsx", "scripts/build-python-scip-index-repo-v0.ts", "--",
          "--repo", resolved.workingTreePath,
          "--out", pythonOverlayPath,
          "--python-scan-mode", args.pythonScanMode,
          "--allow-network", String(args.allowNetwork),
          ...(args.pythonScanMode === "build-scip" ? ["--trusted-build", "true"] : []),
          "--python-node-heap-mb", String(pythonScipHeapPolicy.heapMb),
          "--python-file-count", String(pythonFileCount),
          ...(args.pythonScipEnvironment ? ["--python-scip-environment", args.pythonScipEnvironment] : []),
        ], { cwd: ROOT, encoding: "utf8", timeout: 1_900_000 });
        const scipIndexReportPath = path.join(pythonOverlayPath, "python-scip-index-report.v0.json");
        if (fs.existsSync(scipIndexReportPath)) pythonScipIndexReport = JSON.parse(fs.readFileSync(scipIndexReportPath, "utf8"));
        if (scipRun.status === 0 && fs.existsSync(path.join(pythonOverlayPath, "index.scip"))) {
          // Seed the overlay with a COPY of the AST rows, then run the UNCHANGED enrichment binary
          // against the copy. base/v1 stays pristine; resolution semantics are reproduced exactly.
          for (const name of [
            "language_files.ndjson", "language_imports.ndjson", "language_symbols.ndjson",
            "language_references.ndjson", "language_calls.ndjson", "language_assignments.ndjson",
            "language_unknowns.ndjson", "language_substrate_summary.json",
          ]) {
            const src = path.join(pythonBasePath, name);
            if (fs.existsSync(src)) fs.copyFileSync(src, path.join(pythonOverlayPath, name));
          }
          const targetShimRoot = path.join(outRoot, "_python-scip-enrichment-target");
          fs.mkdirSync(targetShimRoot, { recursive: true });
          writeJson(path.join(targetShimRoot, "akasha-build-manifest.v0.json"), {
            schemaVersion: "akasha.build_manifest.v0",
            languageSubstrate: { root: "../language-substrate/python/scip-overlay/v1" },
          });
          const enrichmentRun = pnpmSpawn([
            "tsx", "scripts/build-python-scip-substrate-enrichment-v0-1.ts", "--",
            "--repo", resolved.workingTreePath,
            "--target", targetShimRoot,
            "--index", path.join(pythonOverlayPath, "index.scip"),
            // Scale-aware heap: the enrichment loads the whole index.scip + builds occurrence Maps over every
            // occurrence (~2.13M on Sentry) — the default-heap OOM here is what zeroed the merged consumer.
          ], { cwd: ROOT, encoding: "utf8", timeout: 600_000, env: enrichEnv });
          if (isNodeOutOfMemory(String(enrichmentRun.stderr || ""))) pythonSemanticStageOom = "PYTHON_SEMANTIC_OUT_OF_MEMORY: enrichment";
          const provenancePath = path.join(pythonOverlayPath, "akasha-language-substrate-provenance.v0.json");
          if (fs.existsSync(provenancePath)) pythonScipEnrichmentReport = JSON.parse(fs.readFileSync(provenancePath, "utf8"));
          overlayReady = enrichmentRun.status === 0 && pythonScipEnrichmentReport?.counts?.substrateRowsScipResolved > 0;
        }
      }
      // Merge AST base + (scip overlay when ready) into the active merged/v1 path. Scale-aware heap: the
      // merge reads base + enriched reference/call rows (2.3M+ on Sentry) — default heap zeroed the consumer.
      const mergedRun = pnpmSpawn([
        "tsx", "scripts/build-python-merged-substrate-v0.ts", "--",
        "--base", pythonBasePath,
        ...(overlayReady ? ["--overlay", pythonOverlayPath] : []),
        "--out", pythonSubstratePath,
        "--repo", resolved.workingTreePath,
        "--python-scan-mode", args.pythonScanMode,
      ], { cwd: ROOT, encoding: "utf8", timeout: 600_000, env: mergeEnv });
      // Merge failure diagnostic: detect silent merge failures that previously hid Bug 1.
      if (pythonSemanticRequested && isNodeOutOfMemory(String(mergedRun.stderr || ""))) pythonSemanticStageOom = "PYTHON_SEMANTIC_OUT_OF_MEMORY: merge";
      if (mergedRun.status !== 0) {
        emitScanDiagnostic(outRoot, { kind: "merge_failed", stack: "python", exitCode: mergedRun.status, reason: mergedRun.status === null ? "timeout_or_signal" : "nonzero_exit", timeout: 600_000, stderr: String(mergedRun.stderr || "").slice(0, 500) });
      }
      const summaryPath = path.join(pythonSubstratePath, "language_substrate_summary.json");
      if (!fs.existsSync(summaryPath) && mergedRun.status === 0) {
        emitScanDiagnostic(outRoot, { kind: "merge_output_missing", stack: "python", expectedPath: summaryPath });
      }
      if (fs.existsSync(summaryPath)) pythonSubstrateSummary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
      // CONSUMER-view readiness vs full-CONTRACT readiness (Partial-Merged Delivery v0). The merged builder
      // always writes the cheap consumer view; the heavy Pass-1 contract may be skipped at scale. The leg is
      // "delivered" (calls-build + change_criterion_context can run) when the consumer view is ready, even if
      // the contract was skipped — that is NOT a block.
      const mergedTimedOut = (mergedRun.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || (mergedRun.status === null && !!mergedRun.signal);
      const pythonConsumerViewReady = Boolean(pythonSubstrateSummary?.consumerViewReady) && pythonSubstrateSummary?.substrateEvidenceTier === "scip_python";
      const pythonMergedContractReady = Boolean(pythonSubstrateSummary?.mergedContractReady);
      const pythonScipConsumerReady = overlayReady && pythonConsumerViewReady;
      // The leg counts as ready when the (possibly partial) scip consumer view is usable.
      pythonScipReady = pythonScipConsumerReady;
      // Honest block reason: only call it an enrichment-zero block when enrichment genuinely resolved nothing.
      const pythonScipBlockReason = !overlayReady
        ? (Number(pythonScipEnrichmentReport?.counts?.substrateRowsScipResolved || 0) > 0 ? "blocked_merged_assembly_pre_overlay" : "blocked_enrichment_no_resolved_rows")
        : pythonScipConsumerReady ? "none"
        : mergedTimedOut ? "blocked_merged_assembly_timeout"
        : !pythonSubstrateSummary ? "blocked_consumer_view_missing"
        : "blocked_merged_assembly_scale";

      capabilityEvents.push({
        ...baseCapabilityEvent("python-language-ast", "ran", "Python AST language substrate ran with static ast parsing only (base/v1)."),
        inputArtifacts: ["python_source"],
        outputArtifacts: [repoRel(pythonSubstratePath)],
        unknownCount: Number(pythonSubstrateSummary?.counts?.unknowns || 0),
        diagnostics: [`astStatus=${pythonAstStatus}`, `astTimeoutMs=${pythonAstTimeoutPolicy?.timeoutMs}`, `astElapsedMs=${pythonAstElapsedMs}`, `pythonFileCount=${pythonFileCount}`, `astTimeoutBasis=${pythonAstTimeoutPolicy?.basis}`,
          // base = the real AST output; merged = the served consumer (can read lower if the merge degraded at scale).
          `baseFiles=${baseSummary?.counts?.files || 0}`, `baseSymbols=${baseSummary?.counts?.symbols || 0}`, `baseReferences=${baseSummary?.counts?.references || 0}`, `baseCalls=${baseSummary?.counts?.calls || 0}`,
          `mergedFiles=${pythonSubstrateSummary?.counts?.files || 0}`, `mergedSymbols=${pythonSubstrateSummary?.counts?.symbols || 0}`, `mergedReferences=${pythonSubstrateSummary?.counts?.references || 0}`],
      });
      // build-scip requested + AST ready but SCIP overlay did NOT reach scip_python -> blocked UPSTREAM at the
      // semantic substrate (a real overlay/index/emit failure), NOT a fixture-bound adapter. Propagated to data coverage.
      if (pythonSemanticRequested && !pythonScipReady) {
        pythonSemanticFailure = pythonScipIndexReport?.blockedReason || pythonSemanticStageOom || pythonScipBlockReason;
        // Report the BASE (AST) reference count — the real AST output — not the merged consumer count.
        // The honest block reason distinguishes a genuine enrichment-zero from a downstream merged-assembly
        // scale/timeout failure (the prior misleading default conflated them).
        const baseRefs = Number(baseSummary?.counts?.references || pythonSubstrateSummary?.counts?.references || 0);
        pythonSubstrateUpstreamBlock = {
          reason: "python_scip_overlay_not_ready",
          detail: `Python AST substrate built (${baseRefs} references); scip consumer view not ready (blockedReason=${pythonScipIndexReport?.blockedReason || pythonScipBlockReason})`,
        };
      }
      if (pythonSemanticRequested) {
        const provenancePath = path.join(pythonOverlayPath, "akasha-language-substrate-provenance.v0.json");
        const contractNote = pythonScipConsumerReady && !pythonMergedContractReady
          ? " (Pass-1 merged contract skipped at scale; enriched consumer view delivered for bounded file/symbol context — partial, canPresentAsCompleteGraph:false)" : "";
        capabilityEvents.push({
          ...baseCapabilityEvent(
            "python-scip-language-substrate",
            pythonScipConsumerReady ? "ran" : "blocked",
            pythonScipConsumerReady
              ? `Python SCIP build-scip enrichment ran in explicit trusted mode; enriched consumer view delivered to merged/v1${contractNote}.`
              : `Python SCIP build-scip was requested but the scip consumer view was not delivered (${pythonScipBlockReason}).`,
          ),
          inputArtifacts: [repoRel(pythonBasePath)],
          outputArtifacts: pythonScipConsumerReady ? [repoRel(path.join(pythonSubstratePath, "index.scip")), repoRel(provenancePath)] : [],
          unknownCount: Number(pythonScipEnrichmentReport?.counts?.substrateRowsScipMissing || 0),
          diagnostics: [
            `pythonScanMode=${args.pythonScanMode}`,
            `installRan=${Boolean(pythonScipIndexReport?.installRan)}`,
            `sandboxMode=${pythonScipIndexReport?.sandboxMode || "unknown"}`,
            `indexVerdict=${pythonScipIndexReport?.verdict || "unknown"}`, `semanticFilesSkipped=${(pythonScipIndexReport?.skippedFiles ?? []).length}`,
            `substrateRowsScipResolved=${Number(pythonScipEnrichmentReport?.counts?.substrateRowsScipResolved || 0)}`,
            `consumerViewReady=${pythonConsumerViewReady}`,
            `mergedContractReady=${pythonMergedContractReady}`,
            `mergedContract=${pythonSubstrateSummary?.mergedContract || "unknown"}`,
            `mergedTimedOut=${mergedTimedOut}`,
            `blockedReason=${pythonScipIndexReport?.blockedReason || pythonScipBlockReason}`,
          ],
        });
      }
    } else {
      // The AST base did NOT produce a substrate. Distinguish a TIMEOUT (killed by the scale-aware cap)
      // from a genuine build FAILURE — never fold a timeout into a generic "parse failure". This is the
      // upstream blocker that gates scip_python and (transitively) Django/SQLAlchemy dispatch.
      const stderrSnippet = (pythonRun.stderr || pythonRun.stdout || "").trim().slice(0, 800);
      const remediation = astTimeoutRemediation(args.repo || resolved.workingTreePath, pythonAstTimeoutPolicy?.timeoutMs ?? 0);
      if (pythonAstTimedOut) {
        pythonSubstrateUpstreamBlock = {
          reason: "python_ast_timed_out",
          detail: `Python AST substrate build timed out after ${pythonAstElapsedMs}ms (timeout=${pythonAstTimeoutPolicy?.timeoutMs}ms, ${pythonFileCount} python files). ${remediation}`,
        };
      } else {
        pythonSubstrateUpstreamBlock = {
          reason: "python_ast_failed",
          detail: `Python AST substrate build did not produce a parseable summary (${pythonAstOutcomeReason}).`,
        };
      }
      capabilityEvents.push({
        ...baseCapabilityEvent(
          "python-language-ast",
          "blocked",
          pythonAstTimedOut
            ? `Python AST substrate build TIMED OUT at behemoth scale (${pythonAstElapsedMs}ms elapsed vs ${pythonAstTimeoutPolicy?.timeoutMs}ms timeout, ${pythonFileCount} python files). Raise --python-ast-timeout-ms and rescan; the SCIP overlay and Django/SQLAlchemy dispatch were gated on this and did not run.`
            : `Python AST substrate build failed: ${pythonAstOutcomeReason}.`,
        ),
        diagnostics: [
          `astStatus=${pythonAstStatus}`,
          `timedOut=${pythonAstTimedOut}`,
          `astTimeoutMs=${pythonAstTimeoutPolicy?.timeoutMs}`,
          `astElapsedMs=${pythonAstElapsedMs}`,
          `pythonFileCount=${pythonFileCount}`,
          `processStatus=${pythonRun.status}`,
          `processSignal=${pythonRun.signal ?? "none"}`,
          `processErrorCode=${(pythonRun.error as any)?.code ?? "none"}`,
          ...(pythonAstTimedOut ? [`remediation=${remediation}`] : []),
          ...(stderrSnippet ? [`stderr=${stderrSnippet}`] : []),
        ],
      });
      if (pythonSemanticRequested) {
        pythonSemanticFailure = "PYTHON_SEMANTIC_NO_SYNTAX_BASE";
        capabilityEvents.push({
          ...baseCapabilityEvent("python-scip-language-substrate", "blocked", `Python semantic indexing was gated on the Python AST substrate, which ${pythonAstTimedOut ? "timed out" : "failed"}; the SCIP overlay was not attempted.`),
          diagnostics: [`astStatus=${pythonAstStatus}`, `astTimedOut=${pythonAstTimedOut}`, `astTimeoutMs=${pythonAstTimeoutPolicy?.timeoutMs}`, `astElapsedMs=${pythonAstElapsedMs}`],
        });
      }
    }
  } else {
    capabilityEvents.push({
      ...baseCapabilityEvent(
        "python-language-ast",
        hasDetection(detection, "Python") ? "blocked" : "skipped",
        hasDetection(detection, "Python") ? "Python was detected, but the Python toolchain was unavailable." : "No Python signal was detected.",
      ),
    });
    if (pythonSemanticRequested) {
      capabilityEvents.push({
        ...baseCapabilityEvent("python-scip-language-substrate", "blocked", "Python semantic indexing was requested, but the Python AST substrate did not run."),
        diagnostics: [`pythonScanMode=${args.pythonScanMode}`],
      });
    }
  }
  if (args.pythonScanMode === "ast" && hasDetection(detection, "Python")) {
    capabilityEvents.push({
      ...baseCapabilityEvent("python-scip-language-substrate", "skipped", "Python semantic indexing was turned off (--python-scan-mode ast); calls are resolved by the syntax tier only."),
      diagnostics: [`pythonScanMode=${args.pythonScanMode}`],
    });
  }
  // Pass 2 merged-substrate migration: lexical base and scip_rust overlay are written to SEPARATE
  // directories and merged into the active merged/v1 consumer path. SCIP enriches lexical; it never
  // overwrites it. No lexical row disappears because SCIP missed it.
  const rustBasePath = path.join(outRoot, "language-substrate/rust/base/v1");
  const rustOverlayPath = path.join(outRoot, "language-substrate/rust/scip-overlay/v1");
  const rustSubstratePath = path.join(outRoot, "language-substrate/rust/merged/v1"); // active consumer path
  // Large repos (Hyperswitch: ~1.47M SCIP reference rows) build multi-hundred-MB row arrays in the
  // overlay-emit and merge children. Give them heap headroom so the now-streamed writes are not
  // starved by the default old-space cap. (A real hosted-ingestion finding: large SCIP needs a
  // larger worker.)
  const bigHeapEnv = { ...process.env, NODE_OPTIONS: [process.env.NODE_OPTIONS, "--max-old-space-size=8192"].filter(Boolean).join(" ") };
  let rustSubstrateSummary: any = null;
  let rustScipReady = false;
  // The real blocker of an attempted Rust SCIP run ("CODE: detail"), carried to the rust-semantic lane.
  let rustSemanticBlockedReason: string | null = null;
  if (hasDetection(detection, "Rust")) {
    // Anti-shadow: Rust is migrated to merged/v1. Remove any stale legacy raw rust/v1 from a prior
    // pre-migration scan so no consumer can ever silently read it. The active path is merged/v1 only.
    fs.rmSync(path.join(outRoot, "language-substrate/rust/v1"), { recursive: true, force: true });
    // Lexical baseline always runs first, into base/v1 (never overwritten by SCIP).
    const lexicalMode = args.rustScanMode === "build-scip" ? "no-install" : args.rustScanMode;
    // Scale-aware timeout: 120s minimum + 1.5s per detected .rs file (polyglot: 170 files → 255s; rust-mini: 3 → 120s min).
    // build-check mode gets a 180s base instead.
    const rustFileCount = detection.detections?.find((d: any) => d.name === "Rust")?.matchedFiles?.length || 0;
    const rustBaseTimeoutMs = Math.max(lexicalMode === "build-check" ? 180000 : 120000, rustFileCount * 1500);
    const rustRun = pnpmSpawn([
      "tsx", "scripts/build-rust-language-substrate-v0.ts", "--",
      "--repo", resolved.workingTreePath,
      "--out", rustBasePath,
      "--rust-scan-mode", lexicalMode,
      "--allow-network", String(args.allowNetwork),
      "--no-install",
    ], { cwd: ROOT, encoding: "utf8", timeout: rustBaseTimeoutMs });
    const baseSummaryPath = path.join(rustBasePath, "language_substrate_summary.json");
    const baseSummary = fs.existsSync(baseSummaryPath) ? JSON.parse(fs.readFileSync(baseSummaryPath, "utf8")) : null;
    const lexicalBlockedReason = baseSummary?.blockedReason;

    let rustScipIndexReport: any = null;
    let rustScipBlockedReason: string | null = null;
    let overlayReady = false;
    if (args.rustScanMode === "build-scip") {
     // DEGRADE-NON-FATAL: the rust-analyzer scip runner is an external process that can PANIC or HANG on any
     // fixture. It is spawned with a bounded timeout, and the whole scip attempt is wrapped so a panic/throw
     // NEVER stalls or fails the scan — rust degrades to lexical (tier absent/degraded, reason recorded) and
     // Python/TypeScript stacks proceed. Outcome-based: nothing is silently swallowed; a diagnostic is emitted.
     try {
      // scip_rust index.scip is produced by the SELECTED runner (host rust-analyzer scip, or docker container).
      // The downstream projection (build-rust-scip-substrate-v0) is host-side and consumes either identically.
      const idx = runRustScipIndex({ repo: resolved.workingTreePath, out: rustOverlayPath, runner: args.rustScipRunner, allowNetwork: args.allowNetwork, timeoutMs: 1900000 });
      const indexReportPath = path.join(rustOverlayPath, "rust-scip-runner-report.v0.json");
      if (fs.existsSync(indexReportPath)) rustScipIndexReport = JSON.parse(fs.readFileSync(indexReportPath, "utf8"));
      if (!idx.ok) rustScipBlockedReason = idx.blockerCode
        ? `${idx.blockerCode}: ${idx.diagnostics.at(-1) ?? "no runner diagnostic"}`
        : "RUST_SCIP_RUNNER_FAILED: no blocker code";
      const indexPath = path.join(rustOverlayPath, "index.scip");
      if (idx.ok && fs.existsSync(indexPath) && fs.statSync(indexPath).size > 0) {
        // Timeout is generous: streaming a large SCIP overlay (Hyperswitch: ~1.47M reference rows)
        // is real disk+CPU work now that it no longer instant-crashes on the V8 string ceiling.
        const projRun = pnpmSpawn([
          "tsx", "scripts/build-rust-scip-substrate-v0.ts", "--",
          "--repo", resolved.workingTreePath,
          "--out", rustOverlayPath,
          "--index", indexPath,
          "--allow-network", String(args.allowNetwork),
          "--trusted-build", "true",
        ], { cwd: ROOT, encoding: "utf8", timeout: 600000, env: bigHeapEnv });
        const overlaySummaryPath = path.join(rustOverlayPath, "language_substrate_summary.json");
        const overlaySummary = fs.existsSync(overlaySummaryPath) ? JSON.parse(fs.readFileSync(overlaySummaryPath, "utf8")) : null;
        overlayReady = projRun.status === 0 && overlaySummary?.substrateEvidenceTier === "scip_rust";
        if (!overlayReady) {
          rustScipBlockedReason = "blocked_rust_scip_projection_failed";
          // FIX A.1: do NOT swallow an overlay emit failure. Capture the projection error +
          // missing/partial overlay artifacts to a machine-readable diagnostic so the degraded
          // tier is explainable (not silently absorbed into a lexical fallback).
          const projTimedOut = Boolean(projRun.error && (projRun.error as any).code === "ETIMEDOUT") || projRun.signal === "SIGTERM";
          const overlayArtifact = (n: string) => path.join(rustOverlayPath, n);
          const missingArtifacts = ["language_substrate_summary.json", "language_references.ndjson", "akasha-language-substrate-provenance.v0.json"]
            .filter((n) => !fs.existsSync(overlayArtifact(n)))
            .map((n) => repoRel(overlayArtifact(n)));
          const partialArtifacts = ["language_symbols.ndjson", "language_files.ndjson"]
            .filter((n) => fs.existsSync(overlayArtifact(n)) && !fs.existsSync(overlayArtifact("language_substrate_summary.json")))
            .map((n) => repoRel(overlayArtifact(n)));
          try {
            fs.mkdirSync(rustOverlayPath, { recursive: true });
            fs.writeFileSync(overlayArtifact("rust-scip-overlay-emit-diagnostics.v0.json"), `${JSON.stringify({
              schemaVersion: "akasha.rust_scip_overlay_emit_diagnostics.v0",
              blockerCode: projTimedOut ? "SCIP_OVERLAY_EMIT_TIMEOUT" : "SCIP_OVERLAY_EMIT_FAILED",
              phaseName: "language_substrate",
              stack: "rust",
              requestedEvidenceTier: "scip_rust",
              achievedEvidenceTier: overlaySummary?.substrateEvidenceTier || "absent",
              projectionExitStatus: projRun.status,
              projectionTimedOut: projTimedOut,
              errorName: projTimedOut ? "ETIMEDOUT" : "RustScipOverlayEmitError",
              errorMessage: (projRun.stderr || projRun.stdout || `status=${projRun.status}`).trim().slice(0, 2000),
              missingArtifacts,
              partialArtifacts,
              caveat: "Overlay emit incomplete. The merged substrate correctly degrades to lexical; build-scip did NOT achieve scip_rust. Static evidence only.",
            }, null, 2)}\n`, "utf8");
          } catch { /* diagnostics are best-effort; never block the scan */ }
        }
      } else {
        rustScipBlockedReason = rustScipIndexReport?.blockerCode
          ? `${rustScipIndexReport.blockerCode}: ${rustScipIndexReport.diagnostics?.at?.(-1) ?? "no runner diagnostic"}`
          : rustScipBlockedReason ?? "RUST_ANALYZER_SCIP_FAILED: runner report missing blocker";
      }
     } catch (rustScipErr) {
       // rust-analyzer scip panicked/threw/timed-out at the JS boundary — degrade, never abort.
       rustScipBlockedReason = "rust_scip_runner_exception";
       overlayReady = false;
       try {
         fs.mkdirSync(rustOverlayPath, { recursive: true });
         fs.writeFileSync(path.join(rustOverlayPath, "rust-scip-overlay-emit-diagnostics.v0.json"), `${JSON.stringify({
           schemaVersion: "akasha.rust_scip_overlay_emit_diagnostics.v0",
           blockerCode: "RUST_SCIP_RUNNER_EXCEPTION",
           phaseName: "language_substrate",
           stack: "rust",
           requestedEvidenceTier: "scip_rust",
           achievedEvidenceTier: "absent",
           errorName: (rustScipErr as any)?.name || "RustScipRunnerException",
           errorMessage: String((rustScipErr as any)?.message || rustScipErr).slice(0, 2000),
           caveat: "Rust SCIP runner threw/panicked/hung; rust degraded to lexical (build-scip did NOT achieve scip_rust). Python/TypeScript stacks unaffected. Static evidence only.",
         }, null, 2)}\n`, "utf8");
       } catch { /* diagnostics best-effort; never block the scan */ }
     }
    }

    // Merge lexical base + (scip overlay when ready) into the active merged/v1 path via the frozen
    // Pass 1 merger. Runs whenever the lexical base produced output (i.e. was not blocked).
    const summaryPath = path.join(rustSubstratePath, "language_substrate_summary.json");
    if (fs.existsSync(baseSummaryPath) && !lexicalBlockedReason) {
      const rustMergeRun = pnpmSpawn([
        "tsx", "scripts/build-rust-merged-substrate-v0.ts", "--",
        "--base", rustBasePath,
        ...(overlayReady ? ["--overlay", rustOverlayPath] : []),
        "--out", rustSubstratePath,
        "--repo", resolved.workingTreePath,
        "--rust-scan-mode", args.rustScanMode,
      // Scale-aware timeout: 300s base + 1s per 1000 call rows (161K rows → ~460s)
      ], { cwd: ROOT, encoding: "utf8", timeout: Math.max(300000, 300000 + Math.ceil((baseSummary?.counts?.calls || 0) / 1000) * 1000), env: bigHeapEnv });
      if (rustMergeRun.status !== 0) {
        emitScanDiagnostic(outRoot, { kind: "merge_failed", stack: "rust", exitCode: rustMergeRun.status, reason: rustMergeRun.status === null ? "timeout_or_signal" : "nonzero_exit", timeout: 300000, stderr: String(rustMergeRun.stderr || "").slice(0, 500) });
      }
    }
    if (fs.existsSync(summaryPath)) rustSubstrateSummary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
    rustScipReady = rustSubstrateSummary?.substrateEvidenceTier === "scip_rust";
    if (args.rustScanMode === "build-scip" && !rustScipReady && !rustScipBlockedReason) {
      rustScipBlockedReason = "blocked_rust_scip_projection_failed";
    }
    rustSemanticBlockedReason = rustScipReady ? null : rustScipBlockedReason;

    // ---- CALLS trigger moved to a SHARED run-level post-pass (runSharedCallsPostpass) that fires ONCE after ALL
    //      stack substrates are merged (see below, after the TS block, before DATA dispatch / coverage). This
    //      removes the Rust-gated defect: pure Python / pure TS repos now get served calls/v1 too. The rust-calls
    //      -postpass capability event is emitted there, derived from the shared summary, when Rust is detected.

    const buildScipRequested = args.rustScanMode === "build-scip";
    const effectiveTier = rustScipReady ? "scip_rust" : (rustSubstrateSummary?.substrateEvidenceTier || "unknown");
    const status = buildScipRequested
      ? (rustScipReady ? "ran" : "blocked")
      : (rustRun.status === 0 && !lexicalBlockedReason ? "ran" : "blocked");
    capabilityEvents.push({
      ...baseCapabilityEvent(
        "rust-language-substrate",
        status,
        buildScipRequested
          ? (rustScipReady
            ? `Rust SCIP semantic substrate ran in explicit trusted build-scip mode (scip_rust): ${Number(rustSubstrateSummary?.resolutionCounts?.resolved || 0)} resolved local references.`
            : `Rust semantic build-scip was requested but blocked: ${rustScipBlockedReason}. Lexical output is diagnostic-only and is not presented as semantic success.`)
          : (rustRun.status === 0 && !lexicalBlockedReason
            ? `Rust language substrate ran in ${args.rustScanMode} mode with ${effectiveTier} evidence tier.`
            : `Rust language substrate blocked with diagnostics: ${lexicalBlockedReason || "rust_substrate_failed"}.`),
      ),
      inputArtifacts: ["rust_source"],
      outputArtifacts: fs.existsSync(summaryPath) ? [repoRel(rustSubstratePath)] : [],
      unknownCount: Number(rustSubstrateSummary?.counts?.unknowns || 0),
      diagnostics: [
        `rustScanMode=${args.rustScanMode}`,
        `networkAllowed=${args.allowNetwork}`,
        `rustBuildExecutionAllowed=${buildScipRequested}`,
        `rustAnalyzerScipRan=${Boolean(rustScipIndexReport?.rustAnalyzerScipRan)}`,
        `rustScipIndexGenerated=${Boolean(rustScipIndexReport?.rustScipIndexGenerated)}`,
        `rustScipReady=${rustScipReady}`,
        `substrateEvidenceTier=${effectiveTier}`,
        ...(buildScipRequested && !rustScipReady ? ["semantic_requested_but_blocked_lexical_diagnostic_only", `rustScipBlockedReason=${rustScipBlockedReason}`] : []),
        `resolvedReferences=${Number(rustSubstrateSummary?.resolutionCounts?.resolved || 0)}`,
        "Rust language substrate is not Rust DATA bridge.",
        (rustRun.stderr || rustRun.stdout || `status=${rustRun.status}`).trim().slice(0, 600),
      ].filter(Boolean),
    });
  } else {
    capabilityEvents.push({
      ...baseCapabilityEvent("rust-language-substrate", "skipped", "No Rust signal was detected."),
      diagnostics: [`rustScanMode=${args.rustScanMode}`],
    });
  }
  // Pass 4 merged-substrate migration: ts-morph syntactic base + scip_typescript semantic overlay
  // are written to SEPARATE directories and merged into the active merged/v1 consumer path.
  // Promotion is precedence-only; scip never overwrites or drops the ts-morph base.
  const tsBasePath = path.join(outRoot, "language-substrate/typescript/base/v1");
  const tsOverlayPath = path.join(outRoot, "language-substrate/typescript/scip-overlay/v1");
  const typescriptSubstratePath = path.join(outRoot, "language-substrate/typescript/merged/v1"); // active consumer path
  let typescriptSubstrateSummary: any = null;
  // Why the scip_typescript overlay did not land, carried to the typescript-semantic lane.
  let typescriptSemanticBlockedReason: string | null = null;
  // Project configs the overlay indexed without an unresolved tsconfig base (a typed partial of the semantic lane).
  let typescriptConfigGaps: Array<{ configPath: string; unresolvedExtends: string[] }> = [];
  if (hasDetection(detection, "TypeScript/JavaScript")) {
    // Anti-shadow: remove any stale legacy typescript/v1 from a prior pre-migration scan.
    fs.rmSync(path.join(outRoot, "language-substrate/typescript/v1"), { recursive: true, force: true });
    // ts-morph syntactic base (no network/install/resolution) -> base/v1.
    const tsBaseTimeout = typescriptBaseTimeoutPolicy(resolved.workingTreePath);
    const baseRun = pnpmSpawn([
      "tsx", "scripts/build-typescript-base-substrate-v0.ts", "--",
      "--repo", resolved.workingTreePath,
      "--out", tsBasePath,
    ], { cwd: ROOT, encoding: "utf8", timeout: tsBaseTimeout.timeoutMs });
    if (baseRun.status !== 0) {
      emitScanDiagnostic(outRoot, {
        kind: "base_build_failed", stack: "typescript", exitCode: baseRun.status,
        reason: baseRun.status === null ? "timeout_or_signal" : "nonzero_exit",
        timeout: tsBaseTimeout.timeoutMs, sourceFileCount: tsBaseTimeout.fileCount,
        timeoutSource: tsBaseTimeout.source, stderr: String(baseRun.stderr || "").slice(0, 1000),
      });
    }
    // scip_typescript semantic overlay (unchanged builder, new --out) -> scip-overlay/v1.
    const tsRun = pnpmSpawn([
      "tsx", "scripts/build-typescript-language-substrate-v0.ts", "--",
      "--repo", resolved.workingTreePath,
      "--out", tsOverlayPath,
      "--allow-network", String(args.allowNetwork),
      "--no-install",
      // Monorepo-aware discovery may index many per-package configs; give the multi-config indexer
      // ample headroom (single-root repos still return in seconds).
      // 90 min: a 1M-line monorepo (vscode, 86 tsconfig projects) was killed at the old 20 min cap
      // after producing 83/86 indexes, which silently degraded the run to lexical tier.
      // TODO: scale this with discovered tsconfig project count rather than a fixed constant.
    ], {
      cwd: ROOT, encoding: "utf8", timeout: 5400000,
      // The builder sizes its per-config scip-typescript CHILDREN scale-aware (up to 10GB), but the
      // parent that aggregates every emitted .scip ran on node's ~4GB default and died with
      // "Ineffective mark-compacts near heap limit" on vscode (84 indexes, 842MB) AFTER all indexing
      // succeeded. Give the aggregator headroom too.
      // TODO: scale this with total emitted .scip bytes rather than a fixed constant.
      env: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --max-old-space-size=12288`.trim() },
    });
    const overlaySummaryPath = path.join(tsOverlayPath, "language_substrate_summary.json");
    const overlaySummary = fs.existsSync(overlaySummaryPath) ? JSON.parse(fs.readFileSync(overlaySummaryPath, "utf8")) : null;
    const scipReadyOverlay = overlaySummary?.substrateEvidenceTier === "scip_typescript" && !overlaySummary?.blockedReason;
    // Reaching this branch means TypeScript WAS detected, so ANY outcome short of scip_typescript is
    // a DEGRADATION regardless of cause -- never label it "unavailable" and never exit clean.
    // An earlier revision special-cased only a timeout kill and therefore missed the real failure
    // (the aggregator dying with OOM), which still reported "typescript_scip_unavailable" and exit 0.
    // The invariant is outcome-based; the cause only refines the label.
    const overlayTimedOut = tsRun.status === null || /ETIMEDOUT/i.test(String((tsRun as any).error?.code || ""));
    const overlayStderr = String(tsRun.stderr || "");
    const overlayOom = tsRun.status === 134 || /heap out of memory|Ineffective mark-compacts|Allocation failed/i.test(overlayStderr);
    const scipBlockedReason = scipReadyOverlay
      ? null
      : (overlaySummary?.blockedReason
        || (overlayTimedOut ? "overlay_timeout"
          : overlayOom ? "overlay_oom"
            : tsRun.status !== 0 ? `overlay_crashed_exit_${tsRun.status}`
              : "overlay_no_summary"));
    typescriptSemanticBlockedReason = scipBlockedReason;
    typescriptConfigGaps = Array.isArray(overlaySummary?.tsconfigExtendsUnresolved) ? overlaySummary.tsconfigExtendsUnresolved : [];
    if (!scipReadyOverlay) {
      const producedIndexes = fs.existsSync(tsOverlayPath)
        ? fs.readdirSync(tsOverlayPath).filter((f) => f.endsWith(".scip")).length
        : 0;
      // The builder writes its summary last, so a crash leaves none at all. Persist the real reason
      // so the tier downgrade is never anonymous.
      if (!overlaySummary) {
        try {
          fs.mkdirSync(tsOverlayPath, { recursive: true });
          fs.writeFileSync(overlaySummaryPath, JSON.stringify({
            substrateEvidenceTier: "typescript_syntax",
            blockedReason: scipBlockedReason,
            substrateDegraded: true,
            overlayExitCode: tsRun.status,
            overlayTimeoutMs: 5400000,
            producedScipIndexes: producedIndexes,
          }, null, 2) + "\n");
        } catch { /* diagnostic only; never mask the underlying failure */ }
      }
      emitScanDiagnostic(outRoot, {
        kind: "overlay_degraded", stack: "typescript", exitCode: tsRun.status,
        blockedReason: scipBlockedReason,
        reason: `scip overlay did not reach scip_typescript (${scipBlockedReason}); semantic tier degraded to ts-morph base`,
        timeout: 5400000, producedScipIndexes: producedIndexes, substrateDegraded: true,
        stderr: overlayStderr.slice(-1500),
      });
      substrateDegraded = true;
    }
    const tsMergeTimeoutMs = typescriptMergeTimeoutMs(overlaySummary);
    // Merge ts-morph base + (scip overlay when ready) into the active merged/v1 path.
    const tsMergeRun = pnpmSpawn([
      "tsx", "scripts/build-typescript-merged-substrate-v0.ts", "--",
      "--base", tsBasePath,
      "--overlay", tsOverlayPath,
      "--out", typescriptSubstratePath,
      "--repo", resolved.workingTreePath,
    ], { cwd: ROOT, encoding: "utf8", timeout: tsMergeTimeoutMs });
    if (tsMergeRun.status !== 0) {
      emitScanDiagnostic(outRoot, { kind: "merge_failed", stack: "typescript", exitCode: tsMergeRun.status, reason: tsMergeRun.status === null ? "timeout_or_signal" : "nonzero_exit", timeout: tsMergeTimeoutMs, stderr: String(tsMergeRun.stderr || "").slice(0, 500) });
    }
    const summaryPath = path.join(typescriptSubstratePath, "language_substrate_summary.json");
    if (fs.existsSync(summaryPath)) typescriptSubstrateSummary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
    const tsScipReady = typescriptSubstrateSummary?.substrateEvidenceTier === "scip_typescript";
    capabilityEvents.push({
      ...baseCapabilityEvent(
        "typescript-language-substrate",
        tsScipReady ? "ran" : "blocked",
        tsScipReady
          ? `TypeScript/JavaScript merged substrate ran with scip_typescript semantic overlay over ts-morph base.`
          : `TypeScript/JavaScript scip overlay blocked (${scipBlockedReason}); ts-morph base emitted to base/v1 and merged/v1 (semantic absent).`,
      ),
      inputArtifacts: ["typescript_or_javascript_source"],
      outputArtifacts: fs.existsSync(summaryPath) ? [repoRel(typescriptSubstratePath)] : [],
      unknownCount: Number(typescriptSubstrateSummary?.counts?.unknowns || 0),
      diagnostics: [
        `networkAllowed=${args.allowNetwork}`,
        `installMode=${args.installMode}`,
        `substrateEvidenceTier=${typescriptSubstrateSummary?.substrateEvidenceTier || "unknown"}`,
        `tsMorphBaseStatus=${baseRun.status}`,
        `tsBaseSourceFileCount=${tsBaseTimeout.fileCount}`,
        `tsBaseTimeoutMs=${tsBaseTimeout.timeoutMs}`,
        `tsBaseTimeoutSource=${tsBaseTimeout.source}`,
        `scipReady=${tsScipReady}`,
        ...(tsScipReady ? [] : [`scipBlockedReason=${scipBlockedReason}`]),
        "TypeScript language substrate is not a DATA bridge.",
        (tsRun.stderr || tsRun.stdout || `status=${tsRun.status}`).trim().slice(0, 1000),
      ].filter(Boolean),
    });
  } else {
    capabilityEvents.push({
      ...baseCapabilityEvent("typescript-language-substrate", "skipped", "No TypeScript/JavaScript signal was detected."),
      diagnostics: [`networkAllowed=${args.allowNetwork}`],
    });
  }
  // ================= SHARED run-level CALLS post-pass =================
  // Fires ONCE after ALL stack substrates are merged, BEFORE DATA dispatch / coverage / promote / serve-ready.
  // Reuses the EXISTING shared builder (build-scip-calls-edges-v0 --target). Gate: >=1 merged substrate + callsite
  // rows + semantic references. Pure Python / pure TS repos now produce served calls/v1 without Rust co-presence.
  const detectedCallStacks: StackName[] = [];
  if (hasDetection(detection, "Rust")) detectedCallStacks.push("rust");
  if (hasDetection(detection, "Python")) detectedCallStacks.push("python");
  if (hasDetection(detection, "TypeScript/JavaScript")) detectedCallStacks.push("typescript");
  // Mode precedence: explicit --calls-postpass-mode wins; else legacy --rust-calls-mode maps; else auto.
  const callsPostpassMode: CallsPostpassMode = (args.callsPostpassMode ?? args.rustCallsMode ?? "auto") as CallsPostpassMode;
  emitScanPhase(outRoot, "calls_postpass", "enter");
  const sharedCallsSummary = await runSharedCallsPostpassAsync({ runRoot: outRoot, mode: callsPostpassMode, detectedStacks: detectedCallStacks });
  emitScanPhase(outRoot, "calls_postpass", "exit");
  const callsState = sharedCallsPostpassState(sharedCallsSummary);
  // Legacy Rust-scoped capability event (id preserved so it stays in the capability report), derived from the
  // shared run when Rust is detected. Non-Rust repos surface CALLS via the shared summary + coverage envelope.
  if (hasDetection(detection, "Rust")) {
    capabilityEvents.push({
      ...baseCapabilityEvent("rust-calls-postpass",
        callsState === "succeeded" ? "ran" : callsState === "failed" ? "blocked" : "skipped",
        callsState === "succeeded"
          ? `CALLS post-pass ran (shared run-level): ${sharedCallsSummary.calls_edges} verified call edge(s), ${sharedCallsSummary.calls_abstains} abstain(s).`
          : `CALLS post-pass ${callsState} (${sharedCallsSummary.skipReason ?? sharedCallsSummary.blockerCode ?? "n/a"}): ${sharedCallsSummary.diagnostics[0] ?? ""}`),
      outputArtifacts: callsState === "succeeded" ? [repoRel(path.join(outRoot, "calls/v1"))] : [],
      diagnostics: [`callsPostpassMode=${callsPostpassMode}`, `state=${callsState}`, `totalCallsiteRows=${sharedCallsSummary.input_summary.totalCallsiteRows}`, `totalSemanticReferences=${sharedCallsSummary.input_summary.totalSemanticReferences}`, ...(sharedCallsSummary.blockerCode ? [sharedCallsSummary.blockerCode] : [])],
      canPresentAsCompleteGraph: false,
    } as CapabilityEvent);
  }

  // Django / SQLAlchemy dispatch. With the scip_python consumer view (explicit build-scip) references can
  // become accepted rays. Without it, the Python AST substrate (the default scan mode) still yields the ORM's
  // DATA objects from static model source; every reference stays a typed unknown
  // (DJANGO_/SQLALCHEMY_DATA_RAYS_REQUIRE_SEMANTIC_PYTHON). With no Python substrate at all the lane is
  // blocked with a typed reason, never silently skipped.
  const pythonAstConsumerReady = Boolean(pythonSubstrateSummary) && fs.existsSync(path.join(pythonSubstratePath, "language_substrate_summary.json"));
  const pythonOrmTier: PythonOrmSubstrateTier | null = pythonScipReady ? "scip_python" : pythonAstConsumerReady ? "python_ast" : null;
  const runPythonOrmLane = (surfaceName: "Django" | "SQLAlchemy", adapterId: "django-orm" | "sqlalchemy", capabilityId: string, label: string) => {
    const out = { acceptedRayCount: 0, unknownCount: 0, produced: false };
    if (!hasDetection(detection, surfaceName)) return out;
    const evidenceRefs = detection.detections.find((row) => row.name === surfaceName)?.evidenceRefs || [];
    const planEntry = orchestrationPlan.entries.find((row) => row.surfaceName === surfaceName);
    let status: CapabilityEvent["status"] = "blocked";
    let reason: string;
    const diagnostics = [`pythonScanMode=${args.pythonScanMode}`, `pythonScipReady=${pythonScipReady}`, `pythonAstConsumerReady=${pythonAstConsumerReady}`, `substrateTier=${pythonOrmTier ?? "none"}`];
    if (pythonOrmTier) {
      emitScanPhase(outRoot, `data_dispatch.${adapterId}`, "enter");
      const dispatch = runRepoPythonOrmDispatch({
        adapterId,
        repoRoot: resolved.workingTreePath,
        targetRoot: outRoot,
        outputRoot: path.join(outRoot, `adapter-outputs/${adapterId}`),
        planEntryId: planEntry?.id || `repo-python-${adapterId}-${pythonOrmTier}`,
        evidenceRefs,
        substrateTier: pythonOrmTier,
      });
      emitScanPhase(outRoot, `data_dispatch.${adapterId}`, "exit");
      if (planEntry) {
        const index = dispatchResults.findIndex((row) => row.planEntryId === planEntry.id);
        if (index >= 0) dispatchResults[index] = dispatch.result;
        else dispatchResults.push(dispatch.result);
      }
      unknowns.push(...dispatch.unknowns);
      out.unknownCount = dispatch.summary.unknowns;
      diagnostics.push(`dataObjects=${dispatch.summary.dataObjects}`, `dataAttributes=${dispatch.dataAttributes.length}`, `acceptedRays=${dispatch.summary.acceptedDataRays}`);
      if (dispatch.summary.adapterFailed) {
        reason = `${label} dispatch failed (PYTHON_ORM_ADAPTER_FAILED): ${dispatch.result.diagnostics[0] || "adapter run failed"}`;
      } else {
        status = "ran";
        out.produced = true;
        out.acceptedRayCount = dispatch.summary.acceptedDataRays;
        dataInventory = mergeAdapterDataObjects(
          dataInventory,
          dispatch.dataObjects,
          pythonOrmTier === "scip_python"
            ? `${label} model inventory with scip_python references.`
            : `${label} model inventory from static model source on the Python AST substrate; accepted rays require scip_python (${semanticPythonRequiredCode(adapterId)}).`,
          dispatch.dataAttributes,
        );
        dataInventoryProduced = true;
        reason = pythonOrmTier === "scip_python"
          ? `${label} repo dispatch ran with SCIP-backed local substrate provenance.`
          : `${label} DATA objects came from static model source on the Python AST substrate; references are typed unknowns (${semanticPythonRequiredCode(adapterId)}). See the python-semantic lane for why semantic Python did not run.`;
      }
    } else {
      reason = pythonSemanticRequested
        ? `${label} was detected but no Python substrate was ready (PYTHON_SUBSTRATE_UNAVAILABLE: ${pythonAstOutcomeReason}).`
        : `${label} was detected but the Python AST substrate was not ready (PYTHON_SUBSTRATE_UNAVAILABLE: ${pythonAstOutcomeReason}).`;
    }
    capabilityEvents.push({
      ...baseCapabilityEvent(capabilityId, status, reason),
      inputArtifacts: pythonOrmTier ? [repoRel(pythonSubstratePath)] : [],
      outputArtifacts: out.produced ? [repoRel(path.join(outRoot, `adapter-outputs/${adapterId}`))] : [],
      acceptedRayCount: out.acceptedRayCount,
      unknownCount: out.unknownCount,
      diagnostics,
    });
    return out;
  };
  const djangoLane = runPythonOrmLane("Django", "django-orm", "django-orm-data-bridge", "Django ORM");
  const djangoAcceptedRayCount = djangoLane.acceptedRayCount;
  const djangoDispatchProduced = djangoLane.produced;
  const djangoUnknownCount = djangoLane.unknownCount;
  const sqlalchemyLane = runPythonOrmLane("SQLAlchemy", "sqlalchemy", "sqlalchemy-data-bridge", "SQLAlchemy");
  const sqlalchemyAcceptedRayCount = sqlalchemyLane.acceptedRayCount;
  const sqlalchemyDispatchProduced = sqlalchemyLane.produced;
  const sqlalchemyUnknownCount = sqlalchemyLane.unknownCount;
  if (djangoDispatchProduced || sqlalchemyDispatchProduced) {
    writeJson(dataInventoryPath, dataInventory.objects);
    writeNdjson(dataAttributesPath, dataInventory.attributes);
    writeJson(dataInventoryReportPath, dataInventory.report);
    writeNdjson(dataInventoryUnknownsPath, dataInventory.unknowns);
  }
  acceptedRayCountTotal = rawSqlAcceptedRayCount + supabaseAcceptedRayCount + prismaAcceptedRayCount + rustSqlxAcceptedRayCount + dieselAcceptedRayCount + seaormAcceptedRayCount + djangoAcceptedRayCount + sqlalchemyAcceptedRayCount;
  orchestrationReport = buildOrchestrationReport(orchestrationPlan, dispatchResults);
  for (const event of repoScanFixtureEvents((signal) => hasDetection(detection, signal))) {
    if (!capabilityEvents.some((row) => row.capabilityId === event.capabilityId)) capabilityEvents.push(event);
  }
  if (!capabilityEvents.some((event) => event.capabilityId === "readonly-mcp-smoke")) {
    capabilityEvents.push(baseCapabilityEvent("readonly-mcp-smoke", "plan_only", "Capability is represented for planning and smoke use only."));
  }
  const repoManifest = {
    sourceKind: resolved.sourceKind,
    originalInput: resolved.originalInput,
    workingTreePath: resolved.workingTreePath,
    safeRepoSlug: resolved.safeRepoSlug,
    ...(resolved.remoteUrl ? { remoteUrl: resolved.remoteUrl } : {}),
    ...(resolved.owner ? { owner: resolved.owner } : {}),
    ...(resolved.repo ? { repo: resolved.repo } : {}),
    ...(resolved.ref ? { ref: resolved.ref } : {}),
    ...(resolved.commitSha ? { commitSha: resolved.commitSha } : {}),
    checkoutMode: resolved.checkoutMode,
  };
  emitScanPhase(outRoot, "language_substrate", "exit");
  // The render compiler hashes named, on-disk source artifacts. Materialize the non-summary
  // inputs before projection; the final manifest remains the summary-last commit marker below.
  writeJson(sourcePath, { schemaVersion: "akasha.repo_source.v0", resolvedRepoInput: resolved, caveats: BASE_REPO_SCAN_CAVEATS });
  writeJson(detectionPath, detection);
  writeJson(orchestrationReportPath, orchestrationReport);
  emitScanPhase(outRoot, "scan_expectations", "enter");
  const rootHasTypeScriptProject = ["tsconfig.json", "tsconfig.base.json", "jsconfig.json"].some((name) => fs.existsSync(path.join(resolved.workingTreePath, name)));
  const rootHasPythonProject = ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt"].some((name) => fs.existsSync(path.join(resolved.workingTreePath, name)));
  const rustSemanticCompleted = rustSubstrateSummary?.substrateEvidenceTier === "scip_rust";
  const rustSemanticRequested = String(process.env.AKASHA_RUST_REQUESTED_MODE || (args.rustScanMode === "build-scip" ? "SEMANTIC" : "LEXICAL")) !== "LEXICAL";
  const typescriptSemanticCompleted = !hasDetection(detection, "TypeScript/JavaScript") || typescriptSubstrateSummary?.substrateEvidenceTier === "scip_typescript";
  const pythonLaneCompleted = !hasDetection(detection, "Python") || Boolean(pythonSubstrateSummary && !pythonSubstrateSummary.blockedReason);
  // Semantic Rust was attempted only when the scan ran build-scip; otherwise the packaged profile's
  // fallback reasons (trust, provider, toolchain, explicit LEXICAL) say why not.
  const rustSemanticAttempted = args.rustScanMode === "build-scip";
  const rustBlockers = String(process.env.AKASHA_RUST_FALLBACK_REASONS || process.env.AKASHA_RUST_FALLBACK_REASON || "").split(",").map((code) => code.trim()).filter(Boolean);
  // A failed or skipped CALLS builder leaves no trustworthy calls/v1 in this run root (a stale one may remain
  // from a prior run of the same index id), so its counts are read only after a successful build.
  const callsUsable = sharedCallsSummary.succeeded || sharedCallsSummary.skipReason === "already_present";
  const callsSummary = callsUsable ? readJsonIfPresent(path.join(outRoot, "calls/v1/calls_summary.json")) : null;
  const laneInput = {
    rustPresent: hasDetection(detection, "Rust"), typescriptPresent: hasDetection(detection, "TypeScript/JavaScript"), pythonPresent: hasDetection(detection, "Python"),
    rootHasCargoProject: fs.existsSync(path.join(resolved.workingTreePath, "Cargo.toml")), rootHasTypeScriptProject, rootHasPythonProject,
    rustSemanticRequested, rustSemanticCompleted, rustSemanticAttempted, rustBlockers,
    rustFailureReason: rustSemanticAttempted ? rustSemanticBlockedReason || rustSubstrateSummary?.blockedReason || null : rustBlockers[0] ?? null,
    rustToolchain: pinnedRustToolchain(resolved.workingTreePath),
    typescriptSemanticCompleted, typescriptBlockedReason: typescriptSemanticBlockedReason || typescriptSubstrateSummary?.blockedReason || null,
    typescriptConfigGaps,
    pythonLaneCompleted, pythonBlockedReason: pythonSubstrateSummary?.blockedReason || null,
    // The runtime downgrades to --python-scan-mode ast when the disk cannot hold semantic state; that is a typed fallback, not a choice.
    pythonSemanticRequested: pythonSemanticRequested || Boolean(process.env.AKASHA_PYTHON_SEMANTIC_FALLBACK),
    pythonSemanticCompleted: !hasDetection(detection, "Python") || pythonScipReady,
    pythonSemanticFailure: pythonSemanticFailure ?? (process.env.AKASHA_PYTHON_SEMANTIC_FALLBACK || null),
    rawSqlApplicable: hasDetection(detection, "Raw SQL files"), rawSqlCompleted: Boolean(rawSqlEntry),
    calls: {
      state: callsState, blockerCode: sharedCallsSummary.blockerCode ?? null, skipReason: sharedCallsSummary.skipReason ?? null,
      detail: sharedCallsSummary.diagnostics?.[0] ?? null, byLanguage: callsSummary?.byLanguage ?? {},
    },
  } satisfies Parameters<typeof classifyScanLanes>[0];
  // Scan expectations v1: an evidence census of the tracked files (independent of detection) against what this
  // scan produced. Written before the render pack so the pack summary carries it next to the counts.
  const expectationLanes = classifyScanLanes({
    ...laneInput,
    optionalFrameworkFailures: frameworkFailures(capabilityEvents),
  });
  const scanExpectations = checkScanExpectations(
    evidenceCensus,
    readProducedEvidence({ runRoot: outRoot, lanes: expectationLanes, requestedLanes: String(process.env.AKASHA_REQUESTED_LANES || "").split(",").map((lane) => lane.trim()).filter(Boolean), callsUsable }),
  );
  writeJson(path.join(outRoot, SCAN_EXPECTATIONS_FILE), scanExpectations);
  emitScanPhase(outRoot, "scan_expectations", "exit");
  emitScanPhase(outRoot, "render_pack", "enter");
  // Render pack gate: build when ANY renderable evidence exists (DATA rays, CALLS edges/abstains, or file inventory)
  const callsV1Exists = fs.existsSync(path.join(outRoot, "calls/v1/calls_edges.ndjson")) || fs.existsSync(path.join(outRoot, "calls/v1/calls_abstains.ndjson"));
  // The file inventory counts: a scan that indexed files but proved no call edge is a topology-only map, not a refusal.
  const hasRenderableEvidence = acceptedRayCountTotal > 0 || callsV1Exists || indexedSourceFiles(outRoot).length > 0;
  const renderPackBuild = hasRenderableEvidence
    ? compileRenderPackV1({
        runRoot: outRoot,
        allowPendingManifest: true,
        repoScanManifest: {
          repo: repoManifest,
          sourceCommit: resolved.sourceCommit,
          sourceDirty: resolved.sourceDirty,
          capturedAt: resolved.capturedAt,
          unknownCount: unknowns.length,
          unsupportedSurfaceCount: unsupported.length,
        },
      })
    : null;
  const renderPackProduced = renderPackBuild?.produced === true;
  const renderPackPath = path.join(outRoot, "render-pack/v1");
  const contextPacketPath = path.join(outRoot, "context-packets");
  const renderPackValidation: ReturnType<typeof runTargetValidation> = renderPackProduced
    ? runTargetValidation(renderPackPath)
    : { verdict: hasRenderableEvidence ? "RENDER_PACK_MERGE_NOT_PRODUCED" : "NO_RENDERABLE_EVIDENCE", passed: false };
  emitScanPhase(outRoot, "render_pack", "exit");
  emitScanPhase(outRoot, "context_packets", "enter");
  const contextPacketBuild: ReturnType<typeof runContextPacketAssembly> = renderPackProduced && renderPackValidation.passed
    ? runContextPacketAssembly(renderPackPath, contextPacketPath)
    : { verdict: renderPackProduced ? "RENDER_PACK_TARGET_VALIDATION_NOT_READY" : "RENDER_PACK_NOT_PRODUCED", produced: false, packetCount: 0 };
  const contextPacketsProduced = contextPacketBuild.produced;
  capabilityEvents.push({
    ...baseCapabilityEvent(
      "repo-render-pack-merge",
      renderPackProduced ? "ran" : acceptedRayCountTotal > 0 ? "blocked" : "skipped",
      renderPackProduced ? "Repo render-pack merge ran from accepted repo dispatch rays." : acceptedRayCountTotal > 0 ? "Accepted DATA rays existed but render-pack merge did not produce a pack." : "No accepted repo DATA rays were available.",
    ),
    inputArtifacts: acceptedRayCountTotal > 0 ? [repoRel(dataInventoryPath)] : [],
    outputArtifacts: renderPackProduced ? [repoRel(renderPackPath)] : [],
    acceptedRayCount: 0,
    unknownCount: 0,
  });
  capabilityEvents.push({
    ...baseCapabilityEvent(
      "context-packet-generation",
      contextPacketsProduced ? "ran" : renderPackProduced ? "blocked" : "skipped",
      contextPacketsProduced ? "Context packets were generated from the validated repo render-pack."
        : !renderPackProduced ? "No repo render-pack was produced."
        : !renderPackValidation.passed ? `Render-pack target validation did not pass (${[renderPackValidation.verdict, renderPackValidation.detail, renderPackValidation.diagnostic?.slice(0, 200)].filter(Boolean).join(": ")}); context packets were not built.`
        : `Context packet assembly did not pass (${[contextPacketBuild.verdict, contextPacketBuild.diagnostic?.slice(0, 200)].filter(Boolean).join(": ")}).`,
    ),
    inputArtifacts: renderPackProduced ? [repoRel(renderPackPath)] : [],
    outputArtifacts: contextPacketsProduced ? [repoRel(contextPacketPath)] : [],
  });
  for (const capability of REPO_CAPABILITIES) {
    if (capabilityEvents.some((event) => event.capabilityId === capability.id)) continue;
    capabilityEvents.push({
      ...baseCapabilityEvent(
        capability.id,
        capability.repoSafety === "unsupported_not_implemented" ? "unsupported" : capability.dispatchPolicy === "never_run_in_repo_scan" ? "blocked" : "skipped",
        capability.repoSafety === "unsupported_not_implemented"
          ? "Capability is not implemented."
          : capability.dispatchPolicy === "never_run_in_repo_scan"
          ? "Capability is not repo-safe to run."
          : "Capability inputs were not present.",
      ),
    });
  }
  const capabilityReport = {
    schemaVersion: "akasha.repo_capability_report.v0",
    repo: repoManifest,
    generatedFromSourceReadOnly: true,
    rustScanMode: args.rustScanMode,
    pythonScanMode: args.pythonScanMode,
    networkAllowed: args.allowNetwork,
    installMode: args.installMode,
    pythonBuildExecutionAllowed: args.pythonScanMode === "build-scip",
    pythonDependencyInstallRan: Boolean(pythonScipIndexReport?.installRan),
    pythonScipIndexGenerated: Boolean(pythonScipIndexReport?.scipIndexGenerated),
    pythonScipIndexPresent: Boolean(pythonScipIndexReport?.indexExists),
    pythonScipIndexPath: pythonScipIndexReport?.indexPath || null,
    buildExecutionAllowed: args.rustScanMode === "build-check" || args.pythonScanMode === "build-scip",
    rustSubstrate: rustSubstrateSummary ? {
      rustScanMode: rustSubstrateSummary.rustScanMode,
      networkAllowed: rustSubstrateSummary.networkAllowed,
      installMode: rustSubstrateSummary.installMode,
      buildExecutionAllowed: rustSubstrateSummary.buildExecutionAllowed,
      cargoFetchRan: Boolean(rustSubstrateSummary.cargoFetchRan),
      cargoCheckRan: Boolean(rustSubstrateSummary.cargoCheckRan),
      substrateEvidenceTier: rustSubstrateSummary.substrateEvidenceTier,
      blockedReason: rustSubstrateSummary.blockedReason || null,
      counts: rustSubstrateSummary.counts,
    } : null,
    typescriptSubstrate: typescriptSubstrateSummary ? {
      networkAllowed: typescriptSubstrateSummary.networkAllowed,
      installMode: typescriptSubstrateSummary.installMode,
      substrateEvidenceTier: typescriptSubstrateSummary.substrateEvidenceTier,
      blockedReason: typescriptSubstrateSummary.blockedReason || null,
      indexGenerated: Boolean(typescriptSubstrateSummary.indexGenerated),
      counts: typescriptSubstrateSummary.counts,
      resolutionCounts: typescriptSubstrateSummary.resolutionCounts,
    } : null,
    detectedSignals: detection.detections.map((row) => ({ name: row.name, surfaceKind: row.surfaceKind, supportStatus: row.supportStatus, evidenceRefs: row.evidenceRefs })),
    capabilities: REPO_CAPABILITIES.map((capability) => {
      const event = capabilityEvents.find((row) => row.capabilityId === capability.id);
      return {
        ...capability,
        status: event?.status || "skipped",
        reason: event?.reason || "Capability was represented but not run.",
        outputArtifacts: event?.outputArtifacts || [],
        acceptedRayCount: event?.acceptedRayCount || 0,
        unknownCount: event?.unknownCount || 0,
        ...(capability.id === "rust-language-substrate" ? {
          rustScanMode: args.rustScanMode,
          networkAllowed: args.allowNetwork,
          installMode: args.installMode,
          buildExecutionAllowed: args.rustScanMode === "build-check",
          cargoFetchRan: Boolean(rustSubstrateSummary?.cargoFetchRan),
          cargoCheckRan: Boolean(rustSubstrateSummary?.cargoCheckRan),
          substrateEvidenceTier: rustSubstrateSummary?.substrateEvidenceTier || (hasDetection(detection, "Rust") ? "blocked" : "lexical_only"),
          blockedReason: rustSubstrateSummary?.blockedReason || null,
        } : {}),
        ...(capability.id === "python-scip-language-substrate" ? {
          pythonScanMode: args.pythonScanMode,
          networkAllowed: args.allowNetwork,
          installMode: args.installMode,
          buildExecutionAllowed: args.pythonScanMode === "build-scip",
          installRan: Boolean(pythonScipIndexReport?.installRan),
          dependencyInstallMode: args.pythonScanMode === "build-scip" ? "explicit_trusted_build_mode" : "none",
          sandboxMode: pythonScipIndexReport?.sandboxMode || null,
          substrateEvidenceTier: pythonSubstrateSummary?.substrateEvidenceTier || (args.pythonScanMode === "build-scip" ? "blocked" : "ast"),
          indexGenerated: Boolean(pythonScipIndexReport?.indexExists),
          blockedReason: pythonScipIndexReport?.blockedReason || null,
        } : {}),
        ...(capability.id === "typescript-language-substrate" ? {
          networkAllowed: args.allowNetwork,
          installMode: args.installMode,
          substrateEvidenceTier: typescriptSubstrateSummary?.substrateEvidenceTier || (hasDetection(detection, "TypeScript/JavaScript") ? "blocked" : "scip_typescript"),
          blockedReason: typescriptSubstrateSummary?.blockedReason || null,
          indexGenerated: Boolean(typescriptSubstrateSummary?.indexGenerated),
        } : {}),
      };
    }),
    counts: {
      considered: REPO_CAPABILITIES.length,
      run: capabilityEvents.filter((row) => row.status === "ran").length,
      skipped: capabilityEvents.filter((row) => row.status === "skipped").length,
      blocked: capabilityEvents.filter((row) => row.status === "blocked").length,
      unsupported: capabilityEvents.filter((row) => row.status === "unsupported").length,
      planOnly: capabilityEvents.filter((row) => row.status === "plan_only").length,
    },
    producedArtifacts: capabilityEvents.flatMap((row) => row.outputArtifacts),
    limitations: [
      "Capability report records what ran, skipped, blocked, or is unsupported.",
      "Fixture-bound capabilities are not run by repo scan.",
      "Language substrate output does not imply DATA bridge support.",
      "Rust DATA bridge is unsupported_not_implemented.",
      "Skipped, blocked, or unsupported capabilities do not imply absence.",
    ],
    forbiddenClaimsNotMade: REPO_SCAN_FORBIDDEN_CLAIMS,
  };
  const renderPackVerdict: RepoScanManifest["verdict"] = contextPacketsProduced
    ? "REPO_CONTEXT_PACKETS_READY_WITH_SCOPED_GAPS"
    : renderPackProduced
    ? "REPO_RENDER_PACK_READY_WITH_SCOPED_GAPS"
    : acceptedRayCountTotal > 0
    ? "NEEDS_RENDER_PACK_OUTPUT_FIX"
    : orchestrationReport.dispatchRanCount > 0
    ? "REPO_DISPATCH_READY_RENDER_PACK_SKIPPED_WITH_SCOPED_GAPS"
    : manifestVerdict(orchestrationReport);
  // Framework-agnostic data-coverage status: distinguishes true 0-ray absence from a detected-but-
  // unmapped data layer (the empty-success honesty fix). Pure classification of facts already produced.
  const detectionScopePartial = detectionScopePartialFrom(detection.detectionScopes ?? []);
  const dataCoverage = computeDataCoverage({
    detections: detection.detections.map((d) => ({ name: d.name, surfaceKind: String(d.surfaceKind), confidence: d.confidence, supportStatus: d.supportStatus, evidenceRefs: d.evidenceRefs, matchedFiles: d.matchedFiles })),
    planEntries: orchestrationPlan.entries.map((e) => ({ candidateAdapterId: e.candidateAdapterId, adapterSlot: e.adapterSlot, surfaceName: e.surfaceName, supportStatus: e.supportStatus, dispatchDecision: e.dispatchDecision, reason: e.reason, missingInputs: e.missingInputs, evidenceRefs: e.evidenceRefs })),
    dispatchResults: dispatchResults.map((r) => ({ adapterId: r.adapterId, planEntryId: r.planEntryId, status: r.status, acceptedRayCount: r.acceptedRayCount })),
    acceptedRayCountTotal,
    dataInventoryObjectCount: dataInventory.report.objectCount,
    renderPackProduced,
    detectionScopePartial,
    // Authoritative per-adapter ray tallies so a surface's coverage reflects ITS rays (not a sibling's).
    surfaceRayCounts: {
      "raw-sql": rawSqlAcceptedRayCount,
      "supabase-postgres": supabaseAcceptedRayCount,
      "prisma": prismaAcceptedRayCount,
      "rust-sqlx": rustSqlxAcceptedRayCount,
      "rust-diesel": dieselAcceptedRayCount,
      "diesel": dieselAcceptedRayCount,
      "rust-seaorm": seaormAcceptedRayCount,
      "seaorm": seaormAcceptedRayCount,
      "django-orm": djangoAcceptedRayCount,
      "sqlalchemy": sqlalchemyAcceptedRayCount,
    },
    // Python ORM adapters are gated by the Python semantic substrate. If that substrate was UNAVAILABLE
    // (AST timed out / failed, or the SCIP overlay did not reach scip_python), the adapters were NOT
    // exercised -> classify blocked_upstream (NOT fixture_bound). Only populated when a real upstream block
    // occurred (substrate attempted in build-scip mode and did not come up).
    ...(pythonSubstrateUpstreamBlock
      ? {
          upstreamBlockedAdapters: Object.fromEntries(
            ([["django-orm", pythonSubstrateUpstreamBlock], ["sqlalchemy", pythonSubstrateUpstreamBlock]] as const)
              .filter(([id]) => (id === "django-orm" && hasDetection(detection, "Django")) || (id === "sqlalchemy" && hasDetection(detection, "SQLAlchemy"))),
          ),
        }
      : {}),
  });

  // ---- Front-half coverage ledger: did detection + enumeration + indexing cover the repo enough to
  // trust the result? Reads substrate file lists + accepted-ray source files (fs reads here; the
  // decision is the pure computeFrontHalfCoverage). ----
  const readNd = (fp: string): any[] => { if (!fs.existsSync(fp)) return []; const t = fs.readFileSync(fp, "utf8").trim(); return t ? t.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []; };
  const collectRayFiles = (): string[] => {
    const rp = path.join(outRoot, "render-pack/v1/render_data_rays.ndjson");
    if (fs.existsSync(rp)) return readNd(rp).map((r: any) => String(r.from_file_ref || "")).filter(Boolean);
    const aoRoot = path.join(outRoot, "adapter-outputs");
    const out: string[] = [];
    if (fs.existsSync(aoRoot)) for (const dir of fs.readdirSync(aoRoot)) {
      const f = path.join(aoRoot, dir);
      try { for (const e of fs.readdirSync(f)) if (/_data_rays\.ndjson$/.test(e)) for (const r of readNd(path.join(f, e))) out.push(String((r as any).source_file_ref || (r as any).from_file_ref || "")); } catch { /* skip */ }
    }
    return out.filter(Boolean);
  };
  const indexedFilesFor = (lang: string): string[] => {
    const f = path.join(outRoot, `language-substrate/${lang}/merged/v1/language_files.ndjson`);
    return fs.existsSync(f) ? readNd(f).map((r: any) => String(r.path || "")).filter(Boolean) : [];
  };
  const allRayFiles = collectRayFiles();
  const fhLanguages: LanguageCoverageInput[] = [];
  for (const lang of ["python", "typescript", "rust"]) {
    const indexed = indexedFilesFor(lang);
    const rayFiles = allRayFiles.filter((f) => languageOfFile(f) === lang);
    if (indexed.length === 0 && rayFiles.length === 0) continue;
    fhLanguages.push({ language: lang, filesEnumerated: indexed.length, filesIndexed: indexed.length, indexedFiles: indexed, rayFiles });
  }
  const otherRayFiles = allRayFiles.filter((f) => languageOfFile(f) === null);
  if (otherRayFiles.length) fhLanguages.push({ language: "non_source", filesEnumerated: 0, filesIndexed: 0, indexedFiles: [], rayFiles: otherRayFiles });
  const frontHalfCoverage = computeFrontHalfCoverage({
    anyDataSurfaceDetected: (dataCoverage.detectedDataFrameworks?.length ?? 0) > 0,
    dataCoverageStatus: dataCoverage.status,
    detectionScopes: detection.detectionScopes ?? [],
    capDetails: detection.enumeration?.capDetails ?? [],
    languages: fhLanguages,
  });
  // Additive top-level honesty: blocked semantic capability remains visible without requiring
  // consumers to inspect capability-events.ndjson. The finalized manifest decides terminal exit.
  const blockedTiers = capabilityEvents
    .filter((event) => event.status === "blocked" && /language-substrate$/.test(event.capabilityId))
    .map((event) => ({ capabilityId: event.capabilityId, reason: event.reason }));
  // The final lane policy adds the optional framework lanes (including events recorded after the render pack).
  const lanePolicy = classifyScanLanes({
    ...laneInput,
    // The CALLS postpass has its own lane below; its capability event is not a framework failure.
    optionalFrameworkFailures: frameworkFailures(capabilityEvents),
  });

  let manifest: RepoScanManifest = {
    schemaVersion: REPO_SCAN_MANIFEST_V1,
    verdict: renderPackVerdict,
    scanVerdict: renderPackVerdict,
    pipelineVersion: capturePipelineVersion(ROOT),
    sourceCommit: resolved.sourceCommit,
    sourceDirty: resolved.sourceDirty,
    capturedAt: resolved.capturedAt,
    repo: repoManifest,
    outputPaths: {
      root: repoRel(outRoot),
      source: repoRel(sourcePath),
      detection: repoRel(detectionPath),
      toolchain: repoRel(toolchainPath),
      unsupportedSurfaces: repoRel(unsupportedPath),
      unknowns: repoRel(unknownsPath),
      capabilityReport: repoRel(capabilityReportPath),
      capabilityEvents: repoRel(capabilityEventsPath),
      ...(dataInventoryProduced ? {
        dataInventory: repoRel(dataInventoryPath),
        dataAttributes: repoRel(dataAttributesPath),
        dataInventoryReport: repoRel(dataInventoryReportPath),
        dataInventoryUnknowns: repoRel(dataInventoryUnknownsPath),
      } : {}),
      orchestrationPlan: repoRel(orchestrationPlanPath),
      dispatchResults: repoRel(dispatchResultsPath),
      orchestrationReport: repoRel(orchestrationReportPath),
      renderPack: repoRel(path.join(outRoot, "render-pack/v1")),
      contextPackets: repoRel(path.join(outRoot, "context-packets")),
    },
    profile: args.profile,
    allowNetwork: args.allowNetwork,
    installMode: args.installMode,
    blockedTiers,
    lanePolicy,
    expectations: scanExpectations,
    rustScanMode: args.rustScanMode,
    rustAnalyzerProfile: {
      requestedMode: (process.env.AKASHA_RUST_REQUESTED_MODE || (args.rustScanMode === "build-scip" ? "SEMANTIC" : "LEXICAL")) as "AUTO" | "SEMANTIC" | "LEXICAL",
      effectiveMode: (process.env.AKASHA_RUST_EFFECTIVE_MODE || (hasDetection(detection, "Rust") ? args.rustScanMode === "build-scip" ? "SEMANTIC" : "LEXICAL" : "NOT_APPLICABLE")) as "SEMANTIC" | "LEXICAL" | "NOT_APPLICABLE",
      analyzerPath: process.env.AKASHA_RUST_ANALYZER_PATH || null,
      analyzerVersion: toolchain.checks.find((row) => row.tool === "rust-analyzer")?.version || null,
      trustState: (process.env.AKASHA_RUST_TRUST_STATE || "TRUST_REQUIRED") as "TRUSTED" | "TRUST_REQUIRED" | "DENIED",
      installPolicy: (process.env.AKASHA_INSTALL_POLICY || "NEVER") as "NEVER" | "ASK" | "ALLOWED",
      fallbackReason: process.env.AKASHA_RUST_FALLBACK_REASON || rustSubstrateSummary?.blockedReason || null,
      fallbackReasons: rustBlockers,
      semanticAttempted: args.rustScanMode === "build-scip",
      semanticCompleted: rustSemanticCompleted,
    },
    pythonScanMode: args.pythonScanMode,
    pythonBuildExecutionAllowed: args.pythonScanMode === "build-scip",
    pythonDependencyInstallRan: Boolean(pythonScipIndexReport?.installRan),
    pythonScipIndexGenerated: Boolean(pythonScipIndexReport?.scipIndexGenerated),
    pythonScipIndexPresent: Boolean(pythonScipIndexReport?.indexExists),
    ...(pythonScipIndexReport?.indexPath ? { pythonScipIndexPath: pythonScipIndexReport.indexPath } : {}),
    buildExecutionAllowed: args.rustScanMode === "build-check" || args.pythonScanMode === "build-scip",
    cargoFetchRan: Boolean(rustSubstrateSummary?.cargoFetchRan),
    cargoCheckRan: Boolean(rustSubstrateSummary?.cargoCheckRan),
    substrateEvidenceTier: rustSubstrateSummary?.substrateEvidenceTier,
    ...(typescriptSubstrateSummary ? {
      typescriptSubstrateProduced: Boolean(!typescriptSubstrateSummary.blockedReason),
      typescriptSubstratePath: repoRel(typescriptSubstratePath),
      typescriptSubstrateEvidenceTier: typescriptSubstrateSummary.substrateEvidenceTier,
      typescriptSubstrateFileCount: Number(typescriptSubstrateSummary?.counts?.files || 0),
      typescriptSubstrateSymbolCount: Number(typescriptSubstrateSummary?.counts?.symbols || 0),
      typescriptSubstrateReferenceCount: Number(typescriptSubstrateSummary?.counts?.references || 0),
      typescriptSubstrateCallCount: Number(typescriptSubstrateSummary?.counts?.calls || 0),
      typescriptSubstrateUnknownCount: Number(typescriptSubstrateSummary?.counts?.unknowns || 0),
    } : {}),
    ...(pythonSubstrateSummary ? {
      pythonSubstrateProduced: Boolean(!pythonSubstrateSummary.blockedReason),
      pythonSubstratePath: repoRel(pythonSubstratePath),
      pythonSubstrateEvidenceTier: pythonSubstrateSummary.substrateEvidenceTier === "scip_python" ? "scip_python" : "ast",
      pythonSubstrateFileCount: Number(pythonSubstrateSummary?.counts?.files || 0),
      pythonSubstrateSymbolCount: Number(pythonSubstrateSummary?.counts?.symbols || 0),
      pythonSubstrateReferenceCount: Number(pythonSubstrateSummary?.counts?.references || 0),
      pythonSubstrateCallCount: Number(pythonSubstrateSummary?.counts?.calls || 0),
      pythonSubstrateUnknownCount: Number(pythonSubstrateSummary?.counts?.unknowns || 0),
    } : {}),
    detectedSurfaceCounts: detection.counts,
    supportedDispatchedCounts: { adapters: orchestrationReport.dispatchRanCount, renderPacks: renderPackProduced ? 1 : 0, contextPackets: contextPacketsProduced ? 1 : 0 },
    dataInventoryProduced,
    dataInventoryObjectCount: dataInventory.report.objectCount,
    ...(dataInventoryProduced ? { dataInventoryPath: repoRel(dataInventoryPath) } : {}),
    dataInventoryUnknownCount: dataInventory.report.unknownCount,
    supabaseDispatchProduced: Boolean(supabaseEntry),
    supabaseAcceptedRayCount,
    supabaseUnknownCount,
    prismaDispatchProduced,
    prismaAcceptedRayCount,
    prismaUnknownCount,
    rustSqlxDispatchProduced: Boolean(rustSqlxEntry),
    rustSqlxAcceptedRayCount,
    rustSqlxUnknownCount,
    rawSqlLane: {
      applicable: hasDetection(detection, "Raw SQL files"),
      attempted: Boolean(rawSqlEntry),
      candidates: rawSqlCandidateCount,
      accepted: rawSqlAcceptedRayCount,
      abstained: rawSqlUnknownCount,
      failureReason: hasDetection(detection, "Raw SQL files") && !rawSqlEntry ? "RAW_SQL_LANE_FAILED: packaged adapter registration unavailable or DATA inventory missing" : null,
    },
    djangoDispatchProduced,
    djangoAcceptedRayCount,
    djangoUnknownCount,
    sqlalchemyDispatchProduced,
    sqlalchemyAcceptedRayCount,
    sqlalchemyUnknownCount,
    acceptedRayCountTotal,
    dataCoverage,
    frontHalfCoverage,
    // Python AST substrate scale metadata: the timeout used, elapsed, file count, and typed outcome — so a
    // behemoth-scale timeout is recorded by its real cause (and the chosen timeout/elapsed are never hidden).
    pythonAstSubstrate: {
      schemaVersion: "akasha.python_ast_substrate_scale.v0",
      astStatus: pythonAstStatus,
      timedOut: pythonAstTimedOut,
      timeoutMs: pythonAstTimeoutPolicy?.timeoutMs ?? null,
      timeoutBasis: pythonAstTimeoutPolicy?.basis ?? null,
      timeoutRationale: pythonAstTimeoutPolicy?.rationale ?? null,
      scaleClass: pythonAstTimeoutPolicy?.scaleClass ?? null,
      elapsedMs: pythonAstElapsedMs,
      pythonFileCount,
      outcomeReason: pythonAstOutcomeReason,
      upstreamBlock: pythonSubstrateUpstreamBlock,
    },
    // Python semantic Node-heap provisioning (Large-Repo Heap Provisioning v0): the scale-aware heap applied
    // to the scip index + merge/enrichment stages, so the prior default-heap merged-consumer-zero is fixed.
    pythonSemanticHeap: pythonScipHeapPolicy ? {
      schemaVersion: "akasha.python_semantic_heap.v0",
      pythonScipNodeHeapMb: pythonScipHeapPolicy.heapMb,
      pythonScipContainerMemory: pythonScipHeapPolicy.containerMemory,
      pythonScipScaleClass: pythonScipHeapPolicy.scaleClass,
      pythonScipHeapBasis: pythonScipHeapPolicy.basis,
      pythonMergeNodeHeapMb: pythonMergeHeapPolicy?.heapMb ?? null,
      pythonMergeScaleClass: pythonMergeHeapPolicy?.scaleClass ?? null,
      pythonScipEnvironmentMode: pythonScipIndexReport?.pythonScipEnvironmentMode ?? null,
      editableInstallStatus: pythonScipIndexReport?.editableInstallStatus ?? null,
      pythonMergeInputReferenceCount: Number(pythonScipEnrichmentReport?.counts?.references || 0),
      pythonMergeInputOccurrenceCount: Number(pythonScipIndexReport?.inspection?.occurrences || 0),
      reason: pythonScipHeapPolicy.reason,
    } : null,
    unsupportedSurfaceCount: unsupported.length,
    unknownCount: unknowns.length,
    blockedCount,
    orchestrationPlanProduced: true,
    dispatchAttempted: orchestrationReport.dispatchAttempted,
    dispatchRanCount: orchestrationReport.dispatchRanCount,
    dispatchSkippedCount: orchestrationReport.dispatchSkippedCount,
    dispatchBlockedCount: orchestrationReport.dispatchBlockedCount,
    fixtureBoundAdapterCount: orchestrationReport.fixtureBoundAdapterCount,
    blockedMissingInputCount: orchestrationReport.blockedMissingInputCount,
    renderPackProduced,
    ...(renderPackProduced ? {
      renderPackPath: repoRel(renderPackPath),
      renderPackDataStarCount: renderPackBuild!.counts.dataStars,
      renderPackDataRayCount: renderPackBuild!.counts.dataRays,
      renderPackFileTileCount: renderPackBuild!.counts.fileTiles,
      renderPackValidationVerdict: renderPackValidation.verdict,
    } : {
      renderPackValidationVerdict: renderPackValidation.verdict,
    }),
    ...(contextPacketsProduced ? {
      contextPacketPath: repoRel(contextPacketPath),
      contextPacketCount: contextPacketBuild.packetCount,
      contextPacketValidationVerdict: contextPacketBuild.verdict,
    } : {
      contextPacketValidationVerdict: contextPacketBuild.verdict,
    }),
    contextPacketsProduced,
    limitations: [
      "Repo scan v0 resolves source, detects surfaces, checks toolchains, and produces an adapter orchestration plan.",
      `Rust scan mode: ${args.rustScanMode}. Cargo fetch ran: ${Boolean(rustSubstrateSummary?.cargoFetchRan)}. Cargo check ran: ${Boolean(rustSubstrateSummary?.cargoCheckRan)}.`,
      `Python scan mode: ${args.pythonScanMode}. Python dependency install ran: ${Boolean(pythonScipIndexReport?.installRan)}. Python SCIP index present: ${Boolean(pythonScipIndexReport?.indexExists)}.`,
      args.pythonScanMode === "build-scip"
        ? "Python build-scip mode was explicitly requested; dependency installation may execute package build hooks and is recorded as trusted build evidence."
        : pythonSemanticRequested
          ? "Python semantic mode ran scip-python natively; no dependency was installed and no repository code ran."
          : "Python scan was AST-only (--python-scan-mode ast).",
      args.rustScanMode === "build-check"
        ? "Rust build-check mode was explicitly requested; cargo check may execute build scripts or proc-macros in the scanned repo."
        : "Rust default/cargo-fetch modes do not run cargo check or build scripts.",
      "Adapter dispatch only runs for entries marked dispatch_ready.",
      "A skipped adapter is not evidence of absence.",
      "Fixture-bound adapters are not repo-ready.",
      orchestratorStatus,
      renderPackProduced
        ? "Repo render-pack/v1 was produced from accepted repo dispatch outputs only."
        : acceptedRayCountTotal > 0
        ? "Repo render-pack/v1 was not produced even though accepted repo DATA rays exist; this is a render-pack merge output issue."
        : "Repo render-pack/v1 was not produced because no accepted repo DATA rays were available.",
      contextPacketsProduced
        ? "Repo context packets were produced from the validated repo render-pack."
        : renderPackProduced
        ? "Repo context packets were not produced because packet assembly or render-pack target validation did not pass."
        : "Repo context packets were not produced because no repo render-pack was produced.",
      shouldDiscoverDataInventory
        ? `DATA inventory discovery parsed supported static schema sources: ${[
            shouldDiscoverSqlDataInventory ? "SQL DDL" : "",
            shouldDiscoverPrismaDataInventory ? "Prisma schema" : "",
          ].filter(Boolean).join(", ")}.`
        : "DATA inventory discovery did not run because no supported schema source was detected.",
      ...orchestrationReport.limitations,
    ],
    forbiddenClaimsNotMade: REPO_SCAN_FORBIDDEN_CLAIMS,
    generatedAt: new Date().toISOString(),
  };

  // Citation and health gates are applied after every substrate/postpass has closed, before the
  // summary-last manifest commit marker is written. A dirty/non-git source still yields a useful
  // scratch root, but it is explicitly UNPINNED_SOURCE and never citable. A bundled artifact is
  // required for a citable pipeline stamp; dev-entry scans retain a SHA but are flagged honestly.
  manifest = finalizeRepoScanManifestV1(manifest, outRoot, resolved, manifest.pipelineVersion!);
  const provenCallEdges = Number(callsSummary?.provenCallEdges ?? callsSummary?.counts?.provenEdges ?? 0);
  const emptyGraph = zeroEdgeDiagnostic(lanePolicy, provenCallEdges);
  const laneCompletionDiagnostics = laneDiagnostics(lanePolicy);
  const completionDiagnostics: ScanManifestDiagnostic[] = [
    ...laneCompletionDiagnostics,
    ...(emptyGraph ? [emptyGraph] : []),
    // Expectation gaps a lane already reports (zero edges, a blocked requested lane) are not repeated.
    ...scanExpectations.diagnostics.filter((row) => !laneCompletionDiagnostics.some((lane) => lane.code === row.code)).map((row) => ({ code: row.code, message: row.message, phase: "scan_expectations", nextStep: row.nextStep, check: row.check, evidence: row.evidence })),
    ...(manifest.machineReadable?.citable !== true ? [{ code: "SCAN_NOT_CITABLE", message: `Citation flags: ${(manifest.machineReadable?.flags ?? []).join(", ") || "unknown"}.`, phase: "scan_artifacts" }] : []),
    ...(!renderPackProduced ? [{ code: "RENDER_PACK_NOT_READY", message: String(renderPackValidation.verdict), phase: "render_pack" }] : []),
  ];
  const usableSubstrate = hasUsableSubstrate(outRoot);
  const repositoryTerminalState = chooseRepositoryTerminalState({ lanes: lanePolicy, usableSubstrate, renderPackProduced, provenCallEdges, expectationGaps: scanExpectations.diagnostics.length });
  Object.assign(manifest, terminalContract({ state: repositoryTerminalState, usableSubstrate, diagnostics: completionDiagnostics }));
  manifest = finalizeRepoScanManifestV1(manifest, outRoot, resolved, manifest.pipelineVersion!);

  writeJson(sourcePath, { schemaVersion: "akasha.repo_source.v0", resolvedRepoInput: resolved, caveats: BASE_REPO_SCAN_CAVEATS });
  writeJson(detectionPath, detection);
  writeJson(toolchainPath, toolchain);
  writeJson(orchestrationPlanPath, orchestrationPlan);
  writeNdjson(dispatchResultsPath, dispatchResults);
  writeJson(orchestrationReportPath, orchestrationReport);
  writeJson(capabilityReportPath, capabilityReport);
  writeNdjson(capabilityEventsPath, capabilityEvents);
  writeNdjson(unsupportedPath, unsupported);
  writeNdjson(unknownsPath, unknowns);
  emitScanPhase(outRoot, "context_packets", "exit");
  emitScanPhase(outRoot, "scan_artifacts", "exit");
  writeTerminalRepoScanManifest(outRoot, manifest);

  // UI-AUTOBOOT-V0: this is the one canonical completion evaluation. Wrappers keep their own
  // stricter verdicts, but no wrapper is allowed to reinterpret boot eligibility.
  const scanCompletion = emitScanCompletion({ runRoot: outRoot, manifest: manifest as any, substrateDegraded, diagnostics: manifest.diagnostics });
  const uiAutoboot = await ensureUiForCompletedScan({
    repoPath: resolved.workingTreePath,
    runRoot: outRoot,
    noOpen: args.noOpen,
    agentMode: args.agentMode,
    ttyEligible: args.openUi || Boolean(process.stdout.isTTY),
    disabledReason: args.noUiAutoboot || process.env.AKASHA_DISABLE_UI_AUTOSTART === "1" ? "explicit_harness_exclusion" : null,
  });

  // Packaged: keep this summary INSIDE the run root (under the user repo's .akasha/topology) — never write a
  // stray agent-context-readiness/ dir at the user's repo root. Dev: the workspace REPORT_DIR as before.
  const reportDir = pkgRuntime.packaged() ? path.join(outRoot, "scan-diagnostics") : REPORT_DIR;
  fs.mkdirSync(reportDir, { recursive: true });
  writeJson(path.join(reportDir, "latest-repo-scan-summary.json"), {
    verdict: manifest.verdict,
    target: repoRel(outRoot),
    sourceKind: resolved.sourceKind,
    safeRepoSlug: resolved.safeRepoSlug,
    detected: detection.counts,
    unsupported: unsupported.length,
    unknowns: unknowns.length,
    blockedTiers,
    orchestration: {
      verdict: orchestrationReport.verdict,
      entries: orchestrationPlan.counts.entries,
      dispatchRan: orchestrationReport.dispatchRanCount,
      dispatchSkipped: orchestrationReport.dispatchSkippedCount,
      dispatchBlocked: orchestrationReport.dispatchBlockedCount,
      fixtureBound: orchestrationReport.fixtureBoundAdapterCount,
      blockedMissingInputs: orchestrationReport.blockedMissingInputCount,
    },
    dataInventory: {
      produced: dataInventoryProduced,
      objectCount: dataInventory.report.objectCount,
      attributeCount: dataInventory.report.attributeCount,
      unknownCount: dataInventory.report.unknownCount,
    },
    typescriptDiscovery: typescriptSubstrateSummary ? {
      discoveryLimits: typescriptSubstrateSummary.discoveryLimits ?? null,
      discoveryTruncations: Number(typescriptSubstrateSummary.discoveryTruncations ?? 0),
      discoveryTruncationDetails: typescriptSubstrateSummary.discoveryTruncationDetails ?? [],
    } : null,
      supabase: {
        produced: Boolean(supabaseEntry),
        acceptedRayCount: supabaseAcceptedRayCount,
        unknownCount: supabaseUnknownCount,
      },
      rustSqlx: {
        produced: Boolean(rustSqlxEntry),
        acceptedRayCount: rustSqlxAcceptedRayCount,
        unknownCount: rustSqlxUnknownCount,
      },
    renderPackProduced,
    contextPacketsProduced,
    scanCompletion,
    uiAutoboot,
  });

  process.exitCode = manifest.terminalExitCode;
  console.log(JSON.stringify({
    verdict: manifest.verdict,
    // The exit code alone cannot tell READY from PARTIAL_READY or TOPOLOGY_ONLY_READY (all exit 0).
    terminalState: manifest.terminalState,
    terminalExitCode: manifest.terminalExitCode,
    expectations: { status: scanExpectations.status, attribute: scanExpectations.attribute },
    target: repoRel(outRoot),
    safeRepoSlug: resolved.safeRepoSlug,
    detected: detection.counts,
    unsupported: unsupported.length,
    unknowns: unknowns.length,
    substrateDegraded,
    blockedTiers,
    orchestration: {
      entries: orchestrationPlan.counts.entries,
      dispatchRan: orchestrationReport.dispatchRanCount,
      dispatchSkipped: orchestrationReport.dispatchSkippedCount,
      dispatchBlocked: orchestrationReport.dispatchBlockedCount,
    },
    dataInventory: {
      produced: dataInventoryProduced,
      objectCount: dataInventory.report.objectCount,
      unknownCount: dataInventory.report.unknownCount,
    },
    typescriptDiscovery: typescriptSubstrateSummary ? {
      discoveryLimits: typescriptSubstrateSummary.discoveryLimits ?? null,
      discoveryTruncations: Number(typescriptSubstrateSummary.discoveryTruncations ?? 0),
      discoveryTruncationDetails: typescriptSubstrateSummary.discoveryTruncationDetails ?? [],
    } : null,
    supabase: {
      produced: Boolean(supabaseEntry),
      acceptedRayCount: supabaseAcceptedRayCount,
      unknownCount: supabaseUnknownCount,
    },
    rustSqlx: {
      produced: Boolean(rustSqlxEntry),
      acceptedRayCount: rustSqlxAcceptedRayCount,
      unknownCount: rustSqlxUnknownCount,
    },
    django: {
      produced: djangoDispatchProduced,
      acceptedRayCount: djangoAcceptedRayCount,
      unknownCount: djangoUnknownCount,
    },
    sqlalchemy: {
      produced: sqlalchemyDispatchProduced,
      acceptedRayCount: sqlalchemyAcceptedRayCount,
      unknownCount: sqlalchemyUnknownCount,
    },
    scanCompletion,
    ui: { status: uiAutoboot.status, ui_url: uiAutoboot.ui_url, ui_root_id: uiAutoboot.ui_root_id, reason: uiAutoboot.reason },
  }, null, 2));
}

main().catch((cause) => {
  try {
    finalizeUnhandledScanFailure(cause);
    console.error(cause);
    process.exitCode = 2;
  } catch (terminalCause) {
    console.error(terminalCause);
    process.exitCode = 1;
  }
});
