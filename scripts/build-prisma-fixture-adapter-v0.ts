import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
let FIXTURE_ROOT = path.join(ROOT, "fixtures/prisma-basic");
let SCHEMA_PATH = path.join(FIXTURE_ROOT, "prisma/schema.prisma");
let SRC_ROOT = path.join(FIXTURE_ROOT, "src");
let OUT_ROOT = path.join(ROOT, "topology/__prisma_fixture__");
let OUT_RENDER = path.join(OUT_ROOT, "render-pack/v1");
let OUT_SEMANTICS = path.join(OUT_ROOT, "prisma-semantics/v1");
let REPORT_DIR = path.join(ROOT, "agent-context-readiness/adapter-2-prisma-v0");
let TARGET_ID = "prisma-fixture";

const SCALAR_TYPES = new Set(["String", "Int", "Float", "Boolean", "DateTime", "Json", "Bytes", "Decimal", "BigInt"]);
const READ_OPS = new Set(["findUnique", "findFirst", "findMany", "count", "aggregate", "groupBy"]);
const CREATE_OPS = new Set(["create", "createMany"]);
const UPDATE_OPS = new Set(["update", "updateMany", "upsert"]);
const DELETE_OPS = new Set(["delete", "deleteMany"]);

type PrismaField = {
  modelName: string;
  fieldName: string;
  columnName: string;
  typeName: string;
  isScalar: boolean;
  isRelation: boolean;
  attributes: string;
};

type PrismaModel = {
  modelName: string;
  objectName: string;
  objectId: string;
  fields: PrismaField[];
};

type CodeReference = {
  referenceId: string;
  fileId: string;
  filePath: string;
  receiver: string;
  modelProperty: string;
  modelName: string;
  operation: string;
  operationClass: string;
  dataObjectId: string;
  qualifiedName: string;
  line: number;
  column: number;
  accepted: boolean;
  skipReason?: string;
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
  SCHEMA_PATH = path.join(FIXTURE_ROOT, "prisma/schema.prisma");
  SRC_ROOT = path.join(FIXTURE_ROOT, "src");
  OUT_RENDER = path.join(OUT_ROOT, "render-pack/v1");
  OUT_SEMANTICS = path.join(OUT_ROOT, "prisma-semantics/v1");
}

function writeJson(filePath: string, value: any): void {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeNdjson(filePath: string, rows: any[]): void {
  fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""), "utf8");
}

function listCodeFiles(dir: string): string[] {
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

function extractQuotedMap(text: string, marker: string): string | undefined {
  const match = text.match(new RegExp(`${marker}\\("([^"]+)"\\)`));
  return match?.[1];
}

function parsePrismaSchema(): PrismaModel[] {
  const schema = fs.readFileSync(SCHEMA_PATH, "utf8");
  const modelMatches = [...schema.matchAll(/model\s+(\w+)\s*\{([\s\S]*?)\n\}/g)];
  const models: PrismaModel[] = [];
  const modelNames = new Set(modelMatches.map((match) => match[1]));
  for (const match of modelMatches) {
    const modelName = match[1];
    const body = match[2];
    const objectName = extractQuotedMap(body, "@@map") || modelName;
    const fields: PrismaField[] = [];
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("//") || line.startsWith("@@")) continue;
      const fieldMatch = line.match(/^(\w+)\s+([A-Za-z0-9_\[\]?]+)(.*)$/);
      if (!fieldMatch) continue;
      const fieldName = fieldMatch[1];
      const rawType = fieldMatch[2];
      const attributes = fieldMatch[3] || "";
      const typeName = rawType.replace(/\[\]|\?/g, "");
      const isScalar = SCALAR_TYPES.has(typeName);
      const isRelation = modelNames.has(typeName) && !isScalar;
      fields.push({
        modelName,
        fieldName,
        columnName: extractQuotedMap(attributes, "@map") || fieldName,
        typeName,
        isScalar,
        isRelation,
        attributes: attributes.trim(),
      });
    }
    models.push({
      modelName,
      objectName,
      objectId: `prisma:data:${objectName}`,
      fields,
    });
  }
  return models;
}

