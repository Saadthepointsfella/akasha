#!/usr/bin/env tsx
/**
 * Akasha Evidence Normalization + Coverage Classification v0 — additive READ-SIDE layer.
 *
 * Two separate stages (this separation IS the architecture):
 *   Stage 1  normalizeEvidence(rawRow, producerId, artifactContext) -> NormalizedEvidenceClaim
 *            PRODUCER-AWARE. Whitelisted producer dialects only. Translates each producer's
 *            already-emitted evidence envelope into one neutral vocabulary. Proves NOTHING.
 *   Stage 2  classifyCoverageLayer(claim) -> CoverageClassification
 *            PRODUCER/FRAMEWORK/LANGUAGE-AGNOSTIC. Reads ONLY producer.type + verification.status
 *            + verification.verifier. Pure sort. Never investigates.
 *
 * "translate, then sort." The classifier never proves, never trusts a self-certifying `proven:true`,
 * never reads AI confidence/rationale, never lets coverage mode upgrade an item, never sets
 * canPresentAsCompleteGraph:true. Does not modify any producer/adapter/substrate/verifier.
 */
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

// ----------------------------------------------------------------- target contract
export type EvidenceFamily =
  | "call_usage" | "orm_data_access" | "rpc_call" | "code_context_gap"
  | "detection_gap" | "unknown_gap" | "ai_inferred" | "unsupported_family";
export type ClaimKind = "calls" | "reads" | "writes" | "uses" | "registers" | "imports" | "gap" | "unknown";
export type ProducerType = "static_extractor" | "ai_proposer" | "gap_emitter";
export type VerificationStatus = "proven" | "unproven" | "contradicted" | "abstained" | "unsupported";
export type Verifier = "deterministic_static" | "sidecar_blind_rescan" | null;

export type NormalizedEvidenceClaim = {
  family: EvidenceFamily;
  claim_kind: ClaimKind;
  subject: { file?: string | null; span?: [number, number] | null; symbol_id?: string | null };
  target: { id?: string | null; qualified_name?: string | null; kind?: string | null };
  producer: { id: string; type: ProducerType };
  verification: { status: VerificationStatus; verifier: Verifier; proof_kind: string | null; evidence: string[]; failure_reason: string | null };
  source_artifact: string;
  raw_ref?: { artifact_path: string; row_index?: number; row_id?: string };
  normalization_warnings?: string[];
  // OPTIONAL descriptive metadata for read-side scoping (MCP coverage). Purely additive — never read by the
  // classifier/ranker; does not affect counts, layers, dedupe, stale, or canPresentAsCompleteGraph.
  descriptor?: { gap_id?: string | null; gap_kind?: string | null; role?: string | null; data_object_id?: string | null };
};

export type CoverageLayer =
  | "verified.direct_static" | "verified.ai_guided_static"
  | "not_verified.inferred_candidate" | "not_verified.abstained" | "not_verified.contradicted";
export type CoverageClassification = { layer: CoverageLayer; countsTowardVerifiedCompleteness: boolean };

export type CoverageMode =
  | "direct_static_only" | "verified_with_ai_guided" | "verified_plus_inferred" | "full_with_abstentions";

// ----------------------------------------------------------------- Stage 2 (NEUTRAL — reads only 3 fields)
export function classifyCoverageLayer(claim: NormalizedEvidenceClaim): CoverageClassification {
  // INTENTIONALLY reads ONLY producer.type, verification.status, verification.verifier.
  // Must never branch on framework/language/adapter id/table/qualified_name/file/source_adapter_id/
  // bridge_kind/evidence_tier. (Neutrality test asserts this from this function's source text.)
  const type = claim.producer.type;
  const status = claim.verification.status;
  const verifier = claim.verification.verifier;
  if (status === "proven") {
    if (type === "static_extractor") return { layer: "verified.direct_static", countsTowardVerifiedCompleteness: true };
    if (type === "ai_proposer" && verifier === "sidecar_blind_rescan") return { layer: "verified.ai_guided_static", countsTowardVerifiedCompleteness: true };
    if (type === "ai_proposer") return { layer: "not_verified.inferred_candidate", countsTowardVerifiedCompleteness: false }; // proven w/o sidecar-blind verifier -> never verified
    return { layer: "not_verified.contradicted", countsTowardVerifiedCompleteness: false }; // gap_emitter+proven = normalization conflict, never verified
  }
  if (status === "contradicted") return { layer: "not_verified.contradicted", countsTowardVerifiedCompleteness: false };
  if (status === "unproven") {
    if (type === "ai_proposer") return { layer: "not_verified.inferred_candidate", countsTowardVerifiedCompleteness: false };
    return { layer: "not_verified.abstained", countsTowardVerifiedCompleteness: false };
  }
  // abstained | unsupported
  return { layer: "not_verified.abstained", countsTowardVerifiedCompleteness: false };
}

