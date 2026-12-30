// Akasha Autocomplete Inference Loop v0 — FRAMEWORK-NEUTRAL loop core.
//
// propose hot DATA gaps -> user selects -> EXTERNAL agent/LLM fills -> ai_inferred sidecar ONLY ->
// verified_plus_inferred readback (opt-in) -> sidecar-blind verification rescan -> read-only compare
// (independent verified result vs inferred fill) -> user choice (promote verified scan / keep / discard).
//
// LOAD-BEARING INVARIANT: inference becomes verified ONLY if an independent static rescan proves the
// same fact from source — never because a user/agent liked it. Akasha calls NO LLM and infers nothing.
// This core writes ONLY the ai_inferred sidecar; it never touches accepted rays / inventory / reverse
// index / verified topology / verified ranker, and the verifier/rescan never reads the sidecar.
//
// Neutrality: this core contains NO framework-specific strings. Table identity is an opaque string
// supplied by the external agent (inferred) or read from already-accepted verified rays (proven); all
// framework logic stays in the existing adapters/resolvers.

import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { listUnknowns, readInferred, readVerifiedTopology, INFERRED_SIDECAR_REL, INFERRED_SCHEMA_VERSION } from "./mcp-topology-reader-v0";
import { promoteCurrent, type DogfoodRunStatus } from "./dogfood-current-contract-v0";
import { makeTableLinkGapId } from "./change-criterion-context-pack-v0";

type Json = Record<string, any>;
const ROOT = process.cwd();
export const LOOP_VERSION = "akasha.autocomplete_inference_loop.v0" as const;

const PROPOSALS_DEFAULT = 10;
const PROPOSALS_MAX = 50;

// ---- Sidecar-only status model (STEP 4). These NEVER appear in any verified artifact. ----
export const FILL_STATUSES = [
  "ai_inferred_pending_review",
  "ai_inferred_saved",
  "verification_requested",
  "verified_by_rescan_source_changed",
  "verified_by_rescan_same_source_new_extractor",
  "verified_by_rescan_same_evidence",
  "contradicted_by_rescan",
  "still_unproven_same_evidence",
  "still_unproven_after_rescan",
  "stale_after_rescan",
  "superseded_by_verified",
  "discarded_by_user",
] as const;
export type FillStatus = typeof FILL_STATUSES[number];

const CAVEATS = [
  "ai_inferred: produced by an external agent/model, NOT by Akasha and NOT static evidence. verified:false, accepted:false.",
  "Inference becomes verified ONLY via an independent static rescan that proves the same fact from source; never because it was selected/liked.",
  "Static evidence only. Unknown=analysis stopped, not absence. canPresentAsCompleteGraph:false.",
];

function resolveTarget(t: string): string { return path.isAbsolute(t) ? t : path.join(ROOT, t); }
function readJson(fp: string): Json | null { if (!fs.existsSync(fp)) return null; try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return null; } }
function readNdjson(fp: string): Json[] { if (!fs.existsSync(fp)) return []; const t = fs.readFileSync(fp, "utf8").trim(); return t ? t.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []; }
function sha(s: string): string { return crypto.createHash("sha256").update(s, "utf8").digest("hex").slice(0, 32); }
function normTable(s: any): string { const v = String(s || "").trim().toLowerCase(); return v.includes(".") ? v.slice(v.lastIndexOf(".") + 1) : v; }

// ---- Source identity (STEP 5). File-level content hash keyed by file_path (robust when a dispatch
// gap has no usable span). repoRoot is the source clone/working tree; null when source is unavailable.
function fileSourceHash(repoRoot: string | null, file: string): string | null {
  if (!repoRoot || !file) return null;
  const fp = path.join(repoRoot, file);
  if (!fs.existsSync(fp)) return null;
  try { return sha(fs.readFileSync(fp, "utf8")); } catch { return null; }
}

// ---- Run identity (provenance labels; staleness keys off source_hash, not these). ----
function runIdentity(targetRoot: string): { repo_id: string; scan_run_id: string; commit_sha: string } {
  const manifest = readJson(path.join(targetRoot, "repo-scan-manifest.v0.json")) || {};
  const repo_id = path.basename(targetRoot.replace(/[\\/]+$/, ""));
  const scan_run_id = String(manifest.generatedAt || manifest.scanRunId || "unknown_run");
  const commit_sha = String(manifest.commitSha || manifest.commit || (manifest.repo && manifest.repo.commitSha) || "local_snapshot");
  return { repo_id, scan_run_id, commit_sha };
}

