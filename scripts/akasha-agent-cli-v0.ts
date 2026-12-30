// Akasha Agent-Driven Setup & Auto-Escalation CLI v0.
//
// The boot path for an AGENT consumer (Claude Code / Codex with shell access), NOT a human at a TTY.
//   akasha agent-scan --repo <path> [--auto-start-docker]
//   akasha doctor
//
// UX-FIX-WAVE-V0 / FIX 1: every command string emitted to a user is built by lib/akasha-command-emitter-v0
// (never a literal). The pre-fix code emitted its own dev scripts; obeying one destroyed a user's
// node_modules. The emitter throws on those shapes, so a regression fails the build, not the user.
//
// Principles:
//  - NON-INTERACTIVE: never reads stdin, never prompts (a prompt = a hang for an agent). Defaults safe.
//  - STRUCTURED visibility: emits a machine-readable result with EXACT remediation commands; the agent
//    consents by EXECUTING the remedy and re-invoking — not by typing y/N.
//  - AUTO-ESCALATION: when a data framework is DETECTED but the default path can't map it, the CLI
//    automatically attempts the extraction path that can (build-scip) — the agent need not know the flag.
//  - HANDS-OFF ENGINE: the engine NEVER starts docker or mutates machine state. The CLI EMITS the remedy.
//    Only the explicit --auto-start-docker opt-in makes the CLI WRAPPER run the documented start command,
//    logged visibly. That flag (or the agent running the emitted command) IS the agent-native consent.
//  - HONEST DEGRADATION: if docker is unavailable / can't start, the run stays detected-but-unmapped
//    (non-success), never silent green. Akasha calls no LLM, infers nothing, fabricates no rays.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseRepoSource, safeRepoSlug } from "./repo-source-resolver-v0";
import { detectPackageManager, packageManagerFromSignals, type PackageManager } from "./lib/package-manager-detect-v0";
export { detectPackageManager, packageManagerFromSignals, type PackageManager };
import {
  probeEnvironment, dockerStartRemedy, dockerStartCommand, waitForDockerReady,
  type EnvironmentProbe, type OSKind, type ProbeOverrides,
} from "./lib/environment-probe-v0";
import * as pkgRuntime from "./lib/akasha-pkg-runtime-v0";
import { cmds, remediation, nextActionFrom, findEmissionViolations } from "./lib/akasha-command-emitter-v0";
import { NODE_MIN_MAJOR, offerLanes, runCheckResults, type GateCheckResult } from "./lib/akasha-capability-lanes-v0";
import { diagnoseRepoScanManifest } from "./lib/repo-scan-manifest-v1";
import { doctorMapSection } from "./akasha-public-runtime-v0";


type Json = Record<string, any>;
const ROOT = process.cwd();
const ISO = () => new Date().toISOString();

interface Args {
  command: "scan" | "doctor";
  repo: string;
  autoStartDocker: boolean;
  allowNetwork: boolean | null;
  overrides: ProbeOverrides;
}

function parseArgs(): Args {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const get = (n: string): string | undefined => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const has = (n: string): boolean => argv.includes(n);
  const command = (argv.find((a) => a === "scan" || a === "doctor") as "scan" | "doctor") || "scan";
  // Test/CI affordances: override what the probe OBSERVES (never mutate, never fabricate scan results).
  const overrides: ProbeOverrides = {};
  const assumeDaemon = get("--assume-docker-daemon");
  if (assumeDaemon === "up") overrides.dockerDaemonRunning = true;
  if (assumeDaemon === "down") { overrides.dockerInstalled = true; overrides.dockerDaemonRunning = false; }
  const assumeOs = get("--assume-os");
  if (assumeOs === "windows" || assumeOs === "macos" || assumeOs === "linux") overrides.os = assumeOs;
  return {
    command,
    repo: get("--repo") || "",
    autoStartDocker: has("--auto-start-docker"),
    allowNetwork: get("--allow-network") ? String(get("--allow-network")).toLowerCase() === "true" : null,
    overrides,
  };
}

function readJson(fp: string): Json | null { if (!fs.existsSync(fp)) return null; try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return null; } }
function toRepoPath(p: string): string { return path.relative(ROOT, p).replace(/\\/g, "/"); }

function slugFor(repo: string): string {
  const source = parseRepoSource(repo);
  const originalInput = (source as any).kind === "local" ? (source as any).path
    : (source as any).kind === "github" ? `github:${(source as any).owner}/${(source as any).repo}`
    : (source as any).url;
  return safeRepoSlug(originalInput);
}

interface OrchestrateResult { summary: Json | null; manifest: Json | null; detection: Json | null; ui: Json | null; targetPath: string; exitStatus: number | null; tsTier: string | null; scipTsBlockedReason: string | null; tsDiscovery: Json | null; }

