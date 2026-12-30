#!/usr/bin/env node
// Dead-code gate: every piece of lab code (scripts, benches, UI tests, doc tools) must be run by something a reader can
// see, so nothing can sit in the tree unrun:
//   DEAD_LAB_CODE              a script or test that no CI workflow, build step, shipped bundle, documented command,
//                              or document runs or names, and that nothing kept imports or spawns
//   NPM_SCRIPT_TARGET_MISSING  an npm script that points at a file that does not exist
//   ORPHAN_FIXTURE             a fixture folder that no kept code, workflow or document mentions
//   DOC_NPM_SCRIPT_MISSING     a document tells the reader to run an npm script that does not exist
//   node scripts/dead-code-gate-v1.mjs [--list]
// "Documented command" means a `pnpm <script>` / `npm run <script>` written in a Markdown page, or a file path a page names.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8", maxBuffer: 1 << 28 }).trim().split("\n");
const trackedSet = new Set(tracked);
const read = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };
const CODE = /\.(ts|mts|mjs|cjs|js|py|sh)$/;
const isLab = (f) => CODE.test(f) && !f.includes("/fixtures/") && (
  f.startsWith("scripts/") || f.startsWith("bench/") || f.startsWith("docs/understanding/tools/") ||
  f.startsWith("dev/mosaic-v1/tests/") || (/^dev\/mosaic-v1\/[^/]+\.(mjs|ts)$/.test(f) && f !== "dev/mosaic-v1/build.mjs") ||
  /^packages\/[^/]+\/tests?\//.test(f) || /^packages\/.+\.(test|spec)\.[mc]?[jt]s$/.test(f));
const pkg = JSON.parse(read("package.json"));
const why = new Map();
const keep = (f, reason) => { if (trackedSet.has(f) && !why.has(f)) { why.set(f, reason); return true; } return false; };
const pathTokens = (text) => [...text.matchAll(/(?:^|[\s"'`(=\[,])((?:\.\/)?(?:scripts|bench|dev|docs\/understanding\/tools|packages)\/[A-Za-z0-9_./${}-]+\.(?:ts|mts|mjs|cjs|js|py|sh))/g)].map((m) => m[1].replace(/^\.\//, ""));
const npmRe = /(?:pnpm|npm)(?:\s+run)?\s+([a-z][A-Za-z0-9:._-]+)/g;
const npmTargets = (name, seen = new Set()) => {
  if (seen.has(name) || !pkg.scripts?.[name]) return []; seen.add(name);
  const files = pathTokens(" " + pkg.scripts[name]);
  for (const m of pkg.scripts[name].matchAll(npmRe)) files.push(...npmTargets(m[1], seen));
  return files;
};
const problems = [];

// Roots: CI workflows, build/lifecycle steps, documents, and the shipped bundle.
const workflows = tracked.filter((f) => f.startsWith(".github/workflows/"));
for (const w of workflows) { const t = read(w); for (const f of pathTokens(t)) keep(f, `ci ${w}`); for (const m of t.matchAll(npmRe)) for (const f of npmTargets(m[1])) keep(f, `ci npm ${m[1]}`); }
keep("scripts/ci_local_v1.py", "local runner of the release workflow");
keep("docs/understanding/tools/reachability.mjs", "used by this gate");
for (const k of ["prepack", "prepare", "build", "postinstall"]) for (const f of npmTargets(k)) keep(f, `lifecycle ${k}`);
const docs = tracked.filter((f) => f.endsWith(".md") && !/^(fixtures|test-fixtures)\/|\/fixtures\//.test(f));
const docText = docs.map(read).join("\n");
for (const d of docs) {
  const t = read(d);
  for (const f of pathTokens(t)) keep(f, `named in ${d}`);
  for (const m of t.matchAll(/`([A-Za-z0-9_.-]+\.(?:ts|mjs|cjs|js|py))(?::[0-9,-]+)?`/g)) for (const f of tracked) if (path.basename(f) === m[1] && isLab(f)) keep(f, `named in ${d}`);
  for (const m of t.matchAll(npmRe)) for (const f of npmTargets(m[1])) keep(f, `documented npm ${m[1]} in ${d}`);
}
const reachOut = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "akasha-dead-code-")), "reach.json");
const reachRun = spawnSync(process.execPath, ["docs/understanding/tools/reachability.mjs", "--out", reachOut], { encoding: "utf8", maxBuffer: 1 << 26 });
if (reachRun.status !== 0) { console.error(`DEAD_CODE_GATE_REACHABILITY_FAILED: ${reachRun.stderr}`); process.exit(2); }
for (const r of JSON.parse(read(reachOut)).files) if (["REACHABLE_FROM_BUNDLE", "BUILD_OR_RELEASE"].includes(r.class)) keep(r.file, `shipped (${r.class})`);
fs.rmSync(path.dirname(reachOut), { recursive: true, force: true });

// Closure: whatever kept code imports, spawns or names.
const byBase = new Map();
for (const f of tracked) if (CODE.test(f)) byBase.set(path.basename(f), (byBase.get(path.basename(f)) || []).concat(f));
for (let changed = true; changed;) {
  changed = false;
  for (const f of [...why.keys()]) {
    if (!CODE.test(f)) continue;
    const t = read(f);
    for (const m of t.matchAll(/(?:from|import|require)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(f), m[1]));
      for (const c of [base, `${base}.ts`, `${base}.mjs`, `${base}.js`, `${base}.cjs`, base.replace(/\.js$/, ".ts"), `${base}/index.ts`]) if (keep(c, `imported by ${f}`)) changed = true;
    }
    // Python: `from name import ...` / `import name` of a module beside the file (scripts run with their own folder on sys.path).
    if (f.endsWith(".py")) for (const m of t.matchAll(/^\s*(?:from\s+([A-Za-z_][A-Za-z0-9_]*)\s+import|import\s+([A-Za-z_][A-Za-z0-9_]*))/gm)) {
      if (keep(path.posix.join(path.posix.dirname(f), `${m[1] || m[2]}.py`), `imported by ${f}`)) changed = true;
    }
    for (const g of pathTokens(t)) if (keep(g, `named by ${f}`)) changed = true;
    for (const m of t.matchAll(/["'`]([A-Za-z0-9_.-]+\.(?:ts|mjs|cjs|js|py|sh))["'`]/g)) { const hits = byBase.get(m[1]) || []; if (hits.length === 1 && keep(hits[0], `spawned by ${f}`)) changed = true; }
  }
}
for (const f of tracked.filter(isLab)) if (!why.has(f)) problems.push({ code: "DEAD_LAB_CODE", at: f });

for (const [name, command] of Object.entries(pkg.scripts ?? {}))
  for (const m of command.matchAll(/(?:^|\s)((?:scripts|dev|packages|bench|docs)\/[^\s"'&|;]+\.(?:ts|mts|mjs|cjs|js|py))/g))
    if (!fs.existsSync(m[1])) problems.push({ code: "NPM_SCRIPT_TARGET_MISSING", at: `package.json scripts.${name}`, value: m[1] });

// A document may not tell a reader to run an npm script that does not exist.
const PM_VERBS = new Set(["install", "add", "dlx", "exec", "i", "pack", "publish", "test", "ci", "init", "view", "link", "run", "remove", "update", "build"]);
for (const d of docs) for (const m of read(d).matchAll(/`[^`\n]*?(?:pnpm|npm run)\s+([a-z][A-Za-z0-9:._-]*[A-Za-z0-9])[^`\n]*`|^\s*(?:pnpm|npm run)\s+([a-z][A-Za-z0-9:._-]*[A-Za-z0-9])/gm)) {
  const name = m[1] || m[2];
  if (!PM_VERBS.has(name) && !pkg.scripts?.[name]) problems.push({ code: "DOC_NPM_SCRIPT_MISSING", at: d, value: name });
}

// Fixture folders: each must be mentioned by kept code, a workflow or a document.
// Data files outside fixture folders count too: a bench's case list (bench/verified-rate/adversaries/cases.json) names
// the fixtures it runs.
const dataFiles = tracked.filter((f) => /\.(json|ya?ml|toml)$/.test(f) && !/(^|\/)(fixtures|test-fixtures)\//.test(f) && f !== "pnpm-lock.yaml");
const keptText = [...why.keys()].filter((f) => CODE.test(f)).map(read).join("\n") + workflows.map(read).join("\n") + docText + dataFiles.map(read).join("\n");
const fixtureDirs = new Set();
for (const f of tracked) {
  const m = f.match(/^(.*?(?:^|\/)(?:fixtures|test-fixtures)\/[^/]+)\//);
  if (m && !/^(fixtures|test-fixtures)\/[^/]+$/.test(m[1]) || f.match(/^(?:fixtures|test-fixtures)\/[^/]+\//)) fixtureDirs.add((m ? m[1] : f.split("/").slice(0, 2).join("/")));
}
for (const dir of fixtureDirs) {
  const name = path.posix.basename(dir);
  if (!keptText.includes(name)) problems.push({ code: "ORPHAN_FIXTURE", at: dir });
}

const list = process.argv.includes("--list");
for (const p of list ? problems : problems.slice(0, 50)) (list ? console.log : console.error)(`${p.code} ${p.at}${p.value ? ` ${p.value}` : ""}`);
const byCode = {}; for (const p of problems) byCode[p.code] = (byCode[p.code] || 0) + 1;
console.log(JSON.stringify({ labFiles: tracked.filter(isLab).length, kept: [...why.keys()].filter(isLab).length, fixtureDirs: fixtureDirs.size, problems: problems.length, byCode, verdict: problems.length ? "DEAD_CODE_FOUND" : "NO_DEAD_CODE" }));
process.exit(problems.length ? 1 : 0);
