// Scan expectations v1 (pure). Compares cheap evidence of what a repository contains (an evidence census taken
// from its tracked files, independently of surface detection) with what the scan produced, and returns one typed
// diagnostic per unexplained gap. A scan with any expectation gap may not end in a clean READY.
//
// PURE: no fs, no spawn. The census and the produced counts are read by scan-evidence-census-v1.ts.

export const SCAN_EXPECTATIONS_SCHEMA = "akasha.scan_expectations.v1" as const;
export const EVIDENCE_CENSUS_SCHEMA = "akasha.evidence_census.v1" as const;
export const SCAN_EXPECTATIONS_FILE = "scan-expectations.v1.json" as const;

export type CensusLanguage = "typescript" | "python" | "rust";
export const CENSUS_LANGUAGES: readonly CensusLanguage[] = ["typescript", "python", "rust"];
export type DataMarkerFamily = "prisma" | "drizzle" | "django" | "sql" | "cargo" | "supabase";

/** One file that says a database is described in this repository. */
export type DataMarker = {
  family: DataMarkerFamily;
  /** The marker file, repo-relative with forward slashes. */
  path: string;
  /** Repo-relative directory or file the described data lives under ("" is the repository root). */
  root: string;
  /** What in the file made it a marker, e.g. the Cargo dependency name. */
  detail: string | null;
  /** Prisma: models the file declares, counted by the census itself. */
  models?: number;
};

/** Evidence of what should exist, from one complete pass over the tracked files. Never from the detection walk. */
export type EvidenceCensus = {
  schemaVersion: typeof EVIDENCE_CENSUS_SCHEMA;
  source: "git-ls-files" | "filesystem-walk";
  /** Tracked files left after the product's vendored/build skip rules. */
  trackedFiles: number;
  trackedBytes: number;
  sourceBytes: number;
  sourceBytesByLanguage: Record<CensusLanguage, number>;
  sourceFiles: Record<CensusLanguage, number>;
  /** Source paths per language (up to 200,000), to name the folders that were not indexed. */
  sourcePaths: Record<CensusLanguage, string[]>;
  markers: DataMarker[];
};

export type LaneRun = { id: string; requested: boolean; attempted: boolean; completed: boolean; code: string | null; nextStep: string | null; criticality?: string };

/** What the scan produced, read from its run root. */
export type ProducedEvidence = {
  indexedFiles: Record<CensusLanguage, number>;
  indexedPaths: Record<CensusLanguage, string[]>;
  /** Proven call edges per language; null when no usable CALLS output exists. */
  provenCallEdges: Record<CensusLanguage, number> | null;
  /** Source file of each data object's first provenance row (null when unknown). */
  dataObjectFiles: Array<string | null>;
  /** Prisma models on the map per schema file (one model provenance row each). */
  schemaModelsByFile?: Record<string, number>;
  dataRaysByFamily: Partial<Record<DataMarkerFamily | "other", number>>;
  lanes: LaneRun[];
  /** Lanes the caller asked for, as public lane names ("typescript:semantic") or lane ids ("typescript-semantic"). */
  requestedLanes: string[];
};

type Base = { message: string; nextStep: string | null };
export type DataMarkerGap = Base & {
  code: "EXPECT_DATA_MARKER_WITHOUT_DATA"; check: "data_markers";
  evidence: { family: DataMarkerFamily; markerPaths: string[]; markerCount: number; familyDataObjects: 0; familyDataRays: 0; dataObjects: number; dataRays: number };
};
export type ModelsGap = Base & {
  code: "EXPECT_DATA_MODELS_NOT_INVENTORIED"; check: "data_markers";
  evidence: { family: DataMarkerFamily; declaredModels: number; inventoriedModels: number; files: Array<{ path: string; declared: number; inventoried: number }> };
};
export type SourcesGap = Base & {
  code: "EXPECT_SOURCES_NOT_INDEXED"; check: "sources_indexed";
  evidence: { language: CensusLanguage; sourceFiles: number; indexedFiles: number; ratio: number; minRatio: number; missingTopFolders: Array<{ folder: string; files: number }> };
};
export type CallEdgesGap = Base & {
  /** Reuses the lane code (TYPESCRIPT_ZERO_PROVEN_CALL_EDGES, ...); never a second name for the same gap. */
  code: `${Uppercase<CensusLanguage>}_ZERO_PROVEN_CALL_EDGES`; check: "call_edges";
  evidence: { language: CensusLanguage; indexedFiles: number; provenCallEdges: 0; callsOutputUsable: boolean; reportedByLane: boolean };
};
export type LaneGap = Base & {
  /** EXPECT_LANE_REQUESTED_NOT_RUN, or the lane's own typed code (e.g. RUST_SEMANTIC_TRUST_REQUIRED) when it has one. */
  code: string; check: "lanes_ran";
  evidence: { lane: string; requestedAs: string; laneCode: string | null; laneApplicable: boolean };
};
export type ExpectationDiagnostic = DataMarkerGap | ModelsGap | SourcesGap | CallEdgesGap | LaneGap;