// Run the EXISTING orchestrate spine (the engine) in a given mode. Spawned as a child; never reads stdin.
function runOrchestrate(repo: string, mode: "ast" | "build-scip", allowNetwork: boolean): OrchestrateResult {
  const slug = slugFor(repo);
  // Packaged (installed akasha-cli): relocate the run root under the user repo's .akasha/topology (matching
  // `init`), and run the BUNDLED orchestrate (no tsx) with cwd = user repo + AKASHA_DIST_DIR propagated. Dev:
  // topology/repos under the workspace, via `node --import tsx`.
  const orchDist = pkgRuntime.bundleFor("run-akasha-repo-orchestrate-v0.ts");
  const outRoot = orchDist ? path.join(path.resolve(repo), ".akasha", "topology", slug) : path.join(ROOT, "topology", "repos", slug);
  const tail = ["--repo", repo, "--python-scan-mode", mode, "--allow-network", String(allowNetwork), "--force"];
  const args = orchDist
    ? [orchDist, "--", ...tail]
    : ["--import", "tsx", path.join(ROOT, "scripts/run-akasha-repo-orchestrate-v0.ts"), "--", ...tail];
  const spawnCwd = orchDist ? path.resolve(repo) : ROOT;
  const spawnEnv = orchDist ? { ...process.env, AKASHA_DIST_DIR: pkgRuntime.distDir()! } : process.env;
  const r = spawnSync(process.execPath, args, { cwd: spawnCwd, encoding: "utf8", timeout: 900_000, stdio: ["ignore", "pipe", "pipe"], env: spawnEnv });
  const tsMerged = readJson(path.join(outRoot, "language-substrate/typescript/merged/v1/merged_substrate_summary.json"));
  const tsProvenance = readJson(path.join(outRoot, "language-substrate/typescript/scip-overlay/v1/akasha-language-substrate-provenance.v0.json"));
  const tsOverlaySummary = readJson(path.join(outRoot, "language-substrate/typescript/scip-overlay/v1/language_substrate_summary.json"));
  const tsDiscovery = tsOverlaySummary ? {
    monorepoTopology: tsOverlaySummary.monorepoTopology ?? null,
    configsDiscovered: tsOverlaySummary.configsDiscovered ?? null,
    configsIndexable: tsOverlaySummary.configsIndexable ?? null,
    configsIndexed: tsOverlaySummary.configsIndexed ?? null,
    configsFailed: tsOverlaySummary.configsFailed ?? null,
    hasNodeModules: tsOverlaySummary.hasNodeModules ?? null,
  } : null;
  return {
    summary: readJson(path.join(outRoot, "scan-diagnostics/orchestration-summary.v0.json")),
    manifest: readJson(path.join(outRoot, "repo-scan-manifest.v0.json")),
    ui: readJson(path.join(outRoot, "ui-autoboot.v0.json")),
    detection: readJson(path.join(outRoot, "akasha-repo-detection.v0.json")),
    targetPath: toRepoPath(outRoot),
    exitStatus: r.status,
    tsTier: tsMerged ? String(tsMerged.semanticEvidenceTier ?? "absent") : null,
    scipTsBlockedReason: tsProvenance ? (tsProvenance.blockedReason ?? null) : null,
    tsDiscovery,
  };
}

// --- Pure escalation decision (framework-AGNOSTIC; unit-testable) ---
export interface EscalationInput {
  isCleanSuccessEligible: boolean | null;
  dataCoverageStatus: string | null;
  detectedLanguages: string[];   // detection surfaceKind==="language" names
  currentMode: "ast" | "build-scip";
}
export interface EscalationPlan {
  escalate: boolean;
  escalationMode: "build-scip" | null;
  escalationLanguage: "python" | "rust" | null;
  requiresDocker: boolean;
  reason: string;
}
export function decideEscalation(input: EscalationInput): EscalationPlan {
  const noEscalation = (reason: string): EscalationPlan => ({ escalate: false, escalationMode: null, escalationLanguage: null, requiresDocker: false, reason });
  if (input.currentMode === "build-scip") return noEscalation("already at build-scip; no further escalation");
  if (input.isCleanSuccessEligible !== false) return noEscalation("data coverage already clean (rays extracted or no data surface)");
  // Detected-but-unmapped: escalate to the extraction path that can map it, by detected language.
  const langs = input.detectedLanguages.map((l) => l.toLowerCase());
  const hasPython = langs.some((l) => l.includes("python"));
  const hasRust = langs.some((l) => l.includes("rust"));
  if (hasPython) return { escalate: true, escalationMode: "build-scip", escalationLanguage: "python", requiresDocker: true, reason: "detected data framework is unmapped on the default path; python SCIP extraction (build-scip) can map it" };
  if (hasRust) return { escalate: true, escalationMode: "build-scip", escalationLanguage: "rust", requiresDocker: false, reason: "detected data framework is unmapped on the default path; rust SCIP extraction (build-scip) can map it" };
  return noEscalation("detected-but-unmapped, but no build-scip-capable language (python/rust) detected; escalation would not help");
}

