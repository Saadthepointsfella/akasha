import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
let FIXTURE_ROOT = path.join(ROOT, "fixtures/sqlalchemy-basic");
let SRC_ROOT = FIXTURE_ROOT;
let OUT_ROOT = path.join(ROOT, "topology/__sqlalchemy_fixture__");
let OUT_RENDER = path.join(OUT_ROOT, "render-pack/v1");
let OUT_SEMANTICS = path.join(OUT_ROOT, "sqlalchemy-semantics/v1");
let REPORT_DIR = path.join(ROOT, "agent-context-readiness/adapter-sqlalchemy-v0");
let TARGET_ID = "sqlalchemy-fixture";
let LEGACY_LOCAL_SCAN = false;

type Model = {
  modelId: string;
  className: string;
  tableName: string;
  qualifiedName: string;
  sourceFile: string;
  declarationKind: "mapped_column" | "legacy_column" | "mixed";
  declarationStyle: "declarative_base_class" | "legacy_declarative_base";
  tableNamePolicy: "explicit_tablename" | "flask_sqlalchemy_auto_derived";
  columns: Column[];
};

type Column = {
  columnId: string;
  modelId: string;
  propertyName: string;
  columnName: string;
  fieldKind: "column" | "relationship";
  sourceFile: string;
  columnNameSource: "positional_string" | "python_attribute_name" | "unknown";
  foreignKey?: string;
};

type Ref = {
  referenceId: string;
  fileId: string;
  filePath: string;
  detectorKind: "orm_query" | "core_statement";
  modelSymbol: string;
  operation: "read" | "create" | "update" | "delete";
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
    | "unknown_session_receiver"
    | "unknown_model_symbol"
    | "reflection_or_automap"
    | "missing_tablename"
    | "dynamic_tablename"
    | "legacy_declarative_base_unsupported"
    | "decorator_mapped_model_unsupported"
    | "unknown_declarative_mapping_style"
    | "dynamic_column_name"
    | "nested_query_form"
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
  OUT_SEMANTICS = path.join(OUT_ROOT, "sqlalchemy-semantics/v1");
  if (TARGET_ID === "__sqlalchemy_fixture__") TARGET_ID = "sqlalchemy-fixture";
}

