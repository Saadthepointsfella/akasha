#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { loadPrograms, loadTypeScript, slash } from "./typescript_programs_v0.mjs";

function unchangedOffsets(before, after) {
  const n = before.length, m = after.length, trace = [];
  const v = new Map([[1, 0]]);
  const down = (row, k, d) => k === -d || (k !== d && row.get(k - 1) < row.get(k + 1));
  search: for (let d = 0; d <= n + m; d++) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      let x = down(v, k, d) ? v.get(k + 1) : v.get(k - 1) + 1;
      let y = x - k;
      while (x < n && y < m && before[x] === after[y]) { x++; y++; }
      v.set(k, x);
      if (x >= n && y >= m) break search;
    }
  }
  const map = new Int32Array(m).fill(-1);
  let x = n, y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const k = x - y, previous = down(trace[d], k, d) ? k + 1 : k - 1;
    const px = trace[d].get(previous), py = px - previous;
    while (x > px && y > py) map[--y] = --x;
    x = px; y = py;
  }
  return map;
}

const repo = path.resolve(process.argv[process.argv.indexOf("--repo") + 1]);
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const { ts } = loadTypeScript(repo);
const files = input.files.map((file) => path.resolve(repo, file));
const texts = Object.fromEntries(files.filter((file) => fs.existsSync(file)).map((file) => [slash(path.relative(repo, file)), fs.readFileSync(file, "utf8")]));
const offsets = new Map();
function position(rel, start) {
  const before = input.baseline?.texts?.[rel];
  if (before === undefined || before === texts[rel]) return start;
  if (!offsets.has(rel)) offsets.set(rel, unchangedOffsets(before, texts[rel]));
  const old = offsets.get(rel)[start];
  return old >= 0 ? old : "edited";
}
const counts = {};
for (const row of loadPrograms(ts, repo)) {
  for (const diagnostic of ts.getPreEmitDiagnostics(row.program)) {
    const rel = diagnostic.file ? slash(path.relative(repo, diagnostic.file.fileName)) : "";
    const at = diagnostic.file ? position(rel, diagnostic.start) : "";
    const key = [row.config ?? "(inferred)", rel, `TS${diagnostic.code}`, at, ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")].join("|");
    counts[key] = (counts[key] ?? 0) + 1;
  }
}
if (!input.baseline) {
  process.stdout.write(JSON.stringify({ diagnostics: counts, texts }));
  process.exit(0);
}
const grown = Object.keys(counts).filter((key) => counts[key] > (input.baseline.diagnostics[key] ?? 0));
process.stdout.write(JSON.stringify(grown));
process.exit(grown.length ? 1 : 0);
