// Akasha Propose-Then-Verify Generalization v0 — extend the airtight table-fill gate to context-pack GAP
// resolution proposals from an EXTERNAL agent (Claude Code / Codex).
//
// AIRTIGHT INVARIANTS (non-negotiable, mirrored from the proven table-fill loop):
//   - a proposal is written ONLY to the ai_inferred sidecar with verified:false/accepted:false/ratified:false
//   - the LLM's rationale/confidence/model is STORED FOR HUMANS but NEVER read by the verifier
//   - verification is SIDECAR-BLIND: it reads ONLY the independent deterministic CALLS artifact
//     (calls/v1/calls_edges.ndjson), never the proposal; the proposal is only the RHS of a comparison
//   - a wrong proposal can NEVER become verified_exact; dynamic dispatch stays still_unproven (no
//     candidate-implementor enumerator exists yet); candidate-membership is NOT called exact resolution
//   - Akasha calls no LLM. canPresentAsCompleteGraph stays false. No verified substrate is mutated.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { parseGapId } from "./change-criterion-context-pack-v0";
import { INFERRED_SCHEMA_VERSION, INFERRED_SIDECAR_REL } from "./mcp-topology-reader-v0";
import { IDENTITY_INSUFFICIENT_GUIDANCE } from "./lib/gap-capability-registry-v0";

type Json = Record<string, any>;
const ROOT = process.cwd();
const resolveTarget = (t: string) => (path.isAbsolute(t) ? t : path.join(ROOT, t));
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 24);
const normPath = (p: string) => String(p || "").replace(/\\/g, "/").replace(/^\.\//, "");
function readNd(fp: string): Json[] { if (!fs.existsSync(fp)) return []; const t = fs.readFileSync(fp, "utf8").trim(); return t ? t.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []; }
function readJson(fp: string): Json | null { try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return null; } }

export type ResolutionStatus = "verified_exact" | "verified_possible" | "contradicted" | "still_unproven" | "stale";
const SUPPORTED_GAP_KINDS = new Set(["unresolved_ref", "unindexed_callee", "dynamic_call"]);

export interface EvidenceRef { filePath?: string; line?: number; symbolId?: string; sourceTool?: string; sidecar?: string; scan_run_id?: string; }
export interface ProposeResolutionInput {
  gap_id: string;
  candidate: { kind: "callee" | "table" | "model" | "symbol" | "file"; id: string; symbolId?: string; filePath?: string; line?: number };
  rationale?: string;
  // optional staleness key: if the agent's pack was from a different run, verification is stale
  expected_scan_run_id?: string;
  created_at?: string;
}
export interface ProposeResolutionResult {
  gap_id: string;
  candidate: unknown;
  status: ResolutionStatus;
  evidence?: EvidenceRef[];
  proposalRecordId?: string;
  verifiedBy?: "independent_scan" | "independent_calls_evidence" | "candidate_set_membership";
  proposalWasUsedAsEvidence: false;
  message?: string;
  notClaimed: string[];
  _meta: { repo_id: string; scan_run_id: string; commit_sha: string; canPresentAsCompleteGraph: false };
  canPresentAsCompleteGraph: false;
}

function runIdentity(targetRoot: string): { repo_id: string; scan_run_id: string; commit_sha: string } {
  const m = readJson(path.join(targetRoot, "repo-scan-manifest.v0.json")) || readJson(path.join(targetRoot, "../../current.json")) || {};
  const repo = (m as any).repo || {};
  return {
    repo_id: String((m as any).repoId || (m as any).repo_id || repo.safeRepoSlug || "repo"),
    scan_run_id: String((m as any).scanRunId || (m as any).scan_run_id || ""),
    commit_sha: String((m as any).commit_sha || (m as any).commitSha || repo.commit || repo.commitSha || "unknown"),
  };
}

