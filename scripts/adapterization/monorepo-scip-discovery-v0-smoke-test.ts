// Monorepo-Aware scip-typescript Discovery v0 — smoke test.
//
// scip-typescript indexes a tsconfig-defined program. This proves Akasha DISCOVERS the project configs
// that exist (walk + extends + classify + topology) instead of assuming a root tsconfig, merges per-config
// symbols by file, keeps single-root repos unchanged, and degrades/remedies honestly. Discovery keys ONLY
// on discovered artifacts — never on layout names. Live monorepo numbers live in REPORT.md.
// Run: pnpm akasha:monorepo-scip:test:v0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  classifyTsConfig,
  detectTsTopology,
  discoverTsProjects,
  parseJsonc,
  resolveExtendsChain,
} from "../typescript-project-discovery-v0";
import { packageManagerFromSignals } from "../lib/package-manager-detect-v0";
import { classifyTsScipRemedy } from "../akasha-agent-cli-v0";

let pass = 0, fail = 0;
function assert(c: boolean, m: string): void { if (c) { pass++; } else { fail++; console.log(`  FAIL ${m}`); } }
const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

// ---- materialize small synthetic config trees in a temp dir (no layout assumptions) ----
function mk(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-mono-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return root;
}
const PROJECT = JSON.stringify({ compilerOptions: { strict: true }, include: ["src/**/*.ts"] });

// 1 + 2: discovery walks source roots; finds tsconfig*.json/jsconfig.json; excludes node_modules/dist/etc.
{
  const root = mk({
    "services/a/tsconfig.json": PROJECT,
    "modules/b/jsconfig.json": JSON.stringify({ include: ["**/*.js"] }),
    "node_modules/pkg/tsconfig.json": PROJECT,
    "dist/tsconfig.json": PROJECT,
    ".next/tsconfig.json": PROJECT,
  });
  const d = discoverTsProjects(root);
  const found = d.configs.map((c) => c.path).sort();
  assert(found.includes("services/a/tsconfig.json") && found.includes("modules/b/jsconfig.json"), "1: walk finds tsconfig.json + jsconfig.json under arbitrary roots (services/, modules/)");
  assert(!found.some((p) => /node_modules|dist|\.next/.test(p)), "2: excludes node_modules/dist/.next");
  fs.rmSync(root, { recursive: true, force: true });
}

// 3 + 4: extends chain resolves; cycle detected as scoped gap.
{
  const root = mk({
    "tsconfig.base.json": JSON.stringify({ compilerOptions: { strict: true } }),
    "pkg/tsconfig.json": JSON.stringify({ extends: "../tsconfig.base.json", include: ["**/*.ts"] }),
    "cyc/tsconfig.json": JSON.stringify({ extends: "./tsconfig.b.json", include: ["**/*.ts"] }),
    "cyc/tsconfig.b.json": JSON.stringify({ extends: "./tsconfig.json" }),
  });
  const okChain = resolveExtendsChain(path.join(root, "pkg/tsconfig.json"), root);
  assert(!okChain.failed && okChain.effectiveCompilerOptions.strict === true && okChain.chain.length === 1, "3: extends chain resolves (effective compilerOptions merged)");
  const cyc = resolveExtendsChain(path.join(root, "cyc/tsconfig.json"), root);
  assert(cyc.failed && cyc.failReason === "ts_config_extends_cycle", "4: extends cycle detected and reported");
  fs.rmSync(root, { recursive: true, force: true });
}

