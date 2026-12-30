// One question in, the real code out: the functions that answer it as verbatim, line-numbered source read from disk
// now, the calls between them, who else calls them, and what the scan could not resolve inside them.
// Functions are ranked by question words (names first, then bodies) and personalized PageRank over the function call
// graph. Every fact carries its own proof tier. Deterministic, no model.
import fs from "node:fs";
import path from "node:path";
import type { ProofTier } from "./understand-v1";
import { hashText, type CallEdge, type CodeUnit, type FunctionTable } from "./understand-functions-v1";
import { pagerank, STOP } from "./understand-rank-v1";

/** Output ceiling in UTF-16 code units. The client may have a separate token limit. */
export const EXPLORE_MAX_CHARS = 24_000;
/** Output grows with the repository: [functions up to, characters]. */
const SCALE: Array<[number, number]> = [[300, 9_000], [1_500, 15_000], [5_000, 20_000], [Infinity, EXPLORE_MAX_CHARS]];
export const exploreBudget = (functions: number): number => SCALE.find(([n]) => functions <= n)![1];

const TIER_WEIGHT: Record<ProofTier, number> = { proven: 1, partial: 0.5, syntax: 0.2 };
export const EXPLORE_WEIGHTS = { name: 2, container: 1.2, path: 0.8, body: 1.5, coverage: 1, file: 0.3, lexical: 0.6, graph: 0.4, near: 0.5, pull: 0.25, perFileDecay: 0.92, sameNameDecay: 0.5 };

export interface ExploreResult {
  question: string; text: string; chars: number; budget: number;
  shown: Array<{ name: string; file: string; line: number; endLine: number; whole: boolean }>;
  listed: Array<{ name: string; file: string; line: number }>;
  changedFiles: string[]; cut: string[];
}

const TEST_FILE = /(^|\/)(tests?|__tests__|e2e|spec|testing|fixtures?|benches|app-tests)(\/|$)|[._-](test|spec|e2e|stories)\.[a-z]+$|(^|\/)test_[^/]+\.py$|_test\.(py|rs|go)$|conftest\.py$/i;
export const isTestFile = (file: string): boolean => TEST_FILE.test(file);
const GENERATED = /\.d\.ts$|(^|\/)(vendor|dist|build|generated|__generated__|migrations|locales?)\/|\.min\.js$|\.generated\./i;

/** Code beside the product: shown when it is what the question names, ranked low otherwise. */
const ASIDE = /(^|\/)(examples?|guides?|docs?|benchmarks?|scripts|tools|demos?|samples?|seed|integration_tests|legacy|deprecated)\//i;

