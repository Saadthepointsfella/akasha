// Akasha Stack Engine Profile Registry v0 — three profiles (rust/python/typescript) that WRAP existing
// behavior into the normalized stack-ingest contract. No scanner is rewritten here. Detection is a thin view
// over the shared detector; semantic readiness is generalized (Rust pre_gated, Python/TS attempt_then_report);
// ingest results are normalized to portable precision classes with stack-specific tiers preserved as provenance;
// TS base-only-after-attempt is surfaced as a LOUD typed degradation. CALLS/DATA are only REPORTED, never moved.

import {
  precisionClassForTier,
  type PrecisionClass,
  type StackCapabilitySummary,
  type StackDetectionView,
  type StackEngineProfile,
  type StackId,
  type StackIngestResult,
  type SemanticReadiness,
} from "./stack-ingest-contract-v0";

// ----------------------------------------------------------------- detection helpers (thin view; no re-detect)
function signalsOf(detection: any): any[] {
  if (Array.isArray(detection?.detections)) return detection.detections;         // akasha-repo-detection.v0.json
  if (Array.isArray(detection?.detectedSignals)) return detection.detectedSignals; // capability report
  if (Array.isArray(detection)) return detection;
  return [];
}
type DetectCfg = { stack: StackId; languageNames: string[]; frameworkNames: string[]; dataSurfaceNames: string[] };
function buildDetectView(detection: unknown, cfg: DetectCfg): StackDetectionView {
  const sigs = signalsOf(detection);
  const named = (names: string[]) => sigs.filter((s) => names.includes(String(s?.name ?? "")));
  const lang = named(cfg.languageNames);
  const frameworks = named(cfg.frameworkNames).map((s) => String(s.name));
  const dataSurfaces = named(cfg.dataSurfaceNames).map((s) => String(s.name));
  const present = lang.length > 0;
  const confidence = present ? (String(lang[0]?.confidence ?? "medium") as StackDetectionView["confidence"]) : "absent";
  const signals = [...new Set([...lang, ...named(cfg.frameworkNames), ...named(cfg.dataSurfaceNames)].map((s) => String(s?.detector ?? s?.name ?? "")))].filter(Boolean);
  return {
    stack: cfg.stack, present,
    confidence: present && !["high", "medium", "low"].includes(confidence) ? "medium" : confidence,
    signals,
    ...(frameworks.length ? { frameworks } : {}),
    ...(dataSurfaces.length ? { dataSurfaces } : {}),
  };
}

// ----------------------------------------------------------------- ingest-normalization helpers
function num(x: any): number | undefined { const n = Number(x); return Number.isFinite(n) ? n : undefined; }
function countsOf(input: any): { symbols?: number; references?: number; files?: number } {
  const c = input?.counts ?? input ?? {};
  return { symbols: num(c.symbols), references: num(c.references), files: num(c.files) };
}

// ----------------------------------------------------------------- shared capability derivation (§8)
function deriveCapabilities(
  stack: StackId,
  ingest: StackIngestResult,
  opts: { callsPresent?: boolean; dataFactsPresent?: boolean; dataFactsVerified?: boolean },
): StackCapabilitySummary {
  const pc = ingest.precisionClass;
  const refs = ingest.references ?? 0;
  const symbolRefs = (pc === "precise" || pc === "partial_precise") && refs > 0;
  const callerCallee = opts.callsPresent === true;                 // REPORT only; CALLS not moved this pass
  const dataAccess = opts.dataFactsVerified === true;              // verified DATA facts only

  const limitations: StackCapabilitySummary["limitations"] = [];
  if (pc === "search_based") limitations.push({ code: "SEARCH_BASED_ONLY", message: "Substrate is search-based (not precise/indexer-backed); cross-reference evidence is weaker.", scope: "base" });
  if (ingest.degraded || pc === "unavailable" || (ingest.semanticAttempted && !ingest.semanticAvailable)) {
    limitations.push({ code: "SEMANTIC_OVERLAY_UNAVAILABLE", message: ingest.blockerMessage ?? `Precise semantic overlay unavailable${ingest.blockerCode ? ` (${ingest.blockerCode})` : ""}.`, scope: "semantic" });
  }
  if (!callerCallee) limitations.push({ code: "CALLS_NOT_BUILT", message: "No served verified call edges for this run; caller/callee questions are not answerable here.", scope: "calls" });
  if (!dataAccess) limitations.push({ code: "DATA_UNCONFIRMED", message: "No verified DATA facts for this stack (absent, abstained, or unconfirmed).", scope: "data" });
  limitations.push({ code: "GRAPH_NOT_COMPLETE", message: "Coverage is never a complete graph; canPresentAsCompleteGraph is false.", scope: "coverage" });

  return { stack, precisionClass: pc, effectiveTier: ingest.effectiveTier, canAnswer: { symbolRefs, callerCallee, dataAccess }, limitations };
}

