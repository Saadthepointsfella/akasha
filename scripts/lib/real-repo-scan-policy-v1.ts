export type InstallPolicy = "NEVER" | "ASK" | "ALLOWED";
export type AnalyzerMode = "AUTO" | "SEMANTIC" | "LEXICAL";
export type ProjectTrust = "TRUSTED" | "TRUST_REQUIRED" | "DENIED";
export type LaneCriticality = "REQUIRED" | "PRIMARY_OPTIONAL" | "SECONDARY_OPTIONAL" | "NOT_APPLICABLE";
export type RepositoryTerminalState = "READY" | "PARTIAL_READY" | "TOPOLOGY_ONLY_READY" | "INCOMPLETE" | "FAILED" | "TIMED_OUT" | "CANCELLED" | "FAILED_INTERRUPTED";

export type PackagedRustProfile = {
  requestedMode: AnalyzerMode;
  effectiveMode: "SEMANTIC" | "LEXICAL" | "NOT_APPLICABLE";
  downstreamMode: "build-scip" | "no-install";
  analyzerPath: string | null;
  analyzerVersion: string | null;
  analyzerProvenance: string | null;
  trustState: ProjectTrust;
  installPolicy: InstallPolicy;
  /** First of `fallbackReasons`; kept for existing consumers. */
  fallbackReason: string | null;
  /** Every reason semantic Rust will not run, in the order the user should resolve them. */
  fallbackReasons: string[];
  semanticAttempted: boolean;
  semanticCompleted: boolean;
};

export type ScanLane = {
  id: string;
  stack: "base" | "rust" | "typescript" | "python" | "framework" | "raw-sql" | "calls";
  criticality: LaneCriticality;
  requested: boolean;
  /** False when the lane was skipped before running (a missing permission, tool or input). */
  attempted: boolean;
  completed: boolean;
  /** Stable typed outcome code; null only for a completed or not-applicable lane. */
  code: string | null;
  detail: string | null;
  /** One line the user can run or do to change this outcome; null when nothing on their side changes it. */
  nextStep: string | null;
};

type Tool = { status?: string; path?: string | null; version?: string | null; provenance?: string | null; reason?: string | null };

export function resolvePackagedRustProfile(input: {
  rustPresent: boolean;
  requestedMode?: AnalyzerMode;
  installPolicy?: InstallPolicy;
  trustState: ProjectTrust;
  rustAnalyzer?: Tool | null;
  cargo?: Tool | null;
  rustc?: Tool | null;
}): PackagedRustProfile {
  const requestedMode = input.requestedMode ?? "AUTO";
  const installPolicy = input.installPolicy ?? "NEVER";
  const analyzer = input.rustAnalyzer ?? null;
  const ready = (tool: Tool | null | undefined): boolean => tool?.status === "READY";
  const profile = (effectiveMode: PackagedRustProfile["effectiveMode"], fallbackReasons: string[]): PackagedRustProfile => ({
    requestedMode, effectiveMode, downstreamMode: effectiveMode === "SEMANTIC" ? "build-scip" : "no-install",
    analyzerPath: analyzer?.path ?? null, analyzerVersion: analyzer?.version ?? null, analyzerProvenance: analyzer?.provenance ?? null,
    trustState: input.trustState, installPolicy, fallbackReason: fallbackReasons[0] ?? null, fallbackReasons,
    semanticAttempted: effectiveMode === "SEMANTIC", semanticCompleted: false,
  });
  if (!input.rustPresent) return profile("NOT_APPLICABLE", []);
  if (requestedMode === "LEXICAL") return profile("LEXICAL", ["RUST_LEXICAL_EXPLICIT"]);
  // Trust is the gate before anything is loaded, so it leads; every other missing piece is still reported.
  const fallbackReasons = [
    ...(input.trustState !== "TRUSTED" ? ["RUST_SEMANTIC_TRUST_REQUIRED"] : []),
    ...(!ready(analyzer) ? ["RUST_SEMANTIC_PROVIDER_UNAVAILABLE"] : []),
    ...(!ready(input.cargo) || !ready(input.rustc) ? ["RUST_SEMANTIC_TOOLCHAIN_UNAVAILABLE"] : []),
  ];
  return profile(fallbackReasons.length ? "LEXICAL" : "SEMANTIC", fallbackReasons);
}

