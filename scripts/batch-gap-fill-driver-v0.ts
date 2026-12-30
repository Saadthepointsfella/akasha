// Akasha Batch Gap-Fill Driver v0 — a BOUNDED ORCHESTRATION driver over existing machinery.
//
// It is NOT a verifier, NOT a producer, NOT a substrate/render-pack/serve-path change. It walks a selected
// scope of ranked gaps, asks an EXTERNAL proposer for candidate fills, submits each fill through the existing
// `proposeResolution` path (which writes the ai_inferred sidecar + runs the sidecar-blind verifier), then
// reports how the evidence-classifier buckets changed. No scans in v0. No rescan in v0. No Docker. No proof
// re-derivation in the driver. No direct verified-row writes. No proposal trust. The driver NEVER decides a
// verdict — it records what `proposeResolution` returned. canPresentAsCompleteGraph stays false.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { listUnknowns, autocomplete, INFERRED_SIDECAR_REL, type UnknownItem, type AutocompleteScope } from "./mcp-topology-reader-v0";
import { proposeResolution, type ProposeResolutionInput } from "./propose-verify-resolution-v0";
import { makeGapId, parseGapId } from "./change-criterion-context-pack-v0";
import { classifyRepo } from "./evidence-classifier-v0";
import { runRescanPhase, rescanEligibleGaps } from "./batch-gap-fill-rescan-v1";
import { ELIGIBLE_GAP_KINDS as REGISTRY_ELIGIBLE_GAP_KINDS } from "./lib/gap-capability-registry-v0";

type Json = Record<string, any>;
const ROOT = process.cwd();
const resolveTarget = (t: string) => (path.isAbsolute(t) ? t : path.join(ROOT, t));
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 24);

export const PROPOSAL_REQUEST_SCHEMA = "akasha.batch_gap_fill.proposal_request.v0" as const;
export const PROPOSAL_RESPONSE_SCHEMA = "akasha.batch_gap_fill.proposal_response.v0" as const;
export const RUN_SCHEMA = "akasha.batch_gap_fill.run.v0" as const;
export const SUMMARY_SCHEMA = "akasha.batch_gap_fill.summary.v0" as const;

export const MAX_FILLS_PER_RUN_DEFAULT = 50;
// v0 fills ONLY these gap kinds. dynamic_call is allowed but expected to land still_unproven (no implementor
// enumerator exists); proposeResolution supports all three. SINGLE-SOURCED from the gap capability registry.
export const ELIGIBLE_GAP_KINDS = REGISTRY_ELIGIBLE_GAP_KINDS;
// A row counts as TERMINAL (idempotency) when its persisted verification has a durable result. pending alone
// is NOT terminal. (Read-side; matches the dedupe/stale precedence statuses.)
const TERMINAL_STATUSES = new Set(["verified_exact", "still_unproven", "contradicted", "stale"]);
const isTerminalStatus = (s: string) => TERMINAL_STATUSES.has(s) || /^verified_by_rescan/.test(s);

// ----------------------------------------------------------------- types
export type RankedGap = {
  index: number;
  unknownId?: string;
  gap_id?: string;
  gap_kind?: string;
  role?: string;
  file?: string;
  line?: number;
  span?: [number, number] | null;
  source_ref?: string;
  eligible: boolean;
  ineligible_reason?: string;
  // join hints for table scope (filesystem/substrate facts only)
  relatedObjectIds?: string[];
  relatedDataRayIds?: string[];
  roleEvidenceRefs?: string[];
};
export type ScopeSnapshot = {
  repoRoot: string;
  scope: string;
  scopeSnapshotHash: string;
  createdAtInput?: string;
  rankedGapIds: string[];
  rankedGaps: RankedGap[];
};
export type GapFillProposalRequest = {
  schemaVersion: typeof PROPOSAL_REQUEST_SCHEMA;
  repoRoot: string; run_id: string; scope: string;
  gap: { gap_id: string; gap_kind: string; unknownId?: string; role?: string; file: string; line?: number; span?: [number, number] | null };
  autocompletePacket: unknown;
  scopedSource?: { file: string; excerpt: string; startLine: number; endLine: number };
  instructions: { mustReturnJson: true; mayAbstain: true; doNotClaimVerification: true; rationaleIsDisplayOnly: true };
};
export type GapFillProposalResponse = {
  schemaVersion?: string;
  gap_id: string;
  decision: "propose" | "abstain";
  candidate?: { id: string; symbolId?: string | null };
  evidence_pointers?: Array<{ file?: string; span?: [number, number] | null; note?: string }>;
  rationale?: string;
};
export type Proposer = (req: GapFillProposalRequest) => GapFillProposalResponse;

