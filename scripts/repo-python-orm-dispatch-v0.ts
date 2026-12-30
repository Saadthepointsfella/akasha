import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AdapterDispatchResult } from "./repo-scan-artifacts-v0";
import { bundleFor } from "./lib/akasha-pkg-runtime-v0";
import type { RepoDataAttribute } from "./repo-data-inventory-discovery-v0";

type OrmAdapterId = "django-orm" | "sqlalchemy";
// Which Python substrate backs the dispatch. scip_python (explicit build-scip, Docker) can back accepted
// rays; python_ast (the default scan mode) backs DATA objects from static model source only, and every
// code reference stays a typed unknown.
export type PythonOrmSubstrateTier = "scip_python" | "python_ast";

type DataObject = {
  data_object_id: string;
  schema_name?: string;
  object_name: string;
  qualified_name?: string;
  object_kind: string;
  ray_eligible?: boolean;
  evidence_refs?: string[];
  source_adapter_id?: string;
  table_name_policy?: string;
  table_name_is_convention_derived?: boolean;
};

type RepoOrmRay = {
  schema_version: "akasha.repo_python_orm_data_ray.v0";
  ray_id: string;
  adapter_id: OrmAdapterId;
  source_reference_id: string;
  source_file_ref: string;
  target_data_object_id: string;
  target_qualified_name: string;
  target_schema_name: string;
  target_object_name: string;
  target_object_kind: string;
  operation_kind: string;
  bridge_kind: string;
  evidence_tier: "scip_python_orm_reference";
  substrateBacked: true;
  runtime_access_claimed: false;
  data_lineage_claimed: false;
  security_verdict_claimed: false;
  complete_graph_claimed: false;
  claimed_substrate_provenance_row_ids: string[];
  substrate_provenance: unknown[];
  evidence_refs: string[];
  provenance: Array<Record<string, unknown>>;
  claim_safety_note: string;
};

type RepoOrmReference = {
  schema_version: "akasha.repo_python_orm_reference.v0";
  reference_id: string;
  adapter_id: OrmAdapterId;
  source_file_ref: string;
  sourceLocation?: { startLine: number; startColumn?: number; endLine?: number; endColumn?: number };
  target_data_object_id: string;
  target_qualified_name: string;
  operation_kind: string;
  claimed_substrate_provenance_row_ids: string[];
  evidence_refs: string[];
  claim_safety_note: string;
};

export type RepoOrmDataAttribute = RepoDataAttribute;

type RepoOrmUnknown = {
  id: string;
  kind: string;
  source: string;
  reason: string;
  evidenceRefs: string[];
  status: "unknown";
  consequence: string;
};

export type RepoPythonOrmDispatchOutput = {
  result: AdapterDispatchResult;
  dataObjects: DataObject[];
  dataAttributes: RepoOrmDataAttribute[];
  references: RepoOrmReference[];
  rays: RepoOrmRay[];
  unknowns: RepoOrmUnknown[];
  summary: {
    schemaVersion: "akasha.repo_python_orm_dispatch_summary.v0";
    adapterId: OrmAdapterId;
    dataObjects: number;
    references: number;
    acceptedDataRays: number;
    unknowns: number;
    substrateTier: PythonOrmSubstrateTier;
    substrateBacked: boolean;
    requiredEvidenceTier: "scip_python";
    adapterFailed: boolean;
  };
};

const ROOT = process.cwd();
const CAVEAT = "Static Python ORM evidence with SCIP-backed local substrate provenance only. Not runtime proof, safe-edit proof, security verdict, or a complete dependency graph.";
const AST_CAVEAT = "Python ORM DATA objects from static model source on the Python AST substrate. No code reference is an accepted ray without scip_python backing. Not runtime proof, safe-edit proof, security verdict, or a complete dependency graph.";

