import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
let FIXTURE_ROOT = path.join(ROOT, "fixtures/drizzle-basic");
let SRC_ROOT = path.join(FIXTURE_ROOT, "src");
let OUT_ROOT = path.join(ROOT, "topology/__drizzle_fixture__");
let OUT_RENDER = path.join(OUT_ROOT, "render-pack/v1");
let OUT_SEMANTICS = path.join(OUT_ROOT, "drizzle-semantics/v1");
let REPORT_DIR = path.join(ROOT, "agent-context-readiness/adapter-drizzle-v0");
let TARGET_ID = "drizzle-fixture";

type DrizzleTable = {
  tableId: string;
  exportName: string;
  tableName: string;
  qualifiedName: string;
  schemaName: string;
  declarationKind: "plain" | "table_creator" | "schema_table";
  factoryName: string;
  sourceFile: string;
  columns: DrizzleColumn[];
  caveat: string;
};

type DrizzleColumn = {
  columnId: string;
  tableId: string;
  exportName: string;
  columnName: string;
  factoryName: string;
  sourceFile: string;
};

type DrizzleReference = {
  referenceId: string;
  fileId: string;
  filePath: string;
  detectorKind: "sql_like" | "relational_query";
  receiver: string;
  tableSymbol: string;
  operation: "read" | "create" | "update" | "delete";
  dataObjectId: string;
  qualifiedName: string;
  line: number;
  column: number;
  accepted: true;
  caveat: string;
};

type DrizzleUnknownReference = {
  unknownId: string;
  sourceFile: string;
  reason:
    | "dynamic_table_argument"
    | "raw_sql"
    | "unknown_db_receiver"
    | "unknown_table_symbol"
    | "nested_query_form"
    | "cte_or_subquery"
    | "relational_query_unresolved"
    | "unsupported_relational_method"
    | "unresolved_table_creator_transform"
    | "unknown";
  snippet?: string;
  line?: number;
  column?: number;
  caveat: string;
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
  }
  SRC_ROOT = path.join(FIXTURE_ROOT, "src");
  OUT_RENDER = path.join(OUT_ROOT, "render-pack/v1");
  OUT_SEMANTICS = path.join(OUT_ROOT, "drizzle-semantics/v1");
  if (TARGET_ID === "__drizzle_fixture__") TARGET_ID = "drizzle-fixture";
}

function writeJson(filePath: string, value: any): void {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeNdjson(filePath: string, rows: any[]): void {
  fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""), "utf8");
}

function listCodeFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listCodeFiles(full));
    else if (/\.[cm]?[jt]sx?$/.test(entry.name)) out.push(full);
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
  const before = text.slice(0, index);
  const lines = before.split(/\r?\n/);
  return { line: lines.length, column: lines[lines.length - 1].length + 1 };
}

function collectObjectLiteral(text: string, startIndex: number): { body: string; end: number } | undefined {
  const open = text.indexOf("{", startIndex);
  if (open === -1) return undefined;
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return { body: text.slice(open + 1, i), end: i + 1 };
    }
  }
  return undefined;
}

function parseColumns(tableId: string, exportName: string, body: string, sourceFile: string): DrizzleColumn[] {
  const columns: DrizzleColumn[] = [];
  for (const match of body.matchAll(/(\w+)\s*:\s*(text|integer|varchar|boolean|timestamp|serial|bigint)\s*\(\s*"([^"]+)"/g)) {
    const propertyName = match[1];
    const factoryName = match[2];
    const columnName = match[3] || propertyName;
    columns.push({
      columnId: `drizzle:data_attribute:${exportName}.${columnName}`,
      tableId,
      exportName: propertyName,
      columnName,
      factoryName,
      sourceFile,
    });
  }
  return columns;
}

function resolveCreatorPrefix(text: string): Map<string, string> {
  const creators = new Map<string, string>();
  for (const match of text.matchAll(/export\s+const\s+(\w+)\s*=\s*pgTableCreator\s*\(\s*\(\s*\w+\s*\)\s*=>\s*`([^`$]*)\$\{\s*\w+\s*\}([^`]*)`\s*\)/g)) {
    creators.set(match[1], `${match[2]}|${match[3]}`);
  }
  for (const match of text.matchAll(/const\s+(\w+)\s*=\s*pgTableCreator\s*\(\s*\(\s*\w+\s*\)\s*=>\s*`([^`$]*)\$\{\s*\w+\s*\}([^`]*)`\s*\)/g)) {
    creators.set(match[1], `${match[2]}|${match[3]}`);
  }
  return creators;
}