export type ScanExpectations = {
  schemaVersion: typeof SCAN_EXPECTATIONS_SCHEMA;
  status: "ok" | "gap";
  /** Unique codes in diagnostic order. */
  codes: string[];
  /** "ok" or "gap:<code>,<code>": the value the UI and headless checks read. */
  attribute: string;
  census: { source: EvidenceCensus["source"]; trackedFiles: number; trackedBytes: number; sourceFiles: Record<CensusLanguage, number>; markers: Record<string, number> };
  produced: { indexedFiles: Record<CensusLanguage, number>; provenCallEdges: Record<CensusLanguage, number> | null; dataObjects: number; dataRays: number };
  diagnostics: ExpectationDiagnostic[];
};

/**
 * Indexed / source files below this ratio is a gap. Chosen from the four boot repos: vaultwarden and saleor index
 * every tracked source file (ratio >= 1.0); the gaps that hide real code are far lower (cal.com 1,000 / 5,037 = 0.20,
 * documenso 705 / 2,467 = 0.29). 0.8 leaves room for config and declaration files the indexers rightly skip.
 */
export const MIN_INDEXED_RATIO = 0.8;
/** A ratio gap must also miss at least this many files, so a handful of skipped config files is not a gap. */
export const MIN_MISSING_FILES = 5;

const LANE_FOR_LANGUAGE: Record<CensusLanguage, string> = { typescript: "typescript-semantic", python: "python-substrate", rust: "rust-semantic" };
const LANGUAGE_LABEL: Record<CensusLanguage, string> = { typescript: "TypeScript/JavaScript", python: "Python", rust: "Rust" };
const FAMILY_LABEL: Record<DataMarkerFamily, string> = {
  prisma: "Prisma schema", drizzle: "Drizzle config", django: "Django models", sql: "SQL DDL", cargo: "Rust database crate", supabase: "Supabase project",
};
const RAY_FAMILY_OF_ADAPTER: Record<string, DataMarkerFamily> = {
  "raw-sql": "sql", "supabase-postgres": "supabase", prisma: "prisma", "rust-sqlx": "cargo", "rust-diesel": "cargo", "rust-seaorm": "cargo", "django-orm": "django", drizzle: "drizzle",
};

/** The marker family whose adapter wrote rays into adapter-outputs/<dir>; "other" when no marker family matches. */
export function rayFamilyForAdapterDir(dir: string): DataMarkerFamily | "other" {
  return RAY_FAMILY_OF_ADAPTER[dir] ?? "other";
}

/** Public lane names ("rust:semantic") and lane ids ("rust-semantic") both name the same lane. */
export function laneIdForRequest(requested: string): string {
  const [language] = requested.split(":");
  return (LANE_FOR_LANGUAGE as Record<string, string>)[String(language)] ?? requested;
}

const under = (file: string, root: string): boolean => root === "" || file === root || file.startsWith(root.endsWith("/") ? root : `${root}/`);
const topFolder = (file: string): string => { const parts = file.split("/"); return parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts.length === 2 ? parts[0]! : "(root)"; };

