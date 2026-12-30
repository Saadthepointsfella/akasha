// Akasha Python Large-Repo Node Heap Provisioning Policy v0 (pure).
//
// WHY: Akasha's Python SEMANTIC stages run on Node and hold large slices of the repo symbol/ref graph in
// memory — the scip_python index (scip-python/pyright eval phase), the scip ENRICHMENT (loads the whole
// index.scip + builds Maps over every occurrence), and the merged-consumer build. On a behemoth (8k+ files /
// ~2M occurrences / ~1.7M references) the DEFAULT Node heap (~2GB) OOMs — which silently zeroed the merged
// Python consumer ("base 2.3M refs, merged 0 counts"). A large-repo probe proved scip_python COMPLETES at a
// 9GB heap (8GB OOM'd in the eval phase at ~96%). This module sizes the heap by repo SCALE so small repos
// stay cheap (a small Django control must NOT get a 9GB heap) and behemoths get an explicit bounded heap.
//
// PURE (no fs/spawn/env reads beyond an explicitly-passed override). Framework-AGNOSTIC: keys only on counts.
// Never unbounded; always clamped. Applies to BOTH the index stage and the merge/enrichment stage.

export type PythonHeapScaleClass = "small" | "mid" | "large" | "behemoth";
export type PythonHeapStage = "scip_index" | "merge" | "enrichment" | "generic";

export interface PythonHeapPolicyInput {
  pythonFileCount?: number;
  referenceCount?: number;   // AST/scip reference count if known (e.g. base summary references)
  occurrenceCount?: number;  // scip occurrence count if known (e.g. from index inspection)
  // Explicit override: CLI --python-node-heap-mb / env AKASHA_PYTHON_NODE_HEAP_MB. 0/undefined/NaN = none.
  overrideMb?: number | null;
  stage?: PythonHeapStage;
  // Heap floor/ceiling knobs (defaults below). The hard ceiling is never exceeded, even by an override.
  minMb?: number;
  hardCeilingMb?: number;
}

export interface PythonHeapPolicy {
  heapMb: number;
  scaleClass: PythonHeapScaleClass;
  basis: "explicit_override" | "scale_aware";
  stage: PythonHeapStage;
  pythonFileCount: number;
  referenceCount: number;
  occurrenceCount: number;
  // The container memory cap (string like "10g") that comfortably holds this heap + process overhead.
  containerMemory: string;
  reason: string;
  overrideSource: "cli_or_env" | null;
}

// Scale thresholds (framework-agnostic). Behemoth is ANY of: >=8000 files, >1.5M refs, >2M occurrences —
// the behemoth boundary a large-repo probe established (~8k files / ~1.74M refs / ~2.13M occurrences).
function scaleClassFor(files: number, refs: number, occ: number): PythonHeapScaleClass {
  if (files >= 8000 || refs > 1_500_000 || occ > 2_000_000) return "behemoth";
  if (files >= 3000 || refs > 600_000 || occ > 800_000) return "large";
  if (files >= 800 || refs > 120_000 || occ > 160_000) return "mid";
  return "small";
}

// Base heap (MB) per scale class. Small stays cheap (Healthchecks ~ default-ish). Behemoth >= 9216 (the
// proven behemoth floor; 8192 OOM'd at ~96% in the eval phase). 10240 is the recommended margin when allowed.
const BASE_HEAP_MB: Record<PythonHeapScaleClass, number> = {
  small: 2048,
  mid: 4096,
  large: 6144,
  behemoth: 9216,
};
// The merge/enrichment stage decodes the whole index + holds occurrence maps; give behemoth a touch more
// margin there (the recommended 10240). Other classes share the base.
const STAGE_BUMP_MB: Partial<Record<PythonHeapStage, Partial<Record<PythonHeapScaleClass, number>>>> = {
  enrichment: { behemoth: 10240, large: 6144 },
  merge: { behemoth: 10240 },
};

