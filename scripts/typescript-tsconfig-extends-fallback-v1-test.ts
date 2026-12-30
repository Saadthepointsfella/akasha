// A TypeScript project whose tsconfig cannot be fully loaded by the compiler must still be indexed with what
// resolves, and the part that did not resolve must come back as a typed partial with a next step.
// Reproduces the boot corpus: notum-cz/strapi-next-monorepo-starter (`extends: "@repo/typescript-config/base.json"`,
// a workspace package), louisgv/local.ai (`extends: "@plasmo/config/ts/nextjs.json"`, an npm package that is not
// installed), SveltyCMS (`extends: "$app/tsconfig"`) and songquanpeng/one-api (only `web/berry/jsconfig.json`).
// scip-typescript drops the whole program on any config error (TS6053 for the extends), and resolved a non-default
// config name against its own cwd instead of the project dir, so each of these indexed 0 files and the scan ended
// TYPESCRIPT_SCIP_INDEX_FAILED with no map.
// Run: tsx scripts/typescript-tsconfig-extends-fallback-v1-test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverTsProjects, resolveExtendsChain } from "./typescript-project-discovery-v0";
import { classifyScanLanes, laneDiagnostics } from "./lib/real-repo-scan-policy-v1";

const ROOT = process.cwd();
const TSX = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");

function mk(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-tsext-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return root;
}

