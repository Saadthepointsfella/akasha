// Ranking shared by `ask` (files) and `explore` (functions): question words and personalized PageRank.
// Deterministic, no model.

export const words = (s: string): string[] => s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 2);
export const STOP = new Set(["the", "and", "for", "does", "what", "where", "which", "how", "who", "when", "this", "that", "with", "from", "into", "are", "is", "do", "its", "use", "uses", "used", "file", "files", "code", "function", "class", "repo"]);

const DAMPING = 0.85, ITERATIONS = 40;

/** Personalized PageRank over an undirected graph of `size` nodes. Edge weights already carry the proof tier. */
export function pagerank(size: number, edges: Iterable<{ a: number; b: number; weight: number }>, teleport: ReadonlyMap<number, number>): Float64Array {
  const out: Array<Array<[number, number]>> = Array.from({ length: size }, () => []);
  for (const { a, b, weight } of edges) { out[a]!.push([b, weight]); out[b]!.push([a, weight]); }
  const totals = out.map((row) => row.reduce((s, [, w]) => s + w, 0));
  let sum = 0; for (const v of teleport.values()) sum += v;
  const start = new Float64Array(size);
  for (const [i, v] of teleport) start[i] = v / (sum || 1);
  let rank = Float64Array.from(start);
  for (let it = 0; it < ITERATIONS; it++) {
    const next = start.map((x) => (1 - DAMPING) * x);
    let dangling = 0;
    rank.forEach((r, i) => { if (totals[i] === 0) dangling += r; else if (r > 0) for (const [j, w] of out[i]!) next[j]! += DAMPING * r * (w / totals[i]!); });
    for (let i = 0; i < size; i++) next[i]! += DAMPING * dangling * start[i]!;
    rank = next;
  }
  return rank;
}