// ================================================================= RUST (template: pre_gated preflight)
const RUST_PROFILE: StackEngineProfile = {
  stack: "rust",
  detectView: (d) => buildDetectView(d, { stack: "rust", languageNames: ["Rust"], frameworkNames: [], dataSurfaceNames: ["Rust SQLx", "Rust Diesel", "Rust SeaORM"] }),
  semanticReadiness: (input: any): SemanticReadiness => {
    // Wraps the existing Rust preflight (runRustSemanticPreflight/decideRustIngestRoute) result. Accepts either
    // the RustSemanticPreflight object or the {preflight, route} diagnostic artifact.
    const pre = input?.preflight ?? input ?? {};
    const route = input?.route ?? {};
    const possible = Boolean(pre.semantic_ingest_possible);
    const blockerCode = route.blockerCode ?? pre.blocked_reason ?? null;
    return { kind: "pre_gated", possible, blockerCode, ...(blockerCode ? { blockerMessage: `Rust semantic ingest gated: ${blockerCode}` } : {}) };
  },
  normalizeIngestResult: (input: any): StackIngestResult => {
    const tier = input?.substrateEvidenceTier ?? input?.effectiveTier ?? null;
    const blockedReason = input?.blockedReason ?? null;
    const pc = tier ? precisionClassForTier(tier) : "unavailable";
    const baseAvailable = tier != null && tier !== "blocked";
    const semanticAvailable = pc === "precise" || pc === "partial_precise";
    const semanticAttempted = semanticAvailable || Boolean(blockedReason) || tier === "lexical_only";
    const degraded = tier === "lexical_only" && semanticAttempted;
    const blockerCode = input?.blockerCode ?? blockedReason ?? (degraded ? "RUST_SEMANTIC_DEGRADED_TO_LEXICAL" : null);
    return {
      stack: "rust", baseTier: "lexical_only",
      semanticTier: semanticAvailable ? tier : null, effectiveTier: tier,
      precisionClass: pc, baseAvailable, semanticAttempted, semanticAvailable,
      degraded, blockerCode, ...(degraded && blockerCode ? { blockerMessage: `Rust semantic degraded to lexical (${blockerCode}).` } : {}),
      ...countsOf(input), provenance: { substrateRoot: "language-substrate/rust/merged/v1", summaryArtifact: "akasha-capability-report.v0.json:rustSubstrate", capabilityEvent: "rust-language-substrate" },
    };
  },
  capabilities: ({ ingest, callsPresent, dataFactsPresent, dataFactsVerified }) => deriveCapabilities("rust", ingest, { callsPresent, dataFactsPresent, dataFactsVerified }),
};

