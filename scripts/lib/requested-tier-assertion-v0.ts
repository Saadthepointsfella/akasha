// Requested-vs-achieved semantic tier assertion (Akasha honesty fix v0).
//
// WHY: a `--rust-scan-mode build-scip` run can fail to produce scip_rust (e.g. the SCIP overlay
// emit crashes before writing language_substrate_summary.json) and still leave a valid LEXICAL
// merged substrate. The scan degrades to lexical and exits 0, so orchestration/serve-ready report
// READY even though the REQUESTED trusted semantic tier was NOT achieved. That is a false-green.
//
// This module answers one question: "did Akasha achieve the semantic tier the scan MODE asked
// for?" It only asserts for EXPLICIT trusted modes (rust build-scip -> scip_rust, python
// build-scip -> scip_python). Safe default modes (rust no-install/lexical, python ast) request no
// semantic tier and are never degraded by this check. TypeScript has no explicit trusted-mode
// flag, so it is not asserted here (no request to enforce). Akasha calls no LLM and infers nothing;
// this only READS already-produced merged substrate summaries.

import fs from "node:fs";
import path from "node:path";

type Json = Record<string, any>;

export interface TierAssertion {
  stack: "rust" | "python";
  requestedScanMode: string;
  requestedEvidenceTier: string;
  achievedEvidenceTier: string;
  trustedBuildModeUsed: boolean;
  semanticRows: number;
  resolved: number;
  achieved: boolean;
  reason: string | null;
  blockerCode: string | null;
  missingArtifacts: string[];
  partialArtifacts: string[];
  phaseName: string;
  diagnosticPaths: string[];
}

export interface TierAssertionResult {
  requested: boolean;       // any explicit trusted tier was requested for a present stack
  achieved: boolean;        // every requested-and-present tier was achieved (vacuously true if none)
  assertions: TierAssertion[];
  blockerCodes: string[];
  missingArtifacts: string[];
}

function readJson(fp: string): Json | null {
  if (!fs.existsSync(fp)) return null;
  try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return null; }
}
function toRepoRel(root: string, p: string): string { return path.relative(root, p).replace(/\\/g, "/"); }

interface StackSpec {
  stack: "rust" | "python";
  requestedScanMode: string;
  requestedEvidenceTier: string;
  mergedSummaryRel: string;
  overlaySummaryRel: string;
  overlayReferencesRel: string;
  overlaySymbolsRel: string;
  diagnosticsRel: string[];
}