// Map a heap size to a Docker container cap that holds heap + ~2GB process/runtime overhead.
export function containerMemoryForHeapMb(heapMb: number): string {
  if (heapMb <= 4096) return "6g";
  if (heapMb <= 6144) return "8g";
  if (heapMb <= 8192) return "10g";
  if (heapMb <= 10240) return "12g";
  if (heapMb <= 12288) return "14g";
  return "16g";
}

function clampInt(n: number, lo: number, hi: number): number { return Math.max(lo, Math.min(hi, Math.round(n))); }

/**
 * Compute a scale-aware Node heap (MB) for a Python semantic stage. Pure. Never unbounded; always clamped
 * to [minMb, hardCeilingMb]. An explicit override is honored but still clamped (so a typo can't OOM the host).
 */
export function computePythonNodeHeapMb(input: PythonHeapPolicyInput): PythonHeapPolicy {
  const minMb = input.minMb ?? 2048;
  const hardCeilingMb = input.hardCeilingMb ?? 12288;
  const stage: PythonHeapStage = input.stage ?? "generic";
  const files = Math.max(0, Math.floor(Number(input.pythonFileCount) || 0));
  const refs = Math.max(0, Math.floor(Number(input.referenceCount) || 0));
  const occ = Math.max(0, Math.floor(Number(input.occurrenceCount) || 0));
  const scaleClass = scaleClassFor(files, refs, occ);

  const override = Number(input.overrideMb);
  if (Number.isFinite(override) && override > 0) {
    const heapMb = clampInt(override, minMb, hardCeilingMb);
    return {
      heapMb, scaleClass, basis: "explicit_override", stage, pythonFileCount: files, referenceCount: refs, occurrenceCount: occ,
      containerMemory: containerMemoryForHeapMb(heapMb), overrideSource: "cli_or_env",
      reason: `explicit override ${override}MB (clamped to [${minMb}, ${hardCeilingMb}] = ${heapMb}MB)`,
    };
  }
  const stageBump = STAGE_BUMP_MB[stage]?.[scaleClass];
  const base = stageBump ?? BASE_HEAP_MB[scaleClass];
  const heapMb = clampInt(base, minMb, hardCeilingMb);
  return {
    heapMb, scaleClass, basis: "scale_aware", stage, pythonFileCount: files, referenceCount: refs, occurrenceCount: occ,
    containerMemory: containerMemoryForHeapMb(heapMb), overrideSource: null,
    reason: `scale-aware: class=${scaleClass} (files=${files}, refs=${refs}, occ=${occ})${stageBump ? ` + ${stage} stage bump` : ""} -> ${heapMb}MB`,
  };
}

/** Build the NODE_OPTIONS string fragment for a heap (MB), preserving any existing NODE_OPTIONS. */
export function nodeOptionsForHeap(heapMb: number, existing?: string | null): string {
  return [existing, `--max-old-space-size=${heapMb}`].filter(Boolean).join(" ");
}

// ---- env.json (scip-python --environment) validation: avoids the failing pip editable-install path. ----
export interface EnvJsonValidation {
  valid: boolean;
  packageCount: number;
  reason: string;
}

/** Validate a parsed scip-python environment file: top-level array of {name:string, version:string, files:array}. */
export function validateScipEnvironment(parsed: unknown): EnvJsonValidation {
  if (!Array.isArray(parsed)) return { valid: false, packageCount: 0, reason: "env.json top-level value is not an array" };
  if (parsed.length < 1) return { valid: false, packageCount: 0, reason: "env.json array is empty (need >=1 package)" };
  for (let i = 0; i < Math.min(parsed.length, 200); i += 1) {
    const it = parsed[i] as any;
    if (!it || typeof it.name !== "string" || typeof it.version !== "string" || !Array.isArray(it.files)) {
      return { valid: false, packageCount: parsed.length, reason: `env.json item ${i} is missing name:string / version:string / files:array` };
    }
  }
  return { valid: true, packageCount: parsed.length, reason: `valid: ${parsed.length} packages` };
}
