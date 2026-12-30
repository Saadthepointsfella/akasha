// Akasha data-coverage status (Empty-Success Honesty Fix v0).
//
// WHY: Akasha can DETECT a real data framework / data surface (any ORM, schema source, or data
// bridge), produce ZERO accepted DATA rays because the adapter was skipped / fixture-bound / blocked
// / unsupported, and still round that up to a clean READY / PROMOTED / "succeeded". The deep
// artifacts already record the skip; the verdict/promote/gap surfaces do not.
//
// This module answers ONE framework-AGNOSTIC question: "0 rays — is that because no data layer
// exists, or because Akasha did not map a detected data layer?" It keys ONLY on:
//   - detected data SURFACES (detection.surfaceKind in {data_bridge, schema_source, framework})
//   - the data-adapter disposition (plan supportStatus + dispatchDecision; dispatch-result status)
//   - the accepted DATA ray count
// There is NO framework name hardcoded in the decision. Akasha calls no LLM and infers nothing;
// this only classifies already-produced scan facts. "Unknown does not imply absence" is preserved.

// A detection is a DATA surface (implies a data layer) iff its surfaceKind is one of these.
// `language` detections (Python/TS/Rust) are NOT data surfaces.
export const DATA_SURFACE_KINDS = new Set(["data_bridge", "schema_source", "framework"]);

export type DataCoverageStatus =
  | "NO_DATA_SURFACE_DETECTED"
  | "DATA_EXTRACTED_WITH_RAYS"
  | "DATA_SURFACE_DETECTED_BUT_UNMAPPED"
  | "DATA_EXTRACTION_BLOCKED"
  // An UPSTREAM substrate the adapter depends on was unavailable (e.g. the Python AST build timed out, or
  // the SCIP overlay failed), so the adapter was NEVER EXERCISED. Distinct from fixture_bound (the adapter
  // is dispatch-ready) and from absence (a data layer WAS detected). The correct fix is upstream, not the adapter.
  | "DATA_EXTRACTION_BLOCKED_UPSTREAM"
  | "DATA_EXTRACTION_SKIPPED"
  | "DATA_EXTRACTION_FIXTURE_BOUND"
  | "DATA_EXTRACTION_EMPTY_AFTER_ATTEMPT"
  // Aggregate rays exist, but at least one OTHER detected surface that expects call-site rays produced
  // none (e.g. migration-DDL rays present while a detected ORM surface is unmapped). NOT clean — one
  // extracted surface must not "clean" another unmapped surface.
  | "DATA_EXTRACTED_WITH_PARTIAL_SURFACE_COVERAGE"
  // A schema/model inventory exists for a surface, but its call-site extraction is expected and produced
  // zero rays (the adapter is not wired / fixture-bound). NOT clean.
  | "DATA_SURFACE_INVENTORIED_BUT_CALLSITES_UNMAPPED"
  // Scoped absence: no data surface found, but detection only looked in a partial scope (e.g. a
  // root-only manifest check while workspace package roots exist). NOT clean — absence is unproven.
  | "NO_DATA_SURFACE_DETECTED_IN_SCANNED_LOCATIONS"
  | "DATA_COVERAGE_UNKNOWN";

export interface DataCoverageDetectionInput {
  name: string;
  surfaceKind: string;
  confidence?: string;
  supportStatus?: string;
  evidenceRefs?: string[];
  matchedFiles?: string[];
}
export interface DataCoveragePlanEntryInput {
  candidateAdapterId: string;
  adapterSlot: string;
  surfaceName: string;
  supportStatus: string;
  dispatchDecision: string;
  reason?: string;
  missingInputs?: string[];
  evidenceRefs?: string[];
}
export interface DataCoverageDispatchInput {
  adapterId: string;
  planEntryId?: string;
  status?: string;
  acceptedRayCount?: number;
}
export interface DataCoverageInput {
  detections: DataCoverageDetectionInput[];
  planEntries: DataCoveragePlanEntryInput[];
  dispatchResults: DataCoverageDispatchInput[];
  acceptedRayCountTotal: number;
  dataInventoryObjectCount: number;
  renderPackProduced: boolean;
  // True when detection only looked in a partial scope (front-half guard). Turns a bare
  // NO_DATA_SURFACE_DETECTED into the scoped-absence (non-clean) status — absence is unproven.
  detectionScopePartial?: boolean;
  // Authoritative accepted-ray count per adapterId (from the scan's per-adapter tallies). Preferred over
  // a dispatch-result row's count, because a surface's rays may come from a build-scip dispatch while the
  // plan entry's own dispatch row is a fixture-bound 0, while the real rays came from the build-scip dispatch.
  surfaceRayCounts?: Record<string, number>;
  // Adapters whose REQUIRED UPSTREAM SUBSTRATE was unavailable this run (keyed by adapterId). When present
  // and the surface produced 0 rays, the surface is classified blocked_upstream (adapter NOT exercised) —
  // NOT fixture_bound and NOT absence. The scan populates this (e.g. Python ORM adapters when the Python AST
  // build timed out or the SCIP overlay failed). Framework-agnostic: this module only consumes the map.
  upstreamBlockedAdapters?: Record<string, { reason: string; detail: string }>;
}