// Typed unknown for the ast tier: the DATA objects are real, the rays need the semantic substrate.
export function semanticPythonRequiredCode(adapterId: OrmAdapterId): string {
  return adapterId === "django-orm" ? "DJANGO_DATA_RAYS_REQUIRE_SEMANTIC_PYTHON" : "SQLALCHEMY_DATA_RAYS_REQUIRE_SEMANTIC_PYTHON";
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function repoRel(fullPath: string): string {
  return path.relative(ROOT, fullPath).replace(/\\/g, "/");
}

function writeJson(fullPath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeNdjson(fullPath: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, rows.length ? `${rows.map((row) => JSON.stringify(row)).join("\n")}\n` : "", "utf8");
}

function readJson<T>(fullPath: string, fallback: T): T {
  if (!fs.existsSync(fullPath)) return fallback;
  return JSON.parse(fs.readFileSync(fullPath, "utf8"));
}

function readNdjson(fullPath: string): any[] {
  if (!fs.existsSync(fullPath)) return [];
  const text = fs.readFileSync(fullPath, "utf8").trim();
  if (!text) return [];
  return text.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

function copyDir(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(from, to);
    else fs.copyFileSync(from, to);
  }
}

function adapterScript(adapterId: OrmAdapterId): string {
  return adapterId === "django-orm" ? "scripts/build-django-orm-fixture-adapter-v0.ts" : "scripts/build-sqlalchemy-fixture-adapter-v0.ts";
}

function adapterPrefix(adapterId: OrmAdapterId): string {
  return adapterId === "django-orm" ? "django" : "sqlalchemy";
}

function convertDataObject(adapterId: OrmAdapterId, star: any): DataObject {
  const schema = String(star.schema_name || adapterPrefix(adapterId));
  const objectName = String(star.label || star.qualified_name || star.data_object_id).split(".").pop() || String(star.data_object_id);
  return {
    data_object_id: String(star.data_object_id),
    schema_name: schema,
    object_name: objectName,
    qualified_name: String(star.qualified_name || `${schema}.${objectName}`),
    object_kind: String(star.object_kind || "table"),
    ray_eligible: star.ray_eligible !== false,
    evidence_refs: [`${adapterId}:data-object:${hash(String(star.data_object_id))}`],
    source_adapter_id: adapterId,
    ...(star.table_name_policy ? { table_name_policy: String(star.table_name_policy) } : {}),
    ...(typeof star.table_name_is_convention_derived === "boolean" ? { table_name_is_convention_derived: star.table_name_is_convention_derived } : {}),
  };
}

function lineLocation(ref: any): RepoOrmReference["sourceLocation"] | undefined {
  if (typeof ref.line !== "number") return undefined;
  return {
    startLine: ref.line,
    startColumn: typeof ref.column === "number" ? ref.column : undefined,
    endLine: ref.line,
    endColumn: typeof ref.column === "number" ? ref.column : undefined,
  };
}

function convertDataAttribute(adapterId: OrmAdapterId, row: any, objectIds: Set<string>): RepoOrmDataAttribute | null {
  const parentId = String(row.parent_data_object_id || "");
  const parentQualified = String(row.parent_qualified_name || "");
  const name = String(row.label || String(row.qualified_name || "").split(".").pop() || "");
  if (!parentId || !objectIds.has(parentId) || !parentQualified || !name) return null;
  return {
    schema_version: "akasha.repo_data_attribute.v0",
    attribute_id: `repo-data-attr:${hash(`${parentQualified}.${name}`)}`,
    parent_data_object_id: parentId,
    parent_qualified_name: parentQualified,
    attribute_name: name,
    raw_type: String(row.django_field_factory || row.sqlalchemy_column_type || row.raw_type || row.object_kind || "unknown"),
    nullable: typeof row.nullable === "boolean" ? row.nullable : null,
    primary_key: row.primary_key === true,
    evidence_refs: [`${adapterId}:data-attribute:${hash(String(row.data_object_id || `${parentQualified}.${name}`))}`],
    provenance: [{
      evidence_id: `${adapterId}:data-attribute:${hash(String(row.data_object_id || `${parentQualified}.${name}`))}`,
      source_file_ref: String(row.source_file_ref || `${adapterId}_model_inventory`),
      startLine: typeof row.line === "number" ? row.line : 1,
      startColumn: 1,
      discoveryMethod: "python_orm_model_field",
    }],
    source_family: "python_orm",
  };
}

export function runRepoPythonOrmDispatch(input: {
  adapterId: OrmAdapterId;
  repoRoot: string;
  targetRoot: string;
  outputRoot: string;
  planEntryId: string;
  evidenceRefs: string[];
  substrateTier?: PythonOrmSubstrateTier;
}): RepoPythonOrmDispatchOutput {
  const tier: PythonOrmSubstrateTier = input.substrateTier ?? "scip_python";
  const caveat = tier === "scip_python" ? CAVEAT : AST_CAVEAT;
  const scratchRoot = path.join(input.outputRoot, "_adapter_source_target");
  const scratchSubstrate = path.join(scratchRoot, "language-substrate/v1");
  fs.rmSync(scratchRoot, { recursive: true, force: true });
  fs.mkdirSync(scratchRoot, { recursive: true });
  // Pass 3: Python is migrated to merged/v1. The ORM dispatch reads scip_python provenance from
  // the active merged consumer path only — no fallback to legacy python/v1.
  const repoSubstrate = path.join(input.targetRoot, "language-substrate/python/merged/v1");
  if (tier === "scip_python") {
    if (fs.existsSync(repoSubstrate)) copyDir(repoSubstrate, scratchSubstrate);
  } else if (fs.existsSync(path.join(repoSubstrate, "language_substrate_summary.json"))) {
    // The AST tier cannot back a ray (no scip rows), so the adapter needs only the substrate handoff,
    // not a copy of the (often >1GB) reference rows.
    fs.mkdirSync(scratchSubstrate, { recursive: true });
    for (const name of ["language_substrate_summary.json", "language_unknowns.ndjson"]) {
      if (fs.existsSync(path.join(repoSubstrate, name))) fs.copyFileSync(path.join(repoSubstrate, name), path.join(scratchSubstrate, name));
    }
  }

  const bundled = bundleFor(adapterScript(input.adapterId));
  const command = bundled ? process.execPath : process.platform === "win32" ? "cmd" : "pnpm";
  const prefix = bundled ? [bundled] : process.platform === "win32" ? ["/c", "pnpm", "tsx", adapterScript(input.adapterId)] : ["tsx", adapterScript(input.adapterId)];
  const run = spawnSync(command, [
    ...prefix,
    "--",
    "--repo",
    input.repoRoot,
    "--out",
    scratchRoot,
    "--report-dir",
    path.join(input.outputRoot, "_adapter_reports"),
    "--target-id",
    `repo-${input.adapterId}`,
  ], { cwd: ROOT, encoding: "utf8", timeout: 180000 });

  const runTimedOut = (run.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || (run.status === null && Boolean(run.signal));
  const adapterFailed = run.status !== 0 || Boolean(run.error);
  if (adapterFailed) return failedDispatch(input, tier, run, runTimedOut);
  const adapterOutputPrefix = adapterPrefix(input.adapterId);
  const renderRoot = path.join(scratchRoot, "render-pack/v1");
  const semanticRoot = path.join(scratchRoot, `${adapterOutputPrefix}-semantics/v1`);
  const stars = readNdjson(path.join(renderRoot, "render_data_stars.ndjson"));
  const adapterRays = readNdjson(path.join(renderRoot, "render_data_rays.ndjson"));
  const semanticRefs = readNdjson(path.join(semanticRoot, `${adapterOutputPrefix}_code_data_references.ndjson`));
  const semanticUnknowns = readNdjson(path.join(semanticRoot, `${adapterOutputPrefix}_unknown_references.ndjson`));
  const dataObjects = stars.map((star) => convertDataObject(input.adapterId, star));
  const objectIds = new Set(dataObjects.map((row) => row.data_object_id));
  const dataAttributes = readNdjson(path.join(renderRoot, "render_data_attributes.ndjson"))
    .map((row) => convertDataAttribute(input.adapterId, row, objectIds))
    .filter((row): row is RepoOrmDataAttribute => row !== null);
  const semanticRefById = new Map(semanticRefs.map((row) => [String(row.referenceId), row]));
  const references: RepoOrmReference[] = [];
  const rays: RepoOrmRay[] = [];
  const unknowns: RepoOrmUnknown[] = semanticUnknowns.map((row) => ({
    id: `unknown:repo-${input.adapterId}:${hash(String(row.unknownId || JSON.stringify(row)))}`,
    kind: String(row.reason || "unknown_python_orm_reference"),
    source: String(row.sourceFile || "unknown"),
    reason: String(row.caveat || row.reason || "Python ORM reference did not become an accepted DATA ray."),
    evidenceRefs: [`${input.adapterId}:unknown:${hash(String(row.unknownId || JSON.stringify(row)))}`],
    status: "unknown" as const,
    consequence: "This Python ORM reference did not become an accepted DATA ray; this does not imply no DATA access.",
  }));

  for (const ray of adapterRays) {
    const sourceRefId = String(ray.from_reference_id || "");
    const semanticRef = semanticRefById.get(sourceRefId);
    const claimed = Array.isArray(ray.claimed_substrate_provenance_row_ids) ? ray.claimed_substrate_provenance_row_ids.map(String) : [];
    if (!sourceRefId || !objectIds.has(String(ray.to_data_object_id)) || claimed.length === 0) {
      unknowns.push({
        id: `unknown:repo-${input.adapterId}:${hash(String(ray.ray_id || sourceRefId || JSON.stringify(ray)))}`,
        kind: "missing_scip_python_provenance_or_data_inventory",
        source: String(ray.from_file_ref || "unknown"),
        reason: "Python ORM candidate lacked SCIP-backed local substrate provenance or matching DATA inventory.",
        evidenceRefs: [`${input.adapterId}:candidate:${hash(String(ray.ray_id || sourceRefId))}`],
        status: "unknown",
        consequence: "This Python ORM candidate did not become an accepted DATA ray; this does not imply no DATA access.",
      });
      continue;
    }
    const evidenceRefs = Array.from(new Set([
      `${input.adapterId}:ray:${hash(String(ray.ray_id))}`,
      ...input.evidenceRefs,
      ...claimed.map((id) => `python-scip:${id}`),
    ]));
    const refRow: RepoOrmReference = {
      schema_version: "akasha.repo_python_orm_reference.v0",
      reference_id: sourceRefId,
      adapter_id: input.adapterId,
      source_file_ref: String(ray.from_file_ref || semanticRef?.filePath || ""),
      sourceLocation: lineLocation(semanticRef),
      target_data_object_id: String(ray.to_data_object_id),
      target_qualified_name: String(ray.to_qualified_name || ""),
      operation_kind: String(ray.operation || ray.operation_kind || "unknown"),
      claimed_substrate_provenance_row_ids: claimed,
      evidence_refs: evidenceRefs,
      claim_safety_note: CAVEAT,
    };
    references.push(refRow);
    rays.push({
      schema_version: "akasha.repo_python_orm_data_ray.v0",
      ray_id: `repo-${input.adapterId}:ray:${hash(String(ray.ray_id))}`,
      adapter_id: input.adapterId,
      source_reference_id: sourceRefId,
      source_file_ref: refRow.source_file_ref,
      target_data_object_id: refRow.target_data_object_id,
      target_qualified_name: refRow.target_qualified_name,
      target_schema_name: refRow.target_qualified_name.split(".")[0] || adapterPrefix(input.adapterId),
      target_object_name: refRow.target_qualified_name.split(".").pop() || refRow.target_qualified_name,
      target_object_kind: "table",
      operation_kind: refRow.operation_kind,
      bridge_kind: String(ray.bridge_kind || `${input.adapterId}_${refRow.operation_kind}`),
      evidence_tier: "scip_python_orm_reference",
      substrateBacked: true,
      runtime_access_claimed: false,
      data_lineage_claimed: false,
      security_verdict_claimed: false,
      complete_graph_claimed: false,
      claimed_substrate_provenance_row_ids: claimed,
      substrate_provenance: Array.isArray(ray.substrate_provenance) ? ray.substrate_provenance : [],
      evidence_refs: evidenceRefs,
      provenance: [{
        adapterId: input.adapterId,
        sourceReferenceId: sourceRefId,
        targetDataObjectId: refRow.target_data_object_id,
        substrateEvidenceTier: "scip_python",
        caveat: CAVEAT,
      }],
      claim_safety_note: CAVEAT,
    });
  }

  if (tier === "python_ast") {
    const demoted = unknowns.filter((row) => row.kind === "unresolved_substrate_backing").length;
    unknowns.push({
      id: `unknown:repo-${input.adapterId}:${semanticPythonRequiredCode(input.adapterId).toLowerCase()}`,
      kind: semanticPythonRequiredCode(input.adapterId),
      source: input.adapterId,
      reason: `${dataObjects.length} DATA object(s) came from static model source on the Python AST substrate; ${demoted} model reference(s) need scip_python backing to become accepted rays. Next step: rerun the scan with --python-scan-mode build-scip (requires a running Docker daemon).`,
      evidenceRefs: [`${input.adapterId}:tier:python_ast`],
      status: "unknown",
      consequence: "No accepted DATA ray was emitted for this ORM; this does not imply no DATA access.",
    });
  }
  const summary = {
    schemaVersion: "akasha.repo_python_orm_dispatch_summary.v0" as const,
    adapterId: input.adapterId,
    dataObjects: dataObjects.length,
    references: references.length,
    acceptedDataRays: rays.length,
    unknowns: unknowns.length,
    substrateTier: tier,
    substrateBacked: tier === "scip_python",
    requiredEvidenceTier: "scip_python" as const,
    adapterFailed: false,
  };
  const filePrefix = input.adapterId === "django-orm" ? "repo_django" : "repo_sqlalchemy";
  writeJson(path.join(input.outputRoot, `${filePrefix}_data_objects.json`), dataObjects);
  writeNdjson(path.join(input.outputRoot, `${filePrefix}_references.ndjson`), references);
  writeNdjson(path.join(input.outputRoot, `${filePrefix}_data_rays.ndjson`), rays);
  writeNdjson(path.join(input.outputRoot, `${filePrefix}_unknowns.ndjson`), unknowns);
  writeJson(path.join(input.outputRoot, `${filePrefix}_dispatch_summary.json`), {
    ...summary,
    adapterRunStatus: run.status,
    adapterStdoutTail: (run.stdout || "").split(/\r?\n/).slice(-20),
    adapterStderrTail: (run.stderr || "").split(/\r?\n/).slice(-20),
    caveat,
  });
  return {
    dataObjects,
    dataAttributes,
    references,
    rays,
    unknowns,
    summary,
    result: {
      id: `dispatch:${hash(input.planEntryId)}`,
      planEntryId: input.planEntryId,
      adapterId: input.adapterId,
      status: rays.length > 0 ? "ran_successfully" : "ran_with_unknowns",
      outputPath: repoRel(input.outputRoot),
      acceptedRayCount: rays.length,
      unknownCount: unknowns.length,
      diagnostics: [
        tier === "scip_python"
          ? `${input.adapterId} repo dispatch consumed SCIP-enriched Python substrate.`
          : `${input.adapterId} repo dispatch ran on the Python AST substrate: DATA objects only; references are typed unknowns (${semanticPythonRequiredCode(input.adapterId)}).`,
        `substrateTier=${tier}`,
        `adapterRunStatus=${run.status}`,
      ],
      limitations: [caveat, "Only model references backed by local SCIP-enriched substrate rows can become accepted DATA rays."],
      evidenceRefs: input.evidenceRefs,
    },
  };
}

// A child adapter that exits non-zero or times out produced no trustworthy output: report a failure with a
// typed unknown, contribute no DATA objects, and never call it "ran_with_unknowns".
function failedDispatch(
  input: { adapterId: OrmAdapterId; outputRoot: string; planEntryId: string; evidenceRefs: string[] },
  tier: PythonOrmSubstrateTier,
  run: ReturnType<typeof spawnSync>,
  timedOut: boolean,
): RepoPythonOrmDispatchOutput {
  const stderrTail = String(run.stderr || "").split(/\r?\n/).filter(Boolean).slice(-20);
  const stdoutTail = String(run.stdout || "").split(/\r?\n/).filter(Boolean).slice(-20);
  const detail = timedOut ? "adapter timed out" : `adapter exited with status ${run.status}${run.error ? ` (${(run.error as Error).message})` : ""}`;
  const unknowns: RepoOrmUnknown[] = [{
    id: `unknown:repo-${input.adapterId}:adapter-failed`,
    kind: "PYTHON_ORM_ADAPTER_FAILED",
    source: input.adapterId,
    reason: `${input.adapterId} ${detail}; no DATA objects or rays were taken from it.`,
    evidenceRefs: [`${input.adapterId}:adapter-run`],
    status: "unknown",
    consequence: "This ORM's DATA objects and rays are unknown for this scan; this does not imply absence.",
  }];
  const summary = {
    schemaVersion: "akasha.repo_python_orm_dispatch_summary.v0" as const,
    adapterId: input.adapterId,
    dataObjects: 0,
    references: 0,
    acceptedDataRays: 0,
    unknowns: unknowns.length,
    substrateTier: tier,
    substrateBacked: false,
    requiredEvidenceTier: "scip_python" as const,
    adapterFailed: true,
  };
  const filePrefix = input.adapterId === "django-orm" ? "repo_django" : "repo_sqlalchemy";
  writeNdjson(path.join(input.outputRoot, `${filePrefix}_unknowns.ndjson`), unknowns);
  writeJson(path.join(input.outputRoot, `${filePrefix}_dispatch_summary.json`), { ...summary, adapterRunStatus: run.status, adapterTimedOut: timedOut, adapterStdoutTail: stdoutTail, adapterStderrTail: stderrTail });
  return {
    dataObjects: [],
    dataAttributes: [],
    references: [],
    rays: [],
    unknowns,
    summary,
    result: {
      id: `dispatch:${hash(input.planEntryId)}`,
      planEntryId: input.planEntryId,
      adapterId: input.adapterId,
      status: "failed_with_diagnostics",
      outputPath: repoRel(input.outputRoot),
      acceptedRayCount: 0,
      unknownCount: unknowns.length,
      diagnostics: [`${input.adapterId} ${detail}.`, `substrateTier=${tier}`, ...stderrTail.slice(-3)],
      limitations: ["A failed adapter run is not evidence of absence."],
      evidenceRefs: input.evidenceRefs,
    },
  };
}