// ----------------------------------------------------------------- io helpers
function readNd(fp: string): Json[] { if (!fs.existsSync(fp)) return []; const t = fs.readFileSync(fp, "utf8").trim(); return t ? t.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []; }
function readJson(fp: string): Json | null { try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return null; } }
function repoIdentity(targetRoot: string): string {
  const m = readJson(path.join(targetRoot, "repo-scan-manifest.v0.json")) || readJson(path.join(targetRoot, "../../current.json")) || {};
  const repo = (m as any).repo || {};
  return String((m as any).repoId || (m as any).repo_id || repo.safeRepoSlug || path.basename(targetRoot));
}

// ----------------------------------------------------------------- gap-kind derivation + eligibility
/** Map a ranked unknown (UnknownItem or a synthetic shape with the same read fields) to its fillable gap kind.
 *  Reads only deterministic resolution facts — never framework/table/source text. */
export function deriveGapKind(it: any): string | null {
  if (it?.origin === "dispatch_unknown") return "dynamic_call";
  const rs = it?.resolutionState ?? it?.semantic?.resolutionState;
  const mk = it?.matchKind;
  if (rs === "unresolved") return "unresolved_ref";
  if (mk === "unmatched_syntax" || mk === "unmatched_scip") return "unindexed_callee";
  if (rs === "external") return "external";        // ineligible kind, but classified (not a vibe)
  return null;
}
const hasFrontHalf = (it: any) =>
  /front_half/i.test(String(it?.origin ?? "")) || /front_half/i.test(String(it?.reason ?? "")) ||
  (Array.isArray(it?.roleCaveats) && it.roleCaveats.some((c: any) => /front_half/i.test(String(c))));
const hasUnsupportedFamily = (it: any) =>
  Array.isArray(it?.roleCaveats) && it.roleCaveats.some((c: any) => /unsupported_family/i.test(String(c)));

/** Build a RankedGap from a ranked unknown, classifying eligibility. NEVER invents a gap_id from vibes:
 *  if a concrete (kind, file, line) cannot be produced, the gap is ineligible with a precise reason. */
export function mapUnknownToRankedGap(it: any, index: number): RankedGap {
  const file = it?.file || undefined;
  const lineRaw = it?.range?.startLine ?? it?.range?.start?.line ?? it?.line;
  const line = Number.isFinite(Number(lineRaw)) ? Number(lineRaw) : undefined;
  const role = it?.unknownRole ?? it?.role;
  const base: RankedGap = {
    index, unknownId: it?.unknownId, role, file, line,
    span: (line != null ? [line, line] : null),
    source_ref: String(it?.unknownId ?? (file ? `${file}:${line ?? 0}` : `idx:${index}`)),
    eligible: false,
    relatedObjectIds: Array.isArray(it?.relatedObjectIds) ? it.relatedObjectIds : undefined,
    relatedDataRayIds: Array.isArray(it?.relatedDataRayIds) ? it.relatedDataRayIds : undefined,
    roleEvidenceRefs: Array.isArray(it?.roleEvidenceRefs) ? it.roleEvidenceRefs : undefined,
  };
  const ineligible = (reason: string): RankedGap => ({ ...base, eligible: false, ineligible_reason: reason });

  if (role === "external_or_noise") return ineligible("external_or_noise");
  if (hasFrontHalf(it)) return ineligible("front_half_gap");
  if (hasUnsupportedFamily(it)) return ineligible("unsupported_family");
  const kind = deriveGapKind(it);
  if (!kind) return ineligible("no_fillable_gap_kind");
  if (!ELIGIBLE_GAP_KINDS.has(kind)) return ineligible(`unsupported_gap_kind:${kind}`);
  if (!file || line == null) return ineligible("missing_file_or_line");
  const gap_id = (it?.gap_id && parseGapId(it.gap_id)) ? String(it.gap_id) : makeGapId(kind, file, line);
  if (!parseGapId(gap_id)) return ineligible("missing_gap_id");
  return { ...base, gap_kind: kind, gap_id, eligible: true };
}

// ----------------------------------------------------------------- default unknowns provider (real run)
export type UnknownsProvider = (targetRoot: string) => any[];
const defaultUnknownsProvider: UnknownsProvider = (targetRoot) => {
  const surface = listUnknowns(targetRoot, { tier: "verified_plus_inferred", limit: 500 });
  return (surface.ranked as UnknownItem[]) ?? [];
};