function operationClass(operation: string): string | undefined {
  if (READ_OPS.has(operation)) return "read";
  if (CREATE_OPS.has(operation)) return "create";
  if (UPDATE_OPS.has(operation)) return "update";
  if (DELETE_OPS.has(operation)) return "delete";
  return undefined;
}

function findReceivers(text: string): Set<string> {
  const receivers = new Set<string>(["prisma"]);
  for (const match of text.matchAll(/const\s+(\w+)\s*=\s*prisma\b/g)) receivers.add(match[1]);
  for (const match of text.matchAll(/function\s+\w+\s*\([^)]*(\w+)\s*:\s*PrismaClient[^)]*\)/g)) receivers.add(match[1]);
  return receivers;
}

function detectCodeReferences(models: PrismaModel[], codeFiles: string[]): { accepted: CodeReference[]; skipped: any[] } {
  const byClientProperty = new Map<string, PrismaModel>();
  for (const model of models) byClientProperty.set(model.modelName.charAt(0).toLowerCase() + model.modelName.slice(1), model);
  const accepted: CodeReference[] = [];
  const skipped: any[] = [];
  for (const fullPath of codeFiles) {
    const filePath = fixturePath(fullPath);
    const fileId = `prisma:file:${filePath}`;
    const text = fs.readFileSync(fullPath, "utf8");
    const receivers = findReceivers(text);
    const lines = text.split(/\r?\n/);
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex];
      for (const match of line.matchAll(/\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\s*\(/g)) {
        const receiver = match[1];
        const modelProperty = match[2];
        const operation = match[3];
        const col = (match.index || 0) + 1;
        const receiverRoot = receiver.split(".").pop() || receiver;
        if (!receivers.has(receiverRoot)) {
          skipped.push({ filePath, line: lineIndex + 1, column: col, receiver, modelProperty, operation, reason: "receiver_not_resolved" });
          continue;
        }
        const model = byClientProperty.get(modelProperty);
        const opClass = operationClass(operation);
        if (!model) {
          skipped.push({ filePath, line: lineIndex + 1, column: col, receiver, modelProperty, operation, reason: "model_not_found_in_schema" });
          continue;
        }
        if (!opClass) {
          skipped.push({ filePath, line: lineIndex + 1, column: col, receiver, modelProperty, operation, reason: "unsupported_prisma_operation" });
          continue;
        }
        const referenceId = `prisma:ref:${hashId(`${filePath}:${lineIndex + 1}:${col}:${model.modelName}:${operation}`)}`;
        accepted.push({
          referenceId,
          fileId,
          filePath,
          receiver,
          modelProperty,
          modelName: model.modelName,
          operation,
          operationClass: opClass,
          dataObjectId: model.objectId,
          qualifiedName: `prisma.${model.objectName}`,
          line: lineIndex + 1,
          column: col,
          accepted: true,
        });
      }
      for (const match of line.matchAll(/\b([A-Za-z_$][\w$]*)\s*\[[^\]]+\]\.([A-Za-z_$][\w$]*)\s*\(/g)) {
        skipped.push({ filePath, line: lineIndex + 1, column: (match.index || 0) + 1, receiver: match[1], operation: match[2], reason: "dynamic_model_property" });
      }
    }
  }
  return { accepted, skipped };
}

function buildModuleEdges(codeFiles: string[]): any[] {
  const fileByLocalModule = new Map<string, string>();
  for (const fullPath of codeFiles) {
    const fp = fixturePath(fullPath);
    fileByLocalModule.set(`./${path.basename(fp, path.extname(fp))}`, `prisma:file:${fp}`);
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
        edge_id: `prisma:edge:${hashId(`${fp}->${target}`)}`,
        from_file_id: `prisma:file:${fp}`,
        to_file_id: target,
        edge_kind: "static_import",
        evidence_tier: "accepted_static_parse",
        claim_safety_note: "One file using another from Prisma fixture static evidence. Not runtime lineage.",
      });
    }
  }
  return edges;
}