// --- Pure TypeScript tier-upgrade escalation (network-permission-gated; unit-testable) ---
// Distinct from the python/rust detected-but-unmapped escalation: TS DATA rays DO extract in the
// default scan (data coverage is clean), but their EVIDENCE TIER is AST/absent because scip-typescript
// needs NETWORK PERMISSION to emit its semantic overlay. Network is a permission boundary (like Docker
// is a machine-state boundary): we never blanket-on it — the agent grants it via --allow-network true.
export interface TsEscalationInput {
  detectedLanguages: string[];
  acceptedDataRayCount: number;
  tsHasDataSurface: boolean;       // a TS/JS data bridge was detected (or rays exist in TS files)
  tsSemanticTier: string | null;   // TS merged substrate semanticEvidenceTier
  scipTsBlockedReason: string | null;
  alreadyAllowNetwork: boolean;
}
export interface TsEscalationPlan {
  escalate: boolean;
  escalationLanguage: "typescript" | null;
  targetMode: "scip-typescript" | null;
  requiresNetwork: boolean;
  reason: string;
  rerunArgs: string[];
}
// --- TS scip-typescript remedy classification (pure; unit-testable). Distinguishes deps-missing vs
// missing-root-tsconfig-but-package-configs-exist vs no-indexable-configs vs network-not-granted vs
// index-failed-after-discovery. ---
export interface TsRemedyInput {
  tsTier: string | null;
  blockedReason: string | null;
  monorepoTopology: string | null;
  configsDiscovered: number | null;
  configsIndexable: number | null;
  hasNodeModules: boolean | null;
  installCommand: string;       // package-manager-aware install command
  rerunCommand: string;
}
export function classifyTsScipRemedy(input: TsRemedyInput): { reason: string; explanation: string; commands: string[]; instructions?: string[] } {
  const reasonStr = String(input.blockedReason || "");
  const indexable = Number(input.configsIndexable ?? 0);
  // D. No indexable TS project config discovered -> config-discovery remedy (NOT install).
  if (/no_indexable_ts_config/.test(reasonStr) || (input.tsTier !== "scip_typescript" && indexable === 0 && (input.configsDiscovered ?? 0) >= 0 && /no_indexable/.test(reasonStr))) {
    return {
      reason: "ts_no_indexable_config",
      explanation: "TypeScript/JS source exists but no INDEXABLE project config (tsconfig*.json / jsconfig.json with include/files/references) was discovered in the scanned source roots. This is a config-topology gap, not a dependency or network problem.",
      // UX-FIX-WAVE-V0 / FIX 4 (F13): this step is PROSE, not a command. It used to ship as a shell
      // comment inside `commands`, so an agent executing the list ran a no-op and believed it complied.
      instructions: ["add a root tsconfig.json with project references, or ensure each package has its own tsconfig.json"],
      commands: [input.rerunCommand],
    };
  }
  // A. Dependencies missing -> package-manager-aware install remedy.
  if (input.hasNodeModules === false) {
    return {
      reason: "scip_typescript_index_failed",
      explanation: "The repo's TypeScript dependencies are not installed (no node_modules), so scip-typescript could not resolve types/index. Install with the repo's package manager, then rerun with network.",
      commands: [input.installCommand, input.rerunCommand],
    };
  }
  // B/E. node_modules present + configs discovered but scip still did not reach scip_typescript ->
  // per-config index failure (NOT an install problem).
  if (input.hasNodeModules === true && indexable > 0 && input.tsTier !== "scip_typescript") {
    return {
      reason: "scip_typescript_index_failed",
      explanation: `Dependencies are installed and ${indexable} indexable project config(s) were discovered (topology=${input.monorepoTopology}), but scip-typescript did not reach the scip_typescript tier. Inspect the per-config diagnostics (perConfig) for the failing project config(s); this is NOT an install problem.`,
      commands: [input.rerunCommand],
    };
  }
  // Fallback: overlay/emit failure.
  return {
    reason: /overlay|emit/i.test(reasonStr) ? "scip_typescript_overlay_failed" : "scip_typescript_index_failed",
    explanation: `scip-typescript did not reach scip_typescript (${input.blockedReason ?? "tier=" + input.tsTier}). TS semantic tier remains absent; the AST-tier result is NOT scip-confirmed.`,
    commands: [input.installCommand, input.rerunCommand],
  };
}

export function decideTypescriptEscalation(input: TsEscalationInput): TsEscalationPlan {
  const no = (reason: string): TsEscalationPlan => ({ escalate: false, escalationLanguage: null, targetMode: null, requiresNetwork: false, reason, rerunArgs: [] });
  const hasTs = (input.detectedLanguages || []).some((l) => /typescript|javascript/i.test(l));
  if (!hasTs) return no("no TypeScript/JavaScript substrate detected");
  if (!(input.acceptedDataRayCount > 0 || input.tsHasDataSurface)) return no("no TypeScript DATA surface or rays; scip_typescript would not improve evidence");
  if (input.tsSemanticTier === "scip_typescript") return no("already at scip_typescript tier");
  if (input.alreadyAllowNetwork) return no("network already granted; not a permission-gated escalation (any miss is a non-permission failure)");
  // Escalate only when the deep tier is reachable behind network permission: scip blocked by network-off,
  // or the tier is absent (scip-typescript is available behind --allow-network true).
  const networkGated = /network/i.test(String(input.scipTsBlockedReason || "")) || input.tsSemanticTier === "absent" || input.tsSemanticTier == null || input.scipTsBlockedReason == null;
  if (!networkGated) return no(`scip-typescript did not run for a non-permission reason (${input.scipTsBlockedReason}); network permission would not help`);
  return { escalate: true, escalationLanguage: "typescript", targetMode: "scip-typescript", requiresNetwork: true, reason: "network_permission_required_for_scip_typescript", rerunArgs: ["--allow-network", "true"] };
}

function detectedLanguagesOf(detection: Json | null): string[] {
  const rows = (detection?.detections ?? []) as Json[];
  return rows.filter((d) => d.surfaceKind === "language").map((d) => String(d.name));
}

function reRunCommand(repo: string): string {
  return cmds.agentScan(repo);
}