function resolveSchemas(text: string): Map<string, string> {
  const schemas = new Map<string, string>();
  for (const match of text.matchAll(/export\s+const\s+(\w+)\s*=\s*pgSchema\s*\(\s*"([^"]+)"\s*\)/g)) schemas.set(match[1], match[2]);
  for (const match of text.matchAll(/const\s+(\w+)\s*=\s*pgSchema\s*\(\s*"([^"]+)"\s*\)/g)) schemas.set(match[1], match[2]);
  return schemas;
}

function parseSchemaTables(codeFiles: string[]): { tables: DrizzleTable[]; unknowns: DrizzleUnknownReference[] } {
  const tables: DrizzleTable[] = [];
  const unknowns: DrizzleUnknownReference[] = [];
  for (const fullPath of codeFiles) {
    const filePath = fixturePath(fullPath);
    const text = fs.readFileSync(fullPath, "utf8");
    const creators = resolveCreatorPrefix(text);
    const schemas = resolveSchemas(text);
    const handledStarts = new Set<number>();

    for (const match of text.matchAll(/export\s+const\s+(\w+)\s*=\s*(pgTable|mysqlTable|sqliteTable|singlestoreTable)\s*\(\s*"([^"]+)"\s*,/g)) {
      handledStarts.add(match.index || 0);
      const exportName = match[1];
      const factoryName = match[2];
      const tableName = match[3];
      const tableId = `drizzle:data:${tableName}`;
      const literal = collectObjectLiteral(text, (match.index || 0) + match[0].length);
      const columns = literal ? parseColumns(tableId, exportName, literal.body, filePath) : [];
      tables.push({
        tableId,
        exportName,
        tableName,
        qualifiedName: `drizzle.${tableName}`,
        schemaName: "drizzle",
        declarationKind: "plain",
        factoryName,
        sourceFile: filePath,
        columns,
        caveat: "Drizzle table found from static table factory declaration.",
      });
    }

    for (const match of text.matchAll(/export\s+const\s+(\w+)\s*=\s*(\w+)\s*\(\s*"([^"]+)"\s*,/g)) {
      const exportName = match[1];
      const creatorName = match[2];
      if (["pgTable", "mysqlTable", "sqliteTable", "singlestoreTable", "pgSchema"].includes(creatorName)) continue;
      const prefixParts = creators.get(creatorName);
      if (!prefixParts) continue;
      handledStarts.add(match.index || 0);
      const [prefix, suffix] = prefixParts.split("|");
      const logicalName = match[3];
      const tableName = `${prefix}${logicalName}${suffix}`;
      const tableId = `drizzle:data:${tableName}`;
      const literal = collectObjectLiteral(text, (match.index || 0) + match[0].length);
      const columns = literal ? parseColumns(tableId, exportName, literal.body, filePath) : [];
      tables.push({
        tableId,
        exportName,
        tableName,
        qualifiedName: `drizzle.${tableName}`,
        schemaName: "drizzle",
        declarationKind: "table_creator",
        factoryName: creatorName,
        sourceFile: filePath,
        columns,
        caveat: "Drizzle table mapped from statically resolved pgTableCreator transform.",
      });
    }

    for (const match of text.matchAll(/export\s+const\s+(\w+)\s*=\s*(\w+)\.table\s*\(\s*"([^"]+)"\s*,/g)) {
      handledStarts.add(match.index || 0);
      const exportName = match[1];
      const schemaSymbol = match[2];
      const schemaName = schemas.get(schemaSymbol);
      if (!schemaName) continue;
      const tableName = match[3];
      const tableId = `drizzle:data:${schemaName}.${tableName}`;
      const literal = collectObjectLiteral(text, (match.index || 0) + match[0].length);
      const columns = literal ? parseColumns(tableId, exportName, literal.body, filePath) : [];
      tables.push({
        tableId,
        exportName,
        tableName,
        qualifiedName: `drizzle.${schemaName}.${tableName}`,
        schemaName,
        declarationKind: "schema_table",
        factoryName: `${schemaSymbol}.table`,
        sourceFile: filePath,
        columns,
        caveat: "Drizzle table mapped from statically resolved pgSchema table declaration.",
      });
    }

    for (const match of text.matchAll(/export\s+const\s+(\w+)\s*=\s*pgTableCreator\s*\(/g)) {
      const start = match.index || 0;
      if (!creators.has(match[1])) {
        const pos = lineCol(text, start);
        unknowns.push({
          unknownId: `drizzle:unknown:${hashId(`${filePath}:${pos.line}:${pos.column}:creator`)}`,
          sourceFile: filePath,
          reason: "unresolved_table_creator_transform",
          line: pos.line,
          column: pos.column,
          snippet: match[0],
          caveat: "Drizzle table creator transform was not statically resolved. No DATA object accepted.",
        });
      }
    }
  }
  return { tables, unknowns };
}

function parseImports(text: string): Map<string, string> {
  const imports = new Map<string, string>();
  for (const match of text.matchAll(/import\s+\{([^}]+)\}\s+from\s+"\.\/schema"/g)) {
    for (const part of match[1].split(",")) {
      const trimmed = part.trim();
      const aliasMatch = trimmed.match(/^(\w+)\s+as\s+(\w+)$/);
      if (aliasMatch) imports.set(aliasMatch[2], aliasMatch[1]);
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
    for (const match of text.matchAll(/const\s+(\w+)\s*=\s*(\w+)\s*;/g)) {
      const alias = match[1];
      const source = match[2];
      const resolved = aliases.get(source);
      if (resolved && aliases.get(alias) !== resolved) {
        aliases.set(alias, resolved);
        changed = true;
      }
    }
  }
  return aliases;
}

function detectReferences(tables: DrizzleTable[], codeFiles: string[]): { accepted: DrizzleReference[]; unknowns: DrizzleUnknownReference[] } {
  const tableByExport = new Map(tables.map((table) => [table.exportName, table]));
  const accepted: DrizzleReference[] = [];
  const unknowns: DrizzleUnknownReference[] = [];

  function addUnknown(filePath: string, text: string, index: number, reason: DrizzleUnknownReference["reason"], snippet: string): void {
    const pos = lineCol(text, index);
    unknowns.push({
      unknownId: `drizzle:unknown:${hashId(`${filePath}:${pos.line}:${pos.column}:${reason}:${snippet}`)}`,
      sourceFile: filePath,
      reason,
      line: pos.line,
      column: pos.column,
      snippet: snippet.slice(0, 160),
      caveat: "Unsupported Drizzle access detected as unknown. This is not an accepted DATA ray.",
    });
  }

  function addAccepted(filePath: string, text: string, index: number, detectorKind: DrizzleReference["detectorKind"], receiver: string, tableSymbol: string, operation: DrizzleReference["operation"], table: DrizzleTable): void {
    const pos = lineCol(text, index);
    const referenceId = `drizzle:ref:${hashId(`${filePath}:${pos.line}:${pos.column}:${detectorKind}:${table.exportName}:${operation}`)}`;
    accepted.push({
      referenceId,
      fileId: `drizzle:file:${filePath}`,
      filePath,
      detectorKind,
      receiver,
      tableSymbol,
      operation,
      dataObjectId: table.tableId,
      qualifiedName: table.qualifiedName,
      line: pos.line,
      column: pos.column,
      accepted: true,
      caveat: detectorKind === "relational_query"
        ? "Relational query table property is mapped by static table export/property name evidence. Not runtime Drizzle initialization proof."
        : "Accepted static Drizzle code to DATA reference. Not runtime proof.",
    });
  }

  for (const fullPath of codeFiles) {
    const filePath = fixturePath(fullPath);
    const text = fs.readFileSync(fullPath, "utf8");
    const imports = parseImports(text);
    const aliases = resolveAliases(text, imports);

    for (const match of text.matchAll(/\bdb\.execute\s*\(\s*sql`/g)) addUnknown(filePath, text, match.index || 0, "raw_sql", match[0]);
    for (const match of text.matchAll(/\bdb\.\$with\s*\(|\bdb\.with\s*\(/g)) addUnknown(filePath, text, match.index || 0, "cte_or_subquery", match[0]);
    for (const match of text.matchAll(/\bdb\.insert\s*\(\s*(\w+)\s*\)\.select\s*\(/g)) addUnknown(filePath, text, match.index || 0, "nested_query_form", match[0]);

    for (const match of text.matchAll(/\b(\w+)\.select\s*\([^)]*\)\.from\s*\(\s*(\w+)\s*\)/g)) {
      const receiver = match[1];
      const arg = match[2];
      if (receiver !== "db" && receiver !== "qb") {
        addUnknown(filePath, text, match.index || 0, "unknown_db_receiver", match[0]);
        continue;
      }
      if (receiver === "qb") {
        addUnknown(filePath, text, match.index || 0, "nested_query_form", match[0]);
        continue;
      }
      const exportName = aliases.get(arg);
      const table = exportName ? tableByExport.get(exportName) : undefined;
      if (!table) {
        addUnknown(filePath, text, match.index || 0, arg === "table" ? "dynamic_table_argument" : "unknown_table_symbol", match[0]);
        continue;
      }
      addAccepted(filePath, text, match.index || 0, "sql_like", receiver, arg, "read", table);
    }

    const writePatterns: Array<{ re: RegExp; op: DrizzleReference["operation"] }> = [
      { re: /\b(db)\.insert\s*\(\s*(\w+)\s*\)\.values\s*\(/g, op: "create" },
      { re: /\b(db)\.update\s*\(\s*(\w+)\s*\)\.set\s*\(/g, op: "update" },
      { re: /\b(db)\.delete\s*\(\s*(\w+)\s*\)/g, op: "delete" },
    ];
    for (const pattern of writePatterns) {
      for (const match of text.matchAll(pattern.re)) {
        const receiver = match[1];
        const arg = match[2];
        const exportName = aliases.get(arg);
        const table = exportName ? tableByExport.get(exportName) : undefined;
        if (!table) {
          addUnknown(filePath, text, match.index || 0, "unknown_table_symbol", match[0]);
          continue;
        }
        addAccepted(filePath, text, match.index || 0, "sql_like", receiver, arg, pattern.op, table);
      }
    }

    for (const match of text.matchAll(/\bdb\.query\.(\w+)\.(\w+)\s*\(/g)) {
      const property = match[1];
      const method = match[2];
      if (method !== "findMany" && method !== "findFirst") {
        addUnknown(filePath, text, match.index || 0, "unsupported_relational_method", match[0]);
        continue;
      }
      const table = tableByExport.get(property);
      if (!table) {
        addUnknown(filePath, text, match.index || 0, "relational_query_unresolved", match[0]);
        continue;
      }
      addAccepted(filePath, text, match.index || 0, "relational_query", "db.query", property, "read", table);
    }
  }

  const uniqueUnknowns = new Map<string, DrizzleUnknownReference>();
  for (const row of unknowns) uniqueUnknowns.set(row.unknownId, row);
  return { accepted, unknowns: Array.from(uniqueUnknowns.values()) };
}

function buildModuleEdges(codeFiles: string[]): any[] {
  const fileByLocalModule = new Map<string, string>();
  for (const fullPath of codeFiles) {
    const fp = fixturePath(fullPath);
    fileByLocalModule.set(`./${path.basename(fp, path.extname(fp))}`, `drizzle:file:${fp}`);
  }
  const edges: any[] = [];
  for (const fullPath of codeFiles) {
    const fp = fixturePath(fullPath);
    const text = fs.readFileSync(fullPath, "utf8");
    for (const match of text.matchAll(/import\s+[^;]*\s+from\s+"([^"]+)"/g)) {
      const target = fileByLocalModule.get(match[1]);
      if (!target) continue;
      edges.push({
        render_kind: "module_edge",
        edge_id: `drizzle:edge:${hashId(`${fp}->${target}`)}`,
        from_file_id: `drizzle:file:${fp}`,
        to_file_id: target,
        edge_kind: "static_import",
        evidence_tier: "accepted_static_parse",
        claim_safety_note: "One file using another from Drizzle fixture static evidence. Not runtime lineage.",
      });
    }
  }
  return edges;
}

function build(): void {
  ensureDir(OUT_RENDER);
  ensureDir(OUT_SEMANTICS);
  ensureDir(REPORT_DIR);
  const codeFiles = listCodeFiles(SRC_ROOT);
  const schema = parseSchemaTables(codeFiles);
  const codeRefs = detectReferences(schema.tables, codeFiles);
  const allUnknowns = [...schema.unknowns, ...codeRefs.unknowns];
  const moduleEdges = buildModuleEdges(codeFiles);
  const raysByObject = new Map<string, number>();
  for (const ref of codeRefs.accepted) raysByObject.set(ref.dataObjectId, (raysByObject.get(ref.dataObjectId) || 0) + 1);
  const outgoing = new Map<string, number>();
  const incoming = new Map<string, number>();
  for (const edge of moduleEdges) {
    outgoing.set(edge.from_file_id, (outgoing.get(edge.from_file_id) || 0) + 1);
    incoming.set(edge.to_file_id, (incoming.get(edge.to_file_id) || 0) + 1);
  }
  const fileTiles = codeFiles.map((fullPath, index) => {
    const fp = fixturePath(fullPath);
    const fileId = `drizzle:file:${fp}`;
    return {
      render_kind: "file_tile",
      file_id: fileId,
      repo_relative_path: fp,
      label: path.basename(fp),
      incoming_degree: incoming.get(fileId) || 0,
      outgoing_degree: outgoing.get(fileId) || 0,
      importance_score: Math.max(0.35, 1 - index * 0.12),
      layout: { q: index, r: index % 2 === 0 ? 0 : -1, x: index, y: index % 2 === 0 ? 0 : -1, z: 0, layout_role: index === 0 ? "advanced" : "fixture" },
      visual_role_hint: index === 0 ? "advanced" : "fixture",
      inventory_only: false,
      partial_extraction_warning: "Drizzle fixture static evidence only.",
      claim_safety_note: "Shown on the map from accepted Drizzle fixture rows. Not runtime proof.",
    };
  });
  const dataStars = schema.tables.map((table) => {
    const accepted_ray_count = raysByObject.get(table.tableId) || 0;
    return {
      render_kind: "data_star",
      data_object_id: table.tableId,
      qualified_name: table.qualifiedName,
      label: table.tableName,
      schema_name: table.schemaName,
      object_kind: "table",
      drizzle_table_export: table.exportName,
      drizzle_declaration_kind: table.declarationKind,
      ray_eligible: true,
      accepted_ray_count,
      has_accepted_bridge_evidence: accepted_ray_count > 0,
      no_bridge_evidence: accepted_ray_count === 0,
      dark_star_state: accepted_ray_count > 0 ? "lit_accepted_bridge" : "dark_no_accepted_bridge",
      not_unused_proof: true,
      attribute_count: table.columns.length,
      claim_safety_note: "Drizzle table mapped to a DATA object from schema evidence. Not runtime database proof.",
    };
  });
  const dataAttributes = schema.tables.flatMap((table) =>
    table.columns.map((column) => ({
      render_kind: "data_attribute",
      data_object_id: column.columnId,
      qualified_name: `${table.qualifiedName}.${column.columnName}`,
      label: column.columnName,
      object_kind: "column",
      parent_data_object_id: table.tableId,
      parent_qualified_name: table.qualifiedName,
      parent_resolution_status: "resolved",
      ray_eligible: false,
      drizzle_table_export: table.exportName,
      drizzle_column_export: column.exportName,
      drizzle_column_factory: column.factoryName,
      claim_safety_note: "Nested Drizzle column metadata. Not a peer DATA object.",
    })),
  );
  const dataRays = codeRefs.accepted.map((ref) => ({
    render_kind: "data_ray",
    ray_id: `drizzle:ray:${ref.referenceId.split(":").pop()}`,
    from_file_id: ref.fileId,
    from_file_ref: ref.filePath,
    from_reference_id: ref.referenceId,
    to_data_object_id: ref.dataObjectId,
    to_qualified_name: ref.qualifiedName,
    bridge_id: `drizzle:bridge:${ref.referenceId.split(":").pop()}`,
    bridge_kind: `drizzle_${ref.operation}_table`,
    operation: ref.operation,
    source_expression_kind: ref.detectorKind,
    evidence_tier: "accepted_static_parse",
    runtime_access_claimed: false,
    data_lineage_claimed: false,
    claim_safety_note: "Accepted static Drizzle code to DATA reference. Not runtime lineage or safe-edit proof.",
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
    skipped_dynamic_reference_count: allUnknowns.filter((row) => row.reason === "dynamic_table_argument").length,
    unsupported_storage_count: 0,
    requiredBanner: "PARTIAL EXTRACTION",
    canPresentAsCompleteGraph: false,
    render_readiness: {
      file_layer: "ready",
      module_edge_layer: "ready_static_edges_only",
      data_star_layer: "ready",
      data_attribute_layer: "ready_nested_metadata",
      db_internal_function_layer: "ready_empty",
      data_ray_layer: "ready_accepted_drizzle_v0_only",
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
    known_detector_limits: [
      "Drizzle adapter v0 accepts deterministic SQL-like and relational query references only",
      "dynamic table arguments, raw SQL, CTE/subquery forms, and unresolved relational properties are emitted as unknown rows",
    ],
  };
  const manifest = {
    schemaVersion: "akasha.build_manifest.v0",
    target: { targetId: TARGET_ID, displayName: "Drizzle fixture", repositoryKind: "fixture", sourcePolicy: "fixture_adapter_only", repoRoot: repoPath(FIXTURE_ROOT) },
    adapter: { adapterId: "drizzle", manifest: "../../../../adapters/drizzle/akasha-adapter-manifest.v0.json", producerKind: "adapter_pipeline", rendererFrameworkAgnostic: true },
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
  writeNdjson(path.join(OUT_SEMANTICS, "drizzle_tables.ndjson"), schema.tables.map(({ columns, ...table }) => ({ ...table, column_count: columns.length })));
  writeNdjson(path.join(OUT_SEMANTICS, "drizzle_columns.ndjson"), schema.tables.flatMap((table) => table.columns.map((column) => ({ ...column, tableQualifiedName: table.qualifiedName }))));
  writeNdjson(path.join(OUT_SEMANTICS, "drizzle_code_data_references.ndjson"), codeRefs.accepted);
  writeNdjson(path.join(OUT_SEMANTICS, "drizzle_unknown_references.ndjson"), allUnknowns);
  const buildReport = {
    verdict: "DRIZZLE_FIXTURE_BUILD_READY",
    fixtureRoot: repoPath(FIXTURE_ROOT),
    renderPackRoot: repoPath(OUT_RENDER),
    semanticsRoot: repoPath(OUT_SEMANTICS),
    tablesParsed: schema.tables.length,
    plainTableCount: schema.tables.filter((row) => row.declarationKind === "plain").length,
    pgTableCreatorTableCount: schema.tables.filter((row) => row.declarationKind === "table_creator").length,
    pgSchemaTableCount: schema.tables.filter((row) => row.declarationKind === "schema_table").length,
    dataObjectsEmitted: dataStars.length,
    attributesEmitted: dataAttributes.length,
    sqlLikeReferencesFound: codeRefs.accepted.filter((row) => row.detectorKind === "sql_like").length,
    relationalApiReferencesFound: codeRefs.accepted.filter((row) => row.detectorKind === "relational_query").length,
    acceptedDataRaysEmitted: dataRays.length,
    unknownCandidateRefsEmitted: allUnknowns.length,
    unknownReasons,
    operationCounts,
    claimSemantics: {
      staticEvidenceOnly: true,
      notRuntimeLineage: true,
      notSafeEditGraph: true,
      notSecurityVerdict: true,
    },
  };
  writeJson(path.join(REPORT_DIR, "drizzle-fixture-build-report.json"), buildReport);
  console.log(JSON.stringify(buildReport, null, 2));
}

parseArgs();
build();