// ----------------------------------------------------------------- Stage 1 helpers
const KNOWN_PROVEN_DATA_TIERS = new Set([
  "scip_python_orm_reference", "verified_static", "accepted_static_parse",
  "accepted_static_sql", "accepted_static_rpc_literal", "lexical_sqlx_literal",
]);
const RUST_ORM_ADAPTERS = new Set(["rust-diesel", "rust-seaorm"]);
const AI_INFERRED_SCHEMA = "akasha.ai_inferred_annotation.v0";

function spanOf(range: any): [number, number] | null {
  if (!range) return null;
  const a = range.startLine ?? range.start_line; const b = range.endLine ?? range.end_line ?? a;
  return typeof a === "number" ? [a, typeof b === "number" ? b : a] : null;
}
// decode an addressable gap_id (gap:v0:<kind>:<base64url(file)>:<line>) into a site, so ai_inferred claims
// carry their real site (distinct sites must not collapse to one claim_key and false-conflict).
function decodeGapSite(gapId: any): { file: string; line: number } | null {
  const m = /^gap:v0:([^:]+):([^:]*):(\d+)$/.exec(String(gapId || ""));
  if (!m) return null;
  let file = ""; try { file = Buffer.from(m[2]!, "base64url").toString("utf8"); } catch { return null; }
  return { file, line: Number(m[3]) };
}
function decodeGapKind(gapId: any): string | null { const m = /^gap:v0:([^:]+):/.exec(String(gapId || "")); return m ? m[1]! : null; }
function unsupported(prod: string, ptype: ProducerType, artifact: string, reason: string): NormalizedEvidenceClaim["verification"] {
  return { status: "unsupported", verifier: null, proof_kind: null, evidence: [], failure_reason: reason };
}

// ----------------------------------------------------------------- Stage 1 (PRODUCER-AWARE, whitelisted)
export type ArtifactKind = "calls_edges" | "calls_abstains" | "data_ray" | "data_unknown" | "unknown_role" | "ai_inferred";