function assertStack(rootAbs: string, repoRelRoot: string, spec: StackSpec): TierAssertion | null {
  const mergedSummaryPath = path.join(rootAbs, spec.mergedSummaryRel);
  const merged = readJson(mergedSummaryPath);
  // Stack not present in this repo (no merged substrate) -> nothing requested to assert.
  if (!merged) return null;

  const achievedEvidenceTier = String(merged.semanticEvidenceTier ?? "absent");
  const trustedBuildModeUsed = merged.trustedBuildModeUsed === true;
  const counts = merged.counts || {};
  const semanticRows = Number(counts.semanticRows || 0);
  const resolved = Number(counts.resolved || 0);
  const achieved = achievedEvidenceTier === spec.requestedEvidenceTier && trustedBuildModeUsed && semanticRows > 0;

  const overlaySummaryPath = path.join(rootAbs, spec.overlaySummaryRel);
  const overlayRefsPath = path.join(rootAbs, spec.overlayReferencesRel);
  const overlaySymbolsPath = path.join(rootAbs, spec.overlaySymbolsRel);
  const overlaySummaryPresent = fs.existsSync(overlaySummaryPath);
  const overlayRefsPresent = fs.existsSync(overlayRefsPath);
  const overlaySymbolsPresent = fs.existsSync(overlaySymbolsPath);

  let reason: string | null = null;
  let blockerCode: string | null = null;
  const missingArtifacts: string[] = [];
  const partialArtifacts: string[] = [];

  if (!achieved) {
    if (!overlaySummaryPresent) missingArtifacts.push(spec.overlaySummaryRel);
    if (!overlayRefsPresent) missingArtifacts.push(spec.overlayReferencesRel);
    // Symbols/files present but summary absent => the overlay emit started and aborted mid-write.
    if (!overlaySummaryPresent && overlaySymbolsPresent) {
      partialArtifacts.push(spec.overlaySymbolsRel);
      blockerCode = "SCIP_OVERLAY_EMIT_FAILED";
      reason = `scip overlay emit incomplete: ${path.basename(spec.overlaySummaryRel)} absent (partial overlay artifacts present)`;
    } else if (!overlaySummaryPresent) {
      blockerCode = "SCIP_OVERLAY_EMIT_FAILED";
      reason = `scip overlay emit did not produce ${path.basename(spec.overlaySummaryRel)}`;
    } else {
      blockerCode = "BLOCKED_TIER_NOT_ACHIEVED";
      reason = `requested ${spec.requestedEvidenceTier} but merged semanticEvidenceTier was ${achievedEvidenceTier} (trustedBuildModeUsed=${trustedBuildModeUsed}, semanticRows=${semanticRows})`;
    }
  }

  const diagnosticPaths = [
    toRepoRel(rootAbs, mergedSummaryPath),
    ...spec.diagnosticsRel.filter((r) => fs.existsSync(path.join(rootAbs, r))),
  ];

  return {
    stack: spec.stack,
    requestedScanMode: spec.requestedScanMode,
    requestedEvidenceTier: spec.requestedEvidenceTier,
    achievedEvidenceTier,
    trustedBuildModeUsed,
    semanticRows,
    resolved,
    achieved,
    reason,
    blockerCode,
    missingArtifacts: missingArtifacts.map((r) => `${repoRelRoot}/${r}`),
    partialArtifacts: partialArtifacts.map((r) => `${repoRelRoot}/${r}`),
    phaseName: "language_substrate",
    diagnosticPaths: diagnosticPaths.map((r) => r),
  };
}

/**
 * Assert the requested semantic tier was achieved for each explicit trusted-build stack present in
 * the scan output. `outRootAbs` is the absolute run-root (topology/repos/<slug>). Reads merged
 * substrate summaries only. Returns achieved=true vacuously when no trusted tier was requested.
 */
export function assertRequestedTiers(
  outRootAbs: string,
  modes: { rustScanMode?: string; pythonScanMode?: string },
  repoRelRoot = "",
): TierAssertionResult {
  const specs: StackSpec[] = [];
  if (modes.rustScanMode === "build-scip") {
    specs.push({
      stack: "rust",
      requestedScanMode: "build-scip",
      requestedEvidenceTier: "scip_rust",
      mergedSummaryRel: "language-substrate/rust/merged/v1/merged_substrate_summary.json",
      overlaySummaryRel: "language-substrate/rust/scip-overlay/v1/language_substrate_summary.json",
      overlayReferencesRel: "language-substrate/rust/scip-overlay/v1/language_references.ndjson",
      overlaySymbolsRel: "language-substrate/rust/scip-overlay/v1/language_symbols.ndjson",
      diagnosticsRel: [
        "language-substrate/rust/scip-overlay/v1/rust-scip-index-report.v0.json",
        "language-substrate/rust/scip-overlay/v1/rust-scip-overlay-emit-diagnostics.v0.json",
        "language-substrate/rust/scip-overlay/v1/rust-scip-index-diagnostics",
      ],
    });
  }
  if (modes.pythonScanMode === "build-scip") {
    specs.push({
      stack: "python",
      requestedScanMode: "build-scip",
      requestedEvidenceTier: "scip_python",
      mergedSummaryRel: "language-substrate/python/merged/v1/merged_substrate_summary.json",
      overlaySummaryRel: "language-substrate/python/scip-overlay/v1/language_substrate_summary.json",
      overlayReferencesRel: "language-substrate/python/scip-overlay/v1/language_references.ndjson",
      overlaySymbolsRel: "language-substrate/python/scip-overlay/v1/language_symbols.ndjson",
      diagnosticsRel: [
        "language-substrate/python/scip-overlay/v1/python-scip-index-report.v0.json",
        "language-substrate/python/scip-overlay/v1/python-scip-overlay-emit-diagnostics.v0.json",
      ],
    });
  }

  const assertions: TierAssertion[] = [];
  for (const spec of specs) {
    const a = assertStack(outRootAbs, repoRelRoot || path.basename(outRootAbs), spec);
    if (a) assertions.push(a);
  }

  const requested = assertions.length > 0;
  const achieved = assertions.every((a) => a.achieved);
  const blockerCodes = assertions.filter((a) => !a.achieved && a.blockerCode).map((a) => `${a.blockerCode}:${a.stack}`);
  const missingArtifacts = assertions.flatMap((a) => a.missingArtifacts);
  return { requested, achieved, assertions, blockerCodes, missingArtifacts };
}

