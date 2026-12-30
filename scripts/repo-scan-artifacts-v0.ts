import type { DataCoverage } from "./lib/data-coverage-status-v0";
import type { DetectionScope, EnumerationCap, FrontHalfCoverage } from "./lib/front-half-coverage-v0";

export type RepoScanStatus =
  | "detected_supported"
  | "detected_unsupported"
  | "skipped_no_evidence"
  | "blocked_missing_toolchain"
  | "blocked_network_disabled"
  | "blocked_install_disabled"
  | "failed_with_diagnostics"
  | "partial_resolution"
  | "ready";

export type UnsupportedSurfaceKind =
  | "language"
  | "framework"
  | "data_bridge"
  | "toolchain"
  | "schema_source";

export type RepoScanUnknown = {
  id: string;
  kind: string;
  source: string;
  reason: string;
  evidenceRefs: string[];
  status: "unknown";
  consequence: string;
};

export type UnsupportedSurface = {
  id: string;
  surfaceKind: UnsupportedSurfaceKind;
  name: string;
  detector: string;
  evidenceRefs: string[];
  reason: string;
  consequence: string;
  acceptedRayCount: 0;
  doesNotImplyAbsence: true;
};

export type RepoDetection = {
  schemaVersion: "akasha.repo_detection.v0";
  generatedFromSourceReadOnly: true;
  repo: {
    safeRepoSlug: string;
    workingTreePath: string;
  };
  detections: RepoDetectionSignal[];
  counts: {
    supported: number;
    unsupported: number;
    blocked: number;
    unknown: number;
  };
  // Front-half coverage instrumentation (optional; absent on older artifacts).
  enumeration?: {
    filesEnumerated: number;
    fileCapHit: boolean;
    depthCapHit: boolean;
    capDetails: EnumerationCap[];
  };
  detectionScopes?: DetectionScope[];
  caveats: string[];
};

export type RepoDetectionSignal = {
  id: string;
  surfaceKind: UnsupportedSurfaceKind;
  name: string;
  detector: string;
  matchedFiles: string[];
  matchedDependency?: string;
  confidence: "high" | "medium" | "low";
  supportStatus: "supported" | "unsupported" | "blocked" | "unknown";
  evidenceRefs: string[];
  consequence: string;
};

export type ToolchainCheck = {
  tool: string;
  requiredFor: string[];
  status: "available" | "missing" | "not_checked" | "blocked";
  version?: string;
  diagnostic?: string;
  doesFailureBlock: string[];
};

export type ToolchainReport = {
  schemaVersion: "akasha.toolchain_report.v0";
  installMode: "none" | "guarded" | "explicit";
  noInstallDefault: boolean;
  rustScanMode?: "no-install" | "cargo-fetch" | "build-check";
  pythonScanMode?: "ast" | "build-scip";
  pythonScanMode?: "ast" | "build-scip";
  networkAllowed?: boolean;
  buildExecutionAllowed?: boolean;
  checks: ToolchainCheck[];
  counts: {
    available: number;
    missing: number;
    blocked: number;
    notChecked: number;
  };
  caveats: string[];
};

