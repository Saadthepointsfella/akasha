import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { REPO_SCAN_FORBIDDEN_CLAIMS } from "./repo-scan-artifacts-v0";
import { REPO_CAPABILITIES } from "./repo-capability-registry-v0";

const ROOT = process.cwd();

type Verdict =
  | "REPO_ORCHESTRATION_VALIDATION_READY"
  | "NEEDS_REPO_SOURCE_ARTIFACT_FIX"
  | "NEEDS_DETECTION_ARTIFACT_FIX"
  | "NEEDS_TOOLCHAIN_ARTIFACT_FIX"
  | "REPO_DATA_INVENTORY_VALIDATION_READY"
  | "NEEDS_DATA_INVENTORY_SCHEMA_FIX"
  | "NEEDS_DATA_INVENTORY_PROVENANCE_FIX"
  | "NEEDS_RAW_SQL_DISPATCH_GUARD_FIX"
  | "NEEDS_RAW_SQL_UNKNOWN_PRESERVATION_FIX"
  | "REPO_SUPABASE_DISPATCH_VALIDATION_READY"
  | "NEEDS_SUPABASE_OUTPUT_FIX"
  | "NEEDS_SUPABASE_DATA_INVENTORY_GUARD_FIX"
  | "NEEDS_SUPABASE_PROVENANCE_FIX"
  | "NEEDS_SUPABASE_UNKNOWN_PRESERVATION_FIX"
  | "NEEDS_SUPABASE_STORAGE_RPC_GUARD_FIX"
  | "NEEDS_ORCHESTRATION_PLAN_FIX"
  | "NEEDS_DISPATCH_RESULT_FIX"
  | "NEEDS_FIXTURE_BOUND_CLASSIFICATION_FIX"
  | "NEEDS_UNSUPPORTED_SURFACE_FIX"
  | "NEEDS_UNKNOWN_PRESERVATION_FIX"
  | "NEEDS_FORBIDDEN_CLAIM_FIX"
  | "NEEDS_RENDER_PACK_VALIDATION_FIX"
  | "REPO_RENDER_PACK_VALIDATION_READY"
  | "NEEDS_RENDER_PACK_OUTPUT_FIX"
  | "NEEDS_RENDER_PACK_MANIFEST_FIX"
  | "NEEDS_RENDER_DATA_STAR_FIX"
  | "NEEDS_RENDER_DATA_RAY_FIX"
  | "NEEDS_RENDER_FILE_TILE_FIX"
  | "NEEDS_RENDER_PACK_TARGET_VALIDATION_FIX"
  | "REPO_CONTEXT_PACKET_VALIDATION_READY"
  | "NEEDS_CONTEXT_PACKET_OUTPUT_FIX"
  | "NEEDS_CONTEXT_PACKET_MANIFEST_FIX"
  | "NEEDS_CONTEXT_PACKET_EVIDENCE_FIX"
  | "NEEDS_CONTEXT_PACKET_FORBIDDEN_CLAIM_FIX"
  | "NEEDS_CONTEXT_PACKET_FIX"
  | "REPO_PRISMA_INVENTORY_VALIDATION_READY"
  | "NEEDS_PRISMA_OBJECT_MAPPING_FIX"
  | "NEEDS_PRISMA_ATTRIBUTE_MAPPING_FIX"
  | "NEEDS_PRISMA_PROVENANCE_FIX"
  | "NEEDS_INVENTORY_MERGE_FIX"
  | "REPO_CAPABILITY_VALIDATION_READY"
  | "NEEDS_CAPABILITY_REPORT_FIX"
  | "NEEDS_CAPABILITY_CLASSIFICATION_FIX"
  | "NEEDS_FIXTURE_BOUND_GUARD_FIX"
  | "NEEDS_LANGUAGE_SUBSTRATE_GUARD_FIX"
  | "NEEDS_RUST_DATA_BRIDGE_CLAIM_FIX"
  | "REPO_RUST_SUBSTRATE_VALIDATION_READY"
  | "REPO_RUST_SQLX_VALIDATION_READY"
  | "NEEDS_RUST_SCAN_MODE_POLICY_FIX"
  | "NEEDS_RUST_SUBSTRATE_OUTPUT_FIX"
  | "NEEDS_RUST_SEMANTIC_MODE_POLICY_FIX"
  | "NEEDS_RUST_SCIP_INDEX_FIX"
  | "NEEDS_RUST_SCIP_PROJECTION_FIX"
  | "NEEDS_RUST_SQLX_CONTEXT_JOIN_FIX"
  | "NEEDS_DIESEL_INVENTORY_FIX"
  | "NEEDS_SEAORM_INVENTORY_FIX"
  | "NEEDS_DIESEL_DISPATCH_FIX"
  | "NEEDS_SEAORM_DISPATCH_FIX"
  | "NEEDS_RUST_ORM_CONTEXT_JOIN_FIX"
  | "NEEDS_RUST_ORM_PROVENANCE_GUARD_FIX"
  | "NEEDS_RUST_TOOLCHAIN_GUARD_FIX"
  | "NEEDS_RUST_SQLX_OUTPUT_FIX"
  | "NEEDS_RUST_SQLX_DATA_GUARD_FIX"
  | "NEEDS_RUST_SQLX_QUERY_FILE_GUARD_FIX"
  | "NEEDS_RUST_SQLX_UNKNOWN_PRESERVATION_FIX"
  | "NEEDS_RUST_SQLX_RENDER_MERGE_FIX"
  | "PYTHON_SCIP_REPO_BUILD_MODE_READY_WITH_SCOPED_GAPS"
  | "NEEDS_PYTHON_SCIP_INDEX_REPO_FIX"
  | "NEEDS_PYTHON_SCIP_PROVENANCE_FIX"
  | "NEEDS_PYTHON_DATA_BRIDGE_GUARD_FIX"
  | "NEEDS_PYTHON_BUILD_MODE_POLICY_FIX";

function parseArgs(): { target: string } {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--target") return { target: args[++i] || "" };
  }
  throw new Error("--target is required.");
}

function repoRel(fullPath: string): string {
  return path.relative(ROOT, fullPath).replace(/\\/g, "/");
}

function resolveTarget(input: string): string {
  const full = path.isAbsolute(input) ? input : path.join(ROOT, input);
  const root = path.resolve(ROOT);
  const resolved = path.resolve(full);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) throw new Error(`Target must stay inside Akasha workspace: ${input}`);
  return resolved;
}

function readJson(filePath: string, errors: string[], verdictHint: Verdict): any {
  if (!fs.existsSync(filePath)) {
    errors.push(`${verdictHint}: missing ${repoRel(filePath)}`);
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    errors.push(`${verdictHint}: invalid JSON ${repoRel(filePath)}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function readNdjson(filePath: string, errors: string[], verdictHint: Verdict): any[] {
  if (!fs.existsSync(filePath)) {
    errors.push(`${verdictHint}: missing ${repoRel(filePath)}`);
    return [];
  }
  // Buffer-based line read: large merged substrates (Hyperswitch: 1.52 GB language_references.ndjson
  // with ~1.47M scip_rust rows) exceed V8's max string length, so the legacy readFileSync(...,"utf8")
  // threw "Cannot create a string longer than 0x1fffffe8 characters" and failed validation on a
  // perfectly valid file. A Buffer (max ~2 GB) is decoded line by line — same per-line JSON.parse +
  // error collection, no whole-file string. Byte-equivalent on well-formed NDJSON.
  const raw = fs.readFileSync(filePath);
  if (raw.length === 0) return [];
  const rows: any[] = [];
  let start = 0;
  let lineNo = 0;
  const handleLine = (s: number, e: number): void => {
    let end = e;
    if (end > s && raw[end - 1] === 0x0d) end -= 1; // strip trailing \r
    if (end <= s) return; // skip blank lines (legacy .trim() dropped leading/trailing blank lines)
    lineNo += 1;
    const line = raw.toString("utf8", s, end);
    try {
      rows.push(JSON.parse(line));
    } catch (error) {
      errors.push(`${verdictHint}: invalid NDJSON ${repoRel(filePath)} line ${lineNo}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === 0x0a) { handleLine(start, i); start = i + 1; }
  }
  if (start < raw.length) handleLine(start, raw.length);
  return rows;
}

function flattenStrings(value: any, keyPath: string[] = []): Array<{ path: string; value: string }> {
  if (typeof value === "string") {
    const pathKey = keyPath.join(".");
    if (/forbiddenClaims|forbiddenClaimsNotMade|caveats|claimSemantics/i.test(pathKey)) return [];
    return [{ path: pathKey, value }];
  }
  if (Array.isArray(value)) return value.flatMap((item, index) => flattenStrings(item, [...keyPath, String(index)]));
  if (value && typeof value === "object") return Object.entries(value).flatMap(([key, item]) => flattenStrings(item, [...keyPath, key]));
  return [];
}

// Forbidden-claim terms are matched on WORD BOUNDARIES (JS \b, where `_` is a word char),
// not as bare substrings. This catches genuine standalone or multi-word claims (e.g. "secure",
// "complete dependency graph") while not false-flagging the same letters embedded inside
// real identifiers or hashes (e.g. a table name "tests_trackedprotectedselfreffk" containing
// "protected", or a SHA fragment "fd3dead..." containing "dead"). Negated mentions remain
// excluded. This is a precision fix, not a relaxation of the gate against real claims.
const FORBIDDEN_CLAIM_MATCHERS = REPO_SCAN_FORBIDDEN_CLAIMS.map((term) => ({
  term,
  re: new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i"),
}));

function forbiddenHits(...values: any[]): any[] {
  const hits: any[] = [];
  for (const value of values) {
    for (const row of flattenStrings(value)) {
      for (const { term, re } of FORBIDDEN_CLAIM_MATCHERS) {
        if (re.test(row.value) && !/not |no |does not|forbidden|must not|do not/i.test(row.value)) {
          hits.push({ path: row.path, term, value: row.value });
        }
      }
    }
  }
  return hits;
}

function pathUnderTarget(target: string, maybeRel: string | undefined): boolean {
  if (!maybeRel) return true;
  const full = path.isAbsolute(maybeRel) ? maybeRel : path.join(ROOT, maybeRel);
  const resolvedTarget = path.resolve(target);
  const resolved = path.resolve(full);
  return resolved === resolvedTarget || resolved.startsWith(`${resolvedTarget}${path.sep}`);
}

function runTargetValidator(renderPackPath: string): { ok: boolean; status: number | null; stderr: string } {
  const result = spawnSync("cmd", ["/c", "pnpm", "akasha:validate:target:v0", "--", "--target", renderPackPath], { cwd: ROOT, encoding: "utf8", timeout: 60000 });
  return { ok: result.status === 0, status: result.status, stderr: result.stderr || "" };
}

function hasEvidenceRefs(row: any): boolean {
  return Array.isArray(row?.evidence_refs) && row.evidence_refs.length > 0
    || Array.isArray(row?.evidenceRefs) && row.evidenceRefs.length > 0
    || Array.isArray(row?.provenance) && row.provenance.length > 0;
}

