// Akasha Scan Orchestration + Hang-Guarded Serve v0 — the local connect-a-repo -> scan -> serve-ready spine.
//
// repo input -> resolve -> safe default scan -> validate -> unknownRole sidecar -> MCP serve-ready check,
// with PER-PHASE TIMING + TIMEOUT GUARDS + RESUMABLE DIAGNOSTICS so arbitrary-repo scans (the known
// seaography-class hang) DEGRADE WITH PRECISE PHASE DIAGNOSTICS instead of hanging silently.
//
// Akasha calls no LLM and infers nothing. Default scan stays safe/no-install/no-build; build modes
// stay explicit. ai_inferred stays separate from verified; canPresentAsCompleteGraph stays false.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseRepoSource, safeRepoSlug } from "./repo-source-resolver-v0";
import { buildUnknownRoles } from "./build-universal-unknown-roles-v0";
import { readVerifiedTopology, listUnknowns, autocomplete, writeInferred, canonicalJson } from "./mcp-topology-reader-v0";
import { assertRequestedTiers, computeOrchestrationVerdict } from "./lib/requested-tier-assertion-v0";
import { resolveRustScanMode, runRustSemanticPreflight, decideRustIngestRoute, writeRustIngestDiagnostic } from "./rust-ingest-policy-v0";
import * as pkgRuntime from "./lib/akasha-pkg-runtime-v0";
import { capturePipelineVersion, REPO_SCAN_MANIFEST_V1, terminalContract, writeTerminalRepoScanManifest } from "./lib/repo-scan-manifest-v1";
import { emitScanCompletion } from "./lib/scan-completion-v0";

type Json = Record<string, any>;
const ROOT = process.cwd();

type PhaseStatus = "pending" | "running" | "ready" | "skipped" | "blocked" | "failed" | "timed_out";

// Canonical phase model + sane default timeouts (ms). Configurable via CLI overrides.
const DEFAULT_TIMEOUTS_MS: Record<string, number> = {
  source_resolve: 120_000,
  detection: 60_000,
  capability_plan: 30_000,
  toolchain_guard: 60_000,
  data_inventory: 120_000,
  data_dispatch: 180_000,
  language_substrate: 180_000,
  render_pack: 120_000,
  context_packets: 120_000,
  unknown_roles: 60_000,
  validation: 180_000,
  mcp_serve_ready: 60_000,
};
// Phases the monolithic scan child performs internally (derived from breadcrumbs), in order.
const SCAN_INTERNAL_PHASES = ["source_resolve", "detection", "toolchain_guard", "data_inventory", "capability_plan", "data_dispatch", "language_substrate", "render_pack", "context_packets"];
const CANONICAL_PHASES = ["source_resolve", "detection", "capability_plan", "toolchain_guard", "language_substrate", "data_inventory", "data_dispatch", "render_pack", "context_packets", "unknown_roles", "validation", "mcp_serve_ready"];

interface PhaseRecord {
  phaseName: string;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  status: PhaseStatus;
  inputs: string[];
  outputs: string[];
  errors: string[];
  warnings: string[];
  caveats: string[];
  partialArtifacts: string[];
  timeoutMs: number;
  blockerCode: string | null;
}

interface Args {
  repo: string;
  profile: string;
  allowNetwork: boolean;
  noInstall: boolean;
  rustScanMode: string;
  rustScipRunner: string;
  rustCallsMode: string;
  callsPostpassMode: string;
  pythonScanMode: string;
  pythonAstTimeoutMs: string;
  pythonNodeHeapMb: string;
  pythonScipEnvironment: string;
  force: boolean;
  scanTimeoutMs: number;
  overallTimeoutMs: number;
}

function parseArgs(): Args {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const get = (n: string): string | undefined => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const has = (n: string): boolean => argv.includes(n);
  return {
    repo: get("--repo") || "",
    profile: get("--profile") || "auto",
    allowNetwork: String(get("--allow-network") || "false").toLowerCase() === "true",
    noInstall: has("--no-install") || true,
    rustScanMode: get("--rust-scan-mode") || "semantic_auto",   // STANDARD default: semantic_auto (degrades to lexical_only LOUDLY via preflight)
    rustScipRunner: get("--rust-scip-runner") || "auto",        // SCIP runner backend: auto = host-if-available-else-docker
    rustCallsMode: get("--rust-calls-mode") || "auto",          // LEGACY: maps to --calls-postpass-mode when the shared flag is unset
    callsPostpassMode: get("--calls-postpass-mode") || "",      // shared run-level CALLS trigger (auto|required|off); empty = unset
    pythonScanMode: get("--python-scan-mode") || "ast",
    pythonAstTimeoutMs: get("--python-ast-timeout-ms") || "",
    pythonNodeHeapMb: get("--python-node-heap-mb") || "",
    pythonScipEnvironment: get("--python-scip-environment") || "",
    force: has("--force"),
    scanTimeoutMs: Number(get("--scan-timeout-ms") || 600_000),
    overallTimeoutMs: Number(get("--overall-timeout-ms") || 900_000),
  };
}

