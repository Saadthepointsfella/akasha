import { createHash } from "node:crypto";
import { writeUnderstanding } from "./lib/understand-v1";
import { locationContains, pickEnclosingTsSymbol, pickNarrowest } from "./lib/render-pack-enclosing-v1";
import fs from "node:fs";
import path from "node:path";
import { readNdjsonStreamed, writeNdjsonStreamed } from "./lib/ndjson-stream-writer-v0";
import { familyForReason, CALLS_ABSTAIN_FAMILY_ORDER } from "./calls-abstain-family-map-v0";
import { precisionClassForTier } from "./stack-ingest-contract-v0";

// ── Shared honesty constants (single source of truth) ──
const AK_REQUIRED_BANNER = "PARTIAL EXTRACTION";
const AK_DARK_STAR_MEANING = "no accepted bridge evidence under partial coverage";

const CAVEATS = [
  "Static evidence only.",
  "Not runtime proof.",
  "Not safe-edit proof.",
  "Not a complete dependency graph.",
  "Unknown means not determined from available accepted artifacts.",
  "File tiles are evidence-surface files only, not a complete repo file map.",
];

const FORBIDDEN = [
  "safe to edit",
  "safe to delete",
  "unused",
  "dead",
  "vulnerable",
  "exposed",
  "protected",
  "secure",
  "unsafe",
  "complete dependency graph",
  "full blast radius",
  "runtime lineage",
  "all references",
  "security verdict",
  "complete framework coverage",
];

type DataObject = {
  data_object_id: string;
  schema_name: string;
  object_name: string;
  qualified_name: string;
  object_kind: string;
  ray_eligible?: boolean;
  evidence_refs?: string[];
  provenance?: Array<{ source_file_ref?: string; evidence_id?: string }>;
};

type DataAttribute = {
  attribute_id: string;
  parent_data_object_id: string;
  parent_qualified_name: string;
  attribute_name: string;
  raw_type: string;
  nullable?: boolean | null;
  primary_key?: boolean;
  evidence_refs?: string[];
  provenance?: Array<{ source_file_ref?: string; evidence_id?: string; discoveryMethod?: string }>;
};

type RepoRay = Record<string, any>;
type SourceSpanStatus = "direct_on_ray" | "resolved_from_reference_sidecar" | "file_only" | "missing";

export type RepoRenderPackBuildResult = {
  produced: boolean;
  renderRoot: string;
  validationTarget: string;
  renderableEvidenceReason?: "data_rays" | "calls_edges" | "calls_abstains" | "mixed" | "file_inventory" | "none";
  counts: {
    fileTiles: number;
    moduleEdges: 0;
    dataStars: number;
    dataAttributes: number;
    dbInternalFunctions: 0;
    dataRays: number;
    rawSqlRays: number;
    supabaseRays: number;
    prismaRays: number;
    rustSqlxRays: number;
    djangoRays: number;
    sqlalchemyRays: number;
    /** File-pair CALLS rows drawn by the map (render_calls_edges.ndjson). */
    callsEdges: number;
    /** Symbol-grain CALLS edges aggregated into those rows (calls/v1/calls_edges.ndjson). */
    callsSymbolEdges: number;
    /** Per-file abstention rows drawn by the map (render_calls_abstentions.json). */
    callsAbstentions: number;
    /** Abstained call sites aggregated into those rows (calls/v1/calls_abstains.ndjson). */
    callsAbstainedSites: number;
  };
};

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/** The run's scan expectations (scan-expectations.v1.json) as the summary carries them; null for a run without them. */
function scanExpectationsForSummary(targetRoot: string): { status: string; attribute: string; codes: string[]; diagnostics: Array<{ code: string; check: string; message: string; nextStep: string | null }> } | null {
  const expectations = readJson<any>(path.join(targetRoot, "scan-expectations.v1.json"), null);
  if (!expectations || typeof expectations.attribute !== "string") return null;
  return {
    status: String(expectations.status), attribute: expectations.attribute, codes: Array.isArray(expectations.codes) ? expectations.codes.map(String) : [],
    diagnostics: (Array.isArray(expectations.diagnostics) ? expectations.diagnostics : []).map((row: any) => ({ code: String(row.code), check: String(row.check), message: String(row.message ?? ""), nextStep: row.nextStep ?? null })),
  };
}

function readJson<T>(filePath: string, fallback: T): T {
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
}

function readNdjson(filePath: string): any[] {
  return readNdjsonStreamed(filePath);
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  const fd = fs.openSync(temp, "r+");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temp, filePath);
}

function writeNdjson(filePath: string, rows: unknown[]): void {
  writeNdjsonStreamed(filePath, rows as Array<Record<string, any>>);
}

function repoPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\/+/, "");
}

function fileId(fileRef: string): string {
  return `repo-render:file:${hash(repoPath(fileRef))}`;
}

const EVIDENCE_SURFACE_EXCLUDED = /(^|\/)(topology|agent-context-readiness)(\/|$)/;
export const INVENTORY_LANGUAGES = ["typescript", "python", "rust"] as const;
export const inventoryFilesArtifact = (language: string): string => `language-substrate/${language}/merged/v1/language_files.ndjson`;

/**
 * The source files this scan indexed (each language's merged substrate file rows), sorted and de-duplicated. A map with
 * no DATA and no CALLS evidence is drawn from these: files without edges, never invented edges.
 */
export function indexedSourceFiles(targetRoot: string): string[] {
  const files = new Set<string>();
  for (const language of INVENTORY_LANGUAGES) {
    for (const row of readNdjson(path.join(targetRoot, inventoryFilesArtifact(language)))) {
      const file = typeof row?.path === "string" ? repoPath(row.path) : "";
      if (file && !EVIDENCE_SURFACE_EXCLUDED.test(file)) files.add(file);
    }
  }
  return [...files].sort();
}