// Site-aware index of accepted (verified) rays: file -> [{ line, table }], where line is the call
// site line from the code-context join (or null when only file-grain is known). Read-only over
// verified artifacts. Used to compare the verifier result AT THE MAPPED CALL SITE, not file-wide.
interface VerifiedSite { line: number | null; table: string }
function acceptedSitesByFile(targetRoot: string): Map<string, VerifiedSite[]> {
  const rays = readNdjson(path.join(targetRoot, "render-pack/v1/render_data_rays.ndjson"));
  const ctxs = readNdjson(path.join(targetRoot, "render-pack/v1/data_ray_code_contexts.ndjson"));
  const lineByRay = new Map<string, number>();
  for (const c of ctxs) { const l = Number(c.sourceLocation?.startLine ?? c.startLine); if (Number.isFinite(l)) lineByRay.set(String(c.dataRayId), l); }
  const m = new Map<string, VerifiedSite[]>();
  for (const r of rays) {
    const f = String(r.from_file_ref || "");
    if (!f) continue;
    const t = normTable(r.to_qualified_name || r.to_object_name || r.target_object_name || r.to_data_object_id);
    if (!t) continue;
    const line = lineByRay.has(String(r.ray_id)) ? lineByRay.get(String(r.ray_id))! : null;
    (m.get(f) || m.set(f, []).get(f)!).push({ line, table: t });
  }
  return m;
}
// The verified table proven AT a gap's site: a same-file ray within ±2 lines of the gap span (or
// file-grain when neither carries a line). Returns the proven table or null (abstain at this site).
function verifiedTableAtSite(sites: VerifiedSite[] | undefined, span: any, inferred: string): { proven: string | null; mapped: boolean } {
  if (!sites || sites.length === 0) return { proven: null, mapped: false };
  const gapLine = Number(span?.startLine);
  const haveGapLine = Number.isFinite(gapLine);
  const near = sites.filter((s) => s.line !== null && haveGapLine ? Math.abs((s.line as number) - gapLine) <= 2 : (s.line === null || !haveGapLine));
  const pool = near.length ? near : (haveGapLine ? [] : sites);
  if (pool.length === 0) return { proven: null, mapped: false };
  const tables = new Set(pool.map((s) => s.table));
  if (inferred && tables.has(inferred)) return { proven: inferred, mapped: true };
  return { proven: [...tables].sort()[0], mapped: true };
}

// =================================================================================================
// STEP 2 — PROPOSAL PACKET over hotness-ranked data_relevant_gaps.
// =================================================================================================
export interface ProposalOpts { limit?: number; repoRoot?: string | null }
export function buildProposals(targetInput: string, opts: ProposalOpts = {}): Json {
  const targetRoot = resolveTarget(targetInput);
  const limit = Math.max(1, Math.min(PROPOSALS_MAX, Math.floor(opts.limit ?? PROPOSALS_DEFAULT)));
  const repoRoot = opts.repoRoot === undefined ? defaultRepoRoot(targetRoot) : opts.repoRoot;
  const id = runIdentity(targetRoot);
  const u = listUnknowns(targetRoot, { tier: "verified", limit: 500 });
  // v0 scope: ONLY data_relevant_gap fills, hottest first (the ranker already ordered them).
  const drg = u.ranked.filter((r: any) => r.unknownRole === "data_relevant_gap").slice(0, limit);
  const proposals = drg.map((it: any) => {
    const file = String(it.file || "");
    const span = it.range || null;
    const source_hash = fileSourceHash(repoRoot, file);
    const proposalId = `proposal:${sha(`${id.repo_id}:${id.commit_sha}:${it.unknownId}`)}`;
    return {
      proposalId,
      unknownId: it.unknownId,
      repo_id: id.repo_id, scan_run_id: id.scan_run_id, commit_sha: id.commit_sha,
      file_path: file, span, source_hash,
      unknownRole: it.unknownRole, hotnessScore: it.hotnessScore ?? null, hotnessKind: it.hotnessKind ?? "none",
      whyItMatters: it.hotnessKind === "same_file_data_gap_density"
        ? `${it.hotnessScore ?? 0} DATA gaps cluster in this file (unresolved DATA-gap density).`
        : it.hotnessKind === "related_object_fan_in"
        ? `Relates to a data object touched by ${it.hotnessScore ?? 0} accepted rays (fan-in).`
        : "DATA-relevant stop-point.",
      whatAkashaVerified: {
        verifiedNeighborCount: (it.neighboringVerifiedRowIds || []).length,
        relatedDataObjectIds: (it.relatedObjectIds || []).slice(0, 4),
        sameFileAcceptedRayCount: (it.relatedDataRayIds || []).length,
        reason: it.reason,
      },
      whatAkashaDoesNotKnow: "exact table/data-object target for this DATA-relevant gap (no accepted ray proves it).",
      suggestedFillType: "inferred_table_target",
      canPresentAsCompleteGraph: false as const,
    };
  });
  return {
    schemaVersion: "akasha.autocomplete_proposals.v0",
    surface: "autocomplete_proposals",
    targetId: id.repo_id, repo_id: id.repo_id, scan_run_id: id.scan_run_id, commit_sha: id.commit_sha,
    totalDataRelevantGaps: u.roleDistribution?.data_relevant_gap ?? drg.length,
    returned: proposals.length,
    defaultLimit: PROPOSALS_DEFAULT, maxLimit: PROPOSALS_MAX,
    proposals,
    contract: "Akasha is NOT inferring. Each proposal is a hot DATA gap. An external agent may fill the table target; the fill is stored ONLY in ai_inferred and is verified ONLY by a later independent static rescan.",
    canPresentAsCompleteGraph: false,
    caveats: CAVEATS,
  };
}