const IDENTIFIER = /^[A-Z][A-Z0-9_]*$/;

/** Split a raw blocker ("CODE: detail", "CODE:detail", a lowercase token, or prose) into a typed code and detail. */
function typedCode(raw: string | null | undefined, aliases: Record<string, string>, fallbackCode: string): { code: string; detail: string | null } {
  const text = String(raw ?? "").trim();
  if (!text) return { code: fallbackCode, detail: null };
  const prefixed = /^([A-Z][A-Z0-9_]*)(?::\s*([\s\S]*))?$/.exec(text);
  if (prefixed) return { code: prefixed[1]!, detail: prefixed[2]?.trim() || null };
  for (const [pattern, code] of Object.entries(aliases)) {
    const match = new RegExp(`^${pattern}$`).exec(text);
    if (match) return { code, detail: match[1] ?? null };
  }
  return { code: fallbackCode, detail: text };
}

/** Docker-provider and merge-stage reasons, mapped onto the Python semantic codes. */
const PYTHON_SEMANTIC_ALIASES: Record<string, string> = {
  "blocked_enrichment_no_resolved_rows": "PYTHON_SEMANTIC_NO_RESOLVED_ROWS",
  "blocked_merged_assembly_([a-z_]+)": "PYTHON_SEMANTIC_MERGE_FAILED",
  "blocked_consumer_view_missing": "PYTHON_SEMANTIC_MERGE_FAILED",
  "blocked_([a-z_]+)": "PYTHON_SEMANTIC_INDEX_FAILED",
};

const RUST_ALIASES: Record<string, string> = {
  blocked_rust_scip_projection_failed: "RUST_SCIP_PROJECTION_FAILED",
  rust_scip_runner_exception: "RUST_SCIP_RUNNER_EXCEPTION",
};
const TYPESCRIPT_ALIASES: Record<string, string> = {
  blocked_no_indexable_ts_config: "TYPESCRIPT_TSCONFIG_MISSING",
  blocked_network_disabled_for_scip_typescript: "TYPESCRIPT_SCIP_INDEXER_UNAVAILABLE",
  blocked_scip_typescript_index_failed: "TYPESCRIPT_SCIP_INDEX_FAILED",
  overlay_timeout: "TYPESCRIPT_SCIP_TIMEOUT",
  overlay_oom: "TYPESCRIPT_SCIP_OUT_OF_MEMORY",
  "overlay_crashed_exit_(.*)": "TYPESCRIPT_SCIP_CRASHED",
  overlay_no_summary: "TYPESCRIPT_SCIP_NO_SUMMARY",
};
const CALLS_SKIP_CODES: Record<string, string> = {
  no_detected_stack: "CALLS_POSTPASS_NO_SUBSTRATE",
  no_merged_substrate: "CALLS_POSTPASS_NO_SUBSTRATE",
  no_callsite_rows: "CALLS_POSTPASS_NO_CALLSITES",
  no_semantic_references: "CALLS_POSTPASS_NO_SEMANTIC_REFERENCES",
  builder_unavailable: "CALLS_POSTPASS_BUILDER_UNAVAILABLE",
};

const RESCAN = "akasha rescan .";
const rustAnalyzerStep = (toolchain: string | null | undefined): string =>
  toolchain ? `rustup component add rust-analyzer --toolchain ${toolchain}` : "rustup component add rust-analyzer";