// One detected, unmapped data surface (a place a human would expect DATA rays but Akasha produced none).
export interface UnmappedDataSurface {
  name: string;
  surfaceKind: string;
  adapterId: string | null;
  // fixture_bound | blocked | skipped | empty_after_attempt | no_adapter
  adapterDisposition: string;
  reason: string;
  evidenceRefs: string[];
  missingInputs: string[];
}

// Per-surface coverage unit. Every detected data surface gets its OWN extraction status so an aggregate
// acceptedRayCount cannot mask an unmapped surface (one adapter's rays never clean another's gap).
export interface SurfaceCoverage {
  surfaceId: string;
  adapter: string | null;
  surfaceKind: string;
  detected: boolean;
  inventoryCount: number | null;
  extractedRayCount: number;
  expectedExtractionKind: "callsite" | "schema" | "migration" | "unknown";
  extractionStatus:
    | "extracted_with_rays" | "inventory_only" | "skipped_fixture_bound" | "adapter_not_wired"
    | "blocked" | "blocked_upstream_substrate_unavailable" | "empty_after_attempt" | "unmapped" | "not_applicable" | "not_detected";
  // Did the adapter actually RUN this scan? false for fixture_bound/blocked/blocked_upstream/skipped/not-wired;
  // true only when it dispatched (extracted_with_rays or empty_after_attempt). Lets a consumer tell
  // "adapter ran and found nothing" from "adapter never ran because an upstream substrate was missing".
  adapterExercised: boolean;
  cleanSurfaceCoverage: boolean;
  gapReason: string | null;
  doesNotImplyAbsence: boolean;
}

export interface DataCoverage {
  schemaVersion: "akasha.data_coverage.v0";
  status: DataCoverageStatus;
  dataLayerExtracted: boolean;
  // Per-surface coverage: aggregate rays do not imply clean if any expected surface is unmapped.
  surfaceCoverage: SurfaceCoverage[];
  cleanDataSurfaceCoverage: boolean;
  dominantUnmappedSurfaces: string[];
  // The load-bearing field: may this scan be treated as a CLEAN success on the data axis?
  // True ONLY for true absence (no data surface) and genuine extraction (rays > 0).
  isCleanSuccessEligible: boolean;
  detectedDataFrameworks: string[];
  detectedDataSurfaceEvidenceSummary: {
    surfaces: Array<{ name: string; surfaceKind: string; confidence: string | null }>;
    surfaceKinds: string[];
    evidenceRefSample: string[];
  };
  acceptedDataRayCount: number;
  dataInventoryObjectCount: number;
  unmappedDataSurfaces: UnmappedDataSurface[];
  dataCoverageBlockerCodes: string[];
  dataCoverageWarnings: string[];
  recommendedNextAction: string;
  doesNotImplyAbsence: boolean;
  caveats: string[];
}

const CLEAN_SUCCESS_STATUSES: ReadonlySet<DataCoverageStatus> = new Set([
  "NO_DATA_SURFACE_DETECTED",
  "DATA_EXTRACTED_WITH_RAYS",
]);