function buildStructuredStatus(opts: {
  manifest: Json | null; summary: Json | null; repo: string; os: OSKind;
  blocked: Json | null; ui?: Json | null; extra?: Json;
}): Json {
  const dc = opts.manifest?.dataCoverage ?? null;
  const fh = opts.manifest?.frontHalfCoverage ?? null;
  const verdict = opts.summary?.verdict ?? null;
  const status = dc?.status ?? null;
  const nextAction = opts.blocked
    ? nextActionFrom(opts.blocked.remediation as any, "")
    : (dc?.recommendedNextAction ?? opts.summary?.recommendedNextAction ?? "Serve via MCP topology reader.");
  return {
    schemaVersion: "akasha.agent_status.v0",
    agentMode: true,
    interactive: false,
    verdict,
    completionTier: opts.manifest?.completionTier ?? null,
    terminalState: opts.manifest?.terminalState ?? null,
    terminalExitCode: opts.manifest?.terminalExitCode ?? null,
    usableSubstrate: opts.manifest?.usableSubstrate ?? null,
    diagnostics: opts.manifest?.diagnostics ?? [],
    dataCoverageStatus: status,
    cleanDataSurfaceCoverage: dc ? (dc.cleanDataSurfaceCoverage ?? null) : null,
    dominantUnmappedSurfaces: dc?.dominantUnmappedSurfaces ?? [],
    surfaceWarnings: dc?.dataCoverageWarnings ?? [],
    frontHalfCoverageStatus: fh?.frontHalfCoverageStatus ?? null,
    dataLayerExtracted: dc?.dataLayerExtracted ?? null,
    acceptedDataRayCount: dc?.acceptedDataRayCount ?? null,
    detectedDataFrameworks: dc?.detectedDataFrameworks ?? [],
    targetPath: opts.summary?.targetPath ?? opts.manifest?.outputPaths?.root ?? null,
    blocked: opts.blocked,
    nextAction,
    canPresentAsCompleteGraph: false,
    ui_url: opts.ui?.ui_url ?? null,
    ui_root_id: opts.ui?.ui_root_id ?? null,
    ui_status: opts.ui?.status ?? null,
    ...(opts.extra ?? {}),
    generatedAt: ISO(),
  };
}

// Network-permission remediation for the TS scip deep path. Network is a PERMISSION boundary — the
// agent grants it by rerunning with --allow-network true; the engine never enables it on its own.
function networkPermissionBlocked(repo: string): Json {
  const cmd = cmds.agentScan(repo, { network: true });
  return {
    reason: "network_permission_required_for_scip_typescript",
    explanation: "TypeScript DATA rays are currently AST-tier (semanticEvidenceTier: absent). scip-typescript needs NETWORK PERMISSION to resolve and emit its semantic overlay and upgrade function-grain evidence to scip_typescript. Without it the AST-tier result stands and is labeled scip-not-confirmed — it is NOT data absence and NOT scip-backed.",
    remediation: remediation({
      description: "Rerun the agent scan with network permission enabled for scip-typescript (explicit consent; never blanket-on).",
      commands: [cmd],
      then: cmd,
    }),
  };
}

function dockerBlocked(os: OSKind, repo: string, note: string): Json {
  const remedy = dockerStartRemedy(os);
  return {
    reason: "docker_daemon_not_running",
    explanation: `A data framework was detected, but mapping it to VERIFIED DATA rays needs SCIP, and the SCIP index is built inside a Docker container. The Docker daemon is not running, so the data layer stays detected-but-unmapped. ${note}`,
    remediation: {
      description: remedy.description,
      commands: remedy.commands,
      waitForReady: remedy.waitForReady,
      note: remedy.note,
      then: reRunCommand(repo),
    },
  };
}