function build(): void {
  ensureDir(OUT_RENDER);
  ensureDir(OUT_SEMANTICS);
  ensureDir(REPORT_DIR);
  const models = parsePrismaSchema();
  const codeFiles = listCodeFiles(SRC_ROOT);
  const codeRefs = detectCodeReferences(models, codeFiles);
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
    const fileId = `prisma:file:${fp}`;
    return {
      render_kind: "file_tile",
      file_id: fileId,
      repo_relative_path: fp,
      label: path.basename(fp),
      incoming_degree: incoming.get(fileId) || 0,
      outgoing_degree: outgoing.get(fileId) || 0,
      importance_score: Math.max(0.35, 1 - index * 0.18),
      layout: { q: index, r: index === 0 ? 0 : -1, x: index, y: index === 0 ? 0 : -1, z: 0, layout_role: index === 0 ? "client" : "feature" },
      visual_role_hint: index === 0 ? "client" : "feature",
      inventory_only: false,
      partial_extraction_warning: "Prisma fixture static evidence only.",
      claim_safety_note: "Shown on the map from accepted Prisma fixture rows. Not runtime proof.",
    };
  });
  const dataStars = models.map((model) => {
    const accepted_ray_count = raysByObject.get(model.objectId) || 0;
    return {
      render_kind: "data_star",
      data_object_id: model.objectId,
      qualified_name: `prisma.${model.objectName}`,
      label: model.objectName,
      schema_name: "prisma",
      object_kind: "table",
      prisma_model_name: model.modelName,
      ray_eligible: true,
      accepted_ray_count,
      has_accepted_bridge_evidence: accepted_ray_count > 0,
      no_bridge_evidence: accepted_ray_count === 0,
      dark_star_state: accepted_ray_count > 0 ? "lit_accepted_bridge" : "dark_no_accepted_bridge",
      not_unused_proof: true,
      attribute_count: model.fields.length,
      claim_safety_note: "Prisma model mapped to a DATA object from schema evidence. Not runtime database proof.",
    };
  });
  const dataAttributes = models.flatMap((model) =>
    model.fields.map((field) => ({
      render_kind: "data_attribute",
      data_object_id: `prisma:data_attribute:${model.objectName}.${field.columnName}`,
      qualified_name: `prisma.${model.objectName}.${field.columnName}`,
      label: field.columnName,
      object_kind: field.isRelation ? "relation" : "column",
      parent_data_object_id: model.objectId,
      parent_qualified_name: `prisma.${model.objectName}`,
      parent_resolution_status: "resolved",
      ray_eligible: false,
      prisma_model_name: field.modelName,
      prisma_field_name: field.fieldName,
      prisma_field_type: field.typeName,
      claim_safety_note: "Nested Prisma model field metadata. Not a peer DATA object.",
    })),
  );
  const dataRays = codeRefs.accepted.map((ref) => ({
    render_kind: "data_ray",
    ray_id: `prisma:ray:${ref.referenceId.split(":").pop()}`,
    from_file_id: ref.fileId,
    from_file_ref: ref.filePath,
    from_reference_id: ref.referenceId,
    to_data_object_id: ref.dataObjectId,
    to_qualified_name: ref.qualifiedName,
    bridge_id: `prisma:bridge:${ref.referenceId.split(":").pop()}`,
    bridge_kind: `prisma_${ref.operationClass}_model`,
    operation: ref.operationClass,
    source_expression_kind: "prisma_client_model_operation",
    evidence_tier: "accepted_static_parse",
    runtime_access_claimed: false,
    data_lineage_claimed: false,
    claim_safety_note: "Accepted static Prisma code to DATA reference. Not runtime lineage or safe-edit proof.",
  }));
  const operationCounts = dataRays.reduce((acc: Record<string, number>, ray: any) => {
    acc[ray.operation] = (acc[ray.operation] || 0) + 1;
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
    unmatched_reference_count: codeRefs.skipped.length,
    skipped_dynamic_reference_count: codeRefs.skipped.filter((row) => row.reason === "dynamic_model_property").length,
    unsupported_storage_count: 0,
    requiredBanner: "PARTIAL EXTRACTION",
    canPresentAsCompleteGraph: false,
    render_readiness: {
      file_layer: "ready",
      module_edge_layer: "ready_static_edges_only",
      data_star_layer: "ready",
      data_attribute_layer: "ready_nested_metadata",
      db_internal_function_layer: "ready_empty",
      data_ray_layer: "ready_accepted_prisma_v0_only",
      external_rim_layer: "not_in_this_pack",
    },
  };
  const coverage = {
    requiredBanner: "PARTIAL EXTRACTION",
    canPresentAsCompleteGraph: false,
    file_tiles_shown: fileTiles.length,
    files_inventoried: codeFiles.length,
    inventory_only_files_excluded: 0,
    conservative_unparsed_source_data_gap: 0,
    accepted_data_rays: dataRays.length,
    bridged_data_objects: summary.bridged_data_star_count,
    dark_data_stars: summary.dark_data_star_count,
    dark_star_meaning: "no accepted bridge evidence under partial coverage",
    dark_star_not_claims: ["unused", "dead schema", "no code reference", "safe to delete"],
    missing_edge_meaning: "missing edge does not prove no dependency",
    isolated_file_meaning: "isolated file does not prove unused",
    known_detector_limits: ["Prisma adapter v0 only accepts static model.operation calls", "dynamic model properties and raw SQL are skipped"],
  };
  const manifest = {
    schemaVersion: "akasha.build_manifest.v0",
    target: { targetId: TARGET_ID, displayName: "Prisma fixture", repositoryKind: "fixture", sourcePolicy: "fixture_adapter_only", repoRoot: repoPath(FIXTURE_ROOT) },
    adapter: { adapterId: "prisma", manifest: "../../../../adapters/prisma/akasha-adapter-manifest.v0.json", producerKind: "adapter_pipeline", rendererFrameworkAgnostic: true },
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
  writeNdjson(path.join(OUT_SEMANTICS, "prisma_models.ndjson"), models.map(({ fields, ...model }) => ({ ...model, field_count: fields.length, sourceArtifact: repoPath(SCHEMA_PATH) })));
  writeNdjson(path.join(OUT_SEMANTICS, "prisma_model_fields.ndjson"), models.flatMap((model) => model.fields.map((field) => ({ ...field, parentObjectId: model.objectId, sourceArtifact: repoPath(SCHEMA_PATH) }))));
  writeNdjson(path.join(OUT_SEMANTICS, "prisma_code_data_references.ndjson"), codeRefs.accepted);
  const buildReport = {
    verdict: "PRISMA_FIXTURE_BUILD_READY",
    fixtureRoot: repoPath(FIXTURE_ROOT),
    renderPackRoot: repoPath(OUT_RENDER),
    semanticsRoot: repoPath(OUT_SEMANTICS),
    modelsParsed: models.length,
    dataObjectsEmitted: dataStars.length,
    attributesEmitted: dataAttributes.length,
    prismaCodeReferencesFound: codeRefs.accepted.length,
    acceptedDataRaysEmitted: dataRays.length,
    unknownCandidateRefsSkipped: codeRefs.skipped.length,
    operationCounts,
    skippedExamples: codeRefs.skipped,
    claimSemantics: {
      staticEvidenceOnly: true,
      notRuntimeLineage: true,
      notSafeEditGraph: true,
      notSecurityVerdict: true,
    },
  };
  writeJson(path.join(REPORT_DIR, "prisma-fixture-build-report.json"), buildReport);
  console.log(JSON.stringify(buildReport, null, 2));
}

parseArgs();
build();
