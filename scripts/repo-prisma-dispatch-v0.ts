import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  PrismaSchemaIndex,
  detectPrismaCallSitesInSource,
  parsePrismaSchemaModelMap,
  type PrismaCallSiteCandidate,
  type PrismaSchemaModel,
} from "./prisma-callsite-detector-v0";
import type { AdapterDispatchResult } from "./repo-scan-artifacts-v0";
import { walkRepoFiles } from "./lib/repo-file-walk-v0";
import { readPrismaSchemaFiles } from "./lib/prisma-schema-files-v0";

const CAVEAT = "Static Prisma client call-site evidence only. Literal model accessor + literal operation method resolved against the discovered Prisma schema inventory. Not runtime proof, safe-edit proof, security verdict, or a complete dependency graph.";

type DataObject = {
  data_object_id: string;
  schema_name?: string;
  object_name: string;
  qualified_name?: string;
  object_kind: string;
  ray_eligible?: boolean;
  evidence_refs?: string[];
};

type RepoPrismaReference = {
  schema_version: "akasha.repo_prisma_reference.v0";
  reference_id: string;
  evidence_id: string;
  source_file_ref: string;
  receiver_name: string;
  receiver_kind: string;
  receiver_confidence: string | null;
  receiver_source: string | null;
  model_accessor: string;
  model_name: string | null;
  operation_method: string;
  operation_kind: PrismaCallSiteCandidate["operationKind"];
  table_name: string | null;
  schema_name: string | null;
  schema_path: string | null;
  table_map_evidence: string | null;
  sourceLocation: { startLine: number; startColumn: number; endLine: number; endColumn: number };
  evidence_refs: string[];
  claim_safety_note: string;
};

type RepoPrismaRay = {
  schema_version: "akasha.repo_prisma_data_ray.v0";
  ray_id: string;
  source_reference_id: string;
  source_file_ref: string;
  target_data_object_id: string;
  target_qualified_name: string;
  target_schema_name: string;
  target_object_name: string;
  target_object_kind: string;
  adapter: "prisma";
  source_kind: "prisma_callsite";
  bridge_kind: "code_accesses_table";
  operation_kind: PrismaCallSiteCandidate["operationKind"];
  evidence_tier: "accepted_static_parse";
  // App-call-site grain — application TS/JS code accessing a Prisma model/table at file:line.
  evidence_grain: "app_call_site";
  access_layer: "application";
  // Prisma-specific evidence (passthrough; renderer-agnostic).
  modelName: string;
  modelAccessor: string;
  prismaOperation: PrismaCallSiteCandidate["operationKind"];
  receiverKind: string;
  schemaPath: string;
  tableMapEvidence: string;
  runtime_access_claimed: false;
  data_lineage_claimed: false;
  security_verdict_claimed: false;
  canPresentAsCompleteGraph: false;
  sourceLocation: { startLine: number; startColumn: number; endLine: number; endColumn: number };
  evidence_refs: string[];
  claim_safety_note: string;
};

type RepoPrismaUnknown = {
  id: string;
  kind: string;
  source: string;
  reason: string;
  receiver: string | null;
  model_accessor: string | null;
  evidenceRefs: string[];
  status: "unknown";
  consequence: string;
  doesNotImplyAbsence: true;
};