// ----------------------------------------------------------------- scope selection
export class ScopeUnresolvable extends Error { constructor() { super("SCOPE_UNRESOLVABLE"); } }
/** Apply the scope filter to the globally-ranked unknowns, PRESERVING the existing deterministic order
 *  (the driver never re-ranks). Returns the in-scope ranked unknowns (raw, not yet mapped). */
export function selectScopeRaw(rankedRaw: any[], scope: string): any[] {
  const [kind, ...rest] = scope.split(":");
  const value = rest.join(":");
  if (kind === "top-n") {
    const n = Math.max(0, Number(value) | 0);
    return rankedRaw.slice(0, n);
  }
  if (kind === "file") {
    return rankedRaw.filter((it) => String(it?.file ?? "") === value);
  }
  if (kind === "role") {
    return rankedRaw.filter((it) => String(it?.unknownRole ?? it?.role ?? "") === value);
  }
  if (kind === "table") {
    const refsObj = (it: any) => {
      const pools = [it?.relatedObjectIds, it?.relatedDataRayIds, it?.roleEvidenceRefs].filter(Array.isArray) as any[][];
      return pools.some((arr) => arr.some((x) => String(x).includes(value)));
    };
    const matched = rankedRaw.filter(refsObj);
    if (matched.length === 0) throw new ScopeUnresolvable();   // no explicit join — do not invent a relationship
    return matched;
  }
  throw new Error(`UNKNOWN_SCOPE_KIND:${kind}`);
}

/** Materialize the stable per-scope snapshot. The hash is deterministic from repo identity + scope + the
 *  ORDERED gap identities (unknownId/gap_id/source_ref) — never wall-clock time. */
export function buildScopeSnapshot(targetRoot: string, scope: string, rankedRaw: any[], createdAtInput?: string): ScopeSnapshot {
  const inScope = selectScopeRaw(rankedRaw, scope);
  const rankedGaps = inScope.map((it, i) => mapUnknownToRankedGap(it, i));
  const rankedGapIds = rankedGaps.map((g) => g.gap_id ?? "");
  const hashInput = JSON.stringify([repoIdentity(targetRoot), scope, rankedGaps.map((g) => [g.unknownId ?? "", g.gap_id ?? "", g.source_ref ?? ""])]);
  return { repoRoot: targetRoot, scope, scopeSnapshotHash: sha(hashInput), ...(createdAtInput ? { createdAtInput } : {}), rankedGapIds, rankedGaps };
}

// ----------------------------------------------------------------- proposer loader
function parseProposerResponses(text: string): GapFillProposalResponse[] {
  const t = text.trim(); if (!t) return [];
  if (t.startsWith("[")) { try { return JSON.parse(t); } catch { return []; } }
  if (t.startsWith("{")) { try { const o = JSON.parse(t); return Array.isArray(o?.responses) ? o.responses : Object.entries(o).map(([gap_id, v]) => ({ gap_id, ...(v as any) })); } catch { return []; } }
  return t.split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) as GapFillProposalResponse[];
}
function mapFromResponses(list: GapFillProposalResponse[]): Map<string, GapFillProposalResponse> {
  const m = new Map<string, GapFillProposalResponse>();
  for (const r of list) if (r && r.gap_id) m.set(String(r.gap_id), r);
  return m;
}
/** Build a Proposer from the --proposer spec. The driver contains NO model logic; it only marshals requests
 *  and validates responses. fixture/stdin pre-load a response stream (batch-friendly); command invokes an
 *  external process per gap. Convention: command receives AKASHA_PROPOSER_REQUEST=<path> and writes JSON to
 *  stdout (or to AKASHA_PROPOSER_RESPONSE=<path> if it prefers). */