function runScan(args: Args): Json {
  if (!args.repo) throw new Error("Missing --repo");
  const probe = probeEnvironment(args.overrides);
  const os = probe.os;

  // Step A: run the default (safe, no-build) scan first.
  const first = runOrchestrate(args.repo, "ast", args.allowNetwork ?? false);
  const dc1 = first.manifest?.dataCoverage ?? null;
  const plan = decideEscalation({
    isCleanSuccessEligible: dc1?.isCleanSuccessEligible ?? null,
    dataCoverageStatus: dc1?.status ?? null,
    detectedLanguages: detectedLanguagesOf(first.detection),
    currentMode: "ast",
  });

  if (!plan.escalate) {
    // ---- TS tier-upgrade escalation (parallel to Python->Docker / Rust->Cargo): TS DATA rays extract
    // in the default scan (data coverage clean), but their evidence tier is AST/absent because
    // scip-typescript is NETWORK-permission-gated. Escalate to the network path or emit a structured
    // remedy — never silently settle for AST as the final "deep" result. ----
    const fh1 = first.manifest?.frontHalfCoverage ?? null;
    const tsLang = (fh1?.languages ?? []).find((l: any) => l.language === "typescript");
    const tsEsc = decideTypescriptEscalation({
      detectedLanguages: detectedLanguagesOf(first.detection),
      acceptedDataRayCount: dc1?.acceptedDataRayCount ?? 0,
      tsHasDataSurface: (tsLang?.filesWithAcceptedDataRays ?? 0) > 0,
      tsSemanticTier: first.tsTier,
      scipTsBlockedReason: first.scipTsBlockedReason,
      alreadyAllowNetwork: args.allowNetwork === true,
    });
    if (tsEsc.escalate) {
      // Network NOT granted (trigger requires !alreadyAllowNetwork) -> emit the permission remedy and
      // label the AST result honestly (tier absent, scip-not-confirmed); never present it as scip.
      const blocked = networkPermissionBlocked(args.repo);
      return buildStructuredStatus({ manifest: first.manifest, summary: first.summary, repo: args.repo, os, blocked, ui: first.ui,
        extra: { semanticEvidenceTier: first.tsTier ?? "absent", scipTypescriptStatus: "blocked_network_permission_required", scipTypescriptConfirmed: false } });
    }
    // Network WAS granted but TS did not reach scip_typescript -> a NON-permission failure (deps not
    // installed / index/overlay emit failed / outage). Surface it EVEN WITH 0 TS DATA ray files: a
    // a TS repo with no TS DATA rays (e.g. its ORM call-site extraction is missing) still needs this
    // remedy because TS semantic indexing failed. Honest degrade — AST stands, NOT presented as scip.
    const tsDetected = detectedLanguagesOf(first.detection).some((l) => /typescript|javascript/i.test(l));
    if (args.allowNetwork === true && tsDetected && first.tsTier && first.tsTier !== "scip_typescript") {
      // Package-manager-aware + topology-aware remedy: deps-missing -> <pm> install; no indexable config
      // -> config-discovery remedy (NOT install); deps present + configs discovered but index failed ->
      // per-config diagnostics (NOT install). Never assume pnpm or a root tsconfig.
      const pm = detectPackageManager(args.repo);
      const rerun = cmds.agentScan(args.repo, { network: true });
      const remedy = classifyTsScipRemedy({
        tsTier: first.tsTier,
        blockedReason: first.scipTsBlockedReason,
        monorepoTopology: first.tsDiscovery?.monorepoTopology ?? null,
        configsDiscovered: first.tsDiscovery?.configsDiscovered ?? null,
        configsIndexable: first.tsDiscovery?.configsIndexable ?? null,
        hasNodeModules: first.tsDiscovery?.hasNodeModules ?? null,
        installCommand: pm.install,
        rerunCommand: rerun,
      });
      const blocked = {
        reason: remedy.reason,
        explanation: remedy.explanation,
        remediation: remediation({
          description: `Resolve the scip-typescript blocker (package manager: ${pm.pm}, detected from ${pm.evidence}), then rerun with network.`,
          instructions: remedy.instructions ?? [],
          commands: remedy.commands,
          then: rerun,
        }),
        tsDiscovery: first.tsDiscovery,
      };
      return buildStructuredStatus({ manifest: first.manifest, summary: first.summary, repo: args.repo, os, blocked, ui: first.ui,
        extra: { semanticEvidenceTier: first.tsTier ?? "absent", scipTypescriptStatus: remedy.reason, scipTypescriptConfirmed: false, packageManager: pm.pm, monorepoTopology: first.tsDiscovery?.monorepoTopology ?? null } });
    }
    // Either clean (rays at scip_typescript / true absence) or detected-but-unmapped with no helping path.
    const blocked = dc1 && dc1.isCleanSuccessEligible === false && plan.escalationLanguage === null
      ? { reason: "extraction_path_unavailable", explanation: `Detected data surface is unmapped and no build-scip-capable language was detected; this is a coverage gap, not data absence (${dc1.status}).`, remediation: { description: "No automatic remedy; the adapter needs repo parameterization.", commands: [], then: reRunCommand(args.repo) } }
      : null;
    return buildStructuredStatus({ manifest: first.manifest, summary: first.summary, repo: args.repo, os, blocked, ui: first.ui,
      extra: { semanticEvidenceTier: first.tsTier ?? null, scipTypescriptConfirmed: first.tsTier === "scip_typescript" } });
  }

  // Step B: escalation warranted (e.g. detected Python data framework -> build-scip).
  if (plan.requiresDocker && !probe.docker.daemonRunning) {
    if (args.autoStartDocker) {
      const startCmd = dockerStartCommand(os);
      if (startCmd) {
        console.error(`[agent-cli] starting docker daemon via \`${startCmd.cmd} ${startCmd.args.join(" ")}\` because --auto-start-docker was passed (CLI wrapper action; engine stays hands-off).`);
        try { spawnSync(startCmd.cmd, startCmd.args, { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "inherit", "inherit"] }); } catch { /* surfaced via wait below */ }
        console.error("[agent-cli] waiting for docker daemon to become ready ...");
        const ready = waitForDockerReady(180_000, 2_000);
        if (!ready) {
          const blocked = dockerBlocked(os, args.repo, "Auto-start was attempted but the daemon did not become ready within the timeout.");
          return buildStructuredStatus({ manifest: first.manifest, summary: first.summary, repo: args.repo, os, blocked, ui: first.ui });
        }
        console.error("[agent-cli] docker daemon is ready; proceeding to build-scip extraction.");
      }
    } else {
      // EMIT the remedy; do NOT start docker. Keep the honest detected-but-unmapped first-scan result.
      const blocked = dockerBlocked(os, args.repo, "Pass --auto-start-docker to let this CLI start it for you, or run the command below and re-run.");
      return buildStructuredStatus({ manifest: first.manifest, summary: first.summary, repo: args.repo, os, blocked, ui: first.ui });
    }
  }
  if (plan.escalationLanguage === "rust" && plan.requiresDocker === false && !probe.cargo.installed) {
    const blocked = { reason: "cargo_required", explanation: "Rust SCIP extraction needs the cargo toolchain, which is not installed.", remediation: { description: "Install Rust/cargo (https://rustup.rs).", commands: ["curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh"], then: reRunCommand(args.repo) } };
    return buildStructuredStatus({ manifest: first.manifest, summary: first.summary, repo: args.repo, os, blocked, ui: first.ui });
  }

  // Docker up (or just started) / cargo present -> run the extraction path.
  const second = runOrchestrate(args.repo, "build-scip", true);
  const dc2 = second.manifest?.dataCoverage ?? null;
  // If build-scip degraded (e.g. SCIP overlay emit failed), surface that honestly (do NOT silent-green).
  let blocked: Json | null = null;
  if (second.summary?.verdict === "ORCHESTRATION_DEGRADED_TIER_NOT_ACHIEVED") {
    blocked = {
      reason: "scip_extraction_degraded",
      explanation: `build-scip ran but did not achieve the SCIP tier (${(second.summary?.blockerCodes || []).join(", ")}); the data layer remains unmapped. Inspect the SCIP index report.`,
      remediation: { description: "Ensure the Docker daemon is healthy and re-run; inspect python-scip-index-report.v0.json.", commands: [], then: reRunCommand(args.repo) },
    };
  } else if (dc2 && dc2.isCleanSuccessEligible === false) {
    blocked = { reason: "data_surface_unmapped_after_escalation", explanation: `Escalated to build-scip but the data layer is still unmapped (${dc2.status}).`, remediation: { description: "Inspect adapter dispatch outputs; the adapter may need parameterization.", commands: [], then: reRunCommand(args.repo) } };
  }
  return buildStructuredStatus({ manifest: second.manifest, summary: second.summary, repo: args.repo, os, blocked, ui: second.ui });
}