export type RepoScanManifest = {
  schemaVersion: "akasha.repo_scan_manifest.v0" | "akasha.repo_scan_manifest.v1";
  verdict:
    | "REPO_SCAN_SKELETON_READY_WITH_SCOPED_GAPS"
    | "REPO_ORCHESTRATION_PLAN_READY_WITH_SCOPED_GAPS"
    | "REPO_SCAN_DISPATCH_READY_WITH_SCOPED_GAPS"
    | "REPO_RENDER_PACK_READY_WITH_SCOPED_GAPS"
    | "REPO_CONTEXT_PACKETS_READY_WITH_SCOPED_GAPS"
    | "REPO_DISPATCH_READY_RENDER_PACK_SKIPPED_WITH_SCOPED_GAPS"
    | "NEEDS_REPO_SOURCE_RESOLVER_FIX"
    | "NEEDS_TOOLCHAIN_GUARD_FIX"
    | "NEEDS_UNSUPPORTED_SURFACE_MODEL_FIX"
    | "NEEDS_UNKNOWN_PRESERVATION_FIX"
    | "NEEDS_ORCHESTRATOR_PARAMETERIZATION_FIX"
    | "NEEDS_ADAPTER_DISPATCH_PARAMETERIZATION"
    | "NEEDS_DATA_INVENTORY_DISCOVERY"
    | "NEEDS_RUST_SUBSTRATE_PARAMETERIZATION"
    | "NEEDS_RENDER_PACK_OUTPUT_FIX"
    | "NEEDS_RENDER_PACK_TARGET_VALIDATION_FIX"
    | "NEEDS_CONTEXT_PACKET_OUTPUT_FIX"
    | "NEEDS_CONTEXT_PACKET_MANIFEST_FIX"
    | "NEEDS_CONTEXT_PACKET_EVIDENCE_FIX"
    | "NEEDS_REAL_REPO_SMOKE"
    | "NEEDS_VALIDATION_FIX"
    | "UNPINNED_SOURCE"
    | "SUSPECT_EMPTY_CALLS";
  /** Canonical terminal contract. Present on every v1 manifest written by 0.2.5+. */
  completionTier?: "complete" | "incomplete";
  terminalState?: "READY" | "PARTIAL_READY" | "TOPOLOGY_ONLY_READY" | "INCOMPLETE" | "FAILED" | "TIMED_OUT" | "CANCELLED" | "FAILED_INTERRUPTED";
  terminal?: boolean;
  terminalExitCode?: 0 | 2 | 3 | 124 | 130;
  usableSubstrate?: boolean;
  diagnostics?: Array<{
    code: string;
    message: string;
    phase: string | null;
    artifact?: string;
  }>;
  /** The scan-tier verdict before citation/health gates replace the top-level verdict. */
  scanVerdict?: string;
  pipelineVersion?: {
    gitDescribe: string;
    bundleSha256: string;
    bundlePath: string;
    artifactKind: "cjs_bundle" | "typescript_dev_entry";
  };
  sourceCommit?: string | null;
  sourceDirty?: boolean;
  capturedAt?: string;
  machineReadable?: {
    citable: boolean;
    flags: string[];
    citationStatus: "CITABLE" | "UNPINNED_SOURCE" | "UNBUNDLED_PIPELINE" | "SUSPECT_EMPTY_CALLS" | "INCOMPLETE_SCAN";
    health: {
      suspect: boolean;
      pythonSymbols: number;
      callsEdges: number | null;
      threshold: number;
      reason: string;
    };
  };
  repo: {
    sourceKind: "local" | "git_url" | "github";
    originalInput: string;
    workingTreePath: string;
    safeRepoSlug: string;
    remoteUrl?: string;
    owner?: string;
    repo?: string;
    ref?: string;
    commitSha?: string;
    checkoutMode: "existing_local" | "git_clone" | "git_fetch" | "not_performed";
  };
  outputPaths: {
    root: string;
    source: string;
    detection: string;
    toolchain: string;
    unsupportedSurfaces: string;
    unknowns: string;
    capabilityReport?: string;
    capabilityEvents?: string;
    dataInventory?: string;
    dataAttributes?: string;
    dataInventoryReport?: string;
    dataInventoryUnknowns?: string;
    orchestrationPlan?: string;
    dispatchResults?: string;
    orchestrationReport?: string;
    renderPack?: string;
    contextPackets?: string;
  };
  profile: "auto" | "rust" | "python" | "ts" | "sql";
  allowNetwork: boolean;
  installMode: "none" | "guarded" | "explicit";
  blockedTiers?: Array<{
    capabilityId: string;
    reason: string;
  }>;
  rustScanMode?: "no-install" | "cargo-fetch" | "build-check" | "build-scip";
  rustAnalyzerProfile?: {
    requestedMode: "AUTO" | "SEMANTIC" | "LEXICAL";
    effectiveMode: "SEMANTIC" | "LEXICAL" | "NOT_APPLICABLE";
    analyzerPath: string | null;
    analyzerVersion: string | null;
    trustState: "TRUSTED" | "TRUST_REQUIRED" | "DENIED";
    installPolicy: "NEVER" | "ASK" | "ALLOWED";
    fallbackReason: string | null;
    fallbackReasons?: string[];
    semanticAttempted: boolean;
    semanticCompleted: boolean;
  };
  lanePolicy?: unknown[];
  /** Scan expectations v1 (scan-expectations.v1.json): census vs produced, with one typed diagnostic per gap. */
  expectations?: unknown;
  buildExecutionAllowed?: boolean;
  cargoFetchRan?: boolean;
  cargoCheckRan?: boolean;
  substrateEvidenceTier?: "lexical_only" | "fetched_metadata" | "semantic_build_check" | "blocked";
  pythonSubstrateProduced?: boolean;
  pythonSubstratePath?: string;
  pythonSubstrateEvidenceTier?: "ast" | "scip_python" | "blocked";
  pythonScipIndexGenerated?: boolean;
  pythonScipIndexPresent?: boolean;
  pythonScipIndexPath?: string;
  pythonDependencyInstallRan?: boolean;
  pythonBuildExecutionAllowed?: boolean;
  pythonSubstrateFileCount?: number;
  pythonSubstrateSymbolCount?: number;
  pythonSubstrateReferenceCount?: number;
  pythonSubstrateCallCount?: number;
  pythonSubstrateUnknownCount?: number;
  typescriptSubstrateProduced?: boolean;
  typescriptSubstratePath?: string;
  typescriptSubstrateEvidenceTier?: "scip_typescript" | "blocked";
  typescriptSubstrateFileCount?: number;
  typescriptSubstrateSymbolCount?: number;
  typescriptSubstrateReferenceCount?: number;
  typescriptSubstrateCallCount?: number;
  typescriptSubstrateUnknownCount?: number;
  detectedSurfaceCounts: {
    supported: number;
    unsupported: number;
    blocked: number;
    unknown: number;
  };
  supportedDispatchedCounts: {
    adapters: number;
    renderPacks: number;
    contextPackets: number;
  };
  dataInventoryProduced?: boolean;
  dataInventoryObjectCount?: number;
  dataInventoryPath?: string;
  dataInventoryUnknownCount?: number;
  supabaseDispatchProduced?: boolean;
  supabaseAcceptedRayCount?: number;
  supabaseUnknownCount?: number;
  prismaDispatchProduced?: boolean;
  prismaAcceptedRayCount?: number;
  prismaUnknownCount?: number;
  rustSqlxDispatchProduced?: boolean;
  rustSqlxAcceptedRayCount?: number;
  rustSqlxUnknownCount?: number;
  rawSqlLane?: {
    applicable: boolean;
    attempted: boolean;
    candidates: number;
    accepted: number;
    abstained: number;
    failureReason: string | null;
  };
  djangoDispatchProduced?: boolean;
  djangoAcceptedRayCount?: number;
  djangoUnknownCount?: number;
  sqlalchemyDispatchProduced?: boolean;
  sqlalchemyAcceptedRayCount?: number;
  sqlalchemyUnknownCount?: number;
  acceptedRayCountTotal?: number;
  dataCoverage?: DataCoverage;
  frontHalfCoverage?: FrontHalfCoverage;
  // Python AST substrate scale metadata (Behemoth Substrate Timeout v0): timeout used, elapsed, file count,
  // typed outcome, and the upstream-block reason when the substrate was unavailable.
  pythonAstSubstrate?: {
    schemaVersion: "akasha.python_ast_substrate_scale.v0";
    astStatus: string;
    timedOut: boolean;
    timeoutMs: number | null;
    timeoutBasis: string | null;
    timeoutRationale: string | null;
    scaleClass: string | null;
    elapsedMs: number;
    pythonFileCount: number;
    outcomeReason: string;
    upstreamBlock: { reason: string; detail: string } | null;
  };
  // Python semantic Node-heap provisioning (Large-Repo Heap Provisioning v0).
  pythonSemanticHeap?: {
    schemaVersion: "akasha.python_semantic_heap.v0";
    pythonScipNodeHeapMb: number;
    pythonScipContainerMemory: string;
    pythonScipScaleClass: string;
    pythonScipHeapBasis: string;
    pythonMergeNodeHeapMb: number | null;
    pythonMergeScaleClass: string | null;
    pythonScipEnvironmentMode: string | null;
    editableInstallStatus: string | null;
    pythonMergeInputReferenceCount: number;
    pythonMergeInputOccurrenceCount: number;
    reason: string;
  } | null;
  renderPackPath?: string;
  renderPackDataStarCount?: number;
  renderPackDataRayCount?: number;
  renderPackFileTileCount?: number;
  renderPackValidationVerdict?: string;
  contextPacketPath?: string;
  contextPacketCount?: number;
  contextPacketValidationVerdict?: string;
  mcpSmokeVerdict?: string;
  unsupportedSurfaceCount: number;
  unknownCount: number;
  blockedCount: number;
  orchestrationPlanProduced?: boolean;
  dispatchAttempted?: boolean;
  dispatchRanCount?: number;
  dispatchSkippedCount?: number;
  dispatchBlockedCount?: number;
  fixtureBoundAdapterCount?: number;
  blockedMissingInputCount?: number;
  renderPackProduced: boolean;
  contextPacketsProduced: boolean;
  limitations: string[];
  forbiddenClaimsNotMade: string[];
  generatedAt: string;
};

