import type { RepoDetection, ToolchainReport } from "./repo-scan-artifacts-v0";
import { REPO_SCAN_FORBIDDEN_CLAIMS } from "./repo-scan-artifacts-v0";

export type RepoCapabilityKind =
  | "source_resolver"
  | "detection"
  | "inventory"
  | "language_substrate"
  | "data_dispatch"
  | "render_pack"
  | "context_packets"
  | "mcp"
  | "validation";

export type RepoSafety = "repo_ready" | "needs_parameterization" | "fixture_bound" | "unsupported_not_implemented";
export type DispatchPolicy = "auto_run" | "run_if_inputs_exist" | "plan_only" | "never_run_in_repo_scan";

export type RepoCapability = {
  id: string;
  label: string;
  kind: RepoCapabilityKind;
  supportedSignals: string[];
  requiredTools: string[];
  requiredInputs: string[];
  producedArtifacts: string[];
  repoSafety: RepoSafety;
  dispatchPolicy: DispatchPolicy;
  acceptsRepo: boolean;
  acceptsOut: boolean;
  executesRepoCode: boolean;
  canEmitAcceptedDataRays: boolean;
  canEmitLanguageSubstrate: boolean;
  fixtureBound: boolean;
  caveats: string[];
  forbiddenClaims: string[];
};

export type CapabilityEvent = {
  schemaVersion: "akasha.repo_capability_event.v0";
  capabilityId: string;
  status: "ran" | "skipped" | "blocked" | "unsupported" | "plan_only";
  reason: string;
  inputArtifacts: string[];
  outputArtifacts: string[];
  evidenceRefs: string[];
  acceptedRayCount: number;
  unknownCount: number;
  diagnostics: string[];
};

const BASE_CAVEATS = [
  "Static evidence only.",
  "Not runtime proof.",
  "Not safe-edit proof.",
  "Not a complete dependency graph.",
  "Unknown means not determined from available accepted artifacts.",
  "Skipped, blocked, or unsupported capabilities do not imply absence.",
];

