// Akasha Rust CALLS Orchestrate Post-Pass v0 — auto-runs the EXISTING CALLS builder
// (build-scip-calls-edges-v0) after a successful Rust semantic substrate, so ONE standard semantic_auto ingest
// produces the served call graph end-to-end (no manual second command). It does NOT reimplement the builder, does
// NOT classify lexical rays as verified, and NEVER presents a call graph unless the builder succeeded.
// canPresentAsCompleteGraph:false always.

import { launchCallsNode, launchCallsNodeAsync, CallsStageError } from './lib/calls-node-launcher-v1';
import * as pkgRuntime from "./lib/akasha-pkg-runtime-v0";
import fs from "node:fs";
import path from "node:path";
import { forEachNdjsonStreamed } from "./lib/ndjson-stream-writer-v0";

const ROOT = process.cwd();
const resolveAbs = (p: string) => (path.isAbsolute(p) ? p : path.join(ROOT, p));
const SEMANTIC_TIERS = new Set(["rust_semantic_scip", "rust_semantic_rust_analyzer", "scip_rust"]);

export type RustCallsMode = "auto" | "required" | "off";

export type RustCallsPostpassSummary = {
  schemaVersion: "akasha.rust_calls_postpass.v0";
  attempted: boolean;
  skipped: boolean;
  skipReason?: "not_rust_repo" | "lexical_only" | "semantic_refs_empty" | "operator_disabled" | "missing_scip_overlay";
  succeeded: boolean;
  calls_edges: number;
  calls_abstains: number;
  abstain_buckets: Record<string, number>;
  duration_ms: number;
  diagnostics: string[];
  // derived helper (not part of the minimal schema consumers rely on; convenient for callers/MCP)
  blockerCode?: string | null;
};

export type RustCallsBuilderResult = { ok: boolean; calls_edges: number; calls_abstains: number; abstain_buckets: Record<string, number>; diagnostics: string[]; blockerCode?: string; substrateSha256?: string };
export type RustCallsBuilder = (runRoot: string) => RustCallsBuilderResult;

export class CallsArtifactReadError extends Error {
  readonly code = "CALLS_ARTIFACT_READ_FAILED" as const;
  readonly artifactPath: string;

  constructor(artifactPath: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`CALLS_ARTIFACT_READ_FAILED: ${artifactPath}: ${detail}`);
    this.name = "CallsArtifactReadError";
    this.artifactPath = artifactPath;
  }
}

/**
 * Strict, bounded-memory summary of the shared CALLS artifacts. Despite this module's historical
 * `rust-` filename, the default scan wrapper invokes it for every stack. Missing, unreadable, or
 * malformed artifacts are fatal here: a scale/read failure must never masquerade as zero calls.
 */
export const summarizeCallsArtifactsStrict: RustCallsBuilder = (runRoot: string) => {
  const abs = resolveAbs(runRoot);
  const edgesPath = path.join(abs, "calls/v1/calls_edges.ndjson");
  const abstainsPath = path.join(abs, "calls/v1/calls_abstains.ndjson");
  for (const artifactPath of [edgesPath, abstainsPath]) {
    if (!fs.existsSync(artifactPath)) throw new CallsArtifactReadError(artifactPath, "artifact is missing");
  }

  let calls_edges = 0;
  let calls_abstains = 0;
  const abstain_buckets: Record<string, number> = {};
  try {
    calls_edges = forEachNdjsonStreamed(edgesPath, () => undefined);
  } catch (error) {
    throw new CallsArtifactReadError(edgesPath, error);
  }
  try {
    calls_abstains = forEachNdjsonStreamed(abstainsPath, (row) => {
      const reasonValue = row.reason ?? row.abstainReason;
      const reason = typeof reasonValue === "string" && reasonValue.length > 0 ? reasonValue : "unknown";
      abstain_buckets[reason] = (abstain_buckets[reason] ?? 0) + 1;
    });
  } catch (error) {
    throw new CallsArtifactReadError(abstainsPath, error);
  }
  return { ok: true, calls_edges, calls_abstains, abstain_buckets, diagnostics: [] };
};

/** Default builder: invoke the EXISTING CALLS builder, then read calls/v1 counts + bucket abstains by reason. */
export function validateCallsOutput(abs: string): RustCallsBuilderResult {
  try {
    const counts=summarizeCallsArtifactsStrict(abs),summary=JSON.parse(fs.readFileSync(path.join(abs,'calls/v1/calls_summary.json'),'utf8'));
    let sites=0;
    forEachNdjsonStreamed(path.join(abs,'calls/v1/calls_edges.ndjson'),row=>{
      if(row.edgeType!=='CALLS'||typeof row.caller?.symbolId!=='string'||typeof row.callee?.symbolId!=='string'||!Number.isSafeInteger(row.callCount)||row.callCount<0||!Array.isArray(row.callSites))throw Error('Malformed CALLS edge row');
      sites+=row.callCount;
    });
    if(summary.schemaVersion!=='akasha.calls_summary.v0'||summary.provenCallEdges!==counts.calls_edges||summary.provenCallSites!==sites)throw Error('Summary disagrees with emitted CALLS rows');
    return counts;
  }catch(error){throw new CallsStageError('CALLS_OUTPUT_INVALID',String(error).slice(-4096));}
}
export const defaultRustCallsBuilder: RustCallsBuilder = (runRoot: string) => {
  const abs = resolveAbs(runRoot);
  const heapEnv = { ...process.env, NODE_OPTIONS: [process.env.NODE_OPTIONS, "--max-old-space-size=8192"].filter(Boolean).join(" ") };
  try {
    const stage=launchCallsNode({sourceRoot:path.resolve(__dirname,'..'),dist:pkgRuntime.distDir(),runRoot:abs,env:heapEnv});
    const counts=validateCallsOutput(abs);
    return {...counts,substrateSha256:stage.substrateSha256,diagnostics:stage.stderr?[stage.stderr]:[]};
  } catch(error) {
    const code=error instanceof CallsStageError?error.code:'CALLS_OUTPUT_INVALID';
    return {ok:false,calls_edges:0,calls_abstains:0,abstain_buckets:{},blockerCode:code,diagnostics:[`${code}: ${String(error).slice(-4096)}`]};
  }
};