// Annotate each doctor check with the AGENT RUNBOOK fields the onboarding skills consume:
//   status | fixable_by_agent | fix_command | else_report | retry_command
// fixable_by_agent is AUTHOR-CLASSIFIED, not inferred from command shape: a system/GUI install
// (Node, Docker Desktop) is NOT something an agent can safely resolve non-interactively — it must be
// REPORTED to the user (else_report), never faked as fixed. What an agent CAN do: start an already
// installed daemon, grant network by re-running the scan, or run a non-interactive toolchain install.
// The rule the skills enforce: fix what fixable_by_agent==true says you can, report the rest verbatim.
function annotateRunbook(check: Json, probe: EnvironmentProbe): void {
  const rem = check.remediation as Json | null;
  if (check.ready || !rem) {
    check.status = check.status ?? (check.ready ? "ready" : "unknown");
    check.fixable_by_agent = false;
    check.fix_command = null;
    check.else_report = null;
    return;
  }
  const runnable = (rem.commands || []).filter((c: string) => c && !String(c).trim().startsWith("#"));
  let fixable = false;
  switch (check.check) {
    case "docker_daemon_running":            // agent can run the documented start command + wait, iff docker is installed
    case "scip_tooling_python":
    case "data_extraction_python":
      fixable = probe.docker.installed; break;
    case "scip_typescript_deep_path":        // "fix" = re-run the scan with --allow-network true (a permission grant the agent performs)
      fixable = probe.node.majorOk; break;
    case "data_extraction_rust":             // non-interactive rustup install
      fixable = runnable.length > 0; break;
    case "node":                             // system install — report to the user, never fake
    case "docker_installed":                 // system/GUI install — report to the user
    default:
      fixable = false; break;
  }
  check.status = check.status ?? "needs_setup";
  check.fixable_by_agent = fixable;
  check.fix_command = fixable && runnable.length ? runnable.join(" && ") : null;
  check.else_report = fixable ? null : String(rem.description || "")
    + (rem.instructions?.length ? " Step(s): " + rem.instructions.join(" ; ") : "")
    + (rem.commands?.length ? " Manual command(s): " + rem.commands.join(" ; ") : "");
  check.retry_command = rem.then ?? (fixable ? cmds.doctor() : null);
}

// UX-FIX-WAVE-V0 / FIX 4 (F10). Pre-fix, `doctor` was repo-blind: it reported
// AKASHA_ENVIRONMENT_NEEDS_SETUP / ready:false on a TypeScript repo that had just reached the full
// scip_typescript tier, purely because the Docker daemon (Python-only) was down — and in the agent replay
// it sent the agent chasing Docker Desktop for three turns on a repo that needs none. Checks now declare
// which languages they serve; with --repo we keep only the relevant ones and the verdict answers
// "ready FOR THIS REPO". A check that would merely deepen a tier is never `blocking`.
const CHECK_LANGUAGES: Record<string, string[] | null> = {
  node: null,                          // null = universal
  network: null,
  docker_installed: ["python"],
  docker_daemon_running: ["python"],
  scip_tooling_python: ["python"],
  data_extraction_python: ["python"],
  scip_typescript_deep_path: ["typescript"],
  data_extraction_typescript: ["typescript"],
  data_extraction_rust: ["rust"],
};
// Checks whose failure BLOCKS all evidence for their language vs. merely caps the tier.
const TIER_DEEPENING_ONLY = new Set(["scip_typescript_deep_path", "docker_installed", "docker_daemon_running", "scip_tooling_python", "data_extraction_python", "data_extraction_rust"]);

// Deliberately a BOUNDED filesystem probe, not the full repo detector: doctor must stay instant and must
// never resolve/copy a working tree. Marker files first, then a shallow bounded walk for source extensions.
/** Exported for the deepscan tier guard so the guard and doctor detect languages identically. */
export function repoLanguagesForGuard(repo: string): string[] | null { return repoLanguages(repo); }

function repoLanguages(repo: string): string[] | null {
  if (!repo) return null;
  const root = path.resolve(repo);
  if (!fs.existsSync(root)) return null;
  const out = new Set<string>();
  const has = (rel: string): boolean => fs.existsSync(path.join(root, rel));
  if (has("package.json") || has("tsconfig.json") || has("jsconfig.json")) out.add("typescript");
  if (has("pyproject.toml") || has("requirements.txt") || has("setup.py") || has("Pipfile")) out.add("python");
  if (has("Cargo.toml")) out.add("rust");
  const EXT: Record<string, string> = { ".ts": "typescript", ".tsx": "typescript", ".js": "typescript", ".jsx": "typescript", ".mjs": "typescript", ".cjs": "typescript", ".py": "python", ".rs": "rust" };
  const SKIP = new Set([".git", "node_modules", ".akasha", "dist", "build", "target", "__pycache__", ".venv", "venv", ".next"]);
  let budget = 4000;
  const walk = (dir: string, depth: number): void => {
    if (budget <= 0 || depth > 4) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (budget-- <= 0) return;
      if (e.isDirectory()) { if (!SKIP.has(e.name) && !e.name.startsWith(".")) walk(path.join(dir, e.name), depth + 1); continue; }
      const lang = EXT[path.extname(e.name).toLowerCase()];
      if (lang) out.add(lang);
    }
  };
  walk(root, 0);
  return [...out];
}