export function buildRepoRenderPack(input: { targetRoot: string; repoScanManifest?: any }): RepoRenderPackBuildResult {
  const targetRoot = input.targetRoot;
  const renderRoot = path.join(targetRoot, "render-pack/v1");
  const manifest = input.repoScanManifest ?? readJson<any>(path.join(targetRoot, "repo-scan-manifest.v0.json"), {});
  const detection = readJson<any>(path.join(targetRoot, "akasha-repo-detection.v0.json"), {});
  const orchestrationReport = readJson<any>(path.join(targetRoot, "akasha-orchestration-report.v0.json"), {});
  const dataObjects = readJson<DataObject[]>(path.join(targetRoot, "data-inventory/akasha-data-objects.json"), []);
  const dataAttributes = readNdjson(path.join(targetRoot, "data-inventory/akasha-data-attributes.ndjson")) as DataAttribute[];
  const rawSqlRays = readNdjson(path.join(targetRoot, "adapter-outputs/raw-sql/repo_raw_sql_data_rays.ndjson"));
  const supabaseRays = readNdjson(path.join(targetRoot, "adapter-outputs/supabase-postgres/repo_supabase_data_rays.ndjson"));
  const prismaRays = readNdjson(path.join(targetRoot, "adapter-outputs/prisma/repo_prisma_data_rays.ndjson"));
  const rustSqlxRays = readNdjson(path.join(targetRoot, "adapter-outputs/rust-sqlx/repo_rust_sqlx_data_rays.ndjson"));
  const rustDieselRays = readNdjson(path.join(targetRoot, "adapter-outputs/rust-diesel/repo_diesel_data_rays.ndjson"));
  const rustSeaormRays = readNdjson(path.join(targetRoot, "adapter-outputs/rust-seaorm/repo_seaorm_data_rays.ndjson"));
  const djangoRays = readNdjson(path.join(targetRoot, "adapter-outputs/django-orm/repo_django_data_rays.ndjson"));
  const sqlalchemyRays = readNdjson(path.join(targetRoot, "adapter-outputs/sqlalchemy/repo_sqlalchemy_data_rays.ndjson"));
  const rawSqlReferences = readNdjson(path.join(targetRoot, "adapter-outputs/raw-sql/repo_raw_sql_references.ndjson"));
  const supabaseReferences = readNdjson(path.join(targetRoot, "adapter-outputs/supabase-postgres/repo_supabase_references.ndjson"));
  const prismaReferences = readNdjson(path.join(targetRoot, "adapter-outputs/prisma/repo_prisma_references.ndjson"));
  const rustSqlxReferences = readNdjson(path.join(targetRoot, "adapter-outputs/rust-sqlx/repo_rust_sqlx_references.ndjson"));
  const rustDieselReferences = readNdjson(path.join(targetRoot, "adapter-outputs/rust-diesel/repo_diesel_references.ndjson"));
  const rustSeaormReferences = readNdjson(path.join(targetRoot, "adapter-outputs/rust-seaorm/repo_seaorm_references.ndjson"));
  const djangoReferences = readNdjson(path.join(targetRoot, "adapter-outputs/django-orm/repo_django_references.ndjson"));
  const sqlalchemyReferences = readNdjson(path.join(targetRoot, "adapter-outputs/sqlalchemy/repo_sqlalchemy_references.ndjson"));
  const allAccepted = [
    ...rawSqlRays.map((ray) => ({ adapterId: "raw-sql", ray })),
    ...supabaseRays.map((ray) => ({ adapterId: "supabase-postgres", ray })),
    ...prismaRays.map((ray) => ({ adapterId: "prisma", ray })),
    ...rustSqlxRays.map((ray) => ({ adapterId: "rust-sqlx", ray })),
    ...rustDieselRays.map((ray) => ({ adapterId: "rust-diesel", ray })),
    ...rustSeaormRays.map((ray) => ({ adapterId: "rust-seaorm", ray })),
    ...djangoRays.map((ray) => ({ adapterId: "django-orm", ray })),
    ...sqlalchemyRays.map((ray) => ({ adapterId: "sqlalchemy", ray })),
  ];
  // Feed 1: CALLS edges from calls/v1 (produced by shared CALLS postpass)
  const callsEdgesPath = path.join(targetRoot, "calls/v1/calls_edges.ndjson");
  const callsAbstainsPath = path.join(targetRoot, "calls/v1/calls_abstains.ndjson");
  const callsSummaryPath = path.join(targetRoot, "calls/v1/calls_summary.json");
  const callsEdgesRaw = readNdjson(callsEdgesPath);
  const callsAbstainsRaw = readNdjson(callsAbstainsPath);
  const callsSummary = readJson<any>(callsSummaryPath, null);
  const callsAvailable = Boolean(callsSummary
    && Number.isFinite(Number(callsSummary.provenCallEdges))
    && Number.isFinite(Number(callsSummary.provenCallSites))
    && fs.existsSync(callsEdgesPath)
    && fs.existsSync(callsAbstainsPath));
  const hasDataEvidence = dataObjects.length > 0 && allAccepted.length > 0;
  const hasCallsEvidence = callsEdgesRaw.length > 0 || callsAbstainsRaw.length > 0;
  // No DATA and no CALLS evidence: the indexed files are the map (topology only; the scan's diagnostics say why).
  const inventoryFiles = !hasDataEvidence && !hasCallsEvidence ? indexedSourceFiles(targetRoot) : [];
  const renderableEvidenceReason = hasDataEvidence && hasCallsEvidence ? "mixed" as const
    : hasDataEvidence ? "data_rays" as const
    : hasCallsEvidence ? (callsEdgesRaw.length > 0 ? "calls_edges" as const : "calls_abstains" as const)
    : inventoryFiles.length > 0 ? "file_inventory" as const
    : "none" as const;
  if (renderableEvidenceReason === "none") {
    return {
      produced: false,
      renderRoot,
      validationTarget: renderRoot.replace(/\\/g, "/"),
      renderableEvidenceReason,
      counts: { fileTiles: 0, moduleEdges: 0, dataStars: 0, dataAttributes: 0, dbInternalFunctions: 0, dataRays: 0, rawSqlRays: 0, supabaseRays: 0, prismaRays: 0, rustSqlxRays: 0, djangoRays: 0, sqlalchemyRays: 0, callsEdges: 0, callsSymbolEdges: 0, callsAbstentions: 0, callsAbstainedSites: 0 },
    };
  }

  const acceptedByDataObject = new Map<string, number>();
  for (const { ray } of allAccepted) {
    const target = String(ray.target_data_object_id || ray.to_data_object_id || "");
    if (target) acceptedByDataObject.set(target, (acceptedByDataObject.get(target) || 0) + 1);
  }
  // attribute_count is the number of attributes joined to the star (the same join render_data_attributes uses).
  const attributesByDataObject = new Map<string, number>();
  for (const attribute of dataAttributes) attributesByDataObject.set(attribute.parent_data_object_id, (attributesByDataObject.get(attribute.parent_data_object_id) || 0) + 1);
  const stars = dataObjects
    .filter((row) => row.ray_eligible !== false)
    .map((row, index) => {
      const accepted = acceptedByDataObject.get(row.data_object_id) || 0;
      return {
        render_kind: "data_star",
        data_object_id: row.data_object_id,
        qualified_name: row.qualified_name,
        label: row.object_name,
        schema_name: row.schema_name || "public",
        object_kind: row.object_kind,
        ray_eligible: true,
        accepted_ray_count: accepted,
        has_accepted_bridge_evidence: accepted > 0,
        no_bridge_evidence: accepted === 0,
        dark_star_state: accepted > 0 ? "lit_accepted_bridge" : "dark_no_accepted_bridge",
        not_unused_proof: true,
        attribute_count: attributesByDataObject.get(row.data_object_id) || 0,
        layout: { q: index + 2, r: -index - 2, x: index + 2, y: -index - 2, z: 1, layout_role: "repo_data_inventory" },
        evidence_refs: row.evidence_refs || [],
        provenance: row.provenance || [],
        source_family: "repo_data_inventory",
        ...(row.table_name_policy ? { table_name_policy: row.table_name_policy } : {}),
        ...(row.table_name_is_convention_derived === true ? { table_name_is_convention_derived: true } : {}),
        claim_safety_note: row.table_name_is_convention_derived === true
          ? `DATA object discovered from static ${row.source_family || "schema"} evidence. Table name is convention-derived (${row.table_name_policy || "framework_convention"}), not an explicit source table declaration. Not runtime database proof.`
          : "DATA object discovered from static schema/model evidence. Not runtime database proof.",
      };
    });
  const starIds = new Set(stars.map((star) => star.data_object_id));
  const renderAttributes = dataAttributes
    .filter((attribute) => starIds.has(attribute.parent_data_object_id))
    .map((attribute) => ({
      render_kind: "data_attribute",
      data_object_id: attribute.attribute_id,
      qualified_name: `${attribute.parent_qualified_name}.${attribute.attribute_name}`,
      label: attribute.attribute_name,
      object_kind: "column",
      parent_data_object_id: attribute.parent_data_object_id,
      parent_qualified_name: attribute.parent_qualified_name,
      parent_resolution_status: "resolved",
      ray_eligible: false,
      raw_type: attribute.raw_type,
      nullable: attribute.nullable ?? null,
      primary_key: attribute.primary_key === true,
      evidence_refs: attribute.evidence_refs || [],
      provenance: attribute.provenance || [],
      claim_safety_note: "Nested DATA attribute from static schema evidence. Not a peer DATA object.",
    }));

  const fileRefs = new Set<string>();
  for (const row of dataObjects) {
    for (const provenance of row.provenance || []) {
      if (provenance.source_file_ref) fileRefs.add(repoPath(provenance.source_file_ref));
    }
  }
  for (const { ray } of allAccepted) {
    if (ray.source_file_ref) fileRefs.add(repoPath(ray.source_file_ref));
  }
  const sortedFiles = [...fileRefs].filter((file) => !EVIDENCE_SURFACE_EXCLUDED.test(file)).sort();
  const tiles = sortedFiles.map((file, index) => ({
    render_kind: "file_tile",
    file_id: fileId(file),
    repo_relative_path: file,
    label: path.basename(file),
    incoming_degree: 0,
    outgoing_degree: 0,
    importance_score: 1,
    layout: { q: index, r: index % 2 === 0 ? 0 : -1, x: index, y: index % 2 === 0 ? 0 : -1, z: 0, layout_role: "repo_evidence_surface" },
    visual_role_hint: "repo_evidence_surface",
    inventory_only: false,
    evidence_refs: [`repo-file:${file}`],
    inclusion_reason: "Evidence-surface file from DATA inventory or accepted DATA ray provenance.",
    partial_extraction_warning: "File tile set is limited to evidence-surface files, not a complete repo file map.",
    claim_safety_note: "Shown from repo scan evidence surfaces. Not runtime proof or full file inventory.",
  }));

  const renderRays = allAccepted
    .filter(({ ray }) => starIds.has(String(ray.target_data_object_id || ray.to_data_object_id || "")))
    .map(({ adapterId, ray }) => {
      const sourceFileRef = repoPath(String(ray.source_file_ref || ray.from_file_ref || ""));
      const targetId = String(ray.target_data_object_id || ray.to_data_object_id);
      const sourceRayId = String(ray.ray_id || ray.source_reference_id);
      return {
        render_kind: "data_ray",
        ray_id: `repo-render:${adapterId}:ray:${hash(sourceRayId)}`,
        source_adapter_id: adapterId,
        source_ray_id: sourceRayId,
        from_file_id: fileId(sourceFileRef),
        from_file_ref: sourceFileRef,
        from_reference_id: ray.source_reference_id || ray.from_reference_id,
        to_data_object_id: targetId,
        to_qualified_name: ray.target_qualified_name || ray.to_qualified_name,
        bridge_id: ray.bridge_id || `repo-render:${adapterId}:bridge:${hash(sourceRayId)}`,
        bridge_kind: ray.bridge_kind,
        operation_kind: ray.operation_kind || (adapterId === "supabase-postgres" ? "read" : "unknown"),
        evidence_tier: ray.evidence_tier || "accepted_static_parse",
        // Generic, presence-gated passthrough of evidence grain. Adapters that set these (e.g.
        // the supabase app-call-site reader) carry the grain into the served render ray;
        // adapters that don't are byte-identical (fields simply absent). Not stack-specific.
        ...(ray.evidence_grain ? { evidence_grain: ray.evidence_grain } : {}),
        ...(ray.access_layer ? { access_layer: ray.access_layer } : {}),
        runtime_access_claimed: false,
        data_lineage_claimed: false,
        security_verdict_claimed: false,
        complete_graph_claimed: false,
        evidence_refs: ray.evidence_refs || [],
        claim_safety_note: "Accepted static code-to-DATA evidence from repo dispatch output. Not runtime lineage, safe-edit proof, or complete graph proof.",
        substrate_provenance: Array.isArray(ray.substrate_provenance) && ray.substrate_provenance.length > 0
          ? ray.substrate_provenance
          : [{ adapterId, sourceRayId, backingClassification: "repo_dispatch_accepted_data_ray" }],
      };
    });
  const referenceRowsByAdapter = new Map<string, Map<string, any>>([
    ["raw-sql", new Map(rawSqlReferences.map((row) => [String(row.reference_id || row.referenceId), row]))],
    ["supabase-postgres", new Map(supabaseReferences.map((row) => [String(row.reference_id || row.referenceId), row]))],
    ["prisma", new Map(prismaReferences.map((row) => [String(row.reference_id || row.referenceId), row]))],
    ["rust-sqlx", new Map(rustSqlxReferences.map((row) => [String(row.reference_id || row.referenceId), row]))],
    ["rust-diesel", new Map(rustDieselReferences.map((row) => [String(row.reference_id || row.referenceId), row]))],
    ["rust-seaorm", new Map(rustSeaormReferences.map((row) => [String(row.reference_id || row.referenceId), row]))],
    ["django-orm", new Map(djangoReferences.map((row) => [String(row.reference_id || row.referenceId), row]))],
    ["sqlalchemy", new Map(sqlalchemyReferences.map((row) => [String(row.reference_id || row.referenceId), row]))],
  ]);

  const languageSubstrateCandidates = [
    { name: "typescript", root: "../../language-substrate/typescript/merged/v1", absolute: path.join(targetRoot, "language-substrate/typescript/merged/v1") },
    { name: "python", root: "../../language-substrate/python/merged/v1", absolute: path.join(targetRoot, "language-substrate/python/merged/v1") },
    { name: "rust", root: "../../language-substrate/rust/merged/v1", absolute: path.join(targetRoot, "language-substrate/rust/merged/v1") },
  ];
  const languageSubstrate = languageSubstrateCandidates.find((candidate) => {
    const summaryPath = path.join(candidate.absolute, "language_substrate_summary.json");
    if (!fs.existsSync(summaryPath)) return false;
    const summary = readJson<any>(summaryPath, {});
    return !summary.blockedReason && summary.substrateEvidenceTier !== "blocked";
  });
  const languageSummary = languageSubstrate ? readJson<any>(path.join(languageSubstrate.absolute, "language_substrate_summary.json"), {}) : null;
  const substrateEvidenceTier = languageSummary?.substrateEvidenceTier === "scip_typescript"
    ? "scip_typescript"
    : languageSummary?.substrateEvidenceTier === "scip_python"
    ? "scip_python"
    : languageSummary?.substrateEvidenceTier === "scip_rust"
    ? "scip_rust"
    : languageSummary?.substrateEvidenceTier === "semantic_build_check"
    ? "semantic_build_check"
    : languageSummary?.substrateEvidenceTier === "lexical_only"
    ? "lexical_only"
    : languageSummary?.adapterIds?.some((id: string) => String(id).includes("python"))
    ? "ast"
    : "none";
  const languageSymbols = languageSubstrate ? readNdjson(path.join(languageSubstrate.absolute, "language_symbols.ndjson")) : [];

  function enclosingTsSymbol(sourceFilePath: string, sourceLocation: any): { symbol?: any; ambiguous: boolean; diagnostics: string[] } {
    if (!languageSubstrate || substrateEvidenceTier !== "scip_typescript") return { ambiguous: false, diagnostics: ["typescript_substrate_absent_or_not_scip"] };
    return pickEnclosingTsSymbol(languageSymbols, sourceFilePath, sourceLocation);
  }

  // Rust enclosing-symbol join: only against scip_rust semantic substrate. Local Rust
  // function/method symbols (definition ranges expanded to full bodies by deterministic brace
  // matching during projection) whose range contains the SQLx source span. Narrowest wins.
  function enclosingRustSymbol(sourceFilePath: string, sourceLocation: any): { symbol?: any; ambiguous: boolean; diagnostics: string[] } {
    if (!languageSubstrate || substrateEvidenceTier !== "scip_rust") return { ambiguous: false, diagnostics: ["rust_substrate_absent_or_not_scip"] };
    const candidates = languageSymbols
      .filter((symbol: any) => symbol.path === sourceFilePath)
      .filter((symbol: any) => ["function", "method", "associated_function"].includes(String(symbol.symbolKind || "")))
      .filter((symbol: any) => symbol.rangeProvenance === "scip_definition_plus_deterministic_source_brace_range")
      .filter((symbol: any) => locationContains(symbol.sourceLocation, sourceLocation));
    return pickNarrowest(candidates, "no_containing_rust_symbol");
  }

  function normalizeSourceLocation(location: any, sourceFilePath: string): any | undefined {
    if (!location || typeof location !== "object") return undefined;
    const startLine = Number(location.startLine);
    if (!Number.isFinite(startLine) || startLine <= 0) return undefined;
    const out: any = {
      filePath: repoPath(String(location.filePath || sourceFilePath)),
      startLine,
    };
    for (const key of ["startColumn", "endLine", "endColumn", "startOffset", "endOffset"]) {
      const value = Number(location[key]);
      if (Number.isFinite(value) && value >= 0) out[key] = value;
    }
    return out;
  }

  function sourceSpanForRay(ray: any): { sourceLocation?: any; sourceLocationStatus: SourceSpanStatus; evidenceRefs: string[]; referenceRow?: any } {
    const sourceFilePath = repoPath(String(ray.from_file_ref || ""));
    const direct = normalizeSourceLocation(ray.sourceLocation || ray.source_location, sourceFilePath);
    if (direct) return { sourceLocation: direct, sourceLocationStatus: "direct_on_ray", evidenceRefs: ray.evidence_refs || [] };
    const referenceId = String(ray.from_reference_id || "");
    const referenceRow = referenceRowsByAdapter.get(String(ray.source_adapter_id))?.get(referenceId);
    const resolved = normalizeSourceLocation(referenceRow?.sourceLocation || referenceRow?.source_location, sourceFilePath);
    if (resolved) return { sourceLocation: resolved, sourceLocationStatus: "resolved_from_reference_sidecar", evidenceRefs: referenceRow?.evidence_refs || [], referenceRow };
    if (sourceFilePath) return { sourceLocation: { filePath: sourceFilePath }, sourceLocationStatus: "file_only", evidenceRefs: referenceRow?.evidence_refs || [], referenceRow };
    return { sourceLocationStatus: "missing", evidenceRefs: referenceRow?.evidence_refs || [], referenceRow };
  }

  const dataRayCodeContexts = renderRays.map((ray) => {
    const span = sourceSpanForRay(ray);
    const hasSpan = Boolean(span.sourceLocation?.startLine);
    const hasFile = Boolean(span.sourceLocation?.filePath || ray.from_file_ref);
    const baseCodeContextLevel = hasSpan ? "file_span_only" : hasFile ? "file_only" : "unresolved";
    // Per-adapter enclosing-symbol join: supabase-postgres -> TypeScript SCIP symbols;
    // rust-sqlx -> Rust SCIP symbols. Each only fires against its own semantic substrate tier.
    const joinLang = ["supabase-postgres", "prisma"].includes(String(ray.source_adapter_id)) ? "typescript" : ["rust-sqlx", "rust-diesel", "rust-seaorm"].includes(String(ray.source_adapter_id)) ? "rust" : null;
    const join = joinLang && hasSpan
      ? (joinLang === "typescript"
        ? enclosingTsSymbol(repoPath(String(span.sourceLocation?.filePath || ray.from_file_ref || "")), span.sourceLocation)
        : enclosingRustSymbol(repoPath(String(span.sourceLocation?.filePath || ray.from_file_ref || "")), span.sourceLocation))
      : { ambiguous: false, diagnostics: joinLang ? ["source_span_missing"] : ["adapter_not_in_enclosing_symbol_scope"] };
    const joined = Boolean(join.symbol && !join.ambiguous);
    const joinSubstrateArtifact = joinLang === "rust"
      ? "language-substrate/rust/merged/v1/language_symbols.ndjson"
      : "language-substrate/typescript/merged/v1/language_symbols.ndjson";
    // Rust SQLx target evidence remains lexical SQL evidence; only the code-context join is
    // semantic. Explicit fields keep these distinct and never overload one another.
    const dataEvidenceSubstrateBacked = ray.substrateBacked === true; // SQLx lexical => false
    return {
      schemaVersion: "akasha.data_ray_code_context.v0",
      dataRayId: ray.ray_id,
      sourceAdapterId: ray.source_adapter_id,
      sourceReferenceId: ray.from_reference_id,
      sourceFilePath: repoPath(String(span.sourceLocation?.filePath || ray.from_file_ref || "")),
      sourceLocation: span.sourceLocation,
      sourceLocationStatus: span.sourceLocationStatus,
      sourceLocationEvidenceRefs: span.evidenceRefs,
      joinStrategy: joined ? "file_span_enclosing_symbol" : hasSpan ? "file_span" : hasFile ? "file_only" : "file_only",
      codeContextLevel: joined ? "enclosing_symbol" : baseCodeContextLevel,
      substrateBacked: joined,
      codeContextSubstrateBacked: joined,
      codeContextEvidenceTier: joined ? substrateEvidenceTier : null,
      dataEvidenceSubstrateBacked,
      substrateEvidenceTier,
      ...(joined ? {
        enclosingSymbolId: join.symbol.symbolId,
        enclosingSymbolKind: join.symbol.symbolKind,
        enclosingSymbolName: join.symbol.symbolName,
        enclosingSymbolRange: join.symbol.sourceLocation,
        enclosingSymbolFilePath: join.symbol.path,
        substrateArtifact: joinSubstrateArtifact,
        joinEvidenceRefs: [join.symbol.symbolId],
      } : {}),
      joinDiagnostics: join.diagnostics,
      caveats: [
        "Static source span context only.",
        "Not runtime proof.",
        "Not safe-edit proof.",
        "Not a complete dependency graph.",
        joinLang === "rust"
          ? "Rust ORM DATA target evidence is lexical/structural source (SQLx SQL literal, Diesel table! macro, or SeaORM DeriveEntityModel) matched to DATA inventory; it is NOT semantically backed by Rust symbols. scip_rust backs only the enclosing-symbol code context."
          : "DATA target evidence is from static parsing matched to DATA inventory.",
        joined
          ? `Enclosing symbol context is static ${joinLang === "rust" ? "Rust" : "TypeScript"} SCIP range containment only. No caller, callee, or call graph context is claimed.`
          : "No enclosing function, caller, or callee context is claimed in v0.",
        "Missing code context does not imply absence.",
      ],
      evidenceRefs: Array.from(new Set([...(ray.evidence_refs || []), ...span.evidenceRefs])),
      provenance: [{
        adapterId: "data-ray-code-context-v0",
        sourceArtifact: "render_data_rays.ndjson",
        referenceSidecar: span.referenceRow?.schema_version || null,
        caveat: "Code context sidecar resolves accepted render DATA rays to file/span context and, when statically proven, enclosing TypeScript or Rust SCIP symbol range containment. SQLx DATA target evidence remains lexical.",
      }],
    };
  });

  const codeContextCounts = {
    dataRayCodeContextCount: dataRayCodeContexts.length,
    fileSpanOnlyCount: dataRayCodeContexts.filter((row) => row.codeContextLevel === "file_span_only").length,
    fileOnlyCount: dataRayCodeContexts.filter((row) => row.codeContextLevel === "file_only").length,
    enclosingSymbolCount: dataRayCodeContexts.filter((row) => row.codeContextLevel === "enclosing_symbol").length,
    tsSupabaseEnclosingSymbolCount: dataRayCodeContexts.filter((row) => row.sourceAdapterId === "supabase-postgres" && row.codeContextLevel === "enclosing_symbol").length,
    tsPrismaEnclosingSymbolCount: dataRayCodeContexts.filter((row) => row.sourceAdapterId === "prisma" && row.codeContextLevel === "enclosing_symbol").length,
    rustSqlxEnclosingSymbolCount: dataRayCodeContexts.filter((row) => row.sourceAdapterId === "rust-sqlx" && row.codeContextLevel === "enclosing_symbol").length,
    codeContextSubstrateBackedCount: dataRayCodeContexts.filter((row) => row.codeContextSubstrateBacked === true).length,
    unresolvedJoinCount: dataRayCodeContexts.filter((row) => row.codeContextLevel === "unresolved").length,
    ambiguousJoinCount: dataRayCodeContexts.filter((row) => (row.joinDiagnostics || []).some((item: string) => item.startsWith("ambiguous_enclosing_symbol_tie"))).length,
    missingSpanCount: dataRayCodeContexts.filter((row) => row.sourceLocationStatus === "missing").length,
  };

  // ── Feed 0: indexed-file inventory, only when nothing else names a file ──
  const inventoryTiles = inventoryFiles.filter((file) => !fileRefs.has(file)).map((file, index) => ({
    render_kind: "file_tile" as const,
    file_id: fileId(file),
    repo_relative_path: file,
    label: path.basename(file),
    incoming_degree: 0,
    outgoing_degree: 0,
    importance_score: 0.25,
    layout: { q: tiles.length + index, r: (tiles.length + index) % 2 === 0 ? 0 : -1, x: tiles.length + index, y: (tiles.length + index) % 2 === 0 ? 0 : -1, z: 0, layout_role: "repo_file_inventory" },
    visual_role_hint: "repo_file_inventory" as const,
    inventory_only: false,
    evidence_refs: [`repo-file:${file}`],
    inclusion_reason: "Indexed source file; this scan produced no CALLS or DATA evidence." as const,
    partial_extraction_warning: "Topology only: indexed source files without call edges.",
    claim_safety_note: "Shown because the scan indexed this file. No call edge was proven; absence of edges does not mean unused.",
  }));
  tiles.push(...inventoryTiles);

  // ── Feed 1: aggregate symbol→symbol CALLS edges into file→file render edges ──
  const tileFileSet = new Set(tiles.map((t) => t.repo_relative_path));
  const callsOnlyFiles = new Set<string>();
  // Collect CALLS endpoint files that lack tiles
  for (const ce of callsEdgesRaw) {
    const callerFile = repoPath(String(ce.caller?.file || ""));
    const calleeFile = repoPath(String(ce.callee?.file || ""));
    if (callerFile && !tileFileSet.has(callerFile)) callsOnlyFiles.add(callerFile);
    if (calleeFile && !tileFileSet.has(calleeFile)) callsOnlyFiles.add(calleeFile);
  }
  for (const ca of callsAbstainsRaw) {
    const callerFile = repoPath(String(ca.caller?.file || ca.callSite?.file || ""));
    if (callerFile && !tileFileSet.has(callerFile)) callsOnlyFiles.add(callerFile);
  }
  // Mint tiles for CALLS-only files
  const callsMintedTiles = [...callsOnlyFiles]
    .filter((file) => !/(^|\/)(topology|agent-context-readiness)(\/|$)/.test(file))
    .sort()
    .map((file, index) => ({
      render_kind: "file_tile" as const,
      file_id: fileId(file),
      repo_relative_path: file,
      label: path.basename(file),
      incoming_degree: 0,
      outgoing_degree: 0,
      importance_score: 0.5,
      layout: { q: tiles.length + index, r: (tiles.length + index) % 2 === 0 ? 0 : -1, x: tiles.length + index, y: (tiles.length + index) % 2 === 0 ? 0 : -1, z: 0, layout_role: "calls_evidence_surface" },
      visual_role_hint: "calls_evidence_surface" as const,
      inventory_only: false,
      evidence_refs: [`repo-file:${file}`],
      inclusion_reason: "CALLS evidence surface" as const,
      partial_extraction_warning: "File tile set is limited to evidence-surface files, not a complete repo file map.",
      claim_safety_note: "Shown from CALLS evidence. Not runtime proof or full file inventory.",
    }));
  tiles.push(...callsMintedTiles);
  // Build file_id lookup for all tiles
  const tileByRef = new Map(tiles.map((t) => [t.repo_relative_path, t]));
  // Aggregate CALLS edges by file→file pair
  const callsAggKey = (fromRef: string, toRef: string) => `${fromRef}\0${toRef}`;
  const callsAgg = new Map<string, { fromRef: string; toRef: string; count: number; symbolPairs: Set<string>; tiers: Record<string, number>; samples: Array<{ callerName: string; calleeName: string; tier: string }> }>();
  for (const ce of callsEdgesRaw) {
    const callerFile = repoPath(String(ce.caller?.file || ""));
    const calleeFile = repoPath(String(ce.callee?.file || ""));
    if (!callerFile || !calleeFile) continue;
    const key = callsAggKey(callerFile, calleeFile);
    let agg = callsAgg.get(key);
    if (!agg) {
      agg = { fromRef: callerFile, toRef: calleeFile, count: 0, symbolPairs: new Set(), tiers: {}, samples: [] };
      callsAgg.set(key, agg);
    }
    const callCount = typeof ce.callCount === "number" ? ce.callCount : 1;
    agg.count += callCount;
    const pairKey = `${ce.caller?.symbolId || ce.caller?.name}\0${ce.callee?.symbolId || ce.callee?.name}`;
    agg.symbolPairs.add(pairKey);
    const tier = String(ce.tier || "unknown");
    agg.tiers[tier] = (agg.tiers[tier] || 0) + callCount;
    if (agg.samples.length < 5) {
      agg.samples.push({ callerName: String(ce.caller?.name || ""), calleeName: String(ce.callee?.name || ""), tier });
    }
  }
  // Determine dominant_tier per aggregate (largest count, tie-break by least precise)
  const TIER_PRECISION_ORDER = ["unknown", "blocked", "absent", "lexical_only", "rust_lexical", "ast", "python_ast", "typescript_syntax", "rust_semantic_partial", "scip_rust", "rust_semantic_scip", "scip_python", "scip_typescript"];
  function dominantTier(tiers: Record<string, number>): string {
    const entries = Object.entries(tiers);
    if (entries.length === 0) return "unknown";
    entries.sort((a, b) => b[1] - a[1] || TIER_PRECISION_ORDER.indexOf(a[0]) - TIER_PRECISION_ORDER.indexOf(b[0]));
    return entries[0]![0];
  }
  const renderCallsEdges = [...callsAgg.values()].map((agg) => {
    const fromTile = tileByRef.get(agg.fromRef);
    const toTile = tileByRef.get(agg.toRef);
    if (!fromTile || !toTile) return null;
    return {
      render_kind: "calls_edge" as const,
      edge_id: `repo-render:calls:${hash(agg.fromRef + "\0" + agg.toRef)}`,
      from_file_id: fromTile.file_id,
      to_file_id: toTile.file_id,
      from_file_ref: agg.fromRef,
      to_file_ref: agg.toRef,
      call_count: agg.count,
      symbol_pair_count: agg.symbolPairs.size,
      tiers: agg.tiers,
      dominant_tier: dominantTier(agg.tiers),
      sample_symbol_pairs: agg.samples.slice(0, 5),
      runtime_access_claimed: false,
      canPresentAsCompleteGraph: false,
      claim_safety_note: "Aggregated CALLS evidence from substrate call graph. Not runtime proof. Static evidence only.",
    };
  }).filter(Boolean);

  // File degree is the number of distinct counterpart files in proven CALLS rows.
  // This is deliberately not call_count-weighted degree: repeated call sites between the
  // same pair are evidence strength on the edge, not additional graph neighbors. Self-file
  // CALLS rows are excluded because a file is not its own counterpart.
  const incomingCounterparts = new Map<string, Set<string>>();
  const outgoingCounterparts = new Map<string, Set<string>>();
  for (const edge of renderCallsEdges) {
    if (!edge || edge.from_file_id === edge.to_file_id) continue;
    const incoming = incomingCounterparts.get(edge.to_file_id) ?? new Set<string>();
    incoming.add(edge.from_file_id);
    incomingCounterparts.set(edge.to_file_id, incoming);
    const outgoing = outgoingCounterparts.get(edge.from_file_id) ?? new Set<string>();
    outgoing.add(edge.to_file_id);
    outgoingCounterparts.set(edge.from_file_id, outgoing);
  }
  for (const tile of tiles) {
    tile.incoming_degree = incomingCounterparts.get(tile.file_id)?.size ?? 0;
    tile.outgoing_degree = outgoingCounterparts.get(tile.file_id)?.size ?? 0;
  }

  // ── Feed 3: Abstention aggregates — per-file per-family from calls_abstains ──
  const abstentionAgg = new Map<string, { fileRef: string; family: string; count: number; reasons: Record<string, number>; samples: Array<{ line: number; calleeText: string; reason: string }> }>();
  for (const ca of callsAbstainsRaw) {
    const callerFile = repoPath(String(ca.caller?.file || ca.callSite?.file || ""));
    if (!callerFile) continue;
    const reason = String(ca.reason || "unknown_reference_role");
    const family = familyForReason(reason);
    const key = `${callerFile}\0${family}`;
    let agg = abstentionAgg.get(key);
    if (!agg) {
      agg = { fileRef: callerFile, family, count: 0, reasons: {}, samples: [] };
      abstentionAgg.set(key, agg);
    }
    agg.count++;
    agg.reasons[reason] = (agg.reasons[reason] || 0) + 1;
    if (agg.samples.length < 3) {
      agg.samples.push({ line: ca.callSite?.startLine || 0, calleeText: String(ca.calleeText || ""), reason });
    }
  }
  const renderAbstentions = [...abstentionAgg.values()].map((agg) => {
    const tile = tileByRef.get(agg.fileRef);
    return {
      fileId: tile ? tile.file_id : fileId(agg.fileRef),
      fileRef: agg.fileRef,
      family: agg.family,
      count: agg.count,
      reasons: agg.reasons,
      sample_sites: agg.samples,
      disposition: "abstained" as const,
      claim_safety_note: "Aggregated CALLS abstention. Absence of a proven edge does not imply unused or safe to delete.",
    };
  });
  // ── Feed 3: Coverage ledger — always partial, never complete ──
  const familyTotals: Record<string, number> = {};
  for (const fam of CALLS_ABSTAIN_FAMILY_ORDER) familyTotals[fam] = 0;
  for (const agg of renderAbstentions) familyTotals[agg.family] = (familyTotals[agg.family] || 0) + agg.count;
  const coverageLedger = {
    sufficiency_status: "partial" as const,
    unmodeled: [
      ...Object.entries(familyTotals).filter(([, v]) => v > 0).map(([family, total]) => ({
        category: `calls_abstain_family:${family}`,
        count: total,
        note: `${total} CALLS abstentions in family ${family}`,
      })),
      { category: "runtime_behavior", count: null, note: "Runtime behavior is not modeled by static analysis." },
      { category: "dynamic_dispatch_targets", count: null, note: "Dynamic dispatch targets cannot be statically resolved." },
    ],
  };

  // ── Feed 4: stack_tiers from merged substrate summaries ──
  const stackTierCandidates = [
    { stack: "typescript", dir: path.join(targetRoot, "language-substrate/typescript/merged/v1") },
    { stack: "python", dir: path.join(targetRoot, "language-substrate/python/merged/v1") },
    { stack: "rust", dir: path.join(targetRoot, "language-substrate/rust/merged/v1") },
  ];
  const stackTiers: Record<string, { tier: string; precisionClass: string }> = {};
  for (const { stack, dir } of stackTierCandidates) {
    const summaryPath = path.join(dir, "merged_substrate_summary.json");
    if (!fs.existsSync(summaryPath)) continue;
    const mss = readJson<any>(summaryPath, null);
    if (!mss) continue;
    // Sentinel fallback: semantic ?? syntax; absent/blocked/unknown sentinels fall through.
    const TIER_SENTINELS = new Set(["absent", "blocked", "unknown", ""]);
    const semantic = String(mss.semanticEvidenceTier ?? "");
    const syntax = String(mss.syntaxEvidenceTier ?? "");
    const substrate = String(mss.substrateEvidenceTier ?? "");
    const tier = (!TIER_SENTINELS.has(semantic) ? semantic : !TIER_SENTINELS.has(syntax) ? syntax : !TIER_SENTINELS.has(substrate) ? substrate : "unknown");
    stackTiers[stack] = { tier, precisionClass: precisionClassForTier(tier) };
  }

  const summary = {
    source_kind: "live_scan" as const,
    ...(Object.keys(stackTiers).length > 0 ? { stack_tiers: stackTiers } : {}),
    file_tile_count: tiles.length,
    module_edge_count: 0,
    data_star_count: stars.length,
    data_attribute_count: renderAttributes.length,
    db_internal_function_count: 0,
    data_ray_count: renderRays.length,
    raw_sql_data_ray_count: rawSqlRays.length,
    supabase_data_ray_count: supabaseRays.length,
    prisma_data_ray_count: prismaRays.length,
    rust_sqlx_data_ray_count: rustSqlxRays.length,
    django_data_ray_count: djangoRays.length,
    sqlalchemy_data_ray_count: sqlalchemyRays.length,
    calls: callsAvailable
      ? { available: true, source: "calls/v1/calls_summary.json" }
      : { available: false, source: "calls/v1/calls_summary.json", reason: fs.existsSync(callsSummaryPath) ? "calls_artifacts_incomplete" : "calls_summary_missing" },
    calls_edge_count: callsAvailable ? renderCallsEdges.length : null,
    calls_abstain_count: callsAvailable ? callsAbstainsRaw.length : null,
    calls_only_file_count: callsMintedTiles.length,
    inventory_file_count: inventoryTiles.length,
    ...codeContextCounts,
    unknown_count: manifest.unknownCount || 0,
    unsupported_surface_count: manifest.unsupportedSurfaceCount || 0,
    skipped_adapter_count: orchestrationReport.dispatchSkippedCount || 0,
    fixture_bound_adapter_count: orchestrationReport.fixtureBoundAdapterCount || 0,
    requiredBanner: AK_REQUIRED_BANNER,
    canPresentAsCompleteGraph: false,
    // The scan's expectation checks travel with the counts, so the UI reads both from one place.
    expectations: scanExpectationsForSummary(targetRoot),
    caveats: CAVEATS,
    forbiddenClaimsNotMade: FORBIDDEN,
  };
  const buildManifest = {
    schemaVersion: "akasha.build_manifest.v0",
    target: {
      targetId: manifest.repo?.safeRepoSlug || "repo-scan-target",
      displayName: `Repo scan render pack: ${manifest.repo?.safeRepoSlug || "repo"}`,
      repositoryKind: "repo_scan",
      sourcePolicy: "repo_scan_evidence_surface_only",
      repo: manifest.repo || {},
    },
    adapter: {
      adapterId: "repo-render-pack-merge",
      producerKind: "repo_scan_merge_layer",
      rendererFrameworkAgnostic: true,
    },
    claimSemantics: {
      requiredBanner: AK_REQUIRED_BANNER,
      canPresentAsCompleteGraph: false,
      staticEvidenceOnly: true,
      notRuntimeLineage: true,
      notSafeEditGraph: true,
      notSecurityVerdict: true,
    },
    sourceArtifacts: {
      repoScanManifest: "../../repo-scan-manifest.v0.json",
      dataInventory: "../../data-inventory/akasha-data-objects.json",
      rawSqlDispatch: "../../adapter-outputs/raw-sql/repo_raw_sql_data_rays.ndjson",
      supabaseDispatch: "../../adapter-outputs/supabase-postgres/repo_supabase_data_rays.ndjson",
      prismaDispatch: "../../adapter-outputs/prisma/repo_prisma_data_rays.ndjson",
      rustSqlxDispatch: "../../adapter-outputs/rust-sqlx/repo_rust_sqlx_data_rays.ndjson",
      djangoDispatch: "../../adapter-outputs/django-orm/repo_django_data_rays.ndjson",
      sqlalchemyDispatch: "../../adapter-outputs/sqlalchemy/repo_sqlalchemy_data_rays.ndjson",
      dataRayCodeContexts: "data_ray_code_contexts.ndjson",
    },
    ...(languageSubstrate ? {
      languageSubstrate: {
        language: languageSubstrate.name,
        root: languageSubstrate.root,
        files: "language_files.ndjson",
        imports: "language_imports.ndjson",
        symbols: "language_symbols.ndjson",
        references: "language_references.ndjson",
        calls: "language_calls.ndjson",
        assignments: "language_assignments.ndjson",
        unknowns: "language_unknowns.ndjson",
        summary: "language_substrate_summary.json",
      },
    } : {}),
    includedFiles: [
      { path: "render_file_tiles.ndjson", inclusionReason: "Required render row family.", evidenceRef: "repo-render-pack-merge:file_tiles" },
      { path: "render_data_stars.ndjson", inclusionReason: "DATA stars from discovered DATA inventory.", evidenceRef: "repo-render-pack-merge:data_stars" },
      { path: "render_data_rays.ndjson", inclusionReason: "Accepted DATA rays from repo dispatch outputs.", evidenceRef: "repo-render-pack-merge:data_rays" },
      { path: "data_ray_code_contexts.ndjson", inclusionReason: "File/span and proven enclosing-symbol context sidecar for accepted DATA rays.", evidenceRef: "data-ray-code-context-v0:sidecar" },
      { path: "render_calls_edges.ndjson", inclusionReason: "Aggregated file→file CALLS edges from calls/v1.", evidenceRef: "repo-render-pack-merge:calls_edges" },
    ],
    limitations: [
      "File tiles are evidence-surface files only, not full repo inventory.",
      "Module edges are not produced by repo render-pack merge v0.",
      "DATA attributes are nested metadata from static schema evidence when discovered.",
      "DATA ray code context may include file/span context and proven enclosing TypeScript symbol range containment; no caller, callee, or call graph context is claimed.",
      ...CAVEATS,
    ],
    facets: {
      dataRayCodeContexts: "data_ray_code_contexts.ndjson",
      callsAbstentions: "render_calls_abstentions.json",
      coverageLedger: "render_coverage_ledger.json",
    },
    renderRows: {
      canonicalRenderPack: "repo_scan_canonical_render_pack.v1.json",
      fileTiles: "render_file_tiles.ndjson",
      moduleEdges: "render_module_edges.ndjson",
      dataObjects: "render_data_stars.ndjson",
      dataAttributes: "render_data_attributes.ndjson",
      dbInternalFunctions: "render_db_internal_functions.ndjson",
      dataRays: "render_data_rays.ndjson",
      coverageOverlay: "render_coverage_overlay.json",
      summary: "render_pack_summary.json",
      callsEdges: "render_calls_edges.ndjson",
    },
    countsExpected: {
      fileTiles: tiles.length,
      moduleEdges: 0,
      dataObjects: stars.length,
      dataAttributes: renderAttributes.length,
      dbInternalFunctions: 0,
      acceptedDataRays: renderRays.length,
      dataRayCodeContexts: dataRayCodeContexts.length,
      callsEdges: renderCallsEdges.length,
      callsAbstentions: renderAbstentions.length,
    },
    // A render pack is a pure projection of a frozen scan root. Recompiling the same root must
    // produce byte-identical output, so use the source capture stamp rather than wall-clock time.
    producedAt: String(readJson<any>(path.join(targetRoot, "akasha-repo-source.v0.json"), {}).capturedAt ?? manifest.capturedAt ?? "1970-01-01T00:00:00.000Z"),
  };
  const coverage = {
    schemaVersion: "akasha.repo_render_coverage_overlay.v0",
    source_policy: "repo_scan_evidence_surface_only",
    repo: manifest.repo || {},
    counts: summary,
    // Dark-star semantics: a dim/unlit DATA star means "no accepted bridge evidence under
    // partial coverage" — NOT "unused" or "safe to delete". Required by the globe viewer's
    // render-pack contract (validateRenderPack) and emitted by every other render-pack
    // generator (fixture adapters + the operator-local target); the repo render-pack path was the lone omission.
    dark_star_meaning: AK_DARK_STAR_MEANING,
    limitations: buildManifest.limitations,
    forbiddenClaimsNotMade: FORBIDDEN,
    canPresentAsCompleteGraph: false,
  };
  writeNdjson(path.join(renderRoot, "render_file_tiles.ndjson"), tiles);
  writeNdjson(path.join(renderRoot, "render_module_edges.ndjson"), []);
  writeNdjson(path.join(renderRoot, "render_data_stars.ndjson"), stars);
  writeNdjson(path.join(renderRoot, "render_data_attributes.ndjson"), renderAttributes);
  writeNdjson(path.join(renderRoot, "render_db_internal_functions.ndjson"), []);
  writeNdjson(path.join(renderRoot, "render_data_rays.ndjson"), renderRays);
  writeNdjson(path.join(renderRoot, "data_ray_code_contexts.ndjson"), dataRayCodeContexts);
  writeNdjson(path.join(renderRoot, "render_calls_edges.ndjson"), renderCallsEdges);
  writeJson(path.join(renderRoot, "render_calls_abstentions.json"), renderAbstentions);
  writeJson(path.join(renderRoot, "render_coverage_ledger.json"), coverageLedger);
  writeJson(path.join(renderRoot, "render_coverage_overlay.json"), coverage);
  writeJson(path.join(renderRoot, "render_pack_summary.json"), summary);
  writeJson(path.join(renderRoot, "repo_scan_canonical_render_pack.v1.json"), {
    schemaVersion: "akasha.render_pack.v1",
    requiredBanner: AK_REQUIRED_BANNER,
    canPresentAsCompleteGraph: false,
    renderRows: buildManifest.renderRows,
    forbiddenClaims: FORBIDDEN,
  });
  writeJson(path.join(renderRoot, "akasha-build-manifest.v0.json"), buildManifest);
  // Understanding layer: cards and the lookup graph, written beside the pack so every surface reads one copy.
  writeUnderstanding(targetRoot, String(manifest.repo?.safeRepoSlug || path.basename(String(manifest.repo?.workingTreePath || targetRoot))), manifest.repo?.workingTreePath ? String(manifest.repo.workingTreePath) : null);
  return {
    produced: true,
    renderRoot,
    validationTarget: renderRoot.replace(/\\/g, "/"),
    counts: {
      fileTiles: tiles.length,
      moduleEdges: 0,
      dataStars: stars.length,
      dataAttributes: renderAttributes.length,
      dbInternalFunctions: 0,
      dataRays: renderRays.length,
      rawSqlRays: rawSqlRays.length,
      supabaseRays: supabaseRays.length,
      prismaRays: prismaRays.length,
      rustSqlxRays: rustSqlxRays.length,
      djangoRays: djangoRays.length,
      sqlalchemyRays: sqlalchemyRays.length,
      callsEdges: renderCallsEdges.length,
      callsSymbolEdges: callsEdgesRaw.length,
      callsAbstentions: renderAbstentions.length,
      callsAbstainedSites: callsAbstainsRaw.length,
    },
    renderableEvidenceReason,
  };
}
