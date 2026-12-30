import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { classifyDynamicSqlUnknown, classifyStaticSqlParseFailure, dataObjectLookupByQualifiedName, operationBridgeKind, parseStaticSqlTarget, type RawSqlOperationKind } from "./raw-sql-parser-v0";
import type { AdapterDispatchResult } from "./repo-scan-artifacts-v0";
import { walkRepoFiles } from "./lib/repo-file-walk-v0";

const CAVEAT = "Static SQL evidence only. Not runtime proof, safe-edit proof, security verdict, or a complete dependency graph. Dynamic SQL becomes unknown.";

type DataObject = {
  data_object_id: string;
  schema_name?: string;
  object_name: string;
  qualified_name?: string;
  object_kind: string;
  ray_eligible?: boolean;
  evidence_refs?: string[];
};

type RawSqlRepoReference = {
  schema_version: "akasha.repo_raw_sql_reference.v0";
  reference_id: string;
  evidence_id: string;
  source_file_ref: string;
  sql_text_redacted: string | null;
  sql_static_state: "static_literal" | "dynamic" | "unsupported";
  operation_kind: RawSqlOperationKind;
  extracted_schema_name: string | null;
  extracted_object_name: string | null;
  extracted_qualified_name: string | null;
  sourceLocation: { startLine: number; startColumn: number; endLine: number; endColumn: number };
  evidence_refs: string[];
  unknowns: string[];
  claim_safety_note: string;
};

type RawSqlRepoRay = {
  schema_version: "akasha.repo_raw_sql_data_ray.v0";
  ray_id: string;
  source_reference_id: string;
  source_file_ref: string;
  target_data_object_id: string;
  target_qualified_name: string;
  target_schema_name: string;
  target_object_name: string;
  target_object_kind: string;
  operation_kind: RawSqlOperationKind;
  bridge_kind: ReturnType<typeof operationBridgeKind>;
  evidence_tier: "accepted_static_sql";
  runtime_access_claimed: false;
  data_lineage_claimed: false;
  evidence_refs: string[];
  claim_safety_note: string;
};

type RawSqlRepoUnknown = {
  id: string;
  kind: string;
  source: string;
  reason: string;
  evidenceRefs: string[];
  status: "unknown";
  consequence: string;
};

export type RawSqlRepoDispatchOutput = {
  result: AdapterDispatchResult;
  references: RawSqlRepoReference[];
  rays: RawSqlRepoRay[];
  unknowns: RawSqlRepoUnknown[];
  summary: {
    schemaVersion: "akasha.repo_raw_sql_dispatch_summary.v0";
    references: number;
    acceptedDataRays: number;
    unknowns: number;
    dynamicUnknowns: number;
    unmatched: number;
    unsupportedUnknowns: number;
  };
};

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function repoRel(repoRoot: string, fullPath: string): string {
  return path.relative(repoRoot, fullPath).replace(/\\/g, "/");
}