function dataMarkerGaps(census: EvidenceCensus, produced: ProducedEvidence, lanes: LaneRun[]): Array<DataMarkerGap | ModelsGap> {
  const families = [...new Set(census.markers.map((marker) => marker.family))];
  const dataObjects = produced.dataObjectFiles.length;
  const dataRays = Object.values(produced.dataRaysByFamily).reduce((sum, value) => sum + Number(value ?? 0), 0);
  const gaps: Array<DataMarkerGap | ModelsGap> = [];
  for (const family of families) {
    const markers = census.markers.filter((marker) => marker.family === family);
    const familyRays = Number(produced.dataRaysByFamily[family] ?? 0);
    const covered = familyRays > 0 || produced.dataObjectFiles.some((file) => file != null && markers.some((marker) => under(file, marker.root)));
    if (covered) {
      // Some data from a schema does not mean all of it: every model a schema file declares must be on the map.
      const counted = markers.filter((marker) => (marker.models ?? 0) > 0).map((marker) => ({ path: marker.path, declared: marker.models!, inventoried: Math.min(marker.models!, produced.schemaModelsByFile?.[marker.path] ?? 0) }));
      const short = counted.filter((row) => row.inventoried < row.declared);
      if (!short.length) continue;
      const declaredModels = counted.reduce((sum, row) => sum + row.declared, 0);
      const inventoriedModels = counted.reduce((sum, row) => sum + row.inventoried, 0);
      gaps.push({
        code: "EXPECT_DATA_MODELS_NOT_INVENTORIED", check: "data_markers",
        message: `${FAMILY_LABEL[family]}: ${declaredModels - inventoriedModels} of ${declaredModels} Prisma models declared in its files are not on the map (e.g. ${short[0]!.path}: ${short[0]!.inventoried} of ${short[0]!.declared}).`,
        nextStep: null,
        evidence: { family, declaredModels, inventoriedModels, files: short.slice(0, 8) },
      });
      continue;
    }
    const blocked = lanes.find((lane) => lane.id.startsWith("framework:") && lane.id.includes(family === "cargo" ? "rust" : family) && lane.code);
    const markerPaths = markers.map((marker) => marker.path).slice(0, 8);
    gaps.push({
      code: "EXPECT_DATA_MARKER_WITHOUT_DATA", check: "data_markers",
      message: `${FAMILY_LABEL[family]} found (${markers.length} marker file${markers.length === 1 ? "" : "s"}, e.g. ${markerPaths[0]}) but the map has no data objects or rays from it${dataObjects + dataRays === 0 ? "; the map has no data at all" : ""}.`,
      nextStep: blocked?.nextStep ?? null,
      evidence: { family, markerPaths, markerCount: markers.length, familyDataObjects: 0, familyDataRays: 0, dataObjects, dataRays },
    });
  }
  return gaps;
}

function sourceGaps(census: EvidenceCensus, produced: ProducedEvidence, lanes: LaneRun[]): SourcesGap[] {
  const gaps: SourcesGap[] = [];
  for (const language of CENSUS_LANGUAGES) {
    const sourceFiles = census.sourceFiles[language];
    const indexedFiles = produced.indexedFiles[language];
    if (sourceFiles <= 0) continue;
    const ratio = Math.round((indexedFiles / sourceFiles) * 1000) / 1000;
    const missing = sourceFiles - indexedFiles;
    if (!(indexedFiles === 0 || (ratio < MIN_INDEXED_RATIO && missing >= MIN_MISSING_FILES))) continue;
    const indexed = new Set(produced.indexedPaths[language]);
    const folders = new Map<string, number>();
    for (const file of census.sourcePaths[language]) if (!indexed.has(file)) folders.set(topFolder(file), (folders.get(topFolder(file)) ?? 0) + 1);
    const missingTopFolders = [...folders].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5).map(([folder, files]) => ({ folder, files }));
    const lane = lanes.find((row) => row.id === LANE_FOR_LANGUAGE[language]);
    gaps.push({
      code: "EXPECT_SOURCES_NOT_INDEXED", check: "sources_indexed",
      message: `${LANGUAGE_LABEL[language]}: ${indexedFiles} of ${sourceFiles} tracked source files are on the map (${Math.round(ratio * 100)}%)${missingTopFolders.length ? `; most missing under ${missingTopFolders.slice(0, 3).map((row) => `${row.folder} (${row.files})`).join(", ")}` : ""}.`,
      nextStep: lane && !lane.completed ? lane.nextStep : null,
      evidence: { language, sourceFiles, indexedFiles, ratio, minRatio: MIN_INDEXED_RATIO, missingTopFolders },
    });
  }
  return gaps;
}

