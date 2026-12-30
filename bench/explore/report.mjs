#!/usr/bin/env node
// Per question: the median of A against the median of B. Main number: the median change over questions, with a 95%
// bootstrap interval over questions.   node bench/explore/report.mjs --out <run dir> [--splits heldout]
import fs from "node:fs";
import path from "node:path";

const flag = (name, fallback) => { const i = process.argv.indexOf(name); if (i >= 0) return process.argv[i + 1]; if (fallback === undefined) throw new Error(`${name} required`); return fallback; };
const out = path.resolve(flag("--out")), read = (f) => fs.readFileSync(path.join(out, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const splits = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "repos.json"), "utf8")), wanted = flag("--splits", "tuning").split(",").flatMap((s) => splits[s]);
const grades = new Map(read("grades.ndjson").map((g) => [g.key, g])), all = read("runs.ndjson").filter((r) => wanted.includes(r.repo)), runs = all.filter((r) => r.valid);
const median = (xs) => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length ? s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 : null; };
const METRICS = { tokens: (r) => r.tokens.total, costUsd: (r) => r.costUsd ?? 0, toolCalls: (r) => r.toolCalls, filesOpened: (r) => r.filesOpened, seconds: (r) => r.seconds };
let seed = 20261228; const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
const interval = (xs) => { const m = Array.from({ length: 10_000 }, () => median(xs.map(() => xs[Math.floor(random() * xs.length)]))).sort((a, b) => a - b); return [m[249], m[9749]]; };
const round = (n) => n === null ? null : Math.round(n * 1000) / 1000;
const ids = [...new Set(runs.map((r) => r.id))].sort();
const perQuestion = ids.map((id) => {
  const of = (arm) => runs.filter((r) => r.id === id && r.arm === arm), row = { id, repo: of("A")[0]?.repo ?? of("B")[0]?.repo };
  for (const [name, get] of Object.entries(METRICS)) { const a = median(of("A").map(get)), b = median(of("B").map(get)); row[name] = { a, b, change: a ? round((b - a) / a) : a === b ? 0 : null }; }
  for (const arm of ["A", "B"]) row[`correct${arm}`] = `${of(arm).filter((r) => grades.get(r.key)?.correct).length}/${of(arm).length}`;
  return row;
});
const change = (rows, m) => { const xs = rows.map((r) => r[m].change).filter((x) => x !== null); return { median: round(median(xs)), interval95: interval(xs).map(round), questions: xs.length }; };
const correct = (arm, rs = runs) => { const of = rs.filter((r) => r.arm === arm); return { right: of.filter((r) => grades.get(r.key)?.correct).length, of: of.length }; };
const b = runs.filter((r) => r.arm === "B");
const report = {
  runs: runs.length, invalid: all.length - runs.length, ungraded: runs.filter((r) => !grades.has(r.key)).length, noAnswer: runs.filter((r) => !r.answer).map((r) => r.key),
  correct: { A: correct("A"), B: correct("B") }, change: Object.fromEntries(Object.keys(METRICS).map((m) => [m, change(perQuestion, m)])),
  medians: Object.fromEntries(Object.entries(METRICS).map(([m, get]) => [m, { A: median(runs.filter((r) => r.arm === "A").map(get)), B: median(b.map(get)) }])),
  exploreUse: { runs: b.length, usedExplore: b.filter((r) => r.exploreCalls > 0).length, openedAfterExplore: b.filter((r) => r.openedAfterExplore).length },
  costPerRunUsd: { A: round(runs.filter((r) => r.arm === "A").reduce((n, r) => n + (r.costUsd ?? 0), 0) / Math.max(1, runs.length - b.length)), B: round(b.reduce((n, r) => n + (r.costUsd ?? 0), 0) / Math.max(1, b.length)) },
  byRepo: Object.fromEntries([...new Set(runs.map((r) => r.repo))].map((repo) => { const qs = perQuestion.filter((q) => q.repo === repo), rs = runs.filter((r) => r.repo === repo); return [repo, { tokens: round(median(qs.map((q) => q.tokens.change))), toolCalls: round(median(qs.map((q) => q.toolCalls.change))), costUsd: round(median(qs.map((q) => q.costUsd.change))), correct: { A: correct("A", rs), B: correct("B", rs) } }]; })),
  perQuestion,
};
fs.writeFileSync(path.join(out, "report.json"), `${JSON.stringify(report, null, 1)}\n`);
console.log(JSON.stringify({ ...report, perQuestion: undefined }, null, 1));
for (const q of perQuestion) console.log(`${q.id}: tokens ${q.tokens.a} -> ${q.tokens.b} (${q.tokens.change}), calls ${q.toolCalls.a} -> ${q.toolCalls.b}, files ${q.filesOpened.a} -> ${q.filesOpened.b}, right A ${q.correctA} B ${q.correctB}`);
