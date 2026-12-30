// Akasha Rust Semantic Ingest Standard v0 — the POLICY layer that makes semantic Rust ingest the default
// (semantic_auto) with lexical_only as an EXPLICIT, LOUD fallback. No new verifier/AI/rescan/Docker; the default
// path never requires Docker; semantic is attempted only when a bounded preflight says it's possible, and a
// failed/blocked semantic attempt degrades LOUDLY with typed diagnostics — never a silent lexical default.
//
// This module is env-independent and fully unit-testable (probes are injectable). The orchestrator delegates its
// rust-scan-mode resolution + preflight here; the actual semantic substrate build (rust-analyzer/SCIP) lives
// downstream and is only invoked when decideRustIngestRoute says attemptSemantic.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type RustScanModeOperator = "semantic_auto" | "semantic_required" | "lexical_only";
export const DEFAULT_RUST_SCAN_MODE: RustScanModeOperator = "semantic_auto";

/** Map operator/legacy flags to the policy mode. Default semantic_auto. Explicit mappings (Step 1):
 *  no-install → lexical_only ; auto → semantic_auto. Legacy semantic-ish modes (build-scip/cargo-fetch/
 *  build-check) → semantic_auto (attempt). NEVER silently turns a semantic request into lexical. */
export function resolveRustScanMode(flag?: string | null): RustScanModeOperator {
  const f = String(flag ?? "").trim().toLowerCase();
  if (f === "") return DEFAULT_RUST_SCAN_MODE;
  if (f === "lexical_only" || f === "no-install") return "lexical_only";
  if (f === "semantic_required") return "semantic_required";
  if (f === "semantic_auto" || f === "auto") return "semantic_auto";
  if (f === "build-scip" || f === "cargo-fetch" || f === "build-check") return "semantic_auto";
  return DEFAULT_RUST_SCAN_MODE;
}

export type RustBlockedReason =
  | "cargo_missing" | "rustc_missing" | "rust_analyzer_missing" | "scip_rust_missing"
  | "cargo_metadata_failed" | "host_scip_subcommand_missing" | "docker_unavailable" | "no_scip_runner_available"
  | "network_disabled" | "workspace_unbuildable" | "timeout" | "unknown";

// MEASURED REALITY: Akasha's Rust SCIP index can be produced by EITHER the HOST `rust-analyzer scip` (host-native,
// no container — STEP 0 of rust-scip-host-native-v0 proved the index is consumed identically) OR the existing
// `rust:bookworm` Docker container. Semantic readiness needs a working SCIP RUNNER (host-scip OR docker), not
// Docker specifically. (The earlier Docker-only gate was correct before the host-native path existed.)
export const RUST_SCIP_REQUIRES_DOCKER = false;

export type RustSemanticPreflight = {
  schemaVersion: "akasha.rust_semantic_preflight.v0";
  rust_detected: boolean;
  cargo_available: boolean;
  rustc_available: boolean;
  rust_analyzer_available: boolean;
  scip_rust_available: boolean;
  cargo_metadata_ok: boolean;
  host_scip_available: boolean;   // host `rust-analyzer scip` subcommand works (host-native SCIP runner)
  docker_available: boolean;
  rust_scip_runner: "host" | "docker" | null;   // which backend would produce index.scip (host preferred)
  host_semantic_tools_ready: boolean;   // the §7 host rule: cargo && rustc && cargo_metadata && (ra||scip-rust)
  semantic_ingest_possible: boolean;    // host rule AND a SCIP runner (host-scip OR docker) — the REAL gate
  blocked_reason: RustBlockedReason | null;
  diagnostics: string[];
};

type ProbeResult = { ok: boolean; out?: string; err?: string };
export type RustProbes = {
  version: (cmd: string) => ProbeResult;           // probe `<cmd> --version`
  cargoMetadata: (manifestPath: string) => ProbeResult;
  rustDetected: () => boolean;                      // Cargo.toml present?
  hostScipAvailable: () => boolean;                 // host `rust-analyzer scip --help` works (host-native runner)
  dockerAvailable: () => boolean;                   // docker daemon reachable? (container runner fallback)
};

/** Default real probes: bounded `--version` calls + `cargo metadata`. Never hang (execFileSync timeout); any
 *  throw/non-zero → ok:false. No global install is ever attempted. */