export function normalizeEvidence(
  rawRow: any,
  producerId: string,
  ctx: { artifact_kind: ArtifactKind | string; artifact_path: string; row_index?: number },
): NormalizedEvidenceClaim {
  const base = (partial: Partial<NormalizedEvidenceClaim>): NormalizedEvidenceClaim => ({
    family: "unknown_gap", claim_kind: "unknown", subject: {}, target: {},
    producer: { id: producerId, type: "static_extractor" },
    verification: { status: "unsupported", verifier: null, proof_kind: null, evidence: [], failure_reason: null },
    source_artifact: ctx.artifact_path,
    raw_ref: { artifact_path: ctx.artifact_path, row_index: ctx.row_index, row_id: rawRow?.ray_id ?? rawRow?.unknownId ?? rawRow?.annotationId ?? rawRow?.id },
    ...partial,
  });
  const k = ctx.artifact_kind;

  // ----- CALLS edges (build-scip-calls-edges-v0) -----
  if (k === "calls_edges") {
    if (producerId !== "build-scip-calls-edges-v0") return base({ verification: unsupported(producerId, "static_extractor", ctx.artifact_path, "unrecognized_or_unverified_source") });
    const proven = rawRow?.edgeType === "CALLS" && rawRow?.confidence === "proven_static" && rawRow?.evidence != null;
    const subj = { file: rawRow?.caller?.file ?? null, symbol_id: rawRow?.caller?.symbolId ?? null, span: null };
    const tgt = { id: rawRow?.callee?.symbolId ?? null, qualified_name: rawRow?.callee?.name ?? null, kind: "function" };
    if (proven) return base({ family: "call_usage", claim_kind: "calls", subject: subj, target: tgt, producer: { id: producerId, type: "static_extractor" },
      verification: { status: "proven", verifier: "deterministic_static", proof_kind: "proven_static", evidence: [ctx.artifact_path], failure_reason: null } });
    return base({ family: "call_usage", claim_kind: "calls", subject: subj, target: tgt, producer: { id: producerId, type: "static_extractor" },
      verification: { status: "abstained", verifier: null, proof_kind: null, evidence: [ctx.artifact_path], failure_reason: "unrecognized_schema" } });
  }

  // ----- CALLS abstains -----
  if (k === "calls_abstains") {
    if (producerId !== "build-scip-calls-edges-v0") return base({ verification: unsupported(producerId, "static_extractor", ctx.artifact_path, "unrecognized_or_unverified_source") });
    const reason = rawRow?.reason ?? "unresolved_reference";
    const sub = rawRow?.callerGapSubreason ? `${reason}:${rawRow.callerGapSubreason}` : reason;
    return base({ family: "call_usage", claim_kind: "calls",
      subject: { file: rawRow?.callSite?.file ?? rawRow?.caller?.file ?? null, span: spanOf(rawRow?.callSite) },
      target: { qualified_name: rawRow?.calleeText ?? null },
      producer: { id: producerId, type: "static_extractor" },
      verification: { status: "abstained", verifier: null, proof_kind: null, evidence: [ctx.artifact_path], failure_reason: sub } });
  }

  // ----- DATA ray (proven) -----
  if (k === "data_ray") {
    const adapterId = rawRow?.source_adapter_id ?? producerId;
    const bridge = rawRow?.bridge_kind; const op = rawRow?.operation_kind; const tier = rawRow?.evidence_tier;
    const family: EvidenceFamily = bridge === "code_calls_db_function" ? "rpc_call" : "orm_data_access";
    const claim_kind: ClaimKind = bridge === "code_calls_db_function" ? "calls"
      : op === "read" ? "reads" : (op === "create" || op === "update" || op === "delete" || op === "write") ? "writes" : "uses";
    const subj = { file: rawRow?.from_file_ref ?? rawRow?.source_file_ref ?? null };
    const tgt = { id: rawRow?.to_data_object_id ?? rawRow?.target_data_object_id ?? null,
                  qualified_name: rawRow?.to_qualified_name ?? rawRow?.target_qualified_name ?? null, kind: rawRow?.target_object_kind ?? bridge ?? null };
    const evidence = Array.isArray(rawRow?.evidence_refs) ? rawRow.evidence_refs : [];
    const requiredPresent = adapterId && bridge && op && tier;
    const tierKnown = KNOWN_PROVEN_DATA_TIERS.has(tier);
    const overclaims = rawRow?.complete_graph_claimed === true || rawRow?.canPresentAsCompleteGraph === true;
    // Rust diesel/seaorm: confirm-on-wire — only the known tier set passes; otherwise abstain (never guess proven).
    const rustUnconfirmed = RUST_ORM_ADAPTERS.has(adapterId) && !tierKnown;
    if (requiredPresent && tierKnown && evidence.length > 0 && !overclaims && !rustUnconfirmed) {
      return base({ family, claim_kind, subject: subj, target: tgt, producer: { id: adapterId, type: "static_extractor" },
        verification: { status: "proven", verifier: "deterministic_static", proof_kind: tier, evidence, failure_reason: null } });
    }
    return base({ family, claim_kind, subject: subj, target: tgt, producer: { id: adapterId, type: "static_extractor" },
      verification: { status: "abstained", verifier: null, proof_kind: null, evidence, failure_reason: "unrecognized_schema" } });
  }

  // ----- DATA unknown (abstain) -----
  if (k === "data_unknown") {
    const reason = [rawRow?.kind, rawRow?.reason, rawRow?.consequence].filter(Boolean).join(" | ") || "data_extraction_gap";
    return base({ family: "unknown_gap", claim_kind: "unknown",
      subject: { file: rawRow?.source ?? null }, target: {},
      producer: { id: producerId, type: "static_extractor" },
      verification: { status: "abstained", verifier: null, proof_kind: null, evidence: Array.isArray(rawRow?.evidenceRefs) ? rawRow.evidenceRefs : [ctx.artifact_path], failure_reason: reason } });
  }

  // ----- unknown_roles (gap emitter) -----
  if (k === "unknown_role") {
    if (producerId !== "unknown-role-builder-v0") return base({ producer: { id: producerId, type: "gap_emitter" }, verification: unsupported(producerId, "gap_emitter", ctx.artifact_path, "unrecognized_or_unverified_source") });
    const role = rawRow?.unknownRole; const origin: string = rawRow?.origin ?? "";
    const family: EvidenceFamily = role === "code_context_gap" ? "code_context_gap"
      : role === "data_relevant_gap" ? "detection_gap" : "unknown_gap";
    const caveat = Array.isArray(rawRow?.roleCaveats) && rawRow.roleCaveats.length ? rawRow.roleCaveats[0] : null;
    const failure = origin || caveat || role || "unknown_gap";
    const isUnsupportedFamily = /unsupported_family/i.test(String(caveat ?? "")) || role === "external_or_noise" && /unsupported/i.test(origin);
    return base({ family, claim_kind: "gap",
      subject: { file: rawRow?.file ?? null, span: spanOf(rawRow?.range) },
      target: { id: Array.isArray(rawRow?.relatedDataRayIds) && rawRow.relatedDataRayIds[0] || null },
      producer: { id: producerId, type: "gap_emitter" },
      descriptor: { role: role ?? null, gap_kind: origin || null },
      verification: { status: isUnsupportedFamily ? "unsupported" : "abstained", verifier: null, proof_kind: null,
        evidence: Array.isArray(rawRow?.roleEvidenceRefs) ? rawRow.roleEvidenceRefs : [], failure_reason: isUnsupportedFamily ? "unsupported_family" : failure },
      normalization_warnings: origin.startsWith("front_half_") ? ["front_half_detection_gap"] : undefined });
  }

  // ----- ai_inferred sidecar (ai_proposer) — SIDECAR-BLIND: never read confidence/rationale -----
  if (k === "ai_inferred") {
    if (producerId !== "ai_inferred") return base({ producer: { id: producerId, type: "ai_proposer" }, verification: unsupported(producerId, "ai_proposer", ctx.artifact_path, "unrecognized_or_unverified_source") });
    if (rawRow?.schemaVersion !== AI_INFERRED_SCHEMA) {
      return base({ family: "ai_inferred", claim_kind: "uses", producer: { id: producerId, type: "ai_proposer" },
        verification: { status: "abstained", verifier: null, proof_kind: null, evidence: [ctx.artifact_path], failure_reason: "unrecognized_schema" } });
    }
    const status: string = rawRow?.status ?? "";
    let subj: NormalizedEvidenceClaim["subject"] = { file: rawRow?.file ?? null, span: spanOf(rawRow?.range) };
    if (!subj.file && rawRow?.gap_id) { const g = decodeGapSite(rawRow.gap_id); if (g) subj = { file: g.file, span: [g.line, g.line] }; }  // site from gap_id
    const tgt = { id: rawRow?.candidate?.symbolId ?? null, qualified_name: rawRow?.inferredValue ?? rawRow?.inferredTableName ?? rawRow?.candidate?.id ?? null };
    // proposal self-certification can NEVER yield verified (trust is the verifier, not the proposal)
    const selfCertified = rawRow?.verified === true || rawRow?.accepted === true || rawRow?.ratified === true;
    const warns: string[] | undefined = Array.isArray(rawRow?.__warnings) && rawRow.__warnings.length ? rawRow.__warnings.slice() : undefined;
    const aiDescriptor = { gap_id: rawRow?.gap_id ?? null, gap_kind: rawRow?.gap_kind ?? decodeGapKind(rawRow?.gap_id) ?? null };
    const mk = (v: NormalizedEvidenceClaim["verification"]) =>
      base({ family: "ai_inferred", claim_kind: "uses", subject: subj, target: tgt, producer: { id: producerId, type: "ai_proposer" }, verification: v, descriptor: aiDescriptor, ...(warns ? { normalization_warnings: warns } : {}) });

    // (A) PERSISTED VERIFICATION BLOCK (nested row.verification, or sibling joined onto __verification): the
    //     ONLY path to ai_guided_static. Strictly gated: trusted verifier + independent evidence, proposal not self-certified.
    const ver = rawRow?.verification ?? rawRow?.__verification ?? null;
    if (ver && typeof ver === "object") {
      const vstatus: string = String(ver.status ?? "");
      const verifier: string = String(ver.verifier ?? "");
      const verifiedBy: string = String(ver.verifiedBy ?? "");
      const vevid = Array.isArray(ver.evidence) ? ver.evidence : [];
      const evStrings = vevid.map((e: any) => String(e?.artifact ?? e?.sidecar ?? e?.row_id ?? e?.symbolId ?? e)).filter(Boolean);
      const trustedVerifier = verifier === "sidecar_blind_existing_artifact_check" || verifier === "sidecar_blind_rescan";
      const independentEvidence = verifiedBy === "independent_calls_evidence" || verifiedBy.startsWith("independent");
      const isVerified = vstatus === "verified_exact" || vstatus.startsWith("verified_by_rescan");
      if (isVerified) {
        if (selfCertified) return mk({ status: "unproven", verifier: null, proof_kind: null, evidence: evStrings, failure_reason: "proposal_self_certified" });
        if (!trustedVerifier) return mk({ status: "unproven", verifier: null, proof_kind: null, evidence: evStrings, failure_reason: "untrusted_verifier" });
        if (evStrings.length === 0) return mk({ status: "unproven", verifier: null, proof_kind: null, evidence: [], failure_reason: "missing_independent_evidence" });
        if (!independentEvidence) return mk({ status: "unproven", verifier: null, proof_kind: null, evidence: evStrings, failure_reason: "missing_independent_evidence" });
        return mk({ status: "proven", verifier: verifier === "sidecar_blind_rescan" ? "sidecar_blind_rescan" : "sidecar_blind_rescan", proof_kind: vstatus, evidence: evStrings, failure_reason: null });
      }
      if (vstatus === "contradicted" || vstatus === "contradicted_by_rescan") return mk({ status: "contradicted", verifier: null, proof_kind: null, evidence: evStrings, failure_reason: "contradicted" });
      if (vstatus.startsWith("stale")) return mk({ status: "unproven", verifier: null, proof_kind: null, evidence: evStrings, failure_reason: "stale_after_verification" });
      if (vstatus.startsWith("still_unproven")) return mk({ status: "unproven", verifier: null, proof_kind: null, evidence: evStrings, failure_reason: "still_unproven" });
      return mk({ status: "unproven", verifier: null, proof_kind: null, evidence: evStrings, failure_reason: "unrecognized_ai_inferred_verification_status" });
    }

    // (B) NO verification block — proposal STATUS only. verified_by_rescan_* is the autocomplete-loop's own
    //     persisted rescan verdict (trusted producer) -> ai_guided_static (per spec keep-mapping). A bare
    //     verified_exact (which the propose path now nests) is NOT trusted without a verification block.
    const evB = (rawRow?.verifiedBy ? [String(rawRow.verifiedBy)] : []).concat([ctx.artifact_path]);
    if (status.startsWith("verified_by_rescan") && !selfCertified) {
      return mk({ status: "proven", verifier: "sidecar_blind_rescan", proof_kind: status, evidence: evB, failure_reason: null });
    }
    if (status === "contradicted" || status === "contradicted_by_rescan") return mk({ status: "contradicted", verifier: null, proof_kind: null, evidence: evB, failure_reason: "contradicted" });
    if (status.startsWith("stale")) return mk({ status: "unproven", verifier: null, proof_kind: null, evidence: evB, failure_reason: "stale_after_rescan" });
    if (status === "ai_inferred_pending_verification") return mk({ status: "unproven", verifier: null, proof_kind: null, evidence: evB, failure_reason: "pending_verification" });
    if (status.startsWith("still_unproven") || status === "ai_inferred_pending_review" || status === "ai_inferred_saved" || status === "verification_requested") return mk({ status: "unproven", verifier: null, proof_kind: null, evidence: evB, failure_reason: status });
    return mk({ status: "unproven", verifier: null, proof_kind: null, evidence: evB, failure_reason: "unrecognized_ai_inferred_status" });
  }

  // ----- unknown producer / artifact kind -> never proven -----
  return base({ verification: unsupported(producerId, "static_extractor", ctx.artifact_path, "unrecognized_or_unverified_source") });
}

