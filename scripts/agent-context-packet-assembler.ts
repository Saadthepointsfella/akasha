import fs from "node:fs";
import path from "node:path";
import { getClassRecord, computeInstanceCeiling, type GapClass } from "./lib/gap-capability-registry-v0";

// Cell 2 — capability envelope for a packet unknown/gap item. Maps the assembler's blind-spot category to a
// registry class so the gap ALWAYS renders its ceiling + blocked_by (do-not-imply-absence): a NOT_PROPOSABLE
// or blocked gap is kept AND labeled, never compressed into "no gap". Registry-sourced (no hardcoded copy).
const UNKNOWN_KIND_CLASS: Readonly<Record<string, GapClass>> = {
  "dark DATA objects": "dark_star_unused",
  "unknown function privilege context": "rpc_to_table",
  "dynamic references skipped": "dynamic_call",
};
export function capabilityEnvelopeForUnknownKind(kind: string): { proposable: boolean; ceiling: string; writer_tool: string | null; blocked_by: string | null } {
  const cls: GapClass = UNKNOWN_KIND_CLASS[String(kind)] ?? "code_context_gap"; // default: shown-for-context, NOT_PROPOSABLE
  const rec = getClassRecord(cls);
  return { proposable: rec.writer_tool !== null, ceiling: computeInstanceCeiling(cls), writer_tool: rec.writer_tool, blocked_by: rec.blocked_by };
}
export function withCapabilityEnvelope<T extends { kind?: string }>(item: T): T & { capability: ReturnType<typeof capabilityEnvelopeForUnknownKind> } {
  return { ...item, capability: capabilityEnvelopeForUnknownKind(String(item.kind ?? "")) };
}

const ROOT = process.cwd();
export const BUILD_MANIFEST_FILENAME = "akasha-build-manifest.v0.json";

export type AgentContextAssemblerOptions = {
  target?: string;
  manifest?: string;
};

type SourceArtifacts = {
  fileTiles: string;
  moduleEdges: string;
  dataStars: string;
  dataAttributes: string;
  dbInternalFunctions?: string | undefined;
  dataRays: string;
  summary: string;
  coverage: string;
  credential?: string | undefined;
  control?: string | undefined;
  functionPrivilege?: string | undefined;
  reviewCandidates?: string | undefined;
  clientProvenance?: string | undefined;
  acceptedRayProvenance?: string | undefined;
  controlScalability?: string | undefined;
  dataRayCodeContexts?: string | undefined;
  languageSubstrate?: {
    files?: string;
    imports?: string;
    symbols?: string;
    references?: string;
    calls?: string;
    assignments?: string;
    unknowns?: string;
    summary?: string;
  } | undefined;
};

const BASE_CAVEATS = [
  "Static evidence only.",
  "Not runtime proof.",
  "Not safe-edit proof.",
  "Not a complete dependency graph.",
  "Unknown means not determined from available accepted artifacts.",
];

const FORBIDDEN_CLAIMS = [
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
];

type JsonMap = Record<string, any>;

function toRepoPath(fullPath: string): string {
  return path.relative(ROOT, fullPath).replace(/\\/g, "/");
}

function normalizeRepoInput(input: string): string {
  return input.replace(/\\/g, "/").replace(/^\/+/, "");
}

function resolveRepoPath(input: string): string {
  return path.isAbsolute(input) ? input : path.join(ROOT, normalizeRepoInput(input));
}

function resolveManifestPath(manifestPath: string, ref: string | undefined): string | undefined {
  if (!ref) return undefined;
  if (path.isAbsolute(ref)) return ref;
  const normalized = normalizeRepoInput(ref);
  const repoRelativeFull = path.join(ROOT, normalized);
  if (fs.existsSync(repoRelativeFull)) return repoRelativeFull;
  return path.join(path.dirname(manifestPath), ref);
}

function requiredManifestPath(manifestPath: string, label: string, ref: string | undefined): string {
  const resolved = resolveManifestPath(manifestPath, ref);
  if (!resolved) throw new Error(`Manifest missing required artifact path: ${label}`);
  if (!fs.existsSync(resolved)) throw new Error(`Required artifact missing for ${label}: ${toRepoPath(resolved)}`);
  return resolved;
}

function optionalManifestPath(manifestPath: string, ref: string | undefined): string | undefined {
  const resolved = resolveManifestPath(manifestPath, ref);
  return resolved && fs.existsSync(resolved) ? resolved : undefined;
}

function resolveLanguageSubstrateRoot(manifestPath: string, rootRef: string | undefined): string | undefined {
  if (!rootRef) return undefined;
  if (path.isAbsolute(rootRef)) return rootRef;
  const manifestDir = path.dirname(manifestPath);
  const direct = path.join(manifestDir, rootRef);
  if (fs.existsSync(direct)) return direct;
  return path.join(path.dirname(manifestDir), rootRef);
}

function optionalLanguagePath(root: string | undefined, ref: string | undefined): string | undefined {
  if (!root || !ref) return undefined;
  const resolved = path.isAbsolute(ref) ? ref : path.join(root, ref);
  return fs.existsSync(resolved) ? resolved : undefined;
}

function readJsonPath(fullPath: string): any {
  return JSON.parse(fs.readFileSync(fullPath, "utf8"));
}

function readJsonOptional(fullPath: string | undefined, fallback: any): any {
  return fullPath ? readJsonPath(fullPath) : fallback;
}

// Read in chunks, never as one string: a substrate file can pass V8's string limit (~512 MiB; documenso's
// TypeScript references reach 600 MB once its Prisma client is generated), and one readFileSync then throws
// ERR_STRING_TOO_LONG, which stopped target validation and context packets for any repo that large.
export function readNdjsonPath(fullPath: string, chunkBytes = 8 << 20): any[] {
  const rows: any[] = [];
  const fd = fs.openSync(fullPath, "r");
  const buf = Buffer.allocUnsafe(chunkBytes);
  let carry = Buffer.alloc(0);
  const take = (line: Buffer) => { const text = line.toString("utf8"); if (text.trim().length > 0) rows.push(JSON.parse(text)); };
  try {
    for (let n; (n = fs.readSync(fd, buf, 0, chunkBytes, null)) > 0;) {
      const chunk = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
      let start = 0;
      for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, start)) { take(chunk.subarray(start, i)); start = i + 1; }
      carry = Buffer.from(chunk.subarray(start));
    }
    if (carry.length) take(carry);
  } finally { fs.closeSync(fd); }
  return rows;
}

function emptyCredentialFacet(): any {
  return {
    credentialEvidence: [],
    dataRaySummaries: {},
    dataObjectSummaries: {},
    fileSummaries: {},
    counts: {
      dataRaysNormalClient: 0,
      dataRaysPrivilegedClient: 0,
      dataRaysUnknownClient: 0,
      dataRaysMixedClient: 0,
    },
    unknowns: {},
  };
}

function emptyControlFacet(): any {
  return {
    evidenceRows: [],
    targetSummaries: { files: {}, dataObjects: {}, dataRays: {} },
    counts: {
      dataRaysWithOperationCoverageFound: 0,
      dataRaysWithOperationCoverageUnknown: 0,
      dataRaysWithOperationCoverageNotFound: 0,
      objectsSkippedFromNotFoundBecauseCoveragePartial: 0,
    },
    unknownVsNotFound: {},
  };
}

function emptyFunctionPrivilegeFacet(): any {
  return {
    evidenceRows: [],
    targetSummaries: { files: {}, dataObjects: {}, dataRays: {}, functions: {} },
    counts: {
      rpcRaysToOwnerContextFunctions: 0,
      rpcRaysToUnknownContextFunctions: 0,
      functionsWithUnknownContext: 0,
    },
    unknowns: {},
  };
}