function defaultRepoRoot(targetRoot: string): string | null {
  // Best-effort source working tree for source_hash (read-only). Never required.
  // Prefer the scan manifest's recorded source path (handles local fixtures + clones uniformly).
  const manifest = readJson(path.join(targetRoot, "repo-scan-manifest.v0.json"));
  const wt = manifest?.repo?.workingTreePath;
  if (wt && fs.existsSync(wt)) return wt;
  const repoId = path.basename(targetRoot.replace(/[\\/]+$/, ""));
  const cache = path.join(ROOT, ".tmp", "repo-source-cache", repoId);
  if (fs.existsSync(cache)) return cache;
  const tmp = path.join(ROOT, "topology", "repos");
  try { const m = fs.readdirSync(tmp).find((d) => d.startsWith(`.tmp-repo-source-cache-${repoId}`)); if (m) return path.join(tmp, m); } catch { /* ignore */ }
  return null;
}

// =================================================================================================
// STEP 3 — FILL (sidecar-only). Does NOT validate the guess; writes ONLY ai_inferred.
// =================================================================================================
export interface FillInput {
  proposalId: string; unknownId: string;
  repo_id?: string; scan_run_id?: string; commit_sha?: string;
  file_path?: string; span?: any; source_hash?: string | null;
  inferredTableName?: string | null; inferredDataObjectId?: string | null;
  rationale?: string; confidence?: string; agentId?: string; modelId?: string;
  created_at: string;                  // caller-supplied; Akasha never reads the clock
  fillType?: "inferred_table_target" | "table_link_target";
  // ---- table_link class (dark-star discovery target -> concrete site→table claim). SITE IS REQUIRED. ----
  site?: { file?: string; line?: number };
  dataObjectId?: string;               // the target data object for a table_link proposal
  save?: boolean;                      // true => ai_inferred_saved, else ai_inferred_pending_review
}

// The fields a table_link proposal MUST include (the table alone is never a gap — a concrete site is required).
export const TABLE_LINK_PROPOSALS_MUST_INCLUDE = ["site.file", "site.line", "dataObjectId"] as const;
export class TableLinkSiteRequiredError extends Error {
  readonly code = "table_link_site_required";
  readonly proposals_must_include = TABLE_LINK_PROPOSALS_MUST_INCLUDE;
  constructor(missing: string[]) {
    super(`table_link proposal is missing required site fields: ${missing.join(", ")}. proposals_must_include: ${TABLE_LINK_PROPOSALS_MUST_INCLUDE.join(", ")} (the table alone is never a gap — a concrete file:line site is required).`);
    this.name = "TableLinkSiteRequiredError";
  }
}