function validateRenderPack(targetRoot: string, errors: string[]): { counts: Record<string, number>; artifacts: any[] } {
  const renderPath = path.join(targetRoot, "render-pack/v1");
  const required = [
    "akasha-build-manifest.v0.json",
    "render_file_tiles.ndjson",
    "render_module_edges.ndjson",
    "render_data_stars.ndjson",
    "render_data_attributes.ndjson",
    "render_db_internal_functions.ndjson",
    "render_data_rays.ndjson",
    "data_ray_code_contexts.ndjson",
    "render_coverage_overlay.json",
    "render_pack_summary.json",
  ];
  for (const file of required) {
    if (!fs.existsSync(path.join(renderPath, file))) errors.push(`NEEDS_RENDER_PACK_OUTPUT_FIX: missing ${repoRel(path.join(renderPath, file))}`);
  }
  const buildManifest = readJson(path.join(renderPath, "akasha-build-manifest.v0.json"), errors, "NEEDS_RENDER_PACK_MANIFEST_FIX");
  const summary = readJson(path.join(renderPath, "render_pack_summary.json"), errors, "NEEDS_RENDER_PACK_OUTPUT_FIX");
  const coverage = readJson(path.join(renderPath, "render_coverage_overlay.json"), errors, "NEEDS_RENDER_PACK_OUTPUT_FIX");
  const tiles = readNdjson(path.join(renderPath, "render_file_tiles.ndjson"), errors, "NEEDS_RENDER_FILE_TILE_FIX");
  const edges = readNdjson(path.join(renderPath, "render_module_edges.ndjson"), errors, "NEEDS_RENDER_PACK_OUTPUT_FIX");
  const stars = readNdjson(path.join(renderPath, "render_data_stars.ndjson"), errors, "NEEDS_RENDER_DATA_STAR_FIX");
  const attrs = readNdjson(path.join(renderPath, "render_data_attributes.ndjson"), errors, "NEEDS_RENDER_PACK_OUTPUT_FIX");
  const dbFns = readNdjson(path.join(renderPath, "render_db_internal_functions.ndjson"), errors, "NEEDS_RENDER_PACK_OUTPUT_FIX");
  const rays = readNdjson(path.join(renderPath, "render_data_rays.ndjson"), errors, "NEEDS_RENDER_DATA_RAY_FIX");
  const codeContexts = readNdjson(path.join(renderPath, "data_ray_code_contexts.ndjson"), errors, "NEEDS_CODE_CONTEXT_SIDECAR_FIX");
  const languageSymbols = buildManifest?.languageSubstrate?.symbols
    ? readNdjson(path.join(renderPath, String(buildManifest.languageSubstrate.root || ""), String(buildManifest.languageSubstrate.symbols || "")), errors, "NEEDS_TS_SYMBOL_CONTAINMENT_VALIDATION_FIX")
    : [];
  const languageSymbolsById = new Map(languageSymbols.map((row: any) => [row.symbolId, row]));
  function containsRange(range: any, loc: any): boolean {
    const startLine = Number(range?.startLine);
    const endLine = Number(range?.endLine);
    const rayLine = Number(loc?.startLine);
    if (!Number.isFinite(startLine) || !Number.isFinite(endLine) || !Number.isFinite(rayLine)) return false;
    if (startLine > rayLine || endLine < rayLine) return false;
    const rayColumn = Number(loc?.startColumn);
    if (Number.isFinite(rayColumn)) {
      const startColumn = Number(range?.startColumn);
      const endColumn = Number(range?.endColumn);
      if (rayLine === startLine && Number.isFinite(startColumn) && rayColumn < startColumn) return false;
      if (rayLine === endLine && Number.isFinite(endColumn) && rayColumn > endColumn) return false;
    }
    return true;
  }

  if (buildManifest?.schemaVersion !== "akasha.build_manifest.v0") errors.push("NEEDS_RENDER_PACK_MANIFEST_FIX: build manifest schemaVersion mismatch");
  if (buildManifest?.target?.repositoryKind !== "repo_scan") errors.push("NEEDS_RENDER_PACK_MANIFEST_FIX: render-pack target.repositoryKind must be repo_scan");
  for (const included of buildManifest?.includedFiles || []) {
    if (!included.path || !included.inclusionReason || !included.evidenceRef) {
      errors.push(`NEEDS_RENDER_PACK_MANIFEST_FIX: included file missing inclusionReason/evidenceRef ${JSON.stringify(included).slice(0, 120)}`);
    }
  }
  const starIds = new Set(stars.map((star: any) => star.data_object_id));
  const fileIds = new Set(tiles.map((tile: any) => tile.file_id));
  for (const star of stars) {
    if (!star.data_object_id || !star.qualified_name) errors.push(`NEEDS_RENDER_DATA_STAR_FIX: DATA star missing identity ${JSON.stringify(star).slice(0, 120)}`);
    if (!hasEvidenceRefs(star)) errors.push(`NEEDS_RENDER_DATA_STAR_FIX: DATA star missing evidence/provenance ${star.data_object_id || star.qualified_name}`);
  }
  for (const ray of rays) {
    if (!starIds.has(ray.to_data_object_id)) errors.push(`NEEDS_RENDER_DATA_RAY_FIX: render DATA ray target missing DATA star ${ray.ray_id}`);
    if (!fileIds.has(ray.from_file_id)) errors.push(`NEEDS_RENDER_DATA_RAY_FIX: render DATA ray source missing FILE tile ${ray.ray_id}`);
    if (!hasEvidenceRefs(ray)) errors.push(`NEEDS_RENDER_DATA_RAY_FIX: render DATA ray missing evidence refs ${ray.ray_id}`);
    if (ray.runtime_access_claimed !== false || ray.data_lineage_claimed !== false || ray.security_verdict_claimed !== false || ray.complete_graph_claimed !== false) {
      errors.push(`NEEDS_RENDER_DATA_RAY_FIX: render DATA ray made a forbidden positive claim ${ray.ray_id}`);
    }
  }
  const rayIds = new Set(rays.map((ray: any) => ray.ray_id));
  const referenceIds = new Set(rays.map((ray: any) => ray.from_reference_id).filter(Boolean));
  if (rays.length > 0 && codeContexts.length !== rays.length) {
    errors.push(`NEEDS_CODE_CONTEXT_SIDECAR_FIX: DATA ray code context count mismatch rays=${rays.length} contexts=${codeContexts.length}`);
  }
  for (const row of codeContexts) {
    if (row.schemaVersion !== "akasha.data_ray_code_context.v0") errors.push(`NEEDS_CODE_CONTEXT_SIDECAR_FIX: code context schemaVersion mismatch ${row.dataRayId}`);
    if (!rayIds.has(row.dataRayId)) errors.push(`NEEDS_CODE_CONTEXT_EVIDENCE_FIX: code context references missing DATA ray ${row.dataRayId}`);
    if (row.sourceReferenceId && !referenceIds.has(row.sourceReferenceId)) errors.push(`NEEDS_CODE_CONTEXT_EVIDENCE_FIX: code context sourceReferenceId not present on render rays ${row.sourceReferenceId}`);
    const sourceFilePath = String(row.sourceFilePath || row.sourceLocation?.filePath || "");
    if (sourceFilePath.includes("\\") || path.isAbsolute(sourceFilePath)) errors.push(`NEEDS_DATA_RAY_SOURCE_SPAN_FIX: invalid sourceFilePath ${sourceFilePath}`);
    const hasLine = Number.isFinite(Number(row.sourceLocation?.startLine)) && Number(row.sourceLocation?.startLine) > 0;
    if (row.codeContextLevel === "file_span_only" && !hasLine) errors.push(`NEEDS_DATA_RAY_SOURCE_SPAN_FIX: file_span_only context missing startLine ${row.dataRayId}`);
    if (row.sourceLocationStatus === "missing" && row.codeContextLevel !== "unresolved") errors.push(`NEEDS_DATA_RAY_SOURCE_SPAN_FIX: missing span labeled as ${row.codeContextLevel} ${row.dataRayId}`);
    if (row.codeContextLevel !== "enclosing_symbol" && (row.enclosingSymbolId || row.enclosingSymbolName || row.enclosingSymbolRange)) {
      errors.push(`NEEDS_CODE_CONTEXT_EVIDENCE_FIX: enclosing symbol fields present without enclosing_symbol context ${row.dataRayId}`);
    }
    if (row.codeContextLevel === "enclosing_symbol" && row.substrateBacked !== true) {
      errors.push(`NEEDS_CODE_CONTEXT_EVIDENCE_FIX: enclosing_symbol context requires substrateBacked=true ${row.dataRayId}`);
    }
    if (row.codeContextLevel === "enclosing_symbol") {
      // Enclosing-symbol joins are language-specific: supabase-postgres -> scip_typescript,
      // rust-sqlx -> scip_rust. Each must use its own semantic tier and resolve to an emitted
      // symbol in that substrate.
      const isRustOrm = ["rust-sqlx", "rust-diesel", "rust-seaorm"].includes(String(row.sourceAdapterId));
      const expectedTier = isRustOrm ? "scip_rust" : "scip_typescript";
      const joinFix = row.sourceAdapterId === "rust-sqlx" ? "NEEDS_RUST_SQLX_CONTEXT_JOIN_FIX" : isRustOrm ? "NEEDS_RUST_ORM_CONTEXT_JOIN_FIX" : "NEEDS_TS_ENCLOSING_SYMBOL_JOIN_FIX";
      const containFix = row.sourceAdapterId === "rust-sqlx" ? "NEEDS_RUST_SQLX_CONTEXT_JOIN_FIX" : isRustOrm ? "NEEDS_RUST_ORM_CONTEXT_JOIN_FIX" : "NEEDS_TS_SYMBOL_CONTAINMENT_VALIDATION_FIX";
      const symbol: any = languageSymbolsById.get(row.enclosingSymbolId);
      if (!symbol) errors.push(`${joinFix}: enclosing symbol missing from ${expectedTier} substrate ${row.dataRayId}`);
      if (row.substrateEvidenceTier !== expectedTier) errors.push(`${joinFix}: enclosing symbol must use ${expectedTier} tier ${row.dataRayId}`);
      if (row.codeContextSubstrateBacked === false) errors.push(`${joinFix}: enclosing_symbol context must not record codeContextSubstrateBacked=false ${row.dataRayId}`);
      if (symbol && symbol.path !== row.sourceFilePath) errors.push(`${containFix}: enclosing symbol file path mismatch ${row.dataRayId}`);
      if (symbol && !containsRange(row.enclosingSymbolRange || symbol.sourceLocation, row.sourceLocation)) {
        errors.push(`${containFix}: DATA ray span not contained by enclosing symbol range ${row.dataRayId}`);
      }
      if ((row.joinDiagnostics || []).some((item: string) => String(item).startsWith("ambiguous_enclosing_symbol_tie"))) {
        errors.push(`${joinFix}: ambiguous join emitted as enclosing_symbol ${row.dataRayId}`);
      }
    }
    if (row.substrateEvidenceTier === "semantic_build_check" && row.substrateBacked !== true) {
      errors.push(`NEEDS_CODE_CONTEXT_EVIDENCE_FIX: semantic evidence tier requires substrate-backed context ${row.dataRayId}`);
    }
    const caveats = Array.isArray(row.caveats) ? row.caveats : [];
    if (row.codeContextLevel === "enclosing_symbol") {
      if (!caveats.some((line: string) => /static (TypeScript|Rust) SCIP range containment|No caller, callee, or call graph/i.test(line))) {
        errors.push(`NEEDS_CODE_CONTEXT_SIDECAR_FIX: enclosing symbol caveat missing static-containment limitation ${row.dataRayId}`);
      }
    } else if (!caveats.some((line: string) => /No enclosing function|file\/span/i.test(line))) {
      errors.push(`NEEDS_CODE_CONTEXT_SIDECAR_FIX: code context caveat missing file/span limitation ${row.dataRayId}`);
    }
  }
  for (const tile of tiles) {
    const filePath = String(tile.repo_relative_path || tile.file_path || "");
    if (!tile.file_id || !filePath) errors.push(`NEEDS_RENDER_FILE_TILE_FIX: FILE tile missing identity ${JSON.stringify(tile).slice(0, 120)}`);
    if (/(^|\/)(topology|agent-context-readiness|render-pack|adapter-outputs)(\/|$)/.test(filePath)) {
      errors.push(`NEEDS_RENDER_FILE_TILE_FIX: FILE tile includes generated output path ${filePath}`);
    }
    if (!hasEvidenceRefs(tile)) errors.push(`NEEDS_RENDER_FILE_TILE_FIX: FILE tile missing evidence refs ${tile.file_id || filePath}`);
  }
  const expected = [
    ["file_tile_count", tiles.length],
    ["module_edge_count", edges.length],
    ["data_star_count", stars.length],
    ["data_attribute_count", attrs.length],
    ["db_internal_function_count", dbFns.length],
    ["data_ray_count", rays.length],
    ["dataRayCodeContextCount", codeContexts.length],
  ] as const;
  for (const [field, count] of expected) {
    if (summary?.[field] !== count) errors.push(`NEEDS_RENDER_PACK_OUTPUT_FIX: render summary ${field} mismatch summary=${summary?.[field]} actual=${count}`);
  }
  const validation = runTargetValidator(renderPath);
  if (!validation.ok) errors.push(`NEEDS_RENDER_PACK_TARGET_VALIDATION_FIX: target validator failed status=${validation.status} ${validation.stderr}`);
  return {
    counts: {
      fileTiles: tiles.length,
      moduleEdges: edges.length,
      dataStars: stars.length,
      dataAttributes: attrs.length,
      dbInternalFunctions: dbFns.length,
      dataRays: rays.length,
      dataRayCodeContexts: codeContexts.length,
    },
    artifacts: [buildManifest, summary, coverage, tiles, edges, stars, attrs, dbFns, rays, codeContexts],
  };
}