// Discovery caps remain protective but every omitted subtree is typed and counted.
{
  const root = mk({
    "one/two/tsconfig.json": PROJECT,
    "one/two/deeper/source.ts": "export const value = 1;\n",
  });
  const oldDepth = process.env.AKASHA_TS_DISCOVERY_MAX_DEPTH;
  const oldDirs = process.env.AKASHA_TS_DISCOVERY_MAX_DIRS;
  try {
    process.env.AKASHA_TS_DISCOVERY_MAX_DEPTH = "1";
    delete process.env.AKASHA_TS_DISCOVERY_MAX_DIRS;
    const depth = discoverTsProjects(root);
    assert(depth.discoveryLimits.maxDepth === 1, "caps: AKASHA_TS_DISCOVERY_MAX_DEPTH overrides the default");
    assert(depth.discoveryTruncations.length === 1 && depth.discoveryTruncations[0]?.reason === "depth_cap", "caps: depth boundary emits one typed truncation");
    assert(depth.discoveryTruncations[0]?.path === "one/two" && depth.discoveryTruncations[0]?.dirsSkipped === 2 && depth.discoveryTruncations[0]?.filesSkipped === 2, "caps: depth truncation identifies and counts the skipped subtree");

    delete process.env.AKASHA_TS_DISCOVERY_MAX_DEPTH;
    process.env.AKASHA_TS_DISCOVERY_MAX_DIRS = "1";
    const dirs = discoverTsProjects(root);
    assert(dirs.discoveryLimits.maxDirs === 1, "caps: AKASHA_TS_DISCOVERY_MAX_DIRS overrides the default");
    assert(dirs.discoveryTruncations.length === 1 && dirs.discoveryTruncations[0]?.reason === "dir_cap" && dirs.discoveryTruncations[0]?.path === "one", "caps: directory boundary emits a typed truncation");
  } finally {
    if (oldDepth === undefined) delete process.env.AKASHA_TS_DISCOVERY_MAX_DEPTH; else process.env.AKASHA_TS_DISCOVERY_MAX_DEPTH = oldDepth;
    if (oldDirs === undefined) delete process.env.AKASHA_TS_DISCOVERY_MAX_DIRS; else process.env.AKASHA_TS_DISCOVERY_MAX_DIRS = oldDirs;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// 5 + 6: pure base discarded; test/spec classified separately.
{
  const base = classifyTsConfig({ fileName: "tsconfig.base.json", parseError: null, include: [], files: [], references: [], hasCompilerOptions: true }, { dirHasPrimaryProject: false });
  assert(base.classification === "base" && base.indexable === false, "5: pure base config discarded (non-indexable)");
  const spec = classifyTsConfig({ fileName: "tsconfig.spec.json", parseError: null, include: ["**/*.spec.ts"], files: [], references: [], hasCompilerOptions: true }, { dirHasPrimaryProject: true });
  assert(spec.classification === "test_spec" && spec.indexable === false, "6: test/spec config classified separately (not indexed when a primary covers the dir)");
  const specSolo = classifyTsConfig({ fileName: "tsconfig.spec.json", parseError: null, include: ["**/*.spec.ts"], files: [], references: [], hasCompilerOptions: true }, { dirHasPrimaryProject: false });
  assert(specSolo.classification === "test_spec" && specSolo.indexable === true, "6b: test/spec config IS indexed when it is the only config in its dir");
}

// 7: reference-graph topology from references.
{
  const t = detectTsTopology([
    { isRoot: true, fileName: "tsconfig.json", indexable: true, references: ["./a", "./b"] },
    { isRoot: false, fileName: "tsconfig.json", indexable: true, references: [] },
  ]);
  assert(t === "REFERENCE_GRAPH", "7: references => REFERENCE_GRAPH");
}
// 8: independent projects when no root indexable config exists.
{
  const t = detectTsTopology([
    { isRoot: false, fileName: "tsconfig.json", indexable: true, references: [] },
    { isRoot: false, fileName: "tsconfig.json", indexable: true, references: [] },
    { isRoot: true, fileName: "tsconfig.eslint.json", indexable: false, references: [] },
  ]);
  assert(t === "INDEPENDENT_PROJECTS", "8: no root indexable config => INDEPENDENT_PROJECTS");
}
// 9: single-root topology preserved.
{
  const t = detectTsTopology([{ isRoot: true, fileName: "tsconfig.json", indexable: true, references: [] }]);
  assert(t === "SINGLE_ROOT", "9: root tsconfig.json, no references => SINGLE_ROOT");
  const none = detectTsTopology([{ isRoot: true, fileName: "tsconfig.base.json", indexable: false, references: [] }]);
  assert(none === "NO_INDEXABLE_TS_CONFIG", "9b: only non-indexable configs => NO_INDEXABLE_TS_CONFIG");
}

// 10: discovery logic has NO hardcoded layout / repo strings.
{
  const src = read("scripts/typescript-project-discovery-v0.ts");
  // It must not gate discovery on apps/packages/services/libs or a repo name.
  assert(!/["'`]apps\/|["'`]packages\/|["'`]services\/|["'`]libs\/|documenso|turborepo|nx\.json/i.test(src), "10: no hardcoded apps/packages/services/libs/documenso/turborepo/nx in discovery logic");
}

// 11 + 13 + 14 + 17 + 25: builder invocation contract + non-fatal failure + tier semantics (structural).
{
  const b = read("scripts/build-typescript-language-substrate-v0.ts");
  assert(/--cwd/.test(b) && /index-\$\{safeName/.test(b), "11: per-config scip invocation uses --cwd + per-config output");
  assert(/cfg\.fileName\.toLowerCase\(\) === "tsconfig\.json" \? null : abs/.test(b) && /if \(prepared\.projectArg\) baseSciplArgs\.push\(prepared\.projectArg\)/.test(b), "11b: non-default config passed as explicit ABSOLUTE project positional (scip resolves it against its own cwd)");
  assert(/perConfig\.push\(\{ configPath: cfg\.path[\s\S]*?status: "failed"/.test(b) && /continue;/.test(b), "13: one failed config is non-fatal (continue)");
  assert(/kind: "ts_project_config_failed"/.test(b), "14: failed config emits scoped gap ts_project_config_failed");
  assert(/if \(docsByFile\.size === 0\)/.test(b) && /emitBlocked/.test(b), "17: tier is scip_typescript only when documents exist (else blocked)");
  assert(/canPresentAsCompleteGraph: false/.test(b), "25: canPresentAsCompleteGraph:false preserved");
}

// 12 + 15: merge-by-file dedupe is deterministic (first config wins; overlap counted).
{
  const b = read("scripts/build-typescript-language-substrate-v0.ts");
  assert(/docsByFile\.has\(repoRelPath\)\) \{ overlapFiles \+= 1; continue; \}/.test(b), "12/15: per-config symbols merge by file; overlapping files dedupe deterministically (first config wins)");
  assert(/dedupBy: "path_symbol"/.test(b) && /dedupBy: "symbol"/.test(b), "12b: independent path uses path-scoped dedup; single-root uses legacy symbol dedup (unchanged)");
}

// 16 + 23: function-grain join logic unchanged; single-root path is the legacy invocation (unchanged).
{
  const b = read("scripts/build-typescript-language-substrate-v0.ts");
  assert(/hasIndexableRoot/.test(b) && /"--cwd", args\.repo/.test(b), "23: indexable root => single --cwd repo invocation (SINGLE_ROOT / reference-root unchanged)");
  const joinSrc = read("scripts/build-data-ray-enclosing-symbol-join-v0.ts");
  assert(/language_symbols\.ndjson|loadSymbols/.test(joinSrc), "16: function-grain join still consumes language_symbols.ndjson (fed better symbols; join logic untouched)");
}

// 18 + 19: partial coverage labeled; cross-package unresolved is an honest residual gap vocabulary.
{
  const b = read("scripts/build-typescript-language-substrate-v0.ts");
  assert(/configsFailed:/.test(b) && /configsIndexed:/.test(b), "18: summary labels partial semantic coverage (configsIndexed/configsFailed)");
  assert(/ts_config_extends_unresolved|ts_project_semantic_index_failed/.test(b), "19: residual gap vocabulary present (extends-unresolved / semantic-index-failed)");
}

// 20: package-manager detection emits the correct install command.
{
  assert(packageManagerFromSignals({ packageManagerField: "npm@11.11.0" }).install === "npm install", "20: packageManager npm@ => npm install (documenso)");
  assert(packageManagerFromSignals({ packageManagerField: "pnpm@9.0.0" }).install === "pnpm install", "20b: pnpm@ => pnpm install");
  assert(packageManagerFromSignals({ lockfiles: ["yarn.lock"] }).install === "yarn install", "20c: yarn.lock => yarn install");
  assert(packageManagerFromSignals({ lockfiles: ["bun.lockb"] }).install === "bun install", "20d: bun.lockb => bun install");
  assert(packageManagerFromSignals({}).install === "npm install", "20e: no signal => npm fallback");
}

// 21: node_modules present + configs discovered but index failed => NOT an install remedy.
{
  const r = classifyTsScipRemedy({ tsTier: "absent", blockedReason: "blocked_scip_typescript_index_failed", monorepoTopology: "INDEPENDENT_PROJECTS", configsDiscovered: 17, configsIndexable: 15, hasNodeModules: true, installCommand: "npm install", rerunCommand: "RERUN" });
  assert(r.reason === "scip_typescript_index_failed" && !r.commands.includes("npm install"), "21: deps present + configs discovered => per-config diagnostics remedy, NOT install");
  const noCfg = classifyTsScipRemedy({ tsTier: "absent", blockedReason: "blocked_no_indexable_ts_config", monorepoTopology: "NO_INDEXABLE_TS_CONFIG", configsDiscovered: 2, configsIndexable: 0, hasNodeModules: true, installCommand: "npm install", rerunCommand: "RERUN" });
  assert(noCfg.reason === "ts_no_indexable_config" && !noCfg.commands.includes("npm install"), "21b: no indexable config => config-discovery remedy, NOT install");
  const missing = classifyTsScipRemedy({ tsTier: "absent", blockedReason: "x", monorepoTopology: "INDEPENDENT_PROJECTS", configsDiscovered: 5, configsIndexable: 5, hasNodeModules: false, installCommand: "npm install", rerunCommand: "RERUN" });
  assert(missing.commands.includes("npm install"), "21c: node_modules absent => install remedy");
}

// 22: dogfood snapshot missing deps is visibly degraded (not silently file-grain).
{
  const dog = read("scripts/run-akasha-dogfood-scan-v0.ts");
  assert(/dogfood_snapshot_dependencies_missing/.test(dog) && /snapshotSemanticDegrade/.test(dog), "22: dogfood snapshot missing-deps surfaces a visible degrade reason");
}

// 24: TS builder does not touch the Python/Rust substrate path (Python path unchanged).
{
  const b = read("scripts/build-typescript-language-substrate-v0.ts");
  // No Python BUILD logic (a bare "python" token appears only in the SCIP language-token set, which is fine).
  assert(!/build-python|python-scan-mode|django|sqlalchemy|spawnSync\([^)]*python/i.test(b), "24: TS substrate builder has no Python build logic (Python/Django path untouched)");
}

// Generality proof (on-disk second-monorepo fixture, different layout than apps/packages): services/*
// with a shared base and no root tsconfig => discovery finds configs by walking, base is discarded,
// topology read from configs. (scip indexing of this fixture is validated live in REPORT.md.)
{
  const d = discoverTsProjects(path.join(ROOT, "scripts/adapterization/fixtures/monorepo-services-v0"));
  assert(d.topology === "INDEPENDENT_PROJECTS", `gen: services/* monorepo => INDEPENDENT_PROJECTS (got ${d.topology})`);
  assert(d.indexableConfigs.map((c) => c.path).sort().join(",") === "services/auth/tsconfig.json,services/billing/tsconfig.json", "gen: both services/* configs indexable");
  assert(d.configs.some((c) => c.fileName === "tsconfig.base.json" && c.classification === "base" && !c.indexable), "gen: shared tsconfig.base.json discarded (non-indexable)");
}

// JSONC tolerance (tsconfig comments + trailing commas).
{
  const parsed = parseJsonc('{\n  // comment\n  "compilerOptions": { "strict": true, },\n  "include": ["src"],\n}');
  assert(parsed.compilerOptions.strict === true && parsed.include[0] === "src", "jsonc: comments + trailing commas tolerated");
}

console.log(`\nmonorepo-scip-discovery-v0 smoke: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
console.log(JSON.stringify({ verdict: "MONOREPO_SCIP_DISCOVERY_V0_SMOKE_PASS", passed: pass }, null, 2));
