// Boot contract v1 (pure). Every stage of the boot path (init, the scan child and each scan phase, render, UI
// server start, UI page boot) has a time limit and a typed outcome. This module holds the stage table, the
// preflight that refuses a boot it cannot finish (old Node, a missing runtime the repository needs, a repository
// too large for the scan deadline) before any minutes are spent, and the per-phase scan budgets.
import type { CensusLanguage } from "./scan-expectations-v1";
import { NODE_MIN_MAJOR } from "./akasha-capability-lanes-v0";

export { NODE_MIN_MAJOR };

export type BootDiagnostic = { code: string; message: string; nextStep: string | null; evidence: Record<string, unknown> };
export type BootStage = { stage: string; owner: string; limit: string; codes: string[] };

/** The audit table: each boot stage, where it runs, its time limit and the typed outcomes it can end in. */
export const BOOT_STAGES: readonly BootStage[] = [
  { stage: "cli preflight", owner: "akasha-public-runtime-v0.ts bootPreflight", limit: "census git ls-files 120 s; no other I/O", codes: ["NODE_VERSION_UNSUPPORTED", "PYTHON_RUNTIME_MISSING", "PYTHON_VERSION_UNSUPPORTED", "RUST_SEMANTIC_TOOLCHAIN_UNAVAILABLE", "REPO_TOO_LARGE", "DISK_SPACE_LOW"] },
  { stage: "repository inspection", owner: "inspectRepository", limit: "git 30 s per call; tool probes 15-60 s each; detection walk uncapped (scripts/lib/repo-file-walk-v0.ts)", codes: ["REPOSITORY_NOT_FOUND", "TARGET_REPOSITORY_MUTATED_DURING_INIT"] },
  { stage: "scan child (init/scan/rescan)", owner: "publicScan spawnSync", limit: "--timeout, default 2 h", codes: ["SCAN_TIMED_OUT", "SCAN_STAGE_OVER_BUDGET", "SCAN_PROCESS_FAILED", "SCAN_INTERRUPTED", "SCAN_CANCELLED"] },
  { stage: "scan phases", owner: "run-akasha-repo-scan-v0.ts stage watchdog (worker thread)", limit: "scanStageBudgetsMs, the sum of each phase's own sub-process timeouts", codes: ["SCAN_STAGE_OVER_BUDGET"] },
  { stage: "scan terminal state", owner: "chooseRepositoryTerminalState", limit: "n/a", codes: ["READY", "PARTIAL_READY", "TOPOLOGY_ONLY_READY", "INCOMPLETE", "FAILED", "TIMED_OUT"] },
  { stage: "render pack compile", owner: "compileRenderPackV1", limit: "in-process; bounded by the render_pack phase budget during a scan", codes: ["RENDER_PACK_NO_RENDERABLE_EVIDENCE", "RENDER_COUNTS_DISAGREE", "RENDER_PACK_SOURCE_MISSING", "INDEX_NOT_FOUND"] },
  { stage: "UI server start", owner: "ensureUiForCompletedScan", limit: "port preflight; 10 s to a healthy marker; health 1 s; activation 3 s", codes: ["UI_PORT_IN_USE", "UI_PORT_INVALID", "UI_SERVER_EXITED", "UI_SERVER_START_TIMEOUT", "UI_SERVER_LOCK_HELD", "UI_ROOT_ACTIVATION_REFUSED"] },
  { stage: "render acknowledgement", owner: "publicRender", limit: "15 s per request", codes: ["UI_SERVER_NOT_RESPONDING", "RENDER_PACK_SWITCH_FAILED"] },
  { stage: "UI page boot", owner: "map-unpark-bootstrap.js", limit: "UI_PAGE_SETTLE_TIMEOUT_MS (60 s) to settled", codes: ["UI_PAGE_NOT_SETTLED", "UI_BOOT_FAILED", "UI_RENDER_PACK_UNAVAILABLE"] },
];