/** The catalogue of lane next steps. A code missing here has no user-side remedy (an internal failure). */
export function laneNextStep(code: string | null, context: { rustToolchain?: string | null } = {}): string | null {
  const toolchain = context.rustToolchain ?? null;
  switch (code) {
    case "RUST_SEMANTIC_TRUST_REQUIRED": return "akasha init . --trust-rust-project-load";
    case "RUST_SEMANTIC_PROVIDER_UNAVAILABLE":
    case "RUST_SCIP_NO_RUNNER": return `${rustAnalyzerStep(toolchain)} (or set AKASHA_RUST_ANALYZER_PATH)`;
    case "RUST_SEMANTIC_TOOLCHAIN_UNAVAILABLE": return toolchain ? `rustup toolchain install ${toolchain}` : "Install Rust with rustup (https://rustup.rs) so cargo and rustc are on PATH";
    case "RUST_LEXICAL_EXPLICIT": return `${RESCAN} --analyzer-mode AUTO`;
    case "RUST_SEMANTIC_NOT_REQUESTED": return "Rerun the scanner with --rust-scan-mode build-scip";
    case "PYTHON_SEMANTIC_NOT_REQUESTED": return "Rerun the scanner without --python-scan-mode ast (semantic is the default)";
    case "PYTHON_SEMANTIC_PROVIDER_MISSING": return "Reinstall akasha-cli with its optional dependencies (npm install -g akasha-cli --include=optional)";
    case "PYTHON_SEMANTIC_NEEDS_MORE_MEMORY": return `Rescan on a machine with more memory, or set AKASHA_PYTHON_NODE_HEAP_MB to a smaller heap and ${RESCAN}`;
    case "PYTHON_SEMANTIC_NEEDS_MORE_DISK": return `Free disk space under the state root (or set AKASHA_STATE_ROOT to a larger drive), then ${RESCAN}`;
    case "PYTHON_SEMANTIC_OUT_OF_MEMORY": return `Set AKASHA_PYTHON_NODE_HEAP_MB higher (the machine must have that much free), then ${RESCAN}`;
    case "PYTHON_SEMANTIC_TIMEOUT": return `${RESCAN}; scip-python ran out of time indexing this repository`;
    case "PYTHON_SEMANTIC_INDEX_FAILED": return "Run npx @sourcegraph/scip-python index . in the repository and read its output";
    case "PYTHON_SEMANTIC_NO_SYNTAX_BASE": return "Fix the python-substrate lane first; semantic indexing builds on it";
    case "RUST_SCIP_HOST_BUILD_CONTEXT_FAILED": return toolchain
      ? `Run cargo metadata in the repository and fix what it reports (a missing pinned toolchain needs: rustup toolchain install ${toolchain})`
      : "Run cargo metadata in the repository and fix what it reports";
    case "RUST_SCIP_HOST_TIMEOUT":
    case "RUST_SCIP_HOST_INDEX_MISSING": return "Run rust-analyzer scip . in the repository and read its output";
    case "TYPESCRIPT_TSCONFIG_MISSING": return `Add a tsconfig.json (or jsconfig.json) at the project root, then ${RESCAN}`;
    case "TYPESCRIPT_SCIP_INDEXER_UNAVAILABLE": return `Reinstall akasha-cli (it bundles scip-typescript), or ${RESCAN} --deep to allow fetching it`;
    case "TYPESCRIPT_SCIP_INDEX_FAILED": return `Install the repository's dependencies so the project type-checks, then ${RESCAN}`;
    case "TYPESCRIPT_TSCONFIG_EXTENDS_UNRESOLVED": return `Install the repository's dependencies so every tsconfig \`extends\` base resolves, then ${RESCAN}`;
    case "CALLS_LAUNCHER_FAILED":
    case "CALLS_STAGE_TIMED_OUT": return `Check free disk space and the scan log in the index logs folder, then ${RESCAN}`;
    case "CALLS_POSTPASS_DISABLED_BY_OPERATOR": return "Rerun without --calls-postpass-mode off";
    default: return null;
  }
}

const joinSteps = (steps: Array<string | null>): string | null => {
  const unique = [...new Set(steps.filter((step): step is string => Boolean(step)))];
  return unique.length ? unique.join("; then ") : null;
};

type LanguageCalls = { provenEdges?: number; callRows?: number; unresolvedRef?: number; callerGap?: number; dynamicAbstain?: number };
export type CallsLaneInput = {
  state: "succeeded" | "failed" | "skipped" | "disabled";
  blockerCode?: string | null;
  skipReason?: string | null;
  detail?: string | null;
  byLanguage?: Record<string, LanguageCalls>;
};