export function loadProposer(spec: string, opts: { stdinText?: string; tmpDir?: string } = {}): { proposer: Proposer; mode: "fixture" | "stdin" | "command" } {
  const [mode, ...rest] = spec.split(":");
  const arg = rest.join(":");
  if (mode === "fixture") {
    const m = mapFromResponses(parseProposerResponses(fs.readFileSync(resolveTarget(arg), "utf8")));
    return { mode: "fixture", proposer: (req) => m.get(req.gap.gap_id) ?? { gap_id: req.gap.gap_id, decision: "abstain" } };
  }
  if (mode === "stdin") {
    const m = mapFromResponses(parseProposerResponses(opts.stdinText ?? ""));
    return { mode: "stdin", proposer: (req) => m.get(req.gap.gap_id) ?? { gap_id: req.gap.gap_id, decision: "abstain" } };
  }
  if (mode === "command") {
    const tmpDir = opts.tmpDir ?? path.join(resolveTarget("."), ".tmp-batch-gap-fill");
    return {
      mode: "command",
      proposer: (req) => {
        fs.mkdirSync(tmpDir, { recursive: true });
        const reqPath = path.join(tmpDir, `req-${sha(req.gap.gap_id)}.json`);
        const respPath = path.join(tmpDir, `resp-${sha(req.gap.gap_id)}.json`);
        fs.writeFileSync(reqPath, JSON.stringify(req), "utf8");
        const parts = arg.split(/\s+/); const cmd = parts[0]!; const cmdArgs = parts.slice(1);
        const out = execFileSync(cmd, cmdArgs, { env: { ...process.env, AKASHA_PROPOSER_REQUEST: reqPath, AKASHA_PROPOSER_RESPONSE: respPath }, encoding: "utf8" });
        const text = fs.existsSync(respPath) ? fs.readFileSync(respPath, "utf8") : out;
        const list = parseProposerResponses(text);
        return list[0] ?? { gap_id: req.gap.gap_id, decision: "abstain" };
      },
    };
  }
  throw new Error(`UNKNOWN_PROPOSER_MODE:${mode}`);
}

/** Validate a proposer response against the request. Returns null with a reason on any violation; the driver
 *  then records proposer_invalid_response and writes NO sidecar row. Proposer-supplied verification/confidence
 *  fields are ignored entirely. */
export function validateResponse(req: GapFillProposalRequest, resp: any): { ok: true; decision: "propose" | "abstain"; candidate?: { id: string; symbolId?: string | null } } | { ok: false; reason: string } {
  if (!resp || typeof resp !== "object") return { ok: false, reason: "non_object_response" };
  if (String(resp.gap_id) !== req.gap.gap_id) return { ok: false, reason: "gap_id_mismatch" };
  if (resp.decision !== "propose" && resp.decision !== "abstain") return { ok: false, reason: "bad_decision" };
  if (resp.decision === "abstain") {
    if (resp.candidate != null) return { ok: false, reason: "abstain_with_candidate" };
    return { ok: true, decision: "abstain" };
  }
  const cand = resp.candidate;
  if (!cand || typeof cand !== "object" || !cand.id || typeof cand.id !== "string") return { ok: false, reason: "missing_candidate_id" };
  return { ok: true, decision: "propose", candidate: { id: String(cand.id), symbolId: cand.symbolId ?? null } };
}

// ----------------------------------------------------------------- sidecar idempotency state
const propIdentity = (gap_id: string, cand: { id?: string; symbolId?: string | null }) => `${gap_id}|${cand?.id ?? ""}|${cand?.symbolId ?? ""}`;
function readSidecarTerminalState(targetRoot: string): { terminalGapIds: Set<string>; terminalProposalIds: Set<string> } {
  const rows = readNd(path.join(targetRoot, INFERRED_SIDECAR_REL));
  const terminalGapIds = new Set<string>(); const terminalProposalIds = new Set<string>();
  for (const r of rows) {
    const st = String(r?.verification?.status ?? r?.status ?? "");
    if (!isTerminalStatus(st)) continue;
    if (r?.gap_id) terminalGapIds.add(String(r.gap_id));
    if (r?.gap_id && r?.candidate) terminalProposalIds.add(propIdentity(String(r.gap_id), r.candidate));
  }
  return { terminalGapIds, terminalProposalIds };
}

// ----------------------------------------------------------------- journal
export type ProcessedRow = {
  index: number; gap_id: string;
  status: "proposed" | "ai_abstained" | "skipped_existing_terminal_gap" | "skipped_existing_exact_candidate" | "skipped_unsupported_gap_kind" | "proposer_invalid_response" | "propose_resolution_error" | "dry_run_proposed";
  candidate: { id: string; symbolId?: string | null } | null;
  verdict: "verified_exact" | "still_unproven" | "contradicted" | "stale" | "verified_possible" | null;
  sidecar_annotationId: string | null;
  failure_reason: string | null;
};
export type RunJournal = {
  schemaVersion: typeof RUN_SCHEMA;
  run_id: string; repoRoot: string; scope: string; scopeSnapshotHash: string;
  max: number; allow_alternates: boolean; scan_mode: "none"; startedAtInput?: string;
  cursor: { last_index: number; last_gap_id: string | null };
  processed: ProcessedRow[];
};
function journalDir(targetRoot: string) { return path.join(targetRoot, "inferred", "batch_gap_fill_runs"); }
function journalPath(targetRoot: string, run_id: string) { return path.join(journalDir(targetRoot), `${run_id.replace(/[^a-zA-Z0-9_.:-]/g, "_")}.json`); }
function loadJournal(targetRoot: string, run_id: string): RunJournal | null { return readJson(journalPath(targetRoot, run_id)) as RunJournal | null; }
function writeJournal(targetRoot: string, j: RunJournal) { fs.mkdirSync(journalDir(targetRoot), { recursive: true }); fs.writeFileSync(journalPath(targetRoot, j.run_id), JSON.stringify(j, null, 2), "utf8"); }

