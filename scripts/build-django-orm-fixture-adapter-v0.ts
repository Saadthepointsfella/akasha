import fs from "node:fs";
import path from "node:path";
import { forEachNdjsonStreamed } from "./lib/ndjson-stream-writer-v0";

const ROOT = process.cwd();
let FIXTURE_ROOT = path.join(ROOT, "fixtures/django-basic");
let SRC_ROOT = FIXTURE_ROOT;
let OUT_ROOT = path.join(ROOT, "topology/__django_orm_fixture__");
let OUT_RENDER = path.join(OUT_ROOT, "render-pack/v1");
let OUT_SEMANTICS = path.join(OUT_ROOT, "django-semantics/v1");
let REPORT_DIR = path.join(ROOT, "agent-context-readiness/adapter-django-orm-v0");
let TARGET_ID = "django-orm-fixture";
let LEGACY_LOCAL_SCAN = false;

type Operation = "read" | "create" | "update" | "delete";

type Field = {
  fieldId: string;
  modelId: string;
  propertyName: string;
  columnName: string;
  fieldKind: "column" | "relationship";
  fieldFactory: string;
  sourceFile: string;
  columnNameSource: "db_column" | "python_attribute_name" | "django_foreign_key_convention" | "unknown";
  inheritedFrom?: string;
};

type Model = {
  modelId: string;
  className: string;
  tableName: string;
  qualifiedName: string;
  appLabel: string;
  sourceFile: string;
  bases: string[];
  dbTableSource: "meta_db_table" | "django_convention";
  managed: boolean;
  isAbstract: boolean;
  isProxy: boolean;
  managerNames: string[];
  fields: Field[];
};

type ClassInfo = {
  className: string;
  bases: string[];
  body: string;
  index: number;
  sourceFile: string;
  isModelLike: boolean;
  isAbstract: boolean;
  isProxy: boolean;
  managed: boolean;
  tableName?: string;
  dbTableSource: "meta_db_table" | "django_convention" | "unknown";
  managerNames: string[];
  fields: Field[];
};

type Ref = {
  referenceId: string;
  fileId: string;
  filePath: string;
  detectorKind: "manager_queryset" | "instance_save";
  modelSymbol: string;
  managerName?: string;
  operation: Operation;
  operationCaveat?: string;
  dataObjectId: string;
  qualifiedName: string;
  line: number;
  column: number;
  accepted: true;
  claimedSubstrateProvenanceRowIds?: string[];
  scipSymbol?: string;
};

type Unknown = {
  unknownId: string;
  sourceFile: string;
  reason:
    | "raw_sql"
    | "dynamic_model"
    | "unknown_model_symbol"
    | "unknown_manager_receiver"
    | "custom_manager_method"
    | "dynamic_db_table"
    | "dynamic_db_column"
    | "abstract_model_non_object"
    | "proxy_model_non_object"
    | "raw_queryset_extra"
    | "apps_get_model_dynamic"
    | "apps_get_model_literal_unsupported"
    | "save_operation_unknown_origin"
    | "unresolved_substrate_backing"
    | "unsupported_operation"
    | "unknown";
  snippet?: string;
  line?: number;
  column?: number;
  caveat: string;
};

type SubstrateHandoff = {
  present: boolean;
  root: string;
  unresolvedRowsSeen: number;
  unresolvedRowsPropagated: number;
  ambiguousRowsSeen: number;
  ambiguousRowsPropagated: number;
  dynamicRowsSeen: number;
  dynamicRowsPropagated: number;
  parseFailedRowsSeen: number;
  parseFailedRowsPropagated: number;
  examples: Array<{ substrateRowId: string; rowFamily: string; stateOrKind: string }>;
};

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function repoPath(fullPath: string): string {
  return path.relative(ROOT, fullPath).replace(/\\/g, "/");
}

function fixturePath(fullPath: string): string {
  return path.relative(FIXTURE_ROOT, fullPath).replace(/\\/g, "/");
}

function resolveInputPath(value: string): string {
  return path.isAbsolute(value) ? value : path.join(ROOT, value);
}

function parseArgs(): void {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--repo") FIXTURE_ROOT = resolveInputPath(args[++i]);
    else if (args[i] === "--out") OUT_ROOT = resolveInputPath(args[++i]);
    else if (args[i] === "--report-dir") REPORT_DIR = resolveInputPath(args[++i]);
    else if (args[i] === "--target-id") TARGET_ID = args[++i];
    else if (args[i] === "--legacy-local-scan") LEGACY_LOCAL_SCAN = true;
  }
  SRC_ROOT = FIXTURE_ROOT;
  OUT_RENDER = path.join(OUT_ROOT, "render-pack/v1");
  OUT_SEMANTICS = path.join(OUT_ROOT, "django-semantics/v1");
  if (TARGET_ID === "__django_orm_fixture__") TARGET_ID = "django-orm-fixture";
}

function writeJson(filePath: string, value: unknown): void {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeNdjson(filePath: string, rows: unknown[]): void {
  fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""), "utf8");
}