export type AdapterSupportStatus =
  | "dispatch_ready"
  // Adapter has a real repo-dispatch path, but it is GATED by a language semantic substrate that is built
  // later in the scan (e.g. Python ORM adapters need the scip_python merged substrate). NOT fixture-bound:
  // when the substrate is ready it dispatches for real (proven by Healthchecks → 543 Django rays).
  | "dispatch_ready_substrate_gated"
  | "plan_only"
  | "fixture_bound"
  | "unsupported"
  | "blocked_missing_toolchain"
  | "blocked_missing_substrate"
  | "blocked_missing_data_inventory"
  | "blocked_install_disabled"
  | "needs_parameterization"
  | "skipped_no_evidence";

export type AdapterDispatchDecision = "run" | "skip" | "block" | "plan_only";

export type OrchestrationPlanEntry = {
  id: string;
  surfaceId: string;
  surfaceKind: UnsupportedSurfaceKind;
  surfaceName: string;
  detectedFrom: string[];
  candidateAdapterId: string;
  candidateAdapterManifestPath?: string;
  adapterSlot: string;
  supportStatus: AdapterSupportStatus;
  dispatchDecision: AdapterDispatchDecision;
  reason: string;
  requiredInputs: string[];
  availableInputs: string[];
  missingInputs: string[];
  evidenceRefs: string[];
  doesNotImplyAbsence: boolean;
};