// ----------------------------------------------------------------- the driver
export type BatchGapFillOptions = {
  repo: string;
  scope: string;
  proposer?: string;                 // spec string, e.g. "fixture:path"
  proposerImpl?: Proposer;           // direct injection (tests)
  max?: number;
  resume?: string;                   // run_id to resume
  allowAlternates?: boolean;
  dryRun?: boolean;
  out?: string;
  scanMode?: "none" | "rescan";
  createdAt?: string;                // caller-supplied timestamp (Akasha never reads its own clock)
  stdinText?: string;
  unknownsProvider?: UnknownsProvider;   // test injection; default = listUnknowns
  eligibleOnly?: boolean;            // source gaps from the concrete eligible-gap surface instead of listUnknowns
  eligibleSurface?: string;          // override path to eligible_gap_surface.ndjson
  // --- opt-in rescan (v1 prototype) — only active when scanMode === "rescan" ---
  maxRescan?: number;                // default 10
  rescanTimeoutMs?: number;          // default 120000
  rescanDockerRequired?: boolean;    // default true
  rescanRepo?: string;               // source repo for the rebuild step (requestVerificationRescan)
  rescanEngine?: import("./batch-gap-fill-rescan-v1").RescanEngine;  // injection (tests)
  rescanEnv?: import("./batch-gap-fill-rescan-v1").RescanEnv;        // injection (tests)
};

// Source-gaps from the concrete eligible-gap surface (eligible-gap-surface-v0). The driver STILL applies its own
// eligibility filter defensively (mapUnknownToRankedGap re-derives the kind and reuses the surface's gap_id).
export const ELIGIBLE_SURFACE_REL = "eligible-gaps/v0/eligible_gap_surface.ndjson";
function eligibleSurfaceProvider(surfacePath?: string): UnknownsProvider {
  return (targetRoot) => {
    const fp = surfacePath ? resolveTarget(surfacePath) : path.join(targetRoot, ELIGIBLE_SURFACE_REL);
    return readNd(fp).map((r) => ({
      unknownId: r.unknownId ?? (Array.isArray(r.source_ref) ? r.source_ref[0]?.row_id : r.source_ref?.row_id) ?? null,
      file: r.file, range: { startLine: r.line }, unknownRole: r.role ?? "code_context_gap",
      origin: r.gap_kind === "dynamic_call" ? "dispatch_unknown" : "merged_row",
      resolutionState: r.gap_kind === "unresolved_ref" ? "unresolved" : null,
      matchKind: r.gap_kind === "unindexed_callee" ? "unmatched_syntax" : null,
      gap_id: r.gap_id,    // mapUnknownToRankedGap reuses an existing valid gap_id directly (no re-derivation drift)
    }));
  };
}

const bucketsOf = (root: string) => {
  const env = classifyRepo(root, "verified_plus_inferred").coverage;
  return { verified_ai_guided: env.verifiedAiGuidedStaticCount, inferred_candidate: env.inferredCandidateCount, contradicted: env.contradictedCount,
           canPresentAsCompleteGraph: env.canPresentAsCompleteGraph, completeForVerifiedLayer: env.completeForVerifiedLayer };
};

