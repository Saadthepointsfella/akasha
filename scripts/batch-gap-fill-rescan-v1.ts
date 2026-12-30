// Akasha Batch Gap-Fill Rescan v1 — opt-in rescan phase for the batch gap-fill driver (PROTOTYPE).
//
// After the no-scan pass, this re-derives still_unproven CALLS proposals against FRESH evidence using the
// EXISTING machinery: `requestVerificationRescan` (rebuild verified artifacts via the existing orchestrate scan,
// env-gated + timeout-guarded) + the EXISTING sidecar-blind verifier `verifiedCalleeAtSite` (re-checks the
// candidate against the rebuilt calls_edges). It is NOT a new verifier. It never trusts the proposal; rescan is
// sidecar-blind (the verifier has no rationale/confidence parameter). Verdicts are persisted in the SAME
// ai_inferred nested-verification sidecar schema the no-scan path uses, with verifier `sidecar_blind_rescan`, so
// the existing dedupe/stale precedence + evidence-classifier promote them. canPresentAsCompleteGraph stays false.
//
// All scan/spawn/docker machinery lives HERE (not in the driver), so the driver's no-scan source guard stays true:
// the default no-scan path imports nothing scan-related at call time.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { verifiedCalleeAtSite } from "./propose-verify-resolution-v0";
import { requestVerificationRescan } from "./autocomplete-inference-loop-v0";
import { INFERRED_SCHEMA_VERSION, INFERRED_SIDECAR_REL } from "./mcp-topology-reader-v0";
import type { ProcessedRow, ScopeSnapshot } from "./batch-gap-fill-driver-v0";

type Json = Record<string, any>;
const ROOT = process.cwd();
const resolveTarget = (t: string) => (path.isAbsolute(t) ? t : path.join(ROOT, t));
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 24);

export type RescanVerdict = "verified_by_rescan_exact" | "verified_by_rescan_equivalent" | "contradicted_by_rescan" | "still_unproven" | "stale" | "rescan_timeout" | "rescan_skipped";
export type RescanResult = { status: RescanVerdict; evidence?: string[]; failure_reason?: string | null };
export type RescanGap = { gap_id: string; candidate: { id: string; symbolId?: string | null }; file: string; line: number };
export type RescanEngine = (targetRoot: string, gap: RescanGap, opts: { timeoutMs: number }) => RescanResult;
export type RescanEnv = (opts: { dockerRequired: boolean }) => { available: boolean; skip_reason?: string; remedy?: string };

const classifierLayerOf = (status: RescanVerdict): string =>
  status.startsWith("verified_by_rescan") ? "verified.ai_guided_static" : status === "contradicted_by_rescan" ? "not_verified.contradicted" : "not_verified.inferred_candidate";

export type RescanSummary = {
  implemented: true; attempted: number; eligible_still_unproven: number; max_rescan: number;
  promoted: number; contradicted: number; still_unproven: number; stale: number; timeout: number;
  docker_skipped: boolean; skip_reason?: string; remedy?: string; rebuilt?: boolean;
  per_gap: Array<{ gap_id: string; candidate_id: string; before_verdict: "still_unproven"; after_rescan_verdict: RescanVerdict; classifier_layer_after: string; evidence_refs?: string[]; failure_reason?: string | null }>;
};

// ---- eligibility (§6): only THIS run's proposed + still_unproven proposals with a candidate + concrete site ----
export function rescanEligibleGaps(processed: ProcessedRow[], snapshot: ScopeSnapshot): RescanGap[] {
  const byId = new Map(snapshot.rankedGaps.map((g) => [g.gap_id, g]));
  const out: RescanGap[] = [];
  for (const p of processed) {
    if (p.status !== "proposed") continue;            // excludes abstain / invalid / skipped / dry_run / error
    if (p.verdict !== "still_unproven") continue;     // excludes verified_exact / contradicted / stale
    if (!p.candidate?.id) continue;
    const g = byId.get(p.gap_id); if (!g || !g.file || g.line == null) continue;
    out.push({ gap_id: p.gap_id, candidate: { id: p.candidate.id, symbolId: p.candidate.symbolId ?? null }, file: g.file, line: g.line });
  }
  return out;
}

// ---- default environment gate (§8): docker check is short + non-fatal; never hangs ----
export const defaultRescanEnv: RescanEnv = ({ dockerRequired }) => {
  if (!dockerRequired) return { available: true };
  try {
    const r = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8", timeout: 10000 });
    if (r.status === 0 && String(r.stdout || "").trim()) return { available: true };
  } catch { /* fall through */ }
  return { available: false, skip_reason: "docker_unavailable", remedy: "Start Docker Desktop (or the configured scan runner), or pass --rescan-docker-required false to use a non-Docker scan mode. No-scan results stand." };
};

// ---- default rescan engine: re-derive via the EXISTING sidecar-blind verifier against (rebuilt) calls_edges ----
export const defaultRescanEngine: RescanEngine = (targetRoot, gap) => {
  try {
    const v = verifiedCalleeAtSite(targetRoot, { filePath: gap.file, line: gap.line }, { id: gap.candidate.id, ...(gap.candidate.symbolId ? { symbolId: gap.candidate.symbolId } : {}) });
    const ev = (v.evidence ?? []).map((e: any) => String(e?.sidecar ?? e?.filePath ?? "")).filter(Boolean);
    if (v.status === "verified_exact") return { status: "verified_by_rescan_exact", evidence: ev };
    if (v.status === "contradicted") return { status: "contradicted_by_rescan", evidence: ev };
    return { status: "still_unproven", evidence: ev, failure_reason: "still_unproven_after_rescan" };
  } catch (e: any) { return { status: "still_unproven", failure_reason: "rescan_error:" + String(e?.message ?? e).slice(0, 60) }; }
};