export const REPO_CAPABILITIES: RepoCapability[] = [
  {
    id: "repo-source-resolver",
    label: "Repo source resolver",
    kind: "source_resolver",
    supportedSignals: ["repo_input"],
    requiredTools: ["git when network source is used"],
    requiredInputs: ["--repo"],
    producedArtifacts: ["akasha-repo-source.v0.json"],
    repoSafety: "repo_ready",
    dispatchPolicy: "auto_run",
    acceptsRepo: true,
    acceptsOut: true,
    executesRepoCode: false,
    canEmitAcceptedDataRays: false,
    canEmitLanguageSubstrate: false,
    fixtureBound: false,
    caveats: BASE_CAVEATS,
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  },
  {
    id: "repo-detection",
    label: "Repo surface detection",
    kind: "detection",
    supportedSignals: ["repo_files", "package.json", "pyproject.toml", "requirements.txt", "Cargo.toml", "schema.prisma", "sql_files"],
    requiredTools: [],
    requiredInputs: ["resolved_repo_input"],
    producedArtifacts: ["akasha-repo-detection.v0.json"],
    repoSafety: "repo_ready",
    dispatchPolicy: "auto_run",
    acceptsRepo: true,
    acceptsOut: true,
    executesRepoCode: false,
    canEmitAcceptedDataRays: false,
    canEmitLanguageSubstrate: false,
    fixtureBound: false,
    caveats: BASE_CAVEATS,
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  },
  {
    id: "toolchain-guard",
    label: "Toolchain guard",
    kind: "validation",
    supportedSignals: ["repo_scan"],
    requiredTools: [],
    requiredInputs: ["resolved_repo_input"],
    producedArtifacts: ["akasha-toolchain-report.v0.json"],
    repoSafety: "repo_ready",
    dispatchPolicy: "auto_run",
    acceptsRepo: false,
    acceptsOut: true,
    executesRepoCode: false,
    canEmitAcceptedDataRays: false,
    canEmitLanguageSubstrate: false,
    fixtureBound: false,
    caveats: BASE_CAVEATS,
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  },
  {
    id: "sql-data-inventory",
    label: "SQL DATA inventory discovery",
    kind: "inventory",
    supportedSignals: ["Raw SQL files"],
    requiredTools: [],
    requiredInputs: ["sql_files"],
    producedArtifacts: ["data-inventory/akasha-data-objects.json", "data-inventory/akasha-data-attributes.ndjson"],
    repoSafety: "repo_ready",
    dispatchPolicy: "run_if_inputs_exist",
    acceptsRepo: true,
    acceptsOut: true,
    executesRepoCode: false,
    canEmitAcceptedDataRays: false,
    canEmitLanguageSubstrate: false,
    fixtureBound: false,
    caveats: BASE_CAVEATS,
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  },
  {
    id: "prisma-data-inventory",
    label: "Prisma DATA inventory discovery",
    kind: "inventory",
    supportedSignals: ["Prisma schema"],
    requiredTools: [],
    requiredInputs: ["schema.prisma"],
    producedArtifacts: ["data-inventory/akasha-data-objects.json", "data-inventory/akasha-data-attributes.ndjson"],
    repoSafety: "repo_ready",
    dispatchPolicy: "run_if_inputs_exist",
    acceptsRepo: true,
    acceptsOut: true,
    executesRepoCode: false,
    canEmitAcceptedDataRays: false,
    canEmitLanguageSubstrate: false,
    fixtureBound: false,
    caveats: BASE_CAVEATS,
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  },
  {
    id: "raw-sql-dispatch",
    label: "Raw SQL repo dispatch",
    kind: "data_dispatch",
    supportedSignals: ["Raw SQL files"],
    requiredTools: [],
    requiredInputs: ["akasha-data-objects.json", "static SQL files"],
    producedArtifacts: ["adapter-outputs/raw-sql/repo_raw_sql_data_rays.ndjson"],
    repoSafety: "repo_ready",
    dispatchPolicy: "run_if_inputs_exist",
    acceptsRepo: true,
    acceptsOut: true,
    executesRepoCode: false,
    canEmitAcceptedDataRays: true,
    canEmitLanguageSubstrate: false,
    fixtureBound: false,
    caveats: BASE_CAVEATS,
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  },
  {
    id: "supabase-postgres-dispatch",
    label: "Supabase/PostgREST repo dispatch",
    kind: "data_dispatch",
    supportedSignals: ["Supabase JS"],
    requiredTools: [],
    requiredInputs: ["akasha-data-objects.json", "typescript_or_javascript_source"],
    producedArtifacts: ["adapter-outputs/supabase-postgres/repo_supabase_data_rays.ndjson"],
    repoSafety: "repo_ready",
    dispatchPolicy: "run_if_inputs_exist",
    acceptsRepo: true,
    acceptsOut: true,
    executesRepoCode: false,
    canEmitAcceptedDataRays: true,
    canEmitLanguageSubstrate: false,
    fixtureBound: false,
    caveats: BASE_CAVEATS,
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  },
  {
    id: "prisma-data-bridge",
    label: "Prisma call-site repo dispatch",
    kind: "data_dispatch",
    supportedSignals: ["Prisma"],
    requiredTools: [],
    requiredInputs: ["akasha-data-objects.json", "static_prisma_callsite_source"],
    producedArtifacts: ["adapter-outputs/prisma/repo_prisma_data_rays.ndjson"],
    repoSafety: "repo_ready",
    dispatchPolicy: "run_if_inputs_exist",
    acceptsRepo: true,
    acceptsOut: true,
    executesRepoCode: false,
    canEmitAcceptedDataRays: true,
    canEmitLanguageSubstrate: false,
    fixtureBound: false,
    caveats: [
      ...BASE_CAVEATS,
      "Accepts only literal prisma.<model>.<op>() and transaction-client tx.<model>.<op>() call sites matched to the Prisma DATA inventory; dynamic accessors abstain.",
    ],
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  },
  {
    id: "repo-render-pack-merge",
    label: "Repo render-pack merge",
    kind: "render_pack",
    supportedSignals: ["accepted_data_rays"],
    requiredTools: ["node", "pnpm for validation"],
    requiredInputs: ["data_inventory", "accepted_repo_data_rays"],
    producedArtifacts: ["render-pack/v1"],
    repoSafety: "repo_ready",
    dispatchPolicy: "run_if_inputs_exist",
    acceptsRepo: true,
    acceptsOut: true,
    executesRepoCode: false,
    canEmitAcceptedDataRays: false,
    canEmitLanguageSubstrate: false,
    fixtureBound: false,
    caveats: BASE_CAVEATS,
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  },
  {
    id: "context-packet-generation",
    label: "Context packet generation",
    kind: "context_packets",
    supportedSignals: ["validated_render_pack"],
    requiredTools: ["node", "pnpm"],
    requiredInputs: ["validated render-pack/v1"],
    producedArtifacts: ["context-packets"],
    repoSafety: "repo_ready",
    dispatchPolicy: "run_if_inputs_exist",
    acceptsRepo: false,
    acceptsOut: true,
    executesRepoCode: false,
    canEmitAcceptedDataRays: false,
    canEmitLanguageSubstrate: false,
    fixtureBound: false,
    caveats: BASE_CAVEATS,
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  },
  {
    id: "readonly-mcp-smoke",
    label: "Read-only MCP smoke",
    kind: "mcp",
    supportedSignals: ["context_packets"],
    requiredTools: ["node", "pnpm"],
    requiredInputs: ["context-packets"],
    producedArtifacts: ["smoke diagnostics"],
    repoSafety: "repo_ready",
    dispatchPolicy: "plan_only",
    acceptsRepo: false,
    acceptsOut: false,
    executesRepoCode: false,
    canEmitAcceptedDataRays: false,
    canEmitLanguageSubstrate: false,
    fixtureBound: false,
    caveats: BASE_CAVEATS,
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  },
  {
    id: "python-language-ast",
    label: "Python AST language substrate",
    kind: "language_substrate",
    supportedSignals: ["Python"],
    requiredTools: ["python"],
    requiredInputs: ["python_source"],
    producedArtifacts: ["language-substrate/python/base/v1", "language-substrate/python/merged/v1"],
    repoSafety: "repo_ready",
    dispatchPolicy: "run_if_inputs_exist",
    acceptsRepo: true,
    acceptsOut: true,
    executesRepoCode: false,
    canEmitAcceptedDataRays: false,
    canEmitLanguageSubstrate: true,
    fixtureBound: false,
    caveats: BASE_CAVEATS,
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  },
  {
    id: "rust-language-substrate",
    label: "Rust language substrate",
    kind: "language_substrate",
    supportedSignals: ["Rust"],
    requiredTools: ["cargo only for cargo-fetch/build-check modes", "rustc only for build-check mode"],
    requiredInputs: ["rust_source"],
    producedArtifacts: ["language-substrate/rust/base/v1", "language-substrate/rust/scip-overlay/v1", "language-substrate/rust/merged/v1"],
    repoSafety: "repo_ready",
    dispatchPolicy: "run_if_inputs_exist",
    acceptsRepo: true,
    acceptsOut: true,
    executesRepoCode: false,
    canEmitAcceptedDataRays: false,
    canEmitLanguageSubstrate: true,
    fixtureBound: false,
    caveats: [
      ...BASE_CAVEATS,
      "Default Rust scan mode is lexical/no-install and does not run cargo fetch, cargo check, build.rs, proc-macros, rust-analyzer, or SCIP.",
      "Build-check mode is explicit and may execute build scripts or proc-macros in the scanned repo.",
    ],
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  },
  {
    id: "typescript-language-substrate",
    label: "TypeScript/JavaScript language substrate",
    kind: "language_substrate",
    supportedSignals: ["TypeScript/JavaScript"],
    requiredTools: ["node", "pnpm", "scip-typescript via pnpm dlx"],
    requiredInputs: ["typescript_or_javascript_source"],
    producedArtifacts: ["language-substrate/typescript/base/v1", "language-substrate/typescript/scip-overlay/v1", "language-substrate/typescript/merged/v1"],
    repoSafety: "repo_ready",
    dispatchPolicy: "run_if_inputs_exist",
    acceptsRepo: true,
    acceptsOut: true,
    executesRepoCode: false,
    canEmitAcceptedDataRays: false,
    canEmitLanguageSubstrate: true,
    fixtureBound: false,
    caveats: [
      ...BASE_CAVEATS,
      "TypeScript substrate uses static scip-typescript indexing when explicitly allowed; it does not install repo dependencies or run repo build scripts.",
      "Blocked, external, or unresolved SCIP references do not imply absence.",
    ],
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  },
  {
    id: "python-scip-language-substrate",
    label: "Python SCIP language substrate",
    kind: "language_substrate",
    supportedSignals: ["Python"],
    requiredTools: ["docker", "node", "pnpm"],
    requiredInputs: ["python_source", "explicit_python_scan_mode_build_scip"],
    producedArtifacts: ["language-substrate/python/scip-overlay/v1/index.scip", "language-substrate/python/merged/v1/index.scip", "language-substrate/python/merged/v1/akasha-language-substrate-provenance.v0.json"],
    repoSafety: "repo_ready",
    dispatchPolicy: "run_if_inputs_exist",
    acceptsRepo: true,
    acceptsOut: true,
    executesRepoCode: true,
    canEmitAcceptedDataRays: false,
    canEmitLanguageSubstrate: true,
    fixtureBound: false,
    caveats: [
      "Runs only in explicit trusted build-scip mode.",
      "Dependency installation may execute package build hooks.",
      "SCIP resolution is static evidence only.",
    ],
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  },
  {
    id: "django-orm-data-bridge",
    label: "Django ORM DATA bridge",
    kind: "data_dispatch",
    supportedSignals: ["Django"],
    requiredTools: ["node", "pnpm"],
    requiredInputs: ["python_scip_substrate", "django_static_model_evidence"],
    producedArtifacts: ["adapter-outputs/django-orm"],
    repoSafety: "repo_ready",
    dispatchPolicy: "run_if_inputs_exist",
    acceptsRepo: true,
    acceptsOut: true,
    executesRepoCode: false,
    canEmitAcceptedDataRays: true,
    canEmitLanguageSubstrate: false,
    fixtureBound: false,
    caveats: [
      "Runs only after explicit Python build-scip substrate enrichment.",
      "Accepted rays require SCIP-backed local substrate provenance.",
    ],
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  },
  {
    id: "sqlalchemy-data-bridge",
    label: "SQLAlchemy DATA bridge",
    kind: "data_dispatch",
    supportedSignals: ["SQLAlchemy"],
    requiredTools: ["node", "pnpm"],
    requiredInputs: ["python_scip_substrate", "sqlalchemy_static_model_evidence"],
    producedArtifacts: ["adapter-outputs/sqlalchemy"],
    repoSafety: "repo_ready",
    dispatchPolicy: "run_if_inputs_exist",
    acceptsRepo: true,
    acceptsOut: true,
    executesRepoCode: false,
    canEmitAcceptedDataRays: true,
    canEmitLanguageSubstrate: false,
    fixtureBound: false,
    caveats: [
      "Runs only after explicit Python build-scip substrate enrichment.",
      "Accepted rays require SCIP-backed local substrate provenance.",
    ],
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  },
  ...["prisma", "drizzle", "django-orm", "sqlalchemy"].map((id) => ({
    id: `${id}-fixture-adapter`,
    label: `${id} fixture adapter`,
    kind: "data_dispatch" as const,
    supportedSignals: [id === "django-orm" ? "Django" : id === "sqlalchemy" ? "SQLAlchemy" : id[0]!.toUpperCase() + id.slice(1)],
    requiredTools: ["node", "pnpm"],
    requiredInputs: ["fixture_or_parameterized_adapter_input"],
    producedArtifacts: ["fixture render-pack/v1"],
    repoSafety: "fixture_bound" as const,
    dispatchPolicy: "never_run_in_repo_scan" as const,
    acceptsRepo: id === "prisma",
    acceptsOut: id === "prisma",
    executesRepoCode: false,
    canEmitAcceptedDataRays: true,
    canEmitLanguageSubstrate: false,
    fixtureBound: true,
    caveats: BASE_CAVEATS,
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  })),
  {
    id: "rust-sqlx-data-bridge",
    label: "Rust SQLx DATA bridge",
    kind: "data_dispatch",
    supportedSignals: ["Rust SQLx"],
    requiredTools: [],
    requiredInputs: ["rust_source", "akasha-data-objects.json"],
    producedArtifacts: ["adapter-outputs/rust-sqlx/repo_rust_sqlx_data_rays.ndjson"],
    repoSafety: "repo_ready",
    dispatchPolicy: "run_if_inputs_exist",
    acceptsRepo: true,
    acceptsOut: true,
    executesRepoCode: false,
    canEmitAcceptedDataRays: true,
    canEmitLanguageSubstrate: false,
    fixtureBound: false,
    caveats: [
      ...BASE_CAVEATS,
      "Rust SQLx bridge is lexical and accepts only static SQL literals or safe query_file literals matched to discovered DATA inventory.",
      "substrateBacked=false until a future Rust substrate provenance join exists.",
    ],
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  },
  {
    id: "rust-diesel-data-bridge",
    label: "Rust Diesel DATA bridge",
    kind: "data_dispatch",
    supportedSignals: ["Rust Diesel"],
    requiredTools: [],
    requiredInputs: ["rust_source", "diesel_table_macro_inventory"],
    producedArtifacts: ["adapter-outputs/rust-diesel/repo_diesel_data_rays.ndjson"],
    repoSafety: "repo_ready",
    dispatchPolicy: "run_if_inputs_exist",
    acceptsRepo: true,
    acceptsOut: true,
    executesRepoCode: false,
    canEmitAcceptedDataRays: true,
    canEmitLanguageSubstrate: false,
    fixtureBound: false,
    caveats: [
      ...BASE_CAVEATS,
      "Diesel table evidence is lexical table! macro source matched to discovered DATA inventory.",
      "dataEvidenceSubstrateBacked=false; scip_rust (explicit build-scip) backs only the enclosing-symbol code context, not the table target.",
    ],
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  },
  {
    id: "rust-seaorm-data-bridge",
    label: "Rust SeaORM DATA bridge",
    kind: "data_dispatch",
    supportedSignals: ["Rust SeaORM"],
    requiredTools: [],
    requiredInputs: ["rust_source", "seaorm_entity_inventory"],
    producedArtifacts: ["adapter-outputs/rust-seaorm/repo_seaorm_data_rays.ndjson"],
    repoSafety: "repo_ready",
    dispatchPolicy: "run_if_inputs_exist",
    acceptsRepo: true,
    acceptsOut: true,
    executesRepoCode: false,
    canEmitAcceptedDataRays: true,
    canEmitLanguageSubstrate: false,
    fixtureBound: false,
    caveats: [
      ...BASE_CAVEATS,
      "SeaORM table evidence is structural DeriveEntityModel + table_name source matched to discovered DATA inventory.",
      "dataEvidenceSubstrateBacked=false; scip_rust (explicit build-scip) backs only the enclosing-symbol code context, not the table target.",
    ],
    forbiddenClaims: REPO_SCAN_FORBIDDEN_CLAIMS,
  },
];

