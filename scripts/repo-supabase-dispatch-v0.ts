import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { classifySupabaseCall, detectSupabaseReferencesInSource, normalizeSupabaseTarget } from "./supabase-postgres-detector-v0";
import type { AdapterDispatchResult } from "./repo-scan-artifacts-v0";
import type { SupabaseDetectedReference } from "./supabase-postgres-detector-v0";
import { walkRepoFiles } from "./lib/repo-file-walk-v0";

const CAVEAT = "Static Supabase/PostgREST evidence only. Not runtime proof, safe-edit proof, security verdict, or a complete dependency graph.";

type DataObject = {
  data_object_id: string;
  schema_name?: string;
  object_name: string;
  qualified_name?: string;
  object_kind: string;
  ray_eligible?: boolean;
  evidence_refs?: string[];
};

type RepoSupabaseReference = {
  schema_version: "akasha.repo_supabase_reference.v0";
  reference_id: string;
  evidence_id: string;
  source_file_ref: string;
  reference_kind: string;
  callee_name: string;
  operation_kind: SupabaseDetectedReference["operation_kind"];
  literal_value_safe: string | null;
  schema_name: string | null;
  object_name: string | null;
  receiver_name: string | null;
  receiver_evidence: SupabaseDetectedReference["receiver_evidence"];
  sourceLocation: { startLine: number | null; endLine: number | null };
  evidence_refs: string[];
  unknowns: string[];
  claim_safety_note: string;
};

type RepoSupabaseRay = {
  schema_version: "akasha.repo_supabase_data_ray.v0";
  ray_id: string;
  source_reference_id: string;
  source_file_ref: string;
  target_data_object_id: string;
  target_qualified_name: string;
  target_schema_name: string;
  target_object_name: string;
  target_object_kind: string;
  bridge_kind: "code_reads_table_or_view";
  operation_kind: SupabaseDetectedReference["operation_kind"];
  evidence_tier: "accepted_static_parse";
  // App-call-site grain: this is application code (TS/JS) accessing a table at file:line,
  // DISTINCT from the schema-declaration grain carried by migration-DDL rays on the same
  // DATA object. Two grains of evidence on one table; never blurred.
  evidence_grain: "app_call_site";
  access_layer: "application";
  runtime_access_claimed: false;
  data_lineage_claimed: false;
  security_verdict_claimed: false;
  evidence_refs: string[];
  claim_safety_note: string;
};

// RPC grain honesty: `.rpc('fn')` resolves to the FUNCTION identity (provable, literal),
// NOT to a table. v0 records "application code calls db function fn" — it does NOT claim the
// function reads/writes any table. The function->table edge (reading the SQL function body)
// is a SEPARATE, unbuilt step. Kept in its own artifact so it can never be folded into the
// table render-ray set and over-claim table access.
type RepoSupabaseRpcRay = {
  schema_version: "akasha.repo_supabase_rpc_ray.v0";
  ray_id: string;
  source_reference_id: string;
  source_file_ref: string;
  target_kind: "db_function";
  target_function_name: string;
  bridge_kind: "code_calls_db_function";
  grain: "rpc_function_call";
  operation_kind: "invoke";
  evidence_tier: "accepted_static_rpc_literal";
  function_to_table_edge_resolved: false;
  table_access_claimed: false;
  runtime_access_claimed: false;
  data_lineage_claimed: false;
  security_verdict_claimed: false;
  evidence_refs: string[];
  claim_safety_note: string;
};

type RepoSupabaseUnknown = {
  id: string;
  kind: string;
  source: string;
  reason: string;
  evidenceRefs: string[];
  status: "unknown";
  consequence: string;
};

export type RepoSupabaseDispatchOutput = {
  result: AdapterDispatchResult;
  references: RepoSupabaseReference[];
  rays: RepoSupabaseRay[];
  rpcRays: RepoSupabaseRpcRay[];
  unknowns: RepoSupabaseUnknown[];
  summary: {
    schemaVersion: "akasha.repo_supabase_dispatch_summary.v0";
    references: number;
    acceptedDataRays: number;
    acceptedRpcRays: number;
    unknowns: number;
    dynamicUnknowns: number;
    unmatched: number;
    storageUnsupported: number;
    rpcUnsupported: number;
  };
};

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function repoRel(repoRoot: string, fullPath: string): string {
  return path.relative(repoRoot, fullPath).replace(/\\/g, "/");
}

