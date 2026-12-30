import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizeSqlIdentifier } from "./raw-sql-parser-v0";
import { walkRepoFiles } from "./lib/repo-file-walk-v0";


export type RepoDataObject = {
  data_object_id: string;
  schema_name: string;
  object_name: string;
  qualified_name: string;
  object_kind: "table" | "view" | "materialized_view";
  ray_eligible: true;
  evidence_refs: string[];
  provenance: Array<{
    evidence_id: string;
    source_file_ref: string;
    startLine: number;
    startColumn: number;
    discoveryMethod: "create_table_ddl" | "create_table_as_select_ddl" | "create_view_ddl" | "create_materialized_view_ddl" | "alter_table_add_column_ddl" | "alter_table_rename_ddl" | "prisma_schema_model" | "python_orm_model" | "diesel_table_macro" | "seaorm_derive_entity_model";
    rawSqlSnippet?: string;
    rawPrismaSnippet?: string;
  }>;
  source_family?: "sql_ddl" | "prisma_schema" | "python_orm" | "diesel_schema" | "seaorm_model";
  // Provenance of the table name for ORM-derived objects: an explicit source declaration
  // (Django Meta.db_table / SQLAlchemy __tablename__) vs a framework-convention-derived name
  // (Django default app_label_model / Flask-SQLAlchemy auto-naming). Convention-derived names
  // are NOT explicit source table declarations and must be caveated as such.
  table_name_policy?: string;
  table_name_is_convention_derived?: boolean;
};

export type RepoDataAttribute = {
  schema_version: "akasha.repo_data_attribute.v0";
  attribute_id: string;
  parent_data_object_id: string;
  parent_qualified_name: string;
  attribute_name: string;
  raw_type: string;
  nullable: boolean | null;
  primary_key: boolean;
  evidence_refs: string[];
  provenance: Array<{
    evidence_id: string;
    source_file_ref: string;
    startLine: number;
    startColumn: number;
    discoveryMethod: "create_table_column" | "alter_table_add_column" | "prisma_schema_scalar_field" | "diesel_table_macro" | "seaorm_derive_entity_model" | "python_orm_model_field";
    startLine?: number;
    startColumn?: number;
    rawSqlSnippet?: string;
    rawPrismaSnippet?: string;
  }>;
  source_family?: "sql_ddl" | "prisma_schema" | "diesel_schema" | "seaorm_model" | "python_orm";
};

export type DataInventoryUnknown = {
  id: string;
  kind: string;
  source: string;
  reason: string;
  evidenceRefs: string[];
  status: "unknown";
  consequence: string;
};

export type DataInventoryDiscoveryResult = {
  objects: RepoDataObject[];
  attributes: RepoDataAttribute[];
  unknowns: DataInventoryUnknown[];
  report: {
    schemaVersion: "akasha.data_inventory_report.v0";
    generatedFromSourceReadOnly: true;
    objectCount: number;
    attributeCount: number;
    sqlFileCount: number;
    unknownCount: number;
    unknownReasonCounts: Record<string, number>;
    supportedDdlSubset: string[];
    caveats: string[];
  };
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

function walkSqlFiles(repoRoot: string): string[] {
  return walkRepoFiles(repoRoot, (name) => /\.sql$/i.test(name));
}

function safeSnippet(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().slice(0, 160);
}

function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--.*$/gm, " ");
}

function dollarQuoteRanges(sql: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const open = /\$([A-Za-z_][\w]*)?\$/g;
  let match: RegExpExecArray | null;
  while ((match = open.exec(sql))) {
    const tag = match[0];
    const start = match.index;
    const end = sql.indexOf(tag, start + tag.length);
    if (end < 0) break;
    ranges.push({ start, end: end + tag.length });
    open.lastIndex = end + tag.length;
  }
  return ranges;
}