// Adapter disposition priority: a stronger "we tried and got nothing" beats a weaker "we never ran".
// blocked_upstream (a real upstream substrate failure that prevented the adapter from running) outranks
// the static dispositions — it is the actionable root cause and must not be masked by a stale fixture_bound.
// blocked_upstream > empty_after_attempt > blocked > fixture_bound > skipped > no_adapter
const DISPOSITION_RANK: Record<string, number> = {
  blocked_upstream: 6, empty_after_attempt: 5, blocked: 4, fixture_bound: 3, skipped: 2, no_adapter: 1,
};
const DISPOSITION_TO_STATUS: Record<string, DataCoverageStatus> = {
  blocked_upstream: "DATA_EXTRACTION_BLOCKED_UPSTREAM",
  empty_after_attempt: "DATA_EXTRACTION_EMPTY_AFTER_ATTEMPT",
  blocked: "DATA_EXTRACTION_BLOCKED",
  fixture_bound: "DATA_EXTRACTION_FIXTURE_BOUND",
  skipped: "DATA_EXTRACTION_SKIPPED",
  no_adapter: "DATA_SURFACE_DETECTED_BUT_UNMAPPED",
};

function lc(s: string | undefined | null): string { return String(s ?? "").toLowerCase(); }

// Classify how a single data adapter was disposed of, from its dispatch result (preferred, it is the
// actual runtime outcome) then its plan entry (the static decision). Generic substring matching keeps
// this agnostic to specific adapter/status names.
function dispositionFor(plan: DataCoveragePlanEntryInput | null, dispatch: DataCoverageDispatchInput | null): string {
  if (dispatch && dispatch.status) {
    const s = lc(dispatch.status);
    const ran = !/(skip|block|unsupported|fixture)/.test(s);
    if (ran && Number(dispatch.acceptedRayCount ?? 0) === 0) return "empty_after_attempt";
    if (/fixture/.test(s)) return "fixture_bound";
    if (/block/.test(s)) return "blocked";
    if (/(skip|unsupported)/.test(s)) return "skipped";
  }
  if (plan) {
    // A data adapter that was actually dispatched but produced 0 rays is "empty_after_attempt".
    if (lc(plan.dispatchDecision) === "run") return "empty_after_attempt";
    if (lc(plan.supportStatus) === "fixture_bound") return "fixture_bound";
    if (lc(plan.supportStatus).startsWith("blocked") || lc(plan.dispatchDecision) === "block") return "blocked";
    if (lc(plan.dispatchDecision) === "skip" || lc(plan.supportStatus).startsWith("skipped")) return "skipped";
    if (lc(plan.supportStatus) === "unsupported") return "skipped";
  }
  return "no_adapter";
}

/**
 * Compute the framework-agnostic data-coverage status from already-produced scan facts.
 * Pure (no fs). Safe on partial inputs (missing arrays default to empty).
 */
