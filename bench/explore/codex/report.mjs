#!/usr/bin/env node
// Percentile bootstrap on the paired question changes. No rounded inputs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { arg, design, here, json, rows } from "./codex.mjs";

const metrics = {
  tokens: r => r.tokens.total, input: r => r.tokens.input, cachedInput: r => r.tokens.cachedInput, output: r => r.tokens.output,
  toolCalls: r => r.toolCalls, filesOpened: r => r.filesOpened, seconds: r => r.seconds
};
export function median(xs) {
  if (!xs.length || !xs.every(Number.isFinite)) return null;
  const a = [...xs].sort((x,y) => x-y), i = a.length >> 1;
  return a.length%2 ? a[i] : (a[i-1]+a[i])/2;
}
export function interval(xs) {
  if (!xs.length || !xs.every(Number.isFinite)) return null;
  let seed = 20261228;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2**32; };
  const values = Array.from({ length: 10000 }, () => median(xs.map(() => xs[Math.floor(random() * xs.length)]))).sort((a,b) => a-b);
  return [values[249], values[9749]];
}
const compare = (a,b) => ({ a, b, change: a === null || b === null ? null : a > 0 ? (b-a)/a : b === 0 ? 0 : null });
const both = fn => ({ A: fn("A"), B: fn("B") });
export function summarize(runs, grades) {
  const ids = [...new Set(runs.map(r => r.id))].sort();
  const arm = (data, name) => data.filter(r => r.arm === name);
  const right = data => data.filter(r => r.valid && r.status === "ok" && grades.get(r.key)?.correct === true).length;
  const correct = data => both(k => { const a = arm(data,k); return { right: right(a), of: a.length }; });
  const medians = data => Object.fromEntries(Object.entries(metrics).map(([name,get]) =>
    [name, compare(...["A","B"].map(k => median(arm(data,k).map(get))))]));
  const perQuestion = ids.map(id => {
    const group = runs.filter(r => r.id === id);
    return { id, repo: group[0].repo, correct: correct(group), ...medians(group) };
  });
  function aggregate(qs, rs) {
    const b = arm(rs,"B");
    const change = Object.fromEntries(Object.keys(metrics).map(name => {
      const xs = qs.map(q => q[name].change);
      return [name, { questions: xs.length, missing: xs.filter(x => x === null).length, median: median(xs), interval95: interval(xs),
        lowerA: xs.filter(x => x > 0).length, lowerB: xs.filter(x => x < 0).length, tied: xs.filter(x => x === 0).length }];
    }));
    return {
      runs: rs.length, correct: correct(rs), medians: medians(rs), change,
      failures: rs.filter(r => r.status !== "ok").map(r => r.key),
      invalid: rs.filter(r => !r.valid).map(r => r.key),
      use: { bRuns: b.length, usedAkasha: b.filter(r => r.akashaCalls > 0).length,
        usedExplore: b.filter(r => r.exploreCalls > 0).length, calls: b.reduce((s,r) => s+r.akashaCalls,0),
        errors: b.reduce((s,r) => s+r.akashaErrors,0), shellAfterExplore: b.filter(r => r.shellAfterExplore).length }
    };
  }
  return { ...aggregate(perQuestion, runs),
    byRepo: Object.fromEntries([...new Set(perQuestion.map(q => q.repo))].sort().map(repo =>
      [repo, aggregate(perQuestion.filter(q => q.repo===repo), runs.filter(r => r.repo===repo))])),
    perQuestion
  };
}
export function gate(phase, stats) {
  const right = stats.correct.B.right >= stats.correct.A.right;
  const comparable = !stats.invalid.length && stats.correct.B.of === stats.correct.A.of && stats.medians.tokens.change !== null;
  if (phase === "pilot") return { passed: comparable && right && stats.medians.tokens.b < stats.medians.tokens.a };
  const down = name => stats.change[name].median < 0 && stats.change[name].interval95?.[1] < 0;
  if (!comparable || !right || !down("toolCalls") || stats.change.tokens.missing) return { claimCase: 3 };
  return { claimCase: down("tokens") ? 1 : 2 };
}
export function report(phase, runs, grades, pin) {
  const expected = design(phase), raw = new Map(runs.map(r => [r.key,r]));
  const byKey = new Map(grades.map(g => [g.key,g]));
  if (raw.size !== expected.length || byKey.size !== expected.length || runs.length !== raw.size || grades.length !== byKey.size) throw new Error("missing or duplicate rows");
  for (const job of expected) {
    const r = raw.get(job.key), g = byKey.get(job.key);
    if (!r || !g || typeof g.correct !== "boolean" || ["repo","run","id","arm"].some(k => r[k] !== job[k])) throw new Error("plan mismatch " + job.key);
    if (r.model !== pin.model || r.cli !== pin.cli || r.effort !== pin.effort) throw new Error("pin mismatch");
    if ((r.arm === "A" && r.akashaCalls) || r.forbidden) throw new Error("unexpected tool");
    if (r.tokens.total != null && (r.tokens.total !== r.tokens.input + r.tokens.output || r.tokens.cachedInput > r.tokens.input)) throw new Error("inconsistent usage");
    if ((!r.valid || r.status !== "ok") && g.correct) throw new Error("failed run graded correct");
  }
  const sorted = expected.map(j => raw.get(j.key));
  const names = json(path.join(here, "repos.json"));
  const group = key => sorted.filter(r => names[key].includes(r.repo));
  const main = summarize(group(phase === "pilot" ? "tuning" : "heldout"), byKey);
  return { phase, pin, ...gate(phase, main), main, ...(phase === "full" ? { small: summarize(group("small"),byKey) } : {}) };
}
if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const out = path.resolve(arg("out")), phase = arg("phase");
  const result = report(phase, rows(path.join(out, "runs.ndjson")), rows(path.join(out, "grades.ndjson")), json(path.join(out, "pin.json")));
  const file = path.join(out, "report.json");
  if (process.argv.includes("--check") || fs.existsSync(file)) assert.deepStrictEqual(json(file), result);
  else fs.writeFileSync(file, JSON.stringify(result, null, 1) + "\n", { flag: "wx" });
  const { main, small, ...header } = result;
  console.log(JSON.stringify({ ...header, medians: main.medians, correct: main.correct, use: main.use,
    failures: main.failures, invalid: main.invalid, tokens: main.change.tokens, calls: main.change.toolCalls, small: small?.correct }, null, 1));
}