const ISO = () => new Date().toISOString();
function readJson(fp: string): Json | null { if (!fs.existsSync(fp)) return null; try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return null; } }
function readNdjson(fp: string): Json[] { if (!fs.existsSync(fp)) return []; const t = fs.readFileSync(fp, "utf8").trim(); return t ? t.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []; }
function writeJson(fp: string, v: unknown): void { fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, `${JSON.stringify(v, null, 2)}\n`, "utf8"); }
function toRepoPath(p: string): string { return path.relative(ROOT, p).replace(/\\/g, "/"); }

function computeSlug(repo: string): { slug: string; originalInput: string } {
  const source = parseRepoSource(repo);
  const originalInput = (source as any).kind === "local" ? (source as any).path : (source as any).kind === "github" ? `github:${(source as any).owner}/${(source as any).repo}` : (source as any).url;
  return { slug: safeRepoSlug(originalInput), originalInput };
}

function mkPhase(name: string): PhaseRecord {
  return { phaseName: name, startedAt: null, endedAt: null, durationMs: null, status: "pending", inputs: [], outputs: [], errors: [], warnings: [], caveats: [], partialArtifacts: [], timeoutMs: DEFAULT_TIMEOUTS_MS[name] || 120_000, blockerCode: null };
}

function main(): void {
  const args = parseArgs();
  if (!args.repo) throw new Error("Missing --repo");
  const startedAt = ISO();
  const { slug, originalInput } = computeSlug(args.repo);
  // Packaged (installed akasha-cli): relocate the run root under the user repo's .akasha/topology (matching
  // init). ROOT is the user repo (agent-cli spawns us with cwd=repo). Dev: keep topology/repos under the ws.
  const outRoot = pkgRuntime.packaged()
    ? path.join(args.repo, ".akasha", "topology", slug)
    : path.join(ROOT, "topology", "repos", slug);
  const diagDir = path.join(outRoot, "scan-diagnostics");
  const progressPath = path.join(diagDir, "phase-progress.v0.ndjson");

  const phases: Record<string, PhaseRecord> = {};
  for (const p of CANONICAL_PHASES) phases[p] = mkPhase(p);
  const events: Json[] = [];
  const blockerCodes: string[] = [];
  const ev = (phase: string, kind: string, extra: Json = {}) => events.push({ phase, kind, ts: ISO(), ...extra });

  // ---- Rust ingest policy (Rust Semantic Ingest Standard v0): resolve operator mode -> bounded semantic
  //      preflight -> route. semantic_auto degrades to lexical_only LOUDLY; lexical_only never probes; the
  //      downstream scan receives a mode it understands (no-install | build-scip). Diagnostic is written so the
  //      MCP coverage envelope can surface the Rust evidence tier. Non-Rust repos: rust_detected=false -> lexical.
  const operatorRustMode = resolveRustScanMode(args.rustScanMode);
  const repoLocalPath = (() => { try { const s = parseRepoSource(args.repo) as any; return s.kind === "local" ? s.path : args.repo; } catch { return args.repo; } })();
  const rustPreflight = runRustSemanticPreflight({ repoRoot: repoLocalPath, timeoutMs: 30000 });
  const rustRoute = decideRustIngestRoute(operatorRustMode, rustPreflight);
  try { writeRustIngestDiagnostic(outRoot, rustPreflight, rustRoute); } catch { /* best-effort diagnostic */ }
  ev("rust_ingest", "route", { operatorMode: operatorRustMode, downstreamMode: rustRoute.downstreamMode, attemptSemantic: rustRoute.attemptSemantic, degraded: rustRoute.degraded, blockerCode: rustRoute.blockerCode, diagnostic: rustRoute.diagnostic });
  if (rustRoute.blockerCode) blockerCodes.push(rustRoute.blockerCode);
  args.rustScanMode = rustRoute.downstreamMode;   // hand the existing scan subprocess a mode it understands

  // ---- Phase group A: the monolithic scan child (covers SCAN_INTERNAL_PHASES via breadcrumbs) ----
  const scanStart = Date.now();
  // Clear stale breadcrumbs so phase-progress reflects ONLY this run (scan --force does not wipe
  // scan-diagnostics; without this, a prior run's breadcrumbs would mask a current-run hang).
  try { fs.rmSync(progressPath, { force: true }); } catch { /* best-effort */ }
  for (const p of SCAN_INTERNAL_PHASES) phases[p].status = "running";
  phases.source_resolve.startedAt = ISO();
  ev("scan", "spawn", { scanTimeoutMs: args.scanTimeoutMs, repo: originalInput });

  // Scan argv (after the runner). --out relocates the run root (packaged: under the user repo).
  const scanTail = [
    "--repo", args.repo, "--out", outRoot, "--profile", args.profile,
    "--allow-network", String(args.allowNetwork),
    "--rust-scan-mode", args.rustScanMode,
    "--rust-scip-runner", args.rustScipRunner,
    "--rust-calls-mode", args.rustCallsMode,
    ...(args.callsPostpassMode ? ["--calls-postpass-mode", args.callsPostpassMode] : []),
    "--python-scan-mode", args.pythonScanMode,
  ];
  if (args.pythonAstTimeoutMs) scanTail.push("--python-ast-timeout-ms", args.pythonAstTimeoutMs);
  if (args.pythonNodeHeapMb) scanTail.push("--python-node-heap-mb", args.pythonNodeHeapMb);
  if (args.pythonScipEnvironment) scanTail.push("--python-scip-environment", args.pythonScipEnvironment);
  if (args.noInstall) scanTail.push("--no-install");
  if (args.force) scanTail.push("--force");
  // Packaged: run the bundled scan (no pnpm/tsx), cwd = user repo so assertSafeOutputRoot accepts the relocated
  // --out. Dev: cmd /c pnpm tsx run-akasha-repo-scan-v0.ts as before.
  const scanDist = pkgRuntime.bundleFor("run-akasha-repo-scan-v0.ts");
  const scanRun = scanDist
    ? spawnSync(process.execPath, [scanDist, "--", ...scanTail], { cwd: args.repo, encoding: "utf8", timeout: args.scanTimeoutMs })
    : spawnSync("cmd", ["/c", "pnpm", "tsx", "scripts/run-akasha-repo-scan-v0.ts", "--", ...scanTail], { cwd: ROOT, encoding: "utf8", timeout: args.scanTimeoutMs });
  const scanElapsed = Date.now() - scanStart;
  const scanTimedOut = Boolean(scanRun.error && (scanRun.error as any).code === "ETIMEDOUT") || scanRun.signal === "SIGTERM";
  let manifest = readJson(path.join(outRoot, "repo-scan-manifest.v0.json"));

  // Derive internal phase statuses from breadcrumbs (last unpaired "enter" = where it stopped).
  const progress = readNdjson(progressPath);
  const entered = new Set<string>(), exited = new Set<string>();
  let lastEntered: string | null = null;
  for (const e of progress) {
    if (e.event === "enter") { entered.add(e.phase); lastEntered = e.phase; }
    if (e.event === "exit") { exited.add(e.phase); if (e.phase === lastEntered) lastEntered = null; }
  }
  const breadcrumbExists = fs.existsSync(progressPath);

  for (const p of SCAN_INTERNAL_PHASES) {
    const rec = phases[p];
    if (exited.has(p) || (p === "source_resolve" && breadcrumbExists)) { rec.status = "ready"; rec.startedAt ||= startedAt; rec.endedAt = ISO(); }
    else if (entered.has(p)) {
      rec.status = scanTimedOut ? "timed_out" : (scanRun.status === 0 ? "ready" : "failed");
      rec.startedAt ||= startedAt; rec.endedAt = ISO();
      if (scanTimedOut) { rec.blockerCode = `BLOCKED_PHASE_TIMEOUT:${p}`; blockerCodes.push(rec.blockerCode); }
    } else {
      // Never reached. If scan ended (timeout or failure) upstream, this is skipped/blocked.
      if (scanTimedOut || scanRun.status !== 0) { rec.status = "skipped"; rec.blockerCode = lastEntered ? `SKIPPED_UPSTREAM_BLOCKED_BY:${lastEntered}` : (scanTimedOut ? "SKIPPED_SCAN_TIMEOUT" : "SKIPPED_SCAN_FAILED"); }
      else rec.status = manifest ? "skipped" : "skipped"; // scan succeeded but phase not exercised (e.g. no stack)
    }
  }
  if (scanRun.status !== 0 && !scanTimedOut) {
    const failedPhase = lastEntered && phases[lastEntered] ? phases[lastEntered] : phases.render_pack;
    const detail = String(scanRun.stderr || scanRun.error?.message || "scan child exited nonzero").trim();
    if (detail) failedPhase.errors.push(detail.slice(0, 4000));
  }
  // Special case: scan timed out before any breadcrumb -> hang is in source_resolve (pre-outRoot).
  if (scanTimedOut && !breadcrumbExists) {
    phases.source_resolve.status = "timed_out";
    phases.source_resolve.blockerCode = "BLOCKED_PHASE_TIMEOUT:source_resolve";
    blockerCodes.push(phases.source_resolve.blockerCode);
  }
  // A killed child cannot execute its own finally/catch. The process supervisor closes the same
  // terminal-manifest contract through the shared write door; consumers still receive one authority.
  if (!manifest) {
    const sourceArtifact = readJson(path.join(outRoot, "akasha-repo-source.v0.json"));
    const resolved = sourceArtifact?.resolvedRepoInput ?? null;
    const phase = lastEntered || (scanTimedOut ? "source_resolve" : null);
    const message = scanTimedOut
      ? `Scan child exceeded ${args.scanTimeoutMs}ms.`
      : String(scanRun.stderr || scanRun.error?.message || `Scan child exited ${scanRun.status}`).trim();
    const diagnostic = { code: scanTimedOut ? "SCAN_CHILD_TIMEOUT" : "SCAN_CHILD_EXIT_NONZERO", message: message || "Scan child exited without a manifest.", phase };
    const usableSubstrate = [
      "calls/v1/calls_edges.ndjson",
      "calls/v1/calls_abstains.ndjson",
      "language-substrate/rust/merged/v1/language_symbols.ndjson",
      "language-substrate/typescript/merged/v1/language_symbols.ndjson",
      "language-substrate/python/merged/v1/language_symbols.ndjson",
    ].some((relative) => { try { return fs.statSync(path.join(outRoot, relative)).size > 0; } catch { return false; } });
    let pipelineVersion: any = null;
    try { pipelineVersion = capturePipelineVersion(ROOT); } catch { /* diagnostic manifest remains honest without a completed stamp */ }
    manifest = {
      schemaVersion: REPO_SCAN_MANIFEST_V1,
      verdict: "INCOMPLETE_WITH_DIAGNOSTICS",
      scanVerdict: "INCOMPLETE_WITH_DIAGNOSTICS",
      ...terminalContract({ complete: false, usableSubstrate, diagnostics: [diagnostic] }),
      pipelineVersion,
      sourceCommit: typeof resolved?.sourceCommit === "string" ? resolved.sourceCommit : null,
      sourceDirty: typeof resolved?.sourceDirty === "boolean" ? resolved.sourceDirty : true,
      capturedAt: String(resolved?.capturedAt ?? ISO()),
      repo: {
        sourceKind: resolved?.sourceKind ?? "local", originalInput,
        workingTreePath: resolved?.workingTreePath ?? path.resolve(args.repo), safeRepoSlug: slug,
        checkoutMode: resolved?.checkoutMode ?? "not_performed",
      },
      outputPaths: { root: toRepoPath(outRoot), source: toRepoPath(path.join(outRoot, "akasha-repo-source.v0.json")), detection: toRepoPath(path.join(outRoot, "akasha-repo-detection.v0.json")), toolchain: toRepoPath(path.join(outRoot, "akasha-toolchain-report.v0.json")), unsupportedSurfaces: toRepoPath(path.join(outRoot, "unsupported-surfaces.ndjson")), unknowns: toRepoPath(path.join(outRoot, "unknowns.ndjson")) },
      profile: args.profile, allowNetwork: args.allowNetwork, installMode: args.noInstall ? "none" : "explicit",
      detectedSurfaceCounts: { supported: 0, unsupported: 0, blocked: 0, unknown: 0 },
      supportedDispatchedCounts: { adapters: 0, renderPacks: 0, contextPackets: 0 },
      machineReadable: { citable: false, flags: ["SCAN_INCOMPLETE"], citationStatus: "INCOMPLETE_SCAN", health: { suspect: false, pythonSymbols: 0, callsEdges: null, threshold: 500, reason: "Scan incomplete; health is not asserted." } },
      limitations: ["The scan ended incomplete. Partial artifacts may be usable for exploration but are not citable."],
      forbiddenClaimsNotMade: [], generatedAt: ISO(),
    };
    writeTerminalRepoScanManifest(outRoot, manifest);
    emitScanCompletion({ runRoot: outRoot, manifest, substrateDegraded: false, diagnostics: [diagnostic] });
  }
  let hangingPhase: string | null = null;
  if (scanTimedOut) {
    hangingPhase = lastEntered || (breadcrumbExists ? "unknown_post_breadcrumb" : "source_resolve");
    ev("scan", "timed_out", { elapsedMs: scanElapsed, hangingPhase, breadcrumbExists });
    // If breadcrumbs localized a finer sub-phase (e.g. data_dispatch.seaorm), record it precisely.
    if (hangingPhase && hangingPhase.includes(".")) {
      const finer = `BLOCKED_PHASE_TIMEOUT:${hangingPhase}`;
      if (!blockerCodes.includes(finer)) blockerCodes.push(finer);
    }
  } else {
    ev("scan", scanRun.status === 0 ? "completed" : "failed", { elapsedMs: scanElapsed, status: scanRun.status });
  }
  // Mark partial artifacts if scan did not fully complete.
  const scanComplete = !scanTimedOut && scanRun.status === 0 && Boolean(manifest) && manifest?.completionTier !== "incomplete";
  if (!scanComplete) {
    for (const p of SCAN_INTERNAL_PHASES) if (phases[p].status === "timed_out" || phases[p].status === "failed") phases[p].partialArtifacts.push(toRepoPath(outRoot));
  }

  // ---- Phase: unknown_roles (in-process; fast deterministic file reads) ----
  runGuardedPhase(phases.unknown_roles, scanComplete, "SKIPPED_SCAN_INCOMPLETE", blockerCodes, () => {
    const built = buildUnknownRoles(outRoot);
    phases.unknown_roles.outputs.push(toRepoPath(built.sidecarPath));
    phases.unknown_roles.warnings.push(`roleDistribution=${JSON.stringify(built.distribution)}`);
  });

  // ---- Phase: validation (child; only if scan produced a render-pack) ----
  let validationVerdict: string | null = null;
  runGuardedPhase(phases.validation, scanComplete, "SKIPPED_SCAN_INCOMPLETE", blockerCodes, () => {
    // UX-FIX-WAVE-V0 / FIX 1 (newly found instance of the audit's #1 class).
    // This spawned `pnpm <dev-script>` directly, bypassing the packaged-mode guard in pnpmSpawn. In an
    // installed package ROOT is the USER'S REPO, so pnpm ran there: it "repaired" their npm-installed
    // node_modules into pnpm layout (packages moved to node_modules/.ignored) and wrote pnpm-lock.yaml +
    // pnpm-workspace.yaml the user never asked for — every network-allowed scan silently converted the
    // user's project to pnpm. The validator child is not bundled, so in packaged mode this phase is
    // HONESTLY SKIPPED rather than faked or forced through a package manager.
    if (pkgRuntime.packaged()) {
      phases.validation.status = "skipped";
      phases.validation.blockerCode = "SKIPPED_VALIDATOR_NOT_BUNDLED";
      phases.validation.warnings.push("validation child is not bundled in the installed package; skipped rather than invoking a package manager in the user's repo. Substrate/CALLS artifacts are unaffected.");
      validationVerdict = "SKIPPED_VALIDATOR_NOT_BUNDLED";
      return;
    }
    const res = spawnSync("cmd", ["/c", "pnpm", "akasha:repo:scan:validate:v0", "--", "--target", toRepoPath(outRoot)], { cwd: ROOT, encoding: "utf8", timeout: phases.validation.timeoutMs });
    if (res.error && (res.error as any).code === "ETIMEDOUT") { phases.validation.status = "timed_out"; phases.validation.blockerCode = "BLOCKED_PHASE_TIMEOUT:validation"; blockerCodes.push(phases.validation.blockerCode); return; }
    const m = (res.stdout || "").match(/"verdict":\s*"([A-Z_]+)"/);
    validationVerdict = m ? m[1] : `STATUS_${res.status}`;
    phases.validation.warnings.push(`verdict=${validationVerdict}`);
    if (res.status !== 0) { phases.validation.status = "failed"; phases.validation.errors.push(validationVerdict); }
  });

  // ---- Phase: mcp_serve_ready (in-process readiness check; not a deployment) ----
  const serveReady: Json = serveReadyCheck(outRoot, phases.mcp_serve_ready, scanComplete, blockerCodes);

  // ---- Summaries ----
  for (const p of CANONICAL_PHASES) {
    const r = phases[p];
    if (r.status === "running") r.status = scanComplete ? "ready" : "skipped";
    if (r.startedAt && r.endedAt && r.durationMs === null) r.durationMs = Math.max(0, Date.parse(r.endedAt) - Date.parse(r.startedAt));
  }
  const phaseTimings = { schemaVersion: "akasha.scan_phase_timings.v0", targetId: slug, generatedAt: ISO(), phases: CANONICAL_PHASES.map((p) => phases[p]) };
  writeJson(progressPath.replace("phase-progress.v0.ndjson", "phase-timings.v0.json"), phaseTimings);
  fs.writeFileSync(path.join(diagDir, "phase-events.v0.ndjson"), events.map((e) => JSON.stringify(e)).join("\n") + (events.length ? "\n" : ""), "utf8");

  const anyHang = CANONICAL_PHASES.some((p) => phases[p].status === "timed_out");

  // ---- FIX A: requested-vs-achieved semantic tier assertion ----
  // A build-scip run that did NOT achieve scip_rust (e.g. the SCIP overlay emit crashed before
  // writing its summary, so the merge degraded to lexical) must NOT report a clean READY. Safe
  // default modes (no-install/ast) request no semantic tier and are never degraded by this.
  const tier = assertRequestedTiers(outRoot, { rustScanMode: args.rustScanMode, pythonScanMode: args.pythonScanMode }, toRepoPath(outRoot));
  for (const b of tier.blockerCodes) if (!blockerCodes.includes(b)) blockerCodes.push(b);
  const tierAchieved = !scanComplete || tier.achieved; // only meaningful once the scan completed

  // ---- FIX B: data-coverage honesty (empty-success fix) ----
  // A scan that DETECTED a data surface but produced 0 DATA rays (adapter skipped/fixture-bound/
  // blocked) must NOT report a plain ORCHESTRATION_READY. The data shortfall is surfaced at the
  // TOP LINE (not buried in capability-report) via dataCoverageStatus + a dataCoverageAssertion that
  // is SEPARATE from the semantic-tier assertion (default ast can pass the tier vacuously, but data
  // coverage is asserted on its own axis).
  const dataCoverage: Json | null = manifest?.dataCoverage ?? null;
  const dataCoverageCleanSuccessEligible = !dataCoverage || dataCoverage.isCleanSuccessEligible !== false;
  for (const b of (dataCoverage?.dataCoverageBlockerCodes ?? [])) if (!blockerCodes.includes(b)) blockerCodes.push(b);

  // ---- FIX C: front-half coverage honesty. Even with DATA rays, a scan that capped enumeration,
  // left ray files unindexed, or detected only in a partial scope is NON-CLEAN (serveable, not clean). ----
  const frontHalf: Json | null = manifest?.frontHalfCoverage ?? null;
  const frontHalfCleanSuccessEligible = !frontHalf || frontHalf.cleanFrontHalfCoverage !== false;

  const dataLayerExtracted = dataCoverage?.dataLayerExtracted === true;
  const verdict = computeOrchestrationVerdict({ scanComplete, serveReady: serveReady.serveReady, anyHang, tierAchieved, dataCoverageCleanSuccessEligible: !scanComplete || dataCoverageCleanSuccessEligible, frontHalfCleanSuccessEligible: !scanComplete || frontHalfCleanSuccessEligible, dataLayerExtracted });
  const mcpServeReadyVerdict = serveReady.serveReady
    ? (tier.achieved
      ? (dataCoverageCleanSuccessEligible
        ? (frontHalfCleanSuccessEligible ? "MCP_SERVE_READY" : "MCP_SERVE_READY_WITH_PARTIAL_FRONT_HALF_COVERAGE")
        : (dataLayerExtracted ? "MCP_SERVE_READY_WITH_PARTIAL_DATA_SURFACE_COVERAGE" : "MCP_SERVE_READY_DATA_COVERAGE_UNAVAILABLE"))
      : "MCP_SERVE_READY_DEGRADED_TIER_NOT_ACHIEVED")
    : "NOT_SERVE_READY";

  // dataCoverageAssertion: separate from tierAssertion. "requested" whenever the scan completed (we
  // always want to know whether a detected data layer was extracted). achieved = clean-success-eligible.
  const dataCoverageAssertion = {
    requested: scanComplete,
    achieved: !scanComplete || dataCoverageCleanSuccessEligible,
    status: dataCoverage?.status ?? null,
    dataLayerExtracted: dataCoverage?.dataLayerExtracted ?? null,
    detectedDataFrameworks: dataCoverage?.detectedDataFrameworks ?? [],
    detectedDataSurfaceEvidenceSummary: dataCoverage?.detectedDataSurfaceEvidenceSummary ?? null,
    acceptedDataRayCount: dataCoverage?.acceptedDataRayCount ?? null,
    dataInventoryObjectCount: dataCoverage?.dataInventoryObjectCount ?? null,
    unmappedDataSurfaces: dataCoverage?.unmappedDataSurfaces ?? [],
    blockerCodes: dataCoverage?.dataCoverageBlockerCodes ?? [],
    reason: dataCoverage && dataCoverage.isCleanSuccessEligible === false
      ? `data surface detected but no DATA rays produced (${dataCoverage.status})`
      : null,
    doesNotImplyAbsence: true,
    caveat: "Did Akasha map a detected data layer to DATA rays? Separate from semantic tier: default ast requests no tier but a detected data surface still requires extraction. Unknown does not imply absence.",
  };

  const summary = {
    schemaVersion: "akasha.orchestration_summary.v0",
    verdict,
    targetPath: toRepoPath(outRoot),
    repoSource: { input: args.repo, originalInput, safeRepoSlug: slug },
    scanModeFlags: { profile: args.profile, allowNetwork: args.allowNetwork, noInstall: args.noInstall, rustScanMode: args.rustScanMode, pythonScanMode: args.pythonScanMode },
    trustedBuildFlags: { rustBuildScip: args.rustScanMode === "build-scip", pythonBuildScip: args.pythonScanMode === "build-scip" },
    startedAt, endedAt: ISO(), scanElapsedMs: scanElapsed, scanTimedOut, scanExitStatus: scanRun.status,
    hangingPhase,
    phaseStatuses: Object.fromEntries(CANONICAL_PHASES.map((p) => [p, phases[p].status])),
    phaseDurationsMs: Object.fromEntries(CANONICAL_PHASES.map((p) => [p, phases[p].durationMs])),
    producedArtifacts: scanComplete ? [toRepoPath(path.join(outRoot, "language-substrate")), toRepoPath(path.join(outRoot, "render-pack/v1")), toRepoPath(path.join(outRoot, "context-packets"))].filter((p) => fs.existsSync(path.join(ROOT, p))) : [],
    supportMatrixOutcome: manifest?.verdict ?? null,
    validationVerdict,
    unknownRoleVerdict: phases.unknown_roles.status === "ready" ? "UNKNOWN_ROLES_BUILT" : phases.unknown_roles.status.toUpperCase(),
    mcpServeReadyVerdict,
    serveReady,
    tierAssertion: {
      requested: tier.requested,
      achieved: tier.achieved,
      degraded: tier.requested && scanComplete && !tier.achieved,
      assertions: tier.assertions,
      blockerCodes: tier.blockerCodes,
      missingArtifacts: tier.missingArtifacts,
      caveat: "Did Akasha achieve the semantic tier the scan mode requested? build-scip requires the merged substrate to reach scip_{rust|python}; lexical/ast defaults request no semantic tier.",
    },
    dataCoverageStatus: dataCoverage?.status ?? null,
    dataLayerExtracted: dataCoverage?.dataLayerExtracted ?? null,
    detectedDataFrameworks: dataCoverage?.detectedDataFrameworks ?? [],
    dataCoverageAssertion,
    cleanDataSurfaceCoverage: dataCoverage ? (dataCoverage.cleanDataSurfaceCoverage ?? null) : null,
    dominantUnmappedSurfaces: dataCoverage?.dominantUnmappedSurfaces ?? [],
    dataSurfaceCoverage: dataCoverage?.surfaceCoverage ?? null,
    frontHalfCoverageStatus: frontHalf?.frontHalfCoverageStatus ?? null,
    cleanFrontHalfCoverage: frontHalf ? frontHalf.cleanFrontHalfCoverage : null,
    cleanDataCoverage: dataCoverageCleanSuccessEligible,
    fileCoverageSummary: frontHalf?.overall ?? null,
    detectionScopeWarnings: (frontHalf?.coverageWarnings ?? []),
    fileCoverage: frontHalf ?? null,
    blockerCodes: Array.from(new Set(blockerCodes)),
    canPresentAsCompleteGraph: false,
    caveats: [
      "Static evidence only. Akasha calls no LLM and infers nothing.",
      "Default scan is safe/no-install/no-build; build-scip is explicit and not default.",
      "Unknown does not imply absence. Partial artifacts are marked partial and never presented as complete.",
      "This is a local serve-readiness check, not a deployed server.",
    ],
    recommendedNextAction: verdict === "ORCHESTRATION_READY_WITH_PARTIAL_DATA_SURFACE_COVERAGE"
      ? (dataCoverage?.recommendedNextAction || `DATA rays were extracted and are serveable, but a detected data surface is UNMAPPED (${(dataCoverage?.dominantUnmappedSurfaces ?? []).join(", ")}). One surface's rays do not cover another; do NOT use this scan for app-code impact on the unmapped surface, and do NOT clean-promote.`)
      : verdict === "ORCHESTRATION_READY_WITH_PARTIAL_FRONT_HALF_COVERAGE"
      ? `DATA rays were extracted and are serveable, but front-half coverage is PARTIAL (${frontHalf?.frontHalfCoverageStatus}): ${(frontHalf?.coverageWarnings ?? []).join(" ")} Use the served context, but do NOT treat coverage as complete and do NOT clean-promote.`
      : verdict === "ORCHESTRATION_READY"
      ? "Serve via MCP topology reader (akasha.verified_topology / list_unknowns / autocomplete)."
      : verdict === "ORCHESTRATION_READY_WITH_DATA_COVERAGE_UNAVAILABLE"
      ? (dataCoverage?.recommendedNextAction || "A data surface was detected but produced 0 DATA rays (detected-but-unmapped). The target is readable and serves honest gaps, but the data layer was NOT extracted; do NOT present as data-complete and do NOT clean-promote.")
      : verdict === "ORCHESTRATION_DEGRADED_TIER_NOT_ACHIEVED"
      ? `Requested semantic tier not achieved: ${tier.blockerCodes.join(", ")}. Target is readable and serves honest gaps, but build-scip did NOT reach scip_rust/scip_python. Inspect: ${tier.assertions.flatMap((a) => a.diagnosticPaths).join(", ")}. Do NOT present as scip-backed; do NOT promote.`
      : anyHang
      ? `Investigate the timed-out phase: ${blockerCodes.join(", ")}. The scan was stopped by the phase timeout guard; no silent hang.`
      : "Scan did not fully complete; inspect phase diagnostics and blocker codes.",
    ui: readJson(path.join(outRoot, "ui-autoboot.v0.json")),
  };
  writeJson(path.join(diagDir, "orchestration-summary.v0.json"), summary);

  console.log(JSON.stringify({
    verdict, targetPath: summary.targetPath, scanTimedOut, scanElapsedMs: scanElapsed,
    phaseStatuses: summary.phaseStatuses, blockerCodes: summary.blockerCodes,
    mcpServeReadyVerdict: summary.mcpServeReadyVerdict, validationVerdict, supportMatrixOutcome: summary.supportMatrixOutcome,
    dataCoverageStatus: dataCoverage?.status ?? null,
    dataLayerExtracted: dataCoverage?.dataLayerExtracted ?? null,
    detectedDataFrameworks: dataCoverage?.detectedDataFrameworks ?? [],
    acceptedDataRayCount: dataCoverage?.acceptedDataRayCount ?? null,
    dataInventoryObjectCount: dataCoverage?.dataInventoryObjectCount ?? null,
    dataCoverageWarnings: dataCoverage?.dataCoverageWarnings ?? [],
    frontHalfCoverageStatus: frontHalf?.frontHalfCoverageStatus ?? null,
    cleanFrontHalfCoverage: frontHalf ? frontHalf.cleanFrontHalfCoverage : null,
    coverageWarnings: frontHalf?.coverageWarnings ?? [],
    cleanDataSurfaceCoverage: dataCoverage ? (dataCoverage.cleanDataSurfaceCoverage ?? null) : null,
    dominantUnmappedSurfaces: dataCoverage?.dominantUnmappedSurfaces ?? [],
    surfaceWarnings: dataCoverage?.dataCoverageWarnings ?? [],
    ui_url: summary.ui?.ui_url ?? null,
    ui_root_id: summary.ui?.ui_root_id ?? null,
    ui_status: summary.ui?.status ?? null,
    canPresentAsCompleteGraph: false,
    recommendedNextAction: summary.recommendedNextAction,
  }, null, 2));
  // The scanner's terminal manifest is authoritative. This wrapper may add a stricter local verdict,
  // but it may not turn a terminal incomplete scan back into process success.
  process.exitCode = manifest?.completionTier === "incomplete" ? Number(manifest.terminalExitCode || 2)
    : manifest?.completionTier === "complete" ? 0
    : scanComplete ? 0 : 2;
}