export function nodeVersionDiagnostic(version: string): BootDiagnostic | null {
  const major = Number(String(version).replace(/^v/, "").split(".")[0]);
  if (Number.isInteger(major) && major >= NODE_MIN_MAJOR) return null;
  return {
    code: "NODE_VERSION_UNSUPPORTED",
    message: `Node ${version} is older than the supported Node ${NODE_MIN_MAJOR}.`,
    nextStep: `Install Node.js ${NODE_MIN_MAJOR} or newer (https://nodejs.org), then rerun the command`,
    evidence: { version, minimumMajor: NODE_MIN_MAJOR },
  };
}

type Tool = { status?: string; reason?: string | null; version?: string | null } | null | undefined;
const ready = (tool: Tool): boolean => tool?.status === "READY";

/**
 * Runtimes the repository's languages need. Python sources need a Python runtime (the AST provider); Rust sources
 * need cargo and rustc for semantic Rust. A missing runtime refuses the boot only when no other language can be mapped.
 */
export function toolchainDiagnostics(input: { sourceFiles: Record<CensusLanguage, number>; python: Tool; cargo: Tool; rustc: Tool }): BootDiagnostic[] {
  const out: BootDiagnostic[] = [];
  if (input.sourceFiles.python > 0 && !ready(input.python)) {
    const code = input.python?.reason === "PYTHON_VERSION_UNSUPPORTED" ? "PYTHON_VERSION_UNSUPPORTED" : "PYTHON_RUNTIME_MISSING";
    out.push({
      code,
      message: `${input.sourceFiles.python} Python files need Python 3.10 or newer to be mapped; ${code === "PYTHON_RUNTIME_MISSING" ? "none was found" : `found ${input.python?.version ?? "an older version"}`}.`,
      nextStep: "Install Python 3.10+ (https://www.python.org/downloads/) so python is on PATH, or set AKASHA_PYTHON_PATH",
      evidence: { pythonFiles: input.sourceFiles.python, reason: input.python?.reason ?? null },
    });
  }
  if (input.sourceFiles.rust > 0 && (!ready(input.cargo) || !ready(input.rustc))) {
    out.push({
      code: "RUST_SEMANTIC_TOOLCHAIN_UNAVAILABLE",
      message: `${input.sourceFiles.rust} Rust files: ${[!ready(input.cargo) ? "cargo" : "", !ready(input.rustc) ? "rustc" : ""].filter(Boolean).join(" and ")} not found, so Rust is mapped lexically only.`,
      nextStep: "Install Rust with rustup (https://rustup.rs) so cargo and rustc are on PATH",
      evidence: { rustFiles: input.sourceFiles.rust, cargo: input.cargo?.reason ?? null, rustc: input.rustc?.reason ?? null },
    });
  }
  return out;
}

/**
 * Per-file time the scan's own scale policies budget for each language (run-akasha-repo-scan-v0.ts:
 * TypeScript base 250 ms/file, python-ast-timeout-policy-v0 300 ms/file at medium scale, Rust base 1,500 ms/file).
 */
export const SCALE_POLICY_MS_PER_FILE: Record<CensusLanguage, number> = { typescript: 250, python: 300, rust: 1_500 };
export const DEFAULT_SCAN_DEADLINE_MS = 2 * 60 * 60 * 1_000;

export function predictedScanMs(sourceFiles: Record<CensusLanguage, number>): number {
  return (Object.keys(SCALE_POLICY_MS_PER_FILE) as CensusLanguage[]).reduce((sum, language) => sum + sourceFiles[language] * SCALE_POLICY_MS_PER_FILE[language], 0);
}

const minutes = (ms: number): number => Math.ceil(ms / 60_000);

/**
 * A repository is too large when the scan's own scale policies predict more time than the scan deadline allows:
 * the scan would be killed after spending the whole deadline. Refusing up front costs one git ls-files.
 * At the default 2 h deadline this is 28,800 TypeScript files, 24,000 Python files or 4,800 Rust files (or a mix).
 */
