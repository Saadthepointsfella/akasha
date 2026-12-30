// Akasha Shared CALLS Postpass Trigger v0 — a RUN-LEVEL post-merge phase that runs the EXISTING shared CALLS
// builder (build-scip-calls-edges-v0) ONCE per run root, after all stack substrates are merged, when callsite
// rows + semantic references exist. This removes the Rust-gated trigger defect: pure Python / pure TS repos now
// produce served calls/v1 without Rust co-presence. It does NOT reimplement the builder, does NOT run per stack,
// does NOT classify anything, and NEVER presents a call graph unless the builder succeeded with edges.
// canPresentAsCompleteGraph:false always.

import fs from "node:fs";
import path from "node:path";
import { defaultRustCallsBuilder, defaultCallsBuilderAsync, RUST_CALLS_SUMMARY_REL, type RustCallsPostpassSummary, type RustCallsBuilder, type RustCallsBuilderResult } from "./rust-calls-postpass-v0";
import { precisionClassForTier, type PrecisionClass } from "./stack-ingest-contract-v0";
import { forEachNdjsonStreamed } from "./lib/ndjson-stream-writer-v0";

const ROOT = process.cwd();
const resolveAbs = (p: string) => (path.isAbsolute(p) ? p : path.join(ROOT, p));

export type CallsPostpassMode = "auto" | "required" | "off";
export type StackName = "rust" | "python" | "typescript";
const STACK_ROOT: Record<StackName, string> = {
  rust: "language-substrate/rust",
  python: "language-substrate/python",
  typescript: "language-substrate/typescript",
};

export const SHARED_CALLS_SUMMARY_REL = "calls/calls-postpass-summary.v0.json";

export type SharedCallsPostpassSummary = {
  schemaVersion: "akasha.calls_postpass.v0";
  mode: CallsPostpassMode;
  attempted: boolean;
  skipped: boolean;
  skipReason?: "operator_disabled" | "no_detected_stack" | "no_merged_substrate" | "no_callsite_rows" | "no_semantic_references" | "already_present" | "builder_unavailable";
  succeeded: boolean;
  failed: boolean;
  calls_edges: number;
  calls_abstains: number;
  abstain_buckets: Record<string, number>;
  input_summary: {
    stacks: Array<{
      stack: string;
      mergedSubstratePresent: boolean;
      callsiteRows: number;
      semanticReferences: number;
      precisionClass?: PrecisionClass;
      effectiveTier?: string | null;
    }>;
    totalCallsiteRows: number;
    totalSemanticReferences: number;
  };
  diagnostics: string[];
  duration_ms: number;
  blockerCode?: string | null;
  substrateSha256?: string;
};

// Missing optional artifacts retain their gate meaning; a present artifact that cannot be read or parsed
// is a hard failure, never a fabricated zero/null inventory.
const lineCount = (p: string): number => fs.existsSync(p) ? forEachNdjsonStreamed(p, () => {}) : 0;
const readJson = (p: string): any => fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null;
// A reference row is "semantic" (can back a resolved edge) when it carries a resolution state or a scip symbol.
function semanticRefCount(p: string): number {
  if (!fs.existsSync(p)) return 0;
  let n = 0;
  forEachNdjsonStreamed(p, (r) => {
    const st = String(r?.resolutionState ?? "");
    if (st === "resolved" || st === "local" || st === "external" || r?.scipSymbol || r?.resolvedSymbolId) n += 1;
    else if (!("resolutionState" in (r ?? {})) && !("scipSymbol" in (r ?? {}))) n += 1; // no resolution schema -> count the ref
  });
  return n;
}

/** Read per-stack substrate inventory (callsite rows + semantic references + tier). Mirrors the builder's
 *  consumer-view resolution EXACTLY (merged/v1 if it carries symbols, else scip-overlay/v1; callsites fall back
 *  to base/v1 when the consumer view has none — TS scip overlays write calls empty, call-ness lives in base).
 *  No mutation. Aligning with the builder prevents false gate skips (e.g. documenso: merged calls=0, base=57641). */
