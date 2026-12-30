// Akasha Python AST Substrate Timeout Policy + Outcome Classifier v0 (pure).
//
// WHY: the Python AST base build (build-python-language-substrate-v0.py) ran under a FIXED 120s
// spawnSync timeout. On a behemoth (~1.6M Python LOC / ~8k files) the AST parse can need far more than
// 120s, so it was KILLED (status=null) — and because the scip overlay is gated behind AST-base success,
// the whole Python DATA/CALLS leg collapsed upstream. The collapse was then MISREPORTED at the top line
// as a fixture-bound adapter ("requires repo parameterization") instead of "the Python substrate timed out".
//
// This module makes the timeout SCALE-AWARE and gives a TYPED outcome so the scan can say, precisely:
//   - PYTHON_AST_SUBSTRATE_TIMED_OUT  (killed by the timeout — raise it / stream the parse)
//   - PYTHON_AST_SUBSTRATE_FAILED     (exited non-zero for another reason — a real build error)
//   - PYTHON_AST_SUBSTRATE_READY      (produced a parseable substrate summary)
//   - PYTHON_AST_SUBSTRATE_BLOCKED    (python toolchain unavailable / no python detected)
//
// PURE (no fs, no spawn). Framework-AGNOSTIC: it keys only on a python FILE COUNT and process outcome
// fields — never on any repo or framework name. A null Date is never read (the scan stamps elapsed).

export type PythonAstSubstrateStatus =
  | "PYTHON_AST_SUBSTRATE_READY"
  | "PYTHON_AST_SUBSTRATE_TIMED_OUT"
  | "PYTHON_AST_SUBSTRATE_FAILED"
  | "PYTHON_AST_SUBSTRATE_BLOCKED";

export interface AstTimeoutPolicyInput {
  pythonFileCount: number;
  // Explicit override (CLI --python-ast-timeout-ms / env AKASHA_PYTHON_AST_TIMEOUT_MS). 0/undefined/NaN = none.
  overrideMs?: number | null;
  minMs?: number;       // floor (default 120_000 — preserves the old behavior for small repos)
  maxMs?: number;       // scale-aware ceiling (default 1_200_000 = 20m)
  perFileMs?: number;   // explicit override of marginal ms/file; default is SCALE-CLASS-AWARE (see below)
  // v1 density term: marginal ms per KB of python source (default 0 unless sourceKb is supplied). Files in
  // large math/AST-dense repos (sympy) are much bigger than the file count alone implies, so a bytes term
  // is a cheap density proxy. Pass sourceKb when the scan cheaply knows total python source size.
  sourceKb?: number;
  perKbMs?: number;
  hardCeilingMs?: number; // absolute ceiling even for explicit overrides (default 3_600_000 = 60m)
}

export interface AstTimeoutPolicy {
  timeoutMs: number;
  basis: "explicit_override" | "scale_aware";
  scaleClass: "small" | "medium" | "behemoth";
  pythonFileCount: number;
  minMs: number;
  maxMs: number;
  perFileMs: number;
  sourceKb: number;
  perKbMs: number;
  policyVersion: "v1";
  // human-readable so the manifest/diagnostic explains WHY this timeout was chosen
  rationale: string;
}

function clamp(n: number, lo: number, hi: number): number { return Math.max(lo, Math.min(hi, n)); }

export function scaleClassFor(pythonFileCount: number): "small" | "medium" | "behemoth" {
  if (pythonFileCount >= 4000) return "behemoth";
  if (pythonFileCount >= 1000) return "medium";
  return "small";
}

// v1: scale-class-aware marginal ms/file. Small repos keep the old 60ms/file (no behavior change). Medium
// and behemoth repos (>=1000 files) get 300ms/file — sympy (1,338 files) AST measured ~220ms/file effective,
// so 300 gives ~521s vs the ~294s actual, comfortably under the 20m ceiling. A flat 60 gave only ~200s and
// timed sympy out.
function defaultPerFileMs(scaleClass: "small" | "medium" | "behemoth"): number {
  return scaleClass === "small" ? 60 : 300;
}

/**
 * Choose a Python AST build timeout that scales with python file count AND (optionally) source bytes, with an
 * explicit override.
 * - explicit override (finite and > 0): honored, clamped to [minMs, hardCeilingMs].
 * - otherwise scale-aware: minMs + perFileMs(scaleClass) * fileCount + perKbMs * sourceKb, clamped to [minMs, maxMs].
 * Never infinite. The chosen value + basis are returned so the scan can record them (policyVersion "v1").
 */