function emptyReviewFacet(): any {
  return {
    reviewCandidates: [],
    targetSummaries: { files: {}, dataObjects: {}, dataRays: {} },
    counts: {
      reviewCandidates: 0,
      criticalReviewCandidates: 0,
      strongReviewCandidates: 0,
      reviewSeverityCandidates: 0,
    },
  };
}

function emptyClientProvenanceFacet(): any {
  return {
    provenanceRows: [],
    counts: {},
    secretHandling: { secretValuesCaptured: false, literalValuesPersisted: false, jwtPayloadsPersisted: false },
  };
}

function emptyAcceptedRayProvenanceFacet(): any {
  return {
    provenanceRows: [],
    counts: {
      acceptedDataRays: 0,
      scipBacked: 0,
      legacyUnbacked: 0,
      scipMissing: 0,
      scipUnresolved: 0,
      scipNotApplicableFixture: 0,
      falseScipBackedClaims: 0,
    },
  };
}

function emptyLanguageSubstrate(): any {
  return {
    present: false,
    paths: {},
    files: [],
    imports: [],
    symbols: [],
    references: [],
    calls: [],
    assignments: [],
    unknowns: [],
    summary: {
      schemaVersion: "akasha.language_substrate_summary.v0",
      targetId: "unknown",
      adapterIds: [],
      languages: [],
      counts: { files: 0, imports: 0, symbols: 0, references: 0, calls: 0, assignments: 0, unknowns: 0 },
      resolutionCounts: { resolved: 0, unresolved: 0, ambiguous: 0, external: 0, unknown: 0 },
      caveats: ["Language substrate absent for this target."],
      canPresentAsCompleteGraph: false,
    },
  };
}

export function parseTargetArgs(args = process.argv.slice(2)): AgentContextAssemblerOptions {
  const out: AgentContextAssemblerOptions = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--target") out.target = args[++i];
    else if (args[i] === "--manifest") out.manifest = args[++i];
  }
  return out;
}

export function resolveBuildManifestPath(options: AgentContextAssemblerOptions = {}): string {
  if (options.target && options.manifest) throw new Error("Provide either --target or --manifest, not both.");
  if (options.manifest) return resolveRepoPath(options.manifest);
  // No built-in default target: the render pack to read is always named (the scan passes its own).
  if (!options.target) throw new Error("Provide --target <render-pack dir> or --manifest <build manifest path>.");
  return path.join(resolveRepoPath(options.target), BUILD_MANIFEST_FILENAME);
}

export function loadBuildManifest(options: AgentContextAssemblerOptions = {}): any {
  const manifestPath = resolveBuildManifestPath(options);
  if (!fs.existsSync(manifestPath)) throw new Error(`Akasha build manifest not found: ${toRepoPath(manifestPath)}`);
  const manifest = readJsonPath(manifestPath);
  return { manifestPath, manifest };
}

function sourceArtifactsFromManifest(manifestPath: string, manifest: any): { artifacts: SourceArtifacts; absolute: Record<string, string | undefined> } {
  const rows = manifest.renderRows || {};
  const facets = manifest.facets || {};
  const evidenceProvenance = manifest.evidenceProvenance || {};
  const language = manifest.languageSubstrate || {};
  const languageRoot = resolveLanguageSubstrateRoot(manifestPath, language.root);
  const absolute: Record<string, string | undefined> = {
    fileTiles: requiredManifestPath(manifestPath, "renderRows.fileTiles", rows.fileTiles),
    moduleEdges: requiredManifestPath(manifestPath, "renderRows.moduleEdges", rows.moduleEdges),
    dataStars: requiredManifestPath(manifestPath, "renderRows.dataObjects", rows.dataObjects),
    dataAttributes: requiredManifestPath(manifestPath, "renderRows.dataAttributes", rows.dataAttributes || "render_data_attributes.ndjson"),
    dbInternalFunctions: optionalManifestPath(manifestPath, rows.dbInternalFunctions),
    dataRays: requiredManifestPath(manifestPath, "renderRows.dataRays", rows.dataRays),
    summary: requiredManifestPath(manifestPath, "renderRows.summary", rows.summary),
    coverage: requiredManifestPath(manifestPath, "renderRows.coverageOverlay", rows.coverageOverlay),
    credential: optionalManifestPath(manifestPath, facets.credentialPrivilege),
    control: optionalManifestPath(manifestPath, facets.controlCoverage),
    functionPrivilege: optionalManifestPath(manifestPath, facets.functionPrivilegeContext),
    reviewCandidates: optionalManifestPath(manifestPath, facets.reviewCandidates),
    clientProvenance: optionalManifestPath(manifestPath, facets.dataRayClientProvenance),
    acceptedRayProvenance: optionalManifestPath(manifestPath, evidenceProvenance.acceptedDataRayProvenance),
    controlScalability: optionalManifestPath(manifestPath, facets.controlScalability),
    dataRayCodeContexts: optionalManifestPath(manifestPath, facets.dataRayCodeContexts || manifest.sourceArtifacts?.dataRayCodeContexts),
    languageFiles: optionalLanguagePath(languageRoot, language.files),
    languageImports: optionalLanguagePath(languageRoot, language.imports),
    languageSymbols: optionalLanguagePath(languageRoot, language.symbols),
    languageReferences: optionalLanguagePath(languageRoot, language.references),
    languageCalls: optionalLanguagePath(languageRoot, language.calls),
    languageAssignments: optionalLanguagePath(languageRoot, language.assignments),
    languageUnknowns: optionalLanguagePath(languageRoot, language.unknowns),
    languageSummary: optionalLanguagePath(languageRoot, language.summary),
  };
  const artifacts: SourceArtifacts = {
    fileTiles: toRepoPath(absolute.fileTiles!),
    moduleEdges: toRepoPath(absolute.moduleEdges!),
    dataStars: toRepoPath(absolute.dataStars!),
    dataAttributes: toRepoPath(absolute.dataAttributes!),
    dbInternalFunctions: absolute.dbInternalFunctions ? toRepoPath(absolute.dbInternalFunctions) : undefined,
    dataRays: toRepoPath(absolute.dataRays!),
    summary: toRepoPath(absolute.summary!),
    coverage: toRepoPath(absolute.coverage!),
    credential: absolute.credential ? toRepoPath(absolute.credential) : undefined,
    control: absolute.control ? toRepoPath(absolute.control) : undefined,
    functionPrivilege: absolute.functionPrivilege ? toRepoPath(absolute.functionPrivilege) : undefined,
    reviewCandidates: absolute.reviewCandidates ? toRepoPath(absolute.reviewCandidates) : undefined,
    clientProvenance: absolute.clientProvenance ? toRepoPath(absolute.clientProvenance) : undefined,
    acceptedRayProvenance: absolute.acceptedRayProvenance ? toRepoPath(absolute.acceptedRayProvenance) : undefined,
    controlScalability: absolute.controlScalability ? toRepoPath(absolute.controlScalability) : undefined,
    dataRayCodeContexts: absolute.dataRayCodeContexts ? toRepoPath(absolute.dataRayCodeContexts) : undefined,
    languageSubstrate: languageRoot
      ? {
          files: absolute.languageFiles ? toRepoPath(absolute.languageFiles) : undefined,
          imports: absolute.languageImports ? toRepoPath(absolute.languageImports) : undefined,
          symbols: absolute.languageSymbols ? toRepoPath(absolute.languageSymbols) : undefined,
          references: absolute.languageReferences ? toRepoPath(absolute.languageReferences) : undefined,
          calls: absolute.languageCalls ? toRepoPath(absolute.languageCalls) : undefined,
          assignments: absolute.languageAssignments ? toRepoPath(absolute.languageAssignments) : undefined,
          unknowns: absolute.languageUnknowns ? toRepoPath(absolute.languageUnknowns) : undefined,
          summary: absolute.languageSummary ? toRepoPath(absolute.languageSummary) : undefined,
        }
      : undefined,
  };
  return { artifacts, absolute };
}

