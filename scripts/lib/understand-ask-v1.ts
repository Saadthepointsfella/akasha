// Question to context: the few hundred tokens of facts an agent needs to answer a question about the repository.
// Seeds by lexical match over paths and symbol names, spread by personalized PageRank weighted by proof tier,
// filled greedily into a token budget with a redundancy penalty. Signatures first; full source only for the top 3
// spans. Every fact carries file:line and its tier. Deterministic, no model.
import fs from "node:fs";
import path from "node:path";
import type { Graph, ProofTier } from "./understand-v1";
import { tokensOf } from "./understand-v1";
import { pagerank, STOP, words } from "./understand-rank-v1";

export const ASK_BUDGET = 2000;
const FULL_SOURCE_SPANS = 3, FULL_SOURCE_MAX_LINES = 40;

export interface AskFact { kind: "signature" | "source" | "link" | "unknown"; at: string; tier: ProofTier | "inventory"; text: string; score: number }
export interface AskResult { question: string; seeds: Array<{ file: string; score: number }>; facts: AskFact[]; tokens: number; budget: number; cut: number; text: string }

/** Lexical seed score per file: question tokens found in the path or its symbol names, weighted by rarity. */
function seeds(graph: Graph, question: string): Map<string, number> {
  const q = [...new Set(words(question).filter((t) => !STOP.has(t)))];
  const docs = new Map<string, Set<string>>();
  for (const [p, node] of graph.files) docs.set(p, new Set([...words(p), ...node.symbols.flatMap((s) => words(s.name))]));
  const df = new Map<string, number>();
  for (const t of q) df.set(t, [...docs.values()].filter((d) => d.has(t) || [...d].some((w) => w.startsWith(t) && t.length >= 4)).length);
  const out = new Map<string, number>();
  for (const [p, d] of docs) {
    let score = 0;
    for (const t of q) if (d.has(t) || [...d].some((w) => w.startsWith(t) && t.length >= 4)) score += Math.log(1 + graph.files.size / (1 + (df.get(t) ?? 0)));
    if (score > 0) out.set(p, score);
  }
  return out;
}

/** Personalized PageRank over the file links. */
function fileRank(graph: Graph, teleport: Map<string, number>): Map<string, number> {
  const nodes = [...graph.files.keys()].sort();
  const index = new Map(nodes.map((n, i) => [n, i]));
  const edges = graph.links.flatMap((l) => { const a = index.get(l.from), b = index.get(l.to); return a === undefined || b === undefined ? [] : [{ a, b, weight: l.weight }]; });
  const rank = pagerank(nodes.length, edges, new Map([...teleport].flatMap(([f, v]) => index.has(f) ? [[index.get(f)!, v] as const] : [])));
  return new Map(nodes.map((n, i) => [n, rank[i]!]));
}

const linesOf = (repo: string, file: string): string[] | null => { try { return fs.readFileSync(path.join(repo, file), "utf8").split(/\r?\n/); } catch { return null; } };