export function hasDetection(detection: RepoDetection, name: string): boolean {
  return detection.detections.some((row) => row.name === name);
}

export function toolAvailable(toolchain: ToolchainReport, tool: string): boolean {
  const row = toolchain.checks.find((check) => check.tool === tool);
  return row?.status === "available";
}

export function baseCapabilityEvent(capabilityId: string, status: CapabilityEvent["status"], reason: string): CapabilityEvent {
  return {
    schemaVersion: "akasha.repo_capability_event.v0",
    capabilityId,
    status,
    reason,
    inputArtifacts: [],
    outputArtifacts: [],
    evidenceRefs: [],
    acceptedRayCount: 0,
    unknownCount: 0,
    diagnostics: [],
  };
}

/** Lane code for a detected DATA surface that no repo-scan bridge can map (only a fixture builder exists). */
export const DATA_BRIDGE_NOT_IMPLEMENTED = "DATA_BRIDGE_NOT_IMPLEMENTED";

/**
 * What a repo scan records for its fixture-bound capabilities. A fixture builder never runs in a repo scan, so
 * it is never a blocked lane of one: it is skipped, naming the repo lane that carries its surface. A detected
 * surface with no repo lane at all (Drizzle) is a blocked `<surface>-data-bridge` with a typed code instead.
 */