// ================================================================= PYTHON (attempt_then_report; AST base always available)
const PYTHON_PROFILE: StackEngineProfile = {
  stack: "python",
  detectView: (d) => buildDetectView(d, { stack: "python", languageNames: ["Python"], frameworkNames: ["Django", "SQLAlchemy"], dataSurfaceNames: ["Django", "SQLAlchemy", "Raw SQL files"] }),
  // No fake preflight: Python AST base tier is always available; the optional SCIP overlay is attempted + reported after.
  semanticReadiness: (): SemanticReadiness => ({ kind: "attempt_then_report", reason: "base_always_available_optional_precise_overlay" }),
  normalizeIngestResult: (input: any): StackIngestResult => {
    const tier = input?.substrateEvidenceTier ?? input?.effectiveTier ?? null;
    const blockedReason = input?.blockedReason ?? null;
    const pc = tier ? precisionClassForTier(tier) : "unavailable";
    const astFailed = tier === "blocked" || (pc === "unavailable" && Boolean(blockedReason));
    const baseAvailable = tier === "python_ast" || tier === "scip_python";
    const semanticAvailable = tier === "scip_python";
    const semanticAttempted = semanticAvailable || Boolean(input?.buildScipRequested) || Boolean(blockedReason && /scip/i.test(String(blockedReason)));
    const degraded = astFailed; // Python degradation is the AST timeout/failure/block (PYTHON_AST_SUBSTRATE_*); AST success is success.
    const blockerCode = input?.blockerCode ?? (astFailed ? blockedReason ?? "PYTHON_AST_SUBSTRATE_BLOCKED" : null);
    return {
      stack: "python", baseTier: "python_ast",
      semanticTier: semanticAvailable ? "scip_python" : null, effectiveTier: tier,
      precisionClass: pc, baseAvailable, semanticAttempted, semanticAvailable,
      degraded, blockerCode, ...(degraded && blockerCode ? { blockerMessage: `Python AST substrate unavailable (${blockerCode}).` } : {}),
      ...countsOf(input), provenance: { substrateRoot: "language-substrate/python/merged/v1", summaryArtifact: "akasha-capability-report.v0.json:capabilities[python-scip-language-substrate]", capabilityEvent: "python-scip-language-substrate" },
    };
  },
  capabilities: ({ ingest, callsPresent, dataFactsPresent, dataFactsVerified }) => deriveCapabilities("python", ingest, { callsPresent, dataFactsPresent, dataFactsVerified }),
};

// ================================================================= TYPESCRIPT (attempt_then_report; LOUD degradation shim)
const TYPESCRIPT_PROFILE: StackEngineProfile = {
  stack: "typescript",
  detectView: (d) => buildDetectView(d, { stack: "typescript", languageNames: ["TypeScript/JavaScript"], frameworkNames: [], dataSurfaceNames: ["Prisma", "Prisma schema", "Drizzle", "Supabase JS"] }),
  // No fake preflight: ts-morph base tier is always available; scip-typescript overlay is attempted + reported after.
  semanticReadiness: (): SemanticReadiness => ({ kind: "attempt_then_report", reason: "base_always_available_optional_precise_overlay" }),
  normalizeIngestResult: (input: any): StackIngestResult => {
    const tier = input?.substrateEvidenceTier ?? input?.effectiveTier ?? null;
    const blockedReason = input?.blockedReason ?? null;
    const pc = tier ? precisionClassForTier(tier) : "unavailable";
    const baseAvailable = tier === "typescript_syntax" || tier === "scip_typescript";
    const semanticAvailable = tier === "scip_typescript";
    // TS always attempts the scip overlay (network-gated); a blockedReason means attempted-and-unavailable.
    const semanticAttempted = semanticAvailable || Boolean(blockedReason) || Boolean(input?.indexGenerated === false);
    // LOUD DEGRADATION FIX: base-only-after-attempt must not look like precise semantic success.
    const degraded = tier === "typescript_syntax" && (semanticAttempted || Boolean(blockedReason));
    const blockerCode = degraded ? "TYPESCRIPT_SEMANTIC_DEGRADED_TO_SYNTAX" : null;
    const blockerMessage = degraded ? `scip-typescript overlay unavailable${blockedReason ? ` (${blockedReason})` : ""}; serving ts-morph syntax base only.` : undefined;
    return {
      stack: "typescript", baseTier: "typescript_syntax",
      semanticTier: semanticAvailable ? "scip_typescript" : null, effectiveTier: tier,
      precisionClass: pc, baseAvailable, semanticAttempted, semanticAvailable,
      degraded, blockerCode, ...(blockerMessage ? { blockerMessage } : {}),
      ...countsOf(input), provenance: { substrateRoot: "language-substrate/typescript/merged/v1", summaryArtifact: "akasha-capability-report.v0.json:typescriptSubstrate", capabilityEvent: "typescript-language-substrate" },
    };
  },
  capabilities: ({ ingest, callsPresent, dataFactsPresent, dataFactsVerified }) => deriveCapabilities("typescript", ingest, { callsPresent, dataFactsPresent, dataFactsVerified }),
};

export const STACK_ENGINE_PROFILES: Record<StackId, StackEngineProfile> = {
  rust: RUST_PROFILE,
  python: PYTHON_PROFILE,
  typescript: TYPESCRIPT_PROFILE,
};