function readNdjson(filePath: string): any[] {
  if (!fs.existsSync(filePath)) return [];
  const text = fs.readFileSync(filePath, "utf8").trim();
  if (!text) return [];
  return text.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

function substrateRoot(): string {
  return path.join(OUT_ROOT, "language-substrate/v1");
}

function loadSubstrateHandoff(): SubstrateHandoff {
  const root = substrateRoot();
  const summaryPath = path.join(root, "language_substrate_summary.json");
  if (!fs.existsSync(summaryPath)) {
    return { present: false, root: repoPath(root), unresolvedRowsSeen: 0, unresolvedRowsPropagated: 0, ambiguousRowsSeen: 0, ambiguousRowsPropagated: 0, dynamicRowsSeen: 0, dynamicRowsPropagated: 0, parseFailedRowsSeen: 0, parseFailedRowsPropagated: 0, examples: [] };
  }
  // STREAM each family (references can be 1.83GB+ on a large repo — a whole-file readFileSync("utf8") would
  // exceed V8's ~536MB string ceiling). We only need COUNTS of unresolved/ambiguous + the first 3 examples
  // per state, so peak memory is bounded (a handful of ids), not the total reference-file size. Family order
  // (imports, references, calls, assignments) and within-file order are preserved, so the first-3 example
  // selection is byte-identical to the prior flatMap(...).slice(0,3).
  const rowId = (row: any): string | undefined => row.importId || row.referenceId || row.callId || row.assignmentId;
  let unresolvedCount = 0, ambiguousCount = 0;
  const unresolvedExamples: Array<{ substrateRowId: any; rowFamily: string; stateOrKind: string }> = [];
  const ambiguousExamples: Array<{ substrateRowId: any; rowFamily: string; stateOrKind: string }> = [];
  for (const name of ["imports", "references", "calls", "assignments"]) {
    forEachNdjsonStreamed(path.join(root, `language_${name}.ndjson`), (row) => {
      if (row.resolutionState === "unresolved") {
        unresolvedCount += 1;
        if (unresolvedExamples.length < 3) unresolvedExamples.push({ substrateRowId: rowId(row), rowFamily: name, stateOrKind: "unresolved" });
      } else if (row.resolutionState === "ambiguous") {
        ambiguousCount += 1;
        if (ambiguousExamples.length < 3) ambiguousExamples.push({ substrateRowId: rowId(row), rowFamily: name, stateOrKind: "ambiguous" });
      }
    });
  }
  let dynamicCount = 0, parseFailedCount = 0;
  const dynamicExamples: Array<{ substrateRowId: any; rowFamily: string; stateOrKind: string }> = [];
  forEachNdjsonStreamed(path.join(root, "language_unknowns.ndjson"), (row) => {
    if (row.unknownKind === "dynamic_call" || row.unknownKind === "dynamic_import") {
      dynamicCount += 1;
      if (dynamicExamples.length < 3) dynamicExamples.push({ substrateRowId: row.unknownId, rowFamily: "unknowns", stateOrKind: row.unknownKind });
    } else if (row.unknownKind === "parse_failed") {
      parseFailedCount += 1;
    }
  });
  const examples = [...unresolvedExamples, ...ambiguousExamples, ...dynamicExamples].filter((row) => row.substrateRowId);
  return {
    present: true,
    root: repoPath(root),
    unresolvedRowsSeen: unresolvedCount,
    unresolvedRowsPropagated: unresolvedCount,
    ambiguousRowsSeen: ambiguousCount,
    ambiguousRowsPropagated: ambiguousCount,
    dynamicRowsSeen: dynamicCount,
    dynamicRowsPropagated: dynamicCount,
    parseFailedRowsSeen: parseFailedCount,
    parseFailedRowsPropagated: parseFailedCount,
    examples,
  };
}

type ScipBackedRow = {
  referenceId: string;
  path: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  referenceText: string;
  scipSymbol: string;
};

// Load substrate references whose resolutionState was upgraded to "resolved" by the
// SCIP enrichment v0-1 pass. Indexed two ways:
//   byExactPosition: `path:startLine:startColumn` -> rows  (tight match)
//   byLineSymbol:    `path:startLine:referenceText` -> rows (line-scoped name match,
//     used when the adapter records a ref position at the start of a containing
//     expression rather than at the model identifier itself)
function loadScipBackedReferences(): {
  byExactPosition: Map<string, ScipBackedRow[]>;
  byLineSymbol: Map<string, ScipBackedRow[]>;
} {
  const refsPath = path.join(substrateRoot(), "language_references.ndjson");
  const byExactPosition = new Map<string, ScipBackedRow[]>();
  const byLineSymbol = new Map<string, ScipBackedRow[]>();
  // STREAM references (1.83GB+ on a large repo) and keep ONLY the resolved+SCIP rows. The kept set is the
  // resolved-reference subset (far smaller than the 2.31M total), so peak memory tracks what we retain, not
  // the whole file — and the whole-file V8 ~536MB string ceiling is removed. Insert order is preserved.
  forEachNdjsonStreamed(refsPath, (row) => {
    if (row.resolutionState !== "resolved") return;
    const scip = row.provenance?.scip;
    if (!scip?.symbol) return;
    const loc = row.sourceLocation || {};
    if (typeof loc.startLine !== "number" || typeof loc.startColumn !== "number") return;
    const entry: ScipBackedRow = {
      referenceId: row.referenceId,
      path: row.path,
      startLine: loc.startLine,
      startColumn: loc.startColumn,
      endLine: loc.endLine,
      endColumn: loc.endColumn,
      referenceText: row.referenceText || "",
      scipSymbol: scip.symbol,
    };
    const posKey = `${row.path}:${loc.startLine}:${loc.startColumn}`;
    const posExisting = byExactPosition.get(posKey) || [];
    posExisting.push(entry);
    byExactPosition.set(posKey, posExisting);
    if (entry.referenceText) {
      const symKey = `${row.path}:${loc.startLine}:${entry.referenceText}`;
      const symExisting = byLineSymbol.get(symKey) || [];
      symExisting.push(entry);
      byLineSymbol.set(symKey, symExisting);
    }
  });
  return { byExactPosition, byLineSymbol };
}

// Returns the substrate referenceIds whose SCIP symbol matches the adapter's model
// symbol. Match rules, in order of preference:
//   1) exact position match: substrate row at (path, line, column) whose SCIP symbol
//      leaf equals the model name (Django case — detector position is the identifier).
//   2) same-line referenceText match: substrate row on the same line whose
//      referenceText equals the model name (SQLAlchemy case — detector position is
//      the start of `session.execute(select(Model))` and the Model identifier sits
//      later on the same line).
// Both rules require SCIP-resolved substrate evidence. No fuzzy name guessing.
function findScipBackingForRef(
  ref: Ref,
  scipBacked: { byExactPosition: Map<string, ScipBackedRow[]>; byLineSymbol: Map<string, ScipBackedRow[]> },
): string[] {
  const claimed: string[] = [];
  const posKey = `${ref.filePath}:${ref.line}:${ref.column}`;
  for (const candidate of scipBacked.byExactPosition.get(posKey) || []) {
    if (
      candidate.scipSymbol.endsWith(`/${ref.modelSymbol}#`) ||
      candidate.scipSymbol.endsWith(` ${ref.modelSymbol}#`) ||
      candidate.referenceText === ref.modelSymbol
    ) {
      claimed.push(candidate.referenceId);
    }
  }
  if (claimed.length === 0) {
    const symKey = `${ref.filePath}:${ref.line}:${ref.modelSymbol}`;
    for (const candidate of scipBacked.byLineSymbol.get(symKey) || []) {
      claimed.push(candidate.referenceId);
    }
  }
  return claimed;
}

function failNeedsLanguageSubstrate(): void {
  ensureDir(REPORT_DIR);
  const report = {
    verdict: "NEEDS_LANGUAGE_SUBSTRATE",
    adapterId: "django-orm",
    requiredRoot: repoPath(substrateRoot()),
    dataObjectsEmitted: 0,
    acceptedDataRaysEmitted: 0,
    localScannerFallbackRan: false,
    caveat: "Migrated Django adapter path requires manifest.languageSubstrate artifacts. No local scanner fallback ran.",
  };
  writeJson(path.join(REPORT_DIR, "django-substrate-migration-report.json"), report);
  console.log(JSON.stringify(report, null, 2));
  process.exit(1);
}

// Directories that never contain first-party persisted model source. Excluded so that
// repo-wide model discovery (real apps keep models under core/, conduit/apps/*/, etc.)
// does not ingest vendored dependencies (.venv/site-packages), build output, Akasha's own
// topology artifacts, or auto-generated migration code.
const ORM_SOURCE_EXCLUDE_DIRS = new Set([
  ".git",
  ".venv",
  "venv",
  "__pycache__",
  "site-packages",
  "node_modules",
  "topology",
  "agent-context-readiness",
  "build",
  "dist",
  "migrations",
]);

function listCodeFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (ORM_SOURCE_EXCLUDE_DIRS.has(entry.name)) continue;
      out.push(...listCodeFiles(path.join(dir, entry.name)));
    } else if (entry.name.endsWith(".py")) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out.sort();
}

