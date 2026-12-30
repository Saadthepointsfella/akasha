// Akasha Concrete Eligible Gap Surface v0 — a READ-SIDE enricher that feeds the batch gap-fill driver.
//
// It reads EXISTING gap/unknown/CALLS artifacts and emits a ranked list of CONCRETE fillable gaps (with a real
// file/line and a valid gap_id) for the three kinds proposeResolution can verify: unresolved_ref,
// unindexed_callee, dynamic_call. It is NOT a verifier/producer/substrate/render-pack/serve-path change. It does
// NOT scan, parse source, call AI, propose fills, write sidecar rows, or mutate existing artifacts. Rows without
// a concrete site are NOT dropped — they go to an ineligible ledger (silent absence is the one sin we have
// actually learned to avoid). canPresentAsCompleteGraph stays false.

import fs from "node:fs";
import path from "node:path";
import { listUnknowns, type UnknownItem } from "./mcp-topology-reader-v0";
import { makeGapId, parseGapId } from "./change-criterion-context-pack-v0";
import { mapUnknownToRankedGap, ELIGIBLE_GAP_KINDS } from "./batch-gap-fill-driver-v0";
import { mapReason, computeInstanceCeiling, type Ceiling, type GapClass } from "./lib/gap-capability-registry-v0";

type Json = Record<string, any>;
const ROOT = process.cwd();
const resolveTarget = (t: string) => (path.isAbsolute(t) ? t : path.join(ROOT, t));
const normPath = (p: string) => String(p || "").replace(/\\/g, "/").replace(/^\.\//, "");

export const ELIGIBLE_GAP_SCHEMA = "akasha.eligible_gap.v0" as const;
export const INELIGIBLE_GAP_SCHEMA = "akasha.ineligible_gap.v0" as const;
export const SURFACE_SUMMARY_SCHEMA = "akasha.eligible_gap_surface.summary.v0" as const;

export const ELIGIBLE_SURFACE_REL = "eligible-gaps/v0/eligible_gap_surface.ndjson";
export const INELIGIBLE_LEDGER_REL = "eligible-gaps/v0/ineligible_gap_ledger.ndjson";

export type GapKind = "unresolved_ref" | "unindexed_callee" | "dynamic_call";
export type IneligibleReason = "missing_file_or_line" | "unsupported_gap_kind" | "front_half_gap" | "unsupported_family" | "not_fillable" | "missing_gap_id" | "broad_detection_gap" | "external_or_noise" | "duplicate_noncanonical_gap_id";

export type EligibleGapRow = {
  schemaVersion: typeof ELIGIBLE_GAP_SCHEMA;
  gap_id: string; gap_kind: GapKind;
  file: string; line: number; span?: [number, number] | null;
  unknownId?: string | null;
  source_ref: { artifact: string; row_id?: string | null; row_index?: number | null } | Array<{ artifact: string; row_id?: string | null; row_index?: number | null }>;
  role?: string | null; origin?: string | null; resolutionState?: string | null; matchKind?: string | null;
  target_hint?: { name?: string | null; symbolId?: string | null; calleeText?: string | null; receiverText?: string | null };
  rank: { global_rank: number; role_band?: number | null; fan_in?: number | null; source_order: number; rank_source: "listUnknowns" | "calls_abstains" | "dispatch_unknowns" | "merged" };
  eligibility: { eligible: true; reason: "concrete_site" };
  // capability envelope (registry-sourced): the surface never advertises a fill the verifier cannot deliver.
  // dynamic_call is eligible-as-a-SITE but carries ANNOTATION_ONLY + blocked_by — no confirmable claim.
  ceiling: Ceiling; proposable: boolean; blocked_by?: string | null;
  canPresentAsCompleteGraph: false;
};
export type IneligibleGapRow = {
  schemaVersion: typeof INELIGIBLE_GAP_SCHEMA;
  source_ref: { artifact: string; row_id?: string | null; row_index?: number | null };
  unknownId?: string | null; role?: string | null; origin?: string | null;
  reason: IneligibleReason; canPresentAsCompleteGraph: false;
};

// ---- CALLS abstain reason -> gap kind/ceiling is now the SINGLE-SOURCE mapReason() from the gap capability
// registry (shared with change-criterion-context-pack). A reason yields identical {kind, proposable, ceiling}
// through both surfaces. Ledger reason for a non-proposable abstain is a surface-local presentation detail. --
function abstainLedgerReason(reason: string): IneligibleReason {
  return reason === "external_callee" ? "external_or_noise" : "not_fillable";
}

function readNd(fp: string): Json[] { if (!fs.existsSync(fp)) return []; const t = fs.readFileSync(fp, "utf8").trim(); return t ? t.split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) as Json[] : []; }

