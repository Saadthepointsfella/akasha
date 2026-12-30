import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { classifyStaticSqlParseFailure, operationBridgeKind, parseStaticSqlTarget, type RawSqlOperationKind } from "./raw-sql-parser-v0";
import { walkRepoFiles } from "./lib/repo-file-walk-v0";

const CAVEAT = "Static SQLx lexical evidence only. Not runtime proof, safe-edit proof, security verdict, or a complete dependency graph.";

export type RustSqlxReference = {
  schema_version: "akasha.repo_rust_sqlx_reference.v0";
  reference_id: string;
  evidence_id: string;
  source_file_ref: string;
  sourceLocation: { startLine: number; startColumn: number; endLine: number; endColumn: number };
  call_shape: string;
  sql_source_kind: "literal" | "query_file" | "dynamic" | "unsupported";
  sql_text_redacted: string | null;
  query_file_ref: string | null;
  operation_kind: RawSqlOperationKind;
  bridge_kind: ReturnType<typeof operationBridgeKind>;
  extracted_schema_name: string | null;
  extracted_object_name: string | null;
  extracted_qualified_name: string | null;
  static_state: "static" | "dynamic" | "unsupported";
  unknown_reason: string | null;
  evidence_refs: string[];
  provenance: Array<Record<string, unknown>>;
  claim_safety_note: string;
};

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function repoRel(repoRoot: string, fullPath: string): string {
  return path.relative(repoRoot, fullPath).replace(/\\/g, "/");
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

function unescapeRustString(value: string): string {
  return value.replace(/\\(["'`\\])/g, "$1").replace(/\\n/g, "\n").replace(/\\t/g, "\t");
}

function safeSnippet(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().slice(0, 160);
}

function walkRustFiles(repoRoot: string): string[] {
  return walkRepoFiles(repoRoot, (name) => name.endsWith(".rs"));
}

function readStaticQueryFile(repoRoot: string, sourceFile: string, literalPath: string): { sql: string | null; queryFileRef: string | null; unknown: string | null } {
  const normalized = literalPath.replace(/\\/g, "/");
  if (path.isAbsolute(normalized) || normalized.includes("..")) {
    return { sql: null, queryFileRef: null, unknown: "query_file_outside_repo" };
  }
  const fromSource = path.resolve(path.dirname(sourceFile), normalized);
  const fromRepo = path.resolve(repoRoot, normalized);
  const repoResolved = path.resolve(repoRoot);
  const candidates = [fromSource, fromRepo];
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (!resolved.startsWith(`${repoResolved}${path.sep}`) && resolved !== repoResolved) {
      return { sql: null, queryFileRef: null, unknown: "query_file_outside_repo" };
    }
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      return { sql: fs.readFileSync(resolved, "utf8"), queryFileRef: repoRel(repoRoot, resolved), unknown: null };
    }
  }
  return { sql: null, queryFileRef: normalized, unknown: "query_file_missing" };
}

function makeReference(input: {
  repoRoot: string;
  sourceFile: string;
  text: string;
  index: number;
  endIndex: number;
  callShape: string;
  sqlSourceKind: RustSqlxReference["sql_source_kind"];
  sql: string | null;
  queryFileRef?: string | null;
  unknownReason?: string | null;
}): RustSqlxReference {
  const sourceFileRef = repoRel(input.repoRoot, input.sourceFile);
  const parsed = input.sql && !input.unknownReason ? parseStaticSqlTarget(input.sql) : null;
  const start = lineColumnAt(input.text, input.index);
  const end = lineColumnAt(input.text, input.endIndex);
  const seed = `${sourceFileRef}:${start.line}:${start.column}:${input.callShape}:${input.sql || input.queryFileRef || input.unknownReason || "unsupported"}`;
  const referenceId = `repo-rust-sqlx:ref:${hash(seed)}`;
  const evidenceId = `repo-rust-sqlx:evidence:${hash(referenceId)}`;
  const unknownReason = input.unknownReason || (parsed ? null : input.sql ? classifyStaticSqlParseFailure(input.sql) : "unsupported_sqlx_call_shape");
  return {
    schema_version: "akasha.repo_rust_sqlx_reference.v0",
    reference_id: referenceId,
    evidence_id: evidenceId,
    source_file_ref: sourceFileRef,
    sourceLocation: { startLine: start.line, startColumn: start.column, endLine: end.line, endColumn: end.column },
    call_shape: input.callShape,
    sql_source_kind: input.sqlSourceKind,
    sql_text_redacted: parsed && input.sql ? safeSnippet(input.sql) : null,
    query_file_ref: input.queryFileRef || null,
    operation_kind: parsed?.operation || "unknown",
    bridge_kind: operationBridgeKind(parsed?.operation || "unknown"),
    extracted_schema_name: parsed?.schemaName || null,
    extracted_object_name: parsed?.objectName || null,
    extracted_qualified_name: parsed?.qualifiedName || null,
    static_state: input.sql && !input.unknownReason ? "static" : input.unknownReason?.includes("dynamic") || input.unknownReason === "format_sql" ? "dynamic" : "unsupported",
    unknown_reason: unknownReason,
    evidence_refs: [evidenceId],
    provenance: [{
      adapterId: "rust-sqlx-lexical-v0",
      sourceArtifact: sourceFileRef,
      callShape: input.callShape,
      sqlSourceKind: input.sqlSourceKind,
      caveat: CAVEAT,
    }],
    claim_safety_note: CAVEAT,
  };
}

function parseLiteralArgs(args: string): string[] {
  const literals: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const rawStart = args.slice(i).match(/^(?:b|br|r)(#*)"/);
    if (rawStart) {
      const hashes = rawStart[1] || "";
      const contentStart = i + rawStart[0].length;
      const terminator = `"${hashes}`;
      const end = args.indexOf(terminator, contentStart);
      if (end >= 0) {
        literals.push(args.slice(contentStart, end));
        i = end + terminator.length - 1;
        continue;
      }
    }
    if (args[i] === "\"") {
      let value = "";
      let escaped = false;
      for (let j = i + 1; j < args.length; j += 1) {
        const ch = args[j]!;
        if (escaped) {
          value += `\\${ch}`;
          escaped = false;
          continue;
        }
        if (ch === "\\") {
          escaped = true;
          continue;
        }
        if (ch === "\"") {
          literals.push(unescapeRustString(value));
          i = j;
          break;
        }
        value += ch;
      }
    }
  }
  return literals;
}

function findClosingParen(text: string, openIndex: number): number {
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if ((ch === "r" || ch === "b") && /^(?:b|br|r)#*"/.test(text.slice(i, i + 12))) {
      const rawStart = text.slice(i).match(/^(?:b|br|r)(#*)"/);
      if (rawStart) {
        const hashes = rawStart[1] || "";
        const contentStart = i + rawStart[0].length;
        const end = text.indexOf(`"${hashes}`, contentStart);
        if (end >= 0) {
          i = end + hashes.length;
          continue;
        }
      }
    }
    if (ch === "\"" || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractFromFile(repoRoot: string, sourceFile: string): RustSqlxReference[] {
  const text = fs.readFileSync(sourceFile, "utf8");
  const refs: RustSqlxReference[] = [];
  const callPattern = /\b(?:(sqlx)::)?(query|query_as|query_scalar|query_file|query_file_as)(!)?(?:\s*::\s*<[^)]*?>)?\s*\(/g;
  for (const match of text.matchAll(callPattern)) {
    const fn = match[2]!;
    const bang = match[3] ? "!" : "";
    const callShape = `${match[1] ? "sqlx::" : ""}${fn}${bang}`;
    const index = match.index || 0;
    const openIndex = index + match[0].length - 1;
    const closeIndex = findClosingParen(text, openIndex);
    const endIndex = closeIndex >= 0 ? closeIndex + 1 : index + match[0].length;
    const args = closeIndex >= 0 ? text.slice(openIndex + 1, closeIndex) : "";
    if (/format!\s*\(|\b(sql|query)\s*[,+)]/.test(args) && parseLiteralArgs(args).length === 0) {
      refs.push(makeReference({ repoRoot, sourceFile, text, index, endIndex, callShape, sqlSourceKind: "dynamic", sql: null, unknownReason: /format!\s*\(/.test(args) ? "format_sql" : "dynamic_sql_identifier" }));
      continue;
    }
    const literals = parseLiteralArgs(args);
    if (literals.length === 0) {
      refs.push(makeReference({ repoRoot, sourceFile, text, index, endIndex, callShape, sqlSourceKind: "dynamic", sql: null, unknownReason: "dynamic_sql_identifier" }));
      continue;
    }
    const selectedLiteral = literals[literals.length - 1]!;
    if (fn === "query_file" || fn === "query_file_as") {
      const queryFile = readStaticQueryFile(repoRoot, sourceFile, selectedLiteral);
      refs.push(makeReference({
        repoRoot,
        sourceFile,
        text,
        index,
        endIndex,
        callShape,
        sqlSourceKind: "query_file",
        sql: queryFile.sql,
        queryFileRef: queryFile.queryFileRef,
        unknownReason: queryFile.unknown,
      }));
      continue;
    }
    refs.push(makeReference({ repoRoot, sourceFile, text, index, endIndex, callShape, sqlSourceKind: "literal", sql: selectedLiteral }));
  }
  return refs;
}

export function detectRustSqlxReferences(repoRoot: string): RustSqlxReference[] {
  return walkRustFiles(repoRoot).flatMap((file) => extractFromFile(repoRoot, file));
}
