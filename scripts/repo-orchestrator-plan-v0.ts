import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type {
  AdapterDispatchResult,
  AdapterSupportStatus,
  OrchestrationPlan,
  OrchestrationPlanEntry,
  OrchestrationReport,
  RepoDetection,
  RepoDetectionSignal,
  RepoScanUnknown,
  ToolchainReport,
} from "./repo-scan-artifacts-v0";
import { BASE_REPO_SCAN_CAVEATS } from "./repo-scan-artifacts-v0";
import type { ResolvedRepoInput } from "./repo-source-resolver-v0";

const ROOT = process.cwd();

type AdapterRegistryLite = {
  adapterId: string;
  manifestPath?: string;
  slot: string;
  status: string;
  consumes: string[];
  produces: string[];
};

function repoRel(fullPath: string): string {
  return path.relative(ROOT, fullPath).replace(/\\/g, "/");
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

function readJson(filePath: string): any | undefined {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

export function discoverAdapterManifests(adapterRoot = path.join(ROOT, "adapters")): AdapterRegistryLite[] {
  if (!fs.existsSync(adapterRoot)) return [];
  const entries: AdapterRegistryLite[] = [];
  for (const child of fs.readdirSync(adapterRoot, { withFileTypes: true })) {
    if (!child.isDirectory()) continue;
    const manifestPath = path.join(adapterRoot, child.name, "akasha-adapter-manifest.v0.json");
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = readJson(manifestPath);
    if (!manifest?.adapterId) continue;
    const produces = Array.isArray(manifest.produces)
      ? manifest.produces
      : manifest.produces && typeof manifest.produces === "object"
        ? Object.entries(manifest.produces).filter(([, value]) => value === true).map(([key]) => key)
        : [];
    entries.push({
      adapterId: String(manifest.adapterId).replace(/\.v0$/, ""),
      manifestPath: repoRel(manifestPath),
      slot: String(manifest.slot || (manifest.producerKind === "python_ast_language_substrate" ? "language" : manifest.producerKind === "synthetic_fixture" ? "fixture" : "data_bridge")),
      status: String(manifest.status || "experimental"),
      consumes: Array.isArray(manifest.consumes) ? manifest.consumes : [],
      produces,
    });
  }
  return entries.sort((a, b) => a.adapterId.localeCompare(b.adapterId));
}

function adapterForSurface(surface: RepoDetectionSignal, manifests: AdapterRegistryLite[]): AdapterRegistryLite | undefined {
  const name = surface.name.toLowerCase();
  const wanted =
    name.includes("rust sqlx") ? "rust-sqlx" :
    name.includes("supabase") ? "supabase-postgres" :
    name.includes("prisma") ? "prisma" :
    name.includes("drizzle") ? "drizzle" :
    name.includes("django") ? "django-orm" :
    name.includes("sqlalchemy") ? "sqlalchemy" :
    name.includes("raw sql") ? "raw-sql" :
    name.includes("python") ? "python-language-ast" :
    name.includes("typescript") || name.includes("javascript") ? "typescript-language" :
    name.includes("rust") ? "rust-language" :
    undefined;
  if (!wanted) return undefined;
  const builtin = BUILTIN_ADAPTERS[wanted];
  if (!builtin) return undefined;
  // The source checkout's adapters/ manifests only add provenance (manifestPath); the registry itself is
  // intrinsic so the packaged scan (which ships compiled dispatchers, not adapters/) plans identically.
  const manifest = manifests.find((entry) => entry.adapterId === wanted);
  return manifest?.manifestPath ? { ...builtin, manifestPath: manifest.manifestPath } : builtin;
}

// Every adapter the scan can plan for, with the dispatcher compiled into the scan bundle. The installed
// package intentionally ships compiled dispatchers rather than the source checkout's adapters/ directory,
// and the packaged scan child runs in the state workspace, so this registry must not depend on the cwd.
// Looking adapters up only under process.cwd()/adapters made Prisma, Supabase, Django and SQLAlchemy
// resolve to "none" (unsupported, never dispatched) in the installed CLI.
const BUILTIN_ADAPTERS: Record<string, AdapterRegistryLite> = {
  "typescript-language": { adapterId: "typescript-language", slot: "language", status: "plan_only", consumes: ["typescript_or_javascript_source"], produces: ["file_inventory", "module_edges"] },
  "rust-language": { adapterId: "rust-language", slot: "language", status: "repo_ready", consumes: ["rust_source"], produces: ["language_substrate"] },
  "python-language-ast": { adapterId: "python-language-ast", slot: "language", status: "experimental", consumes: ["python_source"], produces: ["language_substrate_summary.json"] },
  "rust-sqlx": { adapterId: "rust-sqlx", slot: "data_bridge", status: "repo_ready", consumes: ["rust_source", "akasha-data-objects.json"], produces: ["accepted_data_rays"] },
  "raw-sql": { adapterId: "raw-sql", slot: "data_bridge", status: "repo_ready", consumes: ["sql_or_source_files", "akasha-data-objects.json"], produces: ["accepted_data_rays", "typed_unknowns"] },
  "prisma": { adapterId: "prisma", slot: "data_bridge", status: "repo_ready", consumes: ["schema.prisma", "typescript_or_javascript_source", "akasha-data-objects.json"], produces: ["dataObjects", "dataAttributes", "codeDataReferences", "accepted_data_rays"] },
  "supabase-postgres": { adapterId: "supabase-postgres", slot: "data_bridge", status: "repo_ready", consumes: ["typescript_or_javascript_source", "akasha-data-objects.json"], produces: ["code_data_references", "data_rays"] },
  "django-orm": { adapterId: "django-orm", slot: "data_bridge", status: "experimental", consumes: ["python_source", "django_model_definitions"], produces: ["data_objects", "data_attributes", "code_data_references", "data_rays"] },
  "sqlalchemy": { adapterId: "sqlalchemy", slot: "data_bridge", status: "experimental", consumes: ["python_source", "sqlalchemy_model_definitions"], produces: ["data_objects", "data_attributes", "code_data_references", "data_rays"] },
  // No repo dispatcher is compiled in for Drizzle; it is registered so the plan reports it as
  // fixture_bound (its true state) rather than "unsupported" in the installed CLI.
  "drizzle": { adapterId: "drizzle", slot: "data_bridge", status: "experimental", consumes: ["drizzle_schema", "typescript_or_javascript_source"], produces: ["data_objects", "data_rays"] },
};

function toolMissing(toolchain: ToolchainReport, tool: string): boolean {
  const row = toolchain.checks.find((check) => check.tool === tool);
  return row?.status === "missing" || row?.status === "blocked";
}

function hasDataInventory(resolved: ResolvedRepoInput): boolean {
  return fs.existsSync(path.join(resolved.workingTreePath, "akasha-data-objects.json"));
}

function repoScanDataInventoryObjectCount(outRoot: string): number {
  const p = path.join(outRoot, "data-inventory/akasha-data-objects.json");
  if (!fs.existsSync(p)) return 0;
  const rows = readJson(p);
  return Array.isArray(rows) ? rows.length : 0;
}

function hasLanguageSubstrate(outRoot: string): boolean {
  return fs.existsSync(path.join(outRoot, "language-substrate/v1/language_substrate_summary.json"));
}

function classify(surface: RepoDetectionSignal, adapter: AdapterRegistryLite | undefined, resolved: ResolvedRepoInput, toolchain: ToolchainReport, outRoot: string): {
  supportStatus: AdapterSupportStatus;
  reason: string;
  requiredInputs: string[];
  availableInputs: string[];
  missingInputs: string[];
} {
  const requiredInputs: string[] = [];
  const availableInputs: string[] = ["resolved_repo_input", "repo_detection"];
  const missingInputs: string[] = [];
  if (surface.supportStatus === "unsupported" || !adapter) {
    return { supportStatus: "unsupported", reason: "Detected surface has no repo-ready adapter in Akasha v0.", requiredInputs, availableInputs, missingInputs };
  }
  if (surface.name === "TypeScript/JavaScript") {
    return { supportStatus: "plan_only", reason: "TS/JS source detection is available, but generic language substrate/render-pack dispatch is not enabled in repo-scan v0.", requiredInputs, availableInputs, missingInputs };
  }
  if (surface.name === "Python") {
    requiredInputs.push("python");
    if (toolMissing(toolchain, "python")) missingInputs.push("python");
    else availableInputs.push("python");
    return {
      supportStatus: missingInputs.length ? "blocked_missing_toolchain" : "plan_only",
      reason: missingInputs.length ? "Python toolchain is unavailable." : "Python AST substrate can run, but repo-scan v0 keeps language substrate dispatch disabled until orchestrator merge behavior is parameterized.",
      requiredInputs,
      availableInputs,
      missingInputs,
    };
  }
  if (surface.name === "Supabase JS") {
    requiredInputs.push("akasha-data-objects.json");
    const inventoryCount = repoScanDataInventoryObjectCount(outRoot);
    if (hasDataInventory(resolved) || inventoryCount > 0) availableInputs.push("akasha-data-objects.json");
    else missingInputs.push("akasha-data-objects.json");
    return missingInputs.length
      ? { supportStatus: "blocked_missing_data_inventory", reason: "Supabase adapter requires discovered DATA inventory before accepted rays can be emitted.", requiredInputs, availableInputs, missingInputs }
      : { supportStatus: "dispatch_ready", reason: "Supabase JS detected and DATA inventory is available; repo-level static literal table dispatch is eligible.", requiredInputs, availableInputs, missingInputs };
  }
  if (surface.name === "Raw SQL files") {
    requiredInputs.push("akasha-data-objects.json", "reusable_raw_sql_parser");
    if (hasDataInventory(resolved) || repoScanDataInventoryObjectCount(outRoot) > 0) availableInputs.push("akasha-data-objects.json");
    else missingInputs.push("akasha-data-objects.json");
    availableInputs.push("reusable_raw_sql_parser");
    return missingInputs.length
      ? { supportStatus: "blocked_missing_data_inventory", reason: "Raw SQL detected, but DATA inventory is required before accepted rays can be emitted.", requiredInputs, availableInputs, missingInputs }
      : { supportStatus: "dispatch_ready", reason: "Raw SQL detected and DATA inventory is available; repo-level static SQL dispatch is eligible.", requiredInputs, availableInputs, missingInputs };
  }
  if (surface.name === "Rust SQLx") {
    requiredInputs.push("akasha-data-objects.json", "static_rust_sqlx_source");
    if (hasDataInventory(resolved) || repoScanDataInventoryObjectCount(outRoot) > 0) availableInputs.push("akasha-data-objects.json");
    else missingInputs.push("akasha-data-objects.json");
    availableInputs.push("static_rust_sqlx_source");
    return missingInputs.length
      ? { supportStatus: "blocked_missing_data_inventory", reason: "Rust SQLx detected, but DATA inventory is required before accepted rays can be emitted.", requiredInputs, availableInputs, missingInputs }
      : { supportStatus: "dispatch_ready", reason: "Rust SQLx detected and DATA inventory is available; lexical static SQLx dispatch is eligible.", requiredInputs, availableInputs, missingInputs };
  }
  if (surface.name === "Prisma") {
    requiredInputs.push("akasha-data-objects.json", "static_prisma_callsite_source");
    if (hasDataInventory(resolved) || repoScanDataInventoryObjectCount(outRoot) > 0) availableInputs.push("akasha-data-objects.json");
    else missingInputs.push("akasha-data-objects.json");
    availableInputs.push("static_prisma_callsite_source");
    return missingInputs.length
      ? { supportStatus: "blocked_missing_data_inventory", reason: "Prisma detected, but DATA inventory is required before accepted call-site rays can be emitted.", requiredInputs, availableInputs, missingInputs }
      : { supportStatus: "dispatch_ready", reason: "Prisma detected and DATA inventory is available; static literal prisma.<model>.<op> call-site dispatch is eligible.", requiredInputs, availableInputs, missingInputs };
  }
  // Django / SQLAlchemy have a REAL repo-dispatch path (runRepoPythonOrmDispatch) that produces accepted
  // rays when the Python semantic substrate is ready — Healthchecks proves Django dispatch yields 543 rays.
  // They are NOT fixture-bound; they are dispatch-ready GATED BY the Python scip substrate (built later in
  // the scan). Whether that substrate actually came up (AST timeout / overlay failure) is decided at scan
  // time and surfaced as blocked_upstream — never as a stale fixture_bound here.
  if (["Django", "SQLAlchemy"].includes(surface.name)) {
    return {
      supportStatus: "dispatch_ready_substrate_gated",
      reason: `${surface.name} dispatches at scan time once a Python substrate exists: on the Python AST substrate (default scan mode) it yields DATA objects from static model source with every reference a typed unknown; accepted DATA rays additionally need the scip_python substrate (--python-scan-mode build-scip with a running Docker daemon). Not fixture-bound.`,
      requiredInputs: ["python_scip_merged_substrate"],
      availableInputs,
      missingInputs: ["python_scip_merged_substrate"],
    };
  }
  if (surface.name === "Drizzle") {
    return {
      supportStatus: "fixture_bound",
      reason: `${surface.name} builder accepts --repo/--out but remains fixture-shaped or requires further parameterization before repo-scan dispatch.`,
      requiredInputs: ["repo_parameterized_adapter_builder"],
      availableInputs,
      missingInputs: ["repo_parameterized_adapter_builder"],
    };
  }
  if (surface.name === "Rust") {
    return {
      supportStatus: "plan_only",
      reason: "Rust lexical language substrate is handled by the capability runner, not by DATA adapter dispatch.",
      requiredInputs,
      availableInputs,
      missingInputs,
    };
  }
  if (surface.supportStatus === "supported") {
    return { supportStatus: "needs_parameterization", reason: "Adapter exists or surface is supported in principle, but repo dispatch eligibility is not proven in v0.", requiredInputs, availableInputs, missingInputs: ["dispatch_eligibility_proof"] };
  }
  return { supportStatus: "skipped_no_evidence", reason: "No dispatchable evidence was available for this surface.", requiredInputs, availableInputs, missingInputs };
}

function decision(status: AdapterSupportStatus): OrchestrationPlanEntry["dispatchDecision"] {
  if (status === "dispatch_ready") return "run";
  if (status === "plan_only") return "plan_only";
  // Gated adapters cannot dispatch from the static planning layer (their substrate is built during the
  // scan); they are attempted at scan time when the substrate is ready. Honest plan-time decision = block.
  if (status === "dispatch_ready_substrate_gated") return "block";
  if (status.startsWith("blocked_")) return "block";
  return "skip";
}

export function buildAdapterPlanForResolvedRepo(input: {
  resolved: ResolvedRepoInput;
  detection: RepoDetection;
  toolchain: ToolchainReport;
  outRoot: string;
}): OrchestrationPlan {
  const manifests = discoverAdapterManifests();
  const entries: OrchestrationPlanEntry[] = input.detection.detections.map((surface) => {
    const adapter = adapterForSurface(surface, manifests);
    const classified = classify(surface, adapter, input.resolved, input.toolchain, input.outRoot);
    return {
      id: `orch-plan:${hash(surface.id)}`,
      surfaceId: surface.id,
      surfaceKind: surface.surfaceKind,
      surfaceName: surface.name,
      detectedFrom: surface.matchedFiles,
      candidateAdapterId: adapter?.adapterId || "none",
      ...(adapter?.manifestPath ? { candidateAdapterManifestPath: adapter.manifestPath } : {}),
      adapterSlot: adapter?.slot || surface.surfaceKind,
      supportStatus: classified.supportStatus,
      dispatchDecision: decision(classified.supportStatus),
      reason: classified.reason,
      requiredInputs: classified.requiredInputs,
      availableInputs: classified.availableInputs,
      missingInputs: classified.missingInputs,
      evidenceRefs: surface.evidenceRefs,
      doesNotImplyAbsence: true,
    };
  });
  const counts = {
    entries: entries.length,
    run: entries.filter((entry) => entry.dispatchDecision === "run").length,
    skipped: entries.filter((entry) => entry.dispatchDecision === "skip").length,
    blocked: entries.filter((entry) => entry.dispatchDecision === "block").length,
    planOnly: entries.filter((entry) => entry.dispatchDecision === "plan_only").length,
    fixtureBound: entries.filter((entry) => entry.supportStatus === "fixture_bound").length,
    missingInputs: entries.filter((entry) => entry.missingInputs.length > 0).length,
    unsupported: entries.filter((entry) => entry.supportStatus === "unsupported").length,
  };
  return {
    schemaVersion: "akasha.orchestration_plan.v0",
    generatedFromSourceReadOnly: true,
    entries,
    counts,
    caveats: BASE_REPO_SCAN_CAVEATS,
  };
}

export function runEligibleAdapterPlanEntries(plan: OrchestrationPlan): AdapterDispatchResult[] {
  return plan.entries.map((entry) => {
    const base = {
      id: `dispatch:${hash(entry.id)}`,
      planEntryId: entry.id,
      adapterId: entry.candidateAdapterId,
      outputPath: null,
      acceptedRayCount: 0,
      unknownCount: entry.missingInputs.length,
      diagnostics: [entry.reason],
      limitations: ["Repo-scan v0 planning layer does not run adapter dispatch unless an entry is explicitly dispatch_ready."],
      evidenceRefs: entry.evidenceRefs,
    };
    if (entry.supportStatus === "fixture_bound" || entry.supportStatus === "needs_parameterization") {
      return { ...base, status: "skipped_fixture_bound" as const };
    }
    if (entry.supportStatus === "unsupported" || entry.supportStatus === "plan_only" || entry.supportStatus === "skipped_no_evidence") {
      return { ...base, status: "skipped_unsupported" as const };
    }
    if (entry.supportStatus === "dispatch_ready_substrate_gated") {
      return { ...base, status: "blocked_missing_substrate" as const, diagnostics: [...base.diagnostics, "Dispatch-ready but gated by a language semantic substrate that is built during the scan; not dispatched by the static planning layer. If the substrate comes up, the scan attempts real dispatch."] };
    }
    if (entry.supportStatus === "blocked_missing_toolchain") return { ...base, status: "blocked_missing_toolchain" as const };
    if (entry.supportStatus === "blocked_missing_substrate") return { ...base, status: "blocked_missing_substrate" as const };
    if (entry.supportStatus === "blocked_missing_data_inventory") return { ...base, status: "blocked_missing_data_inventory" as const };
    if (entry.supportStatus === "blocked_install_disabled") return { ...base, status: "failed_with_diagnostics" as const, diagnostics: [...base.diagnostics, "Install is disabled by default."] };
    return { ...base, status: "failed_with_diagnostics" as const, diagnostics: [...base.diagnostics, "No safe dispatch implementation is wired in v0."] };
  });
}

export function buildOrchestrationReport(plan: OrchestrationPlan, results: AdapterDispatchResult[]): OrchestrationReport {
  const dispatchRanCount = results.filter((row) => row.status === "ran_successfully" || row.status === "ran_with_unknowns").length;
  const dispatchBlockedCount = results.filter((row) => row.status.startsWith("blocked_") || row.status === "failed_with_diagnostics").length;
  const dispatchSkippedCount = results.length - dispatchRanCount - dispatchBlockedCount;
  return {
    schemaVersion: "akasha.orchestration_report.v0",
    verdict: dispatchRanCount > 0 ? "REPO_SCAN_DISPATCH_READY_WITH_SCOPED_GAPS" : "REPO_ORCHESTRATION_PLAN_READY_WITH_SCOPED_GAPS",
    dispatchAttempted: dispatchRanCount > 0,
    dispatchRanCount,
    dispatchSkippedCount,
    dispatchBlockedCount,
    fixtureBoundAdapterCount: plan.counts.fixtureBound,
    unsupportedSurfaceCount: plan.counts.unsupported,
    blockedMissingInputCount: plan.counts.missingInputs,
    limitations: [
      "A skipped adapter is not evidence of absence.",
      "Fixture-bound adapters are not repo-ready.",
      "Missing substrate, DATA inventory, or toolchain blocks accepted rays.",
      "No render-pack or context-packet output is claimed unless separately produced and validated.",
    ],
    caveats: BASE_REPO_SCAN_CAVEATS,
  };
}

export function orchestrationUnknowns(plan: OrchestrationPlan): RepoScanUnknown[] {
  return plan.entries
    .filter((entry) => entry.dispatchDecision !== "run")
    .map((entry) => ({
      id: `unknown:orchestration:${hash(entry.id)}`,
      kind: `orchestration:${entry.surfaceName}`,
      source: entry.candidateAdapterId,
      reason: entry.reason,
      evidenceRefs: entry.evidenceRefs,
      status: "unknown" as const,
      consequence: `No accepted rays were emitted for ${entry.surfaceName}. This does not imply absence.`,
    }));
}
