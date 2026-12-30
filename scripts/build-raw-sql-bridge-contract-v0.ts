#!/usr/bin/env tsx

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { classifyDynamicSqlUnknown, operationBridgeKind, parseStaticSqlTarget, type RawSqlOperationKind } from "./raw-sql-parser-v0";

const ROOT = process.cwd();
const ADAPTER_ID = "raw-sql";
const CAVEAT = "Static SQL literal evidence only. Not runtime proof, safe-edit proof, security verdict, or a complete dependency graph. Dynamic SQL becomes unknown.";

type Json = Record<string, any>;

type Args = Record<string, string | boolean>;

type DataObject = {
  data_object_id?: string;
  schema_name?: string | null;
  object_name: string;
  qualified_name?: string;
  object_kind: string;
  ray_eligible?: boolean;
};

type RawSqlReference = {
  schema_version: "akasha.raw_sql_reference.v0";
  adapter_id: "raw-sql";
  reference_id: string;
  evidence_id: string;
  source_file_id: string;
  source_file_ref: string;
  language: "python" | "typescript";
  callsite_kind: string;
  sql_text_redacted: string | null;
  sql_literal_evidence_id: string | null;
  sql_static_state: "static_literal" | "dynamic" | "unsupported";
  operation_kind: RawSqlOperationKind;
  extracted_schema_name: string | null;
  extracted_object_name: string | null;
  extracted_qualified_name: string | null;
  sourceLocation: { startLine: number; endLine: number; startColumn: number; endColumn: number };
  confidence: "high" | "unknown";
  evidence_refs: string[];
  unknowns: string[];
  warnings: string[];
  claim_safety_note: string;
};

type BridgeRow = {
  schema_version: "akasha.raw_sql_bridge.v0";
  bridge_id: string;
  bridge_status: "accepted" | "unknown_dynamic_sql" | "unknown_unsupported_sql" | "unmatched_reference";
  bridge_kind: "raw_sql_reads_table" | "raw_sql_inserts_table" | "raw_sql_updates_table" | "raw_sql_deletes_table" | "unknown";
  evidence_tier: "accepted_static_sql_literal" | "unknown";
  confidence: "high" | "unknown";
  source_reference_id: string;
  source_file_id: string;
  source_file_ref: string;
  sql_literal_evidence_id: string | null;
  target_data_object_id: string | null;
  target_object_kind: string | null;
  target_qualified_name: string | null;
  target_schema_name: string | null;
  target_object_name: string | null;
  operation_kind: RawSqlReference["operation_kind"];
  ray_eligible: boolean;
  data_ray_emitted: boolean;
  runtime_access_claimed: false;
  data_lineage_claimed: false;
  properties: { raw_source_included: false; raw_sql_included: false; absolute_path_included: false };
  evidence_refs: string[];
  warnings: string[];
  unknowns: string[];
  claim_safety_note: string;
};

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

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function readJson<T>(fullPath: string): T {
  return JSON.parse(fs.readFileSync(fullPath, "utf8")) as T;
}

function writeJson(fullPath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeNdjson(fullPath: string, rows: Json[]): void {
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, rows.length ? `${rows.map((row) => JSON.stringify(row)).join("\n")}\n` : "", "utf8");
}

