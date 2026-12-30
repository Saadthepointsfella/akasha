// Akasha Front-Half Coverage Honesty Guard v0.
//
// The back half (DATA extraction) is honest: detected-but-unmapped is non-clean, build-scip failures
// degrade, function-grain proves-or-abstains. But the FRONT half — detection scope + file enumeration
// + language indexing — could still silently under-cover and clean-succeed. This module measures the
// front half so "we did not find X" always carries SCOPE ("not detected in scanned locations"), and a
// scan that capped/skipped/left-unindexed relevant scope is NON-CLEAN even when some rays exist.
//
// PURE (no fs). Framework-AGNOSTIC: keys only on counts, scope-completeness flags, and reasons — never
// on any framework or repo name. The fs-reading collector lives in run-akasha-repo-scan-v0.ts.

export type FrontHalfCoverageStatus =
  | "FRONT_HALF_COVERAGE_COMPLETE"
  | "FRONT_HALF_COVERAGE_PARTIAL"
  | "FRONT_HALF_COVERAGE_TRUNCATED"
  | "FRONT_HALF_DETECTION_SCOPE_PARTIAL"
  | "FRONT_HALF_COVERAGE_UNKNOWN";

// A ray source file legitimately absent from a language symbol substrate (NOT a coverage defect):
// SQL/DDL can't host TS/Py function symbols; vendored/generated/build outputs are intentionally
// outside any substrate; data/config files aren't source. These are recorded but never penalized.
const EXPLAINED_EXCLUSION_RE = /(^|\/)(node_modules|vendor|\.venv|venv|__pycache__|dist|build|out|coverage|\.next|target|generated|__generated__|migrations)\/|\.(sql|json|ya?ml|toml|md|lock|csv|txt|cfg|ini|env|prisma)$/i;

export function isExplainedExclusion(file: string): boolean {
  return EXPLAINED_EXCLUSION_RE.test(String(file || ""));
}

// Map a file to the language whose substrate would be expected to index it. Returns null for files
// no language substrate is expected to cover (those become explained exclusions, not gaps).
export function languageOfFile(file: string): "python" | "typescript" | "rust" | null {
  const f = String(file || "").toLowerCase();
  if (/\.py$/.test(f)) return "python";
  if (/\.(tsx?|jsx?|mjs|cjs)$/.test(f)) return "typescript";
  if (/\.rs$/.test(f)) return "rust";
  return null;
}

export interface DetectionScope {
  adapter: string;
  surfaceKind: string;
  locationsChecked: string[];
  packageRootsDiscovered?: string[];
  workspaceRootsChecked?: string[];
  scopeCompleteness: "complete" | "partial" | "unknown";
  missIsScoped: boolean;        // true when a non-detection is scope-limited (not proven absence)
  absenceClaimAllowed: boolean; // false => a "not detected" here must be phrased as scoped, non-clean
  notes?: string[];
}

export interface EnumerationCap {
  walker: string;        // e.g. "walkFiles", "scanPythonSourceEvidence"
  cap: number;
  kind: "file_count" | "depth" | "package_count" | "read_count";
  hit: boolean;
  estimatedSkippedUnknown?: boolean;
  reason?: string;
}

export interface LanguageCoverageInput {
  language: string;
  filesEnumerated: number;
  filesIndexed: number;
  indexedFiles: string[];      // normalized repo-relative paths in the symbol substrate
  rayFiles: string[];          // normalized repo-relative source files of accepted DATA rays
  indexedRoots?: string[];
  skippedRoots?: string[];
  capHit?: boolean;
  capDetails?: EnumerationCap[];
}

export interface LanguageCoverage {
  language: string;
  filesEnumerated: number;
  filesIndexed: number;
  filesWithAcceptedDataRays: number;
  rayFilesMissingFromSymbolSubstrate: number;
  indexedRoots: string[];
  skippedRoots: string[];
  capHit: boolean;
  capDetails: EnumerationCap[];
  explainedExclusions: string[];
  unexplainedCoverageGaps: string[];
}

export interface FrontHalfCoverageInput {
  anyDataSurfaceDetected: boolean;
  dataCoverageStatus: string;
  detectionScopes: DetectionScope[];
  capDetails: EnumerationCap[];   // overall (e.g. the file-walk cap)
  languages: LanguageCoverageInput[];
}

export interface FrontHalfCoverage {
  schemaVersion: "front-half-coverage-ledger-v0";
  frontHalfCoverageStatus: FrontHalfCoverageStatus;
  cleanFrontHalfCoverage: boolean;
  overall: {
    filesEnumerated: number;
    filesIndexed: number;
    filesWithAcceptedDataRays: number;
    rayFilesMissingFromSymbolSubstrate: number;
    capHit: boolean;
    capDetails: EnumerationCap[];
    explainedExclusions: string[];
    unexplainedCoverageGaps: string[];
    detectionScopePartial: boolean;
  };
  languages: LanguageCoverage[];
  detectionScopes: DetectionScope[];
  coverageWarnings: string[];
}