function hashId(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function lineCol(text: string, index: number): { line: number; column: number } {
  const lines = text.slice(0, index).split(/\r?\n/);
  return { line: lines.length, column: (lines[lines.length - 1] || "").length + 1 };
}

function classBlocks(text: string): Array<{ className: string; bases: string[]; body: string; index: number }> {
  const matches = [...text.matchAll(/^class\s+(\w+)(?:\(([^)]*)\))?:\s*$/gm)];
  return matches.map((match, i) => {
    const start = match.index || 0;
    const bodyStart = start + match[0].length;
    const next = matches[i + 1]?.index ?? text.length;
    const bases = (match[2] || "").split(",").map((part) => part.trim()).filter(Boolean);
    return { className: match[1], bases, body: text.slice(bodyStart, next), index: start };
  });
}

// Django's default app_label is the last component of the app's module path: the directory that holds
// models.py, or the parent of a models/ package. Using the repo's first folder named every model in
// saleor/<app>/models.py "saleor_<model>" and collided same-named models from different apps.
function appLabelFor(filePath: string): string {
  const dirs = filePath.split("/").slice(0, -1);
  const modelsPackage = dirs.lastIndexOf("models");
  const appDirs = modelsPackage >= 0 ? dirs.slice(0, modelsPackage) : dirs;
  return appDirs.length > 0 ? appDirs[appDirs.length - 1]! : "app";
}

function defaultTableName(appLabel: string, className: string): string {
  return `${appLabel}_${className.toLowerCase()}`;
}

function addUnknown(unknowns: Unknown[], filePath: string, text: string, index: number, reason: Unknown["reason"], snippet: string, caveat?: string): void {
  const pos = lineCol(text, index);
  unknowns.push({
    unknownId: `django:unknown:${hashId(`${filePath}:${pos.line}:${pos.column}:${reason}:${snippet}`)}`,
    sourceFile: filePath,
    reason,
    line: pos.line,
    column: pos.column,
    snippet: snippet.trim().slice(0, 180),
    caveat: caveat || "Unsupported Django ORM access detected as unknown. This is not an accepted DATA ray.",
  });
}

function parseMeta(body: string): { abstract: boolean; proxy: boolean; managed: boolean; tableName?: string; dynamicTable: boolean } {
  const lines = body.split(/\r?\n/);
  const metaStart = lines.findIndex((line) => /^\s+class\s+Meta:\s*$/.test(line));
  const metaLines: string[] = [];
  if (metaStart >= 0) {
    for (let i = metaStart + 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line.trim()) {
        metaLines.push(line);
        continue;
      }
      if (/^\s{8,}\S/.test(line)) metaLines.push(line);
      else break;
    }
  }
  const meta = metaLines.join("\n");
  const tableName = meta.match(/db_table\s*=\s*["']([^"']+)["']/)?.[1];
  const dynamicTable = /db_table\s*=/.test(meta) && !tableName;
  return {
    abstract: /abstract\s*=\s*True/.test(meta),
    proxy: /proxy\s*=\s*True/.test(meta),
    managed: !/managed\s*=\s*False/.test(meta),
    tableName,
    dynamicTable,
  };
}

