#!/usr/bin/env tsx
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildRepoRenderPack, type RepoRenderPackBuildResult } from "./build-repo-render-pack-v0";
import { readNdjsonStreamed, writeNdjsonStreamed } from "./lib/ndjson-stream-writer-v0";

export const RENDER_PACK_COMPILER_VERSION = "render-projection-v0";
export const RENDER_PACK_SCHEMA_VERSION = "akasha.render_pack_manifest.v1";
export const RENDER_PACK_DIRECTORY = "render-pack/v1";
const LOD_THRESHOLD = 2_000;

type SourceRecord = { path: string; sha256: string; bytes: number; rowCount: number | null };
type SectionRecord = {
  path: string;
  mediaType: "application/json" | "application/x-ndjson";
  sha256: string;
  bytes: number;
  rowCount: number | null;
  provenance: { sourceArtifacts: SourceRecord[]; projection: string };
};

export type RenderPackCompileResult = RepoRenderPackBuildResult & {
  countsSource: "render_pack_manifest.v1.json#sectionCounts";
  manifestPath: string;
  manifestSha256: string;
  sourceRootSha256: string;
  checksumPath: string;
  lod: { strategy: "district_top_level_path_v0"; threshold: number; defaultLevel: "file" | "district"; districts: number; districtEdges: number };
};

const slash = (value: string): string => value.replace(/\\/g, "/");
const ordinal = (a: string, b: string): number => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
const readJson = (file: string): any => JSON.parse(fs.readFileSync(file, "utf8"));

function writeTextAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, text, "utf8");
  const fd = fs.openSync(temp, "r+");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temp, file);
}
function writeJsonAtomic(file: string, value: unknown): void { writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`); }

export function sha256File(file: string): string {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(8 * 1024 * 1024);
    let read = 0;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read));
  } finally { fs.closeSync(fd); }
  return hash.digest("hex").toUpperCase();
}

function lineCount(file: string): number {
  if (!fs.existsSync(file) || fs.statSync(file).size === 0) return 0;
  let count = 0;
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(8 * 1024 * 1024);
    let read = 0;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) for (let i = 0; i < read; i += 1) if (buffer[i] === 0x0a) count += 1;
  } finally { fs.closeSync(fd); }
  return count;
}

function jsonRowCount(file: string): number | null {
  const value = readJson(file);
  return Array.isArray(value) ? value.length : null;
}

const SOURCE_INPUTS = [
  "akasha-repo-source.v0.json",
  "scan-expectations.v1.json",
  "akasha-repo-detection.v0.json",
  "akasha-orchestration-report.v0.json",
  "data-inventory/akasha-data-objects.json",
  "data-inventory/akasha-data-attributes.ndjson",
  "calls/v1/calls_edges.ndjson",
  "calls/v1/calls_abstains.ndjson",
  "calls/v1/calls_summary.json",
  ...["typescript", "python", "rust"].flatMap((language) => [
    `language-substrate/${language}/merged/v1/language_substrate_summary.json`,
    `language-substrate/${language}/merged/v1/merged_substrate_summary.json`,
    `language-substrate/${language}/merged/v1/language_symbols.ndjson`,
    `language-substrate/${language}/merged/v1/language_files.ndjson`,
  ]),
  ...["raw-sql", "supabase-postgres", "prisma", "rust-sqlx", "rust-diesel", "rust-seaorm", "django-orm", "sqlalchemy"].flatMap((adapter) => {
    const stem = adapter === "raw-sql" ? "repo_raw_sql" : adapter === "supabase-postgres" ? "repo_supabase" : adapter === "rust-diesel" ? "repo_diesel" : adapter === "rust-seaorm" ? "repo_seaorm" : adapter === "django-orm" ? "repo_django" : `repo_${adapter.replaceAll("-", "_")}`;
    return [`adapter-outputs/${adapter}/${stem}_data_rays.ndjson`, `adapter-outputs/${adapter}/${stem}_references.ndjson`];
  }),
] as const;

function sourceRecords(runRoot: string): SourceRecord[] {
  return SOURCE_INPUTS.filter((relative) => fs.existsSync(path.join(runRoot, relative))).map((relative) => {
    const file = path.join(runRoot, relative);
    return { path: relative, sha256: sha256File(file), bytes: fs.statSync(file).size, rowCount: relative.endsWith(".ndjson") ? lineCount(file) : null };
  }).sort((a, b) => ordinal(a.path, b.path));
}

function sourceRootSha(records: SourceRecord[]): string {
  return createHash("sha256").update(records.map((row) => `${row.path}\0${row.sha256}\0${row.bytes}\0${row.rowCount ?? "json"}\n`).join(""), "utf8").digest("hex").toUpperCase();
}

function districtFor(file: string): string {
  const normalized = slash(file).replace(/^\/+/, "");
  const first = normalized.split("/")[0];
  return first && first !== normalized ? first : "(root)";
}
function stableId(prefix: string, value: string): string { return `${prefix}:${createHash("sha256").update(value).digest("hex").slice(0, 16)}`; }

function buildDistrictLod(renderRoot: string): { districts: any[]; edges: any[]; defaultLevel: "file" | "district" } {
  const tiles = readNdjsonStreamed(path.join(renderRoot, "render_file_tiles.ndjson"));
  const calls = readNdjsonStreamed(path.join(renderRoot, "render_calls_edges.ndjson"));
  const tileDistrict = new Map<string, string>();
  const groups = new Map<string, { files: any[]; incoming: number; outgoing: number; internal: number; abstentions: number }>();
  for (const tile of tiles) {
    const district = districtFor(String(tile.repo_relative_path ?? ""));
    tileDistrict.set(String(tile.file_id), district);
    const group = groups.get(district) ?? { files: [], incoming: 0, outgoing: 0, internal: 0, abstentions: 0 };
    group.files.push(tile); groups.set(district, group);
  }
  const edgeGroups = new Map<string, { from: string; to: string; callCount: number; fileEdgeCount: number; tiers: Record<string, number> }>();
  for (const edge of calls) {
    const from = tileDistrict.get(String(edge.from_file_id)); const to = tileDistrict.get(String(edge.to_file_id));
    if (!from || !to) continue;
    const count = Number(edge.call_count ?? 0);
    if (from === to) { groups.get(from)!.internal += count; continue; }
    groups.get(from)!.outgoing += count; groups.get(to)!.incoming += count;
    const key = `${from}\0${to}`; const agg = edgeGroups.get(key) ?? { from, to, callCount: 0, fileEdgeCount: 0, tiers: {} };
    agg.callCount += count; agg.fileEdgeCount += 1;
    for (const [tier, value] of Object.entries<number>(edge.tiers ?? {})) agg.tiers[tier] = (agg.tiers[tier] ?? 0) + Number(value);
    edgeGroups.set(key, agg);
  }
  const abstentions = fs.existsSync(path.join(renderRoot, "render_calls_abstentions.json")) ? readJson(path.join(renderRoot, "render_calls_abstentions.json")) : [];
  for (const row of Array.isArray(abstentions) ? abstentions : []) {
    const district = tileDistrict.get(String(row.fileId)); if (district) groups.get(district)!.abstentions += Number(row.count ?? 0);
  }
  const names = [...groups.keys()].sort(ordinal);
  const districts = names.map((name, index) => {
    const group = groups.get(name)!;
    const xs = group.files.map((row) => Number(row.layout?.x ?? 0)); const ys = group.files.map((row) => Number(row.layout?.y ?? 0));
    return {
      render_kind: "district",
      district_id: stableId("repo-render:district", name),
      path_prefix: name,
      file_count: group.files.length,
      incoming_call_count: group.incoming,
      outgoing_call_count: group.outgoing,
      internal_call_count: group.internal,
      abstained_site_count: group.abstentions,
      layout: { x: xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length), y: ys.reduce((a, b) => a + b, 0) / Math.max(1, ys.length), z: 0, layout_role: "district_lod_centroid" },
      source_file_ids: group.files.map((row) => String(row.file_id)).sort(ordinal),
      projection_provenance: { sourceArtifact: "render_file_tiles.ndjson", groupingKey: "top_level_path_segment", ordinal: index },
      canPresentAsCompleteGraph: false,
    };
  });
  const idByName = new Map(districts.map((row) => [row.path_prefix, row.district_id]));
  const edges = [...edgeGroups.values()].sort((a, b) => ordinal(`${a.from}\0${a.to}`, `${b.from}\0${b.to}`)).map((row) => ({
    render_kind: "district_calls_edge",
    edge_id: stableId("repo-render:district-edge", `${row.from}\0${row.to}`),
    from_district_id: idByName.get(row.from), to_district_id: idByName.get(row.to),
    from_path_prefix: row.from, to_path_prefix: row.to,
    call_count: row.callCount, file_edge_count: row.fileEdgeCount, tiers: row.tiers,
    projection_provenance: { sourceArtifact: "render_calls_edges.ndjson", aggregationKey: "from_top_level_path->to_top_level_path" },
    runtime_access_claimed: false, canPresentAsCompleteGraph: false,
  }));
  writeNdjsonStreamed(path.join(renderRoot, "render_districts.ndjson"), districts);
  writeNdjsonStreamed(path.join(renderRoot, "render_district_edges.ndjson"), edges);
  return { districts, edges, defaultLevel: tiles.length > LOD_THRESHOLD ? "district" : "file" };
}

/**
 * The map's row counts and the manifest section that holds each population's rows. The manifest
 * section rowCounts are the one source for every count the map reports (render JSON, status,
 * /api/roots, the UI header); each other producer of these numbers must agree with them.
 */
export const RENDER_COUNT_SECTIONS = {
  fileTiles: "render_file_tiles.ndjson",
  moduleEdges: "render_module_edges.ndjson",
  dataStars: "render_data_stars.ndjson",
  dataAttributes: "render_data_attributes.ndjson",
  dbInternalFunctions: "render_db_internal_functions.ndjson",
  dataRays: "render_data_rays.ndjson",
  dataRayCodeContexts: "data_ray_code_contexts.ndjson",
  callsEdges: "render_calls_edges.ndjson",
  callsAbstentions: "render_calls_abstentions.json",
} as const;
export type RenderCountKey = keyof typeof RENDER_COUNT_SECTIONS;
export type RenderCounts = Partial<Record<RenderCountKey, number>>;
export const RENDER_COUNTS_SOURCE = "render_pack_manifest.v1.json#sectionCounts" as const;

export function countsFromSectionCounts(sectionCounts: Record<string, unknown> | null | undefined): RenderCounts {
  const counts: RenderCounts = {};
  for (const [key, section] of Object.entries(RENDER_COUNT_SECTIONS) as Array<[RenderCountKey, string]>) {
    const value = sectionCounts?.[section];
    if (typeof value === "number" && Number.isInteger(value) && value >= 0) counts[key] = value;
  }
  return counts;
}

/** Counts read from a run root's compiled render-pack manifest; null when no pack was compiled. */
export function renderCountsFromManifest(runRoot: string): ({ source: typeof RENDER_COUNTS_SOURCE } & RenderCounts) | null {
  const file = path.join(runRoot, RENDER_PACK_DIRECTORY, "render_pack_manifest.v1.json");
  if (!fs.existsSync(file)) return null;
  return { source: RENDER_COUNTS_SOURCE, ...countsFromSectionCounts(readJson(file)?.sectionCounts) };
}

/** Fails the render when any count source disagrees with the manifest section rowCounts. */
export function assertRenderCountsAgree(sectionCounts: Record<string, unknown>, sources: Record<string, RenderCounts>): void {
  const disagreements: string[] = [];
  for (const [sourceName, counts] of Object.entries(sources)) {
    for (const [key, section] of Object.entries(RENDER_COUNT_SECTIONS) as Array<[RenderCountKey, string]>) {
      const value = counts[key];
      if (value == null) continue;
      const expected = sectionCounts[section];
      if (expected !== value) disagreements.push(`${key} manifest=${expected ?? "missing"} ${sourceName}=${value}`);
    }
  }
  if (disagreements.length) throw new Error(`RENDER_COUNTS_DISAGREE: ${disagreements.join("; ")}`);
}

const SECTION_SOURCES: Record<string, string[]> = {
  "render_file_tiles.ndjson": ["data-inventory/akasha-data-objects.json", "calls/v1/calls_edges.ndjson", "calls/v1/calls_abstains.ndjson", "adapter-outputs/*/*_data_rays.ndjson", "language-substrate/*/merged/v1/language_files.ndjson"],
  "render_module_edges.ndjson": [],
  "render_calls_edges.ndjson": ["calls/v1/calls_edges.ndjson"],
  "render_data_stars.ndjson": ["data-inventory/akasha-data-objects.json", "adapter-outputs/*/*_data_rays.ndjson"],
  "render_data_attributes.ndjson": ["data-inventory/akasha-data-attributes.ndjson"],
  "render_db_internal_functions.ndjson": [],
  "render_data_rays.ndjson": ["adapter-outputs/*/*_data_rays.ndjson"],
  "data_ray_code_contexts.ndjson": ["adapter-outputs/*/*_data_rays.ndjson", "adapter-outputs/*/*_references.ndjson", "language-substrate/*/merged/v1/language_symbols.ndjson"],
  "render_calls_abstentions.json": ["calls/v1/calls_abstains.ndjson"],
  "render_coverage_overlay.json": ["calls/v1/calls_summary.json", "calls/v1/calls_abstains.ndjson", "akasha-repo-source.v0.json", "language-substrate/*/merged/v1/merged_substrate_summary.json"],
  "render_coverage_ledger.json": ["calls/v1/calls_abstains.ndjson"],
  "render_pack_summary.json": ["calls/v1/calls_summary.json", "data-inventory/akasha-data-objects.json", "adapter-outputs/*/*_data_rays.ndjson", "scan-expectations.v1.json"],
  "render_districts.ndjson": ["data-inventory/akasha-data-objects.json", "calls/v1/calls_edges.ndjson", "calls/v1/calls_abstains.ndjson", "adapter-outputs/*/*_data_rays.ndjson", "language-substrate/*/merged/v1/language_files.ndjson"],
  "render_district_edges.ndjson": ["calls/v1/calls_edges.ndjson", "data-inventory/akasha-data-objects.json", "adapter-outputs/*/*_data_rays.ndjson"],
};

function sourcePatternMatches(pattern: string, candidate: string): boolean {
  const expression = `^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`;
  return new RegExp(expression).test(candidate);
}

function sectionRecords(renderRoot: string, sources: SourceRecord[]): SectionRecord[] {
  return Object.keys(SECTION_SOURCES).filter((name) => fs.existsSync(path.join(renderRoot, name))).sort(ordinal).map((name) => {
    const file = path.join(renderRoot, name); const ndjson = name.endsWith(".ndjson");
    return {
      path: name, mediaType: ndjson ? "application/x-ndjson" : "application/json",
      sha256: sha256File(file), bytes: fs.statSync(file).size,
      rowCount: ndjson ? lineCount(file) : (name === "render_calls_abstentions.json" ? jsonRowCount(file) : null),
      provenance: {
        sourceArtifacts: sources.filter((source) => SECTION_SOURCES[name]!.some((pattern) => sourcePatternMatches(pattern, source.path))),
        projection: "deterministic_zero_inference",
      },
    };
  });
}

function assertV1Input(runRoot: string, allowPendingManifest: boolean, pendingManifest?: any): any {
  const manifestFile = path.join(runRoot, "repo-scan-manifest.v0.json");
  const sourceFile = path.join(runRoot, "akasha-repo-source.v0.json");
  const manifest = fs.existsSync(manifestFile) ? readJson(manifestFile) : pendingManifest ?? null;
  const source = fs.existsSync(sourceFile) ? readJson(sourceFile) : null;
  if (!source) throw new Error(`RENDER_PACK_SOURCE_MISSING: ${slash(sourceFile)}`);
  if (!allowPendingManifest && manifest?.schemaVersion !== "akasha.repo_scan_manifest.v1") throw new Error(`RENDER_PACK_REQUIRES_V1_ROOT: ${slash(manifestFile)}`);
  const commit = manifest?.sourceCommit ?? source?.sourceCommit ?? source?.resolvedRepoInput?.sourceCommit;
  const dirty = manifest?.sourceDirty ?? source?.sourceDirty ?? source?.resolvedRepoInput?.sourceDirty;
  const capturedAt = manifest?.capturedAt ?? source?.capturedAt ?? source?.resolvedRepoInput?.capturedAt;
  if (!commit || typeof dirty !== "boolean" || !capturedAt) throw new Error("RENDER_PACK_PROVENANCE_INCOMPLETE");
  return { manifest, source, commit: String(commit), dirty, capturedAt: String(capturedAt) };
}

export function compileRenderPackV1(input: { runRoot: string; repoScanManifest?: any; allowPendingManifest?: boolean }): RenderPackCompileResult {
  const runRoot = path.resolve(input.runRoot);
  const provenance = assertV1Input(runRoot, input.allowPendingManifest === true, input.repoScanManifest);
  const source = sourceRecords(runRoot); const sourceRootSha256 = sourceRootSha(source);
  const build = buildRepoRenderPack({ targetRoot: runRoot, repoScanManifest: input.repoScanManifest ?? provenance.manifest });
  if (!build.produced || !(build.counts.fileTiles > 0)) throw new Error(`RENDER_PACK_NO_RENDERABLE_EVIDENCE: ${runRoot}`);
  const renderRoot = build.renderRoot; const lodBuild = buildDistrictLod(renderRoot);
  const canonicalPath = path.join(renderRoot, "repo_scan_canonical_render_pack.v1.json");
  const canonical = readJson(canonicalPath);
  canonical.manifest = "render_pack_manifest.v1.json";
  canonical.renderRows = { ...canonical.renderRows, districts: "render_districts.ndjson", districtEdges: "render_district_edges.ndjson", callsAbstentions: "render_calls_abstentions.json", coverageLedger: "render_coverage_ledger.json" };
  canonical.lod = { strategy: "district_top_level_path_v0", threshold: LOD_THRESHOLD, defaultLevel: lodBuild.defaultLevel, flagged: true };
  writeJsonAtomic(canonicalPath, canonical);
  const sections = sectionRecords(renderRoot, source);
  const manifest = {
    schemaVersion: RENDER_PACK_SCHEMA_VERSION,
    compilerVersion: RENDER_PACK_COMPILER_VERSION,
    sourceRootSha256,
    sourceCommit: provenance.commit,
    sourceDirty: provenance.dirty,
    capturedAt: provenance.capturedAt,
    requiredBanner: canonical.requiredBanner,
    canPresentAsCompleteGraph: false,
    sourceArtifacts: source,
    sections,
    sectionCounts: Object.fromEntries(sections.map((row) => [row.path, row.rowCount])),
    lod: { strategy: "district_top_level_path_v0", threshold: LOD_THRESHOLD, defaultLevel: lodBuild.defaultLevel, districts: lodBuild.districts.length, districtEdges: lodBuild.edges.length, flaggedBecauseEndpointSpecHadNoScaleStrategy: true },
    honesty: { pureProjection: true, zeroInference: true, abstentionsFirstClass: true, coverageFirstClass: true },
  };
  const manifestPath = path.join(renderRoot, "render_pack_manifest.v1.json");
  writeJsonAtomic(manifestPath, manifest);
  const expected = readJson(path.join(renderRoot, "akasha-build-manifest.v0.json"))?.countsExpected ?? {};
  const summary = readJson(path.join(renderRoot, "render_pack_summary.json")) ?? {};
  assertRenderCountsAgree(manifest.sectionCounts, {
    build: build.counts,
    countsExpected: { ...expected, dataStars: expected.dataObjects, dataRays: expected.acceptedDataRays },
    summary: { fileTiles: summary.file_tile_count, moduleEdges: summary.module_edge_count, dataStars: summary.data_star_count, dataAttributes: summary.data_attribute_count, dbInternalFunctions: summary.db_internal_function_count, dataRays: summary.data_ray_count, dataRayCodeContexts: summary.dataRayCodeContextCount, callsEdges: summary.calls_edge_count ?? undefined },
  });
  const checksummed = ["repo_scan_canonical_render_pack.v1.json", "akasha-build-manifest.v0.json", "render_pack_manifest.v1.json", ...sections.map((row) => row.path)].filter((name, index, rows) => rows.indexOf(name) === index).sort(ordinal);
  const checksumPath = path.join(renderRoot, "SHA256SUMS.txt");
  writeTextAtomic(checksumPath, checksummed.map((name) => `${sha256File(path.join(renderRoot, name))}  ${name}`).join("\n") + "\n");
  return { ...build, counts: { ...build.counts, ...countsFromSectionCounts(manifest.sectionCounts) }, countsSource: RENDER_COUNTS_SOURCE, manifestPath: slash(manifestPath), manifestSha256: sha256File(manifestPath), sourceRootSha256, checksumPath: slash(checksumPath), lod: { strategy: "district_top_level_path_v0", threshold: LOD_THRESHOLD, defaultLevel: lodBuild.defaultLevel, districts: lodBuild.districts.length, districtEdges: lodBuild.edges.length } };
}

export function renderPackCli(argv = process.argv.slice(2)): void {
  const args = argv[0] === "render-pack" ? argv.slice(1) : argv;
  if (args.includes("--help") || args.includes("-h")) { console.log("akasha render-pack <v1-run-root>  (or --run <root>)  compile deterministic render-pack/v1 projection"); return; }
  const index = args.indexOf("--run"); const runRoot = index >= 0 ? args[index + 1] : args.find((arg) => !arg.startsWith("-"));
  if (!runRoot) throw new Error("usage: akasha render-pack <v1-run-root> (or --run <root>)");
  console.log(JSON.stringify(compileRenderPackV1({ runRoot }), null, 2));
}

if (process.argv[1] && /akasha-render-pack-v1\.(?:ts|cjs|js)$/i.test(process.argv[1])) {
  try { renderPackCli(); } catch (cause) { console.error(cause instanceof Error ? cause.message : String(cause)); process.exitCode = 1; }
}
