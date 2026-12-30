// Akasha MCP Topology Reader + Deterministic /autocomplete v0 — Slice 1.
//
// Host-neutral, PURE, DETERMINISTIC reader over already-scanned target artifacts. Akasha calls NO
// LLM and infers NOTHING. It serves:
//   1. verified merged topology across Rust/Python/TypeScript (static evidence only)
//   2. ranked + grouped addressable unknowns (stop-points; never "absence")
//   3. deterministic /autocomplete scoped context packets
//   4. a SEPARATE ai_inferred write-back tier that can never enter the verified set
//
// STEP 0 role-derivability decision: NO. The merged contract carries no `unknownRole` and no
// DATA-ray foreign key (dataEvidenceSubstrateBacked is always false on code substrate); DATA
// relevance lives only on adapter-keyed DATA artifacts. So role is NOT derivable from stack-neutral
// fields. This reader uses the WEAKER deterministic ranking (resolutionState -> matchKind -> file ->
// span -> unknownId) and flags the precursor: a universal adapter-emitted `unknownRole` enum.
//
// The RANKER reads ONLY stack-neutral fields (RANKER_NEUTRAL_FIELDS). No language detection, no
// framework/adapter string sniffing, no hardcoded repo paths or framework names in ordering.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  UNKNOWN_ROLE_SIDECAR_REL, UNKNOWN_ROLE_CAVEAT,
  unknownRoleRank, normalizeUnknownRole, deriveFallbackRole, hotnessKindRank,
  type UnknownRole, type UnknownRoleSource, type UnknownRoleRow, type HotnessKind,
} from "./unknown-role-contract-v0";
import { buildReverseIndex } from "./build-reverse-data-access-index-v0";

type Json = Record<string, any>;

const ROOT = process.cwd();

export const READER_SCHEMA_VERSION = "akasha.mcp_topology_reader.v0" as const;
export const INFERRED_SCHEMA_VERSION = "akasha.ai_inferred_annotation.v0" as const;
export const INFERRED_SIDECAR_REL = "inferred/ai_inferred_annotations.ndjson";

// The ONLY fields the ranker comparator is permitted to read. Enforced by tests. hotnessScore +
// hotnessKind are neutral integers/enums computed in the materialization layer (no framework signal).
export const RANKER_NEUTRAL_FIELDS = ["resolutionState", "matchKind", "file", "startLine", "startColumn", "unknownId", "hotnessScore", "hotnessKind"] as const;

const REQUIRED_CAVEATS = [
  "Static evidence only.",
  "Not runtime proof.",
  "Not safe-edit proof.",
  "Not a complete dependency graph.",
  "Unknown means not determined from available accepted artifacts. Unknown does not mean absence.",
  "Akasha calls no LLM and infers nothing; this is deterministic static context only.",
];

const STACKS = ["rust", "python", "typescript"] as const;
type Stack = (typeof STACKS)[number];

// ---------------------------------------------------------------------------
// IO helpers (read-only)
// ---------------------------------------------------------------------------

function resolveTarget(targetRoot: string): string {
  return path.isAbsolute(targetRoot) ? targetRoot : path.join(ROOT, targetRoot);
}
function readJson(fp: string): Json | null { if (!fs.existsSync(fp)) return null; try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return null; } }
function readNdjson(fp: string): Json[] { if (!fs.existsSync(fp)) return []; const t = fs.readFileSync(fp, "utf8").trim(); return t ? t.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []; }
function toRepoPath(p: string): string { return path.relative(ROOT, p).replace(/\\/g, "/"); }

/** Canonical JSON (sorted keys, no whitespace) for deterministic hashing. */
export function canonicalJson(value: any): string {
  return JSON.stringify(sortDeep(value));
}
function sortDeep(v: any): any {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === "object") {
    const out: Json = {};
    for (const k of Object.keys(v).sort()) out[k] = sortDeep(v[k]);
    return out;
  }
  return v;
}
export function sha256(text: string): string { return crypto.createHash("sha256").update(text, "utf8").digest("hex"); }

// ---------------------------------------------------------------------------
// Per-stack artifact loading
// ---------------------------------------------------------------------------

interface StackArtifacts {
  stack: Stack;
  mergedRoot: string;
  summary: Json | null;
  mergedRows: Json[];
}

function loadStack(targetRoot: string, stack: Stack): StackArtifacts | null {
  const mergedRoot = path.join(targetRoot, `language-substrate/${stack}/merged/v1`);
  if (!fs.existsSync(path.join(mergedRoot, "merged_substrate_summary.json"))) return null;
  return {
    stack,
    mergedRoot,
    summary: readJson(path.join(mergedRoot, "merged_substrate_summary.json")),
    mergedRows: readNdjson(path.join(mergedRoot, "merged_substrate_rows.ndjson")),
  };
}

function loadAllStacks(targetRoot: string): StackArtifacts[] {
  return STACKS.map((s) => loadStack(targetRoot, s)).filter((x): x is StackArtifacts => x !== null);
}

// renderState distinguishes "render-pack absent on disk" (a declared, legitimate state for a
// merged-substrate-only run) from "render-pack present but holds zero rays". Without it, an absent
// pack and a real empty pack both look like silent success.
export type RenderState = "present" | "absent_declared";
interface RenderArtifacts {
  dataRays: Json[];
  codeContexts: Json[];
  dataObjects: Json[];
  renderState: RenderState;
}
function loadRender(targetRoot: string): RenderArtifacts {
  const renderRoot = path.join(targetRoot, "render-pack/v1");
  const renderState: RenderState = fs.existsSync(renderRoot) ? "present" : "absent_declared";
  const inv = readJson(path.join(targetRoot, "data-inventory/akasha-data-objects.json"));
  const dataObjects = Array.isArray(inv) ? inv : Array.isArray((inv as any)?.dataObjects) ? (inv as any).dataObjects : Array.isArray((inv as any)?.objects) ? (inv as any).objects : [];
  return {
    dataRays: readNdjson(path.join(renderRoot, "render_data_rays.ndjson")),
    codeContexts: readNdjson(path.join(renderRoot, "data_ray_code_contexts.ndjson")),
    dataObjects,
    renderState,
  };
}