export type FrameworkFailure = { capabilityId: string; reason: string; code?: string };
/** Framework lane codes a capability event can carry in its diagnostics; any other blocked event is FRAMEWORK_LANE_BLOCKED. */
const FRAMEWORK_LANE_CODES = new Set(["DATA_BRIDGE_NOT_IMPLEMENTED"]);

/** Blocked optional capabilities become framework lanes. Language tiers and the CALLS postpass have lanes of their own. */
export function frameworkFailures(events: Array<{ capabilityId: string; status: string; reason?: string; diagnostics?: string[] }>): FrameworkFailure[] {
  return events
    .filter((event) => event.status === "blocked" && !/language-substrate$/.test(event.capabilityId) && event.capabilityId !== "rust-calls-postpass")
    .map((event) => {
      const code = event.diagnostics?.find((value) => FRAMEWORK_LANE_CODES.has(value));
      return { capabilityId: event.capabilityId, reason: String(event.reason ?? ""), ...(code ? { code } : {}) };
    });
}

export function classifyScanLanes(input: {
  rustPresent: boolean;
  typescriptPresent: boolean;
  pythonPresent: boolean;
  rootHasCargoProject: boolean;
  rootHasTypeScriptProject: boolean;
  rootHasPythonProject: boolean;
  /** False only when the user explicitly chose a non-semantic Rust mode. */
  rustSemanticRequested: boolean;
  rustSemanticCompleted: boolean;
  /** Whether a semantic Rust indexer actually ran. Defaults to rustSemanticRequested. */
  rustSemanticAttempted?: boolean;
  /** Reasons semantic Rust was not attempted (the packaged profile's fallbackReasons). */
  rustBlockers?: string[];
  rustFailureReason?: string | null;
  /** The repository's pinned toolchain, so next steps name it. */
  rustToolchain?: string | null;
  typescriptSemanticCompleted: boolean;
  typescriptBlockedReason?: string | null;
  /** Project configs the TypeScript indexer ran without a base their `extends` names (summary.tsconfigExtendsUnresolved). */
  typescriptConfigGaps?: Array<{ configPath: string; unresolvedExtends: string[] }>;
  pythonLaneCompleted: boolean;
  pythonBlockedReason?: string | null;
  /** Semantic Python (scip-python): requested unless the scan ran --python-scan-mode ast. */
  pythonSemanticRequested?: boolean;
  pythonSemanticCompleted?: boolean;
  pythonSemanticFailure?: string | null;
  optionalFrameworkFailures?: FrameworkFailure[];
  rawSqlApplicable?: boolean;
  rawSqlCompleted?: boolean;
  /** The shared CALLS postpass outcome; when given, CALLS and per-language zero-edge lanes are classified. */
  calls?: CallsLaneInput | null;
}): ScanLane[] {
  const context = { rustToolchain: input.rustToolchain ?? null };
  const criticality = (present: boolean, rootProject: boolean): LaneCriticality => !present ? "NOT_APPLICABLE" : rootProject ? "PRIMARY_OPTIONAL" : "SECONDARY_OPTIONAL";
  const lanes: ScanLane[] = [{ id: "source-discovery", stack: "base", criticality: "REQUIRED", requested: true, attempted: true, completed: true, code: null, detail: null, nextStep: null }];

  // Rust semantic lane.
  const rustCriticality = criticality(input.rustPresent, input.rootHasCargoProject);
  const rustAttempted = input.rustSemanticAttempted ?? input.rustSemanticRequested;
  if (!input.rustPresent || input.rustSemanticCompleted) {
    lanes.push({ id: "rust-semantic", stack: "rust", criticality: rustCriticality, requested: input.rustPresent && input.rustSemanticRequested, attempted: input.rustPresent && rustAttempted, completed: true, code: null, detail: null, nextStep: null });
  } else if (!rustAttempted) {
    const blockers = (input.rustBlockers ?? []).filter((code) => IDENTIFIER.test(code));
    const primary = blockers[0] ?? typedCode(input.rustFailureReason, RUST_ALIASES, input.rustSemanticRequested ? "RUST_SEMANTIC_NOT_ATTEMPTED" : "RUST_SEMANTIC_NOT_REQUESTED").code;
    const all = blockers.length ? blockers : [primary];
    lanes.push({
      id: "rust-semantic", stack: "rust", criticality: rustCriticality, requested: input.rustSemanticRequested, attempted: false, completed: false,
      code: primary, detail: all.length > 1 ? `Also blocked by ${all.slice(1).join(", ")}` : null,
      nextStep: joinSteps(all.map((code) => laneNextStep(code, context))),
    });
  } else {
    const { code, detail } = typedCode(input.rustFailureReason, RUST_ALIASES, "RUST_SEMANTIC_PROVIDER_FAILED");
    lanes.push({ id: "rust-semantic", stack: "rust", criticality: rustCriticality, requested: true, attempted: true, completed: false, code, detail, nextStep: laneNextStep(code, context) });
  }

  // TypeScript semantic lane. A missing config or indexer means the semantic indexer never ran.
  {
    const failed = input.typescriptPresent && !input.typescriptSemanticCompleted;
    const typed = failed ? typedCode(input.typescriptBlockedReason, TYPESCRIPT_ALIASES, "TYPESCRIPT_SEMANTIC_FAILED") : null;
    const skipped = typed?.code === "TYPESCRIPT_TSCONFIG_MISSING" || typed?.code === "TYPESCRIPT_SCIP_INDEXER_UNAVAILABLE";
    lanes.push({ id: "typescript-semantic", stack: "typescript", criticality: criticality(input.typescriptPresent, input.rootHasTypeScriptProject), requested: input.typescriptPresent, attempted: input.typescriptPresent && !skipped, completed: !failed, code: typed?.code ?? null, detail: typed?.detail ?? null, nextStep: typed ? laneNextStep(typed.code, context) : null });
    // Projects indexed without a tsconfig base their `extends` names (not installed): a typed partial of that lane.
    const gaps = input.typescriptPresent ? input.typescriptConfigGaps ?? [] : [];
    if (gaps.length) {
      const specs = [...new Set(gaps.flatMap((gap) => gap.unresolvedExtends))];
      lanes.push({
        id: "typescript-config", stack: "typescript", criticality: criticality(true, input.rootHasTypeScriptProject), requested: true, attempted: true, completed: false,
        code: "TYPESCRIPT_TSCONFIG_EXTENDS_UNRESOLVED",
        detail: `${gaps.length} project config(s) indexed without their base (${specs.slice(0, 5).join(", ")}${specs.length > 5 ? `, +${specs.length - 5} more` : ""}): ${gaps.slice(0, 5).map((gap) => gap.configPath).join(", ")}`,
        nextStep: laneNextStep("TYPESCRIPT_TSCONFIG_EXTENDS_UNRESOLVED", context),
      });
    }
  }

  // Python substrate lane (the public path indexes Python with the AST provider).
  {
    const failed = input.pythonPresent && !input.pythonLaneCompleted;
    const typed = failed ? typedCode(input.pythonBlockedReason, {}, "PYTHON_SUBSTRATE_FAILED") : null;
    lanes.push({ id: "python-substrate", stack: "python", criticality: criticality(input.pythonPresent, input.rootHasPythonProject), requested: input.pythonPresent, attempted: input.pythonPresent, completed: !failed, code: typed?.code ?? null, detail: typed?.detail ?? null, nextStep: typed ? laneNextStep(typed.code, context) : null });
  }

  // Python semantic lane: when it does not complete, calls and Django rays come from the syntax tier only.
  if (input.pythonPresent && input.pythonSemanticRequested !== undefined) {
    const requested = input.pythonSemanticRequested;
    const completed = Boolean(input.pythonSemanticCompleted);
    const typed = completed ? null : !requested ? { code: "PYTHON_SEMANTIC_NOT_REQUESTED", detail: null } : typedCode(input.pythonSemanticFailure, PYTHON_SEMANTIC_ALIASES, "PYTHON_SEMANTIC_INDEX_FAILED");
    lanes.push({ id: "python-semantic", stack: "python", criticality: criticality(true, input.rootHasPythonProject), requested, attempted: requested, completed, code: typed?.code ?? null, detail: typed?.detail ?? null, nextStep: typed ? laneNextStep(typed.code, context) : null });
  }

  lanes.push({ id: "raw-sql", stack: "raw-sql", criticality: input.rawSqlApplicable ? "SECONDARY_OPTIONAL" : "NOT_APPLICABLE", requested: Boolean(input.rawSqlApplicable), attempted: Boolean(input.rawSqlApplicable), completed: !input.rawSqlApplicable || Boolean(input.rawSqlCompleted), code: input.rawSqlApplicable && !input.rawSqlCompleted ? "RAW_SQL_LANE_FAILED" : null, detail: null, nextStep: null });
  for (const failure of input.optionalFrameworkFailures ?? []) lanes.push({ id: `framework:${failure.capabilityId}`, stack: "framework", criticality: "SECONDARY_OPTIONAL", requested: true, attempted: !failure.code, completed: false, code: failure.code ?? "FRAMEWORK_LANE_BLOCKED", detail: failure.reason, nextStep: null });

  // CALLS: the shared postpass, then one zero-edge lane per detected language.
  const languages = ([["rust", input.rustPresent, "rust-semantic"], ["typescript", input.typescriptPresent, "typescript-semantic"], ["python", input.pythonPresent, "python-substrate"]] as const).filter(([, present]) => present);
  if (input.calls && languages.length) {
    const calls = input.calls;
    const typed = calls.state === "failed" ? typedCode(calls.blockerCode ?? calls.detail, {}, "CALLS_POSTPASS_FAILED")
      : calls.state === "skipped" && calls.skipReason !== "already_present" ? { code: CALLS_SKIP_CODES[String(calls.skipReason)] ?? "CALLS_POSTPASS_SKIPPED", detail: calls.skipReason ?? null }
      : calls.state === "disabled" ? { code: "CALLS_POSTPASS_DISABLED_BY_OPERATOR", detail: null }
      : null;
    const primaryLanguage = languages.some(([, , laneId]) => lanes.find((row) => row.id === laneId)?.criticality === "PRIMARY_OPTIONAL");
    const callsLane: ScanLane = {
      id: "calls-postpass", stack: "calls", criticality: primaryLanguage ? "PRIMARY_OPTIONAL" : "SECONDARY_OPTIONAL",
      requested: calls.state !== "disabled", attempted: calls.state === "succeeded" || calls.state === "failed", completed: !typed, code: typed?.code ?? null,
      detail: typed ? (calls.detail && calls.detail !== typed.code ? calls.detail : typed.detail) : null, nextStep: typed ? laneNextStep(typed.code, context) : null,
    };
    lanes.push(callsLane);
    for (const [language, , laneId] of languages) {
      const stats = calls.byLanguage?.[language] ?? {};
      const edges = Number(stats.provenEdges ?? 0);
      const upstream = lanes.find((row) => row.id === laneId)!;
      const cause = !upstream.completed && upstream.code ? upstream : !callsLane.completed ? callsLane : null;
      const counts = stats.callRows === undefined ? "no call sites were read"
        : `${stats.callRows} call sites: ${Number(stats.unresolvedRef ?? 0)} unresolved, ${Number(stats.callerGap ?? 0)} outside a callable, ${Number(stats.dynamicAbstain ?? 0)} dynamic`;
      const provider = language === "python" ? "Python is indexed with the AST provider only; " : "";
      lanes.push({
        id: `calls:${language}`, stack: "calls", criticality: upstream.criticality, requested: callsLane.requested, attempted: callsLane.attempted,
        completed: edges > 0, code: edges > 0 ? null : `${language.toUpperCase()}_ZERO_PROVEN_CALL_EDGES`,
        detail: edges > 0 ? null : `${provider}${cause ? `cause ${cause.code}; ` : ""}${counts}`,
        nextStep: edges > 0 ? null : cause?.nextStep ?? null,
      });
    }
  }
  return lanes;
}