function parseSqlName(rawName: string): { schemaName: string; objectName: string; qualifiedName: string } | null {
  const parts = rawName.split(".").map((part) => normalizeSqlIdentifier(part));
  const schemaName = parts.length > 1 ? parts[0]! : "public";
  const objectName = parts.length > 1 ? parts[1]! : parts[0]!;
  if (!schemaName || !objectName) return null;
  return { schemaName, objectName, qualifiedName: `${schemaName}.${objectName}` };
}

function addObject(input: {
  byQualified: Map<string, RepoDataObject>;
  qualifiedName: string;
  schemaName: string;
  objectName: string;
  objectKind: RepoDataObject["object_kind"];
  evidenceId: string;
  fileRef: string;
  loc: { line: number; column: number };
  discoveryMethod: RepoDataObject["provenance"][number]["discoveryMethod"];
  rawSqlSnippet: string;
}): RepoDataObject {
  const provenance = {
    evidence_id: input.evidenceId,
    source_file_ref: input.fileRef,
    startLine: input.loc.line,
    startColumn: input.loc.column,
    discoveryMethod: input.discoveryMethod,
    rawSqlSnippet: safeSnippet(input.rawSqlSnippet),
  };
  const existing = input.byQualified.get(input.qualifiedName);
  if (existing) {
    existing.evidence_refs.push(input.evidenceId);
    existing.provenance.push(provenance);
    return existing;
  }
  const object: RepoDataObject = {
    data_object_id: `repo-data:${input.objectKind}:${hash(input.qualifiedName)}`,
    schema_name: input.schemaName,
    object_name: input.objectName,
    qualified_name: input.qualifiedName,
    object_kind: input.objectKind,
    ray_eligible: true,
    evidence_refs: [input.evidenceId],
    provenance: [provenance],
  };
  input.byQualified.set(input.qualifiedName, object);
  return object;
}