function sourceList(...items: Array<string | undefined>): string[] {
  return items.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function indexBy(rows: any[], field: string): Map<string, any> {
  const map = new Map<string, any>();
  for (const row of rows) {
    const value = row[field];
    if (typeof value === "string") map.set(value, row);
  }
  return map;
}

function addToMulti(map: Map<string, any[]>, key: string | undefined, value: any): void {
  if (!key) return;
  const existing = map.get(key);
  if (existing) existing.push(value);
  else map.set(key, [value]);
}

function severityRank(severity: string | undefined): number {
  if (severity === "critical_review") return 4;
  if (severity === "strong_review") return 3;
  if (severity === "review") return 2;
  if (severity === "info") return 1;
  return 0;
}

function highestSeverity(candidates: any[]): string | undefined {
  let current: string | undefined;
  for (const candidate of candidates) {
    if (severityRank(candidate.severity) > severityRank(current)) current = candidate.severity;
  }
  return current;
}

function inferOperation(ray: any, controlSummary: any): string {
  if (controlSummary?.operation) return controlSummary.operation;
  const kind = String(ray?.bridge_kind || "");
  if (kind.includes("reads")) return "read";
  if (kind.includes("creates") || kind.includes("inserts")) return "create";
  if (kind.includes("updates")) return "update";
  if (kind.includes("deletes")) return "delete";
  if (kind.includes("rpc") || kind.includes("function")) return "execute";
  return "unknown";
}

function uniq<T>(items: T[]): T[] {
  return Array.from(new Set(items));
}

function compact<T>(items: Array<T | undefined | null>): T[] {
  return items.filter((item): item is T => item != null);
}

function resolveCredentialState(summary: any): "normal" | "privileged" | "mixed" | "unknown" {
  const state = summary?.clientPrivilege;
  if (state === "normal" || state === "privileged" || state === "mixed") return state;
  return "unknown";
}

function safeReviewCandidate(candidate: any): any {
  return {
    candidateId: candidate.candidateId,
    family: candidate.family,
    severity: candidate.severity,
    safeLabel: candidate.safeLabel || "Review candidate",
    caveat:
      candidate.caveat ||
      "Review candidate joins existing static evidence facets only. It is not a verdict.",
  };
}

function targetFromControlRow(row: any): { targetType: string; targetId: string } {
  if (row?.target?.targetType && row?.target?.targetId) {
    return { targetType: row.target.targetType, targetId: row.target.targetId };
  }
  return { targetType: row?.targetType || "unknown", targetId: row?.targetId || "unknown" };
}

export function createAgentContextAssembler(options: AgentContextAssemblerOptions = {}): any {
  const { manifestPath, manifest } = loadBuildManifest(options);
  const { artifacts: SOURCE_ARTIFACTS, absolute: ABSOLUTE_ARTIFACTS } = sourceArtifactsFromManifest(manifestPath, manifest);
  const RENDER_ROOT = path.dirname(manifestPath);

  const fileTiles = readNdjsonPath(ABSOLUTE_ARTIFACTS.fileTiles!);
  const moduleEdges = readNdjsonPath(ABSOLUTE_ARTIFACTS.moduleEdges!);
  const dataStars = readNdjsonPath(ABSOLUTE_ARTIFACTS.dataStars!);
  const dataAttributes = readNdjsonPath(ABSOLUTE_ARTIFACTS.dataAttributes!);
  const dataRays = readNdjsonPath(ABSOLUTE_ARTIFACTS.dataRays!);
  const summary = readJsonPath(ABSOLUTE_ARTIFACTS.summary!);
  const coverage = readJsonPath(ABSOLUTE_ARTIFACTS.coverage!);
  const credential = readJsonOptional(ABSOLUTE_ARTIFACTS.credential, emptyCredentialFacet());
  const control = readJsonOptional(ABSOLUTE_ARTIFACTS.control, emptyControlFacet());
  const functionPrivilege = readJsonOptional(ABSOLUTE_ARTIFACTS.functionPrivilege, emptyFunctionPrivilegeFacet());
  const review = readJsonOptional(ABSOLUTE_ARTIFACTS.reviewCandidates, emptyReviewFacet());
  const provenance = readJsonOptional(ABSOLUTE_ARTIFACTS.clientProvenance, emptyClientProvenanceFacet());
  const acceptedRayProvenance = readJsonOptional(ABSOLUTE_ARTIFACTS.acceptedRayProvenance, emptyAcceptedRayProvenanceFacet());
  const controlScalability = readJsonOptional(ABSOLUTE_ARTIFACTS.controlScalability, null);
  const dataRayCodeContexts = ABSOLUTE_ARTIFACTS.dataRayCodeContexts ? readNdjsonPath(ABSOLUTE_ARTIFACTS.dataRayCodeContexts) : [];
  const languageSubstrate = ABSOLUTE_ARTIFACTS.languageSummary
    ? {
        present: true,
        paths: SOURCE_ARTIFACTS.languageSubstrate || {},
        files: ABSOLUTE_ARTIFACTS.languageFiles ? readNdjsonPath(ABSOLUTE_ARTIFACTS.languageFiles) : [],
        imports: ABSOLUTE_ARTIFACTS.languageImports ? readNdjsonPath(ABSOLUTE_ARTIFACTS.languageImports) : [],
        symbols: ABSOLUTE_ARTIFACTS.languageSymbols ? readNdjsonPath(ABSOLUTE_ARTIFACTS.languageSymbols) : [],
        references: ABSOLUTE_ARTIFACTS.languageReferences ? readNdjsonPath(ABSOLUTE_ARTIFACTS.languageReferences) : [],
        calls: ABSOLUTE_ARTIFACTS.languageCalls ? readNdjsonPath(ABSOLUTE_ARTIFACTS.languageCalls) : [],
        assignments: ABSOLUTE_ARTIFACTS.languageAssignments ? readNdjsonPath(ABSOLUTE_ARTIFACTS.languageAssignments) : [],
        unknowns: ABSOLUTE_ARTIFACTS.languageUnknowns ? readNdjsonPath(ABSOLUTE_ARTIFACTS.languageUnknowns) : [],
        summary: readJsonPath(ABSOLUTE_ARTIFACTS.languageSummary),
      }
    : emptyLanguageSubstrate();

  const filesById = indexBy(fileTiles, "file_id");
  const filesByPath = indexBy(fileTiles, "repo_relative_path");
  const dataObjectsById = indexBy(dataStars, "data_object_id");
  const dataObjectsByName = indexBy(dataStars, "qualified_name");
  const dataRaysById = indexBy(dataRays, "ray_id");
  const dataRayCodeContextById = indexBy(dataRayCodeContexts, "dataRayId");
  const acceptedRayProvenanceById = new Map<string, any>();
  for (const row of acceptedRayProvenance.provenanceRows || []) {
    if (typeof row.rayId === "string") acceptedRayProvenanceById.set(row.rayId, row);
  }
  const reviewCandidatesById = indexBy(review.reviewCandidates, "candidateId");
  const languageSymbolsByFile = new Map<string, any[]>();
  const languageImportsByFile = new Map<string, any[]>();
  const languageCallsByFile = new Map<string, any[]>();
  const languageAssignmentsByFile = new Map<string, any[]>();
  const languageUnknownsByFile = new Map<string, any[]>();
  for (const row of languageSubstrate.symbols || []) addToMulti(languageSymbolsByFile, row.fileId, row);
  for (const row of languageSubstrate.imports || []) addToMulti(languageImportsByFile, row.fileId, row);
  for (const row of languageSubstrate.calls || []) addToMulti(languageCallsByFile, row.fileId, row);
  for (const row of languageSubstrate.assignments || []) addToMulti(languageAssignmentsByFile, row.fileId, row);
  for (const row of languageSubstrate.unknowns || []) addToMulti(languageUnknownsByFile, row.fileId, row);

  const incomingEdgesByFile = new Map<string, any[]>();
  const outgoingEdgesByFile = new Map<string, any[]>();
  for (const edge of moduleEdges) {
    addToMulti(outgoingEdgesByFile, edge.from_file_id, edge);
    addToMulti(incomingEdgesByFile, edge.to_file_id, edge);
  }

  const raysByFile = new Map<string, any[]>();
  const raysByDataObject = new Map<string, any[]>();
  for (const ray of dataRays) {
    addToMulti(raysByFile, ray.from_file_id, ray);
    addToMulti(raysByDataObject, ray.to_data_object_id, ray);
  }

  const attributesByParent = new Map<string, any[]>();
  for (const attribute of dataAttributes) {
    addToMulti(attributesByParent, attribute.parent_data_object_id, attribute);
    if (!attribute.parent_data_object_id) {
      const parent = dataObjectsByName.get(attribute.parent_qualified_name);
      addToMulti(attributesByParent, parent?.data_object_id, attribute);
    }
  }

  const candidatesByTarget = new Map<string, any[]>();
  for (const candidate of review.reviewCandidates) {
    addToMulti(candidatesByTarget, `${candidate.targetType}:${candidate.targetId}`, candidate);
    for (const related of candidate.relatedTargets || []) {
      addToMulti(candidatesByTarget, `${related.targetType}:${related.targetId}`, candidate);
    }
  }

  const evidenceBySidecar = new Map<string, Map<string, any>>();
  const credentialEvidence = new Map<string, any>();
  for (const row of credential.credentialEvidence || []) credentialEvidence.set(row.evidenceId, row);
  evidenceBySidecar.set("credential_privilege", credentialEvidence);
  evidenceBySidecar.set("credential", credentialEvidence);

  const controlEvidence = new Map<string, any>();
  for (const row of control.evidenceRows || []) controlEvidence.set(row.evidenceId, row);
  evidenceBySidecar.set("control_coverage", controlEvidence);
  evidenceBySidecar.set("control", controlEvidence);

  const functionEvidence = new Map<string, any>();
  for (const row of functionPrivilege.evidenceRows || []) functionEvidence.set(row.evidenceId, row);
  evidenceBySidecar.set("function_privilege_context", functionEvidence);
  evidenceBySidecar.set("function_privilege", functionEvidence);

  const renderPackEvidence = new Map<string, any>();
  for (const dataObject of dataStars) {
    renderPackEvidence.set(`render_data_star:${dataObject.data_object_id}`, {
      family: "render_pack",
      targetType: "data_object",
      targetId: dataObject.data_object_id,
      state: dataObject.dark_star_state || "rendered",
      safeLabel: "Rendered DATA object",
      caveat: dataObject.claim_safety_note || "Render-pack target only. Static evidence caveats still apply.",
    });
  }
  for (const file of fileTiles) {
    renderPackEvidence.set(`render_file_tile:${file.file_id}`, {
      family: "render_pack",
      targetType: "file",
      targetId: file.file_id,
      state: "rendered",
      safeLabel: "Rendered FILE tile",
      caveat: file.claim_safety_note || "Render-pack target only. Static evidence caveats still apply.",
    });
  }
  for (const ray of dataRays) {
    renderPackEvidence.set(`render_data_ray:${ray.ray_id}`, {
      family: "render_pack",
      targetType: "data_ray",
      targetId: ray.ray_id,
      state: ray.evidence_tier || "accepted_static_parse",
      safeLabel: "Accepted DATA ray",
      caveat: ray.claim_safety_note || "Accepted static reference only.",
    });
  }
  evidenceBySidecar.set("render_pack", renderPackEvidence);

  function humanReadableTarget(targetType: string, targetId: string): string {
    if (targetType === "file") return filesById.get(targetId)?.repo_relative_path || targetId;
    if (targetType === "data_object" || targetType === "function") {
      return dataObjectsById.get(targetId)?.qualified_name || targetId;
    }
    if (targetType === "data_ray") {
      const ray = dataRaysById.get(targetId);
      if (!ray) return targetId;
      return `${ray.from_file_ref || ray.from_file_id} -> ${ray.to_qualified_name || ray.to_data_object_id}`;
    }
    return targetId;
  }

  function resolveEvidenceRef(ref: any): any {
    const sidecar = ref?.sidecar || ref?.inputFamily || "unknown";
    const evidenceId = ref?.evidenceId;
    const row = evidenceBySidecar.get(sidecar)?.get(evidenceId);
    if (!row) {
      return {
        sourceSidecar: sidecar,
        evidenceId,
        targetType: "unknown",
        targetId: "unknown",
        family: sidecar,
        state: "unresolved",
        safeLabel: "Unresolved evidence reference",
        caveat: "Evidence reference was present but no matching sidecar row was resolved.",
      };
    }
    const target = row.family === "control_coverage" ? targetFromControlRow(row) : {
      targetType: row.targetType || row.target?.targetType || row.propagation?.dataRayId ? "data_ray" : "unknown",
      targetId: row.targetId || row.target?.targetId || row.propagation?.dataRayId || "unknown",
    };
    return {
      sourceSidecar: sidecar,
      evidenceId,
      targetType: target.targetType,
      targetId: target.targetId,
      humanReadableTarget: humanReadableTarget(target.targetType, target.targetId),
      family: row.family || sidecar,
      state: row.state || row.coverageState || row.privilegeContext || row.clientPrivilege,
      safeLabel: row.safeLabel || "Static evidence row",
      caveat: row.caveat || "Static evidence only.",
    };
  }

  function resolveEvidenceChain(targetOrRefs: string | any[]): any[] {
    if (Array.isArray(targetOrRefs)) return targetOrRefs.map(resolveEvidenceRef);
    const targetId = targetOrRefs;
    const refs: any[] = [];
    const cred = credential.dataRaySummaries?.[targetId] || credential.dataObjectSummaries?.[targetId] || credential.fileSummaries?.[targetId];
    for (const evidenceId of cred?.evidenceIds || []) refs.push({ sidecar: "credential_privilege", evidenceId });
    const cov = control.targetSummaries?.dataRays?.[targetId] || control.targetSummaries?.dataObjects?.[targetId] || control.targetSummaries?.files?.[targetId];
    for (const evidenceId of cov?.evidenceIds || []) refs.push({ sidecar: "control_coverage", evidenceId });
    const func = functionPrivilege.targetSummaries?.dataRays?.[targetId] || functionPrivilege.targetSummaries?.dataObjects?.[targetId] || functionPrivilege.targetSummaries?.files?.[targetId] || functionPrivilege.targetSummaries?.functions?.[targetId];
    for (const evidenceId of func?.evidenceIds || []) refs.push({ sidecar: "function_privilege_context", evidenceId });
    const candidates = [
      ...(candidatesByTarget.get(`file:${targetId}`) || []),
      ...(candidatesByTarget.get(`data_object:${targetId}`) || []),
      ...(candidatesByTarget.get(`data_ray:${targetId}`) || []),
    ];
    for (const candidate of candidates) {
      for (const ref of candidate.evidenceRefs || []) refs.push(ref);
    }
    const seen = new Set<string>();
    return refs
      .filter((ref) => {
        const key = `${ref.sidecar}:${ref.evidenceId}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map(resolveEvidenceRef);
  }

  function getReviewCandidatesFor(targetType: string, targetId: string): any[] {
    return (candidatesByTarget.get(`${targetType}:${targetId}`) || []).map(safeReviewCandidate);
  }

  function fileCredentialSummary(fileId: string): any {
    const summaryRow = credential.fileSummaries?.[fileId];
    return {
      normal: summaryRow?.normalRayCount || 0,
      privileged: summaryRow?.privilegedRayCount || 0,
      unknown: summaryRow?.unknownRayCount || 0,
    };
  }

  function objectCredentialSummary(dataObjectId: string): any {
    const summaryRow = credential.dataObjectSummaries?.[dataObjectId];
    return {
      normal: summaryRow?.normalRayCount || 0,
      privileged: summaryRow?.privilegedRayCount || 0,
      unknown: summaryRow?.unknownRayCount || 0,
    };
  }

  function fileFunctionSummary(fileId: string): any {
    const row = functionPrivilege.targetSummaries?.files?.[fileId];
    return {
      ownerElevated: row?.ownerContextRayCount || 0,
      caller: row?.callerContextRayCount || 0,
      unknown: row?.unknownContextRayCount || 0,
    };
  }

  function objectFunctionSummary(dataObjectId: string): any {
    const row = functionPrivilege.targetSummaries?.dataObjects?.[dataObjectId] || functionPrivilege.targetSummaries?.functions?.[dataObjectId];
    if (!row) return undefined;
    return {
      ownerElevated: row.privilegeContext === "owner" || row.privilegeContext === "elevated" ? 1 : 0,
      caller: row.privilegeContext === "caller" ? 1 : 0,
      unknown: row.privilegeContext === "unknown" ? 1 : 0,
    };
  }

  function fileControlSummary(fileId: string): any {
    const row = control.targetSummaries?.files?.[fileId];
    return {
      found: row?.coverageFoundCount || 0,
      unknown: row?.coverageUnknownCount || 0,
      notFound: row?.coverageNotFoundCount || 0,
    };
  }

  function commonFooter(extraCaveats: string[] = []): any {
    return {
      packetMetadata: {
        sourceTargetType: manifest.target?.repositoryKind || manifest.target?.sourcePolicy || "unknown",
        targetId: manifest.target?.targetId || manifest.targetId || path.basename(path.dirname(manifestPath)),
        sourceRenderPack: toRepoPath(RENDER_ROOT),
        sourceManifest: toRepoPath(manifestPath),
      },
      caveats: uniq([...BASE_CAVEATS, ...extraCaveats]),
      forbiddenClaims: FORBIDDEN_CLAIMS,
    };
  }

  function languageSubstrateRepoSummary(): any {
    return {
      present: !!languageSubstrate.present,
      languages: languageSubstrate.summary?.languages || [],
      counts: languageSubstrate.summary?.counts || { files: 0, imports: 0, symbols: 0, references: 0, calls: 0, assignments: 0, unknowns: 0 },
      resolutionCounts: languageSubstrate.summary?.resolutionCounts || { resolved: 0, unresolved: 0, ambiguous: 0, external: 0, unknown: 0 },
      caveats: languageSubstrate.summary?.caveats || ["Language substrate absent for this target."],
      canPresentAsCompleteGraph: false,
    };
  }

  function languageSubstrateFileContext(fileId: string): any {
    return {
      present: !!languageSubstrate.present,
      symbols: (languageSymbolsByFile.get(fileId) || []).map((row) => ({
        symbolId: row.symbolId,
        symbolName: row.symbolName,
        symbolKind: row.symbolKind,
        exported: row.exported === true,
      })),
      imports: (languageImportsByFile.get(fileId) || []).map((row) => ({
        importId: row.importId,
        importText: row.importText,
        importKind: row.importKind,
        resolutionState: row.resolutionState,
        resolvedFileId: row.resolvedFileId,
      })),
      calls: (languageCallsByFile.get(fileId) || []).map((row) => ({
        callId: row.callId,
        calleeText: row.calleeText,
        callKind: row.callKind,
        resolutionState: row.resolutionState,
        resolvedCalleeSymbolId: row.resolvedCalleeSymbolId,
      })),
      assignments: (languageAssignmentsByFile.get(fileId) || []).map((row) => ({
        assignmentId: row.assignmentId,
        targetText: row.targetText,
        assignmentKind: row.assignmentKind,
        resolutionState: row.resolutionState,
      })),
      unknowns: (languageUnknownsByFile.get(fileId) || []).map((row) => ({
        unknownId: row.unknownId,
        unknownKind: row.unknownKind,
        impact: row.impact,
        caveat: row.caveat,
      })),
      caveat: "Language substrate is static evidence only. It is not runtime lineage, safe-edit proof, or a complete dependency graph.",
    };
  }

  function getFileContext(input: string): any {
    const file = filesById.get(input) || filesByPath.get(input);
    if (!file) throw new Error(`Unknown FILE input: ${input}`);
    const fileId = file.file_id;
    const incomingEdges = incomingEdgesByFile.get(fileId) || [];
    const outgoingEdges = outgoingEdgesByFile.get(fileId) || [];
    const acceptedRays = raysByFile.get(fileId) || [];
    const reviewCandidates = getReviewCandidatesFor("file", fileId);
    const knownUnknowns: string[] = [];
    if (fileCredentialSummary(fileId).unknown > 0) knownUnknowns.push("Some accepted DATA rays from this file have unknown client paths.");
    if (fileControlSummary(fileId).unknown > 0) knownUnknowns.push("Some accepted DATA rays from this file have unknown operation control coverage.");
    if (fileFunctionSummary(fileId).unknown > 0) knownUnknowns.push("Some RPC rays from this file target functions with unknown privilege context.");
    return {
      packetType: "file_context",
      sourceArtifacts: sourceList(SOURCE_ARTIFACTS.fileTiles, SOURCE_ARTIFACTS.moduleEdges, SOURCE_ARTIFACTS.dataRays, SOURCE_ARTIFACTS.credential, SOURCE_ARTIFACTS.control, SOURCE_ARTIFACTS.functionPrivilege, SOURCE_ARTIFACTS.reviewCandidates, SOURCE_ARTIFACTS.acceptedRayProvenance, SOURCE_ARTIFACTS.languageSubstrate?.summary),
      fileId,
      filePath: file.repo_relative_path,
      moduleGraphSummary: {
        incomingCount: file.incoming_degree,
        outgoingCount: file.outgoing_degree,
        incomingFiles: incomingEdges.map((edge) => ({ fileId: edge.from_file_id, filePath: filesById.get(edge.from_file_id)?.repo_relative_path || edge.from_file_id })),
        outgoingFiles: outgoingEdges.map((edge) => ({ fileId: edge.to_file_id, filePath: filesById.get(edge.to_file_id)?.repo_relative_path || edge.to_file_id })),
      },
      acceptedDataRays: acceptedRays.map((ray) => ({
        dataRayId: ray.ray_id,
        targetDataObjectId: ray.to_data_object_id,
        targetQualifiedName: ray.to_qualified_name,
        operation: inferOperation(ray, control.targetSummaries?.dataRays?.[ray.ray_id]),
        bridgeKind: ray.bridge_kind,
        acceptedPathBackingStatus: acceptedRayProvenanceById.get(ray.ray_id)?.acceptedPathBacking?.status,
      })),
      credentialSummary: fileCredentialSummary(fileId),
      controlCoverageSummary: fileControlSummary(fileId),
      functionPrivilegeSummary: fileFunctionSummary(fileId),
      languageSubstrate: languageSubstrateFileContext(fileId),
      reviewCandidates,
      evidenceIds: uniq(compact([
        ...(credential.fileSummaries?.[fileId]?.evidenceIds || []),
        ...(control.targetSummaries?.files?.[fileId]?.evidenceIds || []),
        ...(functionPrivilege.targetSummaries?.files?.[fileId]?.evidenceIds || []),
        ...reviewCandidates.flatMap((candidate) => [candidate.candidateId]),
      ])),
      knownUnknowns,
      ...commonFooter(["Missing links do not prove no dependency."]),
    };
  }

  function getDataObjectContext(input: string): any {
    const dataObject = dataObjectsById.get(input) || dataObjectsByName.get(input);
    if (!dataObject) throw new Error(`Unknown DATA object input: ${input}`);
    const dataObjectId = dataObject.data_object_id;
    const incomingRays = raysByDataObject.get(dataObjectId) || [];
    const files = new Map<string, any>();
    for (const ray of incomingRays) {
      const existing = files.get(ray.from_file_id);
      if (existing) existing.rayCount += 1;
      else files.set(ray.from_file_id, { fileId: ray.from_file_id, filePath: ray.from_file_ref, rayCount: 1 });
    }
    const controlSummary = control.targetSummaries?.dataObjects?.[dataObjectId];
    const reviewCandidates = getReviewCandidatesFor("data_object", dataObjectId);
    const functionSummary = objectFunctionSummary(dataObjectId);
    const knownUnknowns: string[] = [];
    if (objectCredentialSummary(dataObjectId).unknown > 0) knownUnknowns.push("Some incoming accepted DATA rays have unknown client paths.");
    if (controlSummary?.operations && Object.values(controlSummary.operations).includes("control_unknown")) knownUnknowns.push("Some operation control coverage states are unknown.");
    if (dataObject.no_bridge_evidence) knownUnknowns.push("No accepted code link was found for this DATA object; this does not prove unused.");
    return {
      packetType: "data_object_context",
      sourceArtifacts: sourceList(SOURCE_ARTIFACTS.dataStars, SOURCE_ARTIFACTS.dataAttributes, SOURCE_ARTIFACTS.dataRays, SOURCE_ARTIFACTS.credential, SOURCE_ARTIFACTS.control, SOURCE_ARTIFACTS.functionPrivilege, SOURCE_ARTIFACTS.reviewCandidates, SOURCE_ARTIFACTS.acceptedRayProvenance),
      dataObjectId,
      qualifiedName: dataObject.qualified_name,
      objectKind: dataObject.object_kind,
      attributes: (attributesByParent.get(dataObjectId) || []).map((attribute) => ({
        attributeId: attribute.data_object_id,
        kind: attribute.object_kind,
        name: attribute.qualified_name,
        parentResolved: attribute.parent_resolution_status === "resolved",
      })),
      incomingAcceptedDataRays: incomingRays.map((ray) => ({
        dataRayId: ray.ray_id,
        sourceFileId: ray.from_file_id,
        sourceFilePath: ray.from_file_ref,
        operation: inferOperation(ray, control.targetSummaries?.dataRays?.[ray.ray_id]),
        acceptedPathBackingStatus: acceptedRayProvenanceById.get(ray.ray_id)?.acceptedPathBacking?.status,
      })),
      touchingFiles: Array.from(files.values()),
      credentialPathSummary: objectCredentialSummary(dataObjectId),
      operationControlCoverageSummary: {
        read: controlSummary?.operations?.read || "control_unknown",
        create: controlSummary?.operations?.create || "control_unknown",
        update: controlSummary?.operations?.update || "control_unknown",
        delete: controlSummary?.operations?.delete || "control_unknown",
        execute: controlSummary?.operations?.execute || "control_unknown",
        unknownCount: Object.values(controlSummary?.operations || {}).filter((value) => value === "control_unknown").length,
      },
      functionPrivilegeContext: functionSummary,
      reviewCandidates,
      evidenceIds: uniq(compact([
        ...(credential.dataObjectSummaries?.[dataObjectId]?.evidenceIds || []),
        ...(controlSummary?.evidenceIds || []),
        ...(functionPrivilege.targetSummaries?.dataObjects?.[dataObjectId]?.evidenceIds || []),
        ...(functionPrivilege.targetSummaries?.functions?.[dataObjectId]?.evidenceIds || []),
        ...reviewCandidates.flatMap((candidate) => [candidate.candidateId]),
      ])),
      knownUnknowns,
      ...commonFooter([
        "No accepted ray does not prove unused.",
        "Control unknown is not a confirmed gap.",
        "Review candidates are not verdicts.",
      ]),
    };
  }

  function getDataRayContext(dataRayId: string): any {
    const ray = dataRaysById.get(dataRayId);
    if (!ray) throw new Error(`Unknown DATA ray id: ${dataRayId}`);
    const controlSummary = control.targetSummaries?.dataRays?.[dataRayId];
    const credentialSummary = credential.dataRaySummaries?.[dataRayId];
    const functionSummary = functionPrivilege.targetSummaries?.dataRays?.[dataRayId];
    const acceptedPathProvenance = acceptedRayProvenanceById.get(dataRayId);
    const codeContext = dataRayCodeContextById.get(dataRayId);
    const candidates = getReviewCandidatesFor("data_ray", dataRayId);
    return {
      packetType: "data_ray_context",
      sourceArtifacts: sourceList(SOURCE_ARTIFACTS.dataRays, SOURCE_ARTIFACTS.dataRayCodeContexts, SOURCE_ARTIFACTS.credential, SOURCE_ARTIFACTS.control, SOURCE_ARTIFACTS.functionPrivilege, SOURCE_ARTIFACTS.reviewCandidates, SOURCE_ARTIFACTS.clientProvenance, SOURCE_ARTIFACTS.acceptedRayProvenance),
      dataRayId,
      sourceFileId: ray.from_file_id,
      sourceFilePath: ray.from_file_ref,
      codeContext: codeContext ? {
        sourceLocation: codeContext.sourceLocation,
        sourceLocationStatus: codeContext.sourceLocationStatus,
        codeContextLevel: codeContext.codeContextLevel,
        joinStrategy: codeContext.joinStrategy,
        substrateBacked: codeContext.substrateBacked,
        substrateEvidenceTier: codeContext.substrateEvidenceTier,
        enclosingSymbolId: codeContext.enclosingSymbolId,
        enclosingSymbolKind: codeContext.enclosingSymbolKind,
        enclosingSymbolName: codeContext.enclosingSymbolName,
        enclosingSymbolRange: codeContext.enclosingSymbolRange,
        enclosingSymbolFilePath: codeContext.enclosingSymbolFilePath,
        joinDiagnostics: codeContext.joinDiagnostics || [],
        caveats: codeContext.caveats || ["File/span context only. No enclosing function or call graph context is claimed."],
      } : {
        sourceLocationStatus: "missing",
        codeContextLevel: "unresolved",
        joinStrategy: "file_only",
        substrateBacked: false,
        substrateEvidenceTier: "none",
        caveats: ["No DATA ray code-context sidecar row was present. Missing code context does not imply absence."],
      },
      targetDataObjectId: ray.to_data_object_id,
      targetQualifiedName: ray.to_qualified_name,
      operation: inferOperation(ray, controlSummary),
      credentialPrivilegeState: resolveCredentialState(credentialSummary),
      acceptedPathBacking: acceptedPathProvenance?.acceptedPathBacking || {
        status: "absent",
        caveat: "No accepted ray provenance sidecar row was present for this DATA ray.",
      },
      controlCoverageState: controlSummary?.coverageState || "control_unknown",
      functionPrivilegeState: functionSummary?.privilegeContext,
      reviewCandidateStatus: {
        candidateCount: candidates.length,
        highestSeverity: highestSeverity(candidates),
        candidates,
      },
      evidenceChain: resolveEvidenceChain(dataRayId),
      knownUnknowns: compact([
        resolveCredentialState(credentialSummary) === "unknown" ? "Client path is unknown for this accepted DATA ray." : undefined,
        (controlSummary?.coverageState || "control_unknown") === "control_unknown" ? "Operation control coverage is unknown for this accepted DATA ray." : undefined,
        functionSummary?.privilegeContext === "unknown" ? "Function privilege context is unknown for this accepted DATA ray." : undefined,
        !codeContext ? "Code context sidecar is missing for this accepted DATA ray." : undefined,
        codeContext?.codeContextLevel === "file_only" || codeContext?.codeContextLevel === "unresolved" ? "Code context is file-only or unresolved; no enclosing function is claimed." : undefined,
      ]),
      ...commonFooter(["Accepted static reference only.", "Not runtime lineage.", "Not safe-edit proof."]),
    };
  }

  function whyCandidateExists(candidate: any): string {
    const family = candidate.family;
    if (family === "privileged_client_path_review") return "This candidate exists because an accepted DATA ray has privileged client evidence.";
    if (family === "privileged_with_unknown_control_review") return "This candidate exists because privileged client evidence is present and operation control coverage could not be determined. This is a blind spot, not a confirmed gap.";
    if (family === "normal_with_unknown_control_review") return "This candidate exists because normal client evidence is present and operation control coverage could not be determined. This is a blind spot, not a confirmed gap.";
    if (family === "owner_elevated_callable_review") return "This candidate exists because a database function has owner/elevated privilege context evidence.";
    if (family === "mixed_credential_paths_review") return "This candidate exists because both normal and privileged client evidence touch the same DATA object.";
    if (family === "high_reference_unknown_control_review") return "This candidate exists because high accepted static reference pressure intersects with unknown control evidence.";
    return "This candidate exists because existing static evidence facets matched a configured review prompt.";
  }

  function getReviewCandidate(candidateId: string): any {
    const candidate = reviewCandidatesById.get(candidateId);
    if (!candidate) throw new Error(`Unknown review candidate id: ${candidateId}`);
    const target = {
      targetType: candidate.targetType,
      targetId: candidate.targetId,
      humanReadableName: humanReadableTarget(candidate.targetType, candidate.targetId),
    };
    const relatedTargets = (candidate.relatedTargets || []).map((related: any) => ({
      targetType: related.targetType,
      targetId: related.targetId,
      humanReadableName: humanReadableTarget(related.targetType, related.targetId),
    }));
    const unknownInputs = (candidate.requiredInputStates || [])
      .filter((input: any) => input.evidenceState !== "found")
      .map((input: any) => `${input.inputFamily}: ${input.evidenceState} (${input.role})`);
    return {
      packetType: "review_candidate",
      sourceArtifacts: sourceList(SOURCE_ARTIFACTS.reviewCandidates, SOURCE_ARTIFACTS.credential, SOURCE_ARTIFACTS.control, SOURCE_ARTIFACTS.functionPrivilege),
      candidateId,
      family: candidate.family,
      severity: candidate.severity,
      target,
      relatedTargets,
      evidenceChain: resolveEvidenceChain(candidate.evidenceRefs || []),
      whyItExists: whyCandidateExists(candidate),
      whatToInspect: uniq([
        target.humanReadableName,
        ...relatedTargets.map((related: any) => related.humanReadableName),
        ...(candidate.evidenceRefs || []).map((ref: any) => `${ref.sidecar}:${ref.evidenceId}`),
      ]),
      whatIsUnknown: unknownInputs,
      caveat: candidate.caveat || "Review candidate only. Not a verdict.",
      caveats: uniq([
        ...BASE_CAVEATS,
        candidate.caveat || "Review candidate only. Not a verdict.",
        "Review candidates are prompts for inspection, not verdicts.",
      ]),
      claimSemantics: {
        reviewCandidateOnly: true,
        notSecurityVerdict: true,
        notRuntimeLineage: true,
        notSafeEditGraph: true,
        notCompleteGraph: true,
      },
      forbiddenClaims: FORBIDDEN_CLAIMS,
    };
  }

  function getRepoSummary(): any {
    return {
      packetType: "repo_summary",
      sourceArtifacts: sourceList(SOURCE_ARTIFACTS.summary, SOURCE_ARTIFACTS.coverage, SOURCE_ARTIFACTS.credential, SOURCE_ARTIFACTS.control, SOURCE_ARTIFACTS.functionPrivilege, SOURCE_ARTIFACTS.reviewCandidates, SOURCE_ARTIFACTS.acceptedRayProvenance, SOURCE_ARTIFACTS.languageSubstrate?.summary),
      counts: {
        fileTiles: summary.file_tile_count,
        moduleEdges: summary.module_edge_count,
        dataObjects: summary.data_star_count,
        acceptedDataRays: summary.data_ray_count,
        credentialEvidence: {
          normal: credential.counts?.dataRaysNormalClient || 0,
          privileged: credential.counts?.dataRaysPrivilegedClient || 0,
          unknown: credential.counts?.dataRaysUnknownClient || 0,
        },
        controlCoverage: {
          found: control.counts?.dataRaysWithOperationCoverageFound || 0,
          unknown: control.counts?.dataRaysWithOperationCoverageUnknown || 0,
          notFound: control.counts?.dataRaysWithOperationCoverageNotFound || 0,
        },
        functionPrivilege: {
          ownerElevatedRpcRays: functionPrivilege.counts?.rpcRaysToOwnerContextFunctions || 0,
          unknownRpcRays: functionPrivilege.counts?.rpcRaysToUnknownContextFunctions || 0,
        },
        reviewCandidates: {
          total: review.counts.reviewCandidates,
          critical: review.counts.criticalReviewCandidates,
          strongReview: review.counts.strongReviewCandidates,
          review: review.counts.reviewSeverityCandidates,
        },
        acceptedRayProvenance: {
          present: !!SOURCE_ARTIFACTS.acceptedRayProvenance,
          acceptedDataRays: acceptedRayProvenance.counts?.acceptedDataRays || 0,
          scipBacked: acceptedRayProvenance.counts?.scipBacked || 0,
          legacyUnbacked: acceptedRayProvenance.counts?.legacyUnbacked || 0,
          scipMissing: acceptedRayProvenance.counts?.scipMissing || 0,
          scipUnresolved: acceptedRayProvenance.counts?.scipUnresolved || 0,
          scipNotApplicableFixture: acceptedRayProvenance.counts?.scipNotApplicableFixture || 0,
          falseScipBackedClaims: acceptedRayProvenance.counts?.falseScipBackedClaims || 0,
        },
        languageSubstrate: languageSubstrateRepoSummary(),
      },
      claimState: {
        requiredBanner: summary.requiredBanner || coverage.requiredBanner,
        canPresentAsCompleteGraph: summary.canPresentAsCompleteGraph ?? coverage.canPresentAsCompleteGraph,
      },
      ...commonFooter(["This is a partial static evidence substrate, not a complete dependency graph."]),
    };
  }

  function getUnknowns(): any {
    return {
      packetType: "unknowns",
      sourceArtifacts: sourceList(SOURCE_ARTIFACTS.coverage, SOURCE_ARTIFACTS.credential, SOURCE_ARTIFACTS.control, SOURCE_ARTIFACTS.functionPrivilege, SOURCE_ARTIFACTS.summary, SOURCE_ARTIFACTS.languageSubstrate?.unknowns, SOURCE_ARTIFACTS.languageSubstrate?.summary),
      // Cell 2: every kept gap carries its capability envelope (ceiling + blocked_by) — do-not-imply-absence.
      unknowns: ([
        ...((languageSubstrate.unknowns || []).map((row: any) => ({
          kind: "language substrate unknown",
          count: 1,
          unknownId: row.unknownId,
          unknownKind: row.unknownKind,
          fileId: row.fileId,
          path: row.path,
          impact: row.impact,
          whatIsUnknown: row.caveat || "Language substrate item was not determined from available static evidence.",
          whatNotToInfer: "Language substrate unknown does not imply runtime behavior, safe-edit proof, or graph completeness.",
          relatedTool: "akasha.get_file_context",
        }))),
        {
          kind: "dynamic references skipped",
          count: summary.skipped_dynamic_reference_count,
          whatIsUnknown: "Runtime-resolved or dynamic DATA references were not accepted as DATA rays.",
          whatNotToInfer: "Do not infer no DATA usage from a skipped dynamic reference.",
          relatedTool: "akasha.get_repo_summary",
        },
        {
          kind: "unsupported storage references",
          count: summary.unsupported_storage_count,
          whatIsUnknown: "Some storage references were outside the accepted bridge semantics.",
          whatNotToInfer: "Do not infer no storage dependency.",
          relatedTool: "akasha.get_repo_summary",
        },
        {
          kind: "unknown client paths",
          count: credential.counts?.dataRaysUnknownClient || 0,
          whatIsUnknown: "Accepted DATA rays where client credential path could not be determined.",
          whatNotToInfer: "Unknown client path does not mean normal.",
          relatedTool: "akasha.get_data_ray_context",
        },
        {
          kind: "unknown operation control coverage",
          count: control.counts?.dataRaysWithOperationCoverageUnknown || 0,
          whatIsUnknown: "Accepted DATA rays where operation control coverage could not be determined.",
          whatNotToInfer: "Unknown control coverage does not mean missing control.",
          relatedTool: "akasha.get_data_ray_context",
        },
        {
          kind: "unknown function privilege context",
          count: functionPrivilege.counts?.rpcRaysToUnknownContextFunctions || 0,
          detail: `${functionPrivilege.counts?.rpcRaysToUnknownContextFunctions || 0} RPC rays / ${functionPrivilege.counts?.functionsWithUnknownContext || 0} functions`,
          whatIsUnknown: "Database function privilege mode could not be determined for these accepted RPC rays/functions.",
          whatNotToInfer: "Unknown function context does not mean caller or owner context.",
          relatedTool: "akasha.get_data_ray_context",
        },
        {
          kind: "DATA attributes with unresolved parent",
          count: summary.parent_unresolved_attribute_count,
          whatIsUnknown: "Some nested DATA attributes could not be attached to a unique parent DATA object.",
          whatNotToInfer: "Do not treat unresolved attributes as peer DATA objects.",
          relatedTool: "akasha.get_data_object_context",
        },
        {
          kind: "dark DATA objects",
          count: summary.dark_data_star_count,
          whatIsUnknown: "DATA objects with no accepted code link under the current static evidence.",
          whatNotToInfer: "Dark DATA object does not mean unused.",
          relatedTool: "akasha.get_data_object_context",
        },
        {
          kind: "partial SQL coverage / skipped SQL files",
          count: control.unknownVsNotFound?.objectsSkippedFromNotFoundBecauseCoveragePartial || control.counts?.objectsSkippedFromNotFoundBecauseCoveragePartial || 0,
          whatIsUnknown: "SQL inventory remains partial enough that not-found control claims are suppressed.",
          whatNotToInfer: "Do not infer missing control from partial SQL coverage.",
          relatedTool: "akasha.get_unknowns",
        },
      ]).map(withCapabilityEnvelope),
      ...commonFooter(["Unknown evidence is a blind spot, not a confirmed gap."]),
    };
  }

  function listReviewCandidates(limit = 50): any {
    return {
      packetType: "review_candidate_list",
      sourceArtifacts: sourceList(SOURCE_ARTIFACTS.reviewCandidates, SOURCE_ARTIFACTS.summary),
      total: review.reviewCandidates.length,
      candidates: review.reviewCandidates.slice(0, limit).map((candidate: any) => ({
        candidateId: candidate.candidateId,
        family: candidate.family,
        severity: candidate.severity,
        targetType: candidate.targetType,
        targetId: candidate.targetId,
        humanReadableTarget: humanReadableTarget(candidate.targetType, candidate.targetId),
        safeLabel: candidate.safeLabel,
        caveat: candidate.caveat,
      })),
      ...commonFooter(["Review candidates are prompts for inspection, not verdicts."]),
    };
  }

  function getContextPacket(input: { type: string; id: string }): any {
    if (input.type === "file") return getFileContext(input.id);
    if (input.type === "data_object") return getDataObjectContext(input.id);
    if (input.type === "data_ray") return getDataRayContext(input.id);
    if (input.type === "review_candidate") return getReviewCandidate(input.id);
    if (input.type === "repo") return getRepoSummary();
    if (input.type === "unknowns") return getUnknowns();
    throw new Error(`Unsupported context packet type: ${input.type}`);
  }

  function validateIdResolution(): any {
    const missingRaySources: string[] = [];
    const missingRayTargets: string[] = [];
    for (const ray of dataRays) {
      if (!filesById.has(ray.from_file_id)) missingRaySources.push(ray.ray_id);
      if (!dataObjectsById.has(ray.to_data_object_id)) missingRayTargets.push(ray.ray_id);
    }
    const missingCandidateTargets: string[] = [];
    const candidatesWithoutEvidenceRefs: string[] = [];
    for (const candidate of review.reviewCandidates) {
      const readable = humanReadableTarget(candidate.targetType, candidate.targetId);
      if (readable === candidate.targetId) missingCandidateTargets.push(candidate.candidateId);
      if (!Array.isArray(candidate.evidenceRefs) || candidate.evidenceRefs.length === 0) candidatesWithoutEvidenceRefs.push(candidate.candidateId);
    }
    return {
      fileIdsResolved: `${filesById.size} / ${summary.file_tile_count}`,
      dataObjectIdsResolved: `${dataObjectsById.size} / ${summary.data_star_count}`,
      dataRayIdsResolved: `${dataRays.length - missingRaySources.length - missingRayTargets.length} / ${summary.data_ray_count}`,
      reviewCandidatesResolved: `${review.reviewCandidates.length - missingCandidateTargets.length} / ${review.reviewCandidates.length}`,
      reviewCandidatesWithEvidenceRefs: `${review.reviewCandidates.length - candidatesWithoutEvidenceRefs.length} / ${review.reviewCandidates.length}`,
      missingRaySources,
      missingRayTargets,
      missingCandidateTargets,
      candidatesWithoutEvidenceRefs,
    };
  }

  function validateEvidenceChainResolution(): any {
    let totalRefs = 0;
    let unresolvedRefs = 0;
    const unresolvedExamples: any[] = [];
    for (const candidate of review.reviewCandidates) {
      for (const ref of candidate.evidenceRefs || []) {
        totalRefs += 1;
        const resolved = resolveEvidenceRef(ref);
        if (resolved.state === "unresolved") {
          unresolvedRefs += 1;
          if (unresolvedExamples.length < 20) unresolvedExamples.push({ candidateId: candidate.candidateId, ref });
        }
      }
    }
    return {
      reviewCandidateEvidenceRefs: totalRefs,
      resolvedRefs: totalRefs - unresolvedRefs,
      unresolvedRefs,
      unresolvedExamples,
    };
  }

  return {
    paths: {
      ROOT,
      RENDER_ROOT,
      MANIFEST_PATH: toRepoPath(manifestPath),
      SOURCE_ARTIFACTS,
      ABSOLUTE_ARTIFACTS,
      targetId: manifest.target?.targetId || manifest.targetId || path.basename(path.dirname(manifestPath)),
      manifest,
    },
    data: { fileTiles, moduleEdges, dataStars, dataAttributes, dataRays, summary, coverage, credential, control, functionPrivilege, review, provenance, acceptedRayProvenance, controlScalability, dataRayCodeContexts, languageSubstrate },
    indexes: { filesById, filesByPath, dataObjectsById, dataObjectsByName, dataRaysById, reviewCandidatesById },
    getRepoSummary,
    getFileContext,
    getDataObjectContext,
    getDataRayContext,
    getReviewCandidate,
    listReviewCandidates,
    getUnknowns,
    getContextPacket,
    resolveEvidenceChain,
    validateIdResolution,
    validateEvidenceChainResolution,
    humanReadableTarget,
    constants: { BASE_CAVEATS, FORBIDDEN_CLAIMS },
  };
}