// ---- the deterministic verifier: reads ONLY the independent CALLS artifact, never the proposal ----------
// Given a call SITE (file, line) and a proposed callee C, decide against proven CALLS edges:
//   exact proven edge at the site whose callee == C -> verified_exact
//   proven edge at the site whose callee != C      -> contradicted
//   only an abstain at the site (no proven edge)    -> still_unproven
// STRICT IDENTITY (v0 backport of the cross-root rule): verified_exact requires candidate.symbolId to EQUAL an
// independent edge's callee.symbolId at the site — name-only can NEVER confirm. failure_reason carries the
// sub-reason (identity_insufficient / ambiguous_site) WITHOUT adding a new persisted status (status stays one
// of verified_exact | contradicted | still_unproven).
export function verifiedCalleeAtSite(
  targetRoot: string,
  site: { filePath: string; line: number },
  candidate: { id: string; symbolId?: string },
): { status: Exclude<ResolutionStatus, "stale">; evidence: EvidenceRef[]; verifiedBy?: "independent_calls_evidence"; failure_reason?: "identity_insufficient" | "ambiguous_site" } {
  const edges = readNd(path.join(targetRoot, "calls/v1/calls_edges.ndjson"));      // INDEPENDENT — not the sidecar
  const abstains = readNd(path.join(targetRoot, "calls/v1/calls_abstains.ndjson")); // INDEPENDENT
  const wantFile = normPath(site.filePath); const wantLine = Number(site.line);
  const siteMatch = (cs: Json) => normPath(cs.file || cs.filePath || "") === wantFile && Math.abs(Number(cs.startLine ?? cs.line) - wantLine) <= 1;
  const provenAtSite = edges.filter((e) => Array.isArray(e.callSites) && e.callSites.some(siteMatch));
  const ev = (e: Json): EvidenceRef => ({ sidecar: "calls/v1/calls_edges.ndjson", symbolId: String(e.callee?.symbolId || ""), filePath: String(e.callee?.file || ""), sourceTool: "verifiedCalleeAtSite", line: wantLine });

  // (0) no independent edge at the site -> unproven (abstain if one is recorded).
  if (provenAtSite.length === 0) {
    const ab = abstains.find((a) => a.callSite && normPath(String(a.callSite.file || "")) === wantFile && Math.abs(Number(a.callSite.startLine) - wantLine) <= 1);
    return { status: "still_unproven",
      evidence: ab ? [{ sidecar: "calls/v1/calls_abstains.ndjson", filePath: wantFile, line: wantLine, sourceTool: "verifiedCalleeAtSite" }] : [{ filePath: wantFile, line: wantLine, sourceTool: "verifiedCalleeAtSite" }] };
  }

  // (1) multiple DISTINCT proven callees at the site -> ambiguous; cannot pin which the proposal means.
  const distinct = new Map<string, Json>();
  for (const e of provenAtSite) { const k = String(e.callee?.symbolId || e.callee?.name || ""); if (k && !distinct.has(k)) distinct.set(k, e); }
  if (distinct.size > 1) {
    return { status: "still_unproven", failure_reason: "ambiguous_site", evidence: [...distinct.values()].slice(0, 3).map(ev) };
  }

  // (2) exactly one proven callee C at the site.
  const only = [...distinct.values()][0]!;
  const candSym = String(candidate.symbolId || "");
  if (candSym && String(only.callee?.symbolId || "") === candSym) {
    // STRICT verified_exact: candidate.symbolId equals the independent edge's callee.symbolId.
    return { status: "verified_exact", verifiedBy: "independent_calls_evidence", evidence: [ev(only)] };
  }
  if (String(only.callee?.name || "") === String(candidate.id || "")) {
    // name agrees but identity is not pinned (symbolId missing or different) -> too weak to confirm. NOT a contradiction.
    return { status: "still_unproven", failure_reason: "identity_insufficient", evidence: [ev(only)] };
  }
  // (3) a single proven edge names a clearly different callee -> contradicted.
  return { status: "contradicted", evidence: [ev(only)] };
}

// ---- proposal intake: writes ONLY the ai_inferred sidecar, then runs the deterministic verifier ----------
const NOT_CLAIMED = [
  "proposal is stored as ai_inferred only; it never enters the verified set",
  "verification reads only the independent deterministic CALLS artifact, never the proposal",
  "an LLM proposal/confidence/rationale is never used as evidence",
  "dynamic dispatch stays still_unproven until a candidate-implementor enumerator exists",
  "canPresentAsCompleteGraph:false",
];