export type OrchestrationPlan = {
  schemaVersion: "akasha.orchestration_plan.v0";
  generatedFromSourceReadOnly: true;
  entries: OrchestrationPlanEntry[];
  counts: {
    entries: number;
    run: number;
    skipped: number;
    blocked: number;
    planOnly: number;
    fixtureBound: number;
    missingInputs: number;
    unsupported: number;
  };
  caveats: string[];
};

export type AdapterDispatchResult = {
  id: string;
  planEntryId: string;
  adapterId: string;
  status:
    | "ran_successfully"
    | "ran_with_unknowns"
    | "skipped_fixture_bound"
    | "skipped_unsupported"
    | "blocked_missing_toolchain"
    | "blocked_missing_substrate"
    | "blocked_missing_data_inventory"
    | "ran_with_unknowns"
    | "failed_with_diagnostics";
  outputPath: string | null;
  acceptedRayCount: number;
  unknownCount: number;
  diagnostics: string[];
  limitations: string[];
  evidenceRefs: string[];
};

export type OrchestrationReport = {
  schemaVersion: "akasha.orchestration_report.v0";
  verdict:
    | "REPO_ORCHESTRATION_PLAN_READY_WITH_SCOPED_GAPS"
    | "REPO_SCAN_DISPATCH_READY_WITH_SCOPED_GAPS"
    | "NEEDS_ORCHESTRATOR_PARAMETERIZATION_FIX"
    | "NEEDS_FIXTURE_BOUND_CLASSIFICATION_FIX"
    | "NEEDS_UNKNOWN_PRESERVATION_FIX";
  dispatchAttempted: boolean;
  dispatchRanCount: number;
  dispatchSkippedCount: number;
  dispatchBlockedCount: number;
  fixtureBoundAdapterCount: number;
  unsupportedSurfaceCount: number;
  blockedMissingInputCount: number;
  limitations: string[];
  caveats: string[];
};

export const BASE_REPO_SCAN_CAVEATS = [
  "Static evidence only.",
  "Not runtime proof.",
  "Not safe-edit proof.",
  "Not a complete dependency graph.",
  "Unknown means not determined from available accepted artifacts.",
  "Unsupported detected surfaces do not imply absence.",
];

export const REPO_SCAN_FORBIDDEN_CLAIMS = [
  "safe to edit",
  "safe to delete",
  "unused",
  "dead",
  "vulnerable",
  "exposed",
  "protected",
  "secure",
  "unsafe",
  "complete dependency graph",
  "full blast radius",
  "runtime lineage",
  "all references",
  "security verdict",
  "complete framework coverage",
];