// ----------------------------------------------------------------- read-side assembly
const MODE_LAYERS: Record<CoverageMode, Set<CoverageLayer>> = {
  direct_static_only: new Set(["verified.direct_static"]),
  verified_with_ai_guided: new Set(["verified.direct_static", "verified.ai_guided_static"]),
  verified_plus_inferred: new Set(["verified.direct_static", "verified.ai_guided_static", "not_verified.inferred_candidate"]),
  full_with_abstentions: new Set(["verified.direct_static", "verified.ai_guided_static", "not_verified.inferred_candidate", "not_verified.abstained", "not_verified.contradicted"]),
};

function readNdjson(p: string): any[] {
  if (!existsSync(p)) return [];
  try { return readFileSync(p, "utf8").split("\n").map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l)); }
  catch { return []; }
}
function glob1(dir: string, leafTest: (name: string) => boolean): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir)) {
    const full = path.join(dir, e);
    try { if (statSync(full).isDirectory()) { for (const f of readdirSync(full)) if (leafTest(f)) out.push(path.join(full, f)); } } catch {}
  }
  return out;
}

/** Reads the known serve-wired artifacts under repoRoot and returns normalized claims. */
// ----------------------------------------------------------------- ai_inferred read-side dedupe / history merge
// Semantic priority for picking the effective verification within a proposal group (lower wins). contradicted is
// the strongest SAFETY signal; STALE means a prior verification may no longer apply to the current artifact, so it
// must NOT lose to older verified proof (stale beats verified — conservative); verified is positive proof only if
// not superseded by stale/contradicted; pending/no-result the weakest.
function aiRowPriority(r: any): number {
  const s = String(r?.verification?.status ?? r?.__verification?.status ?? r?.status ?? "");
  if (s === "contradicted" || s === "contradicted_by_rescan") return 1;
  if (s.startsWith("stale")) return 2;
  if (s === "verified_exact" || s.startsWith("verified_by_rescan")) return 3;
  if (s.startsWith("still_unproven")) return 4;
  if (s === "ai_inferred_pending_verification" || s === "ai_inferred_pending_review" || s === "ai_inferred_saved" || s === "verification_requested" || s === "") return 5;
  return 6;
}
// Proposal identity: the STABLE proposal semantic (gap_id + candidate), so re-submissions whose annotationId
// differs only by created_at still merge (required to fix the real-run pending+verified history). Falls back to
// annotationId, then to gap+candidate. NEVER uses rationale/ai_confidence/model/prompt/created_at/verifiedAt.
function aiIdentity(r: any): string {
  if (r?.gap_id && (r?.candidate?.id || r?.candidate?.symbolId)) return `gc:${r.gap_id}|${r?.candidate?.id ?? ""}|${r?.candidate?.symbolId ?? ""}`;
  if (r?.annotationId) return `aid:${r.annotationId}`;
  return `fb:${r?.gap_id ?? ""}|${r?.candidate?.id ?? ""}|${r?.candidate?.symbolId ?? ""}`;
}
/** Read-side compaction: collapse append-only history into ONE effective row per proposal group by semantic
 *  precedence. Does NOT mutate disk. Hard stamps stay conservative (verified/accepted/ratified:false). A
 *  self-certifying row never makes the group verified (its self-cert is ignored + warned). */