export function readSubstrateInventory(runRoot: string, detectedStacks?: StackName[]): SharedCallsPostpassSummary["input_summary"] {
  const abs = resolveAbs(runRoot);
  const stacks: SharedCallsPostpassSummary["input_summary"]["stacks"] = [];
  let totalCallsiteRows = 0, totalSemanticReferences = 0;
  for (const stack of ["rust", "python", "typescript"] as StackName[]) {
    if (detectedStacks && !detectedStacks.includes(stack)) continue;
    const langRoot = path.join(abs, STACK_ROOT[stack]);
    const mergedDir = path.join(langRoot, "merged", "v1");
    const overlayDir = path.join(langRoot, "scip-overlay", "v1");
    const baseDir = path.join(langRoot, "base", "v1");
    const consumerDir = fs.existsSync(path.join(mergedDir, "language_symbols.ndjson")) ? mergedDir
      : (fs.existsSync(path.join(overlayDir, "language_symbols.ndjson")) ? overlayDir : mergedDir);
    const summaryPath = path.join(consumerDir, "language_substrate_summary.json");
    const mergedSubstratePresent = fs.existsSync(path.join(consumerDir, "language_symbols.ndjson"))
      || fs.existsSync(path.join(consumerDir, "language_calls.ndjson")) || fs.existsSync(summaryPath) || fs.existsSync(path.join(baseDir, "language_calls.ndjson"));
    if (!mergedSubstratePresent && !(detectedStacks?.includes(stack))) continue;
    // callsites: consumer view first, fall back to base (matches builder line 118-119).
    let callsiteRows = lineCount(path.join(consumerDir, "language_calls.ndjson"));
    if (callsiteRows === 0) callsiteRows = lineCount(path.join(baseDir, "language_calls.ndjson"));
    // references: consumer view first, fall back to base (mirrors callsite fallback on line 94).
    let refPath = path.join(consumerDir, "language_references.ndjson");
    if (!fs.existsSync(refPath)) refPath = path.join(baseDir, "language_references.ndjson");
    const semanticReferences = semanticRefCount(refPath);
    const effectiveTier = readJson(summaryPath)?.substrateEvidenceTier ?? readJson(path.join(baseDir, "language_substrate_summary.json"))?.substrateEvidenceTier ?? readJson(path.join(consumerDir, "merged_substrate_summary.json"))?.semanticEvidenceTier ?? null;
    totalCallsiteRows += callsiteRows; totalSemanticReferences += semanticReferences;
    stacks.push({ stack, mergedSubstratePresent, callsiteRows, semanticReferences, precisionClass: precisionClassForTier(effectiveTier), effectiveTier });
  }
  return { stacks, totalCallsiteRows, totalSemanticReferences };
}

/** Coverage-envelope state helper. */
export function sharedCallsPostpassState(s: SharedCallsPostpassSummary | null | undefined): "succeeded" | "failed" | "skipped" | "disabled" {
  if (!s) return "skipped";
  if (s.skipped && s.skipReason === "operator_disabled") return "disabled";
  if (s.succeeded) return "succeeded";
  if (s.failed || (s.attempted && !s.succeeded)) return "failed";
  return "skipped";
}

/** Map the shared summary to the legacy Rust-shaped summary (compat mirror for rustEvidenceTier + legacy tests). */
function toRustMirror(s: SharedCallsPostpassSummary): RustCallsPostpassSummary {
  const skipReason = s.skipReason === "operator_disabled" ? "operator_disabled"
    : s.skipReason === "no_semantic_references" ? "semantic_refs_empty"
    : s.skipReason === "no_callsite_rows" ? "lexical_only"
    : s.skipReason === "no_merged_substrate" || s.skipReason === "no_detected_stack" ? "not_rust_repo"
    : undefined;
  return {
    schemaVersion: "akasha.rust_calls_postpass.v0",
    attempted: s.attempted, skipped: s.skipped, ...(skipReason ? { skipReason } : {}),
    succeeded: s.succeeded, calls_edges: s.calls_edges, calls_abstains: s.calls_abstains,
    abstain_buckets: s.abstain_buckets, duration_ms: s.duration_ms, diagnostics: s.diagnostics,
    blockerCode: s.blockerCode ?? null,
  };
}

/**
 * Run the shared run-level CALLS postpass. ONE builder invocation per run root. Gate (auto): >=1 merged substrate
 * AND totalCallsiteRows>0 AND totalSemanticReferences>0 AND (calls/v1 absent OR rebuild allowed). required = loud
 * fail on gate/builder failure; off = operator-disabled skip. Reuses the EXISTING builder (no reimplementation).
 */