export function repoSizeDiagnostic(input: { sourceFiles: Record<CensusLanguage, number>; trackedFiles: number; deadlineMs: number }): BootDiagnostic | null {
  const predicted = predictedScanMs(input.sourceFiles);
  if (predicted <= input.deadlineMs) return null;
  return {
    code: "REPO_TOO_LARGE",
    message: `${input.trackedFiles} tracked files (${input.sourceFiles.typescript} TypeScript/JavaScript, ${input.sourceFiles.python} Python, ${input.sourceFiles.rust} Rust) need about ${minutes(predicted)} min by the scan's own per-file budgets; the deadline is ${minutes(input.deadlineMs)} min.`,
    nextStep: `akasha init . --timeout ${Math.ceil((predicted * 1.25) / 3_600_000)}h`,
    evidence: { trackedFiles: input.trackedFiles, sourceFiles: input.sourceFiles, predictedMs: predicted, deadlineMs: input.deadlineMs, msPerFile: SCALE_POLICY_MS_PER_FILE },
  };
}

/**
 * Scan state written per byte of source, measured on the worst corpus repository: paperclip, 174 MB of TypeScript
 * source, wrote about 10 GB of state (base call rows, SCIP references, CALLS). Plus a fixed floor for logs and the pack.
 */
export const STATE_BYTES_PER_SOURCE_BYTE = 60;
export const STATE_FLOOR_BYTES = 512 * 1024 ** 2;
const gib = (bytes: number): string => (bytes / 1024 ** 3).toFixed(1);

/**
 * Semantic Python writes a SCIP index, an enriched overlay and a merged view on top of the AST rows. Measured on
 * saleor (29 MB of Python, 61 MB of source): state passed 5.9 GB before the disk filled, so 150 bytes per Python
 * byte is a floor from one run, not a fit.
 */
export const SEMANTIC_PYTHON_STATE_BYTES_PER_PYTHON_BYTE = 150;

/** Room for the syntax scan but not for semantic Python: the scan runs in syntax mode and says why. */
export function pythonSemanticDiskShortfall(input: { sourceBytes: number; pythonBytes: number; freeBytes: number | null }): string | null {
  if (input.freeBytes === null || !Number.isFinite(input.freeBytes) || input.pythonBytes <= 0) return null;
  const neededBytes = input.sourceBytes * STATE_BYTES_PER_SOURCE_BYTE + STATE_FLOOR_BYTES + input.pythonBytes * SEMANTIC_PYTHON_STATE_BYTES_PER_PYTHON_BYTE;
  return input.freeBytes >= neededBytes ? null : `PYTHON_SEMANTIC_NEEDS_MORE_DISK: semantic Python may write ${gib(neededBytes)} GB of state; ${gib(input.freeBytes)} GB is free`;
}

/** The state volume has less room than the scan is estimated to write. Unknown free space never refuses. */
export function diskSpaceDiagnostic(input: { sourceBytes: number; freeBytes: number | null; stateRoot: string }): BootDiagnostic | null {
  if (input.freeBytes === null || !Number.isFinite(input.freeBytes)) return null;
  const neededBytes = input.sourceBytes * STATE_BYTES_PER_SOURCE_BYTE + STATE_FLOOR_BYTES;
  if (input.freeBytes >= neededBytes) return null;
  return {
    code: "DISK_SPACE_LOW",
    message: `The scan may write up to ${gib(neededBytes)} GB of state for ${(input.sourceBytes / 1e6).toFixed(0)} MB of source; ${gib(input.freeBytes)} GB is free under ${input.stateRoot}.`,
    nextStep: `Free about ${gib(neededBytes - input.freeBytes)} GB on that disk, or set AKASHA_STATE_ROOT to a folder on a larger disk, then rerun the command`,
    evidence: { sourceBytes: input.sourceBytes, freeBytes: input.freeBytes, neededBytes, stateRoot: input.stateRoot, stateBytesPerSourceByte: STATE_BYTES_PER_SOURCE_BYTE },
  };
}

export type BootPreflight = { verdict: "PROCEED" | "REFUSE"; diagnostics: BootDiagnostic[] };