function writeJson(filePath: string, value: any): void {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeNdjson(filePath: string, rows: any[]): void {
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

function loadScipBackedReferences(): {
  byExactPosition: Map<string, ScipBackedRow[]>;
  byLineSymbol: Map<string, ScipBackedRow[]>;
} {
  const refsPath = path.join(substrateRoot(), "language_references.ndjson");
  const rows = readNdjson(refsPath);
  const byExactPosition = new Map<string, ScipBackedRow[]>();
  const byLineSymbol = new Map<string, ScipBackedRow[]>();
  for (const row of rows) {
    if (row.resolutionState !== "resolved") continue;
    const scip = row.provenance?.scip;
    if (!scip?.symbol) continue;
    const loc = row.sourceLocation || {};
    if (typeof loc.startLine !== "number" || typeof loc.startColumn !== "number") continue;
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
  }
  return { byExactPosition, byLineSymbol };
}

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

function loadSubstrateHandoff(): SubstrateHandoff {
  const root = substrateRoot();
  const summaryPath = path.join(root, "language_substrate_summary.json");
  if (!fs.existsSync(summaryPath)) {
    return { present: false, root: repoPath(root), unresolvedRowsSeen: 0, unresolvedRowsPropagated: 0, ambiguousRowsSeen: 0, ambiguousRowsPropagated: 0, dynamicRowsSeen: 0, dynamicRowsPropagated: 0, parseFailedRowsSeen: 0, parseFailedRowsPropagated: 0, examples: [] };
  }
  const families = [
    { name: "imports", rows: readNdjson(path.join(root, "language_imports.ndjson")) },
    { name: "references", rows: readNdjson(path.join(root, "language_references.ndjson")) },
    { name: "calls", rows: readNdjson(path.join(root, "language_calls.ndjson")) },
    { name: "assignments", rows: readNdjson(path.join(root, "language_assignments.ndjson")) },
  ];
  const unknownRows = readNdjson(path.join(root, "language_unknowns.ndjson"));
  const unresolved = families.flatMap((family) => family.rows.filter((row) => row.resolutionState === "unresolved").map((row) => ({ family: family.name, row })));
  const ambiguous = families.flatMap((family) => family.rows.filter((row) => row.resolutionState === "ambiguous").map((row) => ({ family: family.name, row })));
  const dynamic = unknownRows.filter((row) => row.unknownKind === "dynamic_call" || row.unknownKind === "dynamic_import");
  const parseFailed = unknownRows.filter((row) => row.unknownKind === "parse_failed");
  const examples = [
    ...unresolved.slice(0, 3).map((entry) => ({ substrateRowId: entry.row.importId || entry.row.referenceId || entry.row.callId || entry.row.assignmentId, rowFamily: entry.family, stateOrKind: "unresolved" })),
    ...ambiguous.slice(0, 3).map((entry) => ({ substrateRowId: entry.row.importId || entry.row.referenceId || entry.row.callId || entry.row.assignmentId, rowFamily: entry.family, stateOrKind: "ambiguous" })),
    ...dynamic.slice(0, 3).map((row) => ({ substrateRowId: row.unknownId, rowFamily: "unknowns", stateOrKind: row.unknownKind })),
  ].filter((row) => row.substrateRowId);
  return {
    present: true,
    root: repoPath(root),
    unresolvedRowsSeen: unresolved.length,
    unresolvedRowsPropagated: unresolved.length,
    ambiguousRowsSeen: ambiguous.length,
    ambiguousRowsPropagated: ambiguous.length,
    dynamicRowsSeen: dynamic.length,
    dynamicRowsPropagated: dynamic.length,
    parseFailedRowsSeen: parseFailed.length,
    parseFailedRowsPropagated: parseFailed.length,
    examples,
  };
}

function failNeedsLanguageSubstrate(): void {
  ensureDir(REPORT_DIR);
  const report = {
    verdict: "NEEDS_LANGUAGE_SUBSTRATE",
    adapterId: "sqlalchemy",
    requiredRoot: repoPath(substrateRoot()),
    dataObjectsEmitted: 0,
    acceptedDataRaysEmitted: 0,
    localScannerFallbackRan: false,
    caveat: "Migrated SQLAlchemy adapter path requires manifest.languageSubstrate artifacts. No local scanner fallback ran.",
  };
  writeJson(path.join(REPORT_DIR, "sqlalchemy-substrate-migration-report.json"), report);
  console.log(JSON.stringify(report, null, 2));
  process.exit(1);
}

// Directories that never contain first-party persisted model source. Excluded so that
// repo-wide model discovery does not ingest vendored dependencies (.venv/site-packages),
// build output, Akasha's own topology artifacts, or auto-generated migration code.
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

// Flask-SQLAlchemy default table-naming convention (CamelCase -> snake_case). Used only as
// a conservative auto-derivation for Flask-SQLAlchemy models that omit an explicit
// __tablename__; plain SQLAlchemy 2.0 DeclarativeBase models without __tablename__ stay
// unknown because they have no clear framework convention.
function flaskSqlalchemyTableName(className: string): string {
  return className
    .replace(/((?<=[a-z0-9])[A-Z]|(?!^)[A-Z](?=[a-z]))/g, "_$1")
    .toLowerCase()
    .replace(/^_+/, "");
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
  return { line: lines.length, column: lines[lines.length - 1].length + 1 };
}

function classBlocks(text: string): Array<{ className: string; base: string; body: string; index: number }> {
  const matches = [...text.matchAll(/^class\s+(\w+)\(([^)]*)\):\s*$/gm)];
  return matches.map((match, i) => {
    const start = match.index || 0;
    const bodyStart = start + match[0].length;
    const next = matches[i + 1]?.index ?? text.length;
    return { className: match[1], base: match[2], body: text.slice(bodyStart, next), index: start };
  });
}

function parseModels(codeFiles: string[]): { models: Model[]; unknowns: Unknown[] } {
  const models: Model[] = [];
  const unknowns: Unknown[] = [];
  for (const fullPath of codeFiles) {
    const filePath = fixturePath(fullPath);
    const text = fs.readFileSync(fullPath, "utf8");
    // Recognize declarative bases across SQLAlchemy styles:
    //   - conventional `Base`
    //   - Flask-SQLAlchemy `db.Model` / `Model`
    //   - `X = declarative_base(...)` (optionally module-qualified)
    //   - SQLAlchemy 2.0 `class X(DeclarativeBase): ...`
    const declarativeBases = new Set<string>(["Base", "Model", "db.Model"]);
    for (const match of text.matchAll(/^(\w+)\s*=\s*(?:[\w.]+\.)?declarative_base\s*\(/gm)) declarativeBases.add(match[1]);
    for (const match of text.matchAll(/^class\s+(\w+)\s*\(\s*(?:[\w.]+\.)?DeclarativeBase\s*\)\s*:/gm)) declarativeBases.add(match[1]);
    const flaskSqlalchemyEvidence = /flask_sqlalchemy/.test(text) || /\bdb\s*=\s*SQLAlchemy\s*\(/.test(text) || /\bimport\s+db\b/.test(text);
    for (const match of text.matchAll(/@[\w.]+\.mapped\s*\nclass\s+(\w+)(?:\([^)]*\))?:/g)) {
      const pos = lineCol(text, match.index || 0);
      unknowns.push({
        unknownId: `sqlalchemy:unknown:${hashId(`${filePath}:${pos.line}:${pos.column}:decorator`)}`,
        sourceFile: filePath,
        reason: "decorator_mapped_model_unsupported",
        line: pos.line,
        column: pos.column,
        snippet: match[0].split(/\r?\n/).slice(0, 2).join(" "),
        caveat: "Decorator-mapped SQLAlchemy class detected as unknown. No DATA object accepted in v0.",
      });
    }
    for (const block of classBlocks(text)) {
      if (block.className === "Base") continue;
      const baseNames = block.base.split(",").map((part) => part.trim());
      const matchedBase = baseNames.find((base) => declarativeBases.has(base));
      if (!matchedBase) continue;
      // Imperative `__table__ = Table(...)` mapping is reflection/automap-style: skip. (A
      // module-level association `Table(...)` is handled as an unknown reference elsewhere
      // and must not disqualify an otherwise-declarative model whose body text happens to
      // run up to it.)
      if (/__table__\s*=/.test(block.body)) {
        const pos = lineCol(text, block.index);
        unknowns.push({
          unknownId: `sqlalchemy:unknown:${hashId(`${filePath}:${pos.line}:${pos.column}:reflection`)}`,
          sourceFile: filePath,
          reason: "reflection_or_automap",
          line: pos.line,
          column: pos.column,
          snippet: `class ${block.className}(${block.base})`,
          caveat: "Reflection or automap-style SQLAlchemy mapping detected as unknown. No DATA object accepted.",
        });
        continue;
      }
      const explicitTable = block.body.match(/__tablename__\s*=\s*["']([^"']+)["']/)?.[1];
      const dynamicTable = /__tablename__\s*=/.test(block.body) && !explicitTable;
      const flaskStyle = matchedBase === "db.Model" || (matchedBase === "Model" && flaskSqlalchemyEvidence);
      let tablename = explicitTable;
      let tableNamePolicy: Model["tableNamePolicy"] = "explicit_tablename";
      if (!tablename) {
        if (dynamicTable) {
          const pos = lineCol(text, block.index);
          unknowns.push({
            unknownId: `sqlalchemy:unknown:${hashId(`${filePath}:${pos.line}:${pos.column}:dynamic_tablename`)}`,
            sourceFile: filePath,
            reason: "dynamic_tablename",
            line: pos.line,
            column: pos.column,
            snippet: `class ${block.className}(${block.base})`,
            caveat: "SQLAlchemy __tablename__ was dynamic or non-literal. No DATA object accepted for that table name.",
          });
          continue;
        }
        if (flaskStyle) {
          tablename = flaskSqlalchemyTableName(block.className);
          tableNamePolicy = "flask_sqlalchemy_auto_derived";
        } else {
          const pos = lineCol(text, block.index);
          unknowns.push({
            unknownId: `sqlalchemy:unknown:${hashId(`${filePath}:${pos.line}:${pos.column}:missing_tablename`)}`,
            sourceFile: filePath,
            reason: "missing_tablename",
            line: pos.line,
            column: pos.column,
            snippet: `class ${block.className}(${block.base})`,
            caveat: "Declarative class did not expose a static __tablename__ and no clear framework auto-naming convention applied. No DATA object accepted.",
          });
          continue;
        }
      }
      const modelId = `sqlalchemy:data:${tablename}`;
      const columns: Column[] = [];
      for (const match of block.body.matchAll(/^\s*(\w+)\s*:[^=]+=\s*(?:[\w.]+\.)?mapped_column\s*\(([^)]*)\)/gm)) {
        const prop = match[1];
        const args = match[2];
        const explicit = args.match(/^\s*["']([^"']+)["']/)?.[1];
        const firstArg = args.split(",")[0]?.trim() || "";
        if (!explicit && /^[_A-Za-z]\w*$/.test(firstArg) && firstArg !== "String" && firstArg !== "Integer" && firstArg !== "ForeignKey") {
          const pos = lineCol(text, (block.index || 0) + block.body.indexOf(match[0]));
          unknowns.push({
            unknownId: `sqlalchemy:unknown:${hashId(`${filePath}:${pos.line}:${pos.column}:dynamic_column:${prop}`)}`,
            sourceFile: filePath,
            reason: "dynamic_column_name",
            line: pos.line,
            column: pos.column,
            snippet: match[0].trim(),
            caveat: "SQLAlchemy column name argument was dynamic or unknown. No false DB column name was emitted.",
          });
          continue;
        }
        const fk = args.match(/ForeignKey\s*\(\s*"([^"]+)"/)?.[1];
        columns.push({
          columnId: `sqlalchemy:data_attribute:${tablename}.${explicit || prop}`,
          modelId,
          propertyName: prop,
          columnName: explicit || prop,
          fieldKind: "column",
          sourceFile: filePath,
          columnNameSource: explicit ? "positional_string" : "python_attribute_name",
          foreignKey: fk,
        });
      }
      for (const match of block.body.matchAll(/^\s*(\w+)\s*=\s*(?:[\w.]+\.)?Column\s*\(([^)]*)\)/gm)) {
        const prop = match[1];
        const args = match[2];
        const explicit = args.match(/^\s*["']([^"']+)["']/)?.[1];
        const firstArg = args.split(",")[0]?.trim() || "";
        if (!explicit && /^[_A-Za-z]\w*$/.test(firstArg) && firstArg !== "String" && firstArg !== "Integer" && firstArg !== "ForeignKey") {
          const pos = lineCol(text, (block.index || 0) + block.body.indexOf(match[0]));
          unknowns.push({
            unknownId: `sqlalchemy:unknown:${hashId(`${filePath}:${pos.line}:${pos.column}:dynamic_column:${prop}`)}`,
            sourceFile: filePath,
            reason: "dynamic_column_name",
            line: pos.line,
            column: pos.column,
            snippet: match[0].trim(),
            caveat: "SQLAlchemy Column name argument was dynamic or unknown. No false DB column name was emitted.",
          });
          continue;
        }
        columns.push({
          columnId: `sqlalchemy:data_attribute:${tablename}.${explicit || prop}`,
          modelId,
          propertyName: prop,
          columnName: explicit || prop,
          fieldKind: "column",
          sourceFile: filePath,
          columnNameSource: explicit ? "positional_string" : "python_attribute_name",
        });
      }
      for (const match of block.body.matchAll(/^\s*(\w+)\s*(?::[^=]+)?=\s*(?:[\w.]+\.)?relationship\s*\(/gm)) {
        columns.push({
          columnId: `sqlalchemy:data_attribute:${tablename}.${match[1]}`,
          modelId,
          propertyName: match[1],
          columnName: match[1],
          fieldKind: "relationship",
          sourceFile: filePath,
          columnNameSource: "python_attribute_name",
        });
      }
      const hasMapped = columns.some((col) => block.body.includes(`${col.propertyName}:`) && block.body.includes("mapped_column"));
      const hasLegacy = columns.some((col) => new RegExp(`${col.propertyName}\\s*=\\s*(?:[\\w.]+\\.)?Column`).test(block.body));
      models.push({
        modelId,
        className: block.className,
        tableName: tablename,
        qualifiedName: `sqlalchemy.${tablename}`,
        sourceFile: filePath,
        declarationKind: hasMapped && hasLegacy ? "mixed" : hasLegacy ? "legacy_column" : "mapped_column",
        declarationStyle: matchedBase === "Base" ? "declarative_base_class" : "legacy_declarative_base",
        tableNamePolicy,
        columns,
      });
    }
  }
  return { models, unknowns };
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
  let changed = true;
  while (changed) {
    changed = false;
    for (const match of text.matchAll(/^(\w+)\s*=\s*(\w+)\s*$/gm)) {
      const resolved = aliases.get(match[2]);
      if (resolved && aliases.get(match[1]) !== resolved) {
        aliases.set(match[1], resolved);
        changed = true;
      }
    }
  }
  return aliases;
}

function detectReferences(models: Model[], codeFiles: string[]): { accepted: Ref[]; unknowns: Unknown[] } {
  const modelByClass = new Map(models.map((model) => [model.className, model]));
  const accepted: Ref[] = [];
  const unknowns: Unknown[] = [];

  function addUnknown(filePath: string, text: string, index: number, reason: Unknown["reason"], snippet: string): void {
    const pos = lineCol(text, index);
    unknowns.push({
      unknownId: `sqlalchemy:unknown:${hashId(`${filePath}:${pos.line}:${pos.column}:${reason}:${snippet}`)}`,
      sourceFile: filePath,
      reason,
      line: pos.line,
      column: pos.column,
      snippet: snippet.slice(0, 180),
      caveat: "Unsupported SQLAlchemy access detected as unknown. This is not an accepted DATA ray.",
    });
  }

  function addAccepted(filePath: string, text: string, index: number, detectorKind: Ref["detectorKind"], symbol: string, operation: Ref["operation"], model: Model): void {
    const pos = lineCol(text, index);
    const referenceId = `sqlalchemy:ref:${hashId(`${filePath}:${pos.line}:${pos.column}:${detectorKind}:${model.className}:${operation}`)}`;
    accepted.push({
      referenceId,
      fileId: `sqlalchemy:file:${filePath}`,
      filePath,
      detectorKind,
      modelSymbol: symbol,
      operation,
      dataObjectId: model.modelId,
      qualifiedName: model.qualifiedName,
      line: pos.line,
      column: pos.column,
      accepted: true,
    });
  }

  function resolveModel(symbol: string, aliases: Map<string, string>): Model | undefined {
    const className = aliases.get(symbol);
    return className ? modelByClass.get(className) : undefined;
  }

  for (const fullPath of codeFiles) {
    const filePath = fixturePath(fullPath);
    const text = fs.readFileSync(fullPath, "utf8");
    const aliases = resolveAliases(text, parseImports(text));
    // Resolve bare model class names regardless of import style (mirrors the Django
    // adapter). Absolute imports like `from app.models import User` are not parsed into
    // aliases, but a query against a known model class name is still a valid reference.
    for (const model of models) aliases.set(model.className, model.className);

    for (const match of text.matchAll(/\bsession\.execute\s*\(\s*text\s*\(/g)) addUnknown(filePath, text, match.index || 0, "raw_sql", match[0]);
    for (const match of text.matchAll(/\bTable\s*\(/g)) addUnknown(filePath, text, match.index || 0, "reflection_or_automap", match[0]);
    for (const match of text.matchAll(/\.subquery\s*\(|\bin_\s*\(\s*subq\s*\)/g)) addUnknown(filePath, text, match.index || 0, "nested_query_form", match[0]);

    const readPatterns: Array<{ re: RegExp; detector: Ref["detectorKind"] }> = [
      { re: /\bsession\.query\s*\(\s*(\w+)\s*\)/g, detector: "orm_query" },
      { re: /\bsession\.execute\s*\(\s*(?:[\w.]+\.)?select\s*\(\s*(\w+)\s*\)/g, detector: "core_statement" },
      { re: /\bsession\.scalars\s*\(\s*(?:[\w.]+\.)?select\s*\(\s*(\w+)\s*\)/g, detector: "core_statement" },
      { re: /\bsession\.get\s*\(\s*(\w+)\s*,/g, detector: "orm_query" },
    ];
    for (const pattern of readPatterns) {
      for (const match of text.matchAll(pattern.re)) {
        const symbol = match[1];
        const model = resolveModel(symbol, aliases);
        if (!model) {
          addUnknown(filePath, text, match.index || 0, symbol === "model" ? "dynamic_model" : "unknown_model_symbol", match[0]);
          continue;
        }
        addAccepted(filePath, text, match.index || 0, pattern.detector, symbol, "read", model);
      }
    }

    // Flask-SQLAlchemy legacy `Model.query...` access (e.g. User.query.filter_by(...)).
    // Only accepted when the receiver resolves to a known model; other `.query` receivers
    // are left untouched so non-model objects do not create false unknowns.
    for (const match of text.matchAll(/\b([A-Za-z_]\w*)\.query\b/g)) {
      const model = resolveModel(match[1], aliases);
      if (model) addAccepted(filePath, text, match.index || 0, "orm_query", match[1], "read", model);
    }

    for (const match of text.matchAll(/\bsession\.add\s*\(\s*(\w+)\s*\(/g)) {
      const symbol = match[1];
      const model = resolveModel(symbol, aliases);
      if (!model) addUnknown(filePath, text, match.index || 0, "unknown_model_symbol", match[0]);
      else addAccepted(filePath, text, match.index || 0, "orm_query", symbol, "create", model);
    }
    for (const match of text.matchAll(/\bsession\.add_all\s*\(\s*\[[^\]]*(\w+)\s*\(/g)) {
      const symbol = match[1];
      const model = resolveModel(symbol, aliases);
      if (!model) addUnknown(filePath, text, match.index || 0, "unknown_model_symbol", match[0]);
      else addAccepted(filePath, text, match.index || 0, "orm_query", symbol, "create", model);
    }

    const writePatterns: Array<{ re: RegExp; op: Ref["operation"] }> = [
      { re: /\bsession\.execute\s*\(\s*(?:[\w.]+\.)?insert\s*\(\s*(\w+)\s*\)/g, op: "create" },
      { re: /\bsession\.execute\s*\(\s*(?:[\w.]+\.)?update\s*\(\s*(\w+)\s*\)/g, op: "update" },
      { re: /\bsession\.execute\s*\(\s*(?:[\w.]+\.)?delete\s*\(\s*(\w+)\s*\)/g, op: "delete" },
    ];
    for (const pattern of writePatterns) {
      for (const match of text.matchAll(pattern.re)) {
        const symbol = match[1];
        const model = resolveModel(symbol, aliases);
        if (!model) addUnknown(filePath, text, match.index || 0, "unknown_model_symbol", match[0]);
        else addAccepted(filePath, text, match.index || 0, "core_statement", symbol, pattern.op, model);
      }
    }

    for (const match of text.matchAll(/\bselect\s*\(\s*model\s*\)|\bsession\.query\s*\(\s*model\s*\)/g)) {
      addUnknown(filePath, text, match.index || 0, "dynamic_model", match[0]);
    }
  }

  const uniqueUnknowns = new Map<string, Unknown>();
  for (const row of unknowns) uniqueUnknowns.set(row.unknownId, row);
  return { accepted, unknowns: Array.from(uniqueUnknowns.values()) };
}

function demoteUnbackedAcceptedRefs(refs: Ref[]): Unknown[] {
  return refs.map((ref) => ({
    unknownId: `sqlalchemy:unknown:${hashId(`${ref.referenceId}:unresolved_substrate_backing`)}`,
    sourceFile: ref.filePath,
    reason: "unresolved_substrate_backing",
    line: ref.line,
    column: ref.column,
    snippet: `${ref.detectorKind}:${ref.modelSymbol}`,
    caveat: "Accepted-path migration requires resolved or documented same-file language substrate backing. This framework reference was demoted because the accepted path did not have resolved substrate provenance.",
  }));
}

function buildModuleEdges(codeFiles: string[]): any[] {
  const fileByLocalModule = new Map<string, string>();
  for (const fullPath of codeFiles) {
    const fp = fixturePath(fullPath);
    fileByLocalModule.set(`.${fp.slice(fp.lastIndexOf("/")).replace(/\.py$/, "")}`, `sqlalchemy:file:${fp}`);
  }
  const edges: any[] = [];
  for (const fullPath of codeFiles) {
    const fp = fixturePath(fullPath);
    const text = fs.readFileSync(fullPath, "utf8");
    for (const match of text.matchAll(/from\s+(\.[\w.]+)\s+import/g)) {
      const target = fileByLocalModule.get(match[1]);
      if (!target || target === `sqlalchemy:file:${fp}`) continue;
      edges.push({
        render_kind: "module_edge",
        edge_id: `sqlalchemy:edge:${hashId(`${fp}->${target}`)}`,
        from_file_id: `sqlalchemy:file:${fp}`,
        to_file_id: target,
        edge_kind: "static_import",
        evidence_tier: "accepted_static_parse",
        claim_safety_note: "One file using another from SQLAlchemy fixture static evidence. Not runtime lineage.",
      });
    }
  }
  return Array.from(new Map(edges.map((edge) => [edge.edge_id, edge])).values());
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
  const raysByObject = new Map<string, number>();
  for (const ref of acceptedRefs) raysByObject.set(ref.dataObjectId, (raysByObject.get(ref.dataObjectId) || 0) + 1);
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, number>();
  for (const edge of moduleEdges) {
    outgoing.set(edge.from_file_id, (outgoing.get(edge.from_file_id) || 0) + 1);
    incoming.set(edge.to_file_id, (incoming.get(edge.to_file_id) || 0) + 1);
  }
  const fileTiles = codeFiles.map((fullPath, index) => {
    const fp = fixturePath(fullPath);
    const fileId = `sqlalchemy:file:${fp}`;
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
      partial_extraction_warning: "SQLAlchemy fixture static evidence only.",
      claim_safety_note: "Shown on the map from accepted SQLAlchemy fixture rows. Not runtime proof.",
    };
  });
  const dataStars = parsed.models.map((model) => {
    const accepted_ray_count = raysByObject.get(model.modelId) || 0;
    return {
      render_kind: "data_star",
      data_object_id: model.modelId,
      qualified_name: model.qualifiedName,
      label: model.tableName,
      schema_name: "sqlalchemy",
      object_kind: "table",
      sqlalchemy_model_class: model.className,
      sqlalchemy_declaration_kind: model.declarationKind,
      sqlalchemy_declaration_style: model.declarationStyle,
      sqlalchemy_table_name_source: model.tableNamePolicy,
      table_name_policy: model.tableNamePolicy,
      table_name_is_convention_derived: model.tableNamePolicy !== "explicit_tablename",
      ray_eligible: true,
      accepted_ray_count,
      has_accepted_bridge_evidence: accepted_ray_count > 0,
      no_bridge_evidence: accepted_ray_count === 0,
      dark_star_state: accepted_ray_count > 0 ? "lit_accepted_bridge" : "dark_no_accepted_bridge",
      not_unused_proof: true,
      attribute_count: model.columns.length,
      claim_safety_note: model.tableNamePolicy === "flask_sqlalchemy_auto_derived"
        ? "SQLAlchemy model mapped to a DATA object from declarative class evidence. Table name is convention-derived (Flask-SQLAlchemy auto-naming), not an explicit __tablename__ declaration. Not runtime database proof."
        : "SQLAlchemy model mapped to a DATA object from declarative class evidence with an explicit __tablename__. Not runtime database proof.",
    };
  });
  const dataAttributes = parsed.models.flatMap((model) =>
    model.columns.map((column) => ({
      render_kind: "data_attribute",
      data_object_id: column.columnId,
      qualified_name: `${model.qualifiedName}.${column.columnName}`,
      label: column.columnName,
      object_kind: column.fieldKind,
      parent_data_object_id: model.modelId,
      parent_qualified_name: model.qualifiedName,
      parent_resolution_status: "resolved",
      ray_eligible: false,
      sqlalchemy_model_class: model.className,
      sqlalchemy_property_name: column.propertyName,
      column_name_source: column.columnNameSource,
      foreign_key: column.foreignKey,
      claim_safety_note: "Nested SQLAlchemy model field metadata. Not a peer DATA object.",
    })),
  );
  const dataRays = acceptedRefs.map((ref) => ({
    render_kind: "data_ray",
    ray_id: `sqlalchemy:ray:${ref.referenceId.split(":").pop()}`,
    from_file_id: ref.fileId,
    from_file_ref: ref.filePath,
    from_reference_id: ref.referenceId,
    to_data_object_id: ref.dataObjectId,
    to_qualified_name: ref.qualifiedName,
    bridge_id: `sqlalchemy:bridge:${ref.referenceId.split(":").pop()}`,
    bridge_kind: `sqlalchemy_${ref.operation}_model`,
    operation: ref.operation,
    source_expression_kind: ref.detectorKind,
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
    claim_safety_note: "Accepted static SQLAlchemy code to DATA reference. Not runtime lineage or safe-edit proof.",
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
    known_detector_limits: ["SQLAlchemy adapter v0 accepts deterministic declarative models and fixture ORM/Core access only", "raw SQL, dynamic models, reflection/automap, and nested forms are emitted as unknown rows"],
  };
  const manifest = {
    schemaVersion: "akasha.build_manifest.v0",
    target: { targetId: TARGET_ID, displayName: "SQLAlchemy fixture", repositoryKind: "fixture", sourcePolicy: "fixture_adapter_only", repoRoot: repoPath(FIXTURE_ROOT) },
    adapter: { adapterId: "sqlalchemy", manifest: "../../../../adapters/sqlalchemy/akasha-adapter-manifest.v0.json", producerKind: "adapter_pipeline", rendererFrameworkAgnostic: true },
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
  writeNdjson(path.join(OUT_SEMANTICS, "sqlalchemy_models.ndjson"), parsed.models.map(({ columns, ...model }) => ({ ...model, column_count: columns.length })));
  writeNdjson(path.join(OUT_SEMANTICS, "sqlalchemy_columns.ndjson"), parsed.models.flatMap((model) => model.columns.map((column) => ({ ...column, modelQualifiedName: model.qualifiedName }))));
  writeNdjson(path.join(OUT_SEMANTICS, "sqlalchemy_code_data_references.ndjson"), acceptedRefs);
  writeNdjson(path.join(OUT_SEMANTICS, "sqlalchemy_unknown_references.ndjson"), allUnknowns);
  const buildReport = {
    verdict: "SQLALCHEMY_FIXTURE_BUILD_READY",
    fixtureRoot: repoPath(FIXTURE_ROOT),
    renderPackRoot: repoPath(OUT_RENDER),
    semanticsRoot: repoPath(OUT_SEMANTICS),
    modelsParsed: parsed.models.length,
    declarativeBaseModelsParsed: parsed.models.filter((row) => row.declarationStyle === "declarative_base_class").length,
    legacyDeclarativeBaseModelsParsed: parsed.models.filter((row) => row.declarationStyle === "legacy_declarative_base").length,
    decoratorMappedModelsDetected: allUnknowns.filter((row) => row.reason === "decorator_mapped_model_unsupported").length,
    decoratorMappedModelsUnsupportedUnknown: allUnknowns.filter((row) => row.reason === "decorator_mapped_model_unsupported").length,
    legacyColumnModelCount: parsed.models.filter((row) => row.declarationKind === "legacy_column").length,
    mappedColumnModelCount: parsed.models.filter((row) => row.declarationKind === "mapped_column").length,
    mixedModelCount: parsed.models.filter((row) => row.declarationKind === "mixed").length,
    dataObjectsEmitted: dataStars.length,
    attributesEmitted: dataAttributes.length,
    ormQueryRefsFound: refs.accepted.filter((row) => row.detectorKind === "orm_query").length,
    coreStatementRefsFound: refs.accepted.filter((row) => row.detectorKind === "core_statement").length,
    acceptedDataRaysEmitted: dataRays.length,
    unknownCandidateRefsEmitted: allUnknowns.length,
    acceptedPathDemotions: demotedAcceptedRefs.length,
    mappedColumnAttributesEmitted: parsed.models.flatMap((row) => row.columns).filter((column) => column.sourceFile && parsed.models.find((model) => model.modelId === column.modelId)?.declarationKind !== "legacy_column").length,
    columnAttributesEmitted: parsed.models.flatMap((row) => row.columns).filter((column) => parsed.models.find((model) => model.modelId === column.modelId)?.declarationKind === "legacy_column").length,
    positionalStringOverrideAttributes: parsed.models.flatMap((row) => row.columns).filter((column) => column.columnNameSource === "positional_string").length,
    pythonPropertyFallbackAttributes: parsed.models.flatMap((row) => row.columns).filter((column) => column.columnNameSource === "python_attribute_name").length,
    unknownDynamicColumnNameAttributes: allUnknowns.filter((row) => row.reason === "dynamic_column_name").length,
    substrateHandoff: substrate,
    localScannerFallbackRan: false,
    unknownReasons,
    operationCounts,
    claimSemantics: { staticEvidenceOnly: true, notRuntimeLineage: true, notSafeEditGraph: true, notSecurityVerdict: true },
  };
  writeJson(path.join(REPORT_DIR, "sqlalchemy-fixture-build-report.json"), buildReport);
  writeJson(path.join(REPORT_DIR, "sqlalchemy-substrate-migration-report.json"), {
    verdict: "SQLALCHEMY_SUBSTRATE_MIGRATION_READY",
    adapterId: "sqlalchemy",
    substrateHandoff: substrate,
    dataObjectsEmitted: dataStars.length,
    acceptedDataRaysEmitted: dataRays.length,
    localScannerFallbackRan: false,
    caveat: "SQLAlchemy adapter consumed Python language substrate handoff metadata. Static evidence only.",
  });
  console.log(JSON.stringify(buildReport, null, 2));
}

parseArgs();
build();
