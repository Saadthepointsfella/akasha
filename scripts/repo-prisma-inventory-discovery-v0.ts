import { createHash } from "node:crypto";
import type { DataInventoryDiscoveryResult, DataInventoryUnknown, RepoDataAttribute, RepoDataObject } from "./repo-data-inventory-discovery-v0";
import { readPrismaSchemaFiles } from "./lib/prisma-schema-files-v0";

const PRISMA_SCALARS = new Set(["String", "Int", "BigInt", "Float", "Decimal", "Boolean", "DateTime", "Json", "Bytes"]);

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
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

function safeSnippet(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 160);
}

function stripLineComment(line: string): string {
  return line.replace(/\/\/.*$/, "");
}

function extractQuotedAnnotation(text: string, name: "@map" | "@@map" | "@@schema"): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Prisma accepts both @@map("t") and the named-argument form @@map(name: "t").
  const match = text.match(new RegExp(`${escaped}\\(\\s*(?:name\\s*:\\s*)?"([^"]+)"\\s*[,)]`));
  return match?.[1];
}

function normalizePrismaName(value: string): string {
  return value.trim().replace(/^"|"$/g, "");
}

function parseModelBlocks(text: string): Array<{ modelName: string; body: string; startIndex: number; rawBlock: string }> {
  const out: Array<{ modelName: string; body: string; startIndex: number; rawBlock: string }> = [];
  const re = /\bmodel\s+([A-Za-z_][\w]*)\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    const modelName = match[1]!;
    const bodyStart = re.lastIndex;
    let depth = 1;
    let i = bodyStart;
    for (; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    if (depth !== 0) break;
    out.push({
      modelName,
      body: text.slice(bodyStart, i),
      startIndex: match.index,
      rawBlock: text.slice(match.index, i + 1),
    });
    re.lastIndex = i + 1;
  }
  return out;
}

function parsePrismaField(line: string): {
  fieldName: string;
  rawType: string;
  baseType: string;
  isList: boolean;
  nullable: boolean;
  attributes: string;
} | null {
  const trimmed = stripLineComment(line).trim();
  if (!trimmed || trimmed.startsWith("@@")) return null;
  const match = trimmed.match(/^([A-Za-z_][\w]*)\s+([A-Za-z_][\w]*(?:\[\])?\??)\s*(.*)$/);
  if (!match?.[1] || !match[2]) return null;
  const rawType = match[2];
  return {
    fieldName: match[1],
    rawType,
    baseType: rawType.replace(/\[\]|\?/g, ""),
    isList: rawType.includes("[]"),
    nullable: rawType.endsWith("?"),
    attributes: (match[3] || "").trim(),
  };
}

function unknown(input: { fileRef: string; reason: string; evidenceId: string; kind?: string; source?: string; consequence?: string }): DataInventoryUnknown {
  return {
    id: `unknown:prisma-inventory:${hash(`${input.fileRef}:${input.reason}:${input.evidenceId}`)}`,
    kind: input.kind || "prisma_schema",
    source: input.source || input.fileRef,
    reason: input.reason,
    evidenceRefs: [input.evidenceId],
    status: "unknown",
    consequence: input.consequence || "This Prisma schema surface was not converted to DATA inventory in v0; this does not imply absence.",
  };
}

function addPrismaObject(input: {
  objectsByQualified: Map<string, RepoDataObject>;
  schemaName: string;
  objectName: string;
  fileRef: string;
  loc: { line: number; column: number };
  evidenceId: string;
  rawBlock: string;
}): RepoDataObject {
  const qualifiedName = `${input.schemaName}.${input.objectName}`;
  const provenance = {
    evidence_id: input.evidenceId,
    source_file_ref: input.fileRef,
    startLine: input.loc.line,
    startColumn: input.loc.column,
    discoveryMethod: "prisma_schema_model" as const,
    rawPrismaSnippet: safeSnippet(input.rawBlock),
  };
  const existing = input.objectsByQualified.get(qualifiedName);
  if (existing) {
    if (!existing.evidence_refs.includes(input.evidenceId)) existing.evidence_refs.push(input.evidenceId);
    existing.provenance.push(provenance);
    existing.source_family = existing.source_family === "sql_ddl" ? "sql_ddl" : "prisma_schema";
    return existing;
  }
  const object: RepoDataObject = {
    data_object_id: `repo-data:table:${hash(qualifiedName)}`,
    schema_name: input.schemaName,
    object_name: input.objectName,
    qualified_name: qualifiedName,
    object_kind: "table",
    ray_eligible: true,
    evidence_refs: [input.evidenceId],
    provenance: [provenance],
    source_family: "prisma_schema",
  };
  input.objectsByQualified.set(qualifiedName, object);
  return object;
}

