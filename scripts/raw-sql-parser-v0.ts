export type RawSqlOperationKind = "read" | "create" | "update" | "delete" | "unknown";

export type StaticSqlTarget = {
  operation: RawSqlOperationKind;
  schemaName: string;
  objectName: string;
  qualifiedName: string;
};

export type RawSqlUnknownKind =
  | "dynamic_sql_identifier"
  | "template_interpolation_affects_identifier"
  | "unsupported_sql_shape"
  | "cte_sql_deferred"
  | "subquery_sql_deferred"
  | "no_sql_target_parse";

// Postgres identifier rules: an unquoted identifier folds to lower case; a quoted one ("User", and the
// MySQL/MSSQL quoted forms `User` / [User]) keeps its case exactly. Lowercasing quoted identifiers split
// every Prisma table into a MixedCase model star and a lowercase SQL twin.
export function normalizeSqlIdentifier(value: string): string {
  const trimmed = value.trim();
  const quoted = trimmed.match(/^"((?:[^"]|"")+)"$/) || trimmed.match(/^`([^`]+)`$/) || trimmed.match(/^\[([^\]]+)\]$/);
  if (quoted) return quoted[1]!.replace(/""/g, "\"");
  return trimmed.replace(/^["'`[]+|["'`\]]+$/g, "").toLowerCase();
}

// One lookup for every SQL-literal dispatcher, keyed by the same normalization the inventory used, so
// "User" and user are different tables and neither overwrites the other.
export function dataObjectLookupByQualifiedName<T extends { qualified_name?: string; schema_name?: string; object_name: string }>(objects: T[]): Map<string, T & { schema_name: string; qualified_name: string }> {
  const out = new Map<string, T & { schema_name: string; qualified_name: string }>();
  for (const row of objects) {
    const schema = row.schema_name || "public";
    const qualified = String(row.qualified_name || `${schema}.${row.object_name}`);
    if (!out.has(qualified)) out.set(qualified, { ...row, schema_name: schema, qualified_name: qualified });
  }
  return out;
}

export function extractSqlOperationKind(sql: string): RawSqlOperationKind {
  const compact = compactSql(sql);
  if (/^\s*select\b/i.test(compact)) return "read";
  if (/^\s*insert\s+into\b/i.test(compact)) return "create";
  if (/^\s*update\b/i.test(compact)) return "update";
  if (/^\s*delete\s+from\b/i.test(compact)) return "delete";
  return "unknown";
}

export function operationBridgeKind(operation: RawSqlOperationKind):
  | "raw_sql_reads_table"
  | "raw_sql_inserts_table"
  | "raw_sql_updates_table"
  | "raw_sql_deletes_table"
  | "unknown" {
  if (operation === "read") return "raw_sql_reads_table";
  if (operation === "create") return "raw_sql_inserts_table";
  if (operation === "update") return "raw_sql_updates_table";
  if (operation === "delete") return "raw_sql_deletes_table";
  return "unknown";
}

export function classifyDynamicSqlUnknown(kind: "python_f_string" | "template_target" | "dynamic" | "unsupported"): RawSqlUnknownKind {
  if (kind === "template_target") return "template_interpolation_affects_identifier";
  if (kind === "unsupported") return "unsupported_sql_shape";
  return "dynamic_sql_identifier";
}

export function parseStaticSqlTarget(sql: string): StaticSqlTarget | null {
  const compact = compactSql(sql);
  if (isCteSql(compact) || isSubqueryFromSql(compact)) return null;
  const patterns: Array<[RawSqlOperationKind, RegExp]> = [
    ["read", /^\s*select\b[\s\S]*?\bfrom\s+((?:"[^"]+"|[a-zA-Z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[a-zA-Z_][\w$]*))?)/i],
    ["create", /^\s*insert\s+into\s+((?:"[^"]+"|[a-zA-Z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[a-zA-Z_][\w$]*))?)/i],
    ["update", /^\s*update\s+((?:"[^"]+"|[a-zA-Z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[a-zA-Z_][\w$]*))?)/i],
    ["delete", /^\s*delete\s+from\s+((?:"[^"]+"|[a-zA-Z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[a-zA-Z_][\w$]*))?)/i],
  ];
  for (const [operation, pattern] of patterns) {
    const match = compact.match(pattern);
    if (!match) continue;
    const parts = match[1]!.split(".").map((part) => normalizeSqlIdentifier(part));
    const schemaName = parts.length > 1 ? parts[0]! : "public";
    const objectName = parts.length > 1 ? parts[1]! : parts[0]!;
    if (!schemaName || !objectName) return null;
    return { operation, schemaName, objectName, qualifiedName: `${schemaName}.${objectName}` };
  }
  return null;
}

export function classifyStaticSqlParseFailure(sql: string): RawSqlUnknownKind {
  const compact = compactSql(sql);
  if (isCteSql(compact)) return "cte_sql_deferred";
  if (isSubqueryFromSql(compact)) return "subquery_sql_deferred";
  if (/^\s*(select|insert\s+into|update|delete\s+from)\b/i.test(compact)) return "no_sql_target_parse";
  return "unsupported_sql_shape";
}

function compactSql(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--.*$/gm, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isCteSql(compact: string): boolean {
  return /^\s*with\b/i.test(compact);
}

function isSubqueryFromSql(compact: string): boolean {
  return /^\s*select\b[\s\S]*?\bfrom\s*\(/i.test(compact);
}