export type LaneDiagnostic = { code: string; message: string; phase: "data_dispatch" | "language_substrate" | "calls_postpass"; lane: string; nextStep: string | null };

/** One diagnostic per applicable lane that did not complete, whether or not it was attempted or requested. */
export function laneDiagnostics(lanes: ScanLane[]): LaneDiagnostic[] {
  return lanes.filter((lane) => lane.criticality !== "NOT_APPLICABLE" && !lane.completed && (lane.requested || lane.code)).map((lane) => {
    const code = lane.code ?? "OPTIONAL_LANE_FAILED";
    const detail = lane.detail ? ` ${lane.detail.replace(/[.\s]+$/, "")}.` : "";
    const message = lane.id.startsWith("calls:")
      ? `${lane.id.slice("calls:".length)} produced 0 proven call edges (${code}).${detail}`
      : lane.attempted
        ? `${lane.id} (${lane.criticality}) did not complete: ${code}.${detail}`
        : `${lane.id} (${lane.criticality}) was not attempted: ${code}.${detail}`;
    return {
      code, message, lane: lane.id, nextStep: lane.nextStep,
      phase: lane.stack === "raw-sql" || lane.stack === "framework" ? "data_dispatch" : lane.stack === "calls" ? "calls_postpass" : "language_substrate",
    };
  });
}