function walkFiles(repoRoot: string): string[] {
  return walkRepoFiles(repoRoot, (name) => /\.(sql|py|ts|tsx|js|jsx|mjs|cjs)$/i.test(name));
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

function safeSnippet(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().slice(0, 120);
}

function unescapeStringLiteral(value: string): string {
  return value.replace(/\\(["'`\\])/g, "$1").replace(/\\n/g, "\n");
}

function makeReference(repoRoot: string, fullPath: string, text: string, index: number, endIndex: number, sql: string | null, dynamicReason?: string): RawSqlRepoReference {
  const fileRef = repoRel(repoRoot, fullPath);
  const parsed = sql && !dynamicReason ? parseStaticSqlTarget(sql) : null;
  const start = lineColumnAt(text, index);
  const end = lineColumnAt(text, endIndex);
  const referenceId = `repo-raw-sql:ref:${hash(`${fileRef}:${start.line}:${start.column}:${sql || dynamicReason || "unsupported"}`)}`;
  const evidenceId = `repo-raw-sql:evidence:${hash(referenceId)}`;
  return {
    schema_version: "akasha.repo_raw_sql_reference.v0",
    reference_id: referenceId,
    evidence_id: evidenceId,
    source_file_ref: fileRef,
    sql_text_redacted: parsed && sql ? safeSnippet(sql) : null,
    sql_static_state: dynamicReason ? "dynamic" : sql ? "static_literal" : "unsupported",
    operation_kind: parsed?.operation || "unknown",
    extracted_schema_name: parsed?.schemaName || null,
    extracted_object_name: parsed?.objectName || null,
    extracted_qualified_name: parsed?.qualifiedName || null,
    sourceLocation: { startLine: start.line, startColumn: start.column, endLine: end.line, endColumn: end.column },
    evidence_refs: [evidenceId],
    unknowns: parsed ? [] : [dynamicReason || (sql ? classifyStaticSqlParseFailure(sql) : classifyDynamicSqlUnknown("unsupported"))],
    claim_safety_note: CAVEAT,
  };
}

function extractReferences(repoRoot: string, fullPath: string): RawSqlRepoReference[] {
  const text = fs.readFileSync(fullPath, "utf8");
  const refs: RawSqlRepoReference[] = [];
  if (fullPath.endsWith(".sql")) {
    let offset = 0;
    for (const statement of text.split(";")) {
      const trimmed = statement.trim();
      const start = text.indexOf(statement, offset);
      offset = start + statement.length + 1;
      if (!trimmed) continue;
      if (parseStaticSqlTarget(trimmed)) refs.push(makeReference(repoRoot, fullPath, text, Math.max(0, start), Math.max(0, start) + statement.length, trimmed));
      else if (/^\s*(select|insert|update|delete)\b/i.test(trimmed)) refs.push(makeReference(repoRoot, fullPath, text, Math.max(0, start), Math.max(0, start) + statement.length, null, classifyDynamicSqlUnknown("unsupported")));
    }
    return refs;
  }
  const stringCall = /\b(?:cursor|conn|connection|session)\.execute\s*\(\s*(?:(text)\s*\(\s*)?(['"])((?:\\.|(?!\2)[\s\S])*?)\2\s*\)?/g;
  for (const match of text.matchAll(stringCall)) {
    refs.push(makeReference(repoRoot, fullPath, text, match.index || 0, (match.index || 0) + match[0].length, unescapeStringLiteral(match[3] || "")));
  }
  const fStringCall = /\b(?:cursor|conn|connection|session)\.execute\s*\(\s*f(['"])((?:\\.|(?!\1)[\s\S])*?\{[\s\S]*?)\1\s*\)/g;
  for (const match of text.matchAll(fStringCall)) {
    refs.push(makeReference(repoRoot, fullPath, text, match.index || 0, (match.index || 0) + match[0].length, null, classifyDynamicSqlUnknown("python_f_string")));
  }
  const queryCall = /\b(?:client|db)\.query\s*\(\s*(['"])((?:\\.|(?!\1)[\s\S])*?)\1\s*\)/g;
  for (const match of text.matchAll(queryCall)) {
    refs.push(makeReference(repoRoot, fullPath, text, match.index || 0, (match.index || 0) + match[0].length, unescapeStringLiteral(match[2] || "")));
  }
  const dynamicQuery = /\b(?:client|db)\.query\s*\(\s*`(?:[^`]*\$\{[\s\S]*?[^`]*)`\s*\)/g;
  for (const match of text.matchAll(dynamicQuery)) {
    refs.push(makeReference(repoRoot, fullPath, text, match.index || 0, (match.index || 0) + match[0].length, null, classifyDynamicSqlUnknown("template_target")));
  }
  const sqlTemplate = /\bsql`([^`$]*(?:\$\{[^}]+\}[^`]*)*)`/g;
  for (const match of text.matchAll(sqlTemplate)) {
    const raw = match[1] || "";
    if (/\b(?:from|into|update)\s+\$\{/i.test(raw)) refs.push(makeReference(repoRoot, fullPath, text, match.index || 0, (match.index || 0) + match[0].length, null, classifyDynamicSqlUnknown("template_target")));
    else refs.push(makeReference(repoRoot, fullPath, text, match.index || 0, (match.index || 0) + match[0].length, raw.replace(/\$\{[^}]+\}/g, "?")));
  }
  return refs;
}

function writeJson(fullPath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeNdjson(fullPath: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, rows.length ? `${rows.map((row) => JSON.stringify(row)).join("\n")}\n` : "", "utf8");
}

export function runRepoRawSqlDispatch(input: {
  repoRoot: string;
  dataObjects: DataObject[];
  outputRoot: string;
  planEntryId: string;
  evidenceRefs: string[];
}): RawSqlRepoDispatchOutput {
  const byQualified = dataObjectLookupByQualifiedName(input.dataObjects);
  const references = walkFiles(input.repoRoot).flatMap((file) => extractReferences(input.repoRoot, file));
  const rays: RawSqlRepoRay[] = [];
  const unknowns: RawSqlRepoUnknown[] = [];
  for (const ref of references) {
    const target = ref.extracted_qualified_name ? byQualified.get(ref.extracted_qualified_name) : undefined;
    if (ref.sql_static_state === "static_literal" && ref.extracted_qualified_name && target && target.ray_eligible !== false) {
      rays.push({
        schema_version: "akasha.repo_raw_sql_data_ray.v0",
        ray_id: `repo-raw-sql:ray:${hash(ref.reference_id)}`,
        source_reference_id: ref.reference_id,
        source_file_ref: ref.source_file_ref,
        target_data_object_id: target.data_object_id,
        target_qualified_name: target.qualified_name,
        target_schema_name: target.schema_name || "public",
        target_object_name: target.object_name,
        target_object_kind: target.object_kind,
        operation_kind: ref.operation_kind,
        bridge_kind: operationBridgeKind(ref.operation_kind),
        evidence_tier: "accepted_static_sql",
        runtime_access_claimed: false,
        data_lineage_claimed: false,
        evidence_refs: [...ref.evidence_refs, ...(target.evidence_refs || [])],
        claim_safety_note: CAVEAT,
      });
    } else {
      unknowns.push({
        id: `unknown:repo-raw-sql:${hash(ref.reference_id)}`,
        kind: ref.sql_static_state === "dynamic" ? "dynamic_sql" : ref.extracted_qualified_name ? "unmatched_sql_target" : "unsupported_sql",
        source: ref.source_file_ref,
        reason: ref.unknowns[0] || "raw_sql_target_not_accepted",
        evidenceRefs: ref.evidence_refs,
        status: "unknown",
        consequence: "This SQL reference did not become an accepted DATA ray; this does not imply no DATA access.",
      });
    }
  }
  const summary = {
    schemaVersion: "akasha.repo_raw_sql_dispatch_summary.v0" as const,
    references: references.length,
    acceptedDataRays: rays.length,
    unknowns: unknowns.length,
    dynamicUnknowns: unknowns.filter((row) => row.kind === "dynamic_sql").length,
    unmatched: unknowns.filter((row) => row.kind === "unmatched_sql_target").length,
    unsupportedUnknowns: unknowns.filter((row) => row.kind === "unsupported_sql").length,
  };
  writeNdjson(path.join(input.outputRoot, "repo_raw_sql_references.ndjson"), references);
  writeNdjson(path.join(input.outputRoot, "repo_raw_sql_data_rays.ndjson"), rays);
  writeNdjson(path.join(input.outputRoot, "repo_raw_sql_unknowns.ndjson"), unknowns);
  writeJson(path.join(input.outputRoot, "repo_raw_sql_dispatch_summary.json"), summary);
  return {
    references,
    rays,
    unknowns,
    summary,
    result: {
      id: `dispatch:${hash(input.planEntryId)}`,
      planEntryId: input.planEntryId,
      adapterId: "raw-sql",
      status: rays.length > 0 ? "ran_successfully" : "ran_with_unknowns",
      outputPath: path.relative(process.cwd(), input.outputRoot).replace(/\\/g, "/"),
      acceptedRayCount: rays.length,
      unknownCount: unknowns.length,
      diagnostics: ["Raw SQL repo dispatch ran against discovered DATA inventory."],
      limitations: [CAVEAT, "Only static SQL targets in the supported subset can become accepted DATA rays."],
      evidenceRefs: input.evidenceRefs,
    },
  };
}