// ---- persist a rescan verdict in the EXISTING ai_inferred nested-verification schema (verifier
//      sidecar_blind_rescan). Proposal stays untrusted (verified/accepted/ratified:false); trust is the nested
//      verification from independent re-derivation. Only durable NEW verdicts are written. ----
function persistRescanVerdict(targetRoot: string, gap: RescanGap, result: RescanResult, createdAt?: string) {
  const isVerified = result.status.startsWith("verified_by_rescan");
  const verification = {
    status: result.status, verifiedBy: isVerified ? "independent_calls_evidence" : null, verifier: "sidecar_blind_rescan" as const,
    evidence: (result.evidence ?? []).map((e) => ({ artifact: e, row_id: "", file: gap.file, span: [gap.line, gap.line], symbolId: gap.candidate.symbolId ?? null })),
    failure_reason: isVerified ? null : result.status === "contradicted_by_rescan" ? "contradicted" : (result.failure_reason ?? result.status), verifiedAt: createdAt || "",
  };
  const row: Json = {
    schemaVersion: INFERRED_SCHEMA_VERSION, annotationId: `airescan:${sha(`${gap.gap_id}:${createdAt || ""}:${gap.candidate.id}:${gap.candidate.symbolId ?? ""}`)}`,
    source: "agent_llm_rescan", provenance: "ai_inferred", verified: false, accepted: false, ratified: false,
    gap_id: gap.gap_id, candidate: { kind: "callee", id: gap.candidate.id, ...(gap.candidate.symbolId ? { symbolId: gap.candidate.symbolId } : {}) },
    status: "ai_inferred_pending_verification", verification, canPresentAsCompleteGraph: false,
  };
  const fp = path.join(targetRoot, INFERRED_SIDECAR_REL);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.appendFileSync(fp, JSON.stringify(row) + "\n", "utf8");
}

export type RescanPhaseOptions = {
  stillUnproven: RescanGap[]; maxRescan: number; timeoutMs: number; dockerRequired: boolean;
  rescanRepo?: string; createdAt?: string; engine?: RescanEngine; env?: RescanEnv;
};

/** Run the opt-in rescan phase. env-gated, capped, timeout-guarded, sidecar-blind. Never throws; on any infra
 *  failure it degrades to a non-verified status. The driver records this; it does not decide verdicts. */
export function runRescanPhase(targetRootInput: string, opts: RescanPhaseOptions): RescanSummary {
  const targetRoot = resolveTarget(targetRootInput);
  const env = (opts.env ?? defaultRescanEnv)({ dockerRequired: opts.dockerRequired });
  const base: RescanSummary = { implemented: true, attempted: 0, eligible_still_unproven: opts.stillUnproven.length, max_rescan: opts.maxRescan,
    promoted: 0, contradicted: 0, still_unproven: 0, stale: 0, timeout: 0, docker_skipped: false, per_gap: [] };
  if (!env.available) return { ...base, docker_skipped: true, ...(env.skip_reason ? { skip_reason: env.skip_reason } : {}), ...(env.remedy ? { remedy: env.remedy } : {}) };

  // one-time rebuild of verified artifacts (env-gated). Best-effort + timeout-guarded; if it fails we still
  // re-derive against existing artifacts (honest: unchanged repo -> same abstains -> still_unproven).
  let rebuilt = false;
  if (opts.rescanRepo) { try { requestVerificationRescan(targetRoot, { rescanRepo: opts.rescanRepo }); rebuilt = true; } catch { rebuilt = false; } }

  const engine = opts.engine ?? defaultRescanEngine;
  const toRescan = opts.stillUnproven.slice(0, Math.max(0, opts.maxRescan));
  const out: RescanSummary = { ...base, rebuilt };
  for (const gap of toRescan) {
    out.attempted += 1;
    let result: RescanResult;
    try { result = engine(targetRoot, gap, { timeoutMs: opts.timeoutMs }); }
    catch (e: any) { result = { status: "still_unproven", failure_reason: "rescan_timeout:" + String(e?.message ?? e).slice(0, 40) }; }
    if (result.status.startsWith("verified_by_rescan")) out.promoted += 1;
    else if (result.status === "contradicted_by_rescan") out.contradicted += 1;
    else if (result.status === "stale") out.stale += 1;
    else if (result.status === "rescan_timeout") out.timeout += 1;
    else out.still_unproven += 1;
    // persist only durable NEW verdicts (verified/contradicted). still_unproven/timeout/skipped/stale leave the
    // no-scan still_unproven row standing (no redundant append).
    if (result.status.startsWith("verified_by_rescan") || result.status === "contradicted_by_rescan") persistRescanVerdict(targetRoot, gap, result, opts.createdAt);
    out.per_gap.push({ gap_id: gap.gap_id, candidate_id: gap.candidate.id, before_verdict: "still_unproven", after_rescan_verdict: result.status, classifier_layer_after: classifierLayerOf(result.status), ...(result.evidence?.length ? { evidence_refs: result.evidence } : {}), failure_reason: result.failure_reason ?? null });
  }
  return out;
}