function validateContextPackets(targetRoot: string, errors: string[]): { counts: Record<string, number>; artifacts: any[] } {
  const contextPath = path.join(targetRoot, "context-packets");
  if (!fs.existsSync(contextPath)) {
    errors.push(`NEEDS_CONTEXT_PACKET_OUTPUT_FIX: missing ${repoRel(contextPath)}`);
    return { counts: {}, artifacts: [] };
  }
  const manifest = readJson(path.join(contextPath, "context-packet-manifest.v0.json"), errors, "NEEDS_CONTEXT_PACKET_MANIFEST_FIX");
  if (manifest?.schemaVersion !== "akasha.context_packet_manifest.v0") {
    errors.push("NEEDS_CONTEXT_PACKET_MANIFEST_FIX: packet manifest schemaVersion mismatch");
  }
  const packetFiles = fs.readdirSync(contextPath).filter((name) => name.endsWith(".json") && name !== "context-packet-manifest.v0.json").sort();
  if (manifest?.packetCount !== packetFiles.length) {
    errors.push(`NEEDS_CONTEXT_PACKET_MANIFEST_FIX: packet count mismatch manifest=${manifest?.packetCount} actual=${packetFiles.length}`);
  }
  const listed = new Set(manifest?.packetFiles || []);
  for (const file of packetFiles) {
    if (!listed.has(file)) errors.push(`NEEDS_CONTEXT_PACKET_MANIFEST_FIX: packet file missing from manifest ${file}`);
  }
  const sourceRenderPack = String(manifest?.sourceRenderPack || "");
  if (!sourceRenderPack.endsWith("render-pack/v1")) {
    errors.push(`NEEDS_CONTEXT_PACKET_MANIFEST_FIX: sourceRenderPack must point to render-pack/v1, got ${sourceRenderPack}`);
  }
  if (manifest?.sourceTargetType !== "repo_scan") {
    errors.push(`NEEDS_CONTEXT_PACKET_MANIFEST_FIX: sourceTargetType must be repo_scan, got ${manifest?.sourceTargetType}`);
  }
  const packets: any[] = [];
  for (const file of packetFiles) {
    const fullPath = path.join(contextPath, file);
    if (!pathUnderTarget(targetRoot, fullPath)) errors.push(`NEEDS_CONTEXT_PACKET_OUTPUT_FIX: packet path escapes target ${file}`);
    const packet = readJson(fullPath, errors, "NEEDS_CONTEXT_PACKET_OUTPUT_FIX");
    packets.push(packet);
    if (!Array.isArray(packet?.caveats) || packet.caveats.length === 0) errors.push(`NEEDS_CONTEXT_PACKET_EVIDENCE_FIX: packet missing caveats ${file}`);
    if (file !== "packet-schema-summary.json" && (!Array.isArray(packet?.sourceArtifacts) || packet.sourceArtifacts.length === 0)) {
      errors.push(`NEEDS_CONTEXT_PACKET_EVIDENCE_FIX: packet missing source artifacts ${file}`);
    }
    if (packet?.packetMetadata?.sourceTargetType && packet.packetMetadata.sourceTargetType !== "repo_scan") {
      errors.push(`NEEDS_CONTEXT_PACKET_MANIFEST_FIX: packet metadata sourceTargetType mismatch ${file}`);
    }
    if (Array.isArray(packet?.sourceArtifacts)) {
      for (const sourceArtifact of packet.sourceArtifacts) {
        if (typeof sourceArtifact === "string" && /(^|\/)(context-packets|adapter-outputs)(\/|$)/.test(sourceArtifact)) {
          errors.push(`NEEDS_CONTEXT_PACKET_EVIDENCE_FIX: packet source artifact points at generated output dir ${file}:${sourceArtifact}`);
        }
      }
    }
  }
  return { counts: { packetFiles: packetFiles.length }, artifacts: [manifest, ...packets] };
}

function chooseVerdict(errors: string[]): Verdict {
  const order: Verdict[] = [
    "NEEDS_REPO_SOURCE_ARTIFACT_FIX",
    "NEEDS_DETECTION_ARTIFACT_FIX",
    "NEEDS_TOOLCHAIN_ARTIFACT_FIX",
    "NEEDS_CAPABILITY_REPORT_FIX",
    "NEEDS_CAPABILITY_CLASSIFICATION_FIX",
    "NEEDS_FIXTURE_BOUND_GUARD_FIX",
    "NEEDS_LANGUAGE_SUBSTRATE_GUARD_FIX",
    "NEEDS_PYTHON_BUILD_MODE_POLICY_FIX",
    "NEEDS_PYTHON_SCIP_INDEX_REPO_FIX",
    "NEEDS_PYTHON_SCIP_PROVENANCE_FIX",
    "NEEDS_PYTHON_DATA_BRIDGE_GUARD_FIX",
    "NEEDS_RUST_DATA_BRIDGE_CLAIM_FIX",
    "NEEDS_RUST_SCAN_MODE_POLICY_FIX",
    "NEEDS_RUST_SUBSTRATE_OUTPUT_FIX",
    "NEEDS_RUST_TOOLCHAIN_GUARD_FIX",
    "NEEDS_RUST_SQLX_OUTPUT_FIX",
    "NEEDS_RUST_SQLX_DATA_GUARD_FIX",
    "NEEDS_RUST_SQLX_QUERY_FILE_GUARD_FIX",
    "NEEDS_RUST_SQLX_UNKNOWN_PRESERVATION_FIX",
    "NEEDS_RUST_SQLX_RENDER_MERGE_FIX",
    "NEEDS_RUST_SEMANTIC_MODE_POLICY_FIX",
    "NEEDS_RUST_SCIP_INDEX_FIX",
    "NEEDS_RUST_SCIP_PROJECTION_FIX",
    "NEEDS_RUST_SQLX_CONTEXT_JOIN_FIX",
    "NEEDS_DIESEL_INVENTORY_FIX",
    "NEEDS_SEAORM_INVENTORY_FIX",
    "NEEDS_DIESEL_DISPATCH_FIX",
    "NEEDS_SEAORM_DISPATCH_FIX",
    "NEEDS_RUST_ORM_CONTEXT_JOIN_FIX",
    "NEEDS_RUST_ORM_PROVENANCE_GUARD_FIX",
    "NEEDS_DATA_INVENTORY_SCHEMA_FIX",
    "NEEDS_DATA_INVENTORY_PROVENANCE_FIX",
    "NEEDS_PRISMA_OBJECT_MAPPING_FIX",
    "NEEDS_PRISMA_ATTRIBUTE_MAPPING_FIX",
    "NEEDS_PRISMA_PROVENANCE_FIX",
    "NEEDS_INVENTORY_MERGE_FIX",
    "NEEDS_RAW_SQL_DISPATCH_GUARD_FIX",
    "NEEDS_RAW_SQL_UNKNOWN_PRESERVATION_FIX",
    "NEEDS_SUPABASE_OUTPUT_FIX",
    "NEEDS_SUPABASE_DATA_INVENTORY_GUARD_FIX",
    "NEEDS_SUPABASE_PROVENANCE_FIX",
    "NEEDS_SUPABASE_UNKNOWN_PRESERVATION_FIX",
    "NEEDS_SUPABASE_STORAGE_RPC_GUARD_FIX",
    "NEEDS_ORCHESTRATION_PLAN_FIX",
    "NEEDS_DISPATCH_RESULT_FIX",
    "NEEDS_FIXTURE_BOUND_CLASSIFICATION_FIX",
    "NEEDS_UNSUPPORTED_SURFACE_FIX",
    "NEEDS_UNKNOWN_PRESERVATION_FIX",
    "NEEDS_FORBIDDEN_CLAIM_FIX",
    "NEEDS_RENDER_PACK_OUTPUT_FIX",
    "NEEDS_RENDER_PACK_MANIFEST_FIX",
    "NEEDS_RENDER_DATA_STAR_FIX",
    "NEEDS_RENDER_DATA_RAY_FIX",
    "NEEDS_RENDER_FILE_TILE_FIX",
    "NEEDS_RENDER_PACK_TARGET_VALIDATION_FIX",
    "NEEDS_CONTEXT_PACKET_OUTPUT_FIX",
    "NEEDS_CONTEXT_PACKET_MANIFEST_FIX",
    "NEEDS_CONTEXT_PACKET_EVIDENCE_FIX",
    "NEEDS_CONTEXT_PACKET_FORBIDDEN_CLAIM_FIX",
    "NEEDS_RENDER_PACK_VALIDATION_FIX",
    "NEEDS_CONTEXT_PACKET_FIX",
  ];
  for (const verdict of order) {
    if (errors.some((error) => error.startsWith(verdict))) return verdict;
  }
  return "REPO_ORCHESTRATION_VALIDATION_READY";
}