export function runBatchGapFill(options: BatchGapFillOptions): Json {
  const targetRoot = resolveTarget(options.repo);
  const scanMode = options.scanMode ?? "none";   // default no-scan; rescan is OPT-IN (v1 prototype, below)
  const max = Math.max(1, Number(options.max ?? MAX_FILLS_PER_RUN_DEFAULT) | 0);
  const allow_alternates = !!options.allowAlternates;
  const provider = options.unknownsProvider ?? (options.eligibleOnly ? eligibleSurfaceProvider(options.eligibleSurface) : defaultUnknownsProvider);

  // 1) Build the stable scope snapshot (deterministic, per-scope).
  let snapshot: ScopeSnapshot;
  try {
    snapshot = buildScopeSnapshot(targetRoot, options.scope, provider(targetRoot), options.createdAt);
  } catch (e) {
    if (e instanceof ScopeUnresolvable) return { error: "SCOPE_UNRESOLVABLE", scope: options.scope };
    throw e;
  }

  // 2) Resume handling — keyed on scopeSnapshotHash, never naked index.
  const run_id = options.resume ?? `batchgap:${sha(`${repoIdentity(targetRoot)}|${options.scope}|${snapshot.scopeSnapshotHash}|${options.createdAt ?? ""}`)}`;
  let journal: RunJournal | null = options.resume ? loadJournal(targetRoot, options.resume) : loadJournal(targetRoot, run_id);
  let resumed = false;
  if (journal) {
    if (journal.scopeSnapshotHash !== snapshot.scopeSnapshotHash) {
      return { error: "SCOPE_SNAPSHOT_CHANGED", previous_run_id: journal.run_id, previous_hash: journal.scopeSnapshotHash, current_hash: snapshot.scopeSnapshotHash };
    }
    resumed = true;
  } else {
    journal = { schemaVersion: RUN_SCHEMA, run_id, repoRoot: targetRoot, scope: options.scope, scopeSnapshotHash: snapshot.scopeSnapshotHash,
      max, allow_alternates, scan_mode: "none", ...(options.createdAt ? { startedAtInput: options.createdAt } : {}),
      cursor: { last_index: -1, last_gap_id: null }, processed: [] };
  }
  const processedGapIds = new Set(journal.processed.map((p) => p.gap_id));

  // 3) Proposer (skip entirely on a pure scope/eligibility query? no — dry-run still asks the proposer).
  const proposer: Proposer = options.proposerImpl
    ?? loadProposer(options.proposer ?? "", { stdinText: options.stdinText, tmpDir: path.join(targetRoot, ".tmp-batch-gap-fill") }).proposer;

  // 4) Counters + bucket BEFORE.
  const counts = { skipped_unsupported_gap_kind: 0, skipped_existing_terminal_gap: 0, skipped_existing_exact_candidate: 0,
    proposed: 0, ai_abstained: 0, proposer_invalid_response: 0,
    verdicts: { verified_exact: 0, verified_by_rescan: 0, contradicted: 0, still_unproven: 0, stale: 0 } as Record<string, number> };
  const bucketBefore = bucketsOf(targetRoot);

  // ineligible gaps are counted but NEVER sent to the proposer (and NOT counted as AI abstains).
  for (const g of snapshot.rankedGaps) if (!g.eligible) counts.skipped_unsupported_gap_kind += 1;

  const eligible = snapshot.rankedGaps.filter((g) => g.eligible);
  const eligibleUnprocessed = eligible.filter((g) => !processedGapIds.has(g.gap_id!));
  const toProcess = eligibleUnprocessed.slice(0, max);
  const truncated = eligibleUnprocessed.length > max;
  const next = truncated ? eligibleUnprocessed[max]! : null;

  const term = readSidecarTerminalState(targetRoot);

  // 5) Per-gap loop (rank order, up to cap).
  for (const g of toProcess) {
    const gap_id = g.gap_id!;
    const record = (row: Omit<ProcessedRow, "index" | "gap_id">) => {
      journal!.processed.push({ index: g.index, gap_id, ...row });
      journal!.cursor = { last_index: g.index, last_gap_id: gap_id };
      processedGapIds.add(gap_id);
    };

    // 5a) pre-proposer idempotency: gap already terminal + not allowing alternates -> skip before asking.
    if (!allow_alternates && term.terminalGapIds.has(gap_id)) { counts.skipped_existing_terminal_gap += 1; record({ status: "skipped_existing_terminal_gap", candidate: null, verdict: null, sidecar_annotationId: null, failure_reason: "gap_already_terminal" }); continue; }

    // 5b) deterministic packet (existing autocomplete; narrowest scope available).
    const acScope: AutocompleteScope = g.unknownId ? { kind: "unknownId", value: g.unknownId } : { kind: "location", value: `${g.file}:${g.line}` };
    let packet: unknown = null; try { packet = autocomplete(targetRoot, acScope); } catch { packet = { unavailable: true }; }

    // 5c) proposer request + call.
    const req: GapFillProposalRequest = {
      schemaVersion: PROPOSAL_REQUEST_SCHEMA, repoRoot: targetRoot, run_id, scope: options.scope,
      gap: { gap_id, gap_kind: g.gap_kind!, ...(g.unknownId ? { unknownId: g.unknownId } : {}), ...(g.role ? { role: g.role } : {}), file: g.file!, ...(g.line != null ? { line: g.line } : {}), span: g.span ?? null },
      autocompletePacket: packet,
      instructions: { mustReturnJson: true, mayAbstain: true, doNotClaimVerification: true, rationaleIsDisplayOnly: true },
    };
    let rawResp: any; try { rawResp = proposer(req); } catch { rawResp = null; }
    const v = validateResponse(req, rawResp);
    if (!v.ok) { counts.proposer_invalid_response += 1; record({ status: "proposer_invalid_response", candidate: null, verdict: null, sidecar_annotationId: null, failure_reason: v.reason }); continue; }
    if (v.decision === "abstain") { counts.ai_abstained += 1; record({ status: "ai_abstained", candidate: null, verdict: null, sidecar_annotationId: null, failure_reason: null }); continue; }

    const candidate = v.candidate!;
    // 5d) post-proposer idempotency: exact proposal identity already terminal -> skip submit (no dup row).
    if (term.terminalProposalIds.has(propIdentity(gap_id, candidate))) { counts.skipped_existing_exact_candidate += 1; record({ status: "skipped_existing_exact_candidate", candidate, verdict: null, sidecar_annotationId: null, failure_reason: "exact_candidate_already_terminal" }); continue; }

    // 5e) dry-run: asked the proposer, but do NOT submit / write sidecar.
    if (options.dryRun) { counts.proposed += 1; record({ status: "dry_run_proposed", candidate, verdict: null, sidecar_annotationId: null, failure_reason: null }); continue; }

    // 5f) submit through the EXISTING path only. The driver never sets verified fields or writes rows directly.
    const pin: ProposeResolutionInput = { gap_id, candidate: { kind: "callee", id: candidate.id, ...(candidate.symbolId ? { symbolId: candidate.symbolId } : {}) },
      ...(rawResp?.rationale ? { rationale: String(rawResp.rationale) } : {}), ...(options.createdAt ? { created_at: options.createdAt } : {}) };
    let result: any; try { result = proposeResolution(targetRoot, pin); } catch (e: any) { counts.proposer_invalid_response += 0; record({ status: "propose_resolution_error", candidate, verdict: null, sidecar_annotationId: null, failure_reason: String(e?.message ?? e) }); continue; }

    const verdict = String(result?.status ?? "") as ProcessedRow["verdict"];
    if (verdict === "verified_exact") counts.verdicts.verified_exact += 1;
    else if (verdict === "contradicted") counts.verdicts.contradicted += 1;
    else if (verdict === "stale") counts.verdicts.stale += 1;
    else counts.verdicts.still_unproven += 1;
    counts.proposed += 1;
    // update terminal state so a later gap in this same run is idempotent against what we just wrote.
    if (isTerminalStatus(verdict ?? "")) { term.terminalGapIds.add(gap_id); term.terminalProposalIds.add(propIdentity(gap_id, candidate)); }
    record({ status: "proposed", candidate, verdict, sidecar_annotationId: String(result?.proposalRecordId ?? ""), failure_reason: verdict === "verified_exact" ? null : verdict });
  }

  // 6) Persist journal + bucket AFTER no-scan (from the classifier, never raw sidecar counting).
  writeJournal(targetRoot, journal);
  const bucketAfter = bucketsOf(targetRoot);

  // 7) OPT-IN rescan phase (v1 prototype). Only when scanMode === "rescan". The no-scan results above stand;
  //    rescan only re-derives THIS run's still_unproven proposals against fresh evidence via existing machinery.
  let rescanField: Json = { implemented: false, attempted: 0, promoted: 0, docker_skipped: 0 };
  let bucketAfterRescan: ReturnType<typeof bucketsOf> | null = null;
  if (scanMode === "rescan") {
    const stillUnproven = rescanEligibleGaps(journal.processed, snapshot);
    rescanField = runRescanPhase(targetRoot, {
      stillUnproven, maxRescan: Math.max(0, Number(options.maxRescan ?? 10) | 0), timeoutMs: Math.max(1000, Number(options.rescanTimeoutMs ?? 120000) | 0),
      dockerRequired: options.rescanDockerRequired !== false, ...(options.rescanRepo ? { rescanRepo: options.rescanRepo } : {}),
      ...(options.createdAt ? { createdAt: options.createdAt } : {}), ...(options.rescanEngine ? { engine: options.rescanEngine } : {}), ...(options.rescanEnv ? { env: options.rescanEnv } : {}),
    });
    bucketAfterRescan = bucketsOf(targetRoot);
  }

  const summary: Json = {
    schemaVersion: SUMMARY_SCHEMA, run_id, repoRoot: targetRoot, scope: options.scope, scopeSnapshotHash: snapshot.scopeSnapshotHash,
    resumed, ...(resumed ? { previous_run_id: journal.run_id, cursor_gap_id: journal.cursor.last_gap_id, cursor_index: journal.cursor.last_index } : {}),
    scope_total: snapshot.rankedGaps.length, eligible_gap_count: eligible.length, ineligible_gap_count: snapshot.rankedGaps.length - eligible.length,
    max, filled_or_attempted: toProcess.length, truncated, next_cursor: next ? { index: next.index, gap_id: next.gap_id } : null,
    proposer_mode: options.proposerImpl ? "injected" : (options.proposer?.split(":")[0] ?? "none"), allow_alternates,
    proposed: counts.proposed, ai_abstained: counts.ai_abstained, proposer_invalid_response: counts.proposer_invalid_response,
    skipped_unsupported_gap_kind: counts.skipped_unsupported_gap_kind, skipped_existing_terminal_gap: counts.skipped_existing_terminal_gap, skipped_existing_exact_candidate: counts.skipped_existing_exact_candidate,
    verdicts: counts.verdicts,
    bucket_delta: {
      verified_ai_guided: { before: bucketBefore.verified_ai_guided, after: bucketAfter.verified_ai_guided },
      inferred_candidate: { before: bucketBefore.inferred_candidate, after: bucketAfter.inferred_candidate },
      contradicted: { before: bucketBefore.contradicted, after: bucketAfter.contradicted },
    },
    journal_path: path.relative(targetRoot, journalPath(targetRoot, run_id)).replace(/\\/g, "/"),
    scan_mode: scanMode,
    rescan: rescanField,
    ...(bucketAfterRescan ? { bucket_delta_after_rescan: {
      verified_ai_guided: { before: bucketAfter.verified_ai_guided, after: bucketAfterRescan.verified_ai_guided },
      inferred_candidate: { before: bucketAfter.inferred_candidate, after: bucketAfterRescan.inferred_candidate },
      contradicted: { before: bucketAfter.contradicted, after: bucketAfterRescan.contradicted },
    } } : {}),
    canPresentAsCompleteGraph: false,
    completeForVerifiedLayer: (bucketAfterRescan ?? bucketAfter).completeForVerifiedLayer,
  };
  if (options.out) { fs.mkdirSync(path.dirname(resolveTarget(options.out)), { recursive: true }); fs.writeFileSync(resolveTarget(options.out), JSON.stringify(summary, null, 2), "utf8"); }
  return summary;
}