export async function defaultCallsBuilderAsync(runRoot: string): Promise<RustCallsBuilderResult> {
  const abs=resolveAbs(runRoot);
  try {
    const stage=await launchCallsNodeAsync({sourceRoot:path.resolve(__dirname,'..'),dist:pkgRuntime.distDir(),runRoot:abs,env:{...process.env,NODE_OPTIONS:[process.env.NODE_OPTIONS,'--max-old-space-size=8192'].filter(Boolean).join(' ')}});
    const counts=validateCallsOutput(abs);
    return {...counts,substrateSha256:stage.substrateSha256,diagnostics:stage.stderr?[stage.stderr]:[]};
  }catch(error){const code=error instanceof CallsStageError?error.code:'CALLS_OUTPUT_INVALID';return {ok:false,calls_edges:0,calls_abstains:0,abstain_buckets:{},blockerCode:code,diagnostics:[`${code}: ${String(error).slice(-4096)}`]};}
}

/** Derive the coverage-envelope callsPostpass state from the on-disk summary. */
export function callsPostpassState(s: RustCallsPostpassSummary | null | undefined): "succeeded" | "failed" | "skipped" | "disabled" {
  if (!s) return "skipped";
  if (s.skipped && s.skipReason === "operator_disabled") return "disabled";
  if (s.succeeded) return "succeeded";
  if (s.attempted && !s.succeeded) return "failed";
  return "skipped";
}

export const RUST_CALLS_SUMMARY_REL = "language-substrate/rust/calls-postpass-summary.v0.json";

/** Run the CALLS post-pass. Gate: Rust repo + semantic tier + references>0. Writes the summary artifact. Never
 *  fabricates edges; failure is loud (RUST_SEMANTIC_REFS_NO_CALLS) and the run is NOT presented as call-graph-ready. */
export function runRustCallsPostpass(opts: {
  runRoot: string; mode: RustCallsMode; rustTier: string | null | undefined; references: number; isRustRepo: boolean;
  builder?: RustCallsBuilder; now?: () => number; scipOverlayPresent?: boolean;
}): RustCallsPostpassSummary {
  const now = opts.now ?? (() => Date.now());
  const write = (s: RustCallsPostpassSummary): RustCallsPostpassSummary => {
    try { const fp = path.join(resolveAbs(opts.runRoot), RUST_CALLS_SUMMARY_REL); fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, JSON.stringify(s, null, 2) + "\n", "utf8"); } catch { /* best-effort */ }
    return s;
  };
  const skip = (skipReason: NonNullable<RustCallsPostpassSummary["skipReason"]>, diag: string, blocker?: string): RustCallsPostpassSummary =>
    write({ schemaVersion: "akasha.rust_calls_postpass.v0", attempted: false, skipped: true, skipReason, succeeded: false, calls_edges: 0, calls_abstains: 0, abstain_buckets: {}, duration_ms: 0, diagnostics: [diag], ...(blocker ? { blockerCode: blocker } : {}) });

  if (!opts.isRustRepo) return skip("not_rust_repo", "Not a Rust repo; no CALLS post-pass.");
  if (opts.mode === "off") return skip("operator_disabled", "Rust CALLS post-pass disabled by --rust-calls-mode off.", "RUST_CALLS_DISABLED_BY_OPERATOR");
  const tier = String(opts.rustTier ?? "");
  const isSemantic = SEMANTIC_TIERS.has(tier);
  if (!isSemantic) return skip("lexical_only", "Rust substrate is lexical_only; CALLS require semantic references.");
  if (opts.scipOverlayPresent === false) return skip("missing_scip_overlay", "Semantic tier but scip overlay artifacts are missing.");
  if (!(opts.references > 0)) return skip("semantic_refs_empty", `Semantic tier ${tier} but references=${opts.references}; cannot build CALLS.`, "RUST_SEMANTIC_REFS_NO_CALLS");

  // gate passed -> attempt CALLS via the existing builder
  const t0 = now();
  const builder = opts.builder ?? defaultRustCallsBuilder;
  const r = builder(opts.runRoot);
  const duration_ms = now() - t0;
  if (!r.ok) {
    return write({ schemaVersion: "akasha.rust_calls_postpass.v0", attempted: true, skipped: false, succeeded: false,
      calls_edges: r.calls_edges || 0, calls_abstains: r.calls_abstains || 0, abstain_buckets: r.abstain_buckets || {}, duration_ms,
      diagnostics: ["RUST_SEMANTIC_REFS_NO_CALLS: semantic references present but CALLS builder failed; call graph NOT available for this run.", ...(r.diagnostics ?? [])],
      blockerCode: "RUST_SEMANTIC_REFS_NO_CALLS" });
  }
  return write({ schemaVersion: "akasha.rust_calls_postpass.v0", attempted: true, skipped: false, succeeded: true,
    calls_edges: r.calls_edges, calls_abstains: r.calls_abstains, abstain_buckets: r.abstain_buckets, duration_ms, diagnostics: r.diagnostics ?? [], blockerCode: null });
}
