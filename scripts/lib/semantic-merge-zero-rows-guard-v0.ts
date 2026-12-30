// Semantic-merge zero-rows hard guard (Python / TypeScript / Rust).
//
// Observed intermittent fault (psf/black build-scip): a healthy scip index existed (nonempty index.scip,
// tens of thousands of scip reference occurrences) yet the merge treated the overlay as inactive and ingested
// ZERO semantic rows, self-downgrading to semanticEvidenceTier=absent. That is not honest degradation — it is a
// CONTRADICTION (nonempty semantic index + zero merged semantic rows) that would silently serve a small/degraded
// graph on large targets. This guard turns that contradiction into a loud, typed HARD FAILURE.
//
// It does NOT change behavior where the index is genuinely absent, empty, or blocked — those remain honest
// degradation. The guard fires ONLY on the contradiction.
import fs from "node:fs";
import path from "node:path";

export const SEMANTIC_MERGE_ZERO_ROWS_REASON = "SEMANTIC_MERGE_INGESTED_ZERO_ROWS_WITH_NONEMPTY_INDEX";

export class SemanticMergeZeroRowsError extends Error {
  reason = SEMANTIC_MERGE_ZERO_ROWS_REASON;
  stack_: string;
  indexRefCount: number;
  constructor(stack: string, indexRefCount: number, detail: string) {
    super(`${SEMANTIC_MERGE_ZERO_ROWS_REASON} [${stack}]: ${detail}`);
    this.name = "SemanticMergeZeroRowsError";
    this.stack_ = stack;
    this.indexRefCount = indexRefCount;
  }
}

function readJsonSafe(fp: string): any | null {
  try { return fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, "utf8")) : null; } catch { return null; }
}

// Read the semantic index's existence + reference-occurrence count for an overlay directory, independent of the
// merge's own overlay-active decision. Primary signal: the enrichment provenance sidecar's index counts (derived
// from index.scip by inspectScipIndex). Fallback: index.scip file presence + a nonempty overlay reference file.
export function readSemanticIndexSignal(overlayDir: string): { indexExists: boolean; indexRefCount: number; source: string } {
  if (!overlayDir) return { indexExists: false, indexRefCount: 0, source: "no_overlay_dir" };
  const sidecar = readJsonSafe(path.join(overlayDir, "akasha-language-substrate-provenance.v0.json"));
  const c = sidecar && sidecar.counts;
  if (c) {
    const indexExists = c.scipIndexExists === true || c.scipIndexGenerated === true;
    // reference occurrences preferred; fall back to total occurrences.
    const indexRefCount = Number(c.scipReferenceOccurrences ?? c.scipOccurrences ?? 0) || 0;
    if (indexExists) return { indexExists, indexRefCount, source: "enrichment_sidecar_counts" };
  }
  // Fallback: raw index.scip presence + nonempty overlay reference file (best-effort when no sidecar).
  const indexPath = path.join(overlayDir, "index.scip");
  const indexOnDisk = fs.existsSync(indexPath) && fs.statSync(indexPath).size > 0;
  if (indexOnDisk) {
    let refLines = 0;
    const refPath = path.join(overlayDir, "language_references.ndjson");
    if (fs.existsSync(refPath)) {
      // count references carrying SCIP provenance (semantic refs), not raw AST refs.
      try {
        for (const line of fs.readFileSync(refPath, "utf8").split("\n")) {
          if (!line.trim()) continue;
          if (line.includes('"scip"')) refLines++;
        }
      } catch { /* ignore */ }
    }
    return { indexExists: true, indexRefCount: refLines, source: "index_scip_file_plus_scip_refs" };
  }
  return { indexExists: false, indexRefCount: 0, source: "no_index" };
}

// Hard guard. Throw a typed error when a nonempty semantic index exists but the merge ingested zero semantic rows.
// `mergedSemanticRows` is the number of semantic rows the merge will contribute (0 when the overlay was treated as
// inactive / tier downgraded to absent). Callers should invoke this BEFORE writing the merged summary / serving.
export function assertSemanticMergeNonZeroOrThrow(params: {
  overlayDir: string;
  stack: "python" | "typescript" | "rust" | string;
  mergedSemanticRows: number;
}): { fired: false; signal: ReturnType<typeof readSemanticIndexSignal> } {
  const { overlayDir, stack, mergedSemanticRows } = params;
  const signal = readSemanticIndexSignal(overlayDir);
  if (signal.indexExists && signal.indexRefCount > 0 && mergedSemanticRows === 0) {
    throw new SemanticMergeZeroRowsError(
      stack,
      signal.indexRefCount,
      `semantic index exists with ${signal.indexRefCount} reference occurrences (source=${signal.source}) but the merge ingested 0 semantic rows. Refusing to serve a silently-degraded (tier=absent) envelope from this contradiction.`,
    );
  }
  return { fired: false, signal };
}