async function runDoctor(args: Args): Promise<Json> {
  const probe: EnvironmentProbe = probeEnvironment(args.overrides);
  // GATED-INIT-V0 / DOCTOR ALIGNMENT (begins the F9 fix — "one diagnosis producer").
  // The conditions doctor and `init`'s preflight gates BOTH judge (docker daemon, rust-analyzer, npx,
  // a ready run root) are now probed by ONE function in lib/akasha-capability-lanes-v0 and reported with
  // ONE reason string, so the two surfaces cannot disagree the way `scan --status` and `agent-scan` did.
  const gateChecks: GateCheckResult[] = await runCheckResults(
    ["docker_daemon", "rust_analyzer", "npx", "ready_run_root"],
    { repo: args.repo || ROOT },
  );
  const gate = (id: string): GateCheckResult | undefined => gateChecks.find((c) => c.check === id);
  const checks: Json[] = [];
  const remedy = dockerStartRemedy(probe.os);

  checks.push({ check: "node", ready: probe.node.majorOk, detail: probe.node.version, remediation: probe.node.majorOk ? null : remediation({ description: `Install Node.js >= ${NODE_MIN_MAJOR}.`, commands: ["# install Node.js LTS (https://nodejs.org)"] }) });
  checks.push({ check: "docker_installed", ready: probe.docker.installed, detail: probe.docker.cliVersion, remediation: probe.docker.installed ? null : remediation({ description: "Install Docker Desktop / Docker Engine (needed for SCIP-backed Python DATA extraction).", commands: probe.os === "macos" ? ["brew install --cask docker"] : probe.os === "linux" ? ["curl -fsSL https://get.docker.com | sh"] : ["winget install Docker.DockerDesktop"] }) });
  const dockerDaemonReady = args.overrides.dockerDaemonRunning !== undefined ? probe.docker.daemonRunning : (gate("docker_daemon")?.ok ?? probe.docker.daemonRunning);
  checks.push({ check: "docker_daemon_running", ready: dockerDaemonReady, detail: gate("docker_daemon")?.detail ?? probe.docker.daemonError, sharedGate: "docker_daemon", remediation: probe.docker.daemonRunning ? null : remediation({ description: remedy.description, commands: remedy.commands, extra: { waitForReady: remedy.waitForReady, note: remedy.note } }) });
  checks.push({ check: "scip_tooling_python", ready: dockerDaemonReady, sharedGate: "docker_daemon", detail: "scip-python runs inside Docker (node:20-bookworm); availability == docker daemon running", remediation: probe.docker.daemonRunning ? null : remediation({ description: remedy.description, commands: remedy.commands, extra: { waitForReady: remedy.waitForReady } }) });
  checks.push({ check: "network", ready: true, detail: probe.network.note, remediation: null });
  // scip-typescript DEEP path: available behind NETWORK PERMISSION (like docker for python, cargo for
  // rust). Not "impossible" without it — permission-gated. ready:true (the path exists); status tells
  // the agent it needs --allow-network true. node is the only hard prerequisite (scip-typescript via npx).
  checks.push({
    check: "scip_typescript_deep_path",
    ready: probe.node.majorOk,
    status: probe.node.majorOk ? "available_if_network_allowed" : "node_required",
    networkPermissionGated: true,
    detail: "scip-typescript emits the TypeScript semantic overlay (scip_typescript tier) and needs NETWORK PERMISSION. Default scans are AST-tier; grant network to upgrade. This is permission-gated, not impossible.",
    remediation: probe.node.majorOk
      ? remediation({ description: "Grant network permission to reach scip_typescript (explicit consent; never blanket-on).", commands: [cmds.agentScan(args.repo || ".", { network: true })] })
      : remediation({ description: `Install Node.js >= ${NODE_MIN_MAJOR} (scip-typescript runs via npx).`, commands: ["# install Node.js LTS"] }),
  });
  for (const lang of probe.languages) {
    checks.push({ check: `data_extraction_${lang.language}`, ready: lang.available, detail: lang.note, remediation: lang.available ? null : (lang.dataExtractionRequires === "docker" ? remediation({ description: remedy.description, commands: remedy.commands, then: cmds.doctor(), extra: { waitForReady: remedy.waitForReady } }) : remediation({ description: "Install the rust/cargo toolchain.", commands: ["curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh"] })) });
  }

  // FIX 4 (F10): scope to the target repo's languages when a repo is given.
  const langs = repoLanguages(args.repo);
  const scoped = langs === null ? checks : checks.filter((c) => {
    const serves = CHECK_LANGUAGES[String(c.check)];
    return serves === null || serves === undefined || serves.some((l) => langs.includes(l));
  });
  for (const c of scoped) {
    annotateRunbook(c, probe);
    c.blocking = !c.ready && !TIER_DEEPENING_ONLY.has(String(c.check));
    c.effect = TIER_DEEPENING_ONLY.has(String(c.check)) ? "would_deepen_tier" : "required";
    // An agent should only self-heal a genuine blocker; a tier-deepening option is the operator's call.
    if (c.effect === "would_deepen_tier") c.fixable_by_agent = false;
  }
  const notReady = scoped.filter((c) => !c.ready);
  const blocking = scoped.filter((c) => c.blocking);
  const deepening = notReady.filter((c) => c.effect === "would_deepen_tier");
  const laneOffers = await offerLanes(langs ?? ["typescript", "python", "rust"], { repo: args.repo || ROOT });
  const laneReport = laneOffers.map((o) => ({
    id: o.lane.id, displayName: o.lane.displayName, applicable: o.applicable,
    status: o.gate.status, reason: o.gate.reason, strength: o.lane.strengthLabel,
    missing: o.gate.missing, unlock: o.gate.status === "LOCKED" ? o.unlock : null,
  }));
  const scopeNote = langs === null
    ? "UNSCOPED: no --repo given, so every check is reported. Pass --repo <path> to scope this runbook to the repo's languages."
    : `scoped to detected language(s): ${langs.length ? langs.join(", ") : "(none detected)"}`;
  const configuredRunRoot = args.repo ? (() => {
    try {
      const config = JSON.parse(fs.readFileSync(path.join(path.resolve(args.repo), ".akasha/config.json"), "utf8"));
      return typeof config?.runRoot === "string" ? config.runRoot : null;
    } catch { return null; }
  })() : null;
  return {
    schemaVersion: "akasha.agent_doctor.v0",
    agentMode: true,
    interactive: false,
    os: probe.os,
    repo: args.repo || null,
    scope: langs === null ? "unscoped" : "repo",
    scopeNote,
    detectedLanguages: langs,
    manifestDiagnosis: configuredRunRoot ? diagnoseRepoScanManifest(configuredRunRoot) : null,
    // The repository's current index: its state, map counts and scan expectations (same source as akasha status).
    map: args.repo ? doctorMapSection(args.repo) : null,
    // Same registry `init` offers from: one place decides what a lane needs and why it is locked.
    lanes: laneReport,
    blockerSource: "akasha.capability_lanes.v0",
    verdict: blocking.length === 0 ? "AKASHA_ENVIRONMENT_READY" : "AKASHA_ENVIRONMENT_NEEDS_SETUP",
    ready: blocking.length === 0,
    checks: scoped,
    notReadyCount: notReady.length,
    blockingCount: blocking.length,
    tierDeepeningAvailable: deepening.map((c) => String(c.check)),
    nextAction: blocking.length === 0
      ? nextActionFrom(remediation({
        description: deepening.length
          ? `Ready${langs === null ? "" : " for this repo"}. ${deepening.length} optional item(s) would deepen the tier (${deepening.map((c) => String(c.check)).join(", ")}) — not required.`
          : `Ready${langs === null ? "" : " for this repo"}.`,
        commands: [cmds.agentScan(args.repo || ".")],
      }), "")
      : `Resolve ${blocking.length} blocking item(s): ${blocking.map((c) => String(c.check)).join(", ")}. Each carries an exact remediation command.`,
    canPresentAsCompleteGraph: false,
    generatedAt: ISO(),
  };
}