export function buildEffectiveAiInferredRows(rows: any[]): { effective: any[]; rawCount: number; effectiveCount: number; dedupedCount: number } {
  const groups = new Map<string, any[]>();
  for (const r of rows) { const id = aiIdentity(r); (groups.get(id) ?? groups.set(id, []).get(id)!).push(r); }
  const effective: any[] = [];
  for (const [, grp] of groups) {
    let winner = grp[0]; let wp = aiRowPriority(grp[0]);
    for (const r of grp) { const p = aiRowPriority(r); if (p < wp) { wp = p; winner = r; } }  // min priority; tie -> first (append order)
    const selfCert = grp.some((r) => r?.verified === true || r?.accepted === true || r?.ratified === true);
    const hasVerified = grp.some((r) => aiRowPriority(r) === 3);
    const hasStale = grp.some((r) => aiRowPriority(r) === 2);
    const hasContradicted = grp.some((r) => aiRowPriority(r) === 1);
    const warnings: string[] = [];
    if (selfCert) warnings.push("proposal_self_certified_ignored");
    if (hasContradicted && hasVerified) warnings.push("verifier_contradiction_overrode_verified");
    if (hasContradicted && hasStale) warnings.push("verifier_contradiction_overrode_stale");
    // stale won over a verified sibling for the SAME proposal (wp===2 means the chosen effective row is stale):
    // prior proof may no longer apply, so it no longer counts as verified. Conservative, not a disproof.
    if (wp === 2 && hasVerified) warnings.push("stale_overrode_verified");
    // effective row = winner with hard stamps FORCED conservative (the proposal is never trusted; trust is the
    // verification block). This neutralizes any self-cert: the verdict comes only from the chosen verification.
    const eff: any = { ...winner, verified: false, accepted: false, ratified: false, provenance: "ai_inferred", canPresentAsCompleteGraph: false };
    if (warnings.length) eff.__warnings = warnings;
    effective.push(eff);
  }
  return { effective, rawCount: rows.length, effectiveCount: effective.length, dedupedCount: rows.length - effective.length };
}