type Candidate = { kind: GapKind; file: string; line: number; unknownId?: string | null; role?: string | null; origin?: string | null; resolutionState?: string | null; matchKind?: string | null;
  target_hint?: EligibleGapRow["target_hint"]; source_ref: { artifact: string; row_id?: string | null; row_index?: number | null }; rank_source: EligibleGapRow["rank"]["rank_source"]; role_band?: number | null; fan_in?: number | null; source_order: number; gap_id_existing?: string | null;
  ceiling?: Ceiling; blocked_by?: string | null };

const ROLE_BAND: Record<string, number> = { data_relevant_gap: 0, code_context_gap: 1, structural_gap: 2, external_or_noise: 3 };

export type BuildOpts = { includeDynamic?: boolean; limit?: number };

/** Build the concrete eligible gap surface + the ineligible ledger from existing artifacts. Pure read. */
export function buildEligibleGapSurface(targetRootInput: string, opts: BuildOpts = {}): { eligible: EligibleGapRow[]; ineligible: IneligibleGapRow[]; summary: Json } {
  const targetRoot = resolveTarget(targetRootInput);
  const includeDynamic = opts.includeDynamic !== false;
  const eligibleCandidates: Candidate[] = [];
  const ineligible: IneligibleGapRow[] = [];

  // ---- Source A: listUnknowns ranked surface (rank-preserving; reuse the driver's eligibility mapper so the
  //      surface and the driver agree on what is fillable). ----
  let ranked: UnknownItem[] = [];
  try { ranked = (listUnknowns(targetRoot, { tier: "verified_plus_inferred", limit: 500 }).ranked as UnknownItem[]) ?? []; } catch { ranked = []; }
  ranked.forEach((it, i) => {
    const g = mapUnknownToRankedGap(it, i);
    const src = { artifact: "unknown-roles/listUnknowns", row_id: String(it.unknownId ?? ""), row_index: i };
    if (g.eligible && g.gap_kind && g.file && g.line != null) {
      const ceiling = computeInstanceCeiling(g.gap_kind as GapClass);
      eligibleCandidates.push({ kind: g.gap_kind as GapKind, file: g.file, line: g.line, unknownId: it.unknownId ?? null, role: it.unknownRole ?? null, origin: it.origin ?? null,
        resolutionState: it.resolutionState ?? null, matchKind: it.matchKind ?? null, target_hint: { name: it.observedEvidence?.observedName ?? null, symbolId: null },
        source_ref: src, rank_source: "listUnknowns", role_band: ROLE_BAND[String(it.unknownRole)] ?? null, fan_in: typeof it.hotnessScore === "number" ? it.hotnessScore : null, source_order: i, gap_id_existing: g.gap_id ?? null,
        ceiling, blocked_by: null });
    } else {
      ineligible.push({ schemaVersion: INELIGIBLE_GAP_SCHEMA, source_ref: src, unknownId: it.unknownId ?? null, role: it.unknownRole ?? null, origin: it.origin ?? null, reason: ledgerReason(g.ineligible_reason), canPresentAsCompleteGraph: false });
    }
  });

  // ---- Source B: CALLS abstains (the concrete call-site source: dynamic dispatch, unresolved refs, etc.). ----
  const abstains = readNd(path.join(targetRoot, "calls/v1/calls_abstains.ndjson"));
  abstains.forEach((r, i) => {
    const src = { artifact: "calls/v1/calls_abstains.ndjson", row_id: null, row_index: i };
    const reason = String(r?.reason ?? r?.callerGapSubreason ?? "");
    const file = normPath(r?.callSite?.file ?? r?.caller?.file ?? "");
    const line = Number(r?.callSite?.startLine ?? r?.callSite?.line ?? NaN);
    const m = mapReason(reason);
    // NOT_PROPOSABLE (external_callee / non_callable_target / unmapped) -> ineligible ledger, never a fill.
    if (!m.proposable || !m.proposable_kind) { ineligible.push({ schemaVersion: INELIGIBLE_GAP_SCHEMA, source_ref: src, role: null, origin: reason, reason: abstainLedgerReason(reason), canPresentAsCompleteGraph: false }); return; }
    if (!file || !Number.isFinite(line)) { ineligible.push({ schemaVersion: INELIGIBLE_GAP_SCHEMA, source_ref: src, origin: reason, reason: "missing_file_or_line", canPresentAsCompleteGraph: false }); return; }
    eligibleCandidates.push({ kind: m.proposable_kind, file, line, role: null, origin: reason, resolutionState: null, matchKind: reason === "unmatched_syntax" || reason === "unmatched_scip" ? reason : null,
      target_hint: { calleeText: r?.calleeText ?? null, receiverText: r?.receiverText ?? r?.callSite?.receiverText ?? null, name: r?.calleeText ?? null }, source_ref: src, rank_source: "calls_abstains", role_band: null, fan_in: null, source_order: i,
      ceiling: m.ceiling, blocked_by: m.blocked_by });
  });

  // ---- include-dynamic gate: move dynamic_call candidates to the ledger when disabled. ----
  const kept: Candidate[] = [];
  for (const c of eligibleCandidates) {
    if (!includeDynamic && c.kind === "dynamic_call") { ineligible.push({ schemaVersion: INELIGIBLE_GAP_SCHEMA, source_ref: c.source_ref, unknownId: c.unknownId ?? null, role: c.role ?? null, origin: c.origin ?? null, reason: "unsupported_gap_kind", canPresentAsCompleteGraph: false }); continue; }
    kept.push(c);
  }

  // ---- gap_id construction + dedupe by gap_id (listUnknowns candidates first, in rank order, then abstains in
  //      artifact order — so the FIRST occurrence carries the best rank; later dups only merge metadata). ----
  const byGapId = new Map<string, EligibleGapRow>();
  for (const c of kept) {
    const gap_id = (c.gap_id_existing && parseGapId(c.gap_id_existing)) ? c.gap_id_existing : makeGapId(c.kind, c.file, c.line);
    if (!parseGapId(gap_id)) { ineligible.push({ schemaVersion: INELIGIBLE_GAP_SCHEMA, source_ref: c.source_ref, unknownId: c.unknownId ?? null, role: c.role ?? null, origin: c.origin ?? null, reason: "missing_gap_id", canPresentAsCompleteGraph: false }); continue; }
    const existing = byGapId.get(gap_id);
    if (existing) {
      // merge: union source refs + target hints, keep the best (lowest) rank already held by `existing`.
      const refs = Array.isArray(existing.source_ref) ? existing.source_ref : [existing.source_ref];
      refs.push(c.source_ref); existing.source_ref = refs;
      existing.target_hint = { ...(existing.target_hint ?? {}), ...Object.fromEntries(Object.entries(c.target_hint ?? {}).filter(([, v]) => v != null)) };
      if (!existing.role && c.role) existing.role = c.role;
      if (!existing.origin && c.origin) existing.origin = c.origin;
      continue;
    }
    const ceiling = c.ceiling ?? computeInstanceCeiling(c.kind as GapClass);
    byGapId.set(gap_id, { schemaVersion: ELIGIBLE_GAP_SCHEMA, gap_id, gap_kind: c.kind, file: c.file, line: c.line, span: [c.line, c.line], unknownId: c.unknownId ?? null,
      source_ref: c.source_ref, role: c.role ?? null, origin: c.origin ?? null, resolutionState: c.resolutionState ?? null, matchKind: c.matchKind ?? null, target_hint: c.target_hint,
      rank: { global_rank: -1, role_band: c.role_band ?? null, fan_in: c.fan_in ?? null, source_order: c.source_order, rank_source: c.rank_source }, eligibility: { eligible: true, reason: "concrete_site" },
      ceiling, proposable: true, blocked_by: c.blocked_by ?? null, canPresentAsCompleteGraph: false });
  }

  // ---- assign global_rank by insertion order (listUnknowns rank order, then calls_abstains artifact order). ----
  let eligible = [...byGapId.values()];
  eligible.forEach((row, idx) => { row.rank.global_rank = idx; });
  if (opts.limit && opts.limit > 0) eligible = eligible.slice(0, opts.limit);

  const byKind: Record<string, number> = { unresolved_ref: 0, unindexed_callee: 0, dynamic_call: 0 };
  for (const r of eligible) byKind[r.gap_kind] += 1;
  const byIneligibleReason: Record<string, number> = {};
  for (const r of ineligible) byIneligibleReason[r.reason] = (byIneligibleReason[r.reason] ?? 0) + 1;

  const summary: Json = { schemaVersion: SURFACE_SUMMARY_SCHEMA, repoRoot: targetRoot, eligibleCount: eligible.length, ineligibleCount: ineligible.length, byKind, byIneligibleReason,
    out: { eligible: ELIGIBLE_SURFACE_REL, ineligible: INELIGIBLE_LEDGER_REL }, canPresentAsCompleteGraph: false };
  return { eligible, ineligible, summary };
}