function callEdgeGaps(produced: ProducedEvidence, lanes: LaneRun[]): CallEdgesGap[] {
  const gaps: CallEdgesGap[] = [];
  for (const language of CENSUS_LANGUAGES) {
    const indexedFiles = produced.indexedFiles[language];
    const edges = produced.provenCallEdges?.[language] ?? 0;
    if (indexedFiles <= 0 || edges > 0) continue;
    const code = `${language.toUpperCase()}_ZERO_PROVEN_CALL_EDGES` as CallEdgesGap["code"];
    const lane = lanes.find((row) => row.id === `calls:${language}`);
    gaps.push({
      code, check: "call_edges",
      message: `${LANGUAGE_LABEL[language]}: ${indexedFiles} files indexed but 0 proven call edges.`,
      nextStep: lane?.nextStep ?? null,
      evidence: { language, indexedFiles, provenCallEdges: 0, callsOutputUsable: produced.provenCallEdges !== null, reportedByLane: lane?.code === code },
    });
  }
  return gaps;
}

function laneGaps(produced: ProducedEvidence): LaneGap[] {
  const gaps: LaneGap[] = [];
  for (const requestedAs of [...new Set(produced.requestedLanes)]) {
    const laneId = laneIdForRequest(requestedAs);
    const lane = produced.lanes.find((row) => row.id === laneId);
    if (lane?.attempted) continue;
    const code = lane?.code ?? "EXPECT_LANE_REQUESTED_NOT_RUN";
    const applicable = Boolean(lane && lane.criticality !== "NOT_APPLICABLE");
    gaps.push({
      code, check: "lanes_ran",
      message: applicable
        ? `${laneId} was requested but did not run${lane!.code ? ` (${lane!.code})` : ""}.`
        : `${laneId} was requested but the scan did not run it: its language was not detected.`,
      nextStep: lane?.nextStep ?? null,
      evidence: { lane: laneId, requestedAs, laneCode: lane?.code ?? null, laneApplicable: applicable },
    });
  }
  return gaps;
}

export function checkScanExpectations(census: EvidenceCensus, produced: ProducedEvidence): ScanExpectations {
  const diagnostics: ExpectationDiagnostic[] = [
    ...dataMarkerGaps(census, produced, produced.lanes),
    ...sourceGaps(census, produced, produced.lanes),
    ...callEdgeGaps(produced, produced.lanes),
    ...laneGaps(produced),
  ];
  const codes = [...new Set(diagnostics.map((row) => row.code))];
  const markers: Record<string, number> = {};
  for (const marker of census.markers) markers[marker.family] = (markers[marker.family] ?? 0) + 1;
  return {
    schemaVersion: SCAN_EXPECTATIONS_SCHEMA,
    status: codes.length ? "gap" : "ok",
    codes,
    attribute: codes.length ? `gap:${codes.join(",")}` : "ok",
    census: { source: census.source, trackedFiles: census.trackedFiles, trackedBytes: census.trackedBytes, sourceFiles: census.sourceFiles, markers },
    produced: {
      indexedFiles: produced.indexedFiles, provenCallEdges: produced.provenCallEdges,
      dataObjects: produced.dataObjectFiles.length,
      dataRays: Object.values(produced.dataRaysByFamily).reduce((sum, value) => sum + Number(value ?? 0), 0),
    },
    diagnostics,
  };
}

/** The UI/headless attribute for a run's expectations; "unknown" when the run recorded none (an older scan). */
export function expectationsAttribute(expectations: Pick<ScanExpectations, "attribute"> | null | undefined): string {
  return typeof expectations?.attribute === "string" ? expectations.attribute : "unknown";
}

/** One human line: "expectations ok" or "expectations gap: CODE (message) next: ...; ...". */
export function expectationsLine(expectations: ScanExpectations | null | undefined): string {
  if (!expectations) return "expectations unknown (no expectation record for this index; akasha rescan . records one)";
  if (expectations.status === "ok") return "expectations ok";
  return `expectations gap: ${expectations.codes.join(", ")}`;
}