function addPrismaAttribute(input: {
  attributesByKey: Map<string, RepoDataAttribute>;
  parent: RepoDataObject;
  fieldName: string;
  columnName: string;
  rawType: string;
  nullable: boolean;
  primaryKey: boolean;
  fileRef: string;
  loc: { line: number; column: number };
  evidenceId: string;
  rawLine: string;
}): void {
  const key = `${input.parent.qualified_name}.${input.columnName}`;
  const provenance = {
    evidence_id: input.evidenceId,
    source_file_ref: input.fileRef,
    startLine: input.loc.line,
    startColumn: input.loc.column,
    discoveryMethod: "prisma_schema_scalar_field" as const,
    rawPrismaSnippet: safeSnippet(input.rawLine),
  };
  const existing = input.attributesByKey.get(key);
  if (existing) {
    if (!existing.evidence_refs.includes(input.evidenceId)) existing.evidence_refs.push(input.evidenceId);
    existing.provenance.push(provenance);
    return;
  }
  input.attributesByKey.set(key, {
    schema_version: "akasha.repo_data_attribute.v0",
    attribute_id: `repo-data-attr:${hash(key)}`,
    parent_data_object_id: input.parent.data_object_id,
    parent_qualified_name: input.parent.qualified_name,
    attribute_name: input.columnName,
    raw_type: input.rawType,
    nullable: input.nullable,
    primary_key: input.primaryKey,
    evidence_refs: [input.evidenceId],
    provenance: [provenance],
    source_family: "prisma_schema",
  });
}