function walkCodeFiles(repoRoot: string): string[] {
  return walkRepoFiles(repoRoot, (name) => /\.(tsx?|jsx?|mjs|cjs)$/i.test(name));
}

function writeJson(fullPath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeNdjson(fullPath: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, rows.length ? `${rows.map((row) => JSON.stringify(row)).join("\n")}\n` : "", "utf8");
}

function dataObjectKey(object: DataObject): string {
  const schema = normalizeSupabaseTarget(object.schema_name || "public");
  return `${schema}.${normalizeSupabaseTarget(object.object_name)}`;
}

function referenceKey(ref: RepoSupabaseReference): string | null {
  if (!ref.literal_value_safe) return null;
  const schema = normalizeSupabaseTarget(ref.schema_name || "public");
  return `${schema}.${normalizeSupabaseTarget(ref.literal_value_safe)}`;
}

export function runRepoSupabaseDispatch(input: {
  repoRoot: string;
  dataObjects: DataObject[];
  outputRoot: string;
  planEntryId: string;
  evidenceRefs: string[];
}): RepoSupabaseDispatchOutput {
  const tableObjects = input.dataObjects.filter((row) => row.object_kind === "table" && row.ray_eligible !== false);
  const byQualified = new Map(tableObjects.map((row) => [dataObjectKey(row), { ...row, schema_name: row.schema_name || "public", qualified_name: row.qualified_name || dataObjectKey(row) }]));
  const references: RepoSupabaseReference[] = [];
  const rays: RepoSupabaseRay[] = [];
  const rpcRays: RepoSupabaseRpcRay[] = [];
  const unknowns: RepoSupabaseUnknown[] = [];

  for (const fullPath of walkCodeFiles(input.repoRoot)) {
    const fileRef = repoRel(input.repoRoot, fullPath);
    const text = fs.readFileSync(fullPath, "utf8");
    const detected = detectSupabaseReferencesInSource({ text, fileRef, fileId: `repo-supabase:file:${hash(fileRef)}`, adapterId: "supabase-postgres" });
    for (const ref of detected) {
      const evidenceId = `repo-supabase:evidence:${hash(ref.reference_id)}`;
      const reference: RepoSupabaseReference = {
        schema_version: "akasha.repo_supabase_reference.v0",
        reference_id: ref.reference_id,
        evidence_id: evidenceId,
        source_file_ref: fileRef,
        reference_kind: ref.reference_kind,
        callee_name: ref.callee_name,
        operation_kind: ref.operation_kind,
        literal_value_safe: ref.literal_value_safe,
        schema_name: ref.schema_name,
        object_name: ref.object_name,
        receiver_name: ref.receiver_name,
        receiver_evidence: ref.receiver_evidence,
        sourceLocation: { startLine: ref.range.start_line, endLine: ref.range.end_line },
        evidence_refs: [evidenceId],
        unknowns: [...ref.unknowns],
        claim_safety_note: CAVEAT,
      };
      references.push(reference);
      const classification = classifySupabaseCall(ref);
      if (classification === "static_table_literal" || classification === "static_schema_table_literal") {
        const key = referenceKey(reference);
        const target = key ? byQualified.get(key) : undefined;
        if (target) {
          rays.push({
            schema_version: "akasha.repo_supabase_data_ray.v0",
            ray_id: `repo-supabase:ray:${hash(ref.reference_id)}`,
            source_reference_id: ref.reference_id,
            source_file_ref: fileRef,
            target_data_object_id: target.data_object_id,
            target_qualified_name: target.qualified_name!,
            target_schema_name: target.schema_name || "public",
            target_object_name: target.object_name,
            target_object_kind: target.object_kind,
            bridge_kind: "code_reads_table_or_view",
            operation_kind: ref.operation_kind,
            evidence_tier: "accepted_static_parse",
            evidence_grain: "app_call_site",
            access_layer: "application",
            runtime_access_claimed: false,
            data_lineage_claimed: false,
            security_verdict_claimed: false,
            evidence_refs: [evidenceId, ...(target.evidence_refs || [])],
            claim_safety_note: CAVEAT,
          });
        } else {
          unknowns.push(makeUnknown(reference, "unmatched_supabase_table", "Supabase literal target did not match discovered table DATA inventory."));
        }
      } else if (classification === "storage_literal") {
        unknowns.push(makeUnknown(reference, "unsupported_supabase_storage", "Supabase storage bucket calls are not accepted as database DATA rays."));
      } else if (classification === "static_rpc_literal" && ref.literal_value_safe) {
        // Literal RPC: the function NAME is the identity (same difficulty class as the table
        // literal). Emit a function-grain ray — NOT a table ray. It claims only "app calls db
        // function fn"; it does NOT claim any table access (function->table edge is unbuilt).
        rpcRays.push({
          schema_version: "akasha.repo_supabase_rpc_ray.v0",
          ray_id: `repo-supabase:rpc-ray:${hash(ref.reference_id)}`,
          source_reference_id: ref.reference_id,
          source_file_ref: fileRef,
          target_kind: "db_function",
          target_function_name: normalizeSupabaseTarget(ref.literal_value_safe),
          bridge_kind: "code_calls_db_function",
          grain: "rpc_function_call",
          operation_kind: "invoke",
          evidence_tier: "accepted_static_rpc_literal",
          function_to_table_edge_resolved: false,
          table_access_claimed: false,
          runtime_access_claimed: false,
          data_lineage_claimed: false,
          security_verdict_claimed: false,
          evidence_refs: [evidenceId],
          claim_safety_note: `${CAVEAT} RPC ray records an application call to a DB function by literal name; it does NOT claim which tables that function reads or writes.`,
        });
      } else if (classification === "static_rpc_literal") {
        unknowns.push(makeUnknown(reference, "unsupported_supabase_rpc", "Supabase RPC call had no static literal function name; not accepted."));
      } else {
        unknowns.push(makeUnknown(reference, "dynamic_or_unsupported_supabase", ref.unknowns[0] || "Supabase reference was dynamic or unsupported."));
      }
    }
  }

  const summary = {
    schemaVersion: "akasha.repo_supabase_dispatch_summary.v0" as const,
    references: references.length,
    acceptedDataRays: rays.length,
    acceptedRpcRays: rpcRays.length,
    unknowns: unknowns.length,
    dynamicUnknowns: unknowns.filter((row) => row.kind === "dynamic_or_unsupported_supabase").length,
    unmatched: unknowns.filter((row) => row.kind === "unmatched_supabase_table").length,
    storageUnsupported: unknowns.filter((row) => row.kind === "unsupported_supabase_storage").length,
    rpcUnsupported: unknowns.filter((row) => row.kind === "unsupported_supabase_rpc").length,
  };
  writeNdjson(path.join(input.outputRoot, "repo_supabase_references.ndjson"), references);
  writeNdjson(path.join(input.outputRoot, "repo_supabase_data_rays.ndjson"), rays);
  writeNdjson(path.join(input.outputRoot, "repo_supabase_rpc_rays.ndjson"), rpcRays);
  writeNdjson(path.join(input.outputRoot, "repo_supabase_unknowns.ndjson"), unknowns);
  writeJson(path.join(input.outputRoot, "repo_supabase_dispatch_summary.json"), summary);
  return {
    references,
    rays,
    rpcRays,
    unknowns,
    summary,
    result: {
      id: `dispatch:${hash(input.planEntryId)}`,
      planEntryId: input.planEntryId,
      adapterId: "supabase-postgres",
      status: rays.length > 0 || rpcRays.length > 0 ? "ran_successfully" : "ran_with_unknowns",
      outputPath: path.relative(process.cwd(), input.outputRoot).replace(/\\/g, "/"),
      acceptedRayCount: rays.length,
      unknownCount: unknowns.length,
      diagnostics: [`Supabase repo dispatch ran against discovered DATA inventory. Accepted ${rays.length} app-call-site table rays + ${rpcRays.length} rpc function-call rays.`],
      limitations: [CAVEAT, "Only static literal table targets matching discovered table DATA inventory become accepted table DATA rays. RPC rays name the DB function only and do NOT claim table access. Dynamic/storage targets abstain."],
      evidenceRefs: input.evidenceRefs,
    },
  };
}

function makeUnknown(ref: RepoSupabaseReference, kind: string, reason: string): RepoSupabaseUnknown {
  return {
    id: `unknown:repo-supabase:${hash(ref.reference_id)}`,
    kind,
    source: ref.source_file_ref,
    reason,
    evidenceRefs: ref.evidence_refs,
    status: "unknown",
    consequence: "This Supabase reference did not become an accepted DATA ray; this does not imply no DATA access.",
  };
}