export function bootPreflight(input: { nodeVersion: string; sourceFiles: Record<CensusLanguage, number>; trackedFiles: number; deadlineMs: number; python: Tool; cargo: Tool; rustc: Tool; sourceBytes?: number; freeBytes?: number | null; stateRoot?: string }): BootPreflight {
  const node = nodeVersionDiagnostic(input.nodeVersion);
  const size = repoSizeDiagnostic(input);
  const disk = diskSpaceDiagnostic({ sourceBytes: input.sourceBytes ?? 0, freeBytes: input.freeBytes ?? null, stateRoot: input.stateRoot ?? "" });
  const tools = toolchainDiagnostics(input);
  const diagnostics = [...(node ? [node] : []), ...(size ? [size] : []), ...(disk ? [disk] : []), ...tools];
  // Python is the only language with sources and it cannot run: nothing would be mapped.
  const pythonOnly = input.sourceFiles.python > 0 && input.sourceFiles.typescript === 0 && input.sourceFiles.rust === 0;
  const refuse = Boolean(node || size || disk) || (pythonOnly && tools.some((row) => row.code.startsWith("PYTHON_")));
  return { verdict: refuse ? "REFUSE" : "PROCEED", diagnostics };
}

/**
 * Per-phase budgets for the scan watchdog: each is the sum of the sub-process timeouts the phase already enforces
 * (plus a margin), so the watchdog fires only when work inside a phase ignores its own limit or hangs in-process.
 * AKASHA_SCAN_STAGE_BUDGET_SCALE multiplies every budget.
 */
export function scanStageBudgetsMs(sourceFiles: Record<CensusLanguage, number>, scale = 1): Record<string, number> {
  const ts = sourceFiles.typescript, py = sourceFiles.python, rs = sourceFiles.rust;
  const typescript = ts > 0 ? Math.min(3_600_000, Math.max(240_000, ts * 250)) + 1_200_000 + 1_200_000 : 0;
  const python = py > 0 ? Math.min(1_200_000, 120_000 + py * 300) + 600_000 + 600_000 : 0;
  const rust = rs > 0 ? Math.max(120_000, rs * 1_500) + 1_900_000 + 600_000 : 0;
  const calls = 600_000;
  const budgets: Record<string, number> = {
    source_resolve: 120_000,
    detection: 120_000,
    toolchain_guard: 300_000,
    data_inventory: 600_000,
    capability_plan: 60_000,
    data_dispatch: 1_800_000,
    language_substrate: typescript + python + rust + calls + 300_000,
    calls_postpass: calls + 60_000,
    scan_expectations: 300_000,
    render_pack: 900_000,
    context_packets: 600_000,
  };
  const factor = Number.isFinite(scale) && scale > 0 ? scale : 1;
  return Object.fromEntries(Object.entries(budgets).map(([phase, ms]) => [phase, Math.ceil(ms * factor)]));
}

export const STAGE_OVERRUN_FILE = "scan-diagnostics/stage-overrun.v1.json" as const;

export function stageOverrunDiagnostic(overrun: { phase: string; elapsedMs: number; budgetMs: number }): BootDiagnostic {
  return {
    code: "SCAN_STAGE_OVER_BUDGET",
    message: `Scan phase ${overrun.phase} ran ${Math.round(overrun.elapsedMs / 1_000)} s, over its ${Math.round(overrun.budgetMs / 1_000)} s budget; the scan was stopped.`,
    nextStep: "AKASHA_SCAN_STAGE_BUDGET_SCALE=2 akasha rescan . (doubles every phase budget)",
    evidence: overrun,
  };
}

export function scanTimedOutDiagnostic(input: { timeoutMs: number; phase: string | null }): BootDiagnostic {
  return {
    code: "SCAN_TIMED_OUT",
    message: `Configured scan deadline ${input.timeoutMs}ms reached${input.phase ? ` in phase ${input.phase}` : ""}.`,
    nextStep: `akasha rescan . --timeout ${Math.max(1, Math.ceil((input.timeoutMs * 2) / 3_600_000))}h`,
    evidence: input,
  };
}
