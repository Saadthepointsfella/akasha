#!/usr/bin/env tsx

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { detectSupabaseReferencesInSource } from "./supabase-postgres-detector-v0";

const ROOT = process.cwd();

type DataObject = {
  data_object_id?: string;
  object_kind: string;
  object_name: string;
  schema_name?: string | null;
  qualified_name?: string;
  definition_status?: string;
  evidence_tier?: string;
  evidence_refs?: string[];
  star_class?: string;
  ray_eligible?: boolean;
  bridge_match_eligible?: boolean;
  db_internal?: boolean;
};

type CodeDataReference = {
  schema_version: string;
  detector_version?: string;
  reference_id: string;
  reference_kind: string;
  reference_status: string;
  evidence_tier: "candidate_static" | "unknown";
  confidence: "high" | "medium" | "low" | "unknown";
  source_file_id: string | null;
  source_file_ref: string;
  source_symbol_id?: string | null;
  callee_name: string;
  literal_value_safe: string | null;
  schema_name: string | null;
  object_name: string | null;
  range: { start_line: number | null; end_line: number | null };
  runtime_context?: "production" | "test_only" | "script" | "unknown";
  reference_origin?: string;
  default_bridge_eligible?: boolean;
  default_render_ray_eligible?: boolean;
  detector_reason_code?: string;
  bridge_status?: string;
  evidence_refs: string[];
  warnings: string[];
  unknowns: string[];
};

type BridgeRow = {
  schema_version: "akasha.code_data_bridge.v1.2";
  bridge_id: string;
  bridge_status: "accepted" | "candidate_ambiguous" | "unmatched_reference" | "unsupported_reference" | "skipped_dynamic" | "test_only_excluded";
  bridge_kind: "code_reads_table_or_view" | "code_invokes_rpc_function" | "code_references_storage_bucket" | "unknown";
  evidence_tier: "accepted_static_parse" | "candidate_static" | "unknown";
  confidence: "high" | "medium" | "low" | "unknown";
  source_reference_id: string;
  source_file_id: string | null;
  source_file_ref: string;
  source_symbol_id: string | null;
  target_data_object_id: string | null;
  target_object_kind: "table" | "view" | "function" | "storage_bucket" | "unknown" | null;
  target_qualified_name: string | null;
  target_schema_name: string | null;
  target_object_name: string | null;
  match_basis: string;
  ray_eligible: boolean;
  data_ray_emitted: boolean;
  runtime_access_claimed: false;
  data_lineage_claimed: false;
  properties: { raw_source_included: false; raw_sql_included: false; absolute_path_included: false };
  evidence_refs: string[];
  warnings: string[];
  unknowns: string[];
};

type Args = Record<string, string | boolean>;

function parseArgs(): Args {
  const out: Args = {};
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg?.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = args[i + 1];
    if (!next || next.startsWith("--")) out[key] = true;
    else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

function abs(input: string): string {
  return path.isAbsolute(input) ? input : path.join(ROOT, input);
}

function rel(input: string): string {
  return path.relative(ROOT, input).replace(/\\/g, "/");
}

function normalizeRef(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\/+/, "");
}

function normalizeName(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/^"+|"+$/g, "").toLowerCase();
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(abs(file), "utf8")) as T;
}

function readNdjson<T>(file: string): T[] {
  const text = fs.readFileSync(abs(file), "utf8");
  return text.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as T);
}

function writeJson(file: string, value: unknown): void {
  const full = abs(file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeNdjson(file: string, rows: readonly unknown[]): void {
  const full = abs(file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""), "utf8");
}

function walkCodeFiles(repoRoot: string): string[] {
  const out: string[] = [];
  function walk(dir: string): void {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const repoRel = normalizeRef(path.relative(repoRoot, full));
      if (/(^|\/)(node_modules|dist|build|\.next|coverage|topology|\.git)(\/|$)/.test(repoRel)) continue;
      if (entry.isDirectory()) walk(full);
      else if (/\.(tsx?|jsx?|mjs|cjs)$/i.test(entry.name)) out.push(full);
    }
  }
  walk(repoRoot);
  return out.sort((a, b) => normalizeRef(path.relative(repoRoot, a)).localeCompare(normalizeRef(path.relative(repoRoot, b))));
}