export function discoverDataInventoryFromPrisma(repoRoot: string): DataInventoryDiscoveryResult {
  const schemaFiles = readPrismaSchemaFiles(repoRoot);
  // A field typed with a model declared in another file of the same schema is still a relation.
  const modelNamesByRoot = new Map<string, Set<string>>();
  for (const file of schemaFiles) {
    const names = modelNamesByRoot.get(file.root) ?? new Set<string>();
    for (const model of parseModelBlocks(file.text)) names.add(model.modelName);
    modelNamesByRoot.set(file.root, names);
  }
  const objectsByQualified = new Map<string, RepoDataObject>();
  const attributesByKey = new Map<string, RepoDataAttribute>();
  const unknowns: DataInventoryUnknown[] = [];
  let enumBlockCount = 0;
  let compositeBlockCount = 0;

  for (const { rel: fileRef, root, text } of schemaFiles) {
    enumBlockCount += [...text.matchAll(/\benum\s+[A-Za-z_][\w]*\s*\{/g)].length;
    compositeBlockCount += [...text.matchAll(/\btype\s+[A-Za-z_][\w]*\s*\{/g)].length;
    const models = parseModelBlocks(text);
    const modelNames = modelNamesByRoot.get(root)!;
    if (models.length === 0) {
      // A datasource-only file of a multi-file schema is normal; only a schema with no model at all is unknown.
      if (modelNames.size === 0) unknowns.push(unknown({ fileRef, reason: "prisma_schema_no_models", evidenceId: `repo-file:${fileRef}` }));
      continue;
    }
    for (const model of models) {
      const modelLoc = lineColumnAt(text, model.startIndex);
      const objectName = normalizePrismaName(extractQuotedAnnotation(model.body, "@@map") || model.modelName);
      const schemaName = normalizePrismaName(extractQuotedAnnotation(model.body, "@@schema") || "public");
      const modelEvidenceId = `data-inventory:prisma-model:${hash(`${fileRef}:${modelLoc.line}:${modelLoc.column}:${schemaName}.${objectName}`)}`;
      const parent = addPrismaObject({
        objectsByQualified,
        schemaName,
        objectName,
        fileRef,
        loc: modelLoc,
        evidenceId: modelEvidenceId,
        rawBlock: model.rawBlock,
      });
      const modelStartBodyIndex = model.startIndex + model.rawBlock.indexOf("{") + 1;
      for (const rawLine of model.body.split(/\r?\n/)) {
        const parsed = parsePrismaField(rawLine);
        if (!parsed) continue;
        const rawLineIndex = text.indexOf(rawLine, modelStartBodyIndex);
        const lineLoc = lineColumnAt(text, rawLineIndex >= 0 ? rawLineIndex : model.startIndex);
        const fieldEvidenceId = `data-inventory:prisma-field:${hash(`${fileRef}:${lineLoc.line}:${lineLoc.column}:${parent.qualified_name}.${parsed.fieldName}`)}`;
        if (modelNames.has(parsed.baseType) || parsed.attributes.includes("@relation")) {
          unknowns.push(unknown({
            fileRef,
            source: `${fileRef}:${lineLoc.line}`,
            reason: "prisma_relation_field_not_column",
            evidenceId: fieldEvidenceId,
            kind: "prisma_relation_field",
            consequence: "Relation-only Prisma fields are not emitted as DB columns without scalar column evidence.",
          }));
          continue;
        }
        if (parsed.isList || !PRISMA_SCALARS.has(parsed.baseType)) {
          unknowns.push(unknown({
            fileRef,
            source: `${fileRef}:${lineLoc.line}`,
            reason: parsed.isList ? "prisma_list_field_deferred" : "prisma_unsupported_field_type",
            evidenceId: fieldEvidenceId,
            kind: "prisma_field",
            consequence: "This Prisma field was not emitted as a DATA attribute because v0 only maps scalar column evidence.",
          }));
          continue;
        }
        const columnName = normalizePrismaName(extractQuotedAnnotation(parsed.attributes, "@map") || parsed.fieldName);
        addPrismaAttribute({
          attributesByKey,
          parent,
          fieldName: parsed.fieldName,
          columnName,
          rawType: parsed.rawType,
          nullable: parsed.nullable,
          primaryKey: /(?:^|\s)@id\b/.test(parsed.attributes),
          fileRef,
          loc: lineLoc,
          evidenceId: fieldEvidenceId,
          rawLine,
        });
      }
    }
    if (enumBlockCount > 0) {
      unknowns.push(unknown({ fileRef, reason: "prisma_enum_blocks_not_data_objects", evidenceId: `repo-file:${fileRef}:enum`, kind: "prisma_enum_block" }));
    }
    if (compositeBlockCount > 0) {
      unknowns.push(unknown({ fileRef, reason: "prisma_composite_type_blocks_deferred", evidenceId: `repo-file:${fileRef}:type`, kind: "prisma_composite_type_block" }));
    }
  }

  const objects = [...objectsByQualified.values()].sort((a, b) => a.qualified_name.localeCompare(b.qualified_name));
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
      sqlFileCount: 0,
      unknownCount: unknowns.length,
      unknownReasonCounts,
      supportedDdlSubset: [
        "Prisma model blocks",
        "model @@map(\"table_name\")",
        "model @@schema(\"schema_name\")",
        "scalar Prisma fields",
        "field @map(\"column_name\")",
        "field @id",
        "nullable field marker ?",
      ],
      caveats: [
        "Static Prisma schema evidence only.",
        "No Prisma model discovered does not prove no DATA object exists.",
        "Relation-only fields are not emitted as DB columns.",
        "Enums, composite types, dynamic datasource URLs, migrations, and runtime Prisma behavior are out of scope for v0.",
      ],
    },
  };
}