/** Raw ai_inferred rows with the sibling verification file joined (shared by collect + meta). */
export function readAiInferredRaw(repoRoot: string): any[] {
  const aiRows = readNdjson(path.join(repoRoot, "inferred/ai_inferred_annotations.ndjson"));
  const sib = new Map<string, any>();
  for (const r of readNdjson(path.join(repoRoot, "inferred/ai_inferred_verifications.ndjson"))) {
    if (r?.annotationId && r?.verification) sib.set(String(r.annotationId), r.verification); // last-wins
  }
  return aiRows.map((r) => (!r?.verification && r?.annotationId && sib.has(String(r.annotationId))) ? { ...r, __verification: sib.get(String(r.annotationId)) } : r);
}

export type AiInferredMeta = { rawCount: number; effectiveCount: number; dedupedCount: number };
export function aiInferredMeta(repoRoot: string): AiInferredMeta {
  const { rawCount, effectiveCount, dedupedCount } = buildEffectiveAiInferredRows(readAiInferredRaw(repoRoot));
  return { rawCount, effectiveCount, dedupedCount };
}

export function collectNormalizedClaims(repoRoot: string): NormalizedEvidenceClaim[] {
  const claims: NormalizedEvidenceClaim[] = [];
  const push = (rows: any[], producerId: string, kind: ArtifactKind, artifactPath: string) =>
    rows.forEach((r, i) => claims.push(normalizeEvidence(r, producerId, { artifact_kind: kind, artifact_path: artifactPath, row_index: i })));

  const callsEdges = path.join(repoRoot, "calls/v1/calls_edges.ndjson");
  const callsAbs = path.join(repoRoot, "calls/v1/calls_abstains.ndjson");
  push(readNdjson(callsEdges), "build-scip-calls-edges-v0", "calls_edges", "calls/v1/calls_edges.ndjson");
  push(readNdjson(callsAbs), "build-scip-calls-edges-v0", "calls_abstains", "calls/v1/calls_abstains.ndjson");

  // DATA: use the merged render-pack rays (deduped composition) for proven; adapter unknowns for abstains.
  const rays = path.join(repoRoot, "render-pack/v1/render_data_rays.ndjson");
  readNdjson(rays).forEach((r, i) => claims.push(normalizeEvidence(r, r?.source_adapter_id ?? "unknown-adapter", { artifact_kind: "data_ray", artifact_path: "render-pack/v1/render_data_rays.ndjson", row_index: i })));
  for (const up of glob1(path.join(repoRoot, "adapter-outputs"), (f) => /^repo_.*_unknowns\.ndjson$/.test(f))) {
    const adapter = path.basename(path.dirname(up));
    readNdjson(up).forEach((r, i) => claims.push(normalizeEvidence(r, adapter, { artifact_kind: "data_unknown", artifact_path: path.relative(repoRoot, up).replace(/\\/g, "/"), row_index: i })));
  }

  push(readNdjson(path.join(repoRoot, "unknown-roles/unknown_roles.v0.ndjson")), "unknown-role-builder-v0", "unknown_role", "unknown-roles/unknown_roles.v0.ndjson");

  // ai_inferred: nested row.verification primary; sibling verifications joined by annotationId; THEN read-side
  // dedupe collapses append-only history (old pending + later verified for the same proposal) into one effective
  // row BEFORE normalizing — so stale history is not misread as contradiction. No disk mutation.
  const { effective } = buildEffectiveAiInferredRows(readAiInferredRaw(repoRoot));
  effective.forEach((r, i) => claims.push(normalizeEvidence(r, "ai_inferred", { artifact_kind: "ai_inferred", artifact_path: "inferred/ai_inferred_annotations.ndjson", row_index: i })));
  return claims;
}