export function computeDataCoverage(input: DataCoverageInput): DataCoverage {
  const detections = input.detections ?? [];
  const planEntries = input.planEntries ?? [];
  const dispatchResults = input.dispatchResults ?? [];
  const acceptedDataRayCount = Number(input.acceptedRayCountTotal ?? 0);
  const dataInventoryObjectCount = Number(input.dataInventoryObjectCount ?? 0);

  const dataSurfaces = detections.filter((d) => DATA_SURFACE_KINDS.has(String(d.surfaceKind)));
  const detectedDataFrameworks = Array.from(new Set(dataSurfaces.map((d) => d.name)));
  const evidenceRefSample = Array.from(
    new Set(dataSurfaces.flatMap((d) => (d.evidenceRefs ?? []).slice(0, 4))),
  ).slice(0, 12);
  const detectedDataSurfaceEvidenceSummary = {
    surfaces: dataSurfaces.map((d) => ({ name: d.name, surfaceKind: String(d.surfaceKind), confidence: d.confidence ?? null })),
    surfaceKinds: Array.from(new Set(dataSurfaces.map((d) => String(d.surfaceKind)))),
    evidenceRefSample,
  };

  // Data-bridge plan entries are the adapters that would map a data surface to DATA rays.
  const dataBridgePlans = planEntries.filter((e) => lc(e.adapterSlot) === "data_bridge");
  const dispatchByAdapter = new Map<string, DataCoverageDispatchInput>();
  for (const d of dispatchResults) if (d.adapterId) dispatchByAdapter.set(String(d.adapterId), d);

  // For each detected data surface, find the adapter responsible (by surfaceName, else any data-bridge
  // plan referencing that surface) and classify its disposition.
  const unmappedDataSurfaces: UnmappedDataSurface[] = [];
  const surfaceCoverage: SurfaceCoverage[] = [];
  const dataCoverageBlockerCodes: string[] = [];
  let topDisposition = "no_adapter";
  let topRank = 0;

  // Per-surface coverage runs ALWAYS (not only when total rays === 0): a detected surface that EXPECTS
  // call-site rays (data_bridge / framework) but produced 0 is non-clean EVEN when another surface
  // produced rays. schema_source surfaces are inventory/migration and do not require call-site rays.
  for (const surface of dataSurfaces) {
    const kind = String(surface.surfaceKind);
    const plan = dataBridgePlans.find((e) => e.surfaceName === surface.name)
      ?? planEntries.find((e) => e.surfaceName === surface.name)
      ?? dataBridgePlans.find((e) => (e.evidenceRefs ?? []).some((r) => (surface.evidenceRefs ?? []).includes(r)))
      ?? null;
    const adapterId = plan?.candidateAdapterId ?? null;
    const dispatch = adapterId ? (dispatchByAdapter.get(adapterId) ?? null) : null;
    // Prefer the authoritative per-adapter tally (handles build-scip dispatches whose plan-entry row is a
    // fixture-bound 0); fall back to the dispatch-result count.
    const surfaceRayCount = adapterId && input.surfaceRayCounts && adapterId in input.surfaceRayCounts
      ? Number(input.surfaceRayCounts[adapterId] ?? 0)
      : Number(dispatch?.acceptedRayCount ?? 0);
    const expectsCallsite = kind === "data_bridge" || kind === "framework";
    const expectedExtractionKind: SurfaceCoverage["expectedExtractionKind"] = expectsCallsite ? "callsite" : kind === "schema_source" ? "schema" : "unknown";

    // An upstream substrate this adapter depends on was unavailable (timeout/overlay failure) → the
    // adapter was NEVER EXERCISED. This takes precedence over any static plan disposition (e.g. a stale
    // fixture_bound), because it is the real, actionable root cause.
    const upstreamBlocked = adapterId && input.upstreamBlockedAdapters && adapterId in input.upstreamBlockedAdapters
      ? input.upstreamBlockedAdapters[adapterId]
      : null;

    let extractionStatus: SurfaceCoverage["extractionStatus"];
    let cleanSurface: boolean;
    let adapterExercised: boolean;
    let gapReason: string | null = null;
    if (surfaceRayCount > 0) {
      extractionStatus = "extracted_with_rays"; cleanSurface = true; adapterExercised = true;
    } else if (upstreamBlocked && expectsCallsite) {
      const disposition = "blocked_upstream";
      if ((DISPOSITION_RANK[disposition] ?? 0) > topRank) { topRank = DISPOSITION_RANK[disposition] ?? 0; topDisposition = disposition; }
      extractionStatus = "blocked_upstream_substrate_unavailable"; cleanSurface = false; adapterExercised = false;
      gapReason = `${surface.name} (${kind}) DATA adapter was NOT exercised: ${upstreamBlocked.detail}. The adapter is dispatch-ready but substrate-gated — this is not a fixture-bound adapter and not data absence.`;
      unmappedDataSurfaces.push({
        name: surface.name, surfaceKind: kind, adapterId: adapterId ?? dispatch?.adapterId ?? null,
        adapterDisposition: disposition, reason: gapReason,
        evidenceRefs: (surface.evidenceRefs ?? []).slice(0, 8), missingInputs: plan?.missingInputs ?? [],
      });
      dataCoverageBlockerCodes.push(`DATA_EXTRACTION_BLOCKED_UPSTREAM:${adapterId ?? surface.name}:${upstreamBlocked.reason}`);
    } else if (!expectsCallsite) {
      // schema_source: inventory/migration; call-site rays are not the contract for this surface kind.
      extractionStatus = "inventory_only"; cleanSurface = true; adapterExercised = false;
    } else {
      const disposition = dispositionFor(plan, dispatch);
      if ((DISPOSITION_RANK[disposition] ?? 0) > topRank) { topRank = DISPOSITION_RANK[disposition] ?? 0; topDisposition = disposition; }
      extractionStatus = disposition === "fixture_bound" ? "skipped_fixture_bound"
        : disposition === "blocked" ? "blocked"
        : disposition === "empty_after_attempt" ? "empty_after_attempt"
        : disposition === "skipped" ? "unmapped"
        : "adapter_not_wired";
      cleanSurface = false;
      adapterExercised = disposition === "empty_after_attempt";
      gapReason = plan?.reason
        || `${surface.name} (${kind}) expects call-site DATA rays but its adapter produced 0 (status=${extractionStatus}); other surfaces' rays do not cover it.`;
      unmappedDataSurfaces.push({
        name: surface.name, surfaceKind: kind, adapterId: adapterId ?? dispatch?.adapterId ?? null,
        adapterDisposition: disposition, reason: gapReason,
        evidenceRefs: (surface.evidenceRefs ?? []).slice(0, 8), missingInputs: plan?.missingInputs ?? [],
      });
      if (disposition === "blocked") dataCoverageBlockerCodes.push(`DATA_EXTRACTION_BLOCKED:${adapterId ?? surface.name}`);
    }
    surfaceCoverage.push({
      surfaceId: `${adapterId ?? surface.name}:${kind}`, adapter: adapterId, surfaceKind: kind, detected: true,
      inventoryCount: !expectsCallsite ? dataInventoryObjectCount : null,
      extractedRayCount: surfaceRayCount, expectedExtractionKind, extractionStatus, adapterExercised, cleanSurfaceCoverage: cleanSurface,
      gapReason, doesNotImplyAbsence: true,
    });
  }
  const cleanDataSurfaceCoverage = surfaceCoverage.every((s) => s.cleanSurfaceCoverage);
  const dominantUnmappedSurfaces = surfaceCoverage.filter((s) => !s.cleanSurfaceCoverage).map((s) => s.surfaceId);

  // Decide the status. Aggregate rays no longer imply clean if any detected expected surface is unmapped.
  let status: DataCoverageStatus;
  if (acceptedDataRayCount > 0) {
    status = cleanDataSurfaceCoverage
      ? "DATA_EXTRACTED_WITH_RAYS"
      // If the only unmapped surfaces are inventoried-but-callsites-unmapped, name that precisely; else generic partial.
      : surfaceCoverage.some((s) => !s.cleanSurfaceCoverage && s.extractionStatus === "skipped_fixture_bound" && surfaceCoverage.some((o) => o.surfaceKind === "schema_source"))
        ? "DATA_SURFACE_INVENTORIED_BUT_CALLSITES_UNMAPPED"
        : "DATA_EXTRACTED_WITH_PARTIAL_SURFACE_COVERAGE";
  } else if (dataSurfaces.length === 0) {
    status = input.detectionScopePartial ? "NO_DATA_SURFACE_DETECTED_IN_SCANNED_LOCATIONS" : "NO_DATA_SURFACE_DETECTED";
  } else {
    status = DISPOSITION_TO_STATUS[topDisposition] ?? "DATA_SURFACE_DETECTED_BUT_UNMAPPED";
  }

  const dataLayerExtracted = acceptedDataRayCount > 0;
  const isCleanSuccessEligible = CLEAN_SUCCESS_STATUSES.has(status);

  const dataCoverageWarnings: string[] = [];
  if (status === "NO_DATA_SURFACE_DETECTED_IN_SCANNED_LOCATIONS") {
    dataCoverageWarnings.push(
      "NO_DATA_SURFACE_DETECTED_IN_SCANNED_LOCATIONS: detection scope was partial (e.g. a root-only manifest check while workspace package roots exist). Absence is NOT proven outside the scanned scope.",
    );
  } else if (acceptedDataRayCount > 0 && !cleanDataSurfaceCoverage) {
    const unmapped = surfaceCoverage.filter((s) => !s.cleanSurfaceCoverage);
    dataCoverageWarnings.push(
      `PARTIAL_SURFACE_COVERAGE: ${acceptedDataRayCount} ray(s) were extracted, but ${unmapped.length} detected data surface(s) produced 0 call-site rays and are UNMAPPED: ${unmapped.map((s) => `${s.adapter ?? s.surfaceKind}(${s.extractionStatus})`).join(", ")}. Other surfaces' rays do NOT cover these - this scan is non-clean for app-code access to those surfaces.`,
    );
  } else if (!isCleanSuccessEligible) {
    dataCoverageWarnings.push(
      `DATA_LAYER_NOT_EXTRACTED: ${detectedDataFrameworks.join(", ") || "data surface"} detected but produced 0 accepted DATA rays (${status}). This is NOT data absence.`,
    );
  }

  const recommendedNextAction = recommendNextAction(status, detectedDataFrameworks, unmappedDataSurfaces);

  return {
    schemaVersion: "akasha.data_coverage.v0",
    status,
    dataLayerExtracted,
    surfaceCoverage,
    cleanDataSurfaceCoverage,
    dominantUnmappedSurfaces,
    isCleanSuccessEligible,
    detectedDataFrameworks,
    detectedDataSurfaceEvidenceSummary,
    acceptedDataRayCount,
    dataInventoryObjectCount,
    unmappedDataSurfaces,
    dataCoverageBlockerCodes: Array.from(new Set(dataCoverageBlockerCodes)),
    dataCoverageWarnings,
    recommendedNextAction,
    doesNotImplyAbsence: true,
    caveats: [
      "Unknown does not imply absence. A detected-but-unmapped data layer is not 'no data layer'.",
      "Akasha calls no LLM and infers nothing; this classifies already-produced scan facts only.",
    ],
  };
}