export function ask(graph: Graph, repo: string, question: string, budget = ASK_BUDGET): AskResult {
  const seed = seeds(graph, question);
  const rank = fileRank(graph, seed.size ? seed : new Map([...graph.files.keys()].map((f) => [f, 1])));
  const q = new Set(words(question).filter((t) => !STOP.has(t)));
  // An identifier written exactly as in the code (service_fn_3, getUser) is the strongest signal a question has.
  const exact = new Set(question.split(/[^A-Za-z0-9_$]+/).filter((t) => t.length > 2));
  const sourceCache = new Map<string, string[] | null>();
  const source = (file: string) => { if (!sourceCache.has(file)) sourceCache.set(file, linesOf(repo, file)); return sourceCache.get(file)!; };

  // Candidate spans: every symbol in the 40 best-ranked files, scored by file rank and name match.
  const files = [...rank].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 40);
  const candidates: Array<{ file: string; line: number; endLine: number; name: string; kind: string; score: number }> = [];
  for (const [file, r] of files) for (const s of graph.files.get(file)!.symbols) {
    const match = words(s.name).filter((w) => q.has(w) || [...q].some((t) => t.length >= 4 && w.startsWith(t))).length;
    candidates.push({ file, line: s.line, endLine: s.endLine ?? s.line, name: s.name, kind: s.kind, score: r * (1 + 2 * match + (exact.has(s.name) ? 20 : 0)) * (s.exported ? 1.2 : 1) });
  }
  candidates.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.line - b.line);

  const facts: AskFact[] = []; const perFile = new Map<string, number>();
  let used = tokensOf(`Q: ${question}\n`), cut = 0, full = 0;
  // Spans may use the budget minus a reserve; unknowns, then links, fill the rest, so an answer always says where it is incomplete.
  const spanLimit = budget - Math.min(250, Math.floor(budget * 0.15));
  const take = (fact: AskFact, limit = budget) => { const cost = tokensOf(fact.text) + 4; if (used + cost > limit) { cut++; return false; } facts.push(fact); used += cost; return true; };
  // Greedy with a redundancy penalty: each span already taken from a file halves the next one's score.
  const queue = candidates.map((c) => ({ ...c }));
  while (queue.length) {
    queue.sort((a, b) => b.score / 2 ** (perFile.get(b.file) ?? 0) - a.score / 2 ** (perFile.get(a.file) ?? 0) || a.file.localeCompare(b.file) || a.line - b.line);
    const c = queue.shift()!;
    const lines = source(c.file);
    const signature = (lines?.[c.line - 1] ?? `${c.kind} ${c.name}`).trim().slice(0, 200);
    const at = `${c.file}:${c.line}`;
    if (full < FULL_SOURCE_SPANS && lines && c.endLine > c.line) {
      const body = lines.slice(c.line - 1, Math.min(c.endLine, c.line - 1 + FULL_SOURCE_MAX_LINES)).join("\n");
      if (take({ kind: "source", at, tier: "inventory", text: `${at}\n${body}`, score: c.score }, spanLimit)) { full++; perFile.set(c.file, (perFile.get(c.file) ?? 0) + 1); continue; }
    }
    if (take({ kind: "signature", at, tier: "inventory", text: `${at} ${signature}`, score: c.score }, spanLimit)) perFile.set(c.file, (perFile.get(c.file) ?? 0) + 1);
    if (used >= spanLimit - 8) { cut += queue.length; break; }
  }
  // Unknowns: what the scan could not resolve in the chosen files, so the answer says where it may be incomplete.
  const unknownWhat: Record<string, string> = { unresolved_dynamic_dispatch: "dynamic dispatch", unresolved_reference: "unbound references", external_callee: "calls into dependencies", caller_context_gap: "module-scope calls", non_callable_target: "calls on non-functions" };
  for (const file of [...new Set(facts.filter((f) => f.kind !== "link").map((f) => f.at.split(":")[0]!))]) {
    const unresolved = Object.entries(graph.files.get(file)?.unresolved ?? {}).filter(([reason]) => reason !== "external_callee").sort((a, b) => b[1] - a[1]);
    if (unresolved.length) take({ kind: "unknown", at: file, tier: "inventory", text: `unknown in ${file}: ${unresolved.map(([reason, n]) => `${n} ${unknownWhat[reason] ?? reason}`).join(", ")}`, score: 0 });
  }
  // Links among the chosen files, strongest proof first, while room remains.
  const chosen = new Set(facts.map((f) => f.at.split(":")[0]!));
  for (const l of graph.links.filter((x) => chosen.has(x.from) && chosen.has(x.to)).sort((a, b) => b.weight - a.weight || a.from.localeCompare(b.from) || a.to.localeCompare(b.to))) {
    take({ kind: "link", at: l.from, tier: l.tier, text: `${l.from} -> ${l.to} ${l.kind} x${l.count} [${l.tier}]`, score: l.weight });
  }
  // Each line carries its own tier: a link the tier of its calls, a signature "inventory" (listed by the scan, not proven).
  const text = [`Q: ${question}`, ...facts.map((f) => f.kind === "source" || f.kind === "unknown" ? f.text : `${f.text}${f.kind === "link" ? "" : ` [${f.tier}]`}`), ...(cut ? [`cut: ${cut} more spans or links`] : [])].join("\n");
  return { question, seeds: [...seed].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8).map(([file, score]) => ({ file, score: Number(score.toFixed(3)) })), facts, tokens: tokensOf(text), budget, cut, text };
}