function defaultProbes(repoRoot: string, manifestPath: string, timeoutMs: number): RustProbes {
  const run = (cmd: string, cmdArgs: string[]): ProbeResult => {
    try { const out = execFileSync(cmd, cmdArgs, { encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"] }); return { ok: true, out: String(out).slice(0, 200) }; }
    catch (e: any) { return { ok: false, err: String(e?.message ?? e).slice(0, 200) }; }
  };
  return {
    version: (cmd) => run(cmd, ["--version"]),
    cargoMetadata: (mp) => run("cargo", ["metadata", "--no-deps", "--format-version", "1", "--manifest-path", mp]),
    rustDetected: () => { try { return fs.existsSync(path.join(repoRoot, "Cargo.toml")) || fs.existsSync(manifestPath); } catch { return false; } },
    hostScipAvailable: () => run("rust-analyzer", ["scip", "--help"]).ok,   // host-native SCIP runner present
    dockerAvailable: () => run("docker", ["info", "--format", "{{.ServerVersion}}"]).ok,   // daemon reachable (not just CLI present)
  };
}

export function runRustSemanticPreflight(opts: { repoRoot?: string; manifestPath?: string; timeoutMs?: number; probe?: Partial<RustProbes> } = {}): RustSemanticPreflight {
  const repoRoot = opts.repoRoot ?? ".";
  const manifestPath = opts.manifestPath ?? path.join(repoRoot, "Cargo.toml");
  const timeoutMs = Math.max(1000, Number(opts.timeoutMs ?? 30000) | 0);
  const base = defaultProbes(repoRoot, manifestPath, timeoutMs);
  const probe: RustProbes = { ...base, ...(opts.probe ?? {}) };
  const diagnostics: string[] = [];

  const rust_detected = probe.rustDetected();
  const cargo = probe.version("cargo"); const cargo_available = cargo.ok;
  const rustc = probe.version("rustc"); const rustc_available = rustc.ok;
  const ra = probe.version("rust-analyzer"); const rust_analyzer_available = ra.ok;
  const sr = probe.version("scip-rust"); const scip_rust_available = sr.ok;
  const host_scip_available = probe.hostScipAvailable();
  const docker_available = probe.dockerAvailable();
  let cargo_metadata_ok = false;
  if (rust_detected && cargo_available) { const m = probe.cargoMetadata(manifestPath); cargo_metadata_ok = m.ok; if (!m.ok) diagnostics.push(`cargo metadata failed: ${m.err ?? "non-zero"}`); }

  if (!rust_detected) diagnostics.push("No Cargo.toml detected; Rust semantic ingest not applicable.");
  if (!cargo_available) diagnostics.push("cargo not available on PATH.");
  if (!rustc_available) diagnostics.push("rustc not available on PATH.");
  if (!rust_analyzer_available) diagnostics.push("rust-analyzer not available. Add via `rustup component add rust-analyzer` (operator action).");
  if (!scip_rust_available) diagnostics.push("scip-rust not available (alternative SCIP indexer).");

  const hasIndexer = rust_analyzer_available || scip_rust_available;
  const host_semantic_tools_ready = rust_detected && cargo_available && rustc_available && hasIndexer && cargo_metadata_ok;
  // a SCIP RUNNER is required: host-native (rust-analyzer scip) preferred, else docker container.
  const rust_scip_runner: "host" | "docker" | null = host_scip_available ? "host" : docker_available ? "docker" : null;
  if (!rust_scip_runner) diagnostics.push("No Rust SCIP runner available: host `rust-analyzer scip` subcommand absent AND docker daemon unreachable. Install rust-analyzer (rustup component add rust-analyzer) or start Docker. Or use --rust-scan-mode lexical_only.");
  else diagnostics.push(`Rust SCIP runner: ${rust_scip_runner}${rust_scip_runner === "host" ? " (host-native, no container)" : " (rust:bookworm container)"}.`);
  const semantic_ingest_possible = host_semantic_tools_ready && rust_scip_runner !== null;
  let blocked_reason: RustBlockedReason | null = null;
  if (!semantic_ingest_possible) {
    blocked_reason = !rust_detected ? "unknown"
      : !cargo_available ? "cargo_missing"
      : !rustc_available ? "rustc_missing"
      : !hasIndexer ? "rust_analyzer_missing"
      : !cargo_metadata_ok ? "cargo_metadata_failed"
      : !host_scip_available && !docker_available ? "no_scip_runner_available"
      : "unknown";
  }
  return { schemaVersion: "akasha.rust_semantic_preflight.v0", rust_detected, cargo_available, rustc_available, rust_analyzer_available, scip_rust_available, cargo_metadata_ok, host_scip_available, docker_available, rust_scip_runner, host_semantic_tools_ready, semantic_ingest_possible, blocked_reason, diagnostics };
}

export type RustIngestRoute = {
  operatorMode: RustScanModeOperator;
  attemptSemantic: boolean;
  downstreamMode: "no-install" | "build-scip";   // what the existing scan subprocess understands
  effectiveTierIntent: "lexical_only" | "rust_semantic";
  degraded: boolean;
  blockerCode: string | null;
  diagnostic: string;
};

/** Decide the route from the operator mode + preflight. semantic_auto degrades to lexical LOUDLY; semantic_required
 *  refuses to be silently lexical (loud blocker); lexical_only never probes/attempts semantic. */
export function decideRustIngestRoute(mode: RustScanModeOperator, preflight: RustSemanticPreflight): RustIngestRoute {
  if (mode === "lexical_only") {
    return { operatorMode: mode, attemptSemantic: false, downstreamMode: "no-install", effectiveTierIntent: "lexical_only", degraded: false, blockerCode: null,
      diagnostic: "Explicit lexical_only: rust-analyzer/SCIP NOT attempted. Call graph and reference coverage will be unavailable by design." };
  }
  if (preflight.semantic_ingest_possible) {
    return { operatorMode: mode, attemptSemantic: true, downstreamMode: "build-scip", effectiveTierIntent: "rust_semantic", degraded: false, blockerCode: null,
      diagnostic: "Rust semantic ingest available; attempting SCIP (references + CALLS)." };
  }
  const reason = preflight.blocked_reason ?? "unknown";
  const remedy = (reason === "no_scip_runner_available" || reason === "rust_analyzer_missing")
    ? "`rustup component add rust-analyzer` (operator action) for the host-native SCIP runner, OR start Docker for the container runner"
    : reason === "docker_unavailable"
    ? "use the host-native runner (`rustup component add rust-analyzer`) or start the Docker daemon, then re-run"
    : reason === "cargo_metadata_failed"
    ? "ensure the crate is cargo-resolvable (cargo metadata) — deps may need crates.io access"
    : "see preflight diagnostics";
  if (mode === "semantic_required") {
    return { operatorMode: mode, attemptSemantic: false, downstreamMode: "no-install", effectiveTierIntent: "lexical_only", degraded: true,
      blockerCode: `RUST_SEMANTIC_REQUIRED_UNAVAILABLE:${reason}`,
      diagnostic: `semantic_required but semantic ingest is unavailable (${reason}). This run is BLOCKED for semantic Rust: lexical artifacts (if any) MUST NOT be presented as semantic. Remedy: ${remedy}.` };
  }
  // semantic_auto degraded
  return { operatorMode: mode, attemptSemantic: false, downstreamMode: "no-install", effectiveTierIntent: "lexical_only", degraded: true,
    blockerCode: `RUST_SEMANTIC_DEGRADED_TO_LEXICAL:${reason}`,
    diagnostic: `Semantic Rust ingest unavailable (${reason}); DEGRADED to lexical_only. Call graph + reference coverage are NOT available — this is the degraded path, not Akasha's ceiling. Remedy: ${remedy}.` };
}

// --------------------------------------------------------------- semantic substrate summary + empty-refs guard
export type RustSemanticEvidenceTier = "rust_semantic_scip" | "rust_semantic_rust_analyzer" | "rust_semantic_partial" | "lexical_only";
export type RustSemanticSubstrateSummary = {
  evidenceTier: RustSemanticEvidenceTier; rustFiles: number; symbols: number; references: number; imports: number;
  lexicalCalls: number; semanticCallCandidates?: number; parseFailures: number; semanticFailures: number; blockedReason?: RustBlockedReason | null;
};
/** "Semantic path ran" means NOTHING if it produced no references. */
export function emptyReferencesGuard(s: RustSemanticSubstrateSummary): { ok: boolean; blockerCode?: string; diagnostic?: string } {
  const isSemantic = s.evidenceTier.startsWith("rust_semantic");
  if (isSemantic && s.references === 0 && s.rustFiles > 0) {
    return { ok: false, blockerCode: "RUST_SEMANTIC_EMPTY_REFERENCES", diagnostic: `Semantic tier ${s.evidenceTier} claimed but references=0 over ${s.rustFiles} Rust file(s). Emptiness is NOT success — treat as semantic failure.` };
  }
  return { ok: true };
}

// --------------------------------------------------------------- CALLS recovery + Diesel confirmation summaries
export type RustCallsSummary = { calls_edges: number; calls_abstains: number; abstain_buckets: Record<string, number>; top_files_by_edges: string[]; top_files_by_abstains: string[] };
/** UX-relevance metric: of the lexical call expressions, how many became proven CALLS edges? */
export function callsRecoveryRatio(calls_edges: number, lexicalCalls: number): number { return lexicalCalls > 0 ? +(calls_edges / lexicalCalls).toFixed(4) : 0; }

export type DieselConfirmationMode = "semantic_confirmed" | "lexical_unconfirmed" | "adapter_absent" | "partial";
export type RustDieselConfirmationSummary = {
  dieselAdapterFired: boolean; dieselRaysProduced: number; dieselRaysVerified: number; dieselRaysAbstained: number; unknowns: number;
  rawSqlRaysVerified: number; unrecognizedSchemaCount: number; lexicalTierUnconfirmedCount: number; confirmationMode: DieselConfirmationMode;
  adapterConsumesSemanticRefs: boolean; limitationNote: string | null;
};
/** Classify Diesel confirmation HONESTLY and SEPARATELY from CALLS recovery. Recovered references do NOT imply
 *  Diesel confirmation — the adapter must actually consume semantic evidence. Lexical Diesel rays are never verified. */
export function classifyDieselConfirmation(p: {
  dieselAdapterFired: boolean; dieselRaysProduced: number; dieselRaysVerified: number; dieselRaysAbstained: number;
  unknowns?: number; rawSqlRaysVerified?: number; unrecognizedSchemaCount?: number; adapterConsumesSemanticRefs: boolean;
}): RustDieselConfirmationSummary {
  let mode: DieselConfirmationMode;
  let limitationNote: string | null = null;
  if (!p.dieselAdapterFired) { mode = "adapter_absent"; }
  else if (p.dieselRaysVerified > 0 && p.dieselRaysAbstained === 0) { mode = "semantic_confirmed"; }
  else if (p.dieselRaysVerified > 0) { mode = "partial"; }
  else { mode = "lexical_unconfirmed"; }
  if (mode !== "semantic_confirmed" && p.dieselRaysProduced > 0) {
    limitationNote = p.adapterConsumesSemanticRefs
      ? "Diesel adapter consumes semantic refs but rays remain unconfirmed (macro expansion / schema identity / query call-site symbol mismatch / unsupported pattern). NEEDS_DIESEL_CONFIRMATION_FIX."
      : "Diesel adapter does NOT consume semantic refs yet, so rays stay lexical_unconfirmed even when references recover. 'References recovered' does NOT imply 'Diesel confirmed'. NEEDS_DIESEL_CONFIRMATION_FIX.";
  }
  return {
    dieselAdapterFired: p.dieselAdapterFired, dieselRaysProduced: p.dieselRaysProduced, dieselRaysVerified: p.dieselRaysVerified,
    dieselRaysAbstained: p.dieselRaysAbstained, unknowns: p.unknowns ?? 0, rawSqlRaysVerified: p.rawSqlRaysVerified ?? 0,
    unrecognizedSchemaCount: p.unrecognizedSchemaCount ?? 0, lexicalTierUnconfirmedCount: mode === "lexical_unconfirmed" ? p.dieselRaysAbstained : 0,
    confirmationMode: mode, adapterConsumesSemanticRefs: p.adapterConsumesSemanticRefs, limitationNote,
  };
}

/** Write the preflight + route as a read-only diagnostic artifact under the run root (orchestrator use). */
export function writeRustIngestDiagnostic(outRoot: string, preflight: RustSemanticPreflight, route: RustIngestRoute): string {
  const fp = path.join(outRoot, "akasha-rust-semantic-preflight.v0.json");
  fs.mkdirSync(outRoot, { recursive: true });
  fs.writeFileSync(fp, JSON.stringify({ schemaVersion: "akasha.rust_ingest_diagnostic.v0", preflight, route, canPresentAsCompleteGraph: false }, null, 2), "utf8");
  return fp;
}