export type RepoPrismaDispatchOutput = {
  result: AdapterDispatchResult;
  references: RepoPrismaReference[];
  rays: RepoPrismaRay[];
  unknowns: RepoPrismaUnknown[];
  schemaModels: PrismaSchemaModel[];
  summary: {
    schemaVersion: "akasha.repo_prisma_dispatch_summary.v0";
    schemaModelCount: number;
    references: number;
    acceptedDataRays: number;
    txClientRays: number;
    prismaClientRays: number;
    unmatchedTableRays: number;
    unknowns: number;
    dynamicModelAccessor: number;
    unresolvedReceiver: number;
    unknownOperation: number;
    schemaModelAmbiguous: number;
    rawQueryUnmapped: number;
    accessorNotInSchema: number;
    operationCounts: Record<string, number>;
    topTableFanIn: Array<{ qualified_name: string; rays: number }>;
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

function dataObjectKey(schema: string, table: string): string {
  return `${schema}.${table}`;
}

const ABSTAIN_CONSEQUENCE: Record<string, string> = {
  prisma_dynamic_model_accessor: "Computed/dynamic Prisma model accessor (prisma[expr]) cannot be resolved to a literal model; no DATA ray emitted. Does not imply no access.",
  prisma_unresolved_receiver: "Receiver could not be proven to be a Prisma client; no DATA ray emitted. Does not imply no access.",
  prisma_unknown_operation: "Prisma method is not in the known operation set; operation kind is not guessed and no DATA ray emitted.",
  prisma_schema_model_ambiguous: "Model accessor matches multiple schema models with different table targets; abstained rather than guess.",
  prisma_raw_query_unmapped: "Raw Prisma SQL ($queryRaw/$executeRaw) is not a model access; not emitted as a model DATA ray here.",
  prisma_callsite_adapter_partial: "Resolved Prisma receiver + known operation, but the model accessor did not match a discovered schema model; abstained.",
  unmatched_prisma_table: "Prisma model resolved to a table that did not match the discovered DATA inventory; no DATA ray emitted.",
};

const ABSTAIN_KIND: Record<string, string> = {
  prisma_dynamic_model_accessor: "prisma_dynamic_model_accessor",
  prisma_unresolved_receiver: "prisma_unresolved_receiver",
  prisma_unknown_operation: "prisma_unknown_operation",
  prisma_schema_model_ambiguous: "prisma_schema_model_ambiguous",
  prisma_raw_query_unmapped: "prisma_raw_query_unmapped",
  prisma_callsite_adapter_partial: "prisma_callsite_adapter_partial",
};

export function runRepoPrismaDispatch(input: {
  repoRoot: string;
  dataObjects: DataObject[];
  outputRoot: string;
  planEntryId: string;
  evidenceRefs: string[];
}): RepoPrismaDispatchOutput {
  // Build the schema model/accessor/table map from every Prisma schema file (separate parse from the
  // inventory, because the inventory only stores the resolved table name — not the model name needed
  // to compute Prisma's lowerCamelCase accessor).
  const schemaModels: PrismaSchemaModel[] = [];
  for (const { rel, text } of readPrismaSchemaFiles(input.repoRoot)) {
    for (const model of parsePrismaSchemaModelMap(text, rel)) schemaModels.push(model);
  }
  const schemaIndex = new PrismaSchemaIndex(schemaModels);

  const tableObjects = input.dataObjects.filter((row) => row.object_kind === "table" && row.ray_eligible !== false);
  const byQualified = new Map(tableObjects.map((row) => {
    const schema = row.schema_name || "public";
    const qualified = row.qualified_name || dataObjectKey(schema, row.object_name);
    return [qualified, { ...row, schema_name: schema, qualified_name: qualified }];
  }));
  // Case-insensitive secondary index (defensive; Prisma table identity is case-sensitive but we never
  // want a casing mismatch between two source-derived parses to silently drop a ray).
  const byQualifiedLower = new Map(Array.from(byQualified.entries()).map(([k, v]) => [k.toLowerCase(), v]));

  const references: RepoPrismaReference[] = [];
  const rays: RepoPrismaRay[] = [];
  const unknowns: RepoPrismaUnknown[] = [];
  let txClientRays = 0;
  let prismaClientRays = 0;
  let unmatchedTableRays = 0;
  const operationCounts: Record<string, number> = {};
  const tableFanIn = new Map<string, number>();
  const abstainCounts: Record<string, number> = {};

  for (const fullPath of walkCodeFiles(input.repoRoot)) {
    const fileRef = repoRel(input.repoRoot, fullPath);
    let text: string;
    try { text = fs.readFileSync(fullPath, "utf8"); } catch { continue; }
    if (!/(prisma|\btx\b|\bdb\b|PrismaClient)/.test(text)) continue; // cheap prefilter
    const candidates = detectPrismaCallSitesInSource({ text, fileRef, schemaIndex });
    for (const cand of candidates) {
      const refSeed = [fileRef, cand.startLine, cand.startColumn, cand.receiver, cand.modelAccessor, cand.operationMethod].join("|");
      const referenceId = `repo-prisma:ref:${hash(refSeed)}`;
      const evidenceId = `repo-prisma:evidence:${hash(referenceId)}`;
      references.push({
        schema_version: "akasha.repo_prisma_reference.v0",
        reference_id: referenceId,
        evidence_id: evidenceId,
        source_file_ref: fileRef,
        receiver_name: cand.receiver,
        receiver_kind: cand.receiverKind ?? "unresolved",
        receiver_confidence: cand.receiverConfidence,
        receiver_source: cand.receiverSource,
        model_accessor: cand.modelAccessor,
        model_name: cand.modelName ?? null,
        operation_method: cand.operationMethod,
        operation_kind: cand.operationKind,
        table_name: cand.tableName ?? null,
        schema_name: cand.schemaName ?? null,
        schema_path: cand.schemaPath ?? null,
        table_map_evidence: cand.mappedBy ?? null,
        sourceLocation: { startLine: cand.startLine, startColumn: cand.startColumn, endLine: cand.endLine, endColumn: cand.endColumn },
        evidence_refs: [evidenceId],
        claim_safety_note: CAVEAT,
      });

      if (cand.decision === "abstain") {
        const reason = cand.abstainReason!;
        abstainCounts[reason] = (abstainCounts[reason] || 0) + 1;
        unknowns.push({
          id: `unknown:repo-prisma:${hash(referenceId)}`,
          kind: ABSTAIN_KIND[reason] || reason,
          source: `${fileRef}:${cand.startLine}`,
          reason: ABSTAIN_CONSEQUENCE[reason] || reason,
          receiver: cand.receiver || null,
          model_accessor: cand.modelAccessor || null,
          evidenceRefs: [evidenceId],
          status: "unknown",
          consequence: ABSTAIN_CONSEQUENCE[reason] || reason,
          doesNotImplyAbsence: true,
        });
        continue;
      }

      // emit candidate: match resolved schema.table to discovered DATA inventory.
      const schema = cand.schemaName || "public";
      const qualified = dataObjectKey(schema, cand.tableName!);
      const target = byQualified.get(qualified) || byQualifiedLower.get(qualified.toLowerCase());
      if (!target) {
        unmatchedTableRays += 1;
        abstainCounts.unmatched_prisma_table = (abstainCounts.unmatched_prisma_table || 0) + 1;
        unknowns.push({
          id: `unknown:repo-prisma:${hash(referenceId)}`,
          kind: "unmatched_prisma_table",
          source: `${fileRef}:${cand.startLine}`,
          reason: `Prisma model ${cand.modelName} -> ${qualified} did not match discovered DATA inventory.`,
          receiver: cand.receiver,
          model_accessor: cand.modelAccessor,
          evidenceRefs: [evidenceId],
          status: "unknown",
          consequence: ABSTAIN_CONSEQUENCE.unmatched_prisma_table!,
          doesNotImplyAbsence: true,
        });
        continue;
      }

      if (cand.receiverKind === "transaction_client") txClientRays += 1; else prismaClientRays += 1;
      operationCounts[cand.operationKind] = (operationCounts[cand.operationKind] || 0) + 1;
      tableFanIn.set(target.qualified_name!, (tableFanIn.get(target.qualified_name!) || 0) + 1);
      rays.push({
        schema_version: "akasha.repo_prisma_data_ray.v0",
        ray_id: `repo-prisma:ray:${hash(referenceId)}`,
        source_reference_id: referenceId,
        source_file_ref: fileRef,
        target_data_object_id: target.data_object_id,
        target_qualified_name: target.qualified_name!,
        target_schema_name: target.schema_name || "public",
        target_object_name: target.object_name,
        target_object_kind: target.object_kind,
        adapter: "prisma",
        source_kind: "prisma_callsite",
        bridge_kind: "code_accesses_table",
        operation_kind: cand.operationKind,
        evidence_tier: "accepted_static_parse",
        evidence_grain: "app_call_site",
        access_layer: "application",
        modelName: cand.modelName!,
        modelAccessor: cand.modelAccessor,
        prismaOperation: cand.operationKind,
        receiverKind: cand.receiverKind!,
        schemaPath: cand.schemaPath!,
        tableMapEvidence: cand.mappedBy!,
        runtime_access_claimed: false,
        data_lineage_claimed: false,
        security_verdict_claimed: false,
        canPresentAsCompleteGraph: false,
        sourceLocation: { startLine: cand.startLine, startColumn: cand.startColumn, endLine: cand.endLine, endColumn: cand.endColumn },
        evidence_refs: [evidenceId, ...(target.evidence_refs || [])],
        claim_safety_note: CAVEAT,
      });
    }
  }

  const topTableFanIn = Array.from(tableFanIn.entries())
    .map(([qualified_name, raysCount]) => ({ qualified_name, rays: raysCount }))
    .sort((a, b) => b.rays - a.rays || a.qualified_name.localeCompare(b.qualified_name))
    .slice(0, 10);

  const summary = {
    schemaVersion: "akasha.repo_prisma_dispatch_summary.v0" as const,
    schemaModelCount: schemaModels.length,
    references: references.length,
    acceptedDataRays: rays.length,
    txClientRays,
    prismaClientRays,
    unmatchedTableRays,
    unknowns: unknowns.length,
    dynamicModelAccessor: abstainCounts.prisma_dynamic_model_accessor || 0,
    unresolvedReceiver: abstainCounts.prisma_unresolved_receiver || 0,
    unknownOperation: abstainCounts.prisma_unknown_operation || 0,
    schemaModelAmbiguous: abstainCounts.prisma_schema_model_ambiguous || 0,
    rawQueryUnmapped: abstainCounts.prisma_raw_query_unmapped || 0,
    accessorNotInSchema: abstainCounts.prisma_callsite_adapter_partial || 0,
    operationCounts,
    topTableFanIn,
  };

  writeNdjson(path.join(input.outputRoot, "repo_prisma_references.ndjson"), references);
  writeNdjson(path.join(input.outputRoot, "repo_prisma_data_rays.ndjson"), rays);
  writeNdjson(path.join(input.outputRoot, "repo_prisma_unknowns.ndjson"), unknowns);
  writeJson(path.join(input.outputRoot, "repo_prisma_dispatch_summary.json"), summary);

  return {
    references,
    rays,
    unknowns,
    schemaModels,
    summary,
    result: {
      id: `dispatch:${hash(input.planEntryId)}`,
      planEntryId: input.planEntryId,
      adapterId: "prisma",
      status: rays.length > 0 ? "ran_successfully" : "ran_with_unknowns",
      outputPath: path.relative(process.cwd(), input.outputRoot).replace(/\\/g, "/"),
      acceptedRayCount: rays.length,
      unknownCount: unknowns.length,
      diagnostics: [
        `Prisma call-site dispatch ran against ${schemaModels.length} schema model(s) and discovered DATA inventory. Accepted ${rays.length} app-call-site rays (${prismaClientRays} prisma-client, ${txClientRays} transaction-client).`,
      ],
      limitations: [
        CAVEAT,
        "Only literal prisma.<model>.<op>() / tx.<model>.<op>() calls on a resolved Prisma client become accepted rays. Dynamic accessors, unknown operations, unresolved receivers, raw SQL, and schema-ambiguous accessors abstain.",
        "Nested relation writes (create/update with nested writes) are recorded only against the top-level model; nested-relation table writes are NOT separately mapped in v0.",
      ],
      evidenceRefs: input.evidenceRefs,
    },
  };
}