function ledgerReason(driverReason?: string): IneligibleReason {
  if (!driverReason) return "not_fillable";
  if (driverReason === "missing_file_or_line") return "missing_file_or_line";
  if (driverReason === "front_half_gap") return "front_half_gap";
  if (driverReason === "unsupported_family") return "unsupported_family";
  if (driverReason === "external_or_noise") return "external_or_noise";
  if (driverReason === "missing_gap_id") return "missing_gap_id";
  if (driverReason === "no_fillable_gap_kind") return "not_fillable";
  if (driverReason.startsWith("unsupported_gap_kind")) return "unsupported_gap_kind";
  return "not_fillable";
}

/** Write the surface + ledger as additive NDJSON under the run root. Returns the summary with resolved paths. */
export function writeEligibleGapSurface(targetRootInput: string, opts: BuildOpts = {}): Json {
  const targetRoot = resolveTarget(targetRootInput);
  const { eligible, ineligible, summary } = buildEligibleGapSurface(targetRoot, opts);
  const elFp = path.join(targetRoot, ELIGIBLE_SURFACE_REL);
  const inFp = path.join(targetRoot, INELIGIBLE_LEDGER_REL);
  fs.mkdirSync(path.dirname(elFp), { recursive: true });
  fs.writeFileSync(elFp, eligible.map((r) => JSON.stringify(r)).join("\n") + (eligible.length ? "\n" : ""), "utf8");
  fs.writeFileSync(inFp, ineligible.map((r) => JSON.stringify(r)).join("\n") + (ineligible.length ? "\n" : ""), "utf8");
  return { ...summary, out: { eligible: path.relative(targetRoot, elFp).replace(/\\/g, "/"), ineligible: path.relative(targetRoot, inFp).replace(/\\/g, "/") } };
}

// ---- CLI ----
function parseArgs(argv: string[]): Json {
  const o: Json = { includeDynamic: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo") o.repo = argv[++i];
    else if (a === "--out") o.out = argv[++i];
    else if (a === "--limit") o.limit = Number(argv[++i]);
    else if (a === "--include-dynamic") o.includeDynamic = String(argv[++i]).toLowerCase() !== "false";
  }
  return o;
}
function isMain(): boolean { try { return path.resolve(process.argv[1] ?? "") === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")); } catch { return false; } }
if (isMain()) {
  const o = parseArgs(process.argv.slice(2));
  if (!o.repo) { process.stderr.write("usage: --repo <runRoot> [--out path] [--limit N] [--include-dynamic true|false]\n"); process.exit(2); }
  const summary = writeEligibleGapSurface(o.repo, { includeDynamic: o.includeDynamic, ...(o.limit ? { limit: o.limit } : {}) });
  if (o.out) { fs.mkdirSync(path.dirname(resolveTarget(o.out)), { recursive: true }); fs.writeFileSync(resolveTarget(o.out), JSON.stringify(summary, null, 2), "utf8"); }
  process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
  process.exit(0);
}