function findMatchingParen(sql: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelComma(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

function parseColumnDefinition(definition: string): { name: string; rawType: string; nullable: boolean | null; primaryKey: boolean } | null {
  const trimmed = definition.trim();
  if (!trimmed) return null;
  if (/^(constraint|primary|foreign|unique|check|exclude)\b/i.test(trimmed)) return null;
  const match = trimmed.match(/^((?:"[^"]+"|[A-Za-z_][\w$]*))\s+([\s\S]+)$/);
  if (!match?.[1] || !match[2]) return null;
  const name = normalizeSqlIdentifier(match[1]);
  const rest = match[2].trim();
  const constraintIndex = rest.search(/\s+(?:constraint|primary\s+key|references|not\s+null|null|unique|check|default|generated|collate)\b/i);
  const rawType = (constraintIndex >= 0 ? rest.slice(0, constraintIndex) : rest).trim();
  if (!name || !rawType) return null;
  return {
    name,
    rawType,
    nullable: /\bnot\s+null\b/i.test(rest) || /\bprimary\s+key\b/i.test(rest) ? false : /\bnull\b/i.test(rest) ? true : null,
    primaryKey: /\bprimary\s+key\b/i.test(rest),
  };
}

function addAttribute(input: {
  attributesByKey: Map<string, RepoDataAttribute>;
  parent: RepoDataObject;
  name: string;
  rawType: string;
  nullable: boolean | null;
  primaryKey: boolean;
  evidenceId: string;
  fileRef: string;
  loc: { line: number; column: number };
  discoveryMethod: RepoDataAttribute["provenance"][number]["discoveryMethod"];
  rawSqlSnippet: string;
}): void {
  const key = `${input.parent.qualified_name}.${input.name}`;
  const provenance = {
    evidence_id: input.evidenceId,
    source_file_ref: input.fileRef,
    startLine: input.loc.line,
    startColumn: input.loc.column,
    discoveryMethod: input.discoveryMethod,
    rawSqlSnippet: safeSnippet(input.rawSqlSnippet),
  };
  const existing = input.attributesByKey.get(key);
  if (existing) {
    existing.evidence_refs.push(input.evidenceId);
    existing.provenance.push(provenance);
    return;
  }
  input.attributesByKey.set(key, {
    schema_version: "akasha.repo_data_attribute.v0",
    attribute_id: `repo-data-attr:${hash(key)}`,
    parent_data_object_id: input.parent.data_object_id,
    parent_qualified_name: input.parent.qualified_name,
    attribute_name: input.name,
    raw_type: input.rawType,
    nullable: input.nullable,
    primary_key: input.primaryKey,
    evidence_refs: [input.evidenceId],
    provenance: [provenance],
  });
}

function classifySqlFileWithoutObject(fileRef: string, text: string): string {
  const stripped = stripSqlComments(text).trim();
  if (!stripped) return "empty_sql_no_schema_ddl";
  if (/(^|\/)(seed|seeds)\.sql$/i.test(fileRef) || /^\s*(insert|update)\b/i.test(stripped)) return "seed_sql_no_schema_ddl";
  if (/(^|\/)tests?\//i.test(fileRef) || /\.test\.sql$/i.test(fileRef)) return "test_sql_no_schema_ddl";
  if (/^\s*select\b/i.test(stripped)) return "select_only_sql_no_schema_ddl";
  if (/\bcreate\s+(?:or\s+replace\s+)?function\b/i.test(stripped) || /\bdo\s+\$\$/i.test(stripped)) return "procedural_sql_deferred";
  if (/\bcreate\s+policy\b|\balter\s+table\b[\s\S]*\benable\s+row\s+level\s+security\b/i.test(stripped)) return "policy_sql_requires_existing_table";
  if (/\bcreate\s+(?:materialized\s+)?view\b/i.test(stripped)) return "unsupported_create_view";
  if (/\balter\s+table\b/i.test(stripped)) return "unsupported_alter_table_shape";
  if (/\bexecute\s+format\b|\bcreate\s+table\b[\s\S]*\|\|/i.test(stripped)) return "dynamic_sql_deferred";
  return "unsupported_schema_sql_shape";
}

// Blank (to spaces, keeping newlines and indexes) everything that is not SQL code: comments, single-quoted
// string literals (cal.com's event trigger names 'CREATE TABLE AS' in a string) and dollar-quoted bodies.
function maskSqlNonCode(sql: string): string {
  const chars = sql.split("");
  const blank = (start: number, end: number) => { for (let i = start; i < end && i < chars.length; i += 1) if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " "; };
  for (const range of commentAndStringRanges(sql)) blank(range.start, range.end);
  for (const range of dollarQuoteRanges(sql)) blank(range.start, range.end);
  return chars.join("");
}

// Scanned left to right so "--" inside a string stays a string and a quote inside a comment stays a comment.
function commentAndStringRanges(sql: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  for (const match of sql.matchAll(/'(?:[^']|'')*'|\/\*[\s\S]*?\*\/|--[^\n]*/g)) ranges.push({ start: match.index || 0, end: (match.index || 0) + match[0].length });
  return ranges;
}

// Down migrations revert their up migration; they are never part of the applied schema state.
function isDownMigration(fileRef: string): boolean {
  return /(^|\/)down\.sql$|[._-]down\.sql$/i.test(fileRef);
}

const SQL_NAME = String.raw`(?:"[^"]+"|[a-zA-Z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[a-zA-Z_][\w$]*))?`;
const SQL_IDENT = String.raw`(?:"[^"]+"|[a-zA-Z_][\w$]*)`;

type SqlEvent =
  | { kind: "create_table"; index: number; match: RegExpMatchArray }
  | { kind: "create_view"; index: number; match: RegExpMatchArray }
  | { kind: "alter_table"; index: number; match: RegExpMatchArray }
  | { kind: "drop"; index: number; match: RegExpMatchArray }
  | { kind: "rename_table"; index: number; match: RegExpMatchArray };

// Applies a repo's SQL DDL in migration order (files in path order — timestamped migration directories sort
// chronologically — and statements in text order): CREATE TABLE/VIEW, ALTER TABLE ADD/DROP/RENAME COLUMN,
// ALTER TABLE RENAME TO, RENAME TABLE, DROP TABLE/VIEW. Identifiers follow Postgres rules (see
// normalizeSqlIdentifier): quoted ones keep their case, so a Prisma migration's "User" and the Prisma
// model User are one DATA object, and a table a later migration dropped is not a DATA object.
export function discoverDataInventoryFromSql(repoRoot: string): DataInventoryDiscoveryResult {
  const sqlFiles = walkSqlFiles(repoRoot);
  const byQualified = new Map<string, RepoDataObject>();
  const attributesByKey = new Map<string, RepoDataAttribute>();
  const unknowns: DataInventoryUnknown[] = [];
  const createTable = new RegExp(String.raw`\bcreate\s+(?:(?:global\s+|local\s+)?(?:temporary|temp|unlogged)\s+)?table\s+(?:if\s+not\s+exists\s+)?(${SQL_NAME})`, "gi");
  const createView = new RegExp(String.raw`\bcreate\s+(?:or\s+replace\s+)?(materialized\s+)?view\s+(?:if\s+not\s+exists\s+)?(${SQL_NAME})`, "gi");
  const alterTable = new RegExp(String.raw`\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(${SQL_NAME})\s+([^;]+)`, "gi");
  const dropObject = new RegExp(String.raw`\bdrop\s+(table|view|materialized\s+view)\s+(?:if\s+exists\s+)?(${SQL_NAME}(?:\s*,\s*${SQL_NAME})*)`, "gi");
  const renameTable = new RegExp(String.raw`\brename\s+table\s+(${SQL_NAME})\s+to\s+(${SQL_NAME})`, "gi");
  const temporaryTable = /\bcreate\s+(?:(?:global\s+|local\s+)?(?:temporary|temp)\s+)table\b/i;

  const dropAttributesOf = (qualifiedName: string): void => {
    for (const [key, attribute] of attributesByKey) if (attribute.parent_qualified_name === qualifiedName) attributesByKey.delete(key);
  };
  const renameObject = (from: { schemaName: string; objectName: string; qualifiedName: string }, toRaw: string, fileRef: string, loc: { line: number; column: number }, snippet: string): boolean => {
    const object = byQualified.get(from.qualifiedName);
    const parsedTo = parseSqlName(toRaw);
    if (!object || !parsedTo) return false;
    // ALTER TABLE ... RENAME TO takes an unqualified name; the table keeps its schema.
    const schemaName = toRaw.includes(".") ? parsedTo.schemaName : from.schemaName;
    const qualifiedName = `${schemaName}.${parsedTo.objectName}`;
    byQualified.delete(from.qualifiedName);
    const evidenceId = `data-inventory:evidence:${hash(`${fileRef}:${loc.line}:${loc.column}:${from.qualifiedName}->${qualifiedName}`)}`;
    const renamed: RepoDataObject = {
      ...object,
      data_object_id: `repo-data:${object.object_kind}:${hash(qualifiedName)}`,
      schema_name: schemaName,
      object_name: parsedTo.objectName,
      qualified_name: qualifiedName,
      evidence_refs: [...object.evidence_refs, evidenceId],
      provenance: [...object.provenance, { evidence_id: evidenceId, source_file_ref: fileRef, startLine: loc.line, startColumn: loc.column, discoveryMethod: "alter_table_rename_ddl", rawSqlSnippet: safeSnippet(snippet) }],
    };
    byQualified.set(qualifiedName, renamed);
    for (const [key, attribute] of [...attributesByKey]) {
      if (attribute.parent_qualified_name !== from.qualifiedName) continue;
      attributesByKey.delete(key);
      const newKey = `${qualifiedName}.${attribute.attribute_name}`;
      attributesByKey.set(newKey, { ...attribute, attribute_id: `repo-data-attr:${hash(newKey)}`, parent_data_object_id: renamed.data_object_id, parent_qualified_name: qualifiedName });
    }
    return true;
  };

  for (const fullPath of sqlFiles) {
    const text = fs.readFileSync(fullPath, "utf8");
    const fileRef = repoRel(repoRoot, fullPath);
    if (isDownMigration(fileRef)) {
      unknowns.push({
        id: `unknown:data-inventory:${hash(fileRef)}`,
        kind: "sql_schema_file",
        source: fileRef,
        reason: "down_migration_not_applied",
        evidenceRefs: [`repo-file:${fileRef}`],
        status: "unknown",
        consequence: "A down migration reverts its up migration and is not part of the applied schema; its DDL does not create or remove DATA objects.",
      });
      continue;
    }
    // Match DDL on a copy with comments, string literals and dollar-quoted bodies blanked (same indexes):
    // skipping matches that START in a comment is not enough, because a greedy statement match that starts
    // in a comment swallows the real statement after it (vaultwarden's "-- ALTER TABLE new_X RENAME TO X").
    const code = maskSqlNonCode(text);
    const events: SqlEvent[] = [
      ...[...code.matchAll(createTable)].map((match) => ({ kind: "create_table" as const, index: match.index || 0, match })),
      ...[...code.matchAll(createView)].map((match) => ({ kind: "create_view" as const, index: match.index || 0, match })),
      ...[...code.matchAll(alterTable)].map((match) => ({ kind: "alter_table" as const, index: match.index || 0, match })),
      ...[...code.matchAll(dropObject)].map((match) => ({ kind: "drop" as const, index: match.index || 0, match })),
      ...[...code.matchAll(renameTable)].map((match) => ({ kind: "rename_table" as const, index: match.index || 0, match })),
    ].sort((a, b) => a.index - b.index);
    let foundInFile = 0;
    for (const event of events) {
      const match = event.match;
      const index = event.index;
      const loc = lineColumnAt(text, index);
      if (event.kind === "create_table") {
        // Temporary tables live for one session; they are not part of the schema.
        if (temporaryTable.test(match[0])) { foundInFile += 1; continue; }
        const parsedName = parseSqlName(match[1] || "");
        if (!parsedName) continue;
        const evidenceId = `data-inventory:evidence:${hash(`${fileRef}:${loc.line}:${loc.column}:${parsedName.qualifiedName}`)}`;
        const openParen = code.indexOf("(", index + match[0].length);
        const asSelectIndex = code.slice(index, Math.min(code.length, index + 300)).search(/\bas\s+select\b/i);
        const discoveryMethod = asSelectIndex >= 0 && (openParen < 0 || asSelectIndex < openParen - index) ? "create_table_as_select_ddl" : "create_table_ddl";
        const parent = addObject({ byQualified, ...parsedName, objectKind: "table", evidenceId, fileRef, loc, discoveryMethod, rawSqlSnippet: match[0] });
        if (openParen >= 0 && discoveryMethod === "create_table_ddl") {
          const closeParen = findMatchingParen(code, openParen);
          if (closeParen > openParen) {
            const body = code.slice(openParen + 1, closeParen);
            for (const definition of splitTopLevelComma(body)) {
              const column = parseColumnDefinition(definition);
              if (!column) continue;
              const columnIndex = code.indexOf(definition.trim(), openParen);
              const columnLoc = lineColumnAt(text, columnIndex >= 0 ? columnIndex : openParen);
              addAttribute({
                attributesByKey, parent, name: column.name, rawType: column.rawType, nullable: column.nullable, primaryKey: column.primaryKey,
                evidenceId: `data-inventory:evidence:${hash(`${fileRef}:${columnLoc.line}:${columnLoc.column}:${parent.qualified_name}.${column.name}`)}`,
                fileRef, loc: columnLoc, discoveryMethod: "create_table_column", rawSqlSnippet: definition,
              });
            }
          }
        }
        foundInFile += 1;
      } else if (event.kind === "create_view") {
        const parsedName = parseSqlName(match[2] || "");
        if (!parsedName) continue;
        const objectKind: RepoDataObject["object_kind"] = match[1] ? "materialized_view" : "view";
        const evidenceId = `data-inventory:evidence:${hash(`${fileRef}:${loc.line}:${loc.column}:${parsedName.qualifiedName}:${objectKind}`)}`;
        addObject({ byQualified, ...parsedName, objectKind, evidenceId, fileRef, loc, discoveryMethod: objectKind === "materialized_view" ? "create_materialized_view_ddl" : "create_view_ddl", rawSqlSnippet: match[0] });
        foundInFile += 1;
      } else if (event.kind === "drop") {
        const objectKind: RepoDataObject["object_kind"] = /^table$/i.test(match[1] || "") ? "table" : /materialized/i.test(match[1] || "") ? "materialized_view" : "view";
        for (const rawName of splitTopLevelComma(match[2] || "")) {
          const parsedName = parseSqlName(rawName.trim());
          if (!parsedName) continue;
          const existing = byQualified.get(parsedName.qualifiedName);
          foundInFile += 1;
          if (!existing || existing.object_kind !== objectKind) continue;
          byQualified.delete(parsedName.qualifiedName);
          dropAttributesOf(parsedName.qualifiedName);
          unknowns.push({
            id: `unknown:data-inventory:dropped:${hash(`${fileRef}:${loc.line}:${parsedName.qualifiedName}`)}`,
            kind: "sql_dropped_table",
            source: `${fileRef}:${loc.line}`,
            reason: "sql_table_dropped_by_later_migration",
            evidenceRefs: [...existing.evidence_refs, `repo-file:${fileRef}`],
            status: "unknown",
            consequence: `${parsedName.qualifiedName} was created by an earlier migration and dropped here; it is not a DATA object of the current schema.`,
          });
        }
      } else if (event.kind === "rename_table") {
        const from = parseSqlName(match[1] || "");
        if (from && renameObject(from, match[2] || "", fileRef, loc, match[0])) foundInFile += 1;
      } else {
        const parsedName = parseSqlName(match[1] || "");
        if (!parsedName) continue;
        // One ALTER TABLE may carry several comma-separated actions (Prisma emits ADD COLUMN a, ADD COLUMN b).
        for (const rawAction of splitTopLevelComma(match[2] || "")) {
          const action = rawAction.trim();
          const renameTo = action.match(new RegExp(String.raw`^rename\s+to\s+(${SQL_NAME})`, "i"));
          if (renameTo) {
            if (renameObject(parsedName, renameTo[1] || "", fileRef, loc, match[0])) foundInFile += 1;
            continue;
          }
          const renameColumn = action.match(new RegExp(String.raw`^rename\s+(?:column\s+)?(?!to\b)(${SQL_IDENT})\s+to\s+(${SQL_IDENT})`, "i"));
          if (renameColumn) {
            const fromName = normalizeSqlIdentifier(renameColumn[1] || "");
            const toName = normalizeSqlIdentifier(renameColumn[2] || "");
            const key = `${parsedName.qualifiedName}.${fromName}`;
            const attribute = attributesByKey.get(key);
            if (attribute && toName) {
              attributesByKey.delete(key);
              const newKey = `${parsedName.qualifiedName}.${toName}`;
              attributesByKey.set(newKey, { ...attribute, attribute_id: `repo-data-attr:${hash(newKey)}`, attribute_name: toName });
            }
            foundInFile += 1;
            continue;
          }
          const dropColumn = action.match(new RegExp(String.raw`^drop\s+(?:column\s+)?(?!constraint\b|index\b|primary\b|foreign\b|default\b|not\b)(?:if\s+exists\s+)?(${SQL_IDENT})`, "i"));
          if (dropColumn) {
            attributesByKey.delete(`${parsedName.qualifiedName}.${normalizeSqlIdentifier(dropColumn[1] || "")}`);
            foundInFile += 1;
            continue;
          }
          const addColumn = action.match(new RegExp(String.raw`^add\s+(?:column\s+)?(?!constraint\b|primary\b|foreign\b|unique\b|check\b|exclude\b|index\b|key\b)(?:if\s+not\s+exists\s+)?(${SQL_IDENT})\s+([\s\S]+)$`, "i"));
          if (!addColumn) continue;
          const columnRaw = addColumn[1] || "";
          const columnRest = (addColumn[2] || "").trim();
          if (!columnRaw || !columnRest) continue;
          const evidenceId = `data-inventory:evidence:${hash(`${fileRef}:${loc.line}:${loc.column}:${parsedName.qualifiedName}:alter-add-column`)}`;
          const parent = addObject({ byQualified, ...parsedName, objectKind: "table", evidenceId, fileRef, loc, discoveryMethod: "alter_table_add_column_ddl", rawSqlSnippet: match[0] });
          // Pass the raw (possibly quoted) identifier so parseColumnDefinition applies the same folding rule.
          const parsedColumn = parseColumnDefinition(`${columnRaw} ${columnRest}`);
          if (parsedColumn) {
            addAttribute({
              attributesByKey, parent, name: parsedColumn.name, rawType: parsedColumn.rawType, nullable: parsedColumn.nullable, primaryKey: parsedColumn.primaryKey,
              evidenceId: `data-inventory:evidence:${hash(`${fileRef}:${loc.line}:${loc.column}:${parent.qualified_name}.${parsedColumn.name}`)}`,
              fileRef, loc, discoveryMethod: "alter_table_add_column", rawSqlSnippet: match[0],
            });
          }
          foundInFile += 1;
        }
      }
    }
    if (foundInFile === 0) {
      const reason = classifySqlFileWithoutObject(fileRef, text);
      unknowns.push({
        id: `unknown:data-inventory:${hash(fileRef)}`,
        kind: "sql_schema_file",
        source: fileRef,
        reason,
        evidenceRefs: [`repo-file:${fileRef}`],
        status: "unknown",
        consequence: "No DATA objects were discovered from this file; this does not imply the file defines no DATA objects.",
      });
    }
  }

  const objects = [...byQualified.values()].sort((a, b) => a.qualified_name.localeCompare(b.qualified_name));
  const attributes = [...attributesByKey.values()].sort((a, b) => a.parent_qualified_name.localeCompare(b.parent_qualified_name) || a.attribute_name.localeCompare(b.attribute_name));
  const unknownReasonCounts = unknowns.reduce<Record<string, number>>((acc, row) => {
    acc[row.reason] = (acc[row.reason] || 0) + 1;
    return acc;
  }, {});
  return {
    objects,
    attributes,
    unknowns,
    report: {
      schemaVersion: "akasha.data_inventory_report.v0",
      generatedFromSourceReadOnly: true,
      objectCount: objects.length,
      attributeCount: attributes.length,
      sqlFileCount: sqlFiles.length,
      unknownCount: unknowns.length,
      unknownReasonCounts,
      supportedDdlSubset: [
        "CREATE TABLE name",
        "CREATE TABLE schema.name",
        "CREATE TABLE IF NOT EXISTS name",
        "quoted identifiers",
        "CREATE TABLE ... AS SELECT with static table name",
        "CREATE VIEW name",
        "CREATE MATERIALIZED VIEW name",
        "ALTER TABLE name ADD COLUMN column type",
        "ALTER TABLE ONLY name ADD COLUMN column type",
        "ALTER TABLE name ADD/DROP/RENAME COLUMN (comma-separated actions)",
        "ALTER TABLE name RENAME TO new_name / RENAME TABLE a TO b (applied in migration order)",
        "DROP TABLE / DROP VIEW (applied in migration order; dropped objects are not DATA objects)",
        "unquoted identifiers fold to lower case; quoted identifiers keep their case (Postgres rules)",
        "down migrations are not applied",
        "basic CREATE TABLE column extraction",
      ],
      caveats: [
        "Static SQL DDL evidence only.",
        "No DATA object discovered does not prove no DATA object exists.",
        "Seed, test, policy-only, dynamic, and procedural SQL do not create DATA objects without static schema evidence.",
        "Functions, triggers, procedural SQL, and vendor-specific DDL are out of scope for v0.",
      ],
    },
  };
}