function build(repo: string): { summary: any; files: string[]; unknowns: any[]; out: string } {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-tsext-out-"));
  const run = spawnSync(process.execPath, [TSX, "scripts/build-typescript-language-substrate-v0.ts", "--repo", repo, "--out", out, "--allow-network", "false", "--no-install"], { cwd: ROOT, encoding: "utf8", timeout: 300_000 });
  const summaryPath = path.join(out, "language_substrate_summary.json");
  assert.ok(fs.existsSync(summaryPath), `builder wrote no summary (exit ${run.status}): ${run.stderr.slice(-800)}`);
  const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
  const rows = (name: string) => fs.readFileSync(path.join(out, name), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { summary, files: rows("language_files.ndjson").map((row) => row.path).sort(), unknowns: rows("language_unknowns.ndjson"), out };
}

const SRC_A = "import { b } from './b';\nexport function a(): number { return b() + 1; }\n";
const SRC_B = "export function b(): number { return 1; }\n";

// 1. Discovery resolves an `extends` that names a workspace package (no node_modules) from the package's own folder.
{
  const root = mk({
    "packages/typescript-config/package.json": JSON.stringify({ name: "@repo/typescript-config", private: true }),
    "packages/typescript-config/base.json": JSON.stringify({ compilerOptions: { strict: true, target: "ES2022" } }),
    "apps/web/tsconfig.json": JSON.stringify({ extends: "@repo/typescript-config/base.json", include: ["src/**/*.ts"] }),
    "apps/web/src/a.ts": SRC_A,
    "apps/web/src/b.ts": SRC_B,
  });
  const chain = resolveExtendsChain(path.join(root, "apps/web/tsconfig.json"), root);
  assert.equal(chain.failed, false, `workspace extends must resolve: ${JSON.stringify(chain)}`);
  assert.deepEqual(chain.chain, ["packages/typescript-config/base.json"]);
  assert.equal(chain.effectiveCompilerOptions.strict, true);
  const web = discoverTsProjects(root).configs.find((config) => config.path === "apps/web/tsconfig.json");
  assert.equal(web?.extendsResolution.failed, false);
  // 2. ...and the indexer builds that program even though the compiler itself cannot resolve the package.
  const built = build(root);
  assert.equal(built.summary.substrateEvidenceTier, "scip_typescript", `blocked: ${built.summary.blockedReason} ${JSON.stringify(built.summary.diagnostics ?? []).slice(0, 600)}`);
  assert.deepEqual(built.files, ["apps/web/src/a.ts", "apps/web/src/b.ts"]);
  assert.deepEqual(built.summary.tsconfigExtendsUnresolved ?? [], [], "a resolved workspace base is not a gap");
  fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(built.out, { recursive: true, force: true });
}

// 3. A root tsconfig whose `extends` names a package that is not installed: index the program without the base,
//    and record the missing base as a typed partial (never silently, never as a failed index).
{
  const root = mk({
    "tsconfig.json": JSON.stringify({ extends: "@missing/config/base.json", include: ["src/**/*.ts"] }),
    "src/a.ts": SRC_A,
    "src/b.ts": SRC_B,
  });
  const built = build(root);
  assert.equal(built.summary.substrateEvidenceTier, "scip_typescript", `blocked: ${built.summary.blockedReason} ${JSON.stringify(built.summary.diagnostics ?? []).slice(0, 600)}`);
  assert.deepEqual(built.files, ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(built.summary.tsconfigExtendsUnresolved, [{ configPath: "tsconfig.json", unresolvedExtends: ["@missing/config/base.json"] }]);
  assert.ok(built.unknowns.some((row) => row.kind === "ts_config_extends_unresolved" && row.path === "tsconfig.json"), "the missing base is a scoped unknown");
  fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(built.out, { recursive: true, force: true });
}

// 4. Per-project configs (no root tsconfig) whose bases are all uninstalled packages: each project still indexes.
{
  const root = mk({
    "apps/web/tsconfig.json": JSON.stringify({ extends: "@plasmo/config/ts/nextjs.json", include: ["./src/**/*.ts"], compilerOptions: { baseUrl: ".", paths: { "~*": ["./src/*"] } } }),
    "apps/web/src/a.ts": "import { b } from '~b';\nexport function a(): number { return b(); }\n",
    "apps/web/src/b.ts": SRC_B,
    "sdk/js/tsconfig.json": JSON.stringify({ extends: "@plasmo/config/ts/utils" }),
    "sdk/js/index.ts": "export const sdk = 1;\n",
  });
  const built = build(root);
  assert.equal(built.summary.substrateEvidenceTier, "scip_typescript", `blocked: ${built.summary.blockedReason}`);
  assert.deepEqual(built.files, ["apps/web/src/a.ts", "apps/web/src/b.ts", "sdk/js/index.ts"]);
  assert.deepEqual((built.summary.tsconfigExtendsUnresolved ?? []).map((row: any) => row.configPath).sort(), ["apps/web/tsconfig.json", "sdk/js/tsconfig.json"]);
  fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(built.out, { recursive: true, force: true });
}

// 5. A jsconfig.json in a subfolder is indexed from that folder (one-api: web/berry/jsconfig.json).
{
  const root = mk({
    "web/berry/jsconfig.json": JSON.stringify({ compilerOptions: { target: "esnext", module: "commonjs", baseUrl: "src" }, include: ["src/**/*"] }),
    "web/berry/src/app.js": "import { util } from './util';\nexport function app() { return util(); }\n",
    "web/berry/src/util.js": "export function util() { return 1; }\n",
    "main.go": "package main\n",
  });
  const built = build(root);
  assert.equal(built.summary.substrateEvidenceTier, "scip_typescript", `blocked: ${built.summary.blockedReason} ${JSON.stringify(built.summary.diagnostics ?? []).slice(0, 600)}`);
  assert.deepEqual(built.files, ["web/berry/src/app.js", "web/berry/src/util.js"]);
  fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(built.out, { recursive: true, force: true });
}

// 6. The scan surfaces an unresolved base as its own typed lane outcome with a next step, not as a failed index.
{
  const lanes = classifyScanLanes({
    rustPresent: false, typescriptPresent: true, pythonPresent: false,
    rootHasCargoProject: false, rootHasTypeScriptProject: true, rootHasPythonProject: false,
    rustSemanticRequested: false, rustSemanticCompleted: false, typescriptSemanticCompleted: true, pythonLaneCompleted: true,
    typescriptConfigGaps: [{ configPath: "tsconfig.json", unresolvedExtends: ["@missing/config/base.json"] }],
  });
  const semantic = lanes.find((lane) => lane.id === "typescript-semantic")!;
  assert.equal(semantic.completed, true);
  const gap = lanes.find((lane) => lane.id === "typescript-config")!;
  assert.equal(gap.completed, false);
  assert.equal(gap.code, "TYPESCRIPT_TSCONFIG_EXTENDS_UNRESOLVED");
  assert.match(String(gap.detail), /@missing\/config\/base\.json/);
  assert.match(String(gap.nextStep), /Install the repository's dependencies/);
  assert.ok(laneDiagnostics(lanes).some((row) => row.code === "TYPESCRIPT_TSCONFIG_EXTENDS_UNRESOLVED" && row.nextStep));
}

console.log("typescript-tsconfig-extends-fallback-v1-test: ok");