export function computePythonAstTimeoutMs(input: AstTimeoutPolicyInput): AstTimeoutPolicy {
  const minMs = input.minMs ?? 120_000;
  const maxMs = input.maxMs ?? 1_200_000;
  const hardCeilingMs = input.hardCeilingMs ?? 3_600_000;
  const pythonFileCount = Math.max(0, Math.floor(Number(input.pythonFileCount) || 0));
  const scaleClass = scaleClassFor(pythonFileCount);
  const perFileMs = Number.isFinite(Number(input.perFileMs)) && Number(input.perFileMs) > 0 ? Number(input.perFileMs) : defaultPerFileMs(scaleClass);
  const sourceKb = Math.max(0, Math.floor(Number(input.sourceKb) || 0));
  const perKbMs = Number.isFinite(Number(input.perKbMs)) && Number(input.perKbMs)! > 0 ? Number(input.perKbMs) : 0;

  const override = Number(input.overrideMs);
  if (Number.isFinite(override) && override > 0) {
    const timeoutMs = clamp(override, minMs, hardCeilingMs);
    return {
      timeoutMs, basis: "explicit_override", scaleClass, pythonFileCount, minMs, maxMs, perFileMs, sourceKb, perKbMs, policyVersion: "v1",
      rationale: `explicit override ${override}ms (clamped to [${minMs}, ${hardCeilingMs}] = ${timeoutMs}ms)`,
    };
  }
  const scaled = clamp(minMs + perFileMs * pythonFileCount + perKbMs * sourceKb, minMs, maxMs);
  return {
    timeoutMs: scaled, basis: "scale_aware", scaleClass, pythonFileCount, minMs, maxMs, perFileMs, sourceKb, perKbMs, policyVersion: "v1",
    rationale: `scale-aware v1: clamp(${minMs} + ${perFileMs}/file*${pythonFileCount}${perKbMs ? ` + ${perKbMs}/KB*${sourceKb}` : ""}, [${minMs}, ${maxMs}]) = ${scaled}ms (${scaleClass})`,
  };
}

export interface AstOutcomeInput {
  toolAvailable: boolean;          // python detected AND python toolchain present
  spawnStatus: number | null;      // spawnSync .status
  spawnSignal: string | null;      // spawnSync .signal (SIGTERM on a Node timeout kill)
  spawnErrorCode: string | null;   // spawnSync .error?.code ('ETIMEDOUT' on a Node timeout)
  summaryExists: boolean;          // did the AST build write its language_substrate_summary.json?
}

export interface AstOutcome {
  astStatus: PythonAstSubstrateStatus;
  timedOut: boolean;
  reason: string;
}

/**
 * Classify the AST subprocess outcome. A timeout-kill (ETIMEDOUT, or a null status with a kill signal)
 * is reported as TIMED_OUT — NEVER folded into a generic "failed to produce a parseable substrate".
 * A genuine non-zero exit (with no timeout signal) is FAILED. Only status 0 + a written summary is READY.
 */
export function classifyPythonAstOutcome(input: AstOutcomeInput): AstOutcome {
  if (!input.toolAvailable) {
    return { astStatus: "PYTHON_AST_SUBSTRATE_BLOCKED", timedOut: false, reason: "python toolchain unavailable or no Python detected" };
  }
  if (input.spawnStatus === 0 && input.summaryExists) {
    return { astStatus: "PYTHON_AST_SUBSTRATE_READY", timedOut: false, reason: "AST build exited 0 and wrote a parseable substrate summary" };
  }
  const killedByTimeout = input.spawnErrorCode === "ETIMEDOUT" || (input.spawnStatus === null && !!input.spawnSignal);
  if (killedByTimeout) {
    return {
      astStatus: "PYTHON_AST_SUBSTRATE_TIMED_OUT", timedOut: true,
      reason: `AST build was killed by the timeout (status=${input.spawnStatus}, signal=${input.spawnSignal}, errorCode=${input.spawnErrorCode}) before writing a substrate summary`,
    };
  }
  return {
    astStatus: "PYTHON_AST_SUBSTRATE_FAILED", timedOut: false,
    reason: `AST build did not produce a parseable substrate summary (status=${input.spawnStatus}, signal=${input.spawnSignal}, summaryExists=${input.summaryExists})`,
  };
}

/** A copy-pasteable remediation command for a timed-out AST build (suggest ~1.5x the timeout used). */
export function astTimeoutRemediation(repoArg: string, timeoutMsUsed: number): string {
  const suggested = Math.min(3_600_000, Math.ceil((timeoutMsUsed * 1.5) / 60_000) * 60_000);
  return `Re-run with a larger Python AST timeout: pnpm akasha:repo:orchestrate:v0 -- --repo ${repoArg} --python-scan-mode build-scip --allow-network true --python-ast-timeout-ms ${suggested}`;
}