function listFiles(root: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (/\.(py|ts|js)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

function lineColumnAt(text: string, index: number): { line: number; column: number } {
  let line = 1;
  let column = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { line, column };
}

function unescapeStringLiteral(value: string): string {
  return value.replace(/\\(["'`\\])/g, "$1").replace(/\\n/g, "\n");
}

function safeSqlSnippet(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().slice(0, 120);
}

function makeReference(params: {
  repoRoot: string;
  fullPath: string;
  fileId: string;
  text: string;
  index: number;
  endIndex: number;
  language: "python" | "typescript";
  callsiteKind: string;
  sql: string | null;
  dynamic: boolean;
  reason?: string;
}): RawSqlReference {
  const fileRef = rel(params.fullPath).replace(rel(abs(params.repoRoot)).replace(/\\/g, "/"), "").replace(/^\/+/, "");
  const start = lineColumnAt(params.text, params.index);
  const end = lineColumnAt(params.text, params.endIndex);
  const parsed = params.sql && !params.dynamic ? parseStaticSqlTarget(params.sql) : null;
  const referenceId = `raw-sql:ref:${hash(`${fileRef}:${start.line}:${start.column}:${params.callsiteKind}:${params.sql || params.reason || "dynamic"}`)}`;
  const evidenceId = `raw-sql:evidence:${hash(referenceId)}`;
  return {
    schema_version: "akasha.raw_sql_reference.v0",
    adapter_id: ADAPTER_ID,
    reference_id: referenceId,
    evidence_id: evidenceId,
    source_file_id: params.fileId,
    source_file_ref: fileRef,
    language: params.language,
    callsite_kind: params.callsiteKind,
    sql_text_redacted: params.sql && !params.dynamic ? safeSqlSnippet(params.sql) : null,
    sql_literal_evidence_id: params.sql && !params.dynamic ? evidenceId : null,
    sql_static_state: params.dynamic ? "dynamic" : params.sql ? "static_literal" : "unsupported",
    operation_kind: parsed?.operation || "unknown",
    extracted_schema_name: parsed?.schemaName || null,
    extracted_object_name: parsed?.objectName || null,
    extracted_qualified_name: parsed?.qualifiedName || null,
    sourceLocation: { startLine: start.line, startColumn: start.column, endLine: end.line, endColumn: end.column },
    confidence: parsed ? "high" : "unknown",
    evidence_refs: [evidenceId],
    unknowns: parsed ? [] : [params.reason || (params.dynamic ? classifyDynamicSqlUnknown("dynamic") : classifyDynamicSqlUnknown("unsupported"))],
    warnings: [],
    claim_safety_note: CAVEAT,
  };
}

function extractPython(repoRoot: string, fullPath: string, fileId: string): RawSqlReference[] {
  const text = fs.readFileSync(fullPath, "utf8");
  const refs: RawSqlReference[] = [];
  const stringCall = /\b(?:cursor|conn|connection|session)\.execute\s*\(\s*(?:(text)\s*\(\s*)?(['"])((?:\\.|(?!\2)[\s\S])*?)\2\s*\)?/g;
  for (const match of text.matchAll(stringCall)) {
    const sql = unescapeStringLiteral(match[3] || "");
    refs.push(makeReference({ repoRoot, fullPath, fileId, text, index: match.index || 0, endIndex: (match.index || 0) + match[0].length, language: "python", callsiteKind: match[1] ? "session.execute(text(literal))" : "execute(literal)", sql, dynamic: false }));
  }
  const fStringCall = /\b(?:cursor|conn|connection|session)\.execute\s*\(\s*f(['"])((?:\\.|(?!\1)[\s\S])*?\{[\s\S]*?)\1\s*\)/g;
  for (const match of text.matchAll(fStringCall)) {
    refs.push(makeReference({ repoRoot, fullPath, fileId, text, index: match.index || 0, endIndex: (match.index || 0) + match[0].length, language: "python", callsiteKind: "execute(f-string)", sql: null, dynamic: true, reason: "dynamic_sql_identifier" }));
  }
  return refs;
}

function extractTs(repoRoot: string, fullPath: string, fileId: string): RawSqlReference[] {
  const text = fs.readFileSync(fullPath, "utf8");
  const refs: RawSqlReference[] = [];
  const queryCall = /\b(?:client|db)\.query\s*\(\s*(['"])((?:\\.|(?!\1)[\s\S])*?)\1\s*\)/g;
  for (const match of text.matchAll(queryCall)) {
    const sql = unescapeStringLiteral(match[2] || "");
    refs.push(makeReference({ repoRoot, fullPath, fileId, text, index: match.index || 0, endIndex: (match.index || 0) + match[0].length, language: "typescript", callsiteKind: "query(literal)", sql, dynamic: false }));
  }
  const dynamicQuery = /\b(?:client|db)\.query\s*\(\s*`(?:[^`]*\$\{[\s\S]*?[^`]*)`\s*\)/g;
  for (const match of text.matchAll(dynamicQuery)) {
    refs.push(makeReference({ repoRoot, fullPath, fileId, text, index: match.index || 0, endIndex: (match.index || 0) + match[0].length, language: "typescript", callsiteKind: "query(template-dynamic)", sql: null, dynamic: true, reason: "template_interpolation_affects_identifier" }));
  }
  const sqlTemplate = /\bsql`([^`$]*(?:\$\{[^}]+\}[^`]*)*)`/g;
  for (const match of text.matchAll(sqlTemplate)) {
    const raw = match[1] || "";
    const affectsIdentifier = /\b(?:from|into|update)\s+\$\{/i.test(raw);
    if (affectsIdentifier) {
      refs.push(makeReference({ repoRoot, fullPath, fileId, text, index: match.index || 0, endIndex: (match.index || 0) + match[0].length, language: "typescript", callsiteKind: "sql-template-dynamic-target", sql: null, dynamic: true, reason: "template_interpolation_affects_identifier" }));
    } else {
      const sql = raw.replace(/\$\{[^}]+\}/g, "?");
      refs.push(makeReference({ repoRoot, fullPath, fileId, text, index: match.index || 0, endIndex: (match.index || 0) + match[0].length, language: "typescript", callsiteKind: "sql-template-static-target", sql, dynamic: false }));
    }
  }
  return refs;
}

function loadDataObjects(repoRoot: string): DataObject[] {
  const rows = readJson<DataObject[]>(path.join(repoRoot, "akasha-data-objects.json"));
  return rows.map((row) => {
    const schema = row.schema_name || "public";
    const qualified = row.qualified_name || `${schema}.${row.object_name}`;
    return {
      ...row,
      schema_name: schema,
      qualified_name: qualified,
      data_object_id: row.data_object_id || `raw-sql:data:${hash(qualified)}`,
      ray_eligible: row.ray_eligible !== false,
    };
  });
}

function bridgeReferences(refs: RawSqlReference[], dataObjects: DataObject[]): BridgeRow[] {
  const byQualified = new Map(dataObjects.map((row) => [String(row.qualified_name).toLowerCase(), row]));
  return refs.map((ref) => {
    const target = ref.extracted_qualified_name ? byQualified.get(ref.extracted_qualified_name.toLowerCase()) : null;
    const accepted = ref.sql_static_state === "static_literal" && ref.confidence === "high" && target && target.ray_eligible !== false;
    const status: BridgeRow["bridge_status"] = accepted ? "accepted" : ref.sql_static_state === "dynamic" ? "unknown_dynamic_sql" : ref.extracted_qualified_name ? "unmatched_reference" : "unknown_unsupported_sql";
    return {
      schema_version: "akasha.raw_sql_bridge.v0",
      bridge_id: `raw-sql:bridge:${hash(ref.reference_id)}`,
      bridge_status: status,
      bridge_kind: accepted ? operationBridgeKind(ref.operation_kind) : "unknown",
      evidence_tier: accepted ? "accepted_static_sql_literal" : "unknown",
      confidence: accepted ? "high" : "unknown",
      source_reference_id: ref.reference_id,
      source_file_id: ref.source_file_id,
      source_file_ref: ref.source_file_ref,
      sql_literal_evidence_id: ref.sql_literal_evidence_id,
      target_data_object_id: accepted ? target!.data_object_id! : null,
      target_object_kind: accepted ? target!.object_kind : null,
      target_qualified_name: accepted ? target!.qualified_name! : ref.extracted_qualified_name,
      target_schema_name: accepted ? target!.schema_name || null : ref.extracted_schema_name,
      target_object_name: accepted ? target!.object_name : ref.extracted_object_name,
      operation_kind: accepted ? ref.operation_kind : "unknown",
      ray_eligible: Boolean(accepted),
      data_ray_emitted: Boolean(accepted),
      runtime_access_claimed: false,
      data_lineage_claimed: false,
      properties: { raw_source_included: false, raw_sql_included: false, absolute_path_included: false },
      evidence_refs: ref.evidence_refs,
      warnings: ref.warnings,
      unknowns: accepted ? [] : ref.unknowns.length ? ref.unknowns : ["raw_sql_target_not_accepted"],
      claim_safety_note: CAVEAT,
    };
  });
}

function writeFixtureRenderPack(outRoot: string, targetId: string, files: string[], repoRoot: string, dataObjects: DataObject[], bridges: BridgeRow[]): void {
  const render = path.join(outRoot, "render-pack/v1");
  const accepted = bridges.filter((row) => row.bridge_status === "accepted");
  const acceptedByTarget = new Map<string, number>();
  for (const bridge of accepted) acceptedByTarget.set(bridge.target_data_object_id!, (acceptedByTarget.get(bridge.target_data_object_id!) || 0) + 1);
  const fileTiles = files.map((fullPath, index) => {
    const fileRef = rel(fullPath).replace(rel(abs(repoRoot)).replace(/\\/g, "/"), "").replace(/^\/+/, "");
    return {
      render_kind: "file_tile",
      file_id: `raw-sql:file:${hash(fileRef)}`,
      repo_relative_path: fileRef,
      label: path.basename(fileRef),
      incoming_degree: 0,
      outgoing_degree: 0,
      importance_score: 1,
      layout: { q: index, r: -index, x: index, y: -index, z: 0, layout_role: "fixture" },
      visual_role_hint: "fixture",
      inventory_only: false,
      partial_extraction_warning: "Raw SQL fixture static evidence only.",
      claim_safety_note: "Shown on the map from accepted Raw SQL fixture rows. Not runtime proof.",
    };
  });
  const dataStars = dataObjects.map((row, index) => {
    const count = acceptedByTarget.get(row.data_object_id!) || 0;
    return {
      render_kind: "data_star",
      data_object_id: row.data_object_id,
      qualified_name: row.qualified_name,
      label: row.object_name,
      schema_name: row.schema_name || "public",
      object_kind: row.object_kind,
      ray_eligible: true,
      accepted_ray_count: count,
      has_accepted_bridge_evidence: count > 0,
      no_bridge_evidence: count === 0,
      dark_star_state: count > 0 ? "lit_accepted_bridge" : "dark_no_accepted_bridge",
      not_unused_proof: true,
      attribute_count: 0,
      layout: { q: index + 2, r: -index - 2, x: index + 2, y: -index - 2, z: 1, layout_role: "fixture_data" },
      claim_safety_note: "DATA object parsed from Raw SQL fixture inventory. Not runtime database proof.",
    };
  });
  const dataRays = accepted.map((bridge) => ({
    render_kind: "data_ray",
    ray_id: `raw-sql:ray:${hash(bridge.source_reference_id)}`,
    from_file_id: bridge.source_file_id,
    from_file_ref: bridge.source_file_ref,
    from_reference_id: bridge.source_reference_id,
    sql_literal_evidence_id: bridge.sql_literal_evidence_id,
    to_data_object_id: bridge.target_data_object_id,
    to_qualified_name: bridge.target_qualified_name,
    bridge_id: bridge.bridge_id,
    bridge_kind: bridge.bridge_kind,
    operation_kind: bridge.operation_kind,
    evidence_tier: "accepted_static_sql_literal",
    runtime_access_claimed: false,
    data_lineage_claimed: false,
    claim_safety_note: "Accepted static Raw SQL literal to DATA reference. Not runtime lineage, SQL execution proof, or safe-edit proof.",
    substrate_provenance: [
      {
        substrateRowId: bridge.source_reference_id,
        sqlLiteralEvidenceId: bridge.sql_literal_evidence_id,
        backingClassification: "raw_sql_static_literal",
      },
    ],
  }));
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
    target: { targetId, displayName: "Raw SQL fixture target", repositoryKind: "fixture", sourcePolicy: "fixture_adapter_only" },
    adapter: { adapterId: ADAPTER_ID, manifest: "../../../../adapters/raw-sql/akasha-adapter-manifest.v0.json", producerKind: "adapter_pipeline", rendererFrameworkAgnostic: true },
    claimSemantics: { requiredBanner: "PARTIAL EXTRACTION", canPresentAsCompleteGraph: false, staticEvidenceOnly: true, notRuntimeLineage: true, notSafeEditGraph: true, notSecurityVerdict: true },
    renderRows: {
      canonicalRenderPack: "raw_sql_fixture_canonical_render_pack.v1.json",
      fileTiles: "render_file_tiles.ndjson",
      moduleEdges: "render_module_edges.ndjson",
      dataObjects: "render_data_stars.ndjson",
      dataAttributes: "render_data_attributes.ndjson",
      dbInternalFunctions: "render_db_internal_functions.ndjson",
      dataRays: "render_data_rays.ndjson",
      coverageOverlay: "render_coverage_overlay.json",
      summary: "render_pack_summary.json",
    },
    countsExpected: { fileTiles: fileTiles.length, moduleEdges: 0, dataObjects: dataStars.length, dataAttributes: 0, dbInternalFunctions: 0, acceptedDataRays: dataRays.length },
  };
  writeNdjson(path.join(render, "render_file_tiles.ndjson"), fileTiles);
  writeNdjson(path.join(render, "render_module_edges.ndjson"), []);
  writeNdjson(path.join(render, "render_data_stars.ndjson"), dataStars);
  writeNdjson(path.join(render, "render_data_attributes.ndjson"), []);
  writeNdjson(path.join(render, "render_db_internal_functions.ndjson"), []);
  writeNdjson(path.join(render, "render_data_rays.ndjson"), dataRays);
  writeJson(path.join(render, "render_coverage_overlay.json"), { source_policy: "fixture_adapter_only", canPresentAsCompleteGraph: false, caveat: CAVEAT });
  writeJson(path.join(render, "render_pack_summary.json"), summary);
  writeJson(path.join(render, "raw_sql_fixture_canonical_render_pack.v1.json"), { schemaVersion: "akasha.render_pack.v1", requiredBanner: "PARTIAL EXTRACTION", canPresentAsCompleteGraph: false, renderRows: manifest.renderRows, forbiddenClaims: ["runtime lineage", "safe edit", "complete dependency graph", "security verdict"] });
  writeJson(path.join(render, "akasha-build-manifest.v0.json"), manifest);
}

function main(): void {
  const args = parseArgs();
  const repoRoot = abs(String(args.repo || "fixtures/raw-sql-basic"));
  const outRoot = abs(String(args.out || "topology/__raw_sql_fixture__"));
  const reportDir = abs(String(args["report-dir"] || "agent-context-readiness/raw-sql-bridge-contract-v0"));
  const targetId = String(args["target-id"] || "raw-sql-fixture");
  const files = listFiles(repoRoot);
  const refs = files.flatMap((fullPath) => {
    const fileRef = rel(fullPath).replace(rel(repoRoot), "").replace(/^\/+/, "");
    const fileId = `raw-sql:file:${hash(fileRef)}`;
    if (fullPath.endsWith(".py")) return extractPython(repoRoot, fullPath, fileId);
    return extractTs(repoRoot, fullPath, fileId);
  });
  const dataObjects = loadDataObjects(repoRoot);
  const bridges = bridgeReferences(refs, dataObjects);
  const accepted = bridges.filter((row) => row.bridge_status === "accepted");
  const unknowns = bridges.filter((row) => row.bridge_status !== "accepted");
  const adapterOut = path.join(outRoot, "raw-sql/v0");
  const counts = {
    references: refs.length,
    acceptedDataRays: accepted.length,
    unknowns: unknowns.length,
    dynamicUnknowns: bridges.filter((row) => row.bridge_status === "unknown_dynamic_sql").length,
    unsupportedUnknowns: bridges.filter((row) => row.bridge_status === "unknown_unsupported_sql").length,
    unmatched: bridges.filter((row) => row.bridge_status === "unmatched_reference").length,
    dynamicAccepted: accepted.filter((row) => row.unknowns.includes("dynamic_sql_identifier") || row.unknowns.includes("template_interpolation_affects_identifier")).length,
  };
  writeNdjson(path.join(adapterOut, "raw_sql_references.ndjson"), refs);
  writeNdjson(path.join(adapterOut, "raw_sql_bridge.ndjson"), bridges);
  writeNdjson(path.join(adapterOut, "raw_sql_unknowns.ndjson"), unknowns);
  writeJson(path.join(adapterOut, "raw_sql_bridge_summary.json"), { schemaVersion: "akasha.raw_sql_bridge_summary.v0", adapterId: ADAPTER_ID, counts, supportedSqlSubset: ["SELECT FROM", "INSERT INTO", "UPDATE", "DELETE FROM", "schema.table", "simple quoted identifiers"], scopedGaps: ["dynamic SQL", "ambiguous joins", "ambiguous CTEs", "stored procedures", "vendor-specific SQL"], claimSemantics: { notRuntimeLineage: true, notSafeEditGraph: true, notSecurityVerdict: true, canPresentAsCompleteGraph: false } });
  writeFixtureRenderPack(outRoot, targetId, files, repoRoot, dataObjects, bridges);
  writeJson(path.join(reportDir, "raw-sql-fixture-report.json"), { verdict: "RAW_SQL_FIXTURE_BUILD_READY", repo: rel(repoRoot), outRoot: rel(outRoot), counts });
  console.log(JSON.stringify({ verdict: "RAW_SQL_BRIDGE_BUILD_READY", adapterId: ADAPTER_ID, counts }, null, 2));
}

main();