/** Pure verdict mapping shared by the orchestrator and tests. */
export function computeOrchestrationVerdict(input: {
  scanComplete: boolean;
  serveReady: boolean;
  anyHang: boolean;
  tierAchieved: boolean;
  // Empty-success honesty: false when a data surface was DETECTED but produced 0 rays (unmapped).
  // Defaults to true so callers that don't pass it (and true-absence / rays>0 scans) are unaffected.
  dataCoverageCleanSuccessEligible?: boolean;
  // Front-half coverage honesty: false when detection/enumeration/indexing did not cover the repo
  // enough to trust the result (cap hit, unindexed ray files, partial detection scope). Defaults true.
  frontHalfCleanSuccessEligible?: boolean;
  // Per-surface honesty: true when DATA rays were extracted (so the data-coverage non-cleanliness is a
  // PARTIAL-SURFACE case — some surfaces mapped, another unmapped — which is serveable, vs a 0-ray case).
  dataLayerExtracted?: boolean;
}):
  | "ORCHESTRATION_READY"
  | "ORCHESTRATION_READY_WITH_DATA_COVERAGE_UNAVAILABLE"
  | "ORCHESTRATION_READY_WITH_PARTIAL_DATA_SURFACE_COVERAGE"
  | "ORCHESTRATION_READY_WITH_PARTIAL_FRONT_HALF_COVERAGE"
  | "BLOCKED_WITH_PHASE_DIAGNOSTICS"
  | "ORCHESTRATION_DEGRADED_TIER_NOT_ACHIEVED"
  | "INCOMPLETE_WITH_DIAGNOSTICS" {
  const { scanComplete, serveReady, anyHang, tierAchieved } = input;
  const dataCoverageClean = input.dataCoverageCleanSuccessEligible !== false;
  const frontHalfClean = input.frontHalfCleanSuccessEligible !== false;
  // Ordering (strongest dominant honesty signal first): hang > tier-degradation > data-coverage-unmapped
  // > partial-surface > front-half partial > ready. A tier degradation already says "do not promote".
  if (anyHang) return "BLOCKED_WITH_PHASE_DIAGNOSTICS";
  if (scanComplete && serveReady && !tierAchieved) return "ORCHESTRATION_DEGRADED_TIER_NOT_ACHIEVED";
  if (scanComplete && serveReady && tierAchieved) {
    if (!dataCoverageClean) {
      // rays extracted but a detected surface is unmapped => PARTIAL-SURFACE (serveable); else 0-ray unavailable.
      return input.dataLayerExtracted ? "ORCHESTRATION_READY_WITH_PARTIAL_DATA_SURFACE_COVERAGE" : "ORCHESTRATION_READY_WITH_DATA_COVERAGE_UNAVAILABLE";
    }
    if (!frontHalfClean) return "ORCHESTRATION_READY_WITH_PARTIAL_FRONT_HALF_COVERAGE";
    return "ORCHESTRATION_READY";
  }
  return "INCOMPLETE_WITH_DIAGNOSTICS";
}