function main(): void {
  const { target } = parseArgs();
  const targetRoot = resolveTarget(target);
  const errors: string[] = [];
  const manifest = readJson(path.join(targetRoot, "repo-scan-manifest.v0.json"), errors, "NEEDS_REPO_SOURCE_ARTIFACT_FIX");
  const source = readJson(path.join(targetRoot, "akasha-repo-source.v0.json"), errors, "NEEDS_REPO_SOURCE_ARTIFACT_FIX");
  const detection = readJson(path.join(targetRoot, "akasha-repo-detection.v0.json"), errors, "NEEDS_DETECTION_ARTIFACT_FIX");
  const toolchain = readJson(path.join(targetRoot, "akasha-toolchain-report.v0.json"), errors, "NEEDS_TOOLCHAIN_ARTIFACT_FIX");
  const unsupported = readNdjson(path.join(targetRoot, "unsupported-surfaces.ndjson"), errors, "NEEDS_UNSUPPORTED_SURFACE_FIX");
  const unknowns = readNdjson(path.join(targetRoot, "unknowns.ndjson"), errors, "NEEDS_UNKNOWN_PRESERVATION_FIX");
  const capabilityReport = readJson(path.join(targetRoot, "akasha-capability-report.v0.json"), errors, "NEEDS_CAPABILITY_REPORT_FIX");
  const capabilityEvents = readNdjson(path.join(targetRoot, "capability-events.ndjson"), errors, "NEEDS_CAPABILITY_REPORT_FIX");
  const dataInventoryPath = path.join(targetRoot, "data-inventory/akasha-data-objects.json");
  const dataAttributesPath = path.join(targetRoot, "data-inventory/akasha-data-attributes.ndjson");
  const dataInventoryReportPath = path.join(targetRoot, "data-inventory/akasha-data-inventory-report.v0.json");
  const dataInventoryUnknownsPath = path.join(targetRoot, "data-inventory/data-inventory-unknowns.ndjson");
  const dataInventory = manifest?.dataInventoryProduced === true ? readJson(dataInventoryPath, errors, "NEEDS_DATA_INVENTORY_SCHEMA_FIX") : [];
  const dataAttributes = manifest?.dataInventoryProduced === true && fs.existsSync(dataAttributesPath) ? readNdjson(dataAttributesPath, errors, "NEEDS_DATA_INVENTORY_SCHEMA_FIX") : [];
  const dataInventoryReport = manifest?.dataInventoryProduced === true ? readJson(dataInventoryReportPath, errors, "NEEDS_DATA_INVENTORY_SCHEMA_FIX") : null;
  const dataInventoryUnknowns = manifest?.dataInventoryProduced === true ? readNdjson(dataInventoryUnknownsPath, errors, "NEEDS_RAW_SQL_UNKNOWN_PRESERVATION_FIX") : [];
  const orchestrationPlan = readJson(path.join(targetRoot, "akasha-orchestration-plan.v0.json"), errors, "NEEDS_ORCHESTRATION_PLAN_FIX");
  const orchestrationReport = readJson(path.join(targetRoot, "akasha-orchestration-report.v0.json"), errors, "NEEDS_ORCHESTRATION_PLAN_FIX");
  const dispatchResults = readNdjson(path.join(targetRoot, "adapter-dispatch-results.ndjson"), errors, "NEEDS_DISPATCH_RESULT_FIX");

  if (!new Set(["akasha.repo_scan_manifest.v0", "akasha.repo_scan_manifest.v1"]).has(manifest?.schemaVersion)) errors.push("NEEDS_REPO_SOURCE_ARTIFACT_FIX: manifest schemaVersion mismatch");
  if (source?.schemaVersion !== "akasha.repo_source.v0") errors.push("NEEDS_REPO_SOURCE_ARTIFACT_FIX: source schemaVersion mismatch");
  if (detection?.schemaVersion !== "akasha.repo_detection.v0") errors.push("NEEDS_DETECTION_ARTIFACT_FIX: detection schemaVersion mismatch");
  if (toolchain?.schemaVersion !== "akasha.toolchain_report.v0") errors.push("NEEDS_TOOLCHAIN_ARTIFACT_FIX: toolchain schemaVersion mismatch");
  if (capabilityReport?.schemaVersion !== "akasha.repo_capability_report.v0") errors.push("NEEDS_CAPABILITY_REPORT_FIX: capability report schemaVersion mismatch");
  const capabilityById = new Map((capabilityReport?.capabilities || []).map((row: any) => [row.id, row]));
  const eventById = new Map(capabilityEvents.map((row: any) => [row.capabilityId, row]));
  for (const capability of REPO_CAPABILITIES) {
    const row: any = capabilityById.get(capability.id);
    const event: any = eventById.get(capability.id);
    if (!row) errors.push(`NEEDS_CAPABILITY_REPORT_FIX: missing capability row ${capability.id}`);
    if (!event) errors.push(`NEEDS_CAPABILITY_REPORT_FIX: missing capability event ${capability.id}`);
    if (row?.fixtureBound === true && row?.status === "ran") errors.push(`NEEDS_FIXTURE_BOUND_GUARD_FIX: fixture-bound capability marked ran ${capability.id}`);
    if (row?.repoSafety === "unsupported_not_implemented" && row?.status === "ran") errors.push(`NEEDS_CAPABILITY_CLASSIFICATION_FIX: unsupported capability marked ran ${capability.id}`);
    if (row?.repoSafety === "unsupported_not_implemented" && Array.isArray(row?.outputArtifacts) && row.outputArtifacts.length > 0) errors.push(`NEEDS_CAPABILITY_CLASSIFICATION_FIX: unsupported capability emitted outputs ${capability.id}`);
    if (event?.status !== "ran" && Number(event?.acceptedRayCount || 0) !== 0) errors.push(`NEEDS_CAPABILITY_CLASSIFICATION_FIX: non-run capability emitted accepted rays ${capability.id}`);
  }
  for (const event of capabilityEvents) {
    if (event.schemaVersion !== "akasha.repo_capability_event.v0") errors.push(`NEEDS_CAPABILITY_REPORT_FIX: capability event schemaVersion mismatch ${event.capabilityId}`);
  }
  // Diesel + SeaORM Rust ORM DATA bridges: accepted rays require DATA inventory match, source
  // span/evidence, and must keep table evidence lexical/structural (dataEvidenceSubstrateBacked
  // false). Convention-derived table names must be marked; explicit ones must not be.
  const inventoryObjectIds = new Set((Array.isArray(dataInventory) ? dataInventory : []).map((o: any) => String(o.data_object_id)));
  const rustOrmChecks: Array<{ adapter: "rust-diesel" | "rust-seaorm"; rayFile: string; refFile: string; invFamily: string; fix: string }> = [
    { adapter: "rust-diesel", rayFile: "adapter-outputs/rust-diesel/repo_diesel_data_rays.ndjson", refFile: "adapter-outputs/rust-diesel/repo_diesel_references.ndjson", invFamily: "diesel_schema", fix: "NEEDS_DIESEL_DISPATCH_FIX" },
    { adapter: "rust-seaorm", rayFile: "adapter-outputs/rust-seaorm/repo_seaorm_data_rays.ndjson", refFile: "adapter-outputs/rust-seaorm/repo_seaorm_references.ndjson", invFamily: "seaorm_model", fix: "NEEDS_SEAORM_DISPATCH_FIX" },
  ];
  for (const check of rustOrmChecks) {
    if (!fs.existsSync(path.join(targetRoot, check.rayFile))) continue; // bridge did not run for this repo
    const rays = readNdjson(path.join(targetRoot, check.rayFile), errors, check.fix);
    const refs = readNdjson(path.join(targetRoot, check.refFile), errors, check.fix);
    const refIds = new Set(refs.map((r: any) => String(r.reference_id)));
    for (const ray of rays) {
      if (ray.dataEvidenceSubstrateBacked === true) errors.push(`NEEDS_RUST_ORM_PROVENANCE_GUARD_FIX: ${check.adapter} ray must not set dataEvidenceSubstrateBacked=true ${ray.ray_id}`);
      if (ray.substrateBacked === true) errors.push(`NEEDS_RUST_ORM_PROVENANCE_GUARD_FIX: ${check.adapter} ray table target must not be substrate-backed ${ray.ray_id}`);
      if (!ray.target_data_object_id || !inventoryObjectIds.has(String(ray.target_data_object_id))) errors.push(`${check.fix}: ${check.adapter} accepted ray has no DATA inventory match ${ray.ray_id}`);
      if (!ray.source_reference_id || !refIds.has(String(ray.source_reference_id))) errors.push(`${check.fix}: ${check.adapter} accepted ray missing source reference ${ray.ray_id}`);
      if (!Array.isArray(ray.evidence_refs) || ray.evidence_refs.length === 0) errors.push(`${check.fix}: ${check.adapter} accepted ray missing evidence refs ${ray.ray_id}`);
    }
    for (const ref of refs) {
      const loc = ref.sourceLocation || {};
      if (typeof loc.startLine !== "number") errors.push(`${check.fix}: ${check.adapter} reference missing source span ${ref.reference_id}`);
    }
  }
  // ORM-derived DATA inventory objects must carry table-name policy honesty.
  for (const obj of (Array.isArray(dataInventory) ? dataInventory : [])) {
    if (obj.source_family === "diesel_schema" || obj.source_family === "seaorm_model") {
      if (!obj.table_name_policy) errors.push(`NEEDS_RUST_ORM_PROVENANCE_GUARD_FIX: ${obj.source_family} object missing table_name_policy ${obj.data_object_id}`);
      if (obj.table_name_is_convention_derived === true && !String(obj.table_name_policy || "").includes("auto_derived")) errors.push(`NEEDS_RUST_ORM_PROVENANCE_GUARD_FIX: convention-derived table without auto_derived policy ${obj.data_object_id}`);
      if (obj.table_name_is_convention_derived !== true && /auto_derived/.test(String(obj.table_name_policy || ""))) errors.push(`NEEDS_RUST_ORM_PROVENANCE_GUARD_FIX: explicit table marked auto_derived ${obj.data_object_id}`);
    }
  }
  const pythonCapability: any = capabilityById.get("python-language-ast");
  if (pythonCapability?.status === "ran") {
    const substrateSummaryPath = path.join(targetRoot, "language-substrate/python/merged/v1/language_substrate_summary.json");
    const pythonSummary = readJson(substrateSummaryPath, errors, "NEEDS_LANGUAGE_SUBSTRATE_GUARD_FIX");
    if (pythonSummary?.canPresentAsCompleteGraph !== false) errors.push("NEEDS_LANGUAGE_SUBSTRATE_GUARD_FIX: Python substrate must not present as complete graph");
  }
  const pythonScipCapability: any = capabilityById.get("python-scip-language-substrate");
  const pythonDetected = (detection?.detections || []).some((row: any) => row.name === "Python");
  if (pythonDetected) {
    if (!manifest?.pythonScanMode || !["ast", "build-scip"].includes(manifest.pythonScanMode)) {
      errors.push("NEEDS_PYTHON_BUILD_MODE_POLICY_FIX: manifest must record pythonScanMode when Python is detected");
    }
    if (!capabilityReport?.pythonScanMode) errors.push("NEEDS_PYTHON_BUILD_MODE_POLICY_FIX: capability report must record pythonScanMode");
  }
  if (manifest?.pythonScanMode === "ast") {
    const djangoRow: any = capabilityById.get("django-orm-data-bridge");
    const sqlalchemyRow: any = capabilityById.get("sqlalchemy-data-bridge");
    if (djangoRow?.status === "ran" || sqlalchemyRow?.status === "ran") {
      errors.push("NEEDS_PYTHON_DATA_BRIDGE_GUARD_FIX: AST-only Python mode cannot emit Django/SQLAlchemy behavior rays");
    }
  }
  if (manifest?.pythonScanMode === "build-scip") {
    if (manifest?.pythonBuildExecutionAllowed !== true) errors.push("NEEDS_PYTHON_BUILD_MODE_POLICY_FIX: build-scip mode must record pythonBuildExecutionAllowed=true");
    if (pythonScipCapability?.status === "ran") {
      // Pass 3: Python migrated to merged/v1 — the active consumer path (no legacy fallback).
      const substrateRoot = path.join(targetRoot, "language-substrate/python/merged/v1");
      const summary = readJson(path.join(substrateRoot, "language_substrate_summary.json"), errors, "NEEDS_PYTHON_SCIP_PROVENANCE_FIX");
      const provenance = readJson(path.join(substrateRoot, "akasha-language-substrate-provenance.v0.json"), errors, "NEEDS_PYTHON_SCIP_PROVENANCE_FIX");
      if (!fs.existsSync(path.join(substrateRoot, "index.scip"))) errors.push("NEEDS_PYTHON_SCIP_INDEX_REPO_FIX: build-scip ran without index.scip");
      if (summary?.substrateEvidenceTier !== "scip_python") errors.push("NEEDS_PYTHON_SCIP_PROVENANCE_FIX: Python SCIP substrate must record scip_python evidence tier");
      if (summary?.pythonScanMode !== "build-scip") errors.push("NEEDS_PYTHON_BUILD_MODE_POLICY_FIX: Python SCIP summary must record build-scip mode");
      if (provenance?.source !== "scip-python") errors.push("NEEDS_PYTHON_SCIP_PROVENANCE_FIX: Python SCIP provenance sidecar source mismatch");
      const symbols = readNdjson(path.join(substrateRoot, "language_symbols.ndjson"), errors, "NEEDS_PYTHON_SCIP_PROVENANCE_FIX");
      const localSymbolIds = new Set(symbols.map((row: any) => row.symbolId));
      for (const row of readNdjson(path.join(substrateRoot, "language_references.ndjson"), errors, "NEEDS_PYTHON_SCIP_PROVENANCE_FIX")) {
        if (row.resolutionState === "resolved" && row.provenance?.scip && !localSymbolIds.has(row.resolvedSymbolId)) {
          errors.push(`NEEDS_PYTHON_SCIP_PROVENANCE_FIX: SCIP-resolved Python reference does not point to local symbol ${row.referenceId}`);
        }
      }
    } else if (pythonDetected) {
      errors.push("NEEDS_PYTHON_SCIP_INDEX_REPO_FIX: build-scip requested but python-scip-language-substrate did not run");
    }
  }
  const rustCapability: any = capabilityById.get("rust-language-substrate");
  const rustDetected = (detection?.detections || []).some((row: any) => row.name === "Rust");
  if (rustDetected) {
    if (!manifest?.rustScanMode || !["no-install", "cargo-fetch", "build-check", "build-scip"].includes(manifest.rustScanMode)) {
      errors.push("NEEDS_RUST_SCAN_MODE_POLICY_FIX: manifest must record rustScanMode when Rust is detected");
    }
    if (!capabilityReport?.rustScanMode) errors.push("NEEDS_RUST_SCAN_MODE_POLICY_FIX: capability report must record rustScanMode");
    if (manifest?.rustScanMode === "cargo-fetch" && manifest?.allowNetwork !== true) {
      errors.push("NEEDS_RUST_SCAN_MODE_POLICY_FIX: cargo-fetch mode cannot appear unless allowNetwork=true");
    }
    if (manifest?.rustScanMode === "build-check" && manifest?.buildExecutionAllowed !== true) {
      errors.push("NEEDS_RUST_SCAN_MODE_POLICY_FIX: build-check mode must record buildExecutionAllowed=true");
    }
    if (manifest?.rustScanMode !== "build-check" && manifest?.cargoCheckRan === true) {
      errors.push("NEEDS_RUST_SCAN_MODE_POLICY_FIX: cargo check cannot run outside explicit build-check mode");
    }
    if (manifest?.rustScanMode !== "cargo-fetch" && manifest?.cargoFetchRan === true && manifest?.rustScanMode !== "build-check") {
      errors.push("NEEDS_RUST_SCAN_MODE_POLICY_FIX: cargo fetch cannot run outside explicit cargo-fetch/build-check policy");
    }
  }
  if (rustCapability?.status === "ran") {
    // Pass 2: Rust is migrated to the merged/v1 contract. The active consumer path is merged/v1.
    // No silent fallback to the legacy raw path; if a migrated Rust target lacks merged/v1, the
    // reads below fail with NEEDS_RUST_SUBSTRATE_OUTPUT_FIX rather than reading a legacy path.
    const substrateRoot = path.join(targetRoot, "language-substrate/rust/merged/v1");
    const summary = readJson(path.join(substrateRoot, "language_substrate_summary.json"), errors, "NEEDS_RUST_SUBSTRATE_OUTPUT_FIX");
    const files = readNdjson(path.join(substrateRoot, "language_files.ndjson"), errors, "NEEDS_RUST_SUBSTRATE_OUTPUT_FIX");
    const symbols = readNdjson(path.join(substrateRoot, "language_symbols.ndjson"), errors, "NEEDS_RUST_SUBSTRATE_OUTPUT_FIX");
    const references = readNdjson(path.join(substrateRoot, "language_references.ndjson"), errors, "NEEDS_RUST_SUBSTRATE_OUTPUT_FIX");
    const calls = readNdjson(path.join(substrateRoot, "language_calls.ndjson"), errors, "NEEDS_RUST_SUBSTRATE_OUTPUT_FIX");
    const imports = readNdjson(path.join(substrateRoot, "language_imports.ndjson"), errors, "NEEDS_RUST_SUBSTRATE_OUTPUT_FIX");
    const assignments = readNdjson(path.join(substrateRoot, "language_assignments.ndjson"), errors, "NEEDS_RUST_SUBSTRATE_OUTPUT_FIX");
    const unknownRows = readNdjson(path.join(substrateRoot, "language_unknowns.ndjson"), errors, "NEEDS_RUST_SUBSTRATE_OUTPUT_FIX");
    if (summary?.canPresentAsCompleteGraph !== false) errors.push("NEEDS_RUST_SUBSTRATE_OUTPUT_FIX: Rust substrate must not present as complete graph");
    if (!["lexical_only", "fetched_metadata", "semantic_build_check", "scip_rust"].includes(summary?.substrateEvidenceTier)) {
      errors.push("NEEDS_RUST_SUBSTRATE_OUTPUT_FIX: Rust substrate must record substrateEvidenceTier");
    }
    // Explicit semantic build-scip mode: no silent fallback to lexical success, and the
    // scip_rust substrate must be backed by a real index with locally-resolved references only.
    if (manifest?.rustScanMode === "build-scip" && rustCapability?.status === "ran" && summary?.substrateEvidenceTier !== "scip_rust") {
      errors.push("NEEDS_RUST_SEMANTIC_MODE_POLICY_FIX: build-scip ran but Rust substrate tier is not scip_rust (no silent lexical fallback as success)");
    }
    if (summary?.substrateEvidenceTier === "scip_rust") {
      if (summary?.buildExecutionAllowed !== true) errors.push("NEEDS_RUST_SEMANTIC_MODE_POLICY_FIX: scip_rust substrate must record buildExecutionAllowed=true");
      if (summary?.rustAnalyzerScipRan !== true) errors.push("NEEDS_RUST_SCIP_INDEX_FIX: scip_rust substrate must record rustAnalyzerScipRan=true");
      if (!fs.existsSync(path.join(substrateRoot, "index.scip")) || fs.statSync(path.join(substrateRoot, "index.scip")).size === 0) {
        errors.push("NEEDS_RUST_SCIP_INDEX_FIX: scip_rust substrate requires a real index.scip");
      }
      const localSymbolIds = new Set(symbols.map((s: any) => s.symbolId));
      for (const row of references) {
        if (row.resolutionState === "resolved" && (!row.resolvedSymbolId || !localSymbolIds.has(row.resolvedSymbolId))) {
          errors.push(`NEEDS_RUST_SCIP_PROJECTION_FIX: SCIP-resolved Rust reference does not point to local emitted symbol ${row.referenceId}`);
        }
        if (row.resolutionState === "external" && row.resolvedSymbolId) {
          errors.push(`NEEDS_RUST_SCIP_PROJECTION_FIX: external Rust reference must not record resolvedSymbolId ${row.referenceId}`);
        }
      }
    }
    const expectedCounts: Array<[string, number]> = [
      ["files", files.length],
      ["imports", imports.length],
      ["symbols", symbols.length],
      ["references", references.length],
      ["calls", calls.length],
      ["assignments", assignments.length],
      ["unknowns", unknownRows.length],
    ];
    for (const [field, count] of expectedCounts) {
      if (summary?.counts?.[field] !== count) errors.push(`NEEDS_RUST_SUBSTRATE_OUTPUT_FIX: Rust substrate count mismatch ${field} summary=${summary?.counts?.[field]} actual=${count}`);
    }
    if (summary?.rustScanMode !== manifest?.rustScanMode) errors.push("NEEDS_RUST_SCAN_MODE_POLICY_FIX: Rust substrate summary rustScanMode must match manifest");
    if (summary?.cargoCheckRan === true && summary?.rustScanMode !== "build-check") errors.push("NEEDS_RUST_SCAN_MODE_POLICY_FIX: Rust summary cargoCheckRan outside build-check mode");
    if (summary?.cargoFetchRan === true && summary?.rustScanMode !== "cargo-fetch" && summary?.rustScanMode !== "build-check") errors.push("NEEDS_RUST_SCAN_MODE_POLICY_FIX: Rust summary cargoFetchRan outside cargo-fetch/build-check mode");
  }
  const tsCapability: any = capabilityById.get("typescript-language-substrate");
  if (tsCapability?.status === "ran") {
    // Pass 4: TypeScript migrated to merged/v1 — the active consumer path (no legacy fallback).
    const substrateRoot = path.join(targetRoot, "language-substrate/typescript/merged/v1");
    const summary = readJson(path.join(substrateRoot, "language_substrate_summary.json"), errors, "NEEDS_TS_SUBSTRATE_OUTPUT_FIX");
    const files = readNdjson(path.join(substrateRoot, "language_files.ndjson"), errors, "NEEDS_TS_SUBSTRATE_OUTPUT_FIX");
    const symbols = readNdjson(path.join(substrateRoot, "language_symbols.ndjson"), errors, "NEEDS_TS_SUBSTRATE_OUTPUT_FIX");
    const references = readNdjson(path.join(substrateRoot, "language_references.ndjson"), errors, "NEEDS_TS_SUBSTRATE_OUTPUT_FIX");
    const calls = readNdjson(path.join(substrateRoot, "language_calls.ndjson"), errors, "NEEDS_TS_SUBSTRATE_OUTPUT_FIX");
    const imports = readNdjson(path.join(substrateRoot, "language_imports.ndjson"), errors, "NEEDS_TS_SUBSTRATE_OUTPUT_FIX");
    const assignments = readNdjson(path.join(substrateRoot, "language_assignments.ndjson"), errors, "NEEDS_TS_SUBSTRATE_OUTPUT_FIX");
    const unknownRows = readNdjson(path.join(substrateRoot, "language_unknowns.ndjson"), errors, "NEEDS_TS_SUBSTRATE_OUTPUT_FIX");
    if (summary?.canPresentAsCompleteGraph !== false) errors.push("NEEDS_TS_SUBSTRATE_OUTPUT_FIX: TypeScript substrate must not present as complete graph");
    if (summary?.substrateEvidenceTier !== "scip_typescript") errors.push("NEEDS_TS_SUBSTRATE_OUTPUT_FIX: TypeScript substrate must record scip_typescript evidence tier");
    if (summary?.indexGenerated !== true) errors.push("NEEDS_TS_SCIP_INDEX_POLICY_FIX: TypeScript substrate ran without recording indexGenerated=true");
    const expectedCounts: Array<[string, number]> = [
      ["files", files.length],
      ["imports", imports.length],
      ["symbols", symbols.length],
      ["references", references.length],
      ["calls", calls.length],
      ["assignments", assignments.length],
      ["unknowns", unknownRows.length],
    ];
    for (const [field, count] of expectedCounts) {
      if (summary?.counts?.[field] !== count) errors.push(`NEEDS_TS_SUBSTRATE_OUTPUT_FIX: TypeScript substrate count mismatch ${field} summary=${summary?.counts?.[field]} actual=${count}`);
    }
    const symbolIds = new Set(symbols.map((row: any) => row.symbolId).filter((value: any) => typeof value === "string"));
    for (const row of [...files, ...symbols, ...references, ...calls, ...imports, ...assignments, ...unknownRows]) {
      const rowPath = String((row as any).path || "");
      if (rowPath.includes("\\")) errors.push(`NEEDS_TS_SUBSTRATE_OUTPUT_FIX: TypeScript substrate path contains backslash ${rowPath}`);
      if (path.isAbsolute(rowPath)) errors.push(`NEEDS_TS_SUBSTRATE_OUTPUT_FIX: TypeScript substrate path is absolute ${rowPath}`);
    }
    for (const row of symbols) {
      if (!row.symbolId || !row.fileId || !row.path || !row.sourceLocation) errors.push(`NEEDS_TS_SUBSTRATE_OUTPUT_FIX: TypeScript symbol missing required fields ${JSON.stringify(row).slice(0, 160)}`);
    }
    for (const row of references) {
      if (!row.referenceId || !row.fileId || !row.path || !row.sourceLocation || !row.resolutionState) errors.push(`NEEDS_TS_SUBSTRATE_OUTPUT_FIX: TypeScript reference missing required fields ${JSON.stringify(row).slice(0, 160)}`);
      if (row.resolutionState === "resolved" && (!row.targetSymbolId || !symbolIds.has(row.targetSymbolId))) {
        errors.push(`NEEDS_TS_REFERENCE_RESOLUTION_FIX: resolved TypeScript reference missing local target symbol ${row.referenceId}`);
      }
      if (row.resolutionState !== "resolved" && row.targetSymbolId) {
        errors.push(`NEEDS_TS_REFERENCE_RESOLUTION_FIX: non-resolved TypeScript reference carries targetSymbolId ${row.referenceId}`);
      }
    }
  }
  if (manifest?.dataInventoryProduced === true && dataInventoryReport?.schemaVersion !== "akasha.data_inventory_report.v0") errors.push("NEEDS_DATA_INVENTORY_SCHEMA_FIX: data inventory report schemaVersion mismatch");
  if (orchestrationPlan?.schemaVersion !== "akasha.orchestration_plan.v0") errors.push("NEEDS_ORCHESTRATION_PLAN_FIX: orchestration plan schemaVersion mismatch");
  if (orchestrationReport?.schemaVersion !== "akasha.orchestration_report.v0") errors.push("NEEDS_ORCHESTRATION_PLAN_FIX: orchestration report schemaVersion mismatch");

  const detectedUnsupported = (detection?.detections || []).filter((row: any) => row.supportStatus === "unsupported");
  if (detectedUnsupported.length !== unsupported.length) {
    errors.push(`NEEDS_UNSUPPORTED_SURFACE_FIX: unsupported surface count mismatch detection=${detectedUnsupported.length} ndjson=${unsupported.length}`);
  }
  for (const row of unsupported) {
    if (row.acceptedRayCount !== 0 || row.doesNotImplyAbsence !== true) errors.push(`NEEDS_UNSUPPORTED_SURFACE_FIX: unsupported row must preserve no-absence semantics ${row.id}`);
  }
  const blockedToolchains = (toolchain?.checks || []).filter((row: any) => row.status === "missing" || row.status === "blocked");
  if (blockedToolchains.length > 0 && manifest?.blockedCount === 0) errors.push("NEEDS_TOOLCHAIN_ARTIFACT_FIX: blocked/missing toolchains cannot be reported as zero blocked");
  if (manifest?.dataInventoryProduced === true) {
    if (!Array.isArray(dataInventory)) errors.push("NEEDS_DATA_INVENTORY_SCHEMA_FIX: akasha-data-objects.json must be an array");
    else {
      if (dataInventory.length !== dataInventoryReport?.objectCount) errors.push(`NEEDS_DATA_INVENTORY_SCHEMA_FIX: inventory count mismatch objects=${dataInventory.length} report=${dataInventoryReport?.objectCount}`);
      const objectIds = new Set<string>();
      for (const row of dataInventory) {
        if (!row.data_object_id || !row.object_name || !row.qualified_name || !row.object_kind) errors.push(`NEEDS_DATA_INVENTORY_SCHEMA_FIX: DATA object missing required fields ${JSON.stringify(row).slice(0, 120)}`);
        objectIds.add(row.data_object_id);
        if (!Array.isArray(row.evidence_refs) || row.evidence_refs.length === 0 || !Array.isArray(row.provenance) || row.provenance.length === 0) {
          errors.push(`NEEDS_DATA_INVENTORY_PROVENANCE_FIX: DATA object missing evidence/provenance ${row.data_object_id || row.qualified_name}`);
        }
        const prismaProvenance = (row.provenance || []).filter((item: any) => item.discoveryMethod === "prisma_schema_model");
        for (const provenance of prismaProvenance) {
          if (!provenance.evidence_id || !provenance.source_file_ref || !provenance.rawPrismaSnippet) {
            errors.push(`NEEDS_PRISMA_PROVENANCE_FIX: Prisma DATA object missing provenance fields ${row.data_object_id || row.qualified_name}`);
          }
          const mapped = String(provenance.rawPrismaSnippet || "").match(/@@map\("([^"]+)"\)/);
          if (mapped?.[1] && row.object_name !== mapped[1]) {
            errors.push(`NEEDS_PRISMA_OBJECT_MAPPING_FIX: Prisma @@map not reflected for ${row.qualified_name}`);
          }
          if (row.object_kind !== "table" || row.ray_eligible !== true) {
            errors.push(`NEEDS_PRISMA_OBJECT_MAPPING_FIX: Prisma DATA object must be ray-eligible table ${row.qualified_name}`);
          }
        }
      }
      if (dataInventoryReport?.attributeCount !== undefined && dataInventoryReport.attributeCount !== dataAttributes.length) {
        errors.push(`NEEDS_DATA_INVENTORY_SCHEMA_FIX: DATA attribute count mismatch attrs=${dataAttributes.length} report=${dataInventoryReport.attributeCount}`);
      }
      for (const attr of dataAttributes) {
        if (!attr.parent_data_object_id || !objectIds.has(attr.parent_data_object_id)) {
          errors.push(`NEEDS_DATA_INVENTORY_SCHEMA_FIX: DATA attribute parent missing ${JSON.stringify(attr).slice(0, 120)}`);
        }
        if (!attr.attribute_name || !attr.raw_type) {
          errors.push(`NEEDS_DATA_INVENTORY_SCHEMA_FIX: DATA attribute missing name/type ${JSON.stringify(attr).slice(0, 120)}`);
        }
        if (!Array.isArray(attr.evidence_refs) || attr.evidence_refs.length === 0 || !Array.isArray(attr.provenance) || attr.provenance.length === 0) {
          errors.push(`NEEDS_DATA_INVENTORY_PROVENANCE_FIX: DATA attribute missing evidence/provenance ${attr.attribute_id || attr.attribute_name}`);
        }
        const prismaProvenance = (attr.provenance || []).filter((item: any) => item.discoveryMethod === "prisma_schema_scalar_field");
        for (const provenance of prismaProvenance) {
          if (!provenance.evidence_id || !provenance.source_file_ref || !provenance.rawPrismaSnippet) {
            errors.push(`NEEDS_PRISMA_PROVENANCE_FIX: Prisma DATA attribute missing provenance fields ${attr.attribute_id || attr.attribute_name}`);
          }
          const mapped = String(provenance.rawPrismaSnippet || "").match(/@map\("([^"]+)"\)/);
          if (mapped?.[1] && attr.attribute_name !== mapped[1]) {
            errors.push(`NEEDS_PRISMA_ATTRIBUTE_MAPPING_FIX: Prisma @map not reflected for ${attr.parent_qualified_name}.${attr.attribute_name}`);
          }
          if (/@relation\b/.test(String(provenance.rawPrismaSnippet || ""))) {
            errors.push(`NEEDS_PRISMA_ATTRIBUTE_MAPPING_FIX: Prisma relation field emitted as DATA attribute ${attr.parent_qualified_name}.${attr.attribute_name}`);
          }
        }
      }
    }
    if (dataInventoryUnknowns.length !== dataInventoryReport?.unknownCount) errors.push("NEEDS_RAW_SQL_UNKNOWN_PRESERVATION_FIX: data inventory unknown count mismatch");
  }
  const blockedOrUnknownDetections = (detection?.detections || []).filter((row: any) => row.supportStatus === "blocked" || row.supportStatus === "unknown");
  if (blockedOrUnknownDetections.length > unknowns.length) errors.push("NEEDS_UNKNOWN_PRESERVATION_FIX: blocked/unknown detections must be preserved in unknowns.ndjson");
  const planEntries = orchestrationPlan?.entries || [];
  const detections = detection?.detections || [];
  if (planEntries.length !== detections.length) {
    errors.push(`NEEDS_ORCHESTRATION_PLAN_FIX: plan entry count must match detections plan=${planEntries.length} detections=${detections.length}`);
  }
  const planById = new Map(planEntries.map((entry: any) => [entry.id, entry]));
  for (const detectionRow of detections) {
    if (!planEntries.some((entry: any) => entry.surfaceId === detectionRow.id)) {
      errors.push(`NEEDS_ORCHESTRATION_PLAN_FIX: missing plan entry for detection ${detectionRow.id}`);
    }
  }
  for (const entry of planEntries) {
    if (entry.doesNotImplyAbsence !== true) errors.push(`NEEDS_ORCHESTRATION_PLAN_FIX: plan entry must preserve no-absence semantics ${entry.id}`);
    if (entry.dispatchDecision !== "run" && (!entry.reason || !entry.reason.trim())) {
      errors.push(`NEEDS_ORCHESTRATION_PLAN_FIX: non-run entry must explain reason ${entry.id}`);
    }
    if ((entry.supportStatus === "fixture_bound" || entry.supportStatus === "needs_parameterization") && entry.dispatchDecision === "run") {
      errors.push(`NEEDS_FIXTURE_BOUND_CLASSIFICATION_FIX: fixture-bound or unproven adapter cannot run ${entry.id}`);
    }
    if (entry.supportStatus === "fixture_bound" && !/fixture|parameter/i.test(entry.reason || "")) {
      errors.push(`NEEDS_FIXTURE_BOUND_CLASSIFICATION_FIX: fixture-bound entry must explain parameterization gap ${entry.id}`);
    }
    if (String(entry.supportStatus || "").startsWith("blocked_") && entry.dispatchDecision !== "block") {
      errors.push(`NEEDS_ORCHESTRATION_PLAN_FIX: blocked entry must have block decision ${entry.id}`);
    }
    if (entry.missingInputs?.length > 0 && (entry.supportStatus === "dispatch_ready" || entry.dispatchDecision === "run")) {
      errors.push(`NEEDS_ORCHESTRATION_PLAN_FIX: missing inputs cannot dispatch ${entry.id}`);
    }
  }
  if (dispatchResults.length !== planEntries.length) {
    errors.push(`NEEDS_DISPATCH_RESULT_FIX: dispatch result count must match plan entries results=${dispatchResults.length} plan=${planEntries.length}`);
  }
  for (const result of dispatchResults) {
    const entry: any = planById.get(result.planEntryId);
    if (!entry) {
      errors.push(`NEEDS_DISPATCH_RESULT_FIX: result references missing plan entry ${result.id}`);
      continue;
    }
    if (result.acceptedRayCount !== 0 && result.status !== "ran_successfully" && result.status !== "ran_with_unknowns") {
      errors.push(`NEEDS_DISPATCH_RESULT_FIX: skipped/blocked result cannot emit accepted rays ${result.id}`);
    }
    if (result.adapterId === "raw-sql" && result.acceptedRayCount > 0 && manifest?.dataInventoryProduced !== true) {
      errors.push(`NEEDS_RAW_SQL_DISPATCH_GUARD_FIX: raw SQL cannot emit accepted rays without DATA inventory ${result.id}`);
    }
    if (result.adapterId === "supabase-postgres" && result.acceptedRayCount > 0 && manifest?.dataInventoryProduced !== true) {
      errors.push(`NEEDS_SUPABASE_DATA_INVENTORY_GUARD_FIX: Supabase cannot emit accepted rays without DATA inventory ${result.id}`);
    }
    if (result.adapterId === "supabase-postgres" && entry.dispatchDecision !== "run" && result.acceptedRayCount !== 0) {
      errors.push(`NEEDS_SUPABASE_DATA_INVENTORY_GUARD_FIX: skipped/blocked Supabase entry cannot emit accepted rays ${result.id}`);
    }
    if (entry.dispatchDecision !== "run" && (result.status === "ran_successfully" || result.status === "ran_with_unknowns")) {
      errors.push(`NEEDS_DISPATCH_RESULT_FIX: non-run plan entry cannot have success result ${result.id}`);
    }
    if ((entry.supportStatus === "fixture_bound" || entry.supportStatus === "needs_parameterization") && result.status !== "skipped_fixture_bound") {
      errors.push(`NEEDS_FIXTURE_BOUND_CLASSIFICATION_FIX: fixture-bound result must be skipped_fixture_bound ${result.id}`);
    }
    if (String(entry.supportStatus || "").startsWith("blocked_") && !String(result.status || "").startsWith("blocked_") && result.status !== "failed_with_diagnostics") {
      errors.push(`NEEDS_DISPATCH_RESULT_FIX: blocked plan entry must have blocked result ${result.id}`);
    }
    if (result.outputPath && !pathUnderTarget(targetRoot, result.outputPath)) {
      errors.push(`NEEDS_DISPATCH_RESULT_FIX: dispatch output path escapes target ${result.id}`);
    }
    if (result.status !== "ran_successfully" && (!Array.isArray(result.limitations) || result.limitations.length === 0)) {
      errors.push(`NEEDS_DISPATCH_RESULT_FIX: skipped/blocked result must include limitations ${result.id}`);
    }
  }
  const rawSqlOutput = path.join(targetRoot, "adapter-outputs/raw-sql");
  if (fs.existsSync(rawSqlOutput)) {
    const rays = readNdjson(path.join(rawSqlOutput, "repo_raw_sql_data_rays.ndjson"), errors, "NEEDS_RAW_SQL_DISPATCH_GUARD_FIX");
    const rawUnknowns = readNdjson(path.join(rawSqlOutput, "repo_raw_sql_unknowns.ndjson"), errors, "NEEDS_RAW_SQL_UNKNOWN_PRESERVATION_FIX");
    const summary = readJson(path.join(rawSqlOutput, "repo_raw_sql_dispatch_summary.json"), errors, "NEEDS_RAW_SQL_DISPATCH_GUARD_FIX");
    const objectIds = new Set((Array.isArray(dataInventory) ? dataInventory : []).map((row: any) => row.data_object_id));
    for (const ray of rays) {
      if (!objectIds.has(ray.target_data_object_id)) errors.push(`NEEDS_RAW_SQL_DISPATCH_GUARD_FIX: raw SQL ray target is not in discovered DATA inventory ${ray.ray_id}`);
      if (!Array.isArray(ray.evidence_refs) || ray.evidence_refs.length === 0) errors.push(`NEEDS_DATA_INVENTORY_PROVENANCE_FIX: raw SQL ray missing evidence refs ${ray.ray_id}`);
      if (ray.runtime_access_claimed !== false || ray.data_lineage_claimed !== false) errors.push(`NEEDS_RAW_SQL_DISPATCH_GUARD_FIX: raw SQL ray made forbidden runtime/data-lineage claim ${ray.ray_id}`);
    }
    if (summary?.acceptedDataRays !== rays.length) errors.push("NEEDS_RAW_SQL_DISPATCH_GUARD_FIX: raw SQL accepted ray count mismatch");
    if (summary?.unknowns !== rawUnknowns.length) errors.push("NEEDS_RAW_SQL_UNKNOWN_PRESERVATION_FIX: raw SQL unknown count mismatch");
  }
  const supabaseOutput = path.join(targetRoot, "adapter-outputs/supabase-postgres");
  if (fs.existsSync(supabaseOutput)) {
    const references = readNdjson(path.join(supabaseOutput, "repo_supabase_references.ndjson"), errors, "NEEDS_SUPABASE_OUTPUT_FIX");
    const rays = readNdjson(path.join(supabaseOutput, "repo_supabase_data_rays.ndjson"), errors, "NEEDS_SUPABASE_OUTPUT_FIX");
    const supabaseUnknowns = readNdjson(path.join(supabaseOutput, "repo_supabase_unknowns.ndjson"), errors, "NEEDS_SUPABASE_UNKNOWN_PRESERVATION_FIX");
    const summary = readJson(path.join(supabaseOutput, "repo_supabase_dispatch_summary.json"), errors, "NEEDS_SUPABASE_OUTPUT_FIX");
    const objectIds = new Set((Array.isArray(dataInventory) ? dataInventory : []).map((row: any) => row.data_object_id));
    const acceptedReferenceIds = new Set(rays.map((ray: any) => ray.source_reference_id));
    for (const ray of rays) {
      if (!objectIds.has(ray.target_data_object_id)) errors.push(`NEEDS_SUPABASE_DATA_INVENTORY_GUARD_FIX: Supabase ray target is not in discovered DATA inventory ${ray.ray_id}`);
      if (!Array.isArray(ray.evidence_refs) || ray.evidence_refs.length === 0) errors.push(`NEEDS_SUPABASE_PROVENANCE_FIX: Supabase ray missing evidence refs ${ray.ray_id}`);
      if (ray.runtime_access_claimed !== false || ray.data_lineage_claimed !== false || ray.security_verdict_claimed !== false) {
        errors.push(`NEEDS_SUPABASE_DATA_INVENTORY_GUARD_FIX: Supabase ray made forbidden runtime/data-lineage/security claim ${ray.ray_id}`);
      }
    }
    for (const ref of references) {
      if ((ref.reference_kind === "storage_bucket_reference" || ref.reference_kind === "rpc_function_reference" || ref.reference_kind === "dynamic_unknown") && acceptedReferenceIds.has(ref.reference_id)) {
        errors.push(`NEEDS_SUPABASE_STORAGE_RPC_GUARD_FIX: storage/rpc/dynamic reference was accepted ${ref.reference_id}`);
      }
    }
    if (summary?.acceptedDataRays !== rays.length) errors.push("NEEDS_SUPABASE_OUTPUT_FIX: Supabase accepted ray count mismatch");
    if (summary?.unknowns !== supabaseUnknowns.length) errors.push("NEEDS_SUPABASE_UNKNOWN_PRESERVATION_FIX: Supabase unknown count mismatch");
    if ((summary?.storageUnsupported || 0) + (summary?.rpcUnsupported || 0) > supabaseUnknowns.length) {
      errors.push("NEEDS_SUPABASE_UNKNOWN_PRESERVATION_FIX: Supabase storage/rpc unknown count is inconsistent");
    }
  }
  const rustSqlxOutput = path.join(targetRoot, "adapter-outputs/rust-sqlx");
  if (fs.existsSync(rustSqlxOutput)) {
    const references = readNdjson(path.join(rustSqlxOutput, "repo_rust_sqlx_references.ndjson"), errors, "NEEDS_RUST_SQLX_OUTPUT_FIX");
    const rays = readNdjson(path.join(rustSqlxOutput, "repo_rust_sqlx_data_rays.ndjson"), errors, "NEEDS_RUST_SQLX_OUTPUT_FIX");
    const rustUnknowns = readNdjson(path.join(rustSqlxOutput, "repo_rust_sqlx_unknowns.ndjson"), errors, "NEEDS_RUST_SQLX_UNKNOWN_PRESERVATION_FIX");
    const summary = readJson(path.join(rustSqlxOutput, "repo_rust_sqlx_dispatch_summary.json"), errors, "NEEDS_RUST_SQLX_OUTPUT_FIX");
    const objectIds = new Set((Array.isArray(dataInventory) ? dataInventory : []).map((row: any) => row.data_object_id));
    const acceptedReferenceIds = new Set(rays.map((ray: any) => ray.source_reference_id));
    for (const ray of rays) {
      if (!objectIds.has(ray.target_data_object_id)) errors.push(`NEEDS_RUST_SQLX_DATA_GUARD_FIX: Rust SQLx ray target is not in discovered DATA inventory ${ray.ray_id}`);
      if (!Array.isArray(ray.evidence_refs) || ray.evidence_refs.length === 0 || !Array.isArray(ray.provenance) || ray.provenance.length === 0) {
        errors.push(`NEEDS_RUST_SQLX_DATA_GUARD_FIX: Rust SQLx ray missing evidence/provenance ${ray.ray_id}`);
      }
      if (ray.substrateBacked !== false) errors.push(`NEEDS_RUST_SQLX_DATA_GUARD_FIX: Rust SQLx lexical ray must record substrateBacked=false ${ray.ray_id}`);
      if (ray.runtime_access_claimed !== false || ray.data_lineage_claimed !== false || ray.security_verdict_claimed !== false || ray.complete_graph_claimed !== false) {
        errors.push(`NEEDS_RUST_SQLX_DATA_GUARD_FIX: Rust SQLx ray made forbidden positive claim ${ray.ray_id}`);
      }
    }
    for (const ref of references) {
      if ((ref.static_state === "dynamic" || ref.unknown_reason || ref.sql_source_kind === "dynamic" || ref.sql_source_kind === "unsupported") && acceptedReferenceIds.has(ref.reference_id)) {
        errors.push(`NEEDS_RUST_SQLX_UNKNOWN_PRESERVATION_FIX: dynamic/unsupported Rust SQLx reference was accepted ${ref.reference_id}`);
      }
      if (ref.sql_source_kind === "query_file" && ref.query_file_ref && /(^|\/)\.\.(\/|$)|^[A-Za-z]:|^\/|^\\/.test(String(ref.query_file_ref))) {
        errors.push(`NEEDS_RUST_SQLX_QUERY_FILE_GUARD_FIX: unsafe query_file path recorded ${ref.reference_id}`);
      }
      if (ref.unknown_reason?.startsWith("query_file") && acceptedReferenceIds.has(ref.reference_id)) {
        errors.push(`NEEDS_RUST_SQLX_QUERY_FILE_GUARD_FIX: missing/outside query_file was accepted ${ref.reference_id}`);
      }
    }
    if (summary?.acceptedDataRays !== rays.length) errors.push("NEEDS_RUST_SQLX_OUTPUT_FIX: Rust SQLx accepted ray count mismatch");
    if (summary?.unknowns !== rustUnknowns.length) errors.push("NEEDS_RUST_SQLX_UNKNOWN_PRESERVATION_FIX: Rust SQLx unknown count mismatch");
    if (summary?.substrateBacked !== false) errors.push("NEEDS_RUST_SQLX_DATA_GUARD_FIX: Rust SQLx summary must record substrateBacked=false");
  }
  for (const spec of [
    { adapterId: "django-orm", dir: "django-orm", prefix: "repo_django" },
    { adapterId: "sqlalchemy", dir: "sqlalchemy", prefix: "repo_sqlalchemy" },
  ]) {
    const output = path.join(targetRoot, "adapter-outputs", spec.dir);
    if (!fs.existsSync(output)) continue;
    const references = readNdjson(path.join(output, `${spec.prefix}_references.ndjson`), errors, "NEEDS_PYTHON_DATA_BRIDGE_GUARD_FIX");
    const rays = readNdjson(path.join(output, `${spec.prefix}_data_rays.ndjson`), errors, "NEEDS_PYTHON_DATA_BRIDGE_GUARD_FIX");
    const ormUnknowns = readNdjson(path.join(output, `${spec.prefix}_unknowns.ndjson`), errors, "NEEDS_PYTHON_DATA_BRIDGE_GUARD_FIX");
    const summary = readJson(path.join(output, `${spec.prefix}_dispatch_summary.json`), errors, "NEEDS_PYTHON_DATA_BRIDGE_GUARD_FIX");
    const objectIds = new Set((Array.isArray(dataInventory) ? dataInventory : []).map((row: any) => row.data_object_id));
    const referenceIds = new Set(references.map((row: any) => row.reference_id));
    for (const ray of rays) {
      if (!objectIds.has(ray.target_data_object_id)) errors.push(`NEEDS_PYTHON_DATA_BRIDGE_GUARD_FIX: ${spec.adapterId} ray target is not in DATA inventory ${ray.ray_id}`);
      if (!referenceIds.has(ray.source_reference_id)) errors.push(`NEEDS_PYTHON_DATA_BRIDGE_GUARD_FIX: ${spec.adapterId} ray source reference missing ${ray.ray_id}`);
      if (!Array.isArray(ray.evidence_refs) || ray.evidence_refs.length === 0) errors.push(`NEEDS_PYTHON_DATA_BRIDGE_GUARD_FIX: ${spec.adapterId} ray missing evidence refs ${ray.ray_id}`);
      if (!Array.isArray(ray.claimed_substrate_provenance_row_ids) || ray.claimed_substrate_provenance_row_ids.length === 0) {
        errors.push(`NEEDS_PYTHON_DATA_BRIDGE_GUARD_FIX: ${spec.adapterId} accepted ray lacks SCIP substrate provenance row ids ${ray.ray_id}`);
      }
      if (ray.substrateBacked !== true || ray.evidence_tier !== "scip_python_orm_reference") {
        errors.push(`NEEDS_PYTHON_DATA_BRIDGE_GUARD_FIX: ${spec.adapterId} accepted ray must be SCIP-backed ${ray.ray_id}`);
      }
      if (ray.runtime_access_claimed !== false || ray.data_lineage_claimed !== false || ray.security_verdict_claimed !== false || ray.complete_graph_claimed !== false) {
        errors.push(`NEEDS_PYTHON_DATA_BRIDGE_GUARD_FIX: ${spec.adapterId} ray made forbidden positive claim ${ray.ray_id}`);
      }
    }
    if (summary?.acceptedDataRays !== rays.length) errors.push(`NEEDS_PYTHON_DATA_BRIDGE_GUARD_FIX: ${spec.adapterId} accepted ray count mismatch`);
    if (summary?.unknowns !== ormUnknowns.length) errors.push(`NEEDS_PYTHON_DATA_BRIDGE_GUARD_FIX: ${spec.adapterId} unknown count mismatch`);
  }
  if (orchestrationReport) {
    const ran = dispatchResults.filter((row: any) => row.status === "ran_successfully" || row.status === "ran_with_unknowns").length;
    const blocked = dispatchResults.filter((row: any) => String(row.status || "").startsWith("blocked_") || row.status === "failed_with_diagnostics").length;
    const skipped = dispatchResults.length - ran - blocked;
    if (orchestrationReport.dispatchRanCount !== ran) errors.push("NEEDS_ORCHESTRATION_PLAN_FIX: dispatchRanCount mismatch");
    if (orchestrationReport.dispatchBlockedCount !== blocked) errors.push("NEEDS_ORCHESTRATION_PLAN_FIX: dispatchBlockedCount mismatch");
    if (orchestrationReport.dispatchSkippedCount !== skipped) errors.push("NEEDS_ORCHESTRATION_PLAN_FIX: dispatchSkippedCount mismatch");
  }
  if (manifest?.orchestrationPlanProduced !== true) errors.push("NEEDS_ORCHESTRATION_PLAN_FIX: manifest must record orchestrationPlanProduced=true");
  const orchestrationUnknownRows = unknowns.filter((row: any) => String(row.id || "").startsWith("unknown:orchestration:"));
  const nonRunEntries = planEntries.filter((entry: any) => entry.dispatchDecision !== "run");
  if (orchestrationUnknownRows.length < nonRunEntries.length) {
    errors.push(`NEEDS_UNKNOWN_PRESERVATION_FIX: non-run orchestration entries must be preserved as unknowns nonRun=${nonRunEntries.length} unknownRows=${orchestrationUnknownRows.length}`);
  }

  let renderPackCounts: Record<string, number> = {};
  let renderPackArtifacts: any[] = [];
  if (manifest?.renderPackProduced === false && (manifest?.acceptedRayCountTotal || 0) > 0 && !(manifest.limitations || []).some((line: string) => /render-pack\/v1 was not produced|render merge/i.test(line))) {
    errors.push("NEEDS_RENDER_PACK_OUTPUT_FIX: renderPackProduced=false with accepted DATA rays must explain why render merge was intentionally skipped");
  }
  if (manifest?.renderPackProduced === false && !(manifest.limitations || []).some((line: string) => /render-pack|orchestrator|adapter dispatch/i.test(line))) {
    errors.push("NEEDS_RENDER_PACK_OUTPUT_FIX: renderPackProduced=false must explain why");
  }
  if (manifest?.renderPackProduced === true) {
    const validated = validateRenderPack(targetRoot, errors);
    renderPackCounts = validated.counts;
    renderPackArtifacts = validated.artifacts;
    if (manifest.renderPackDataStarCount !== undefined && manifest.renderPackDataStarCount !== validated.counts.dataStars) {
      errors.push("NEEDS_RENDER_PACK_OUTPUT_FIX: manifest renderPackDataStarCount mismatch");
    }
    if (manifest.renderPackDataRayCount !== undefined && manifest.renderPackDataRayCount !== validated.counts.dataRays) {
      errors.push("NEEDS_RENDER_PACK_OUTPUT_FIX: manifest renderPackDataRayCount mismatch");
    }
    if (manifest.renderPackFileTileCount !== undefined && manifest.renderPackFileTileCount !== validated.counts.fileTiles) {
      errors.push("NEEDS_RENDER_PACK_OUTPUT_FIX: manifest renderPackFileTileCount mismatch");
    }
  }
  let contextPacketCounts: Record<string, number> = {};
  let contextPacketArtifacts: any[] = [];
  if (manifest?.contextPacketsProduced === true) {
    const validated = validateContextPackets(targetRoot, errors);
    contextPacketCounts = validated.counts;
    contextPacketArtifacts = validated.artifacts;
    if (manifest.contextPacketCount !== undefined && manifest.contextPacketCount !== validated.counts.packetFiles) {
      errors.push("NEEDS_CONTEXT_PACKET_MANIFEST_FIX: manifest contextPacketCount mismatch");
    }
  }
  if (manifest?.contextPacketsProduced === false && manifest?.renderPackProduced === true && !(manifest.limitations || []).some((line: string) => /context packets were not produced|packet assembly|target validation/i.test(line))) {
    errors.push("NEEDS_CONTEXT_PACKET_OUTPUT_FIX: contextPacketsProduced=false with renderPackProduced=true must explain why");
  }

  const hits = forbiddenHits(manifest, detection, toolchain, capabilityReport, capabilityEvents, unsupported, unknowns, dataInventory, dataInventoryReport, dataInventoryUnknowns, orchestrationPlan, orchestrationReport, dispatchResults, ...renderPackArtifacts, ...contextPacketArtifacts);
  if (hits.length > 0) {
    const hasPacketHit = hits.some((hit) => String(hit.path || "").includes("packet") || contextPacketArtifacts.some((artifact) => JSON.stringify(artifact).includes(hit.value)));
    errors.push(`${hasPacketHit ? "NEEDS_CONTEXT_PACKET_FORBIDDEN_CLAIM_FIX" : "NEEDS_FORBIDDEN_CLAIM_FIX"}: forbidden positive labels detected ${JSON.stringify(hits.slice(0, 5))}`);
  }

  for (const [label, p] of Object.entries(manifest?.outputPaths || {})) {
    if (typeof p === "string" && !pathUnderTarget(targetRoot, p)) errors.push(`NEEDS_REPO_SOURCE_ARTIFACT_FIX: output path escapes target ${label}=${p}`);
  }
  const verdict = errors.length === 0 && manifest?.contextPacketsProduced === true
    ? "REPO_CONTEXT_PACKET_VALIDATION_READY"
    : errors.length === 0 && manifest?.renderPackProduced === true
    ? "REPO_RENDER_PACK_VALIDATION_READY"
    : errors.length === 0 && pythonScipCapability?.status === "ran"
    ? "PYTHON_SCIP_REPO_BUILD_MODE_READY_WITH_SCOPED_GAPS"
    : errors.length === 0 && manifest?.supabaseDispatchProduced === true
    ? "REPO_SUPABASE_DISPATCH_VALIDATION_READY"
    : errors.length === 0 && manifest?.rustSqlxDispatchProduced === true
    ? "REPO_RUST_SQLX_VALIDATION_READY"
    : errors.length === 0 && manifest?.dataInventoryProduced === true
    ? "REPO_DATA_INVENTORY_VALIDATION_READY"
    : errors.length === 0 && rustCapability?.status === "ran"
    ? "REPO_RUST_SUBSTRATE_VALIDATION_READY"
    : errors.length === 0 && tsCapability?.status === "ran"
    ? "REPO_TYPESCRIPT_SUBSTRATE_VALIDATION_READY"
    : errors.length === 0 && capabilityReport?.schemaVersion === "akasha.repo_capability_report.v0"
    ? "REPO_CAPABILITY_VALIDATION_READY"
    : chooseVerdict(errors);
  const report = {
    verdict,
    target: repoRel(targetRoot),
    counts: {
      detections: detection?.detections?.length || 0,
      unsupported: unsupported.length,
      unknowns: unknowns.length,
      dataInventoryObjects: Array.isArray(dataInventory) ? dataInventory.length : 0,
      dataInventoryUnknowns: dataInventoryUnknowns.length,
      blockedToolchains: blockedToolchains.length,
      orchestrationPlanEntries: planEntries.length,
      dispatchResults: dispatchResults.length,
      dispatchRan: orchestrationReport?.dispatchRanCount ?? 0,
      dispatchSkipped: orchestrationReport?.dispatchSkippedCount ?? 0,
      dispatchBlocked: orchestrationReport?.dispatchBlockedCount ?? 0,
      forbiddenHits: hits.length,
      renderPack: renderPackCounts,
      contextPackets: contextPacketCounts,
    },
    errors,
  };
  console.log(JSON.stringify(report, null, 2));
  if (
    verdict !== "REPO_ORCHESTRATION_VALIDATION_READY"
    && verdict !== "REPO_DATA_INVENTORY_VALIDATION_READY"
    && verdict !== "REPO_SUPABASE_DISPATCH_VALIDATION_READY"
    && verdict !== "REPO_RUST_SQLX_VALIDATION_READY"
    && verdict !== "REPO_RENDER_PACK_VALIDATION_READY"
    && verdict !== "REPO_CONTEXT_PACKET_VALIDATION_READY"
    && verdict !== "PYTHON_SCIP_REPO_BUILD_MODE_READY_WITH_SCOPED_GAPS"
    && verdict !== "REPO_RUST_SUBSTRATE_VALIDATION_READY"
    && verdict !== "REPO_TYPESCRIPT_SUBSTRATE_VALIDATION_READY"
    && verdict !== "REPO_CAPABILITY_VALIDATION_READY"
  ) process.exitCode = 1;
}

main();
