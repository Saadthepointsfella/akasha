#!/usr/bin/env node
// Static reachability over scripts/ for the shipped akasha-cli package.
//   node docs/understanding/tools/reachability.mjs [repoRoot] [--out file.json]
// No dependencies. Deterministic output (sorted). Safe to rerun.
//
// Entries:
//   bundle   = ENTRIES / ASSETS / CORE4_ASSETS parsed out of scripts/build-akasha-cli-bundles-v0.mjs
//   npm      = file paths named in package.json "scripts" commands
//   ci       = file paths named in .github/workflows/*.yml "run:" lines
// Edges (from JS/TS files): import/export-from, side-effect import, import("lit"), require("lit"),
//   @akasha/* workspace imports (via packages/*/package.json main), and path literals:
//   any string literal naming an existing repo file ("scripts/x.ts") or the basename of an existing
//   scripts/ file ("x.ts", as passed to pkgRuntime.bundleFor / assetFor). Python files: sibling
//   `import x` / `from x import` / `from .x import` resolving to an existing .py next to the importer.
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
const ROOT = path.resolve(args.find((a, i) => !a.startsWith("--") && (outIdx < 0 || i !== outIdx + 1)) ?? process.cwd());
const rel = (p) => path.relative(ROOT, p).replaceAll("\\", "/");
const abs = (r) => path.join(ROOT, r);
const exists = (r) => { try { return fs.statSync(abs(r)).isFile(); } catch { return false; } };
const read = (r) => { try { return fs.readFileSync(abs(r), "utf8"); } catch { return ""; } };

function walk(dirRel) {
  const out = [];
  const stack = [dirRel];
  while (stack.length) {
    const d = stack.pop();
    for (const e of fs.readdirSync(abs(d), { withFileTypes: true })) {
      const r = d + "/" + e.name;
      if (e.isDirectory()) { if (e.name !== "node_modules" && e.name !== "__pycache__") stack.push(r); }
      else out.push(r);
    }
  }
  return out.sort();
}

const SCRIPT_FILES = walk("scripts");
const basenameIndex = new Map(); // basename -> [rel]
for (const f of SCRIPT_FILES) {
  const b = path.posix.basename(f);
  basenameIndex.set(b, [...(basenameIndex.get(b) ?? []), f]);
}

// ---- workspace packages ---------------------------------------------------
const workspace = new Map(); // name -> { dir, main }
for (const base of ["packages", "apps"]) {
  if (!fs.existsSync(abs(base))) continue;
  for (const d of fs.readdirSync(abs(base))) {
    const pj = `${base}/${d}/package.json`;
    if (!exists(pj)) continue;
    const j = JSON.parse(read(pj));
    const main = typeof j.exports?.["."] === "string" ? j.exports["."] : j.main ?? "./src/index.ts";
    workspace.set(j.name, { dir: `${base}/${d}`, main: path.posix.normalize(`${base}/${d}/${main}`) });
  }
}

// ---- resolution -----------------------------------------------------------
const JS_EXT = [".ts", ".tsx", ".mts", ".cts", ".mjs", ".cjs", ".js", ".json"];
function resolveFile(candidate) {
  const c = path.posix.normalize(candidate);
  if (exists(c)) return c;
  for (const e of JS_EXT) if (exists(c + e)) return c + e;
  // TS NodeNext convention: import "./x.js" resolves to ./x.ts
  const m = c.match(/^(.*)\.(m|c)?js$/);
  if (m) for (const e of [".ts", ".tsx", ".mts", ".cts"]) if (exists(m[1] + e)) return m[1] + e;
  for (const e of JS_EXT) if (exists(c + "/index" + e)) return c + "/index" + e;
  return null;
}
const unresolved = []; // { from, spec, kind }
function resolveSpec(fromRel, spec, kind) {
  if (spec.startsWith("node:")) return null;
  if (spec.startsWith(".")) {
    const r = resolveFile(path.posix.join(path.posix.dirname(fromRel), spec));
    if (!r) unresolved.push({ from: fromRel, spec, kind });
    return r;
  }
  for (const [name, w] of workspace) {
    if (spec === name) return resolveFile(w.main) ?? (unresolved.push({ from: fromRel, spec, kind }), null);
    if (spec.startsWith(name + "/")) return resolveFile(w.dir + "/" + spec.slice(name.length + 1));
  }
  return null; // npm dependency or builtin: external
}