// ---------- question ----------
interface Term { stem: string; pattern: RegExp }
/** Endings dropped so "throttled", "throttling" and "throttle" meet; matched at the start of a word or a camelCase hump. */
const stemOf = (w: string): string => { for (const end of ["ations", "ation", "ings", "ing", "ies", "ers", "ed", "es", "er", "s", "e", "y"]) if (w.endsWith(end) && w.length - end.length >= 4) return w.slice(0, -end.length); return w; };
const MORE_STOP = new Set(["happens", "happen", "happening", "would", "could", "should", "change", "changes", "changed", "break", "breaks", "broken", "between", "through", "all", "any", "are", "was", "were", "has", "have", "had", "not", "but", "can", "there", "their", "they", "then", "than", "them", "one", "two", "after", "before", "when", "while", "goes", "get", "gets", "got", "trace", "path", "flow", "works", "work", "find", "cause", "behavior", "behaviour", "bug", "user", "users", "live", "lives", "way", "name", "reach", "reaches", "actually", "exactly", "every", "each", "each", "even", "still", "instead", "without", "under", "over", "also", "some", "such", "only", "same", "other", "out", "off", "via", "decide", "decides", "implemented", "defined", "exactly", "repository", "codebase", "project", "step", "steps", "why", "whose", "being", "been", "will", "about", "else", "see", "seen"]);
function termsOf(question: string): Term[] {
  const stems = new Set(question.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w) && !MORE_STOP.has(w)).map(stemOf));
  return [...stems].map((stem) => ({ stem, pattern: new RegExp(`(?<![A-Za-z])[${stem[0]}${stem[0]!.toUpperCase()}]${stem.slice(1)}|(?<=[a-z0-9])${stem[0]!.toUpperCase()}${stem.slice(1)}|(?<![A-Za-z])${stem.toUpperCase()}`, "g") }));
}
/** Identifiers written as code: camelCase, snake_case, PascalCase humps, a call `x()`, or anything in backticks. */
export function namedIn(question: string): { symbols: Array<{ container: string | null; name: string }>; files: string[] } {
  const found = new Set<string>();
  for (const m of question.matchAll(/`([^`]+)`/g)) found.add(m[1]!.replace(/\(.*$/, "").trim());
  for (const m of question.matchAll(/[A-Za-z_$][\w$]*(?:(?:\.|::|#)[A-Za-z_$][\w$]*)*(\()?/g)) {
    const token = m[0].replace(/\($/, "");
    if (m[1] || /[a-z0-9][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]|::|^_\w/.test(token) || (/\./.test(token) && !/\.[a-z]{1,4}$/.test(token))) found.add(token);
  }
  const files = [...question.matchAll(/[\w@()[\]./-]+\.(?:tsx?|jsx?|mjs|cjs|py|rs)\b/g)].map((m) => m[0].replace(/^[(./]+/, ""));
  const symbols = [...found].filter((t) => t && !files.some((f) => f.includes(t)) && /^[\w$.:#]+$/.test(t)).map((t) => { const parts = t.split(/\.|::|#/).filter(Boolean); return { name: parts.at(-1)!, container: parts.at(-2) ?? null }; });
  return { symbols, files };
}

// ---------- source, read from disk at call time ----------
interface Source { lines: string[]; lower: string; text: string; hash: string }
const sources = new Map<string, { mtime: number; size: number; source: Source }>();
function readSource(repo: string, file: string): Source | null {
  const full = path.join(repo, file);
  try {
    const stat = fs.statSync(full), key = full;
    const hit = sources.get(key);
    if (hit && hit.mtime === stat.mtimeMs && hit.size === stat.size) return hit.source;
    if (stat.size > 2_000_000) return null;
    const raw = fs.readFileSync(full), text = raw.toString("utf8");
    const source = { text, lower: text.toLowerCase(), lines: text.split(/\r?\n/), hash: hashText(raw) };
    sources.set(key, { mtime: stat.mtimeMs, size: stat.size, source });
    return source;
  } catch { return null; }
}

/** Which units are tests: by file, and in Rust also by place, since its unit tests live inside the file they test. */
const testSets = new WeakMap<FunctionTable, Set<number>>();
function testUnits(table: FunctionTable, repo: string): Set<number> {
  const cached = testSets.get(table); if (cached) return cached;
  const { units } = table, tests = new Set<number>(), rust = new Map<string, number[]>();
  units.forEach((u, i) => { if (isTestFile(u.file)) tests.add(i); else if (u.file.endsWith(".rs")) (rust.get(u.file) ?? rust.set(u.file, []).get(u.file)!).push(i); });
  for (const [file, list] of rust) {
    const lines = readSource(repo, file)?.lines; if (!lines) continue;
    const spans: Array<[number, number]> = [];
    for (let k = 0; k < lines.length; k++) {
      const m = /^(\s*)#\[(?:cfg\((?:test|all\(test\b.*)\)|(?:\w+::)*test(?:\(.*\))?|rstest(?:\(.*\))?)\]\s*$/.exec(lines[k]!); if (!m) continue;
      // The item the attribute sits on runs to its closing brace at the same indent; an item with no body ends at its semicolon.
      let end = k + 1; while (end < lines.length && !(lines[end]!.startsWith(`${m[1]}}`) || (!lines[end]!.startsWith(`${m[1]} `) && /;\s*$/.test(lines[end]!)))) end++;
      spans.push([k + 1, end + 1]); k = end;
    }
    for (const i of list) if (spans.some(([a, b]) => units[i]!.line >= a && units[i]!.line <= b)) tests.add(i);
  }
  testSets.set(table, tests); return tests;
}

/** A call the scan could not resolve, matched by name only. It guides ranking and is printed as unproven, never as a call fact. */
interface NameLink { from: number; to: number; line: number; text: string; weight: number }
const nameLinks = new WeakMap<FunctionTable, NameLink[]>();
function linksByName(table: FunctionTable, tests: ReadonlySet<number>): NameLink[] {
  const cached = nameLinks.get(table); if (cached) return cached;
  const { units } = table, byName = new Map<string, number[]>();
  units.forEach((u, i) => { if (u.kind !== "type" && !tests.has(i)) (byName.get(u.name) ?? byName.set(u.name, []).get(u.name)!).push(i); });
  const stem = (file: string): string => file.replace(/\.[^./]+$/, "").replace(/\/(?:__init__|index|mod)$/, "").split("/").at(-1)!;
  const links = new Map<string, NameLink>();
  for (const r of table.unresolved) {
    const parts = r.text.split("(")[0]!.split(/\.|::/), name = parts.at(-1)!, all = byName.get(name); if (!all) continue;
    const from = units[r.from]!, owner = parts.length > 1 ? parts.at(-2)! : null; let to: number[] = [], weight = 0;
    const own = owner !== null && ["self", "this", "cls", "Self"].includes(owner);
    if (own) { to = all.filter((i) => units[i]!.file === from.file && units[i]!.container === from.container); weight = 0.6; }
    else if (owner) { to = all.filter((i) => units[i]!.container === owner || (units[i]!.container === null && stem(units[i]!.file) === owner)); weight = 0.5; }
    else { to = all.filter((i) => units[i]!.file === from.file); weight = 0.4; }
    // A name only one place in the repository defines; short ones are usually a library's.
    if (!to.length && all.length === 1 && name.length > 5 && (!own || units[all[0]!]!.container !== null)) { to = all; weight = 0.2; }
    if (to.length !== 1 || to[0] === r.from) continue;
    const key = `${r.from}>${to[0]}`; if (!links.has(key)) links.set(key, { from: r.from, to: to[0]!, line: r.line, text: r.text, weight });
  }
  const known = new Set(table.edges.map((e) => `${e.from}>${e.to}`)), result = [...links].filter(([k]) => !known.has(k)).map(([, l]) => l);
  nameLinks.set(table, result); return result;
}

/** Question words per unit: rarer words count more; a word in the name counts more than one in the body. */
function lexicalScores(table: FunctionTable, repo: string, terms: Term[], skip: (unit: number) => boolean): Float64Array {
  const { units } = table, W = EXPLORE_WEIGHTS;
  const byFile = new Map<string, number[]>();
  units.forEach((u, i) => { if (u.kind !== "type" && !skip(i)) (byFile.get(u.file) ?? byFile.set(u.file, []).get(u.file)!).push(i); });
  const body: Array<Map<number, number>> = terms.map(() => new Map());
  for (const [file, list] of byFile) {
    const source = readSource(repo, file); if (!source) continue;
    const present = terms.map((t, k) => ({ t, k })).filter(({ t }) => source.lower.includes(t.stem));
    if (!present.length) continue;
    // Only adjacent comments and attributes describe this declaration. Counting the
    // previous function's last statements makes small neighbouring helpers look relevant.
    const docs = list.map((i) => {
      let start = units[i]!.line;
      while (start > 1 && units[i]!.line - start < 8 && /^\s*(?:\/\/|\/\*|\*|#|@)/.test(source.lines[start - 2] ?? "")) start--;
      return start;
    });
    const starts: number[] = [0]; for (let at = source.text.indexOf("\n"); at >= 0; at = source.text.indexOf("\n", at + 1)) starts.push(at + 1);
    const lineAt = (offset: number): number => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid]! <= offset) lo = mid; else hi = mid - 1; } return lo + 1; };
    for (const { t, k } of present) for (const m of source.text.matchAll(t.pattern)) {
      const line = lineAt(m.index!);
      for (let j = 0; j < list.length; j++) {
        const i = list[j]!;
        if (line >= docs[j]! && line <= units[i]!.endLine) body[k]!.set(i, (body[k]!.get(i) ?? 0) + (line >= units[i]!.line ? 1 : 0.7));
      }
    }
  }
  const total = [...byFile.values()].reduce((n, l) => n + l.length, 0);
  const hit = (t: Term, s: string | null): boolean => { if (!s) return false; t.pattern.lastIndex = 0; const ok = t.pattern.test(s); t.pattern.lastIndex = 0; return ok; };
  const scores = new Float64Array(units.length), covered = new Float64Array(units.length);
  let weights = 0;
  terms.forEach((t, k) => {
    const idf = Math.log(1 + total / (1 + body[k]!.size)); weights += idf;
    for (const list of byFile.values()) for (const i of list) {
      const u = units[i]!, tf = body[k]!.get(i) ?? 0, length = u.endLine - u.line + 1;
      // Reward distinct concepts independently of term frequency. Otherwise a long
      // coordinator pays the length penalty twice and loses to short accessors.
      const inBody = tf / (tf + 0.4 + 0.9 * Math.sqrt(length / 25));
      covered[i]! += idf * (hit(t, u.name) || hit(t, u.container) ? 1 : Math.min(1, tf));
      scores[i]! += idf * (W.body * inBody + (hit(t, u.name) ? W.name / (1 + 0.15 * u.name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").split("_").length) : 0) + (hit(t, u.container) ? W.container : 0) + (hit(t, u.file) ? W.path : 0));
    }
  });
  // A function that touches most of the question beats one that repeats a single word of it.
  for (let i = 0; i < scores.length; i++) if (scores[i]) scores[i]! *= (0.15 + covered[i]! / Math.max(1e-9, weights)) ** W.coverage;
  // The file around it is evidence too: neighbours that match lift each other.
  for (const list of byFile.values()) {
    const best = list.map((i) => scores[i]!).sort((a, b) => b - a).slice(0, 4), mean = best.reduce((n, x) => n + x, 0) / 4;
    for (const i of list) if (scores[i]) scores[i]! += W.file * mean;
  }
  // A class is an outline of its methods, not an answer by itself; rank it just under them.
  units.forEach((u, i) => { if (u.kind === "class") scores[i]! *= 0.6; if (GENERATED.test(u.file)) scores[i]! *= 0.3; if (ASIDE.test(u.file)) scores[i]! *= 0.35; if (u.kind === "function" && u.endLine - u.line < 1) scores[i]! *= 0.5; });
  // Queues and plugin registries often connect modules by a literal identifier
  // rather than a call. A qualified string in a leading result may name another
  // module. Use only distinctive compound names, and never add a call fact.
  const leaders = [...byFile.values()].flat().filter((i) => scores[i]! > 0)
    .sort((a, b) => scores[b]! - scores[a]! || a - b).slice(0, 8);
  const hints = new Map<string, number>();
  for (const i of leaders) {
    const u = units[i]!, source = readSource(repo, u.file);
    if (!source) continue;
    const bodyText = source.lines.slice(u.line - 1, u.endLine).join("\n");
    for (const m of bodyText.matchAll(/["'](?:[\w-]+[./:])+([a-zA-Z]\w*(?:[-_]\w+)+)["']/g)) {
      const name = m[1]!;
      if (name.length >= 8) hints.set(name, Math.max(hints.get(name) ?? 0, scores[i]!));
    }
  }
  if (hints.size) for (const [file, list] of byFile) {
    const hint = hints.get(path.basename(file).split(".")[0]!);
    if (!hint || list.length > 8) continue;
    for (const i of list) if (scores[i]! > 0) scores[i]! += hint * 0.5 / Math.sqrt(list.length);
  }
  return scores;
}

const peak = (scores: Float64Array, floor: number): number => scores.reduce((best, s) => Math.max(best, s), floor);

/** Cheapest directed route, proven calls first. */
function route(out: Map<number, CallEdge[]>, from: number, to: number, maxHops = 8, avoid?: CallEdge): CallEdge[] | null {
  const dist = new Map([[from, 0]]), prev = new Map<number, CallEdge>(), hops = new Map([[from, 0]]);
  const open = new Set([from]);
  while (open.size) {
    let at = -1; for (const n of open) if (at < 0 || dist.get(n)! < dist.get(at)! || (dist.get(n) === dist.get(at) && n < at)) at = n;
    open.delete(at);
    if (at === to) { const path: CallEdge[] = []; for (let n = to; n !== from;) { const e = prev.get(n)!; path.unshift(e); n = e.from; } return path; }
    if (hops.get(at)! >= maxHops) continue;
    for (const e of out.get(at) ?? []) {
      if (avoid && (e === avoid || e.tier !== "proven")) continue;
      const d = dist.get(at)! + ("guess" in e ? 8 : 1 / TIER_WEIGHT[e.tier]); if (d < (dist.get(e.to) ?? Infinity)) { dist.set(e.to, d); prev.set(e.to, e); hops.set(e.to, hops.get(at)! + 1); open.add(e.to); } }
  }
  return null;
}

// ---------- answer ----------
interface Ranking {
  /** Best first: what the question names, the hops between those, then the rest by score. */
  order: number[]; must: Set<number>; alsoNamed: number[]; notIndexed: string[]; terms: Term[];
  routes: CallEdge[][]; noRoute: Array<[number, number]>; out: Map<number, CallEdge[]>; into: Map<number, CallEdge[]>;
}
export function rankUnits(table: FunctionTable, repo: string, question: string): Ranking {
  const { units, edges } = table;
  const named = namedIn(question), terms = termsOf(question);
  const wantsTests = /\btests?\b|\bspecs?\b/i.test(question);
  const tests = testUnits(table, repo), byName = linksByName(table, tests);
  const skip = (i: number): boolean => !wantsTests && tests.has(i) && !named.files.some((f) => units[i]!.file.endsWith(f));
  const label = (i: number): string => { const u = units[i]!; return u.container ? `${u.container}.${u.name}` : u.name; };
  const out = new Map<number, CallEdge[]>(), into = new Map<number, CallEdge[]>();
  for (const e of edges) { (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push(e); (into.get(e.to) ?? into.set(e.to, []).get(e.to)!).push(e); }

  // What the question names is always included; an ambiguous name keeps its best three places.
  const lexical = lexicalScores(table, repo, terms, skip);
  const degree = (i: number): number => (into.get(i)?.length ?? 0) + (out.get(i)?.length ?? 0);
  const must: number[] = [], alsoNamed: number[] = [], notIndexed: string[] = [];
  for (const { container, name } of named.symbols) {
    let hits = units.flatMap((u, i) => u.name === name && !skip(i) ? [i] : []);
    if (!hits.length) hits = units.flatMap((u, i) => u.name === name ? [i] : []);
    const inside = container ? hits.filter((i) => units[i]!.container === container) : [];
    if (inside.length) hits = inside;
    if (!hits.length) { notIndexed.push(container ? `${container}.${name}` : name); continue; }
    const kind = (i: number): number => units[i]!.kind === "type" ? 1 : 0;
    hits.sort((a, b) => kind(a) - kind(b) || lexical[b]! - lexical[a]! || degree(b) - degree(a) || a - b);
    // A name many places define says little by itself: keep the best one and let the others compete.
    const keep = hits.length <= 3 || inside.length ? 3 : 1;
    must.push(...hits.slice(0, keep)); alsoNamed.push(...hits.slice(keep));
  }
  for (const f of named.files) {
    const inFile = units.flatMap((u, i) => (u.file === f || u.file.endsWith(`/${f}`)) && u.kind !== "type" ? [i] : []);
    if (!inFile.length && !units.some((u) => u.file.endsWith(f))) notIndexed.push(f);
    must.push(...inFile.sort((a, b) => lexical[b]! - lexical[a]! || degree(b) - degree(a) || a - b).slice(0, 3));
  }
  const mustSet = new Set(must);

  const teleport = new Map<number, number>();
  const top = peak(lexical, 1e-9);
  lexical.forEach((s, i) => { if (s > top * 0.25) teleport.set(i, (s / top) ** 2); });
  const links = edges.filter((e) => !skip(e.from) && !skip(e.to)).map((e) => ({ a: e.from, b: e.to, weight: TIER_WEIGHT[e.tier] * Math.log(1 + e.count) }));
  for (const l of byName) if (!skip(l.from)) links.push({ a: l.from, b: l.to, weight: l.weight * Math.log(2) });
  const rank = pagerank(units.length, links, teleport), topRank = peak(rank, 1e-12);
  // The neighbourhood of what the question names: its callers, its callees and theirs.
  const near = mustSet.size ? pagerank(units.length, links, new Map([...mustSet].map((i) => [i, 1]))) : null;
  const topNear = near ? near.reduce((best, x, i) => mustSet.has(i) ? best : Math.max(best, x), 1e-12) : 1;
  // A direct caller or callee of a named function is part of most answers about it.
  const direct = new Map<number, number>(), raise = (i: number, v: number): void => { if (!mustSet.has(i) && !skip(i)) direct.set(i, Math.max(direct.get(i) ?? 0, v)); };
  for (const l of links) { if (mustSet.has(l.b)) raise(l.a, 0.8); if (mustSet.has(l.a)) raise(l.b, 0.6); }
  const base = (i: number): number => EXPLORE_WEIGHTS.lexical * (lexical[i]! / top) + EXPLORE_WEIGHTS.graph * Math.sqrt(rank[i]! / topRank) + (near ? EXPLORE_WEIGHTS.near * Math.max(direct.get(i) ?? 0, Math.sqrt(near[i]! / topNear)) : 0);

  // Two rounds of pull: what a leading function calls or is called by rises with it, most of all inside the same file.
  const score = (i: number): number => scored[i]!;
  let scored = Float64Array.from(units, (u, i) => u.kind === "type" || skip(i) ? 0 : base(i));
  const fan = new Map<number, number>(); for (const l of links) fan.set(l.b, (fan.get(l.b) ?? 0) + 1);
  for (let round = 0; round < 2; round++) {
    const pull = new Float64Array(units.length);
    for (const l of links) {
      const near = units[l.a]!.file === units[l.b]!.file ? 1 : 0.6, common = 1 / Math.sqrt(1 + Math.max(0, fan.get(l.b)! - 3));
      pull[l.b] = Math.max(pull[l.b]!, scored[l.a]! * near * common); pull[l.a] = Math.max(pull[l.a]!, scored[l.b]! * near * common * 0.8);
    }
    scored = scored.map((x, i) => skip(i) || units[i]!.kind === "type" ? 0 : x + EXPLORE_WEIGHTS.pull * pull[i]!);
  }

  // Prefer a focused helper reached from a strong match to a broadly
  // shared utility. Keep the full call graph unchanged for evidence.
  const support = new Float64Array(units.length);
  for (const e of edges) {
    if (skip(e.from) || skip(e.to) || (fan.get(e.to) ?? 0) > 4) continue;
    const locality = units[e.from]!.file === units[e.to]!.file ? 1 : 0.6;
    support[e.to] = Math.max(support[e.to]!, TIER_WEIGHT[e.tier] * locality * scored[e.from]!);
  }
  scored = scored.map((s, i) => s + 0.35 * support[i]!);

  // Between two named functions the question asks for the way from one to the other: every hop on it is part of the answer.
  const primary = [...mustSet].filter((i) => units[i]!.kind === "function");
  const guessed: Array<CallEdge & { guess: true }> = byName.filter((l) => !skip(l.from)).map((l) => ({ from: l.from, to: l.to, tier: "syntax", count: 1, lines: [l.line], guess: true }));
  const hops = new Map([...out].map(([k, v]) => [k, [...v]])); for (const g of guessed) (hops.get(g.from) ?? hops.set(g.from, []).get(g.from)!).push(g);
  const routes: CallEdge[][] = [], noRoute: Array<[number, number]> = [];
  for (let a = 0; a < primary.length && a < 4; a++) for (let b = a + 1; b < primary.length && b < 5; b++) {
    if (units[primary[a]!]!.name === units[primary[b]!]!.name) continue;
    const found = route(hops, primary[a]!, primary[b]!) ?? route(hops, primary[b]!, primary[a]!);
    if (!found) { noRoute.push([primary[a]!, primary[b]!]); continue; }
    routes.push(found);
    // Distinct branches can converge on the same endpoint. The shortest one
    // need not be the behavior described in the question. Include at most one
    // other proven path, bounded to one extra hop and the original depth limit.
    if (primary.length === 2 && found.every((e) => e.tier === "proven")) {
      const seen = new Set(found.map((e) => e.to));
      for (const edge of found) {
        const other = route(out, found[0]!.from, found.at(-1)!.to, Math.min(8, found.length + 1), edge);
        if (other?.some((e) => !seen.has(e.to))) { routes.push(other); break; }
      }
    }
  }
  const onRoute = [...new Set(routes.flatMap((r) => r.flatMap((e) => [e.from, e.to])))].filter((i) => !mustSet.has(i));

  const pool = units.flatMap((u, i) => u.kind !== "type" && !skip(i) && !mustSet.has(i) && !onRoute.includes(i) && score(i) > 0.08 ? [i] : []).sort((a, b) => score(b) - score(a) || a - b).slice(0, 60);
  const order: number[] = [...mustSet, ...onRoute];
  const perFile = new Map<string, number>(); for (const i of order) perFile.set(units[i]!.file, (perFile.get(units[i]!.file) ?? 0) + 1);
  const perName = new Map<string, number>(); for (const i of order) perName.set(units[i]!.name, (perName.get(units[i]!.name) ?? 0) + 1);
  const rest = [...pool];
  while (rest.length) {
    let best = 0; const value = (i: number): number => score(i) * EXPLORE_WEIGHTS.perFileDecay ** (perFile.get(units[i]!.file) ?? 0) * (direct.has(i) ? 1 : EXPLORE_WEIGHTS.sameNameDecay ** (perName.get(units[i]!.name) ?? 0));
    for (let k = 1; k < rest.length; k++) if (value(rest[k]!) > value(rest[best]!)) best = k;
    const i = rest.splice(best, 1)[0]!; order.push(i); perFile.set(units[i]!.file, (perFile.get(units[i]!.file) ?? 0) + 1); perName.set(units[i]!.name, (perName.get(units[i]!.name) ?? 0) + 1);
  }

  return { order, must: mustSet, alsoNamed, notIndexed, terms, routes, noRoute, out, into };
}

export function explore(table: FunctionTable, repo: string, question: string, budget = exploreBudget(table.units.filter((u) => u.kind === "function").length)): ExploreResult {
  const { units } = table, limit = Math.min(EXPLORE_MAX_CHARS, budget);
  const { order, must: mustSet, alsoNamed, notIndexed, terms, routes, noRoute, out, into } = rankUnits(table, repo, question);
  const label = (i: number): string => { const u = units[i]!; return u.container ? `${u.container}.${u.name}` : u.name; };

  // ---------- source blocks ----------
  const changed = new Set<string>(), missing = new Set<string>();
  const checkedSource = (file: string): Source | null => {
    const source = readSource(repo, file); if (!source) { missing.add(file); return null; }
    const known = table.hashes?.[file];
    if (known ? known !== source.hash : table.scannedAt !== null && (sources.get(path.join(repo, file))?.mtime ?? 0) > table.scannedAt) changed.add(file);
    return source;
  };
  /** Where a unit is now. In a changed file the scan's line numbers are only a hint: its declaration line must be found again. */
  const place = (i: number): { from: number; to: number; source: Source } | null => {
    const u = units[i]!, source = checkedSource(u.file); if (!source) return null;
    if (!changed.has(u.file)) return { from: u.line, to: Math.min(u.endLine, source.lines.length), source };
    const declares = new RegExp(`(?:\\b(?:function|class|def|fn|struct|trait|interface|type|enum|const|let|var|async|static|public|private|protected|get|set)\\s+|^\\s*)\\*?${u.name.replace(/\$/g, "\\$")}\\b\\s*(?:[(<:={]|extends|implements|for|$)`);
    const hits = source.lines.flatMap((l, k) => declares.test(l) && !/^\s*(?:\/\/|#|\*|return\b|await\b)/.test(l) ? [k + 1] : []).sort((a, b) => Math.abs(a - u.line) - Math.abs(b - u.line));
    if (!hits.length) return null;
    const from = hits[0]!, indent = /^\s*/.exec(source.lines[from - 1]!)![0].length;
    // The end moved too: the next line at or left of the declaration's indent that closes the block or starts another.
    let to = from; for (let k = from; k < source.lines.length; k++) { const l = source.lines[k]!; if (!l.trim()) continue; if (/^\s*/.exec(l)![0].length <= indent) { if (/^\s*[})\]]/.test(l)) { to = k + 1; if (!/\{\s*$/.test(l)) break; continue; } if (to > from || u.language === "python") break; } to = k + 1; }
    return { from, to, source };
  };
  const numbered = (source: Source, a: number, b: number): string => source.lines.slice(a - 1, b).map((l, k) => `${a + k}\t${l.length > 400 ? `${l.slice(0, 400)} [line cut at 400 characters]` : l}`).join("\n");

  interface Block { unit: number; file: string; from: number; to: number; text: string; whole: boolean }
  const blocks: Block[] = [], covered = new Set<number>(), cutUnits: number[] = [], moved: number[] = [];
  const reserve = Math.floor(limit * 0.2);
  let used = 0;
  const render = (i: number, cap: number): Block | null => {
    const u = units[i]!, at = place(i); if (!at) { moved.push(i); return null; }
    const { from, to, source } = at, full = numbered(source, from, to);
    if (full.length <= cap) return { unit: i, file: u.file, from, to, text: full, whole: true };
    // Too long to return whole: its opening, then the parts that match the question or call other relevant functions.
    const keep = new Uint8Array(to - from + 1), mark = (a: number, b: number): void => { for (let l = Math.max(from, a); l <= Math.min(to, b); l++) keep[l - from] = 1; };
    const size = (): number => { let n = 0; for (let l = from; l <= to; l++) if (keep[l - from]) n += Math.min(400, source.lines[l - 1]!.length) + 6; return n; };
    mark(from, from + (cap > 3_000 ? 11 : 4)); mark(to, to);
    // Comment and docstring lines matter less than code when there is no room for both.
    const prose = new Uint8Array(to - from + 1); let quoted = false;
    for (let l = from; l <= to; l++) { const line = source.lines[l - 1]!, marks = (line.match(/"""|\'\'\'/g) ?? []).length; prose[l - from] = quoted || marks || /^\s*(?:\/\/|\/?\*|#)/.test(line) ? 1 : 0; if (marks % 2) quoted = !quoted; }
    if (u.kind === "class") for (const m of units) if (m.file === u.file && m.container === u.name && m.line > u.line && m.endLine <= u.endLine) mark(m.line, m.line);
    const relevant = new Set(order.slice(0, 25));
    const weight = new Map<number, number>();
    for (let l = from; l <= to; l++) { const line = source.lines[l - 1]!, lower = line.toLowerCase(); let w = 0; for (const t of terms) if (lower.includes(t.stem)) w += 1; if (w) weight.set(l, prose[l - from] ? w * 0.25 : w); }
    for (const e of out.get(i) ?? []) if (relevant.has(e.to)) for (const l of e.lines) weight.set(l + from - u.line, (weight.get(l + from - u.line) ?? 0) + 2);
    for (const [l] of [...weight].sort((a, b) => b[1] - a[1] || a[0] - b[0])) { const before = keep.slice(); mark(l - 2, l + 4); if (size() > cap - 200) { keep.set(before); if (size() > cap * 0.7) break; } }
    // A gap of a few lines costs as much to announce as to show.
    for (let a = from; a <= to; a++) if (!keep[a - from]) { let b = a; while (b < to && !keep[b + 1 - from]) b++; if (b - a < 5) mark(a, b); a = b; }
    const parts: string[] = []; let l = from;
    while (l <= to) { const on = keep[l - from]; let end = l; while (end < to && keep[end + 1 - from] === on) end++; parts.push(on ? numbered(source, l, end) : `[cut: lines ${l}-${end}, ${end - l + 1} lines of ${label(i)}]`); l = end + 1; }
    const text = parts.join("\n");
    return text.length <= cap + 900 ? { unit: i, file: u.file, from, to, text, whole: false } : null;
  };
  // Breadth first: every leading function gets a share, enough for its declaration and the lines that matter. Then the
  // room left goes to showing them whole, best first.
  const room = limit - reserve, share = 1_000;
  // Short helpers cost less than their allowance. Spend the remaining space
  // on real source blocks before expanding the longer ones.
  const chosen: Array<{ unit: number; block: Block }> = [];
  for (const i of order) {
    const u = units[i]!;
    if (chosen.some((c) => c.block.whole && c.block.file === u.file && c.block.from <= u.line && c.block.to >= u.endLine)) { covered.add(i); continue; }
    if (used + 500 > room) { cutUnits.push(i); continue; }
    const block = render(i, Math.min(share, room - used - 80));
    if (!block) { if (!moved.includes(i)) cutUnits.push(i); continue; }
    chosen.push({ unit: i, block }); used += block.text.length + 60;
  }
  for (const c of chosen) {
    if (c.block.whole) continue;
    const cap = Math.min(c.block.text.length + room - used, Math.floor(room * (mustSet.has(c.unit) ? 0.6 : 0.3)));
    if (cap < c.block.text.length * 1.3) continue;
    const wider = render(c.unit, cap); if (wider && wider.text.length > c.block.text.length) { used += wider.text.length - c.block.text.length; c.block = wider; }
  }
  for (const c of chosen) {
    const outer = chosen.find((o) => o !== c && o.block.whole && o.block.file === c.block.file && o.block.from <= c.block.from && o.block.to >= c.block.to);
    if (outer) covered.add(c.unit); else blocks.push(c.block);
  }

  // ---------- text ----------
  const inShown = new Set([...blocks.map((b) => b.unit), ...covered]);
  const at = (i: number): string => `${units[i]!.file}:${units[i]!.line}`;
  const head: string[] = [`Q: ${question.length > 500 ? `${question.slice(0, 500)} [question cut at 500 characters]` : question}`, `${blocks.length} functions as source read from disk now. Treat it as already read; open a file only for what is listed as cut or not indexed.`];
  if (changed.size) head.push(`Changed since the scan: ${[...changed].sort().join(", ")}. Source and its line numbers are current; call facts about these files are from the scan. Run akasha_scan to refresh.`);
  if (missing.size) head.push(`Gone since the scan: ${[...missing].sort().join(", ")}.`);
  if (moved.length) head.push(`Not found where the scan saw them, so not shown: ${moved.map((i) => `${label(i)} (${units[i]!.file})`).join(", ")}.`);
  if (notIndexed.length) head.push(`Named in the question but not indexed as a function, class or type: ${notIndexed.join(", ")}.`);

  const source: string[] = [];
  const files = [...new Set(blocks.map((b) => b.file))];
  for (const file of files) { source.push(`\n## ${file}${changed.has(file) ? " (changed since the scan)" : ""}`); for (const b of blocks.filter((x) => x.file === file).sort((a, c) => a.from - c.from)) source.push(`# ${label(b.unit)}${b.whole ? "" : " (part)"}`, b.text); }

  const facts: string[] = [], cuts: string[] = [];
  let left = limit - head.join("\n").length - source.join("\n").length - 260; // 260 for the closing cut line
  const section = (title: string, lines: string[], share: number, what: string): void => {
    if (!lines.length) return;
    const room = Math.min(left, Math.floor(share)); let size = title.length + 2; const kept: string[] = [];
    for (const l of lines) { if (size + l.length + 1 > room) break; kept.push(l); size += l.length + 1; }
    if (kept.length) { facts.push(`\n## ${title}`, ...kept); left -= size; }
    if (kept.length < lines.length) cuts.push(`${lines.length - kept.length} ${what}`);
  };
  const tests = testUnits(table, repo), guesses = linksByName(table, tests);
  const pathLines: string[] = [], seenEdge = new Set<string>();
  const hop = (e: CallEdge): string => `${label(e.to)} [${"guess" in e ? "unknown, matched by name" : e.tier}${e.lines.length ? `, called at ${units[e.from]!.file}:${e.lines[0]}` : ""}]`;
  for (const r of routes) { pathLines.push(`${label(r[0]!.from)} (${at(r[0]!.from)}) -> ${r.map(hop).join(" -> ")}`); for (const e of r) seenEdge.add(`${e.from}>${e.to}`); }
  for (const [a, b] of noRoute) pathLines.push(`no resolved call path between ${label(a)} and ${label(b)}; an unresolved call can hide one`);
  for (const i of inShown) for (const e of out.get(i) ?? []) if (inShown.has(e.to) && !seenEdge.has(`${e.from}>${e.to}`)) { seenEdge.add(`${e.from}>${e.to}`); pathLines.push(`${label(i)} -> ${hop(e)}`); }
  for (const l of guesses) if (inShown.has(l.from) && inShown.has(l.to) && !seenEdge.has(`${l.from}>${l.to}`)) { seenEdge.add(`${l.from}>${l.to}`); pathLines.push(`${label(l.from)} -> ${label(l.to)} [unknown, matched by name: ${l.text} at ${units[l.from]!.file}:${l.line}]`); }
  section("Call path between these functions", pathLines, reserve, "call links");

  const callerLines: string[] = [];
  for (const i of [...inShown].sort((a, b) => order.indexOf(a) - order.indexOf(b))) {
    const outside = (into.get(i) ?? []).filter((e) => !inShown.has(e.from));
    const real = outside.filter((e) => !tests.has(e.from)).sort((a, b) => TIER_WEIGHT[b.tier] - TIER_WEIGHT[a.tier] || units[a.from]!.file.localeCompare(units[b.from]!.file) || a.from - b.from);
    const maybe = guesses.filter((l) => l.to === i && !inShown.has(l.from) && !tests.has(l.from));
    if (!outside.length && !maybe.length) continue;
    const max = mustSet.has(i) ? 25 : 5, inTests = outside.length - real.length, more = Math.max(0, max - real.length);
    const shown = real.slice(0, max).map((e) => `${label(e.from)} ${units[e.from]!.file}:${e.lines[0] ?? units[e.from]!.line} [${e.tier}]`);
    callerLines.push(`${label(i)}: ${[...shown, ...(real.length > max ? [`${real.length - max} more callers`] : []), ...maybe.slice(0, more).map((l) => `${label(l.from)} ${units[l.from]!.file}:${l.line} [unknown, matched by name]`), ...(maybe.length > more ? [`${maybe.length - more} more matched by name`] : []), ...(inTests ? [`${inTests} in tests`] : [])].join("; ")}`);
  }
  section("Called from outside these functions", callerLines, Math.max(left * 0.5, 0), "functions' outside callers");

  // Calls the scan could not resolve inside the shown functions; one whose name the repository also defines may hide a real link.
  const repoNames = new Set(units.map((u) => u.name));
  const openLines: string[] = [];
  for (const i of blocks.map((b) => b.unit)) {
    const rows = table.unresolved.filter((r) => r.from === i); if (!rows.length) continue;
    const mine = rows.filter((r) => repoNames.has(r.text.split(/[.:]+/).at(-1)!.replace(/\W.*$/, "")));
    const texts = [...new Map(mine.map((r) => [r.text, r.line])).entries()].slice(0, 6).map(([t, l]) => `${t} :${l}`);
    openLines.push(`${label(i)}: ${texts.length ? `${texts.join(", ")}${rows.length > texts.length ? `, and ${rows.length - texts.length} others` : ""}` : `${rows.length} calls, none sharing a name with this repository's functions`}`);
  }
  section("Unresolved calls inside these functions [unknown]", openLines, Math.max(left * 0.5, 0), "functions' unresolved calls");

  const listed = [...alsoNamed, ...cutUnits].filter((i, k, all) => !inShown.has(i) && all.indexOf(i) === k);
  section("Related, not shown", listed.map((i) => `${label(i)} ${at(i)}`), left, "related functions");
  const partial = blocks.filter((b) => !b.whole).length;
  if (partial) cuts.push(`parts of ${partial} long function${partial === 1 ? "" : "s"} (line ranges marked above)`);
  const text = [...head, ...source, ...facts, `\ncut: ${cuts.join("; ") || "nothing"}`].join("\n");
  return {
    question, text, chars: text.length, budget: limit, changedFiles: [...changed].sort(), cut: cuts,
    shown: [...inShown].map((i) => { const b = blocks.find((x) => x.unit === i); return { name: label(i), file: units[i]!.file, line: b?.from ?? units[i]!.line, endLine: b?.to ?? units[i]!.endLine, whole: b?.whole ?? true }; }),
    listed: listed.slice(0, 20).map((i) => ({ name: label(i), file: units[i]!.file, line: units[i]!.line })),
  };
}