function norm(p: string): string { return String(p || "").replace(/\\/g, "/").replace(/^\.\//, ""); }

/**
 * Compute front-half coverage from already-collected facts. Pure. The status is COMPLETE only when
 * nothing relevant was capped, every detection scope is complete (or any miss is provably non-scoped),
 * and every accepted-ray file is either indexed or an explained exclusion.
 */
export function computeFrontHalfCoverage(input: FrontHalfCoverageInput): FrontHalfCoverage {
  const capDetails = (input.capDetails ?? []).filter(Boolean);
  const overallCapHit = capDetails.some((c) => c.hit);
  const detectionScopePartial = (input.detectionScopes ?? []).some((s) => s.scopeCompleteness === "partial" && s.absenceClaimAllowed === false);

  const languages: LanguageCoverage[] = (input.languages ?? []).map((l) => {
    const indexed = new Set((l.indexedFiles ?? []).map(norm));
    const rayFiles = Array.from(new Set((l.rayFiles ?? []).map(norm)));
    const explainedExclusions: string[] = [];
    const unexplained: string[] = [];
    for (const f of rayFiles) {
      if (indexed.has(f)) continue;
      if (isExplainedExclusion(f) || languageOfFile(f) === null) explainedExclusions.push(f);
      else unexplained.push(f);
    }
    const langCaps = (l.capDetails ?? []).filter(Boolean);
    return {
      language: l.language,
      filesEnumerated: l.filesEnumerated,
      filesIndexed: l.filesIndexed,
      filesWithAcceptedDataRays: rayFiles.length,
      rayFilesMissingFromSymbolSubstrate: unexplained.length,
      indexedRoots: l.indexedRoots ?? [],
      skippedRoots: l.skippedRoots ?? [],
      capHit: Boolean(l.capHit) || langCaps.some((c) => c.hit),
      capDetails: langCaps,
      explainedExclusions,
      unexplainedCoverageGaps: unexplained,
    };
  });

  const unexplainedAll = languages.flatMap((l) => l.unexplainedCoverageGaps);
  const skippedRootsAll = languages.flatMap((l) => l.skippedRoots);
  const langCapHit = languages.some((l) => l.capHit);
  const capHit = overallCapHit || langCapHit;

  // Status precedence: detection-scope-miss (can't trust absence) > truncation (unknown skipped) >
  // partial (known unindexed/skipped) > complete.
  let status: FrontHalfCoverageStatus;
  if (!input.anyDataSurfaceDetected && detectionScopePartial) {
    status = "FRONT_HALF_DETECTION_SCOPE_PARTIAL";
  } else if (capHit && capDetails.concat(languages.flatMap((l) => l.capDetails)).some((c) => c.hit && c.estimatedSkippedUnknown)) {
    status = "FRONT_HALF_COVERAGE_TRUNCATED";
  } else if (capHit || unexplainedAll.length > 0 || skippedRootsAll.length > 0 || detectionScopePartial) {
    status = "FRONT_HALF_COVERAGE_PARTIAL";
  } else {
    status = "FRONT_HALF_COVERAGE_COMPLETE";
  }
  const cleanFrontHalfCoverage = status === "FRONT_HALF_COVERAGE_COMPLETE";

  const coverageWarnings: string[] = [];
  if (detectionScopePartial) {
    const adapters = input.detectionScopes.filter((s) => s.scopeCompleteness === "partial" && !s.absenceClaimAllowed).map((s) => s.adapter);
    coverageWarnings.push(`DETECTION_SCOPE_PARTIAL: ${adapters.join(", ")} were checked only in a partial scope; a non-detection is not proven absence.`);
  }
  if (capHit) coverageWarnings.push(`FILE_ENUMERATION_CAPPED: ${capDetails.concat(languages.flatMap((l) => l.capDetails)).filter((c) => c.hit).map((c) => `${c.walker}(${c.kind}=${c.cap})`).join(", ")}; some files may not have been scanned.`);
  if (unexplainedAll.length > 0) coverageWarnings.push(`UNINDEXED_RAY_FILES: ${unexplainedAll.length} accepted-DATA-ray file(s) are absent from the symbol substrate with no explained exclusion (e.g. ${unexplainedAll.slice(0, 3).join(", ")}).`);
  if (skippedRootsAll.length > 0) coverageWarnings.push(`SKIPPED_SOURCE_ROOTS: ${skippedRootsAll.join(", ")}.`);

  return {
    schemaVersion: "front-half-coverage-ledger-v0",
    frontHalfCoverageStatus: status,
    cleanFrontHalfCoverage,
    overall: {
      filesEnumerated: languages.reduce((a, l) => a + l.filesEnumerated, 0),
      filesIndexed: languages.reduce((a, l) => a + l.filesIndexed, 0),
      filesWithAcceptedDataRays: languages.reduce((a, l) => a + l.filesWithAcceptedDataRays, 0),
      rayFilesMissingFromSymbolSubstrate: unexplainedAll.length,
      capHit,
      capDetails,
      explainedExclusions: Array.from(new Set(languages.flatMap((l) => l.explainedExclusions))),
      unexplainedCoverageGaps: unexplainedAll,
      detectionScopePartial,
    },
    languages,
    detectionScopes: input.detectionScopes ?? [],
    coverageWarnings,
  };
}

export function detectionScopePartialFrom(scopes: DetectionScope[]): boolean {
  return (scopes ?? []).some((s) => s.scopeCompleteness === "partial" && s.absenceClaimAllowed === false);
}