// ---- edge extraction --------------------------------------------------------
const IMPORT_FROM = /^[ \t]*(?:import|export)\b[^;'"`]*?\bfrom\s*(['"])([^'"\n]+)\1/gm;
const SIDE_EFFECT = /^[ \t]*import\s*(['"])([^'"\n]+)\1/gm;
const DYN = /\b(?:import|require)\s*\(\s*(['"`])([^'"`\n$]+)\1\s*\)/g;
const LITERAL = /(['"`])([A-Za-z0-9_@./-]+\.(?:ts|tsx|mts|mjs|cjs|js|py|json|md))\1/g;
const PATH_IN_TEMPLATE = /(?:^|[\s"'`(=,])((?:\.\/)?(?:scripts|packages|apps|dev|prompts|schemas|adapters)\/[A-Za-z0-9_./-]+\.(?:ts|tsx|mts|mjs|cjs|js|py|json|md))/g;
const JS_LIKE = /\.(ts|tsx|mts|cts|mjs|cjs|js)$/;

function literalTarget(s) {
  const clean = s.replace(/^\.\//, "");
  if (clean.includes("/")) return exists(clean) ? clean : null;
  const hits = basenameIndex.get(clean);
  return hits && hits.length === 1 ? hits[0] : null; // ambiguous basenames are skipped (blind spot)
}

function edgesOf(fileRel) {
  const out = [];
  const text = read(fileRel);
  if (!text || text.includes("\u0000")) return out;
  // Never traverse build outputs or installed deps: dist/*.cjs is the product of this graph, not a source of it.
  const add = (to, kind) => { if (to && to !== fileRel && !/^(dist|node_modules)\//.test(to)) out.push({ to, kind }); };
  if (JS_LIKE.test(fileRel)) {
    for (const re of [IMPORT_FROM, SIDE_EFFECT]) for (const m of text.matchAll(re)) add(resolveSpec(fileRel, m[2], "import"), "import");
    for (const m of text.matchAll(DYN)) add(resolveSpec(fileRel, m[2], "dynamic"), "dynamic");
    for (const m of text.matchAll(LITERAL)) if (!m[2].startsWith(".") || m[2].startsWith("./")) add(literalTarget(m[2]), "path-literal");
    for (const m of text.matchAll(PATH_IN_TEMPLATE)) add(literalTarget(m[1]), "path-literal");
    // `runCommand("pnpm", ["akasha:validate:target:v0", ...])`: a literal equal to a package.json script name.
    for (const m of text.matchAll(/(['"`])([A-Za-z0-9._-]+:[A-Za-z0-9:._-]+)\1/g)) {
      const s = npmScriptByName().get(m[2]);
      if (s) { npmLiteralRefs.push({ from: fileRel, script: m[2] }); for (const t of s.targets) add(exists(t) ? t : null, "npm-script-literal"); }
    }
  } else if (fileRel.endsWith(".py")) {
    // Resolve against the importer's directory (scripts are run as `python scripts/x.py`, so sys.path[0]
    // is that directory) and, for leading dots, against the package parents.
    const pyMod = (base, dotted) => {
      const parts = dotted ? dotted.split(".") : [];
      for (let i = 0; i <= parts.length; i++) {
        const p = [base, ...parts.slice(0, i)].join("/");
        if (i > 0 && exists(p + ".py")) add(p + ".py", "py-import");
        if (exists(p + "/__init__.py")) add(p + "/__init__.py", "py-import");
      }
      return [base, ...parts].join("/");
    };
    for (const m of text.matchAll(/^[ \t]*(?:from\s+(\.*)([A-Za-z_][\w.]*)?\s+import\s+\(?([\w ,\t]+)|import\s+([A-Za-z_][\w.]*))/gm)) {
      let base = path.posix.dirname(fileRel);
      for (let i = 1; i < (m[1]?.length ?? 0); i++) base = path.posix.dirname(base);
      const target = pyMod(base, m[2] ?? m[4] ?? "");
      if (m[3]) for (const name of m[3].split(",").map((s) => s.trim().split(/\s+/)[0]).filter(Boolean)) {
        if (exists(`${target}/${name}.py`)) add(`${target}/${name}.py`, "py-import");
        if (exists(`${target}/${name}/__init__.py`)) add(`${target}/${name}/__init__.py`, "py-import");
      }
    }
    for (const m of text.matchAll(PATH_IN_TEMPLATE)) add(literalTarget(m[1]), "path-literal");
  }
  return out;
}

const npmLiteralRefs = [];
let npmScriptMap = null;
const npmScriptByName = () => (npmScriptMap ??= new Map(npmScripts.map((s) => [s.name, s])));
const edgeCache = new Map();
const edges = (f) => { if (!edgeCache.has(f)) edgeCache.set(f, edgesOf(f)); return edgeCache.get(f); };
function closure(roots) {
  const seen = new Map(); // file -> parent
  const q = [];
  for (const r of roots) if (!seen.has(r)) { seen.set(r, null); q.push(r); }
  while (q.length) {
    const f = q.shift();
    for (const { to } of edges(f)) if (!seen.has(to)) { seen.set(to, f); q.push(to); }
  }
  return seen;
}

// ---- entries ----------------------------------------------------------------
const BUILD = "scripts/build-akasha-cli-bundles-v0.mjs";
const buildText = read(BUILD);
const arr = (name) => {
  const m = buildText.match(new RegExp(`const ${name}\\s*=\\s*\\[([\\s\\S]*?)\\];`));
  return m ? [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]) : [];
};
const bundleEntryNames = arr("ENTRIES");
const pushedAssets = [...buildText.matchAll(/ASSETS\.push\("([^"]+)"\)/g)].map((m) => m[1]);
const assets = [...arr("ASSETS"), ...pushedAssets];
const core4 = arr("CORE4_ASSETS");
const bundleEntries = bundleEntryNames.map((n) => `scripts/${n}.ts`);
const missingBundleEntries = bundleEntries.filter((f) => !exists(f));
const missingAssets = [...assets, ...core4].filter((f) => !exists(f));
// The vendored TOML package is copied by a loop over a literal list of paths relative to scripts/_akasha_vendor.
const vendorList = buildText.match(/for \(const relative of \[([^\]]*)\]\)[\s\S]{0,200}?"scripts\/_akasha_vendor"/);
const vendored = vendorList ? [...vendorList[1].matchAll(/"([^"]+)"/g)].map((m) => `scripts/_akasha_vendor/${m[1]}`) : [];
const otherBuildSteps = [...buildText.matchAll(/path\.join\(root,\s*((?:"[^"]+",\s*)*"[^"]+\.mjs")\)/g)].map((m) => [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]).join("/"));
const bundleRoots = [...bundleEntries, ...assets, ...core4, ...vendored].filter(exists);

const pkg = JSON.parse(read("package.json"));
const FILE_TOKEN = /(?:^|\s)((?:\.\/)?[A-Za-z0-9_@-][A-Za-z0-9_@./-]*\/[A-Za-z0-9_@./-]+\.(?:ts|tsx|mts|mjs|cjs|js|py))(?=\s|$)/g;
function classifyNpmScript(name) {
  if (/(^|:)(test|smoke)(:|$)|self-check|conformance|selftest|:verify|:validate|validate:/.test(name)) return "test";
  if (/^(prepack|build|dev|typecheck|hygiene:gate:v0|akasha:build:cli:v0|akasha:release-check:v0)$/.test(name)) return "build-release";
  return "other";
}
const npmScripts = Object.entries(pkg.scripts ?? {}).map(([name, cmd]) => {
  const targets = [...cmd.matchAll(FILE_TOKEN)].map((m) => m[1].replace(/^\.\//, "")).filter((t) => !/^(dist|node_modules|audits|\.tmp)\//.test(t));
  return { name, cmd, kind: classifyNpmScript(name), targets, missingTargets: targets.filter((t) => !exists(t)) };
});

const ciRuns = [];
if (fs.existsSync(abs(".github/workflows"))) {
  for (const wf of fs.readdirSync(abs(".github/workflows")).sort()) {
    const t = read(`.github/workflows/${wf}`);
    for (const m of t.matchAll(/^\s*-?\s*run:\s*(.+)$/gm)) {
      const targets = [...(" " + m[1]).matchAll(FILE_TOKEN)].map((x) => x[1].replace(/^\.\//, "")).filter((t) => exists(t) && !/^(dist|node_modules)\//.test(t));
      const npmNames = [...m[1].matchAll(/\b(?:pnpm|npm)\s+(?:run\s+)?([A-Za-z0-9:._-]+)/g)].map((x) => x[1]);
      ciRuns.push({ workflow: wf, run: m[1].trim(), targets, npmNames });
    }
  }
}
const ciNpmNames = new Set(ciRuns.flatMap((r) => r.npmNames));
const ciTargets = [...new Set(ciRuns.flatMap((r) => r.targets))].sort();

// ---- closures ---------------------------------------------------------------
const isTestName = (f) => /(^|[/_.-])(test|tests|smoke|selftest|self-test|conformance|fixture|fixtures)([/_.-]|$)/i.test(f) || /-test\.|\.test\.|_test\.py$/.test(f);
const bundleSet = closure(bundleRoots);
// What esbuild actually inlines into dist/*.cjs: the import-only closure of the bundle entries.
function importClosure(roots) {
  const seen = new Set(roots);
  const q = [...roots];
  while (q.length) for (const e of edges(q.shift())) if (e.kind !== "path-literal" && e.kind !== "npm-script-literal" && e.kind !== "py-import" && !seen.has(e.to)) { seen.add(e.to); q.push(e.to); }
  return seen;
}
const inlinedSet = importClosure(bundleEntries.filter(exists));
const npmBy = { test: [], "build-release": [], other: [] };
for (const s of npmScripts) for (const t of s.targets) if (exists(t)) npmBy[s.kind].push(t);
const buildRoots = [BUILD, ...otherBuildSteps.filter(exists), ...npmBy["build-release"], ...ciTargets.filter((t) => !isTestName(t))];
const testRoots = [...npmBy.test, ...ciTargets.filter(isTestName), ...SCRIPT_FILES.filter(isTestName)];
const buildSet = closure(buildRoots);
const testSet = closure(testRoots);
const rootContribution = (roots) => Object.fromEntries([...new Set(roots)].sort().map((r) => [r, [...closure([r]).keys()].filter((f) => f.startsWith("scripts/") && !bundleSet.has(f)).length]));
const otherSet = closure(npmBy.other);

// Anything that references a file is an "inbound" for it; used for orphan context.
const inbound = new Map();
for (const f of new Set([...bundleSet.keys(), ...buildSet.keys(), ...testSet.keys(), ...otherSet.keys(), ...SCRIPT_FILES])) {
  for (const { to, kind } of edges(f)) inbound.set(to, [...(inbound.get(to) ?? []), `${f} (${kind})`]);
}

const CLASSES = ["REACHABLE_FROM_BUNDLE", "BUILD_OR_RELEASE", "TEST", "NPM_SCRIPT_ONLY", "ORPHAN"];
const files = SCRIPT_FILES.map((f) => {
  let cls;
  if (bundleSet.has(f)) cls = "REACHABLE_FROM_BUNDLE";
  else if (buildSet.has(f)) cls = "BUILD_OR_RELEASE";
  else if (isTestName(f) || testSet.has(f)) cls = "TEST";
  else if (otherSet.has(f)) cls = "NPM_SCRIPT_ONLY";
  else cls = "ORPHAN";
  const bytes = fs.statSync(abs(f)).size;
  const setFor = { REACHABLE_FROM_BUNDLE: bundleSet, BUILD_OR_RELEASE: buildSet, TEST: testSet, NPM_SCRIPT_ONLY: otherSet }[cls];
  const via = setFor?.has(f) ? chain(setFor, f) : undefined;
  const bundleVia = cls !== "REACHABLE_FROM_BUNDLE" ? undefined
    : inlinedSet.has(f) ? "inlined-by-esbuild"
    : [...assets, ...core4, ...vendored].includes(f) ? "copied-asset"
    : "runtime-reference-only";
  return { file: f, class: cls, ...(bundleVia ? { bundleVia } : {}), bytes, testNamed: isTestName(f), ...(via ? { via } : {}), inbound: (inbound.get(f) ?? []).length };
});
function chain(seen, f) {
  const c = [];
  for (let x = f; x != null && c.length < 12; x = seen.get(x)) c.push(x);
  return c.reverse().join(" -> ");
}

// Spawn-literal targets reached from bundle code that are .ts but have no dist bundle: in packaged mode
// pkgRuntime.bundleFor() returns null for these and callers fall back to tsx, which is not shipped.
const bundleEntrySet = new Set(bundleEntries);
const importedByBundle = new Set();
for (const f of bundleSet.keys()) for (const e of edges(f)) if (e.kind !== "path-literal") importedByBundle.add(e.to);
const spawnLiteralsWithoutBundle = [];
for (const f of bundleSet.keys()) for (const e of edges(f)) {
  if (e.kind === "path-literal" && /\.(ts|mjs)$/.test(e.to) && e.to.startsWith("scripts/") && !bundleEntrySet.has(e.to) && !importedByBundle.has(e.to))
    if (!spawnLiteralsWithoutBundle.some((x) => x.from === f && x.target === e.to)) spawnLiteralsWithoutBundle.push({ from: f, target: e.to });
}
// npm-script names used as literals by bundle-reachable code (spawned via pnpm, which a packaged install lacks).
const npmScriptCallsFromBundle = [...new Map(npmLiteralRefs.filter((r) => bundleSet.has(r.from)).map((r) => [r.from + "|" + r.script, r])).values()];
// Python modules imported by shipped Python but not copied into dist/ (would fail with ImportError when packaged).
const copied = new Set([...assets, ...core4, ...vendored]);
const pyImportsNotShipped = [];
for (const f of copied) for (const e of edges(f)) if (e.kind === "py-import" && !copied.has(e.to)) pyImportsNotShipped.push({ from: f, target: e.to });

// npm scripts nobody references outside package.json (CI, docs, other scripts, agent instructions).
const refCorpusFiles = [
  ...walk(".github").filter((f) => /\.ya?ml$/.test(f)),
  ...(fs.existsSync(abs("docs")) ? walk("docs").filter((f) => /\.md$/.test(f) && !f.startsWith("docs/understanding/")) : []),
  ...fs.readdirSync(ROOT).filter((f) => /\.md$/.test(f)),
  ...SCRIPT_FILES.filter((f) => /\.(ts|mjs|py|md|sh)$/.test(f)),
  ...(fs.existsSync(abs("skills")) ? walk("skills") : []),
];
const corpus = refCorpusFiles.map((f) => [f, read(f)]);
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const npmScriptReport = npmScripts.map((s) => {
  const re = new RegExp(`(?<![A-Za-z0-9:._-])${escape(s.name)}(?![A-Za-z0-9:._-])`);
  const referencedBy = corpus.filter(([f, t]) => !s.targets.includes(f) && re.test(t)).map(([f]) => f);
  // npm lifecycle hooks run implicitly; a CI step that runs the same target file directly also counts.
  const lifecycle = /^(pre|post)?(pack|publish|install|prepare|test|start)$/.test(s.name) || /^pre|^post/.test(s.name) && ["prepack","prepare","postpack"].includes(s.name);
  const inCI = lifecycle || ciNpmNames.has(s.name) || (s.targets.length > 0 && s.targets.every((t) => ciTargets.includes(t)));
  return { ...s, inCI, lifecycle, referencedBy: referencedBy.slice(0, 5), referencedCount: referencedBy.length };
});

// Orphan sanity check: does any tracked text file anywhere (dev/, apps/, docs/, audits ...) name the orphan's basename?
// A mention is not a caller; it flags orphans worth a human look before deletion.
const { spawnSync } = await import("node:child_process");
const tracked = spawnSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 }).stdout.split("\0").filter((p) => p && !/\.(png|jpe?g|gif|ttf|woff2?|ico|gz|zip|scip|wasm|lock)$/i.test(p) && p !== "pnpm-lock.yaml");
const orphanFiles = files.filter((f) => f.class === "ORPHAN");
const mentionHits = new Map(orphanFiles.map((o) => [o.file, []]));
for (const t of tracked) {
  let text; try { const st = fs.statSync(abs(t)); if (st.size > 4_000_000) continue; text = fs.readFileSync(abs(t), "utf8"); } catch { continue; }
  for (const o of orphanFiles) { if (t === o.file) continue; const b = path.posix.basename(o.file); if (text.includes(b)) mentionHits.get(o.file).push(t); }
}
for (const o of orphanFiles) { const h = mentionHits.get(o.file); o.mentionedIn = h.length; o.mentionSample = h.sort().slice(0, 3); }
const counts = Object.fromEntries(CLASSES.map((c) => [c, files.filter((f) => f.class === c).length]));
const result = {
  generatedBy: "docs/understanding/tools/reachability.mjs",
  root: ".", // relative, so the report holds no machine path
  totals: { scriptsFiles: files.length, ...counts },
  entries: { bundleEntries, assets, core4, missingBundleEntries, missingAssets, buildRoots: [...new Set(buildRoots)].sort(), buildRootNonBundleScripts: rootContribution(buildRoots), ciTargets },
  testNamedButReachableFromBundle: files.filter((f) => f.class === "REACHABLE_FROM_BUNDLE" && f.testNamed).map((f) => f.file),
  spawnLiteralsWithoutBundle,
  npmScriptCallsFromBundle,
  pyImportsNotShipped,
  bundleViaCounts: files.filter((f) => f.bundleVia).reduce((a, f) => ((a[f.bundleVia] = (a[f.bundleVia] ?? 0) + 1), a), {}),
  largestOrphans: files.filter((f) => f.class === "ORPHAN").sort((a, b) => b.bytes - a.bytes).slice(0, 25).map(({ file, bytes, inbound, mentionedIn, mentionSample }) => ({ file, bytes, inbound, mentionedIn, mentionSample })),
  npmScripts: {
    total: npmScriptReport.length,
    missingTarget: npmScriptReport.filter((s) => s.missingTargets.length).map(({ name, missingTargets }) => ({ name, missingTargets })),
    unreferenced: npmScriptReport.filter((s) => !s.inCI && s.referencedCount === 0).map((s) => s.name),
    all: npmScriptReport.map(({ name, kind, targets, missingTargets, inCI, referencedCount, referencedBy }) => ({ name, kind, targets, missingTargets, inCI, referencedCount, referencedBy })),
  },
  unresolvedRelativeImports: unresolved.filter((u) => u.from.startsWith("scripts/")).slice(0, 200),
  files,
};
const json = JSON.stringify(result, null, 2) + "\n";
if (outFile) fs.writeFileSync(path.resolve(outFile), json);
console.log(JSON.stringify({ totals: result.totals, missingBundleEntries, missingAssets, spawnLiteralsWithoutBundle: spawnLiteralsWithoutBundle.length, npmScriptCallsFromBundle: npmScriptCallsFromBundle.length, pyImportsNotShipped: pyImportsNotShipped.length, bundleViaCounts: result.bundleViaCounts, npmMissingTarget: result.npmScripts.missingTarget.length, npmUnreferenced: result.npmScripts.unreferenced.length }, null, 2));