export function fillInferred(targetInput: string, input: FillInput): Json {
  if (input.fillType && input.fillType !== "inferred_table_target" && input.fillType !== "table_link_target") throw new Error(`v0 supports only inferred_table_target | table_link_target fills (got ${input.fillType})`);
  const targetRoot = resolveTarget(targetInput);
  const id = runIdentity(targetRoot);
  const isTableLink = input.fillType === "table_link_target";

  let file: string; let range: any; let fillClass: "inferred_table_target" | "table_link_target";
  if (isTableLink) {
    // table_link: a dark-star discovery target becomes a concrete site→table claim. NO unknown-row gate;
    // instead the SITE is mandatory and enforced at write time (typed rejection naming the missing fields).
    const siteFile = input.site?.file || input.file_path || "";
    const siteLine = Number(input.site?.line ?? input.span?.startLine);
    const missing: string[] = [];
    if (!siteFile) missing.push("site.file");
    if (!Number.isFinite(siteLine)) missing.push("site.line");
    if (!input.dataObjectId) missing.push("dataObjectId");
    if (missing.length) throw new TableLinkSiteRequiredError(missing);
    file = siteFile; range = { startLine: siteLine, endLine: siteLine }; fillClass = "table_link_target";
  } else {
    // data_relevant_gap: the unknownId must be an addressable data_relevant_gap (unchanged v0 gate).
    const u = listUnknowns(targetRoot, { tier: "verified", limit: 500 });
    const item: any = u.ranked.find((r: any) => r.unknownId === input.unknownId);
    if (!item) throw new Error(`Unknown not addressable: ${input.unknownId}`);
    if (item.unknownRole !== "data_relevant_gap") throw new Error(`v0 only fills data_relevant_gap (got ${item.unknownRole} for ${input.unknownId})`);
    file = input.file_path || String(item.file || "");
    range = item.range ?? input.span ?? null; fillClass = "inferred_table_target";
  }

  const inferredDataObjectId = isTableLink ? (input.dataObjectId ?? null) : (input.inferredDataObjectId ?? null);
  const inferredTableName = input.inferredTableName ?? null;
  const gap_id = isTableLink ? makeTableLinkGapId(String(inferredDataObjectId), file, Number(range.startLine)) : undefined;
  const annotation: Json = {
    schemaVersion: INFERRED_SCHEMA_VERSION,
    annotationId: `aifill:${sha(`${id.repo_id}:${input.unknownId || gap_id || ""}:${input.created_at}:${inferredTableName || inferredDataObjectId || ""}`)}`,
    loopVersion: LOOP_VERSION,
    proposalId: input.proposalId,
    targetId: id.repo_id,
    unknownId: input.unknownId,
    ...(gap_id ? { gap_id } : {}),
    // source identity / staleness keys
    repo_id: id.repo_id, scan_run_id: input.scan_run_id || id.scan_run_id, commit_sha: input.commit_sha || id.commit_sha,
    file, range,
    source_hash: input.source_hash ?? fileSourceHash(defaultRepoRoot(targetRoot), file),
    // the fill itself (opaque table string — no framework logic here). Same aifill: dialect for both classes,
    // so the EXISTING verifiedTableAtSite/compareAfterRescan status machine confirms table_link unchanged.
    fillType: fillClass,
    fillClass: isTableLink ? "table_link" : "data_relevant_gap",
    inferredTableName,
    inferredDataObjectId,
    inferredValue: inferredTableName ?? inferredDataObjectId ?? null,
    rationale: input.rationale ?? null,
    confidence: input.confidence ?? null,
    inferenceKind: "agent_fill",
    provenance: "ai_inferred",
    agentId: input.agentId ?? null,
    modelId: input.modelId ?? null,
    created_at: input.created_at, timestamp: input.created_at,
    // hard moat stamps
    verified: false, accepted: false, dataEvidenceSubstrateBacked: false,
    status: input.save ? "ai_inferred_saved" : "ai_inferred_pending_review" as FillStatus,
    canPresentAsCompleteGraph: false,
    caveats: CAVEATS,
  };
  appendSidecar(targetRoot, annotation);
  return annotation;
}