export function repoScanFixtureEvents(detected: (signal: string) => boolean): CapabilityEvent[] {
  const events: CapabilityEvent[] = [];
  for (const fixture of REPO_CAPABILITIES.filter((row) => row.repoSafety === "fixture_bound")) {
    const signal = fixture.supportedSignals.find(detected);
    const repoLane = REPO_CAPABILITIES.find((row) => row.kind === "data_dispatch" && row.repoSafety === "repo_ready" && row.supportedSignals.some((name) => fixture.supportedSignals.includes(name)));
    events.push(baseCapabilityEvent(
      fixture.id,
      "skipped",
      !signal ? "Capability is fixture-bound and is not run by repo scan."
        : repoLane ? `Fixture builder, not a repo-scan lane: ${signal} runs through ${repoLane.id}.`
        : `Fixture builder, not a repo-scan lane: ${signal} has no repo DATA bridge.`,
    ));
    if (signal && !repoLane) {
      events.push({
        ...baseCapabilityEvent(`${fixture.id.replace(/-fixture-adapter$/, "")}-data-bridge`, "blocked", `${signal} is detected, but no repo DATA bridge maps it (only a fixture builder exists); its queries are not on the map.`),
        diagnostics: [DATA_BRIDGE_NOT_IMPLEMENTED],
      });
    }
  }
  return events;
}