// ---------------------------------------------------------------------------
// VERIFIED TOPOLOGY (STEP 1) — statically derived only, no inferred content
// ---------------------------------------------------------------------------

function targetIdOf(targetRoot: string): string { return path.basename(targetRoot.replace(/[\\/]+$/, "")); }

export interface VerifiedTopology {
  schemaVersion: typeof READER_SCHEMA_VERSION;
  surface: "verified";
  targetId: string;
  canPresentAsCompleteGraph: false;
  renderState: RenderState;
  stacks: Array<{
    stack: Stack;
    syntaxEvidenceTier: any;
    semanticEvidenceTier: any;
    sourceMode: any;
    mergedRowCount: number;
    resolvedRowCount: number;
    counts: any;
  }>;
  resolvedSymbols: Array<{ stack: Stack; mergedId: string; file: string; name: string | null; kind: string | null; semanticSource: any; range: any }>;
  acceptedDataRays: Json[];
  acceptedDataObjectCount: number;
  provenCodeContextJoins: Array<{ dataRayId: any; sourceFilePath: any; enclosingSymbolId: any; enclosingSymbolName: any; codeContextEvidenceTier: any; substrateArtifact: any }>;
  sourceArtifacts: string[];
  caveats: string[];
}

export function readVerifiedTopology(targetRootInput: string): VerifiedTopology {
  const targetRoot = resolveTarget(targetRootInput);
  const stacks = loadAllStacks(targetRoot);
  const render = loadRender(targetRoot);

  const resolvedSymbols: VerifiedTopology["resolvedSymbols"] = [];
  for (const sa of stacks) {
    for (const row of sa.mergedRows) {
      const matched = row.matchKind === "exact_range_match" || row.matchKind === "overlap_range_match" || row.matchKind === "enclosing_range_match" || row.matchKind === "name_kind_match";
      if (matched && row.semantic?.resolutionState === "resolved") {
        resolvedSymbols.push({
          stack: sa.stack, mergedId: String(row.mergedId), file: String(row.file || ""),
          name: row.syntax?.observedName ?? null, kind: row.syntax?.kind ?? null,
          semanticSource: row.semantic?.source ?? null, range: row.syntax?.range ?? null,
        });
      }
    }
  }
  resolvedSymbols.sort((a, b) => (a.mergedId < b.mergedId ? -1 : a.mergedId > b.mergedId ? 1 : 0));

  const acceptedDataRays = [...render.dataRays].sort((a, b) => String(a.ray_id).localeCompare(String(b.ray_id)));
  const provenCodeContextJoins = render.codeContexts
    .filter((c) => c.codeContextLevel === "enclosing_symbol" && c.codeContextSubstrateBacked === true)
    .map((c) => ({ dataRayId: c.dataRayId, sourceFilePath: c.sourceFilePath, enclosingSymbolId: c.enclosingSymbolId, enclosingSymbolName: c.enclosingSymbolName, codeContextEvidenceTier: c.codeContextEvidenceTier, substrateArtifact: c.substrateArtifact }))
    .sort((a, b) => String(a.dataRayId).localeCompare(String(b.dataRayId)));

  return {
    schemaVersion: READER_SCHEMA_VERSION,
    surface: "verified",
    targetId: targetIdOf(targetRoot),
    canPresentAsCompleteGraph: false,
    renderState: render.renderState,
    stacks: stacks.map((sa) => ({
      stack: sa.stack,
      syntaxEvidenceTier: sa.summary?.syntaxEvidenceTier ?? null,
      semanticEvidenceTier: sa.summary?.semanticEvidenceTier ?? null,
      sourceMode: sa.summary?.sourceMode ?? null,
      mergedRowCount: sa.mergedRows.length,
      resolvedRowCount: sa.mergedRows.filter((r) => r.semantic?.resolutionState === "resolved").length,
      counts: sa.summary?.counts ?? null,
    })),
    resolvedSymbols,
    acceptedDataRays,
    acceptedDataObjectCount: render.dataObjects.length,
    provenCodeContextJoins,
    sourceArtifacts: [
      ...stacks.map((sa) => toRepoPath(path.join(sa.mergedRoot, "merged_substrate_rows.ndjson"))),
      toRepoPath(path.join(targetRoot, "render-pack/v1/render_data_rays.ndjson")),
      toRepoPath(path.join(targetRoot, "render-pack/v1/data_ray_code_contexts.ndjson")),
    ].sort(),
    caveats: [...REQUIRED_CAVEATS],
  };
}

// ---------------------------------------------------------------------------
// UNKNOWNS SURFACE (STEP 2) — addressable stop-points, deterministically ranked + grouped
// ---------------------------------------------------------------------------

export interface UnknownItem {
  schemaVersion: "akasha.unknown_item.v0";
  unknownId: string;
  targetId: string;
  language: any;          // metadata only; NEVER read by the ranker
  file: string;
  range: any;
  observedEvidence: { observedName: any; kind: any; syntaxSource: any; semanticSource: any };
  resolutionState: any;
  matchKind: any;
  syntaxEvidenceTier: any;
  semanticEvidenceTier: any;
  relatedDataRayIds: string[];
  relatedReviewIds: string[];
  relatedMergedRowIds: string[];
  reason: string;
  neighboringVerifiedRowIds: string[];
  // Neutral hotness tie-break (within role band only). Computed from proven object fan-in or
  // unresolved same-file DATA-gap density. NEVER from framework/adapter/table/method/source text.
  hotnessScore: number | null;
  hotnessKind: HotnessKind;
  relatedObjectIds: string[];            // proven related data objects (empty when none proven)
  relatedObjectRayCount: number | null;  // max accepted-ray fan-in over relatedObjectIds, else null
  sameFileDataGapCount: number | null;   // data_relevant_gap density in this file, else null
  // Universal role layer (prioritization metadata only; never proof).
  unknownRole: UnknownRole;
  roleSource: UnknownRoleSource;
  roleEvidenceRefs: string[];
  roleCaveats: string[];
  origin: "merged_row" | "dispatch_unknown" | "code_context_gap";
  caveats: string[];
}