// ----------------------------------------------------------------- CLI
function parseArgs(argv: string[]): Json {
  const o: Json = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo") o.repo = argv[++i];
    else if (a === "--scope") o.scope = argv[++i];
    else if (a === "--proposer") o.proposer = argv[++i];
    else if (a === "--max") o.max = Number(argv[++i]);
    else if (a === "--resume") o.resume = argv[++i];
    else if (a === "--allow-alternates") o.allowAlternates = true;
    else if (a === "--dry-run") o.dryRun = true;
    else if (a === "--out") o.out = argv[++i];
    else if (a === "--scan-mode") o.scanMode = argv[++i];
    else if (a === "--created-at") o.createdAt = argv[++i];
    else if (a === "--eligible-only") o.eligibleOnly = true;
    else if (a === "--eligible-surface") o.eligibleSurface = argv[++i];
    else if (a === "--max-rescan") o.maxRescan = Number(argv[++i]);
    else if (a === "--rescan-timeout-ms") o.rescanTimeoutMs = Number(argv[++i]);
    else if (a === "--rescan-docker-required") o.rescanDockerRequired = String(argv[++i]).toLowerCase() !== "false";
    else if (a === "--rescan-repo") o.rescanRepo = argv[++i];
  }
  return o;
}
function isMain(): boolean { try { return path.resolve(process.argv[1] ?? "") === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")); } catch { return false; } }
if (isMain()) {
  const o = parseArgs(process.argv.slice(2));
  if (!o.repo || !o.scope || !o.proposer) {   // rescan runs the no-scan pass first, so a proposer is always required
    process.stderr.write("usage: --repo <runRoot> --scope <scope> --proposer <fixture:path|stdin|command:cmd> [--max N] [--resume run_id] [--allow-alternates] [--dry-run] [--out path] [--scan-mode none|rescan] [--max-rescan N] [--rescan-timeout-ms MS] [--rescan-docker-required true|false] [--rescan-repo path] [--created-at ISO]\n");
    process.exit(2);
  }
  const stdinText = o.proposer && String(o.proposer).startsWith("stdin") && !process.stdin.isTTY ? fs.readFileSync(0, "utf8") : undefined;
  const out = runBatchGapFill({ ...o, stdinText } as BatchGapFillOptions);
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
  process.exit(out?.error ? 1 : 0);
}