type SharedCallsOptions = {
  runRoot: string;
  mode: CallsPostpassMode;
  detectedStacks?: StackName[];
  builder?: RustCallsBuilder;      // structurally identical (runRoot) => {ok, calls_edges, ...}
  allowRebuild?: boolean;          // default true — the scan builds fresh calls/v1
  now?: () => number;
  writeRustMirror?: boolean;       // default: true when rust is among detected/present stacks
};
export function runSharedCallsPostpass(opts: SharedCallsOptions): SharedCallsPostpassSummary {
  const stage=sharedCallsStages(opts),first=stage.next();
  return first.done ? first.value : stage.next((opts.builder??defaultRustCallsBuilder)(first.value)).value as SharedCallsPostpassSummary;
}
export async function runSharedCallsPostpassAsync(opts: SharedCallsOptions): Promise<SharedCallsPostpassSummary> {
  const stage=sharedCallsStages(opts),first=stage.next();
  return first.done ? first.value : stage.next(await (opts.builder??defaultCallsBuilderAsync)(first.value)).value as SharedCallsPostpassSummary;
}
function* sharedCallsStages(opts: SharedCallsOptions): Generator<string,SharedCallsPostpassSummary,RustCallsBuilderResult> {
  const now = opts.now ?? (() => Date.now());
  const abs = resolveAbs(opts.runRoot);
  const inv = readSubstrateInventory(opts.runRoot, opts.detectedStacks);
  const rustPresent = inv.stacks.some((s) => s.stack === "rust" && s.mergedSubstratePresent) || Boolean(opts.detectedStacks?.includes("rust"));

  const write = (s: SharedCallsPostpassSummary): SharedCallsPostpassSummary => {
    try { const fp = path.join(abs, SHARED_CALLS_SUMMARY_REL); fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, JSON.stringify(s, null, 2) + "\n", "utf8"); } catch { /* best-effort */ }
    if (opts.writeRustMirror ?? rustPresent) {
      try { const fp = path.join(abs, RUST_CALLS_SUMMARY_REL); fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, JSON.stringify(toRustMirror(s), null, 2) + "\n", "utf8"); } catch { /* best-effort */ }
    }
    return s;
  };
  const base = { schemaVersion: "akasha.calls_postpass.v0" as const, mode: opts.mode, calls_edges: 0, calls_abstains: 0, abstain_buckets: {}, input_summary: inv };
  const skip = (skipReason: NonNullable<SharedCallsPostpassSummary["skipReason"]>, diag: string, blocker?: string): SharedCallsPostpassSummary =>
    write({ ...base, attempted: false, skipped: true, skipReason, succeeded: false, failed: false, diagnostics: [diag], duration_ms: 0, ...(blocker ? { blockerCode: blocker } : {}) });
  const failGate = (diag: string, blocker: string): SharedCallsPostpassSummary =>
    write({ ...base, attempted: false, skipped: false, succeeded: false, failed: true, diagnostics: [diag], duration_ms: 0, blockerCode: blocker });

  // off: never build.
  if (opts.mode === "off") return skip("operator_disabled", "Shared CALLS post-pass disabled by --calls-postpass-mode off.", "CALLS_POSTPASS_DISABLED_BY_OPERATOR");

  // Gate evaluation (shared between auto + required; required turns a skip into a loud fail).
  const anyMerged = inv.stacks.some((s) => s.mergedSubstratePresent);
  const req = opts.mode === "required";
  const REQ_BLOCK = "CALLS_POSTPASS_REQUIRED_UNAVAILABLE";
  if (!inv.stacks.length) return req ? failGate("No detected/merged stack; CALLS required but unavailable.", REQ_BLOCK) : skip("no_detected_stack", "No detected stack with a merged substrate.");
  if (!anyMerged) return req ? failGate("No merged substrate present; CALLS required but unavailable.", REQ_BLOCK) : skip("no_merged_substrate", "No merged substrate present in the run root.");
  if (!(inv.totalCallsiteRows > 0)) return req ? failGate("No callsite rows across substrates; CALLS required but unavailable.", REQ_BLOCK) : skip("no_callsite_rows", "No callsite rows in any merged substrate; nothing to resolve.");
  if (!(inv.totalSemanticReferences > 0)) return req ? failGate("No semantic references across substrates; CALLS required but unavailable.", REQ_BLOCK) : skip("no_semantic_references", "No semantic references in any merged substrate; cannot resolve callees.", "CALLS_POSTPASS_REQUIRED_UNAVAILABLE");

  // rebuild guard: skip if calls/v1 already present and rebuild not allowed.
  const edgesPath = path.join(abs, "calls/v1/calls_edges.ndjson");
  if (fs.existsSync(edgesPath) && opts.allowRebuild === false) return skip("already_present", "calls/v1 already present and rebuild not allowed.");

  // gate passed -> run the EXISTING shared builder exactly once.
  const t0 = now();
  const r = yield opts.runRoot;
  const duration_ms = now() - t0;
  if (!r.ok) {
    return write({ ...base, attempted: true, skipped: false, succeeded: false, failed: true,
      calls_edges: r.calls_edges || 0, calls_abstains: r.calls_abstains || 0, abstain_buckets: r.abstain_buckets || {}, duration_ms,
      diagnostics: ["CALLS_POSTPASS_FAILED: callsite rows + semantic references present but the shared CALLS builder failed; call graph NOT available for this run.", ...(r.diagnostics ?? [])],
      blockerCode: r.blockerCode || "CALLS_POSTPASS_FAILED" });
  }
  return write({ ...base, attempted: true, skipped: false, succeeded: true, failed: false,
    calls_edges: r.calls_edges, calls_abstains: r.calls_abstains, abstain_buckets: r.abstain_buckets, duration_ms, diagnostics: r.diagnostics ?? [], blockerCode: null, ...(r.substrateSha256?{substrateSha256:r.substrateSha256}:{}) });
}