export function proposeResolution(targetInput: string, input: ProposeResolutionInput): ProposeResolutionResult {
  const targetRoot = resolveTarget(targetInput);
  const id = runIdentity(targetRoot);
  const parsed = parseGapId(input.gap_id);
  const meta = { ...id, canPresentAsCompleteGraph: false as const };
  const base = (status: ResolutionStatus, extra: Partial<ProposeResolutionResult> = {}): ProposeResolutionResult => ({
    gap_id: input.gap_id, candidate: input.candidate, status, proposalWasUsedAsEvidence: false, notClaimed: NOT_CLAIMED, _meta: meta, canPresentAsCompleteGraph: false, ...extra,
  });
  if (!parsed) return base("stale", { message: "gap_id is not a valid addressable gap id (from change_criterion_context)" });

  // 1) COMPUTE the sidecar-blind verdict FIRST — reads ONLY the existing CALLS artifacts; never a scan, never
  //    the proposal's rationale/confidence (verifiedCalleeAtSite has no such parameter).
  type Verdict = { status: ResolutionStatus; evidence?: EvidenceRef[]; verifiedBy?: "independent_calls_evidence"; message?: string; failure_reason?: "identity_insufficient" | "ambiguous_site" };
  let verdict: Verdict;
  if (input.expected_scan_run_id && input.expected_scan_run_id !== id.scan_run_id) {
    verdict = { status: "stale", message: `proposal references scan_run_id=${input.expected_scan_run_id} but current served run is ${id.scan_run_id || "(none recorded)"}` };
  } else if (!SUPPORTED_GAP_KINDS.has(parsed.kind)) {
    verdict = { status: "still_unproven", message: `gap kind '${parsed.kind}' is not exact-verifiable in v0 (supported: unresolved_ref, unindexed_callee, dynamic_call)` };
  } else if (parsed.kind === "dynamic_call") {
    verdict = { status: "still_unproven", evidence: [{ filePath: parsed.filePath, line: parsed.line, sourceTool: "dynamic_dispatch" }],
      message: "dynamic dispatch exact verification requires candidate-implementor enumeration; not built in v0" };
  } else if (parsed.kind === "unresolved_ref" || parsed.kind === "unindexed_callee") {
    const v = verifiedCalleeAtSite(targetRoot, { filePath: parsed.filePath, line: parsed.line }, input.candidate);
    verdict = { status: v.status, evidence: v.evidence, ...(v.verifiedBy ? { verifiedBy: v.verifiedBy } : {}), ...(v.failure_reason ? { failure_reason: v.failure_reason } : {}),
      message: v.status === "verified_exact"
        ? "STRICT: candidate.symbolId EQUALS an independent proven CALLS edge callee.symbolId at this site (the verified fact is the deterministic edge, not the proposal)"
        : v.status === "contradicted" ? "an independent proven CALLS edge at this site names a DIFFERENT callee than proposed"
        : v.failure_reason === "identity_insufficient" ? IDENTITY_INSUFFICIENT_GUIDANCE
        : v.failure_reason === "ambiguous_site" ? "multiple distinct proven callees at this site; identity cannot be pinned. still_unproven."
        : "no independent proven CALLS edge resolves this site; proposal stays unverified" };
  } else {
    verdict = { status: "still_unproven" };
  }

  // 2) BUILD the persisted verification result. Independent of the proposal; contains NO rationale/confidence.
  const verificationBlock = {
    status: verdict.status,
    verifiedBy: verdict.verifiedBy ?? null,
    verifier: "sidecar_blind_existing_artifact_check" as const,
    evidence: (verdict.evidence ?? []).map((e: any) => ({
      artifact: e.sidecar ?? null, row_id: "", file: e.filePath ?? null,
      span: typeof e.line === "number" ? [e.line, e.line] : null, symbolId: e.symbolId ?? null,
    })),
    // failure_reason: a more specific identity_insufficient / ambiguous_site when the verifier set it (schema-safe:
    // status stays still_unproven; the reason is a string field, no new persisted STATUS is introduced).
    failure_reason: verdict.status === "verified_exact" ? null
      : verdict.failure_reason ? verdict.failure_reason
      : verdict.status === "contradicted" ? "contradicted"
      : verdict.status === "stale" ? "stale" : "still_unproven",
    verifiedAt: input.created_at || "",          // caller-supplied; Akasha never reads its own clock
  };

  // 3) WRITE ONE ai_inferred sidecar row. The PROPOSAL stays verified:false/accepted:false/ratified:false and
  //    status:"ai_inferred_pending_verification" — trust lives in the NESTED `verification` block, not the
  //    proposal. annotationId depends only on stable identity (gap_id/created_at/candidate); NEVER rationale/confidence.
  const annotationId = `aiprop:${sha(`${id.repo_id}:${input.gap_id}:${input.created_at || ""}:${JSON.stringify(input.candidate)}`)}`;
  const proposal: Json = {
    schemaVersion: INFERRED_SCHEMA_VERSION, annotationId,
    source: "agent_llm", provenance: "ai_inferred",
    verified: false, accepted: false, ratified: false,
    gap_id: input.gap_id, gap_kind: parsed.kind, candidate: input.candidate,
    rationale: input.rationale ?? null,            // stored for HUMANS only; never read by the verifier
    created_at: input.created_at || "",
    repo_id: id.repo_id, scan_run_id: id.scan_run_id, commit_sha: id.commit_sha,
    canPromoteDirectly: false, dataEvidenceSubstrateBacked: false,
    status: "ai_inferred_pending_verification",
    verification: verificationBlock,
    canPresentAsCompleteGraph: false,
  };
  const sidecarFp = path.join(targetRoot, INFERRED_SIDECAR_REL);
  fs.mkdirSync(path.dirname(sidecarFp), { recursive: true });
  fs.appendFileSync(sidecarFp, `${JSON.stringify(proposal)}\n`, "utf8");

  return base(verdict.status, { proposalRecordId: annotationId,
    ...(verdict.evidence ? { evidence: verdict.evidence } : {}),
    ...(verdict.verifiedBy ? { verifiedBy: verdict.verifiedBy } : {}),
    ...(verdict.message ? { message: verdict.message } : {}) });
}