/** Read the additive role sidecar (built by build-universal-unknown-roles-v0.ts). Read-only. */
export function readUnknownRoleSidecar(targetRoot: string): UnknownRoleRow[] {
  const fp = path.join(targetRoot, UNKNOWN_ROLE_SIDECAR_REL);
  if (!fs.existsSync(fp)) return [];
  const t = fs.readFileSync(fp, "utf8").trim();
  if (!t) return [];
  return t.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

function isUnknownRow(row: Json): boolean {
  const mk = row.matchKind;
  const rs = row.semantic?.resolutionState;
  if (mk === "unmatched_syntax" || mk === "unmatched_scip") return true;
  return rs === "unresolved" || rs === "external" || rs === "absent";
}

function reasonFor(row: Json): string {
  // Deterministic template from stack-neutral fields only (no framework strings).
  const mk = row.matchKind;
  const rs = row.semantic?.resolutionState;
  if (mk === "unmatched_syntax") return "syntactically observed, no semantic proof matched (unmatched_syntax)";
  if (mk === "unmatched_scip") return "semantic occurrence with no matched syntax observation (unmatched_scip)";
  if (rs === "unresolved") return "matched syntax, semantic resolution did not resolve to a local symbol (unresolved)";
  if (rs === "external") return "matched syntax, semantic resolution points outside the analyzed set (external)";
  if (rs === "absent") return "matched syntax, no semantic overlay present (absent)";
  return "addressable stop-point";
}

function buildUnknownItems(targetRoot: string): { items: UnknownItem[]; verifiedByFile: Map<string, string[]>; missingRoleCount: number; roleCount: number } {
  const stacks = loadAllStacks(targetRoot);
  const render = loadRender(targetRoot);
  const tId = targetIdOf(targetRoot);

  // Stack-neutral file+span linkage to accepted DATA rays (metadata only; not used in ranking).
  const dataRayByFile = new Map<string, string[]>();
  for (const c of render.codeContexts) {
    const f = String(c.sourceFilePath || "");
    if (!f) continue;
    const list = dataRayByFile.get(f) || [];
    if (c.dataRayId) list.push(String(c.dataRayId));
    dataRayByFile.set(f, list);
  }

  // ---- Neutral hotness inputs (proven only; no guessing) ----
  // rayToObject: accepted DATA ray -> its proven data object. fanInByObject: per-object accepted-ray
  // count from the reverse DATA-access index. objectsForRays maps a gap's PROVEN related ray set to
  // its proven object(s) — only sidecar-provided ray links count (the file-level fallback is NOT a
  // proven gap->object relationship and is never used to manufacture fan-in).
  const rayToObject = new Map<string, string>();
  for (const ray of render.dataRays) {
    const id = String(ray.ray_id || ray.rayId || "");
    const obj = String(ray.to_data_object_id || ray.target_data_object_id || "");
    if (id && obj) rayToObject.set(id, obj);
  }
  const fanInByObject = new Map<string, number>();
  try {
    const rev = buildReverseIndex(targetRoot);
    for (const [oid, entry] of Object.entries(rev.byDataObject)) fanInByObject.set(oid, (entry as any).rayIds.length);
  } catch { /* reverse index is optional; absence => fall through to density/null, never guess */ }
  const objectsForRays = (rayIds: string[] | undefined): string[] => {
    if (!rayIds || rayIds.length === 0) return [];
    const s = new Set<string>();
    for (const rid of rayIds) { const o = rayToObject.get(String(rid)); if (o) s.add(o); }
    return [...s].sort();
  };

  const verifiedByFile = new Map<string, string[]>();
  for (const sa of stacks) {
    for (const row of sa.mergedRows) {
      if (!isUnknownRow(row) && row.semantic?.resolutionState === "resolved") {
        const f = String(row.file || "");
        const list = verifiedByFile.get(f) || [];
        list.push(String(row.mergedId));
        verifiedByFile.set(f, list);
      }
    }
  }

  // Universal role sidecar (additive; built by build-universal-unknown-roles-v0.ts).
  const roleRows = readUnknownRoleSidecar(targetRoot);
  const roleById = new Map<string, UnknownRoleRow>();
  for (const r of roleRows) { const role = normalizeUnknownRole(r.unknownRole); if (role) roleById.set(String(r.unknownId), r); }

  let missingRoleCount = 0;
  const items: UnknownItem[] = [];
  const mergedIds = new Set<string>();
  for (const sa of stacks) {
    for (const row of sa.mergedRows) {
      if (!isUnknownRow(row)) continue;
      const file = String(row.file || "");
      const range = row.syntax?.range ?? row.semantic?.range ?? null;
      const neighbors = (verifiedByFile.get(file) || []).slice(0, 8);
      const unknownId = String(row.mergedId);
      mergedIds.add(unknownId);
      // Role join: sidecar role if present, else NEUTRAL conservative fallback (no framework strings).
      const sidecar = roleById.get(unknownId);
      const role: UnknownRole = sidecar ? normalizeUnknownRole(sidecar.unknownRole)! : deriveFallbackRole({ resolutionState: row.semantic?.resolutionState, matchKind: row.matchKind });
      const roleSource: UnknownRoleSource = sidecar ? sidecar.roleSource : "derived_fallback";
      if (!sidecar) missingRoleCount += 1;
      items.push({
        schemaVersion: "akasha.unknown_item.v0",
        unknownId,
        targetId: tId,
        language: sa.summary?.language ?? sa.stack, // metadata only; NEVER read by the ranker
        file,
        range,
        observedEvidence: { observedName: row.syntax?.observedName ?? null, kind: row.syntax?.kind ?? null, syntaxSource: row.syntax?.source ?? null, semanticSource: row.semantic?.source ?? null },
        resolutionState: row.semantic?.resolutionState ?? null,
        matchKind: row.matchKind ?? null,
        syntaxEvidenceTier: row.syntaxEvidenceTier ?? null,
        semanticEvidenceTier: row.semanticEvidenceTier ?? null,
        relatedDataRayIds: sidecar?.relatedDataRayIds?.length ? sidecar.relatedDataRayIds.slice().sort() : (dataRayByFile.get(file) || []).slice().sort(),
        relatedReviewIds: [],
        relatedMergedRowIds: [unknownId],
        reason: reasonFor(row),
        neighboringVerifiedRowIds: neighbors,
        // PROVEN related objects only: from the sidecar's ray links, NEVER the file-level fallback.
        relatedObjectIds: objectsForRays(sidecar?.relatedDataRayIds),
        hotnessScore: null, hotnessKind: "none", relatedObjectRayCount: null, sameFileDataGapCount: null,
        unknownRole: role,
        roleSource,
        roleEvidenceRefs: sidecar?.roleEvidenceRefs ?? [],
        roleCaveats: sidecar?.roleCaveats ?? [UNKNOWN_ROLE_CAVEAT],
        origin: "merged_row",
        caveats: [...REQUIRED_CAVEATS],
      });
    }
  }

  // Sidecar-only items (dispatch unknowns + code-context gaps) that have no merged row counterpart.
  for (const r of roleRows) {
    const unknownId = String(r.unknownId);
    if (mergedIds.has(unknownId)) continue;
    const role = normalizeUnknownRole(r.unknownRole);
    if (!role) continue;
    const file = String(r.file || "");
    items.push({
      schemaVersion: "akasha.unknown_item.v0",
      unknownId,
      targetId: tId,
      language: null,
      file,
      range: r.range ?? null,
      observedEvidence: { observedName: null, kind: r.origin ?? null, syntaxSource: null, semanticSource: null },
      resolutionState: r.resolutionStateHint ?? null,
      matchKind: null,
      syntaxEvidenceTier: null,
      semanticEvidenceTier: null,
      relatedDataRayIds: (r.relatedDataRayIds ?? []).slice().sort(),
      relatedReviewIds: [],
      relatedMergedRowIds: [],
      reason: role === "code_context_gap" ? "DATA ray present, enclosing symbol/code context not proven (code_context_gap)" : "DATA extraction stop-point not accepted as a DATA ray (data_relevant_gap)",
      neighboringVerifiedRowIds: (verifiedByFile.get(file) || []).slice(0, 8),
      relatedObjectIds: objectsForRays(r.relatedDataRayIds),
      hotnessScore: null, hotnessKind: "none", relatedObjectRayCount: null, sameFileDataGapCount: null,
      unknownRole: role,
      roleSource: r.roleSource,
      roleEvidenceRefs: r.roleEvidenceRefs ?? [],
      roleCaveats: r.roleCaveats ?? [UNKNOWN_ROLE_CAVEAT],
      origin: r.origin === "code_context_gap" ? "code_context_gap" : "dispatch_unknown",
      caveats: [...REQUIRED_CAVEATS],
    });
  }

  // ---- Finalize neutral hotness (second pass: same-file density needs the full item set) ----
  // Per-file count of data_relevant_gap items (already-classified DATA gaps; no table inferred).
  const drgCountByFile = new Map<string, number>();
  for (const it of items) if (it.unknownRole === "data_relevant_gap" && it.file) drgCountByFile.set(it.file, (drgCountByFile.get(it.file) || 0) + 1);
  for (const it of items) {
    if (it.relatedObjectIds.length > 0) {
      // A: proven related object fan-in. hotnessScore = max accepted-ray count over related objects.
      const counts = it.relatedObjectIds.map((id) => fanInByObject.get(id) ?? 0);
      it.relatedObjectRayCount = counts.length ? Math.max(...counts) : 0;
      it.hotnessScore = it.relatedObjectRayCount;
      it.hotnessKind = "related_object_fan_in";
      it.sameFileDataGapCount = null;
    } else if (it.unknownRole === "data_relevant_gap" && it.file) {
      // B: unresolved DATA-gap cluster density in the same file (no object guessed).
      it.sameFileDataGapCount = drgCountByFile.get(it.file) ?? 0;
      it.hotnessScore = it.sameFileDataGapCount;
      it.hotnessKind = "same_file_data_gap_density";
      it.relatedObjectRayCount = null;
    } else {
      // C: no neutral hotness signal -> null, sorts last in band, falls through to existing keys.
      it.hotnessScore = null;
      it.hotnessKind = "none";
      it.relatedObjectRayCount = null;
      it.sameFileDataGapCount = null;
    }
  }

  return { items, verifiedByFile, missingRoleCount, roleCount: roleRows.length };
}

// Secondary neutral bucket within a role band. Comparator reads ONLY RANKER_NEUTRAL_FIELDS + role.
function rankBucket(item: { resolutionState: any; matchKind: any }): number {
  if (item.resolutionState === "unresolved") return 0;
  if (item.matchKind === "unmatched_syntax") return 1;
  if (item.matchKind === "unmatched_scip") return 2;
  if (item.resolutionState === "external") return 3;
  if (item.resolutionState === "absent") return 4;
  return 5;
}
// ROLE-FIRST deterministic ranking. Reads ONLY: unknownRole, then hotnessScore/hotnessKind, then
// resolutionState/matchKind, then file, startLine, startColumn, unknownId. It never inspects
// stack-specific identifiers or source text — only the universal role + neutral ordering fields.
// Role band is ALWAYS primary: hotness never lifts a gap across a role boundary.
export function compareUnknowns(a: UnknownItem, b: UnknownItem): number {
  const ra = unknownRoleRank(a.unknownRole), rb = unknownRoleRank(b.unknownRole);
  if (ra !== rb) return ra - rb;
  // Within the role band: hotnessScore DESC, null LAST.
  const ha = a.hotnessScore, hb = b.hotnessScore;
  if (ha !== hb) {
    if (ha === null || ha === undefined) return 1;   // a null -> after b
    if (hb === null || hb === undefined) return -1;  // b null -> after a
    if (hb !== ha) return hb - ha;                   // higher score first
  }
  // Tie on score: stronger hotness kind first (fan-in < density < none).
  const ka = hotnessKindRank(a.hotnessKind), kb = hotnessKindRank(b.hotnessKind);
  if (ka !== kb) return ka - kb;
  const ba = rankBucket(a), bb = rankBucket(b);
  if (ba !== bb) return ba - bb;
  const fa = String(a.file), fb = String(b.file);
  if (fa !== fb) return fa < fb ? -1 : 1;
  const la = Number(a.range?.startLine ?? Number.MAX_SAFE_INTEGER), lb = Number(b.range?.startLine ?? Number.MAX_SAFE_INTEGER);
  if (la !== lb) return la - lb;
  const ca = Number(a.range?.startColumn ?? Number.MAX_SAFE_INTEGER), cb = Number(b.range?.startColumn ?? Number.MAX_SAFE_INTEGER);
  if (ca !== cb) return ca - cb;
  return a.unknownId < b.unknownId ? -1 : a.unknownId > b.unknownId ? 1 : 0;
}

export interface UnknownsSurface {
  schemaVersion: typeof READER_SCHEMA_VERSION;
  surface: "verified" | "verified_plus_inferred";
  targetId: string;
  canPresentAsCompleteGraph: false;
  rankingMode: "role_first" | "weaker_stack_neutral_fallback";
  rankingTieBreaks: string[];
  rankerNeutralFields: string[];
  rolePriorityOrder: string[];
  roleDistribution: Record<string, number>;
  missingRoleCount: number;
  roleSidecarPresent: boolean;
  totalUnknowns: number;        // full count in scope BEFORE truncation
  returnedUnknowns: number;     // count actually in `ranked` AFTER cap
  truncated: boolean;           // true when totalUnknowns > returnedUnknowns
  limit: number;                // effective cap applied (clamped to [1, MAX])
  scope: { kind: "file" | "module"; value: string } | null;
  renderState: RenderState;
  ranked: Array<UnknownItem & { rank: number; inferredAnnotations?: Json[] }>;
  groups: Array<{ file: string; parentModule: string; unknownIds: string[] }>;
  caveats: string[];
}

// Unbounded unknowns are the dominant serving-cost lever (the 70KB bomb). The surface is RANKED
// first (role-first), then truncated, so the most-relevant survive the cap. total + truncated are
// always reported so a caller can never mistake a truncated surface for a complete one.
export const UNKNOWNS_DEFAULT_LIMIT = 50;
export const UNKNOWNS_MAX_LIMIT = 500;
function clampLimit(n: number | undefined): number {
  const v = Number.isFinite(n as number) ? Math.floor(n as number) : UNKNOWNS_DEFAULT_LIMIT;
  return Math.max(1, Math.min(UNKNOWNS_MAX_LIMIT, v));
}

export function listUnknowns(
  targetRootInput: string,
  opts: { tier?: "verified" | "verified_plus_inferred"; limit?: number; scope?: { file?: string; module?: string } } = {},
): UnknownsSurface {
  const targetRoot = resolveTarget(targetRootInput);
  const tier = opts.tier === "verified_plus_inferred" ? "verified_plus_inferred" : "verified";
  const { items, missingRoleCount, roleCount } = buildUnknownItems(targetRoot);
  const render = loadRender(targetRoot);
  const rankedAll = [...items].sort(compareUnknowns);

  // Optional scope filter — filesystem facts only (exact file, or module = directory prefix).
  let scope: { kind: "file" | "module"; value: string } | null = null;
  let inScope = rankedAll;
  if (opts.scope?.file) {
    scope = { kind: "file", value: opts.scope.file };
    inScope = rankedAll.filter((it) => it.file === opts.scope!.file);
  } else if (opts.scope?.module) {
    const prefix = opts.scope.module.replace(/\/+$/, "");
    scope = { kind: "module", value: prefix };
    inScope = rankedAll.filter((it) => it.file === prefix || it.file.startsWith(`${prefix}/`));
  }

  // Rank FIRST (already sorted), THEN truncate — most-relevant survive the cap.
  const limit = clampLimit(opts.limit);
  const totalUnknowns = inScope.length;
  const truncated = totalUnknowns > limit;
  const ranked = inScope.slice(0, limit);

  // roleDistribution reflects the FULL in-scope set (pre-truncation) so a caller sees what was cut.
  const roleDistribution: Record<string, number> = { data_relevant_gap: 0, code_context_gap: 0, structural_gap: 0, external_or_noise: 0 };
  for (const it of inScope) roleDistribution[it.unknownRole] += 1;

  // Grouping by filesystem facts only (file -> parent directory). Over the RETURNED set.
  const groupMap = new Map<string, string[]>();
  for (const it of ranked) { const list = groupMap.get(it.file) || []; list.push(it.unknownId); groupMap.set(it.file, list); }
  const groups = [...groupMap.entries()].map(([file, unknownIds]) => ({ file, parentModule: file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ".", unknownIds }))
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

  const inferred = tier === "verified_plus_inferred" ? readInferred(targetRoot) : [];
  const inferredByUnknown = new Map<string, Json[]>();
  for (const ann of inferred) { const k = String(ann.unknownId); const list = inferredByUnknown.get(k) || []; list.push({ ...ann, tier: "ai_inferred" }); inferredByUnknown.set(k, list); }

  const rankedOut = ranked.map((it, idx) => {
    const base = { ...it, rank: idx };
    if (tier === "verified_plus_inferred") {
      const anns = inferredByUnknown.get(it.unknownId);
      if (anns && anns.length) (base as any).inferredAnnotations = anns.sort((a, b) => String(a.annotationId || "").localeCompare(String(b.annotationId || "")));
    }
    return base;
  });

  return {
    schemaVersion: READER_SCHEMA_VERSION,
    surface: tier,
    targetId: targetIdOf(targetRoot),
    canPresentAsCompleteGraph: false,
    rankingMode: roleCount > 0 ? "role_first" : "weaker_stack_neutral_fallback",
    rankingTieBreaks: ["unknownRole priority", "hotnessScore DESC (null last)", "hotnessKind priority", "resolutionState/matchKind bucket", "file", "startLine", "startColumn", "unknownId"],
    rankerNeutralFields: [...RANKER_NEUTRAL_FIELDS, "unknownRole"],
    rolePriorityOrder: ["data_relevant_gap", "code_context_gap", "structural_gap", "external_or_noise"],
    roleDistribution,
    missingRoleCount,
    roleSidecarPresent: roleCount > 0,
    totalUnknowns,
    returnedUnknowns: ranked.length,
    truncated,
    limit,
    scope,
    renderState: render.renderState,
    ranked: rankedOut,
    groups,
    caveats: [...REQUIRED_CAVEATS, ...(truncated ? [`Unknowns truncated: ${ranked.length} of ${totalUnknowns} returned (limit ${limit}). Raise limit or narrow scope for more.`] : [])],
  };
}

// ---------------------------------------------------------------------------
// /autocomplete (STEP 3) — deterministic scoped context packet, no LLM, no network
// ---------------------------------------------------------------------------

export type AutocompleteScope =
  | { kind: "unknownId"; value: string }
  | { kind: "file"; value: string }
  | { kind: "module"; value: string }
  | { kind: "symbol"; value: string }     // value = an exact symbol id (mergedId|resolvedSymbolId|enclosingSymbolId)
  | { kind: "location"; value: string }   // value = "path:line" or "path:line:col"
  | { kind: "dataRay"; value: string };

// Symbol-grain scoping is ID/range-based, NEVER substring-on-name (substring lets `getSession`
// match `getSessionToken` and lie). A symbol scope resolves to an enclosing span; we narrow to rows
// whose line falls inside it. If no clean span resolves, we fall back to file grain and DECLARE it
// via scopeGrain — we never claim symbol scope while silently serving the whole file.
function spanRange(r: Json): any { return r.syntax?.range ?? r.semantic?.range ?? null; }
function hasCleanSpan(rg: any): boolean {
  return rg && Number.isFinite(Number(rg.startLine)) && Number.isFinite(Number(rg.endLine)) && Number(rg.endLine) > Number(rg.startLine);
}
function lineInSpan(rg: any, span: { startLine: number; endLine: number }): boolean {
  const l = Number(rg?.startLine ?? NaN);
  return Number.isFinite(l) && l >= span.startLine && l <= span.endLine;
}
function unionSpan(ranges: any[]): { startLine: number; endLine: number } | null {
  const valid = ranges.filter((r) => r && Number.isFinite(Number(r.startLine)));
  if (!valid.length) return null;
  let sl = Infinity, el = -Infinity;
  for (const r of valid) { sl = Math.min(sl, Number(r.startLine)); el = Math.max(el, Number(r.endLine ?? r.startLine)); }
  return { startLine: sl, endLine: el };
}

export function autocomplete(targetRootInput: string, scope: AutocompleteScope): Json {
  const targetRoot = resolveTarget(targetRootInput);
  const verified = readVerifiedTopology(targetRoot);
  const { items, verifiedByFile } = buildUnknownItems(targetRoot);
  const render = loadRender(targetRoot);
  const ranked = [...items].sort(compareUnknowns);
  const allRows = loadAllStacks(targetRoot).flatMap((sa) => sa.mergedRows);

  // Resolve scope -> in-scope unknowns + in-scope files + (for symbol/location) an enclosing span.
  let selected: UnknownItem[] = [];
  let scopeFiles = new Set<string>();
  // Default grain is file. Symbol/location upgrade to "symbol" only when a clean span resolves.
  let scopeGrain: "symbol" | "file" = (scope.kind === "symbol" || scope.kind === "location") ? "file" : "file";
  let scopeResolved = false;
  let span: { startLine: number; endLine: number } | null = null;
  let resolvedSpan: { file: string; startLine: number; endLine: number } | null = null;

  if (scope.kind === "unknownId") {
    selected = ranked.filter((it) => it.unknownId === scope.value);
    selected.forEach((it) => scopeFiles.add(it.file));
  } else if (scope.kind === "file") {
    selected = ranked.filter((it) => it.file === scope.value);
    scopeFiles.add(scope.value);
  } else if (scope.kind === "module") {
    const prefix = scope.value.replace(/\/+$/, "");
    selected = ranked.filter((it) => it.file === prefix || it.file.startsWith(`${prefix}/`));
    selected.forEach((it) => scopeFiles.add(it.file));
  } else if (scope.kind === "symbol") {
    // EXACT id match only (mergedId | resolvedSymbolId | enclosingSymbolId). No substring, no name.
    const matches = allRows.filter((r) =>
      String(r.mergedId) === scope.value ||
      String(r.semantic?.resolvedSymbolId ?? "") === scope.value ||
      String(r.semantic?.enclosingSymbolId ?? "") === scope.value);
    if (matches.length) {
      const file = String(matches[0].file || "");
      scopeFiles.add(file);
      const u = unionSpan(matches.map(spanRange).filter(Boolean));
      if (u && hasCleanSpan(u)) {
        scopeGrain = "symbol"; scopeResolved = true; span = u; resolvedSpan = { file, ...u };
        selected = ranked.filter((it) => it.file === file && lineInSpan(it.range, u));
      } else {
        // resolved to a file but no clean enclosing span (e.g. AST-only token) -> declared file grain
        selected = ranked.filter((it) => it.file === file);
      }
    }
    // no id match -> scopeGrain stays "file", scopeResolved false, empty (declared, never substring-guessed)
  } else if (scope.kind === "location") {
    // "path:line[:col]" -> tightest resolved-symbol span in that file containing the line.
    const m = /^(.*?):(\d+)(?::(\d+))?$/.exec(scope.value);
    const file = m ? m[1] : scope.value;
    const line = m ? Number(m[2]) : NaN;
    scopeFiles.add(file);
    let best: { startLine: number; endLine: number } | null = null;
    for (const r of allRows) {
      if (String(r.file || "") !== file) continue;
      const rg = spanRange(r);
      if (!hasCleanSpan(rg)) continue;
      const s = { startLine: Number(rg.startLine), endLine: Number(rg.endLine) };
      if (Number.isFinite(line) && line >= s.startLine && line <= s.endLine) {
        if (!best || (s.endLine - s.startLine) < (best.endLine - best.startLine)) best = s;
      }
    }
    if (best) {
      scopeGrain = "symbol"; scopeResolved = true; span = best; resolvedSpan = { file, ...best };
      selected = ranked.filter((it) => it.file === file && lineInSpan(it.range, best!));
    } else {
      // no enclosing resolved symbol at that location -> declared file grain
      selected = ranked.filter((it) => it.file === file);
    }
  } else if (scope.kind === "dataRay") {
    const ctx = render.codeContexts.filter((c) => String(c.dataRayId) === scope.value);
    ctx.forEach((c) => scopeFiles.add(String(c.sourceFilePath || "")));
    selected = ranked.filter((it) => scopeFiles.has(it.file));
  }

  // Neighbors stay file-co-located (existing join; this is narrowing, not new call-graph traversal).
  const verifiedNeighbors = [...scopeFiles].flatMap((f) => verifiedByFile.get(f) || []).sort();
  // When a symbol span resolved, narrow code-contexts/rays to the span; else keep file grain.
  const ctxInScope = (c: Json): boolean => scopeFiles.has(String(c.sourceFilePath || "")) && (!span || lineInSpan(c.sourceLocation, span));
  const inSpanRayIds = new Set(render.codeContexts.filter(ctxInScope).map((c) => String(c.dataRayId)));
  const relevantDataRays = render.dataRays.filter((r) => {
    if (!scopeFiles.has(String(r.from_file_ref || ""))) return false;
    return span ? inSpanRayIds.has(String(r.ray_id)) : true;
  }).sort((a, b) => String(a.ray_id).localeCompare(String(b.ray_id)));
  const relevantCodeContexts = render.codeContexts.filter(ctxInScope)
    .map((c) => ({ dataRayId: c.dataRayId, sourceFilePath: c.sourceFilePath, codeContextLevel: c.codeContextLevel, enclosingSymbolId: c.enclosingSymbolId ?? null, codeContextSubstrateBacked: c.codeContextSubstrateBacked === true, substrateEvidenceTier: c.substrateEvidenceTier ?? null }))
    .sort((a, b) => String(a.dataRayId).localeCompare(String(b.dataRayId)));
  const provenEnclosing = relevantCodeContexts.filter((c) => c.enclosingSymbolId && c.codeContextSubstrateBacked);

  // Build packet content (deterministic; NO timestamp, NO randomness, NO inferred content).
  const content = {
    schemaVersion: "akasha.autocomplete_packet.v0",
    targetId: verified.targetId,
    scope: { kind: scope.kind, value: scope.value },
    // scopeGrain is the HONEST grain actually served: "symbol" only when a real enclosing span
    // resolved; "file" otherwise (incl. declared fallback when a symbol/location couldn't resolve a
    // clean span). Never claims symbol grain while serving the whole file.
    scopeGrain,
    scopeResolved,
    resolvedSpan,
    renderState: render.renderState,
    canPresentAsCompleteGraph: false as const,
    notInferring: "Akasha is not inferring. This packet is deterministic static context only; any fill is the calling agent's own inference and must be written to the ai_inferred tier.",
    scopeFiles: [...scopeFiles].filter(Boolean).sort(),
    selectedUnknowns: selected.map((it) => ({
      unknownId: it.unknownId, file: it.file, range: it.range, resolutionState: it.resolutionState, matchKind: it.matchKind,
      observedEvidence: it.observedEvidence, reason: it.reason,
      unknownRole: it.unknownRole, roleSource: it.roleSource, roleEvidenceRefs: it.roleEvidenceRefs, roleCaveats: it.roleCaveats,
      relatedDataRayIds: it.relatedDataRayIds,
      whyRankedHere: `role=${it.unknownRole} (priority ${unknownRoleRank(it.unknownRole)}), then neutral order by resolutionState/matchKind, file, span, unknownId`,
    })).sort((a, b) => a.unknownId < b.unknownId ? -1 : 1),
    observedUnresolvedEvidence: selected.map((it) => ({ unknownId: it.unknownId, observedName: it.observedEvidence.observedName, kind: it.observedEvidence.kind, syntaxSource: it.observedEvidence.syntaxSource, semanticSource: it.observedEvidence.semanticSource })).sort((a, b) => a.unknownId < b.unknownId ? -1 : 1),
    verifiedNeighboringSymbolIds: verifiedNeighbors,
    nearbyResolvedRowCount: verifiedNeighbors.length,
    relevantDataRays: relevantDataRays.map((r) => ({ ray_id: r.ray_id, from_file_ref: r.from_file_ref, to_data_object_id: r.to_data_object_id ?? r.target_data_object_id ?? null, operation: r.operation ?? r.operation_kind ?? null, substrateBacked: r.substrateBacked === true })),
    relevantDataObjectIds: relevantDataRays.map((r) => String(r.to_data_object_id ?? r.target_data_object_id ?? "")).filter(Boolean).sort(),
    relevantCodeContexts,
    enclosingSymbolsIfProven: provenEnclosing.map((c) => ({ dataRayId: c.dataRayId, enclosingSymbolId: c.enclosingSymbolId, substrateEvidenceTier: c.substrateEvidenceTier })),
    sourceArtifacts: verified.sourceArtifacts,
    caveats: [...REQUIRED_CAVEATS, UNKNOWN_ROLE_CAVEAT],
  };
  const packetHash = sha256(canonicalJson(content));
  return { ...content, packetId: packetHash, packetHash };
}

// ---------------------------------------------------------------------------
// ai_inferred WRITE-BACK (STEP 4) + tier selector (STEP 5)
// ---------------------------------------------------------------------------

export interface InferredInput {
  targetId?: string;
  unknownId: string;
  inferredValue: any;
  inferenceKind?: string;
  agentId?: string;
  modelId?: string;
  timestamp: string;          // injected by caller; reader never reads the clock
  sourcePacketHash?: string;
}

export function readInferred(targetRootInput: string): Json[] {
  const targetRoot = resolveTarget(targetRootInput);
  return readNdjson(path.join(targetRoot, INFERRED_SIDECAR_REL));
}

/**
 * Append an ai_inferred annotation to the SEPARATE sidecar. NEVER touches merged/render/DATA
 * artifacts. The annotation copies file/span from the original unknown and is hard-stamped
 * verified:false / accepted:false / dataEvidenceSubstrateBacked:false / provenance:ai_inferred.
 */
export function writeInferred(targetRootInput: string, input: InferredInput): Json {
  const targetRoot = resolveTarget(targetRootInput);
  const { items } = buildUnknownItems(targetRoot);
  const unknown = items.find((it) => it.unknownId === input.unknownId);
  if (!unknown) throw new Error(`Unknown not addressable: ${input.unknownId}`);
  const annotation: Json = {
    schemaVersion: INFERRED_SCHEMA_VERSION,
    annotationId: sha256(`${unknown.targetId}:${input.unknownId}:${input.timestamp}:${canonicalJson(input.inferredValue)}`),
    targetId: input.targetId || unknown.targetId,
    unknownId: input.unknownId,
    file: unknown.file,             // copied from original unknown
    range: unknown.range,           // copied from original unknown
    inferredValue: input.inferredValue,
    inferenceKind: input.inferenceKind || "agent_fill",
    provenance: "ai_inferred",
    agentId: input.agentId ?? null,
    modelId: input.modelId ?? null,
    timestamp: input.timestamp,
    sourcePacketHash: input.sourcePacketHash ?? null,
    dataEvidenceSubstrateBacked: false,
    verified: false,
    accepted: false,
    caveats: [
      "ai_inferred: produced by an external agent/model, NOT by Akasha and NOT static evidence.",
      "Annotates an unknown; does not replace it; never enters verified output; never an accepted DATA ray.",
      ...REQUIRED_CAVEATS,
    ],
  };
  const sidecar = path.join(targetRoot, INFERRED_SIDECAR_REL);
  fs.mkdirSync(path.dirname(sidecar), { recursive: true });
  const existing = readNdjson(sidecar);
  existing.push(annotation);
  fs.writeFileSync(sidecar, `${existing.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
  return annotation;
}

// ---------------------------------------------------------------------------
// CLI (for tests + real-target validation; emits JSON to stdout)
// ---------------------------------------------------------------------------

function cli(): void {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const cmd = argv[0];
  const arg = (name: string): string | undefined => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const target = arg("--target") || "";
  if (!cmd) { console.log("usage: <verified|unknowns|autocomplete|write-inferred|read-inferred> --target <dir> [...]"); return; }
  if (cmd === "verified") { console.log(canonicalJson(readVerifiedTopology(target))); return; }
  if (cmd === "unknowns") { console.log(canonicalJson(listUnknowns(target, { tier: (arg("--tier") as any) || "verified" }))); return; }
  if (cmd === "autocomplete") {
    const scope: AutocompleteScope = { kind: (arg("--scope-kind") as any) || "file", value: arg("--scope-value") || "" };
    console.log(canonicalJson(autocomplete(target, scope))); return;
  }
  if (cmd === "write-inferred") {
    const ann = writeInferred(target, { unknownId: arg("--unknown-id") || "", inferredValue: arg("--value") || "external-agent-fill", inferenceKind: arg("--kind") || "agent_fill", timestamp: arg("--timestamp") || "2026-01-01T00:00:00.000Z", sourcePacketHash: arg("--packet-hash") });
    console.log(canonicalJson(ann)); return;
  }
  if (cmd === "read-inferred") { console.log(canonicalJson(readInferred(target))); return; }
  throw new Error(`Unknown command: ${cmd}`);
}

const invokedDirect = (() => { try { return process.argv[1] && /mcp-topology-reader-v0.(ts|cjs|mjs)$/.test(process.argv[1]); } catch { return false; } })();
if (invokedDirect) cli();