function sourceFileId(adapterId: string, ref: string): string {
  return `${adapterId}:file:${hash(ref)}`;
}

function runtimeContextFor(ref: string): CodeDataReference["runtime_context"] {
  if (/(\.test|\.spec)\.[cm]?[tj]sx?$|\/testUtils\//.test(ref)) return "test_only";
  if (ref.startsWith("scripts/")) return "script";
  return "production";
}

function detectReferences(text: string, fileRef: string, fileId: string | null, adapterId: string): CodeDataReference[] {
  return detectSupabaseReferencesInSource({ text, fileRef, fileId, adapterId }).map((ref) => ({
    schema_version: "akasha.code_data_reference.v1.1",
    detector_version: "akasha.supabase_postgres_adapter.v0",
    reference_id: ref.reference_id,
    reference_kind: ref.reference_kind,
    reference_status: ref.reference_status,
    evidence_tier: ref.evidence_tier,
    confidence: ref.confidence,
    source_file_id: fileId,
    source_file_ref: fileRef,
    source_symbol_id: null,
    callee_name: ref.callee_name,
    literal_value_safe: ref.literal_value_safe,
    schema_name: ref.schema_name,
    object_name: ref.object_name,
    range: ref.range,
    runtime_context: runtimeContextFor(fileRef),
    reference_origin: ref.reference_origin,
    default_bridge_eligible: ref.default_bridge_eligible && runtimeContextFor(fileRef) !== "test_only",
    default_render_ray_eligible: ref.default_render_ray_eligible && runtimeContextFor(fileRef) !== "test_only",
    detector_reason_code: ref.detector_reason_code,
    bridge_status: "not_bridged",
    evidence_refs: [`${adapterId}:file:${fileId ?? "unmapped"}`, `${adapterId}:code_data_reference:${fileRef}:${ref.range.start_line}`],
    warnings: ref.warnings,
    unknowns: ref.unknowns,
  }));
}

function loadReferences(args: Args, adapterId: string): { references: CodeDataReference[]; files: Array<{ file_id: string; repo_relative_path: string }>; mode: string } {
  if (typeof args.references === "string") {
    return { references: readNdjson<CodeDataReference>(args.references), files: [], mode: "normalized_reference_rows" };
  }
  const repoRoot = abs(typeof args.repo === "string" ? args.repo : "fixtures/supabase-basic");
  const files = walkCodeFiles(repoRoot).map((full) => {
    const ref = normalizeRef(path.relative(repoRoot, full));
    return { file_id: sourceFileId(adapterId, ref), repo_relative_path: ref, full };
  });
  const references = files.flatMap((file) => detectReferences(fs.readFileSync(file.full, "utf8"), file.repo_relative_path, file.file_id, adapterId));
  return { references, files: files.map(({ file_id, repo_relative_path }) => ({ file_id, repo_relative_path })), mode: "repo_source_scan" };
}

function dataObjectId(adapterId: string, object: DataObject): string {
  return object.data_object_id ?? `${adapterId}:data:${hash([object.object_kind, object.schema_name ?? "public", object.object_name].join("|"))}`;
}

function qualifiedName(object: DataObject): string {
  return object.qualified_name ?? `${object.schema_name ?? "public"}.${object.object_name}`;
}

function canonicalObjects(objects: DataObject[], adapterId: string): DataObject[] {
  return objects.map((object) => ({
    ...object,
    data_object_id: dataObjectId(adapterId, object),
    schema_name: object.schema_name ?? "public",
    qualified_name: qualifiedName(object),
    definition_status: object.definition_status ?? "accepted",
    evidence_tier: object.evidence_tier ?? "accepted_static_parse",
    evidence_refs: object.evidence_refs ?? [`${adapterId}:data_object:${qualifiedName(object)}`],
    star_class: object.star_class ?? (["table", "view", "function"].includes(object.object_kind) ? "ray_eligible_primary" : "table_attribute"),
    ray_eligible: object.ray_eligible ?? ["table", "view", "function"].includes(object.object_kind),
    bridge_match_eligible: object.bridge_match_eligible ?? ["table", "view", "function"].includes(object.object_kind),
  }));
}

function targetKey(object: DataObject): string {
  return [object.object_kind, normalizeName(object.schema_name), normalizeName(object.object_name)].join("|");
}

function chooseCanonical(objects: DataObject[]): DataObject {
  return [...objects].sort((a, b) =>
    normalizeRef(String((a as any).source_file_ref ?? "")).localeCompare(normalizeRef(String((b as any).source_file_ref ?? ""))) ||
    String(a.data_object_id).localeCompare(String(b.data_object_id))
  )[0] ?? objects[0]!;
}

function canonicalBridgeTargets(objects: DataObject[]): DataObject[] {
  const groups = new Map<string, DataObject[]>();
  for (const object of objects) {
    const eligible =
      object.bridge_match_eligible &&
      object.ray_eligible &&
      object.star_class === "ray_eligible_primary" &&
      object.definition_status === "accepted" &&
      object.evidence_tier === "accepted_static_parse" &&
      object.db_internal !== true;
    if (!eligible) continue;
    const key = targetKey(object);
    const list = groups.get(key) ?? [];
    list.push(object);
    groups.set(key, list);
  }
  return [...groups.values()].map(chooseCanonical);
}

function loadDataObjects(args: Args, adapterId: string): DataObject[] {
  const file = typeof args["data-objects"] === "string"
    ? args["data-objects"]
    : typeof args.repo === "string"
      ? path.join(args.repo, "akasha-data-objects.json")
      : path.join("fixtures/supabase-basic", "akasha-data-objects.json");
  if (!file) throw new Error("--data-objects is required when --references is used.");
  const full = abs(file);
  const rows = file.endsWith(".ndjson") ? readNdjson<DataObject>(file) : readJson<DataObject[]>(file);
  return canonicalObjects(rows, adapterId);
}

function bridgeKind(ref: CodeDataReference): BridgeRow["bridge_kind"] {
  if (ref.reference_kind.includes("rpc")) return "code_invokes_rpc_function";
  if (ref.reference_kind === "storage_bucket_reference") return "code_references_storage_bucket";
  if (ref.reference_kind.includes("table") || ref.reference_kind.includes("view")) return "code_reads_table_or_view";
  return "unknown";
}

function bridgeReferences(references: CodeDataReference[], dataObjects: DataObject[]): BridgeRow[] {
  const tables = new Map<string, DataObject[]>();
  const functions = new Map<string, DataObject[]>();
  for (const object of canonicalBridgeTargets(dataObjects)) {
    const map = object.object_kind === "function" ? functions : tables;
    for (const key of new Set([normalizeName(object.object_name), normalizeName(object.qualified_name)])) {
      const list = map.get(key) ?? [];
      list.push(object);
      map.set(key, list);
    }
  }
  return references.map((ref) => {
    let status: BridgeRow["bridge_status"] = "unsupported_reference";
    let target: DataObject | null = null;
    let basis = "unsupported";
    const unknowns = [...(ref.unknowns ?? [])];
    const warnings = [...(ref.warnings ?? [])];
    if (ref.reference_status === "dynamic_unknown") {
      status = "skipped_dynamic";
      basis = "dynamic";
    } else if (ref.runtime_context === "test_only") {
      status = "test_only_excluded";
      basis = "test_only";
    } else if (ref.reference_kind === "storage_bucket_reference") {
      status = "unsupported_reference";
      basis = "unsupported";
      unknowns.push("storage_bucket_data_object_not_available");
      warnings.push("Storage bucket DATA objects are not available in this adapter output.");
    } else if (ref.default_bridge_eligible === false) {
      status = "unsupported_reference";
      basis = "unsupported";
    } else {
      const name = normalizeName(ref.object_name ?? ref.literal_value_safe);
      const map = ref.reference_kind.includes("rpc") ? functions : tables;
      let candidates = map.get(name) ?? [];
      if (ref.schema_name) candidates = candidates.filter((candidate) => normalizeName(candidate.schema_name) === normalizeName(ref.schema_name));
      if (!ref.schema_name && candidates.length > 1) {
        const publicCandidates = candidates.filter((candidate) => normalizeName(candidate.schema_name) === "public");
        if (publicCandidates.length === 1) candidates = publicCandidates;
      }
      if (candidates.length === 1) {
        status = "accepted";
        target = candidates[0] ?? null;
        basis = ref.schema_name ? "schema_qualified_exact" : "exact_literal_to_accepted_data_object";
      } else if (candidates.length > 1) {
        status = "candidate_ambiguous";
        basis = "ambiguous_exact";
        unknowns.push("ambiguous_data_object_match");
      } else {
        status = "unmatched_reference";
        basis = "unmatched";
        unknowns.push("no_accepted_data_object_match");
      }
    }
    const accepted = status === "accepted" && target !== null;
    return {
      schema_version: "akasha.code_data_bridge.v1.2",
      bridge_id: `code_data_bridge_${hash(`${ref.reference_id}|${target?.data_object_id ?? "none"}|${status}|${basis}`)}`,
      bridge_status: status,
      bridge_kind: bridgeKind(ref),
      evidence_tier: accepted ? "accepted_static_parse" : status === "skipped_dynamic" ? "unknown" : "candidate_static",
      confidence: accepted ? "high" : status === "skipped_dynamic" ? "unknown" : "medium",
      source_reference_id: ref.reference_id,
      source_file_id: ref.source_file_id,
      source_file_ref: normalizeRef(ref.source_file_ref),
      source_symbol_id: ref.source_symbol_id ?? null,
      target_data_object_id: target?.data_object_id ?? null,
      target_object_kind: target ? (target.object_kind as BridgeRow["target_object_kind"]) : null,
      target_qualified_name: target ? qualifiedName(target) : null,
      target_schema_name: target?.schema_name ?? null,
      target_object_name: target?.object_name ?? null,
      match_basis: basis,
      ray_eligible: accepted,
      data_ray_emitted: accepted,
      runtime_access_claimed: false,
      data_lineage_claimed: false,
      properties: { raw_source_included: false, raw_sql_included: false, absolute_path_included: false },
      evidence_refs: [...(ref.evidence_refs ?? []), ...(target?.evidence_refs ?? []), `supabase_postgres_adapter_v0:${ref.reference_id}`],
      warnings,
      unknowns,
    };
  });
}

function renderRay(bridge: BridgeRow): any {
  return {
    render_kind: "data_ray",
    ray_id: `data_ray_${hash(bridge.bridge_id)}`,
    from_file_id: bridge.source_file_id,
    from_file_ref: bridge.source_file_ref,
    from_reference_id: bridge.source_reference_id,
    to_data_object_id: bridge.target_data_object_id,
    to_qualified_name: bridge.target_qualified_name,
    bridge_id: bridge.bridge_id,
    bridge_kind: bridge.bridge_kind,
    evidence_tier: bridge.evidence_tier,
    runtime_access_claimed: false,
    data_lineage_claimed: false,
    claim_safety_note: "Accepted static Supabase/PostgREST code to DATA reference. Not runtime lineage or safe-edit proof.",
  };
}

function writeFixtureRenderPack(outRoot: string, adapterId: string, targetId: string, files: Array<{ file_id: string; repo_relative_path: string }>, dataObjects: DataObject[], bridges: BridgeRow[]): void {
  const render = path.join(outRoot, "render-pack/v1");
  const accepted = bridges.filter((row) => row.bridge_status === "accepted" && row.target_data_object_id);
  const raysByObject = new Map<string, number>();
  for (const row of accepted) raysByObject.set(row.target_data_object_id!, (raysByObject.get(row.target_data_object_id!) ?? 0) + 1);
  const fileTiles = files.map((file, index) => ({
    render_kind: "file_tile",
    file_id: file.file_id,
    repo_relative_path: file.repo_relative_path,
    label: path.basename(file.repo_relative_path),
    incoming_degree: 0,
    outgoing_degree: 0,
    importance_score: 1,
    layout: { q: index, r: index % 2 === 0 ? 0 : -1, x: index, y: index % 2 === 0 ? 0 : -1, z: 0, layout_role: "fixture" },
    visual_role_hint: "fixture",
    inventory_only: false,
    partial_extraction_warning: "Supabase/PostgREST fixture static evidence only.",
    claim_safety_note: "Shown on the map from accepted Supabase/PostgREST fixture rows. Not runtime proof.",
  }));
  const dataStars = dataObjects.filter((object) => object.star_class === "ray_eligible_primary" && object.ray_eligible).map((object) => {
    const count = raysByObject.get(object.data_object_id!) ?? 0;
    return {
      render_kind: "data_star",
      data_object_id: object.data_object_id,
      qualified_name: qualifiedName(object),
      label: object.object_name,
      schema_name: object.schema_name ?? "public",
      object_kind: object.object_kind,
      ray_eligible: true,
      accepted_ray_count: count,
      has_accepted_bridge_evidence: count > 0,
      no_bridge_evidence: count === 0,
      dark_star_state: count > 0 ? "lit_accepted_bridge" : "dark_no_accepted_bridge",
      not_unused_proof: true,
      attribute_count: 0,
      claim_safety_note: "DATA object parsed from adapter fixture inventory. Not runtime database proof.",
    };
  });
  const dataRays = accepted.map(renderRay);
  const summary = {
    file_tile_count: fileTiles.length,
    module_edge_count: 0,
    data_star_count: dataStars.length,
    data_attribute_count: 0,
    db_internal_function_count: 0,
    data_ray_count: dataRays.length,
    requiredBanner: "PARTIAL EXTRACTION",
    canPresentAsCompleteGraph: false,
  };
  const manifest = {
    schemaVersion: "akasha.build_manifest.v0",
    target: { targetId, displayName: "Supabase/PostgREST fixture target", repositoryKind: "fixture", sourcePolicy: "fixture_adapter_only" },
    adapter: { adapterId, manifest: "../../../../adapters/supabase-postgres/akasha-adapter-manifest.v0.json", rendererFrameworkAgnostic: true },
    claimSemantics: { requiredBanner: "PARTIAL EXTRACTION", canPresentAsCompleteGraph: false, staticEvidenceOnly: true, notRuntimeLineage: true, notSafeEditGraph: true, notSecurityVerdict: true },
    renderRows: { canonicalRenderPack: "supabase_fixture_canonical_render_pack.v1.json", fileTiles: "render_file_tiles.ndjson", moduleEdges: "render_module_edges.ndjson", dataObjects: "render_data_stars.ndjson", dataAttributes: "render_data_attributes.ndjson", dbInternalFunctions: "render_db_internal_functions.ndjson", dataRays: "render_data_rays.ndjson", coverageOverlay: "render_coverage_overlay.json", summary: "render_pack_summary.json" },
    countsExpected: { fileTiles: fileTiles.length, moduleEdges: 0, dataObjects: dataStars.length, dataAttributes: 0, dbInternalFunctions: 0, acceptedDataRays: dataRays.length },
  };
  writeNdjson(path.join(render, "render_file_tiles.ndjson"), fileTiles);
  writeNdjson(path.join(render, "render_module_edges.ndjson"), []);
  writeNdjson(path.join(render, "render_data_stars.ndjson"), dataStars);
  writeNdjson(path.join(render, "render_data_attributes.ndjson"), []);
  writeNdjson(path.join(render, "render_db_internal_functions.ndjson"), []);
  writeNdjson(path.join(render, "render_data_rays.ndjson"), dataRays);
  writeJson(path.join(render, "render_coverage_overlay.json"), { source_policy: "fixture_adapter_only", canPresentAsCompleteGraph: false });
  writeJson(path.join(render, "render_pack_summary.json"), summary);
  writeJson(path.join(render, "supabase_fixture_canonical_render_pack.v1.json"), { schemaVersion: "akasha.render_pack.v1", requiredBanner: "PARTIAL EXTRACTION", canPresentAsCompleteGraph: false, renderRows: manifest.renderRows, forbiddenClaims: ["runtime lineage", "safe edit", "complete dependency graph", "security verdict"] });
  writeJson(path.join(render, "akasha-build-manifest.v0.json"), manifest);
}

function main(): void {
  const args = parseArgs();
  const adapterId = String(args["adapter-id"] || "supabase-postgres");
  const outRoot = String(args.out || "topology/__supabase_fixture__");
  const targetId = String(args["target-id"] || "supabase-fixture");
  const reportDir = String(args["report-dir"] || "agent-context-readiness/supabase-postgres-adapter-generalization-v0");
  const loaded = loadReferences(args, adapterId);
  const dataObjects = loadDataObjects(args, adapterId);
  const bridges = bridgeReferences(loaded.references, dataObjects);
  const accepted = bridges.filter((row) => row.bridge_status === "accepted");
  const counts = {
    references: loaded.references.length,
    acceptedDataRays: accepted.length,
    skippedDynamic: bridges.filter((row) => row.bridge_status === "skipped_dynamic").length,
    unsupportedStorage: bridges.filter((row) => row.bridge_kind === "code_references_storage_bucket" && row.bridge_status !== "accepted").length,
    unmatched: bridges.filter((row) => row.bridge_status === "unmatched_reference").length,
    ambiguous: bridges.filter((row) => row.bridge_status === "candidate_ambiguous").length,
  };
  const adapterOut = path.join(outRoot, "supabase-postgres/v0");
  writeNdjson(path.join(adapterOut, "code_data_reference.ndjson"), loaded.references);
  writeNdjson(path.join(adapterOut, "code_data_bridge.ndjson"), bridges);
  writeJson(path.join(adapterOut, "code_data_bridge_summary.json"), {
    schemaVersion: "akasha.supabase_postgres_adapter_summary.v0",
    adapterId,
    inputMode: loaded.mode,
    generatedFromHardcodedPrivatePaths: false,
    supportedPatterns: ["supabase.from(literal)", "supabase.schema(literal).from(literal)", "supabase.rpc(literal)", "supabase.storage.from(literal) detection"],
    scopedGaps: [".table() target inference", "generic .select() target inference", "Python supabase-py", "raw SQL parsing", "storage buckets as accepted DATA objects unless inventory provides them"],
    counts,
    claimSemantics: { notRuntimeLineage: true, notSafeEditGraph: true, notSecurityVerdict: true, canPresentAsCompleteGraph: false },
  });
  if (loaded.files.length > 0) writeFixtureRenderPack(outRoot, adapterId, targetId, loaded.files, dataObjects, bridges);
  writeJson(path.join(reportDir, "generalized-supabase-adapter-report.json"), {
    verdict: "SUPABASE_POSTGRES_ADAPTER_RUN_READY",
    adapterId,
    inputMode: loaded.mode,
    outRoot: rel(abs(outRoot)),
    adapterOutput: rel(abs(adapterOut)),
    generatedFromHardcodedPrivatePaths: false,
    consumesNormalizedCodeDataReferenceRows: loaded.mode === "normalized_reference_rows",
    supportsTsJsOnly: true,
    pythonSupabasePySupport: "missing",
    counts,
  });
  console.log(JSON.stringify({ verdict: "SUPABASE_POSTGRES_ADAPTER_RUN_READY", adapterId, inputMode: loaded.mode, counts }, null, 2));
}

main();