/**
 * A map without a single proven call edge is topology only, whatever else failed: checking failed optional
 * lanes first used to label such a map PARTIAL_READY and hide the zero. A language with 0 edges while
 * another has some is a failed calls:<lang> lane, so that map is PARTIAL_READY, never a clean READY.
 */
export function chooseRepositoryTerminalState(input: { lanes: ScanLane[]; usableSubstrate: boolean; renderPackProduced: boolean; provenCallEdges: number; expectationGaps?: number }): RepositoryTerminalState {
  if (!input.usableSubstrate || !input.renderPackProduced) return "INCOMPLETE";
  const failedRequired = input.lanes.some((lane) => lane.criticality === "REQUIRED" && lane.requested && !lane.completed);
  if (failedRequired) return "INCOMPLETE";
  if (input.provenCallEdges <= 0) return "TOPOLOGY_ONLY_READY";
  const failedOptional = input.lanes.some((lane) => (lane.criticality === "PRIMARY_OPTIONAL" || lane.criticality === "SECONDARY_OPTIONAL") && lane.requested && !lane.completed);
  if (failedOptional) return "PARTIAL_READY";
  // A scan whose evidence census expected something it did not produce has an unexplained gap (scan expectations v1).
  if ((input.expectationGaps ?? 0) > 0) return "PARTIAL_READY";
  return "READY";
}

/** The diagnostic for an empty call graph that no calls:<lang> lane explains (no supported language, or calls not classified). */
export function zeroEdgeDiagnostic(lanes: ScanLane[], provenCallEdges: number): LaneDiagnostic | null {
  if (provenCallEdges > 0) return null;
  if (lanes.some((lane) => lane.id.startsWith("calls:") && !lane.completed)) return null;
  const calls = lanes.find((lane) => lane.id === "calls-postpass" && !lane.completed);
  return {
    code: "CALLS_GRAPH_EMPTY",
    message: `The map has 0 proven call edges${calls?.code ? ` (${calls.code})` : ""}; no detected TypeScript, Python or Rust source produced a call edge.`,
    phase: "calls_postpass", lane: "calls-postpass", nextStep: calls?.nextStep ?? null,
  };
}

export function terminalExitCode(state: RepositoryTerminalState): number {
  if (state === "READY" || state === "PARTIAL_READY" || state === "TOPOLOGY_ONLY_READY") return 0;
  if (state === "TIMED_OUT") return 124;
  if (state === "CANCELLED") return 130;
  if (state === "FAILED" || state === "FAILED_INTERRUPTED") return 3;
  return 2;
}