function claimKey(c: NormalizedEvidenceClaim): string {
  const s = c.subject; const t = c.target;
  return [c.family, c.claim_kind, s.file ?? "", JSON.stringify(s.span ?? null), t.id ?? t.qualified_name ?? "", c.producer.id].join("|");
}

export type EnvelopeItem = {
  family: EvidenceFamily; claim_kind: ClaimKind; subject: NormalizedEvidenceClaim["subject"]; target: NormalizedEvidenceClaim["target"];
  producer: NormalizedEvidenceClaim["producer"]; verification: NormalizedEvidenceClaim["verification"];
  classification: CoverageClassification; includedBySelectedMode: boolean; source_artifact: string;
  descriptor?: NormalizedEvidenceClaim["descriptor"];
};
export type EvidenceCoverageEnvelope = {
  coverage_mode: CoverageMode;
  items: EnvelopeItem[];
  coverage: {
    selectedCoverageMode: string; includedItemCount: number;
    verifiedDirectStaticCount: number; verifiedAiGuidedStaticCount: number;
    inferredCandidateCount: number; abstainedCount: number; contradictedCount: number; unsupportedCount: number;
    knownGapCount: number; frontHalfGapCount: number; canPresentAsCompleteGraph: false;
    completeForVerifiedLayer: boolean; selectedModeIsDisplayOnly: true; known_gaps: string[]; normalizationConflictCount: number;
    aiInferredRawRowCount: number; aiInferredEffectiveRowCount: number; aiInferredDedupedRowCount: number;
  };
};

/** Build the full coverage envelope from already-normalized (and ai_inferred-deduped) claims. Completeness uses
 *  FULL effective scope; the coverage mode is a display filter only. */