function sidecarPath(targetRoot: string): string { return path.join(targetRoot, INFERRED_SIDECAR_REL); }
function appendSidecar(targetRoot: string, annotation: Json): void {
  const fp = sidecarPath(targetRoot);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const existing = readNdjson(fp);
  existing.push(annotation);
  fs.writeFileSync(fp, `${existing.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}
function rewriteSidecar(targetRoot: string, rows: Json[]): void {
  const fp = sidecarPath(targetRoot);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, rows.length ? `${rows.map((r) => JSON.stringify(r)).join("\n")}\n` : "", "utf8");
}

// Loop fills are those carrying loopVersion; plain write_inferred annotations are left untouched.
function loopFills(targetRoot: string): Json[] { return readInferred(targetRoot).filter((a) => a.loopVersion === LOOP_VERSION); }

// =================================================================================================
// READBACK / status surface (sidecar-only).
// =================================================================================================
// A fill is PENDING until its verification reaches a terminal verdict (verified/contradicted/stale).
function isPendingFillStatus(status: string): boolean { return !/^(verified_by_rescan|contradicted_by_rescan|stale_after_rescan)/.test(String(status || "")); }
export function listInferredStatus(targetInput: string): Json {
  const targetRoot = resolveTarget(targetInput);
  const raw = loopFills(targetRoot);
  const fills = raw.map((a) => ({
    annotationId: a.annotationId, proposalId: a.proposalId, unknownId: a.unknownId, file: a.file, range: a.range ?? null,
    fillClass: a.fillClass ?? "data_relevant_gap",
    inferredTableName: a.inferredTableName ?? null, confidence: a.confidence ?? null, rationale: a.rationale ?? null,
    status: a.status, provenance: "ai_inferred", verified: false, accepted: false,
    source_hash: a.source_hash ?? null, source_changed: a.source_changed ?? null, extractor_changed: a.extractor_changed ?? null,
    canPresentAsCompleteGraph: false,
  }));
  // Cell 5 (D4 interim carrier): pending count per registry class, joined from the fill class. NOTE: this
  // covers fill_inferred classes (data_relevant_gap/table_link); call-site aiprop proposals carry a
  // synchronous verdict at propose time and are not loop fills.
  const pending_by_class: Record<string, number> = {};
  for (const a of raw) if (isPendingFillStatus(String(a.status))) { const c = String(a.fillClass ?? "data_relevant_gap"); pending_by_class[c] = (pending_by_class[c] ?? 0) + 1; }
  return { schemaVersion: "akasha.autocomplete_inferred_status.v0", surface: "inferred_status", targetId: path.basename(targetRoot), tier: "ai_inferred", fills, grouped: { pending_by_class }, canPresentAsCompleteGraph: false, caveats: CAVEATS };
}

// =================================================================================================
// STEP 6/7 — VERIFICATION RESCAN COMPARE (read-only). The verifier result is the INDEPENDENT verified
// scan; the inferred fill is NEVER an input to it. We only READ both sides and assign a status.
// =================================================================================================
export interface CompareOpts { verifiedTarget?: string; repoRoot?: string | null; extractor_changed?: boolean; scan_config_changed?: boolean }
export function compareAfterRescan(targetInput: string, opts: CompareOpts = {}): Json {
  const targetRoot = resolveTarget(targetInput);
  const verifiedRoot = resolveTarget(opts.verifiedTarget || targetInput);
  const repoRoot = opts.repoRoot === undefined ? defaultRepoRoot(verifiedRoot) : opts.repoRoot;
  const byFile = acceptedSitesByFile(verifiedRoot);
  const extractor_changed = opts.extractor_changed === true;
  const scan_config_changed = opts.scan_config_changed === true;

  const fills = loopFills(targetRoot);
  const results: Json[] = [];
  const allRows = readInferred(targetRoot);
  const updateById = new Map<string, Json>();

  for (const fill of fills) {
    const file = String(fill.file || "");
    const currentHash = fileSourceHash(repoRoot, file);
    // 1. staleness: a stored source_hash that no longer matches (or a vanished file) => unsafe mapping.
    const source_changed = Boolean(fill.source_hash && currentHash && fill.source_hash !== currentHash);
    const fileVanished = Boolean(repoRoot && fill.source_hash && currentHash === null);
    let status: FillStatus;
    let provenTable: string | null = null;
    if (fileVanished || (source_changed && !byFile.has(file))) {
      // source moved/changed and we can't safely re-map the span to the same code => STALE, not
      // "contradicted" and not "still unproven" (never compare a guess against the wrong code).
      status = "stale_after_rescan";
    } else {
      // 2. what did the INDEPENDENT verified scan prove AT THIS SITE (span-aware)?
      const inferred = normTable(fill.inferredTableName || fill.inferredDataObjectId || fill.inferredValue);
      const at = verifiedTableAtSite(byFile.get(file), fill.range, inferred);
      if (at.mapped && at.proven) {
        if (at.proven === inferred) {
          provenTable = at.proven;
          status = source_changed ? "verified_by_rescan_source_changed"
            : (extractor_changed || scan_config_changed) ? "verified_by_rescan_same_source_new_extractor"
            : "verified_by_rescan_same_evidence";
        } else {
          provenTable = at.proven;
          status = "contradicted_by_rescan";
        }
      } else {
        status = (source_changed || extractor_changed || scan_config_changed) ? "still_unproven_after_rescan" : "still_unproven_same_evidence";
      }
    }
    const isVerified = status.startsWith("verified_by_rescan");
    const updatedFill: Json = { ...fill, status, source_changed, extractor_changed, scan_config_changed, comparedAt_runId: runIdentity(verifiedRoot).scan_run_id, provenVerifiedTable: provenTable, supersededByVerified: isVerified ? "superseded_by_verified" : null };
    updateById.set(String(fill.annotationId), updatedFill);
    results.push({ annotationId: fill.annotationId, unknownId: fill.unknownId, file, inferredTableName: fill.inferredTableName ?? null, provenVerifiedTable: provenTable, status, source_changed, extractor_changed, scan_config_changed, verifiedRayExistsWithoutSidecar: isVerified });
  }
  // persist status back to the SIDECAR ONLY (never a verified artifact).
  const merged = allRows.map((r) => (r.loopVersion === LOOP_VERSION && updateById.has(String(r.annotationId))) ? updateById.get(String(r.annotationId))! : r);
  rewriteSidecar(targetRoot, merged);

  const grouped = {
    verified_by_rescan: results.filter((r) => String(r.status).startsWith("verified_by_rescan")),
    contradicted_by_rescan: results.filter((r) => r.status === "contradicted_by_rescan"),
    still_unproven: results.filter((r) => String(r.status).startsWith("still_unproven")),
    stale: results.filter((r) => r.status === "stale_after_rescan"),
  };
  return {
    schemaVersion: "akasha.autocomplete_compare.v0", surface: "verification_compare",
    targetId: path.basename(targetRoot), verifiedScanTarget: path.basename(verifiedRoot),
    rescan: { source_changed_any: results.some((r) => r.source_changed), extractor_changed, scan_config_changed, sidecarBlind: true },
    results, grouped,
    // PROMOTION: only a verified scan/current pointer can be promoted; never an inferred fill.
    promotion: { promotableVerifiedScan: grouped.verified_by_rescan.length > 0, promoteAdvances: "verified_scan_current_pointer_only", neverPromotes: "ai_inferred_fill", inferredFillsCannotPromote: true },
    canPresentAsCompleteGraph: false, caveats: CAVEATS,
  };
}

// =================================================================================================
// STEP 6 — VERIFICATION RESCAN (sidecar-blind). Re-derives verified truth from CURRENT source by
// running a clean static scan. NEVER reads ai_inferred. Loop fills are preserved across the rescan
// (the scan rewrites verified artifacts only); any non-loop probe annotation is dropped so the
// sidecar stays exactly the experimenter's loop fills.
// =================================================================================================
export function requestVerificationRescan(targetInput: string, opts: { rescanRepo: string; rustScanMode?: string; pythonScanMode?: string }): Json {
  const targetRoot = resolveTarget(targetInput);
  const preservedFills = loopFills(targetRoot);                 // back up loop fills (sidecar-blind scan won't read them)
  const res = spawnSync("cmd", ["/c", "pnpm", "tsx", "scripts/run-akasha-repo-orchestrate-v0.ts", "--",
    "--repo", opts.rescanRepo, "--profile", "auto", "--allow-network", "false",
    "--rust-scan-mode", opts.rustScanMode || "no-install", "--python-scan-mode", opts.pythonScanMode || "ast", "--force",
  ], { cwd: ROOT, encoding: "utf8", timeout: 300000 });
  // restore ONLY the loop fills (drop any serve-ready probe the orchestrator may have written).
  rewriteSidecar(targetRoot, preservedFills);
  let verdict = "UNKNOWN";
  try { const m = (res.stdout || "").match(/"verdict":\s*"([A-Z_]+)"/); if (m) verdict = m[1]; } catch { /* ignore */ }
  return {
    schemaVersion: "akasha.autocomplete_rescan.v0", surface: "verification_rescan",
    targetId: path.basename(targetRoot), rescanRepo: opts.rescanRepo, rustScanMode: opts.rustScanMode || "no-install",
    orchestrationVerdict: verdict, exitStatus: res.status, sidecarBlind: true, preservedLoopFills: preservedFills.length,
    canPresentAsCompleteGraph: false, caveats: CAVEATS,
  };
}

// =================================================================================================
// STEP 8 — PROMOTION. Advances ONLY a verified scan / current.json pointer. NEVER promotes inference.
// =================================================================================================
export function promoteVerifiedScan(currentPathInput: string, candidate: { repoId: string; scanRunId: string; runStatus?: DogfoodRunStatus; commitSha: string; runRoot: string; promotedAt: string; tierDegraded?: boolean }): Json {
  const currentPath = resolveTarget(currentPathInput);
  const promoted = promoteCurrent(currentPath, {
    repoId: candidate.repoId, scanRunId: candidate.scanRunId, runStatus: candidate.runStatus || "succeeded",
    source: { kind: "local_git", originalPath: candidate.runRoot, ref: "HEAD", commitSha: candidate.commitSha, dirtyWorkingTreeIgnored: false, snapshotKind: "git_worktree" },
    paths: { runRoot: candidate.runRoot, renderPack: `${candidate.runRoot}/render-pack/v1`, contextPackets: null, mergedSubstrate: `${candidate.runRoot}/language-substrate`, sidecars: `${candidate.runRoot}/unknown-roles` },
    renderState: fs.existsSync(path.join(resolveTarget(candidate.runRoot), "render-pack/v1")) ? "present" : "absent_declared",
    promotedAt: candidate.promotedAt, tierDegraded: candidate.tierDegraded,
  });
  return {
    schemaVersion: "akasha.autocomplete_promote.v0", surface: "promote_verified_scan",
    promoted: promoted !== null, promotes: "verified_scan_current_pointer_only", neverPromotes: "ai_inferred_fill",
    currentPath, runRoot: promoted ? candidate.runRoot : null, canPresentAsCompleteGraph: false, caveats: CAVEATS,
  };
}

export function keepInferredOnly(targetInput: string, annotationId: string): Json { return { surface: "keep_inferred_only", ...setFillStatus(targetInput, annotationId, "ai_inferred_saved") }; }

// User actions (sidecar-only state transitions).
export function setFillStatus(targetInput: string, annotationId: string, status: FillStatus): Json {
  const targetRoot = resolveTarget(targetInput);
  const rows = readInferred(targetRoot);
  let found: Json | null = null;
  const next = rows.map((r) => { if (r.loopVersion === LOOP_VERSION && String(r.annotationId) === annotationId) { found = { ...r, status }; return found; } return r; });
  if (!found) throw new Error(`Loop fill not found: ${annotationId}`);
  rewriteSidecar(targetRoot, next);
  return found;
}
export function discardFill(targetInput: string, annotationId: string): Json { return setFillStatus(targetInput, annotationId, "discarded_by_user"); }

// ---- CLI for tests / live drivers ----
const invokedDirect = (() => { try { return Boolean(process.argv[1] && /autocomplete-inference-loop-v0.(ts|cjs|mjs)$/.test(process.argv[1])); } catch { return false; } })();
if (invokedDirect) {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const cmd = argv[0];
  const arg = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const target = arg("--target") || "";
  if (cmd === "proposals") console.log(JSON.stringify(buildProposals(target, { limit: Number(arg("--limit") || PROPOSALS_DEFAULT) }), null, 2));
  else if (cmd === "compare") console.log(JSON.stringify(compareAfterRescan(target, { verifiedTarget: arg("--verified-target"), extractor_changed: arg("--extractor-changed") === "true", scan_config_changed: arg("--scan-config-changed") === "true" }), null, 2));
  else if (cmd === "status") console.log(JSON.stringify(listInferredStatus(target), null, 2));
  else console.log("usage: <proposals|compare|status> --target <dir> [--limit N] [--verified-target dir] [--extractor-changed true]");
}