export async function main(): Promise<void> {
  const args = parseArgs();
  const result = args.command === "doctor" ? await runDoctor(args) : runScan(args);
  // FIX 1 runtime backstop: a forbidden command shape must never reach a user or an agent. If one is
  // present the payload is refused loudly here rather than obeyed downstream.
  const violations = findEmissionViolations(result);
  if (violations.length) {
    console.error(JSON.stringify({ error: "AKASHA_EMITTER_VIOLATION", violations: violations.slice(0, 10) }, null, 2));
    process.exitCode = 4;
    return;
  }
  if (args.command === "doctor") {
    // Boot contract: JSON with --json, one status line without it; the exit code follows the verdict.
    console.log(process.argv.includes("--json") ? JSON.stringify(result, null, 2) : doctorLine(result));
    process.exitCode = result?.ready === true ? 0 : 2;
    return;
  }
  console.log(JSON.stringify(result, null, 2));
  if (result?.completionTier === "incomplete") process.exitCode = Number(result?.terminalExitCode || 2);
}

/** `akasha doctor` in one line: environment verdict, blocking checks and the repository's current index. */
export function doctorLine(result: Json): string {
  const checks: Json[] = Array.isArray(result?.checks) ? result.checks : [];
  const blocking = checks.filter((check) => check?.blocking);
  const scope = Array.isArray(result?.detectedLanguages) ? ` (${result.detectedLanguages.join(", ") || "no supported language"})` : " (unscoped)";
  const first = blocking[0]?.remediation?.commands?.[0] ?? null;
  const blockers = blocking.length ? ` · ${blocking.length} blocking: ${blocking.map((check) => String(check.check)).join(", ")}${first ? ` — next: ${first}` : ""}` : "";
  const map = result?.map;
  const index = !map ? "" : map.indexId ? ` · index ${map.indexId} ${map.repositoryStatus ?? map.status} · ${map.line}` : ` · no index — next: ${map.nextStep ?? "akasha init ."}`;
  return `Akasha doctor: ${result?.verdict}${scope}${blockers}${index}`;
}

const invokedDirect = (() => { try { return Boolean(process.argv[1] && /akasha-agent-cli-v0.(ts|cjs|mjs)$/.test(process.argv[1])); } catch { return false; } })();
if (invokedDirect) void main();