export function buildEnvelope(claims: NormalizedEvidenceClaim[], coverage_mode: CoverageMode, opts?: { producerTruncated?: boolean; aiInferred?: AiInferredMeta }): EvidenceCoverageEnvelope {
  // (1) claim_key conflict detection (cross-row incompatible statuses for the SAME claim).
  const byKey = new Map<string, NormalizedEvidenceClaim[]>();
  for (const c of claims) { const k = claimKey(c); (byKey.get(k) ?? byKey.set(k, []).get(k)!).push(c); }
  const conflictKeys = new Set<string>();
  for (const [k, group] of byKey) {
    const statuses = new Set(group.map((g) => g.verification.status));
    if (statuses.has("proven") && (statuses.has("abstained") || statuses.has("contradicted") || statuses.has("unsupported") || statuses.has("unproven"))) conflictKeys.add(k);
  }
  // (2) SAME-SITE incompatible verified ai_inferred candidates (different candidates, both verified at one site):
  //     a real conflict the claim_key check misses (different targets -> different keys). Group verified
  //     ai_inferred by site+claim_kind; >1 distinct candidate -> conflict.
  const siteConflict = new Set<NormalizedEvidenceClaim>();
  const bySite = new Map<string, NormalizedEvidenceClaim[]>();
  for (const c of claims) {
    if (c.family !== "ai_inferred" || c.verification.status !== "proven") continue;
    const sk = `${c.subject.file ?? ""}|${JSON.stringify(c.subject.span ?? null)}|${c.claim_kind}`;
    (bySite.get(sk) ?? bySite.set(sk, []).get(sk)!).push(c);
  }
  let siteConflictGroups = 0;
  for (const [, grp] of bySite) {
    const cands = new Set(grp.map((c) => c.target.id ?? c.target.qualified_name ?? ""));
    if (cands.size > 1) { siteConflictGroups += 1; grp.forEach((c) => siteConflict.add(c)); }
  }

  let frontHalf = 0, unrecognized = 0, staleOverrodeVerified = 0;
  const warnSet = new Set<string>();
  const items: EnvelopeItem[] = claims.map((c) => {
    const inConflict = conflictKeys.has(claimKey(c)) || siteConflict.has(c);
    let cls = classifyCoverageLayer(c);
    if (inConflict) cls = { layer: "not_verified.contradicted", countsTowardVerifiedCompleteness: false }; // conflict never counts
    if (c.normalization_warnings?.includes("front_half_detection_gap")) frontHalf += 1;
    if (c.normalization_warnings?.includes("stale_overrode_verified")) staleOverrodeVerified += 1;
    if (c.verification.failure_reason === "unrecognized_schema" || c.verification.failure_reason === "unrecognized_or_unverified_source") unrecognized += 1;
    for (const w of c.normalization_warnings ?? []) if (w !== "front_half_detection_gap") warnSet.add(w);
    return {
      family: c.family, claim_kind: c.claim_kind, subject: c.subject, target: c.target, producer: c.producer,
      verification: c.verification, classification: cls,
      includedBySelectedMode: MODE_LAYERS[coverage_mode].has(cls.layer), source_artifact: c.source_artifact,
      ...(c.descriptor ? { descriptor: c.descriptor } : {}),
    };
  });

  const layerCount = (l: CoverageLayer) => items.filter((i) => i.classification.layer === l).length;
  const verifiedDirect = layerCount("verified.direct_static");
  const verifiedAi = layerCount("verified.ai_guided_static");
  const inferred = layerCount("not_verified.inferred_candidate");
  const abstained = layerCount("not_verified.abstained");
  const contradicted = layerCount("not_verified.contradicted");
  const unsupported = items.filter((i) => i.verification.status === "unsupported").length;
  const conflicts = conflictKeys.size + siteConflictGroups;
  const truncated = !!opts?.producerTruncated;

  const aiRaw = opts?.aiInferred?.rawCount ?? claims.filter((c) => c.family === "ai_inferred").length;
  const aiEff = opts?.aiInferred?.effectiveCount ?? claims.filter((c) => c.family === "ai_inferred").length;
  const aiDed = opts?.aiInferred?.dedupedCount ?? 0;

  const known_gaps: string[] = [];
  if (inferred) known_gaps.push(`${inferred} inferred candidate(s) not independently verified`);
  if (abstained) known_gaps.push(`${abstained} abstained row(s)`);
  if (contradicted) known_gaps.push(`${contradicted} contradicted row(s)`);
  if (unsupported) known_gaps.push(`${unsupported} unsupported-family row(s)`);
  if (frontHalf) known_gaps.push(`${frontHalf} front-half detection gap(s)`);
  if (unrecognized) known_gaps.push(`${unrecognized} unrecognized schema/source row(s)`);
  if (siteConflictGroups) known_gaps.push(`${siteConflictGroups} incompatible verified ai_inferred candidate site(s)`);
  if (conflictKeys.size) known_gaps.push(`${conflictKeys.size} normalization conflict(s)`);
  if (staleOverrodeVerified) known_gaps.push(`${staleOverrodeVerified} ai_inferred verification became stale and no longer counts as verified`);
  for (const w of warnSet) known_gaps.push(`ai_inferred warning: ${w}`);
  if (truncated) known_gaps.push(`producer truncation occurred`);

  const total = items.length;
  const completeForVerifiedLayer =
    total > 0 && (verifiedDirect + verifiedAi) === total &&
    inferred === 0 && abstained === 0 && contradicted === 0 && unsupported === 0 &&
    frontHalf === 0 && conflicts === 0 && unrecognized === 0 && !truncated;

  return {
    coverage_mode, items,
    coverage: {
      selectedCoverageMode: coverage_mode,
      includedItemCount: items.filter((i) => i.includedBySelectedMode).length,
      verifiedDirectStaticCount: verifiedDirect, verifiedAiGuidedStaticCount: verifiedAi,
      inferredCandidateCount: inferred, abstainedCount: abstained, contradictedCount: contradicted, unsupportedCount: unsupported,
      knownGapCount: inferred + abstained + contradicted + unsupported + frontHalf, frontHalfGapCount: frontHalf,
      canPresentAsCompleteGraph: false, completeForVerifiedLayer, selectedModeIsDisplayOnly: true,
      known_gaps, normalizationConflictCount: conflicts,
      aiInferredRawRowCount: aiRaw, aiInferredEffectiveRowCount: aiEff, aiInferredDedupedRowCount: aiDed,
    },
  };
}

/** Convenience: read a repo root and produce the envelope (with ai_inferred raw/effective/deduped counts). */
export function classifyRepo(repoRoot: string, coverage_mode: CoverageMode = "full_with_abstentions"): EvidenceCoverageEnvelope {
  return buildEnvelope(collectNormalizedClaims(repoRoot), coverage_mode, { aiInferred: aiInferredMeta(repoRoot) });
}

// ----------------------------------------------------------------- CLI
if (import.meta.url === `file://${process.argv[1]}`.replace(/\\/g, "/") || process.argv[1]?.endsWith("evidence-classifier-v0.ts")) {
  const root = process.argv[2];
  const mode = (process.argv[3] as CoverageMode) || "full_with_abstentions";
  if (root) {
    const env = classifyRepo(root, mode);
    process.stdout.write(JSON.stringify(env.coverage, null, 2) + "\n");
  }
}