function runGuardedPhase(rec: PhaseRecord, upstreamOk: boolean, skipBlocker: string, blockerCodes: string[], fn: () => void): void {
  rec.startedAt = ISO();
  if (!upstreamOk) { rec.status = "skipped"; rec.blockerCode = skipBlocker; rec.endedAt = ISO(); rec.durationMs = 0; return; }
  try { fn(); if (rec.status === "pending" || rec.status === "running") rec.status = "ready"; }
  catch (e) { rec.status = "failed"; rec.errors.push(e instanceof Error ? e.message : String(e)); }
  rec.endedAt = ISO();
  rec.durationMs = Math.max(0, Date.parse(rec.endedAt) - Date.parse(rec.startedAt));
}

// Serve-ready readiness check (not deployment). Verifies the MCP reader can serve verified topology,
// ranked unknowns, deterministic autocomplete, and that the verified-only moat holds for a simulated
// ai_inferred write-back. Cleans up the simulated annotation afterwards.
function serveReadyCheck(outRoot: string, rec: PhaseRecord, upstreamOk: boolean, blockerCodes: string[]): Json {
  rec.startedAt = ISO();
  const out: Json = { serveReady: false, verifiedTopologyReadable: false, mergedRootsFound: [], renderPackExists: false, rankedUnknownsListed: false, autocompleteDeterministic: null, moatHeld: null, canPresentAsCompleteGraph: false, unknownRoleSidecarPresent: false };
  if (!upstreamOk) { rec.status = "skipped"; rec.blockerCode = "SKIPPED_SCAN_INCOMPLETE"; rec.endedAt = ISO(); rec.durationMs = 0; return out; }
  const rel = toRepoPath(outRoot);
  const inferredDir = path.join(outRoot, "inferred");
  const inferredPreexisted = fs.existsSync(inferredDir);
  try {
    const verified = readVerifiedTopology(rel);
    out.verifiedTopologyReadable = verified.canPresentAsCompleteGraph === false;
    out.mergedRootsFound = verified.stacks.map((s: any) => s.stack);
    // renderPackExists must mean an ACTUAL render pack exists — NOT merely that a lexical language
    // substrate is present. The render pack is only built when accepted DATA rays exist, so a 0-ray
    // scan correctly reports renderPackExists:false.
    out.renderPackExists = fs.existsSync(path.join(outRoot, "render-pack/v1/render_data_rays.ndjson"));
    out.acceptedDataRayCount = verified.acceptedDataRays.length;
    out.canPresentAsCompleteGraph = verified.canPresentAsCompleteGraph;
    out.unknownRoleSidecarPresent = fs.existsSync(path.join(outRoot, "unknown-roles/unknown_roles.v0.ndjson"));

    const unk = listUnknowns(rel);
    out.rankedUnknownsListed = true;
    out.totalUnknowns = unk.totalUnknowns;
    out.rankingMode = unk.rankingMode;
    out.roleDistribution = unk.roleDistribution;

    if (unk.ranked.length > 0) {
      const top = unk.ranked[0].unknownId;
      const h1 = autocomplete(rel, { kind: "unknownId", value: top }).packetHash;
      const h2 = autocomplete(rel, { kind: "unknownId", value: top }).packetHash;
      out.autocompleteDeterministic = h1 === h2;
    } else out.autocompleteDeterministic = true; // vacuously deterministic

    // Verified-only moat: byte-identical before/after a simulated ai_inferred write-back.
    const before = canonicalJson(readVerifiedTopology(rel));
    let moat = true;
    if (unk.ranked.length > 0) {
      writeInferred(rel, { unknownId: unk.ranked[0].unknownId, inferredValue: "orchestration-serve-ready-probe", timestamp: "2026-01-01T00:00:00.000Z" });
      moat = canonicalJson(readVerifiedTopology(rel)) === before;
    }
    out.moatHeld = moat;

    out.serveReady = Boolean(out.verifiedTopologyReadable && out.mergedRootsFound.length > 0 && out.rankedUnknownsListed && out.autocompleteDeterministic && moat && out.canPresentAsCompleteGraph === false);
    rec.status = out.serveReady ? "ready" : "blocked";
    if (!out.serveReady) { rec.blockerCode = "SERVE_READY_CHECK_FAILED"; blockerCodes.push(rec.blockerCode); }
  } catch (e) {
    rec.status = "failed"; rec.errors.push(e instanceof Error ? e.message : String(e));
  } finally {
    // Clean up the simulated annotation so the target is left verified-pure (only if we created it).
    if (!inferredPreexisted) fs.rmSync(inferredDir, { recursive: true, force: true });
    rec.endedAt = ISO();
    rec.durationMs = rec.startedAt ? Math.max(0, Date.parse(rec.endedAt) - Date.parse(rec.startedAt)) : 0;
  }
  return out;
}

main();