function recommendNextAction(status: DataCoverageStatus, frameworks: string[], unmapped: UnmappedDataSurface[]): string {
  const fw = frameworks.join(", ") || "the detected data surface";
  switch (status) {
    case "DATA_EXTRACTED_WITH_RAYS":
      return "DATA rays were extracted. Serve via MCP topology reader (akasha.verified_topology / get_neighbors / list_unknowns).";
    case "NO_DATA_SURFACE_DETECTED_IN_SCANNED_LOCATIONS":
      return "No data surface was found WITHIN THE SCANNED SCOPE, but detection scope was partial (workspace/nested roots not checked). This does NOT imply absence — widen detection scope before trusting a no-data conclusion.";
    case "DATA_EXTRACTED_WITH_PARTIAL_SURFACE_COVERAGE":
    case "DATA_SURFACE_INVENTORIED_BUT_CALLSITES_UNMAPPED": {
      const um = unmapped.map((u) => u.adapterId ?? u.name).join(", ") || "a detected surface";
      return `Some DATA rays were extracted and are serveable, but ${um} produced 0 call-site rays and is UNMAPPED (one surface's rays do not cover another). Do NOT use this scan for app-code impact on ${um} tables. Next: wire the ${um} call-site adapter. This is NOT data absence.`;
    }
    case "NO_DATA_SURFACE_DETECTED":
      return "No data framework/surface was detected; 0 DATA rays is consistent with (but does not prove) no data layer.";
    case "DATA_EXTRACTION_BLOCKED_UPSTREAM": {
      const detail = unmapped.find((u) => u.adapterDisposition === "blocked_upstream")?.reason
        || `an upstream substrate ${fw} depends on was unavailable`;
      return `${fw} detected, but its DATA adapter was NOT exercised because an upstream substrate was unavailable: ${detail}. The adapter is dispatch-ready but substrate-gated — this is NOT a fixture-bound adapter and NOT data absence. Fix the upstream substrate (e.g. raise the Python AST timeout with --python-ast-timeout-ms, or resolve the SCIP overlay) and rescan; do not clean-promote.`;
    }
    case "DATA_EXTRACTION_FIXTURE_BOUND":
      return `${fw} detected, but its DATA adapter is fixture-bound and did not dispatch on this repo. Akasha did NOT map the data layer; the adapter requires repo parameterization. This is NOT data absence — do not present as complete and do not clean-promote.`;
    case "DATA_EXTRACTION_SKIPPED": {
      const needsBuildScip = unmapped.some((u) => /requires explicit --python-scan-mode build-scip/i.test(u.reason));
      return `${fw} detected, but its DATA adapter was skipped. ${needsBuildScip ? "Rerun with --python-scan-mode build-scip (and --allow-network true; a running Docker daemon is required for SCIP)." : "Provide the adapter's required inputs and rescan."} This is NOT data absence.`;
    }
    case "DATA_EXTRACTION_BLOCKED":
      return `${fw} detected, but its DATA adapter was blocked by missing prerequisites (${unmapped.flatMap((u) => u.missingInputs).join(", ") || "see adapter status"}). If Docker/SCIP is required, start the Docker daemon and rescan. This is NOT data absence.`;
    case "DATA_EXTRACTION_EMPTY_AFTER_ATTEMPT":
      return `${fw} detected and its DATA adapter dispatched but produced 0 accepted DATA rays. Inspect adapter dispatch unknowns; do NOT treat as no-data-layer.`;
    case "DATA_SURFACE_DETECTED_BUT_UNMAPPED":
    default:
      return `${fw} detected, but no repo-ready DATA adapter mapped it. Akasha did NOT map the data layer. This is NOT data absence.`;
  }
}