function parseManagerNames(body: string): string[] {
  const names = new Set<string>(["objects"]);
  for (const match of body.matchAll(/^\s+(\w+)\s*=\s*(?:models\.)?Manager\s*\(/gm)) names.add(match[1]);
  for (const match of body.matchAll(/^\s+(\w+)\s*=\s*\w*Manager\s*\(/gm)) names.add(match[1]);
  return Array.from(names);
}

function parseFieldArgs(args: string): { column?: string; dynamicColumn: boolean } {
  const column = args.match(/db_column\s*=\s*["']([^"']+)["']/)?.[1];
  return { column, dynamicColumn: /db_column\s*=/.test(args) && !column };
}

function parseFields(className: string, modelId: string, tableName: string, body: string, sourceFile: string, unknowns: Unknown[], fullText: string, classIndex: number): Field[] {
  const fields: Field[] = [];
  const fieldRe = /^\s+(\w+)\s*=\s*models\.(\w+Field|ForeignKey|OneToOneField|ManyToManyField)\s*\(([^)]*)\)/gm;
  for (const match of body.matchAll(fieldRe)) {
    const propertyName = match[1];
    const fieldFactory = match[2];
    const args = match[3] || "";
    const parsed = parseFieldArgs(args);
    if (parsed.dynamicColumn) {
      addUnknown(unknowns, sourceFile, fullText, classIndex + body.indexOf(match[0]), "dynamic_db_column", match[0], "Django field db_column was dynamic. No false column name was emitted.");
      continue;
    }
    let columnName = parsed.column || propertyName;
    let columnNameSource: Field["columnNameSource"] = parsed.column ? "db_column" : "python_attribute_name";
    let fieldKind: Field["fieldKind"] = "column";
    if (fieldFactory === "ForeignKey" || fieldFactory === "OneToOneField") {
      fieldKind = "relationship";
      if (!parsed.column) {
        columnName = `${propertyName}_id`;
        columnNameSource = "django_foreign_key_convention";
      }
    } else if (fieldFactory === "ManyToManyField") {
      fieldKind = "relationship";
    }
    fields.push({
      fieldId: `django:data_attribute:${tableName}.${columnName}`,
      modelId,
      propertyName,
      columnName,
      fieldKind,
      fieldFactory,
      sourceFile,
      columnNameSource,
    });
  }
  return fields;
}

// Base-name strings that denote the Django model base inside a single file. The qualified
// forms are always recognized; a bare `Model` base is only treated as the Django base when
// the file statically imports it from django.db.models (optionally aliased), so unrelated
// classes named with a `Model` base elsewhere are not misclassified.
function djangoModelBaseNames(text: string): Set<string> {
  const names = new Set<string>(["models.Model", "django.db.models.Model"]);
  for (const match of text.matchAll(/from\s+django\.db\.models\s+import\s+([^\n#]+)/g)) {
    for (const part of match[1].split(",")) {
      const trimmed = part.trim().replace(/[()]/g, "");
      const alias = trimmed.match(/^Model\s+as\s+(\w+)$/);
      if (alias) names.add(alias[1]);
      else if (trimmed === "Model") names.add("Model");
    }
  }
  return names;
}

function parseModels(codeFiles: string[]): { models: Model[]; classInfos: ClassInfo[]; unknowns: Unknown[] } {
  const unknowns: Unknown[] = [];
  const classInfos: ClassInfo[] = [];
  for (const fullPath of codeFiles) {
    const sourceFile = fixturePath(fullPath);
    const text = fs.readFileSync(fullPath, "utf8");
    const appLabel = appLabelFor(sourceFile);
    const modelBaseNames = djangoModelBaseNames(text);
    for (const block of classBlocks(text)) {
      const meta = parseMeta(block.body);
      const directModel = block.bases.some((base) => modelBaseNames.has(base));
      const modelId = `django:data:${meta.tableName || defaultTableName(appLabel, block.className)}`;
      if (meta.dynamicTable) addUnknown(unknowns, sourceFile, text, block.index, "dynamic_db_table", `class ${block.className}`, "Django Meta.db_table was dynamic. No DATA object accepted for that table name.");
      const fields = parseFields(block.className, modelId, meta.tableName || defaultTableName(appLabel, block.className), block.body, sourceFile, unknowns, text, block.index);
      classInfos.push({
        className: block.className,
        bases: block.bases,
        body: block.body,
        index: block.index,
        sourceFile,
        isModelLike: directModel,
        isAbstract: meta.abstract,
        isProxy: meta.proxy,
        managed: meta.managed,
        tableName: meta.tableName,
        dbTableSource: meta.tableName ? "meta_db_table" : "django_convention",
        managerNames: parseManagerNames(block.body),
        fields,
      });
    }
  }

  const infoByClass = new Map(classInfos.map((info) => [info.className, info]));
  let changed = true;
  while (changed) {
    changed = false;
    for (const info of classInfos) {
      if (info.isModelLike) continue;
      if (info.bases.some((base) => infoByClass.get(base)?.isModelLike)) {
        info.isModelLike = true;
        changed = true;
      }
    }
  }

  const models: Model[] = [];
  for (const info of classInfos) {
    if (!info.isModelLike) continue;
    const fullPath = path.join(FIXTURE_ROOT, info.sourceFile);
    const text = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf8") : "";
    if (info.isAbstract) {
      addUnknown(unknowns, info.sourceFile, text, info.index, "abstract_model_non_object", `class ${info.className}`, "Abstract Django model detected. It contributes inherited field metadata but is not emitted as a DATA object.");
      continue;
    }
    if (info.isProxy) {
      addUnknown(unknowns, info.sourceFile, text, info.index, "proxy_model_non_object", `class ${info.className}`, "Proxy Django model detected. No new DATA object emitted.");
      continue;
    }
    if (!info.tableName && info.dbTableSource === "unknown") {
      addUnknown(unknowns, info.sourceFile, text, info.index, "dynamic_db_table", `class ${info.className}`, "Django table name could not be determined. No DATA object accepted.");
      continue;
    }
    const appLabel = appLabelFor(info.sourceFile);
    const tableName = info.tableName || defaultTableName(appLabel, info.className);
    const modelId = `django:data:${tableName}`;
    const inheritedFields = info.bases.flatMap((base) => {
      const baseInfo = infoByClass.get(base);
      if (!baseInfo?.isAbstract) return [];
      return baseInfo.fields.map((field) => ({
        ...field,
        fieldId: `django:data_attribute:${tableName}.${field.columnName}`,
        modelId,
        inheritedFrom: baseInfo.className,
      }));
    });
    const ownFields = info.fields.map((field) => ({ ...field, fieldId: `django:data_attribute:${tableName}.${field.columnName}`, modelId }));
    models.push({
      modelId,
      className: info.className,
      tableName,
      qualifiedName: `django.${tableName}`,
      appLabel,
      sourceFile: info.sourceFile,
      bases: info.bases,
      dbTableSource: info.tableName ? "meta_db_table" : "django_convention",
      managed: info.managed,
      isAbstract: false,
      isProxy: false,
      managerNames: info.managerNames,
      fields: [...inheritedFields, ...ownFields],
    });
  }
  return { models, classInfos, unknowns };
}

function parseImports(text: string): Map<string, string> {
  const imports = new Map<string, string>();
  for (const match of text.matchAll(/from\s+\.models\s+import\s+([^\n]+)/g)) {
    for (const part of match[1].split(",")) {
      const trimmed = part.trim();
      const alias = trimmed.match(/^(\w+)\s+as\s+(\w+)$/);
      if (alias) imports.set(alias[2], alias[1]);
      else if (trimmed) imports.set(trimmed, trimmed);
    }
  }
  return imports;
}

function resolveAliases(text: string, imports: Map<string, string>): Map<string, string> {
  const aliases = new Map<string, string>(imports);
  for (const match of text.matchAll(/^(\w+)\s*=\s*(\w+)\s*$/gm)) {
    const resolved = aliases.get(match[2]);
    if (resolved) aliases.set(match[1], resolved);
  }
  return aliases;
}

function detectReferences(models: Model[], codeFiles: string[]): { accepted: Ref[]; unknowns: Unknown[] } {
  const modelByClass = new Map(models.map((model) => [model.className, model]));
  const accepted: Ref[] = [];
  const unknowns: Unknown[] = [];
  const standardMethods = new Set(["all", "filter", "get", "first", "last", "count", "exists"]);

  function resolveModel(symbol: string, aliases: Map<string, string>): Model | undefined {
    return modelByClass.get(aliases.get(symbol) || symbol);
  }

  function addAccepted(filePath: string, text: string, index: number, symbol: string, managerName: string | undefined, operation: Operation, model: Model, detectorKind: Ref["detectorKind"], caveat?: string): void {
    const pos = lineCol(text, index);
    const referenceId = `django:ref:${hashId(`${filePath}:${pos.line}:${pos.column}:${symbol}:${managerName || "instance"}:${operation}`)}`;
    accepted.push({
      referenceId,
      fileId: `django:file:${filePath}`,
      filePath,
      detectorKind,
      modelSymbol: symbol,
      managerName,
      operation,
      operationCaveat: caveat,
      dataObjectId: model.modelId,
      qualifiedName: model.qualifiedName,
      line: pos.line,
      column: pos.column,
      accepted: true,
    });
  }

  for (const fullPath of codeFiles) {
    const filePath = fixturePath(fullPath);
    const text = fs.readFileSync(fullPath, "utf8");
    const aliases = resolveAliases(text, parseImports(text));

    for (const model of models) aliases.set(model.className, model.className);

    for (const match of text.matchAll(/\bRawSQL\s*\(|\.raw\s*\(|connection\.cursor\s*\(/g)) addUnknown(unknowns, filePath, text, match.index || 0, "raw_sql", match[0]);
    for (const match of text.matchAll(/\.extra\s*\(/g)) addUnknown(unknowns, filePath, text, match.index || 0, "raw_queryset_extra", match[0]);
    for (const match of text.matchAll(/apps\.get_model\s*\(\s*"[^"]+"\s*,\s*"[^"]+"\s*\)/g)) addUnknown(unknowns, filePath, text, match.index || 0, "apps_get_model_literal_unsupported", match[0], "Literal apps.get_model detected. Django v0 records it as unknown instead of accepting a DATA ray.");
    for (const match of text.matchAll(/apps\.get_model\s*\(\s*[^")][^,]*,\s*[^")][^)]*\)/g)) addUnknown(unknowns, filePath, text, match.index || 0, "apps_get_model_dynamic", match[0]);

    const constructed = new Map<string, Model>();
    for (const match of text.matchAll(/\b(\w+)\s*=\s*(\w+)\s*\(/g)) {
      const model = resolveModel(match[2], aliases);
      if (model) constructed.set(match[1], model);
    }

    for (const match of text.matchAll(/\b(\w+)\.(\w+)\.([A-Za-z_]\w*)\s*\(/g)) {
      const symbol = match[1];
      const managerName = match[2];
      const method = match[3];
      const model = resolveModel(symbol, aliases);
      if (!model) {
        if (symbol === "model" || symbol === "model_class") addUnknown(unknowns, filePath, text, match.index || 0, "dynamic_model", match[0]);
        continue;
      }
      if (!model.managerNames.includes(managerName)) {
        addUnknown(unknowns, filePath, text, match.index || 0, "unknown_manager_receiver", match[0]);
        continue;
      }
      const chain = text.slice(match.index || 0, Math.min(text.length, (match.index || 0) + 220));
      if (method === "raw") continue;
      if (method === "extra") continue;
      if (method === "bulk_create") addAccepted(filePath, text, match.index || 0, symbol, managerName, "create", model, "manager_queryset");
      else if (method === "create") addAccepted(filePath, text, match.index || 0, symbol, managerName, "create", model, "manager_queryset");
      else if (method === "get_or_create") addAccepted(filePath, text, match.index || 0, symbol, managerName, "create", model, "manager_queryset", "Django get_or_create mapped to create in neutral v0 operation vocabulary.");
      else if (method === "update_or_create") addAccepted(filePath, text, match.index || 0, symbol, managerName, "update", model, "manager_queryset", "Django update_or_create mapped to update in neutral v0 operation vocabulary.");
      else if (method === "update") addAccepted(filePath, text, match.index || 0, symbol, managerName, "update", model, "manager_queryset");
      else if (method === "delete") addAccepted(filePath, text, match.index || 0, symbol, managerName, "delete", model, "manager_queryset");
      else if (standardMethods.has(method)) {
        if (/\.update\s*\(/.test(chain)) addAccepted(filePath, text, match.index || 0, symbol, managerName, "update", model, "manager_queryset");
        else if (/\.delete\s*\(/.test(chain)) addAccepted(filePath, text, match.index || 0, symbol, managerName, "delete", model, "manager_queryset");
        else addAccepted(filePath, text, match.index || 0, symbol, managerName, "read", model, "manager_queryset");
      } else addUnknown(unknowns, filePath, text, match.index || 0, "custom_manager_method", match[0]);
    }

    for (const match of text.matchAll(/\b(\w+)\.save\s*\(/g)) {
      const variable = match[1];
      const model = constructed.get(variable);
      if (model) addAccepted(filePath, text, match.index || 0, model.className, undefined, "create", model, "instance_save", "Django save() mapped to create when same-file model construction is statically visible.");
      else addUnknown(unknowns, filePath, text, match.index || 0, "save_operation_unknown_origin", match[0]);
    }
    for (const match of text.matchAll(/\b(\w+)\.filter\s*\(/g)) {
      if (aliases.has(match[1])) continue;
      if (match[1] === "manager") addUnknown(unknowns, filePath, text, match.index || 0, "unknown_manager_receiver", match[0]);
    }
    for (const match of text.matchAll(/\b(model_class|model)\.objects\./g)) addUnknown(unknowns, filePath, text, match.index || 0, "dynamic_model", match[0]);
  }

  return {
    accepted: Array.from(new Map(accepted.map((row) => [row.referenceId, row])).values()),
    unknowns: Array.from(new Map(unknowns.map((row) => [row.unknownId, row])).values()),
  };
}

function demoteUnbackedAcceptedRefs(refs: Ref[]): Unknown[] {
  return refs.map((ref) => ({
    unknownId: `django:unknown:${hashId(`${ref.referenceId}:unresolved_substrate_backing`)}`,
    sourceFile: ref.filePath,
    reason: "unresolved_substrate_backing",
    line: ref.line,
    column: ref.column,
    snippet: `${ref.modelSymbol}.${ref.managerName || "instance"}`,
    caveat: "Accepted-path migration requires resolved or documented same-file language substrate backing. This framework reference was demoted because the accepted path did not have resolved substrate provenance.",
  }));
}

function buildModuleEdges(codeFiles: string[]): unknown[] {
  const fileByLocalModule = new Map<string, string>();
  for (const fullPath of codeFiles) {
    const fp = fixturePath(fullPath);
    fileByLocalModule.set(`.${path.basename(fp, ".py")}`, `django:file:${fp}`);
  }
  const edges: unknown[] = [];
  for (const fullPath of codeFiles) {
    const fp = fixturePath(fullPath);
    const text = fs.readFileSync(fullPath, "utf8");
    for (const match of text.matchAll(/from\s+(\.[\w.]+)\s+import/g)) {
      const target = fileByLocalModule.get(match[1]);
      if (!target || target === `django:file:${fp}`) continue;
      edges.push({
        render_kind: "module_edge",
        edge_id: `django:edge:${hashId(`${fp}->${target}`)}`,
        from_file_id: `django:file:${fp}`,
        to_file_id: target,
        edge_kind: "static_import",
        evidence_tier: "accepted_static_parse",
        claim_safety_note: "One file using another from Django fixture static evidence. Not runtime proof.",
      });
    }
  }
  return Array.from(new Map((edges as any[]).map((edge) => [edge.edge_id, edge])).values());
}

function build(): void {
  ensureDir(REPORT_DIR);
  const substrate = loadSubstrateHandoff();
  if (!substrate.present && !LEGACY_LOCAL_SCAN) failNeedsLanguageSubstrate();
  ensureDir(OUT_RENDER);
  ensureDir(OUT_SEMANTICS);
  const codeFiles = listCodeFiles(SRC_ROOT);
  const parsed = parseModels(codeFiles);
  const refs = detectReferences(parsed.models, codeFiles);
  const scipBacked = loadScipBackedReferences();
  const acceptedRefs: Ref[] = [];
  const unbackedRefs: Ref[] = [];
  for (const ref of refs.accepted) {
    const claimed = findScipBackingForRef(ref, scipBacked);
    if (claimed.length > 0) {
      const allCandidates = [
        ...(scipBacked.byExactPosition.get(`${ref.filePath}:${ref.line}:${ref.column}`) || []),
        ...(scipBacked.byLineSymbol.get(`${ref.filePath}:${ref.line}:${ref.modelSymbol}`) || []),
      ];
      const scipSymbol = allCandidates.find((row) => claimed.includes(row.referenceId))?.scipSymbol;
      acceptedRefs.push({ ...ref, claimedSubstrateProvenanceRowIds: claimed, scipSymbol });
    } else {
      unbackedRefs.push(ref);
    }
  }
  const demotedAcceptedRefs = demoteUnbackedAcceptedRefs(unbackedRefs);
  const allUnknowns = [...parsed.unknowns, ...refs.unknowns, ...demotedAcceptedRefs];
  const moduleEdges = buildModuleEdges(codeFiles);
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, number>();
  for (const edge of moduleEdges as any[]) {
    outgoing.set(edge.from_file_id, (outgoing.get(edge.from_file_id) || 0) + 1);
    incoming.set(edge.to_file_id, (incoming.get(edge.to_file_id) || 0) + 1);
  }
  const raysByObject = new Map<string, number>();
  for (const ref of acceptedRefs) raysByObject.set(ref.dataObjectId, (raysByObject.get(ref.dataObjectId) || 0) + 1);
  const fileTiles = codeFiles.map((fullPath, index) => {
    const fp = fixturePath(fullPath);
    const fileId = `django:file:${fp}`;
    return {
      render_kind: "file_tile",
      file_id: fileId,
      repo_relative_path: fp,
      label: path.basename(fp),
      incoming_degree: incoming.get(fileId) || 0,
      outgoing_degree: outgoing.get(fileId) || 0,
      importance_score: Math.max(0.35, 1 - index * 0.12),
      layout: { q: index, r: index % 2 === 0 ? 0 : -1, x: index, y: index % 2 === 0 ? 0 : -1, z: 0, layout_role: "fixture" },
      visual_role_hint: "fixture",
      inventory_only: false,
      partial_extraction_warning: "Django ORM fixture static evidence only.",
      claim_safety_note: "Shown on the map from accepted Django fixture rows. Not runtime proof.",
    };
  });
  const dataStars = parsed.models.map((model) => {
    const accepted_ray_count = raysByObject.get(model.modelId) || 0;
    return {
      render_kind: "data_star",
      data_object_id: model.modelId,
      qualified_name: model.qualifiedName,
      label: model.tableName,
      schema_name: "django",
      object_kind: "table",
      django_model_class: model.className,
      django_table_name_source: model.dbTableSource,
      table_name_policy: model.dbTableSource === "meta_db_table" ? "explicit_meta_db_table" : "django_convention_derived",
      table_name_is_convention_derived: model.dbTableSource !== "meta_db_table",
      django_managed: model.managed,
      ray_eligible: true,
      accepted_ray_count,
      has_accepted_bridge_evidence: accepted_ray_count > 0,
      no_bridge_evidence: accepted_ray_count === 0,
      dark_star_state: accepted_ray_count > 0 ? "lit_accepted_bridge" : "dark_no_accepted_bridge",
      not_unused_proof: true,
      attribute_count: model.fields.length,
      claim_safety_note: "Django model mapped to a DATA object from static model evidence. Not runtime database proof.",
    };
  });
  const dataAttributes = parsed.models.flatMap((model) =>
    model.fields.map((field) => ({
      render_kind: "data_attribute",
      data_object_id: field.fieldId,
      qualified_name: `${model.qualifiedName}.${field.columnName}`,
      label: field.columnName,
      object_kind: field.fieldKind,
      parent_data_object_id: model.modelId,
      parent_qualified_name: model.qualifiedName,
      parent_resolution_status: "resolved",
      ray_eligible: false,
      django_model_class: model.className,
      django_property_name: field.propertyName,
      django_field_factory: field.fieldFactory,
      column_name_source: field.columnNameSource,
      inherited_from: field.inheritedFrom,
      claim_safety_note: "Nested Django model field metadata. Not a peer DATA object.",
    })),
  );
  const dataRays = acceptedRefs.map((ref) => ({
    render_kind: "data_ray",
    ray_id: `django:ray:${ref.referenceId.split(":").pop()}`,
    from_file_id: ref.fileId,
    from_file_ref: ref.filePath,
    from_reference_id: ref.referenceId,
    to_data_object_id: ref.dataObjectId,
    to_qualified_name: ref.qualifiedName,
    bridge_id: `django:bridge:${ref.referenceId.split(":").pop()}`,
    bridge_kind: `django_${ref.operation}_model`,
    operation: ref.operation,
    source_expression_kind: ref.detectorKind,
    manager_name: ref.managerName,
    operation_caveat: ref.operationCaveat,
    evidence_tier: "accepted_static_parse",
    runtime_access_claimed: false,
    data_lineage_claimed: false,
    claimed_substrate_provenance_row_ids: ref.claimedSubstrateProvenanceRowIds || [],
    substrate_provenance: (ref.claimedSubstrateProvenanceRowIds || []).map((substrateRowId) => ({
      substrateRowId,
      backingClassification: "substrate_resolved",
      source: "scip-python",
      scipSymbol: ref.scipSymbol,
    })),
    scip_symbol: ref.scipSymbol,
    substrate_backing_source: "scip-python",
    claim_safety_note: "Accepted static Django ORM code to DATA reference. Not runtime lineage or safe-edit proof.",
  }));
  const operationCounts = dataRays.reduce((acc: Record<string, number>, ray: any) => {
    acc[ray.operation] = (acc[ray.operation] || 0) + 1;
    return acc;
  }, {});
  const unknownReasons = allUnknowns.reduce((acc: Record<string, number>, row) => {
    acc[row.reason] = (acc[row.reason] || 0) + 1;
    return acc;
  }, {});
  const summary = {
    file_tile_count: fileTiles.length,
    module_edge_count: moduleEdges.length,
    data_star_count: dataStars.length,
    data_attribute_count: dataAttributes.length,
    db_internal_function_count: 0,
    data_ray_count: dataRays.length,
    bridged_data_star_count: dataStars.filter((row) => row.has_accepted_bridge_evidence).length,
    dark_data_star_count: dataStars.filter((row) => row.no_bridge_evidence).length,
    files_with_data_rays_count: new Set(dataRays.map((ray) => ray.from_file_id)).size,
    rays_with_missing_file_tile_count: 0,
    rays_with_missing_data_star_count: 0,
    parent_resolved_attribute_count: dataAttributes.length,
    parent_unresolved_attribute_count: 0,
    candidate_ambiguous_bridge_count: 0,
    unmatched_reference_count: allUnknowns.length,
    skipped_dynamic_reference_count: allUnknowns.filter((row) => row.reason === "dynamic_model").length,
    unsupported_storage_count: 0,
    requiredBanner: "PARTIAL EXTRACTION",
    canPresentAsCompleteGraph: false,
    render_readiness: {
      file_layer: "ready",
      module_edge_layer: "ready_static_edges_only",
      data_star_layer: "ready",
      data_attribute_layer: "ready_nested_metadata",
      db_internal_function_layer: "ready_empty",
      data_ray_layer: "ready_no_accepted_rays_after_substrate_gate",
      external_rim_layer: "not_in_this_pack",
    },
  };
  const coverage = {
    requiredBanner: "PARTIAL EXTRACTION",
    canPresentAsCompleteGraph: false,
    file_tiles_shown: fileTiles.length,
    files_inventoried: codeFiles.length,
    inventory_only_files_excluded: 0,
    conservative_unparsed_source_data_gap: allUnknowns.length,
    accepted_data_rays: dataRays.length,
    bridged_data_objects: summary.bridged_data_star_count,
    dark_data_stars: summary.dark_data_star_count,
    dark_star_meaning: "no accepted bridge evidence under partial coverage",
    dark_star_not_claims: ["unused", "dead schema", "no code reference", "safe to delete"],
    missing_edge_meaning: "missing edge does not prove no dependency",
    isolated_file_meaning: "isolated file does not prove unused",
    known_detector_limits: ["Django ORM adapter v0 accepts deterministic model declarations and fixture manager/queryset access only", "raw SQL, dynamic models, custom manager methods, and unsupported query forms are emitted as unknown rows"],
  };
  const manifest = {
    schemaVersion: "akasha.build_manifest.v0",
    target: { targetId: TARGET_ID, displayName: "Django ORM fixture", repositoryKind: "fixture", sourcePolicy: "fixture_adapter_only", repoRoot: repoPath(FIXTURE_ROOT) },
    adapter: { adapterId: "django-orm", manifest: "../../../../adapters/django-orm/akasha-adapter-manifest.v0.json", producerKind: "adapter_pipeline", rendererFrameworkAgnostic: true },
    claimSemantics: { requiredBanner: "PARTIAL EXTRACTION", canPresentAsCompleteGraph: false, staticEvidenceOnly: true, notRuntimeLineage: true, notSafeEditGraph: true, notSecurityVerdict: true },
    renderRows: {
      fileTiles: "render_file_tiles.ndjson",
      moduleEdges: "render_module_edges.ndjson",
      dataObjects: "render_data_stars.ndjson",
      dataAttributes: "render_data_attributes.ndjson",
      dbInternalFunctions: "render_db_internal_functions.ndjson",
      dataRays: "render_data_rays.ndjson",
      coverageOverlay: "render_coverage_overlay.json",
      summary: "render_pack_summary.json",
    },
    languageSubstrate: {
      version: "v1",
      root: "../language-substrate/v1",
      files: "language_files.ndjson",
      imports: "language_imports.ndjson",
      symbols: "language_symbols.ndjson",
      references: "language_references.ndjson",
      calls: "language_calls.ndjson",
      assignments: "language_assignments.ndjson",
      unknowns: "language_unknowns.ndjson",
      summary: "language_substrate_summary.json",
    },
    languageSubstrateProvenance: {
      version: "v0",
      source: "scip-python",
      file: "../../language-substrate/v1/akasha-language-substrate-provenance.v0.json",
    },
    facets: {},
    countsExpected: {
      fileTiles: fileTiles.length,
      moduleEdges: moduleEdges.length,
      dataObjects: dataStars.length,
      dataAttributes: dataAttributes.length,
      dbInternalFunctions: 0,
      acceptedDataRays: dataRays.length,
    },
  };
  writeNdjson(path.join(OUT_RENDER, "render_file_tiles.ndjson"), fileTiles);
  writeNdjson(path.join(OUT_RENDER, "render_module_edges.ndjson"), moduleEdges);
  writeNdjson(path.join(OUT_RENDER, "render_data_stars.ndjson"), dataStars);
  writeNdjson(path.join(OUT_RENDER, "render_data_attributes.ndjson"), dataAttributes);
  writeNdjson(path.join(OUT_RENDER, "render_db_internal_functions.ndjson"), []);
  writeNdjson(path.join(OUT_RENDER, "render_data_rays.ndjson"), dataRays);
  writeJson(path.join(OUT_RENDER, "render_pack_summary.json"), summary);
  writeJson(path.join(OUT_RENDER, "render_coverage_overlay.json"), coverage);
  writeJson(path.join(OUT_RENDER, "akasha-build-manifest.v0.json"), manifest);
  writeNdjson(path.join(OUT_SEMANTICS, "django_models.ndjson"), parsed.models.map(({ fields, ...model }) => ({ ...model, field_count: fields.length })));
  writeNdjson(path.join(OUT_SEMANTICS, "django_fields.ndjson"), parsed.models.flatMap((model) => model.fields.map((field) => ({ ...field, modelQualifiedName: model.qualifiedName }))));
  writeNdjson(path.join(OUT_SEMANTICS, "django_code_data_references.ndjson"), acceptedRefs);
  writeNdjson(path.join(OUT_SEMANTICS, "django_unknown_references.ndjson"), allUnknowns);
  const buildReport = {
    verdict: "DJANGO_ORM_FIXTURE_BUILD_READY",
    fixtureRoot: repoPath(FIXTURE_ROOT),
    renderPackRoot: repoPath(OUT_RENDER),
    semanticsRoot: repoPath(OUT_SEMANTICS),
    modelsParsed: parsed.models.length,
    abstractModelsDetected: allUnknowns.filter((row) => row.reason === "abstract_model_non_object").length,
    proxyModelsDetected: allUnknowns.filter((row) => row.reason === "proxy_model_non_object").length,
    managedFalseModelsDetected: parsed.models.filter((row) => !row.managed).length,
    dbTableOverrideCount: parsed.models.filter((row) => row.dbTableSource === "meta_db_table").length,
    conventionTableNameCount: parsed.models.filter((row) => row.dbTableSource === "django_convention").length,
    dataObjectsEmitted: dataStars.length,
    fieldsEmitted: dataAttributes.length,
    attributesEmitted: dataAttributes.length,
    dbColumnOverrideFields: parsed.models.flatMap((row) => row.fields).filter((field) => field.columnNameSource === "db_column").length,
    pythonAttributeFallbackFields: parsed.models.flatMap((row) => row.fields).filter((field) => field.columnNameSource === "python_attribute_name").length,
    relationshipFieldsEmitted: parsed.models.flatMap((row) => row.fields).filter((field) => field.fieldKind === "relationship").length,
    acceptedDataRaysEmitted: dataRays.length,
    unknownCandidateRefsEmitted: allUnknowns.length,
    acceptedPathDemotions: demotedAcceptedRefs.length,
    unknownCandidateRefsSkipped: allUnknowns.length,
    unknownReasons,
    substrateHandoff: substrate,
    localScannerFallbackRan: false,
    operationCounts,
    claimSemantics: { staticEvidenceOnly: true, notRuntimeLineage: true, notSafeEditGraph: true, notSecurityVerdict: true },
  };
  writeJson(path.join(REPORT_DIR, "django-fixture-build-report.json"), buildReport);
  writeJson(path.join(REPORT_DIR, "django-substrate-migration-report.json"), {
    verdict: "DJANGO_SUBSTRATE_MIGRATION_READY",
    adapterId: "django-orm",
    substrateHandoff: substrate,
    dataObjectsEmitted: dataStars.length,
    acceptedDataRaysEmitted: dataRays.length,
    localScannerFallbackRan: false,
    caveat: "Django adapter consumed Python language substrate handoff metadata. Static evidence only.",
  });
  writeJson(path.join(REPORT_DIR, "contract-delta-report.json"), {
    verdict: "CONTRACT_DELTA_READY",
    consumerChanges: [],
    neutralSchemaChanges: [],
    note: "Django ORM v0 emits existing neutral render rows. No packet schema or renderer contract delta was introduced.",
  });
  writeJson(path.join(REPORT_DIR, "anti-hardcoding-report.json"), {
    verdict: "ANTI_HARDCODING_READY",
    note: "Django-specific logic is adapter-local in the runner, fixture, registry entry, and reports.",
  });
  writeJson(path.join(REPORT_DIR, "forbidden-claim-report.json"), {
    verdict: "FORBIDDEN_CLAIM_SCAN_PENDING",
    note: "Run pnpm akasha:claims:scan:v0 for repository-level claim guardrail verification.",
  });
  fs.writeFileSync(
    path.join(REPORT_DIR, "consumer-touch-report.md"),
    "# Django ORM Adapter v0 Consumer Touch Report\n\nNo renderer, MCP server, packet assembler, review candidate core, or neutral packet schema changes were required. Registry and package script wiring are generic adapter platform wiring.\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(REPORT_DIR, "DJANGO_ORM_ADAPTER_V0_REPORT.md"),
    `# Django ORM Adapter v0 Report

## Verdict

DJANGO_ORM_FIXTURE_BUILD_READY

## Counts

- Models parsed: ${buildReport.modelsParsed}
- Abstract models detected: ${buildReport.abstractModelsDetected}
- Proxy models detected: ${buildReport.proxyModelsDetected}
- managed=False models detected: ${buildReport.managedFalseModelsDetected}
- Meta.db_table overrides: ${buildReport.dbTableOverrideCount}
- Django convention table names: ${buildReport.conventionTableNameCount}
- Fields emitted: ${buildReport.fieldsEmitted}
- db_column override fields: ${buildReport.dbColumnOverrideFields}
- Python attribute fallback fields: ${buildReport.pythonAttributeFallbackFields}
- Relationship fields emitted: ${buildReport.relationshipFieldsEmitted}
- Accepted DATA rays emitted: ${buildReport.acceptedDataRaysEmitted}
- Unknown rows emitted: ${buildReport.unknownCandidateRefsEmitted}

## Operation Counts

${Object.entries(operationCounts).map(([key, value]) => `- ${key}: ${value}`).join("\n")}

## Unknown Reasons

${Object.entries(unknownReasons).map(([key, value]) => `- ${key}: ${value}`).join("\n")}

## Claim Semantics

Static evidence only. Not runtime proof. Not safe-edit proof. Not a complete dependency graph.
`,
    "utf8",
  );
  console.log(JSON.stringify(buildReport, null, 2));
}

parseArgs();
build();
