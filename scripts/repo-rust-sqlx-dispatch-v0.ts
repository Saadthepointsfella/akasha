import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { detectRustSqlxReferences, type RustSqlxReference } from "./rust-sqlx-detector-v0";
import type { AdapterDispatchResult } from "./repo-scan-artifacts-v0";
import { dataObjectLookupByQualifiedName } from "./raw-sql-parser-v0";

const CAVEAT = "Static Rust SQLx lexical evidence only. Not runtime proof, safe-edit proof, security verdict, or a complete dependency graph.";

type DataObject = {
  data_object_id: string;
  schema_name?: string;
  object_name: string;
  qualified_name?: string;
  object_kind: string;
  ray_eligible?: boolean;
  evidence_refs?: string[];
};

type RustSqlxRepoRay = {
  schema_version: "akasha.repo_rust_sqlx_data_ray.v0";
  ray_id: string;
  adapter_id: "rust-sqlx";
  source_reference_id: string;
  source_file_ref: string;
  sql_evidence_id: string;
  target_data_object_id: string;
  target_qualified_name: string;
  target_schema_name: string;
  target_object_name: string;
  target_object_kind: string;
  operation_kind: string;
  bridge_kind: string;
  evidence_tier: "lexical_sqlx_literal" | "lexical_sqlx_query_file";
  substrateBacked: false;
  runtime_access_claimed: false;
  data_lineage_claimed: false;
  security_verdict_claimed: false;
  complete_graph_claimed: false;
  evidence_refs: string[];
  provenance: Array<Record<string, unknown>>;
  claim_safety_note: string;
};

type RustSqlxUnknown = {
  id: string;
  kind: string;
  source: string;
  reason: string;
  evidenceRefs: string[];
  status: "unknown";
  consequence: string;
};

export type RustSqlxDispatchOutput = {
  result: AdapterDispatchResult;
  references: RustSqlxReference[];
  rays: RustSqlxRepoRay[];
  unknowns: RustSqlxUnknown[];
  summary: {
    schemaVersion: "akasha.repo_rust_sqlx_dispatch_summary.v0";
    references: number;
    acceptedDataRays: number;
    unknowns: number;
    dynamicUnknowns: number;
    unmatched: number;
    queryFileUnknowns: number;
    unsupportedUnknowns: number;
    substrateBacked: false;
  };
};

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function writeJson(fullPath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeNdjson(fullPath: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, rows.length ? `${rows.map((row) => JSON.stringify(row)).join("\n")}\n` : "", "utf8");
}

function unknownKind(ref: RustSqlxReference): string {
  if (ref.unknown_reason?.includes("dynamic") || ref.unknown_reason === "format_sql") return "dynamic_sqlx_sql";
  if (ref.unknown_reason?.startsWith("query_file")) return "query_file_unknown";
  if (ref.extracted_qualified_name) return "unmatched_sqlx_target";
  return "unsupported_sqlx_shape";
}

export function runRepoRustSqlxDispatch(input: {
  repoRoot: string;
  dataObjects: DataObject[];
  outputRoot: string;
  planEntryId: string;
  evidenceRefs: string[];
}): RustSqlxDispatchOutput {
  const byQualified = dataObjectLookupByQualifiedName(input.dataObjects);
  const references = detectRustSqlxReferences(input.repoRoot);
  const rays: RustSqlxRepoRay[] = [];
  const unknowns: RustSqlxUnknown[] = [];

  for (const ref of references) {
    const target = ref.extracted_qualified_name ? byQualified.get(ref.extracted_qualified_name) : undefined;
    if (ref.static_state === "static" && ref.extracted_qualified_name && target && target.ray_eligible !== false) {
      rays.push({
        schema_version: "akasha.repo_rust_sqlx_data_ray.v0",
        ray_id: `repo-rust-sqlx:ray:${hash(ref.reference_id)}`,
        adapter_id: "rust-sqlx",
        source_reference_id: ref.reference_id,
        source_file_ref: ref.source_file_ref,
        sql_evidence_id: ref.evidence_id,
        target_data_object_id: target.data_object_id,
        target_qualified_name: target.qualified_name,
        target_schema_name: target.schema_name || "public",
        target_object_name: target.object_name,
        target_object_kind: target.object_kind,
        operation_kind: ref.operation_kind,
        bridge_kind: ref.bridge_kind,
        evidence_tier: ref.sql_source_kind === "query_file" ? "lexical_sqlx_query_file" : "lexical_sqlx_literal",
        substrateBacked: false,
        runtime_access_claimed: false,
        data_lineage_claimed: false,
        security_verdict_claimed: false,
        complete_graph_claimed: false,
        evidence_refs: [...ref.evidence_refs, ...(target.evidence_refs || [])],
        provenance: [
          ...ref.provenance,
          {
            adapterId: "rust-sqlx",
            sourceReferenceId: ref.reference_id,
            targetDataObjectId: target.data_object_id,
            substrateBacked: false,
            caveat: CAVEAT,
          },
        ],
        claim_safety_note: CAVEAT,
      });
    } else {
      unknowns.push({
        id: `unknown:repo-rust-sqlx:${hash(ref.reference_id)}`,
        kind: unknownKind(ref),
        source: ref.source_file_ref,
        reason: ref.unknown_reason || "sqlx_target_not_accepted",
        evidenceRefs: ref.evidence_refs,
        status: "unknown",
        consequence: "This SQLx reference did not become an accepted DATA ray; this does not imply no DATA access.",
      });
    }
  }

  const summary = {
    schemaVersion: "akasha.repo_rust_sqlx_dispatch_summary.v0" as const,
    references: references.length,
    acceptedDataRays: rays.length,
    unknowns: unknowns.length,
    dynamicUnknowns: unknowns.filter((row) => row.kind === "dynamic_sqlx_sql").length,
    unmatched: unknowns.filter((row) => row.kind === "unmatched_sqlx_target").length,
    queryFileUnknowns: unknowns.filter((row) => row.kind === "query_file_unknown").length,
    unsupportedUnknowns: unknowns.filter((row) => row.kind === "unsupported_sqlx_shape").length,
    substrateBacked: false as const,
  };

  writeNdjson(path.join(input.outputRoot, "repo_rust_sqlx_references.ndjson"), references);
  writeNdjson(path.join(input.outputRoot, "repo_rust_sqlx_data_rays.ndjson"), rays);
  writeNdjson(path.join(input.outputRoot, "repo_rust_sqlx_unknowns.ndjson"), unknowns);
  writeJson(path.join(input.outputRoot, "repo_rust_sqlx_dispatch_summary.json"), summary);

  return {
    references,
    rays,
    unknowns,
    summary,
    result: {
      id: `dispatch:${hash(input.planEntryId)}`,
      planEntryId: input.planEntryId,
      adapterId: "rust-sqlx",
      status: rays.length > 0 ? "ran_successfully" : "ran_with_unknowns",
      outputPath: path.relative(process.cwd(), input.outputRoot).replace(/\\/g, "/"),
      acceptedRayCount: rays.length,
      unknownCount: unknowns.length,
      diagnostics: ["Rust SQLx lexical repo dispatch ran against discovered DATA inventory."],
      limitations: [CAVEAT, "Only static SQLx literals or safe query_file literals can become accepted DATA rays.", "substrateBacked=false unless a future Rust substrate provenance join is added."],
      evidenceRefs: input.evidenceRefs,
    },
  };
}

