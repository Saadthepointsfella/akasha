// Build all akasha-cli runtime bundles (tsx-free, standalone) into dist/.
//   node scripts/build-akasha-cli-bundles-v0.mjs
// Produces: dist/akasha-cli-v0.cjs (the bin entry) + the full scan spawn-tree as dist/<name>.cjs, and copies
// non-JS runtime assets (the Python substrate builder). The published package ships ONLY dist/ (+ skills/README/
// LICENSE) — no scripts/, no tsx, no pnpm.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { deterministicMetadata } from "./lib/build-metadata-v2.mjs";

const root = process.cwd();
function cleanSource() {
  function git(...args) {
    const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
    if (result.status !== 0) throw new Error("BUILD_SOURCE_IDENTITY_UNAVAILABLE");
    return result.stdout.trim();
  }
  if (git("status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none")) {
    throw new Error("BUILD_REQUIRES_CLEAN_WORKTREE");
  }
  const head = git("rev-parse", "--verify", "HEAD");
  const expected = process.env.AKASHA_EXPECTED_COMMIT ?? process.env.GITHUB_SHA;
  if (expected && head !== expected) throw new Error("BUILD_SOURCE_MISMATCH");
  return head;
}
const originalHead = cleanSource();
const dist = path.join(root, "dist");
fs.mkdirSync(dist, { recursive: true });

const store = path.join(root, "node_modules/.pnpm");
const install = fs.readdirSync(store).filter((n) => n.startsWith("esbuild@")).sort().at(-1);
const esbuild = path.join(store, install, "node_modules/esbuild/bin/esbuild");
if (!fs.existsSync(esbuild)) throw new Error("esbuild not found: " + esbuild);
// esbuild's bin is a JS shim until its install script swaps in the native binary,
// which happens on Linux and macOS whenever install scripts are allowed.
const esbuildIsScript = fs.readFileSync(esbuild).subarray(0, 2).toString("latin1") === "#!";
const esbuildCommand = esbuildIsScript ? [process.execPath, [esbuild]] : [esbuild, []];

// The bin entry + the entire scan spawn tree (each spawned as `node <dist>/<name>.cjs` in packaged mode).
const ENTRIES = [
  "akasha-cli-entry-v0",
  "run-akasha-repo-scan-v0",
  "run-akasha-repo-orchestrate-v0",
  "akasha-adapter-orchestrator-v0",
  "build-python-scip-index-repo-v0",
  "build-python-scip-substrate-enrichment-v0-1",
  "build-python-merged-substrate-v0",
  "build-rust-language-substrate-v0",
  "build-rust-scip-index-repo-v0",
  "build-rust-scip-substrate-v0",
  "build-rust-merged-substrate-v0",
  "build-scip-calls-edges-v0",
  "build-typescript-base-substrate-v0",
  "build-typescript-language-substrate-v0",
  "build-typescript-merged-substrate-v0",
  "akasha-ops-v0",
  "akasha-call-graph-v0",
  "akasha-render-pack-v1",
  "akasha-ui-backend-v0",
  "akasha-repo-agent-mcp-v0",
  "akasha-demo-public-f2-v2",
  "build-django-orm-fixture-adapter-v0",
  "build-sqlalchemy-fixture-adapter-v0",
  // Render-pack validation and context-packet assembly, run by the scan after the render pack is built.
  "validate-akasha-target-v0",
  "build-agent-context-packets",
];
// Non-JS runtime assets copied verbatim into dist/.
const ASSETS = ["scripts/build-python-language-substrate-v0.py", "scripts/prompts/akasha-repo-agent-system-prompt.v0.md", "scripts/prompts/akasha-repo-agent-system-prompt.v1.md", "scripts/prompts/akasha-repo-agent-system-prompt.v2.md", "scripts/prompts/akasha-repo-agent-system-prompt.v3.md", "scripts/prompts/akasha-repo-agent-system-prompt.v4.md", "scripts/prompts/akasha-chat-system-prompt.v1.md", "schemas/ui-api.v0.json", "schemas/ui-api.v0.1.json", "schemas/ui-api.v0.2.json", "schemas/ui-api.v0.2.1.json", "schemas/ui-api.v0.2.2.json", "schemas/ui-api.v0.2.3.json", "schemas/ui-api.v0.2.4.json", "schemas/ui-api.v0.2.5.json", "schemas/ui-api.v0.2.6.json", "schemas/ui-api.v0.2.7.json", "schemas/ui-api.v0.2.8.json", "schemas/render-pack.v1.json"];
// Versioned agent response contract is shipped with the next package build.
ASSETS.push("schemas/repo-agent-chain.v3.json");
ASSETS.push("schemas/rust-project-load-trust.v1.json");
ASSETS.push("schemas/build-metadata.v2.json");
// The Rust syntax pass parses with tree-sitter-rust (WASM): the web-tree-sitter runtime and the vendored grammar
// ship next to the bundles, where the pass looks for them first.
ASSETS.push("node_modules/web-tree-sitter/tree-sitter.wasm", "vendor/tree-sitter/tree-sitter-rust.wasm");
const CORE4_ASSETS = [
  "scripts/akasha_change_command.py",
  "scripts/akasha_reorder_v1.py",
  "scripts/akasha_reorder_ts_v1.cjs",
  "scripts/akasha_api_call_migration_v0.py",
  "scripts/akasha_public_f2_compiler_v1.py",
  "scripts/akasha_public_intent_compiler_v1.py",
  "scripts/python_f2_definition_bridge_v1.py",
  "scripts/akasha_candidate_universe_v0.py",
  "scripts/akasha_contract_operation_v0.py",
  "scripts/contract_type_annotation_v1.py",
  "scripts/python_call_binding_v1.py",
  "scripts/akasha_repository_path_v1.py",
  "scripts/akasha_independent_verify_v1.py",
  "scripts/akasha_residue_plan_v1.py",
  "scripts/akasha_site_scorer_v1.py",
  "scripts/akasha_human_confirm_v1.py",
  "scripts/akasha_plan_evidence_v1.py",
  "scripts/akasha_custom_operation_v1.py",
  "scripts/akasha_demo_backend_v1.py",
  "scripts/akasha_repeat_preview_v1.py",
  "scripts/akasha_move_candidate_universe_v0.py",
  "scripts/rust_move_module_identity_v1.py",
  "scripts/akasha_operation_service_v0.py",
  "scripts/akasha_patch_plan_v0.py",
  "scripts/akasha_path_lifecycle_v0.py",
  "scripts/akasha_raw_recipe_v0.py",
  "scripts/akasha_rename_operation_v0.py",
  "scripts/akasha_validation_plan_v0.py",
  "scripts/build_rust_verified_closure_v0.py",
  "scripts/rust_call_candidate_universe_v0.py",
  "scripts/rust_native_semantic_provider_v0.py",
  "scripts/rust_doctest_binding_v1.py",
  "scripts/typescript_contract_semantic_provider_v0.mjs",
  "scripts/typescript_rename_semantic_provider_v0.mjs",
  "scripts/typescript_program_check_v0.mjs",
  "scripts/python_import_check_v0.py",
  "scripts/typescript_programs_v0.mjs",
  "schemas/operation-registry.v0.json",
  "schemas/custom-operation.v1.schema.json",
  "schemas/custom-operation.v2.schema.json",
  "schemas/operation-service.v0.schema.json",
  "schemas/patch-intent.v0.schema.json",
  "schemas/patch-plan.v0.schema.json",
  "schemas/raw-recipe.v1.schema.json",
  "schemas/validation-plan.v0.schema.json",
];

let ok = 0, fail = 0;
for (const name of ENTRIES) {
  const src = path.join(root, "scripts", name + ".ts");
  if (!fs.existsSync(src)) { console.log("  SKIP (missing) " + name); continue; }
  const isEntry = name === "akasha-cli-entry-v0";
  const outName = isEntry ? "akasha-cli-v0" : name; // the bin ships as dist/akasha-cli-v0.cjs
  const out = path.join(dist, outName + ".cjs");
  // ONLY the entry bundle needs the import.meta.url shim + AKASHA_DIST_DIR banner: it co-bundles init-flow /
  // init-v0 (which compute AKASHA_ROOT via fileURLToPath(import.meta.url) and guard main() with import.meta.url),
  // so in CJS those must resolve to the bundle's own URL, and the banner marks packaged mode before any module
  // body runs so the co-bundled sub-CLIs' self-entrypoint guards stay dormant. The scan-tree builders bundle
  // CLEANLY without it — applying the shim to them rewrites import.meta.url paths their runtime helpers depend
  // on (e.g. the rust-scip runner's scratch/binary resolution) and breaks the scan. So: entry-only.
  const extra = isEntry
    ? ["--define:import.meta.url=__akashaModuleUrl",
       '--banner:js=const __akashaModuleUrl=require("url").pathToFileURL(__filename).href; process.env.AKASHA_DIST_DIR = process.env.AKASHA_DIST_DIR || require("path").dirname(__filename);']
    : [];
  // Keep entry/output paths workspace-relative.  Newer esbuild versions walk
  // the parent of an absolute Windows entry while resolving package roots;
  // that is both unnecessary and incompatible with a least-privilege install.
  const srcArg = "./" + path.relative(root, src).replaceAll("\\", "/");
  const outArg = "./" + path.relative(root, out).replaceAll("\\", "/");
  const r = spawnSync(esbuildCommand[0], [...esbuildCommand[1], srcArg, "--bundle", "--platform=node", "--format=cjs", ...extra, `--outfile=${outArg}`], { cwd: root, encoding: "utf8" });
  if (r.status === 0) { ok++; const kb = (fs.statSync(out).size / 1024).toFixed(0); console.log(`  OK   ${name}.cjs (${kb}kb)`); }
  else { fail++; console.log(`  FAIL ${name}: ${(r.stderr || "").split("\n")[0]}`); }
}
for (const a of ASSETS) {
  const src = path.join(root, a);
  if (fs.existsSync(src)) { fs.copyFileSync(src, path.join(dist, path.basename(a))); console.log("  COPY " + path.basename(a)); }
  else console.log("  SKIP asset (missing) " + a);
}
const core4Target = path.join(dist, "core4");
fs.rmSync(core4Target, { recursive: true, force: true });
fs.mkdirSync(core4Target, { recursive: true });
for (const asset of CORE4_ASSETS) {
  const src = path.join(root, asset);
  if (!fs.existsSync(src)) { fail++; console.log("  FAIL Core-4 asset (missing) " + asset); continue; }
  fs.copyFileSync(src, path.join(core4Target, path.basename(asset)));
  console.log("  COPY core4/" + path.basename(asset));
}
// Keep the pinned Python 3.10 TOML fallback and its license package-shaped.
// CORE4_ASSETS above are flat modules; relative imports here require directories.
for (const relative of ["__init__.py", "tomli/__init__.py", "tomli/_parser.py", "tomli/_re.py", "tomli/_types.py", "tomli/py.typed", "tomli/LICENSE", "tomli/PIN.json"]) {
  const src = path.join(root, "scripts/_akasha_vendor", relative);
  const target = path.join(core4Target, "_akasha_vendor", relative);
  if (!fs.existsSync(src)) { fail++; console.log("  FAIL pinned TOML asset (missing) " + relative); continue; }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(src, target);
}
const frontendBuild = spawnSync(process.execPath, [path.join(root, "dev", "mosaic-v1", "build.mjs")], { cwd: root, encoding: "utf8" });
if (frontendBuild.status !== 0) {
  fail++;
  console.log(`  FAIL mosaic-v1 frontend: ${String(frontendBuild.stderr || frontendBuild.stdout).trim()}`);
} else {
  const frontendSource = path.join(root, "dev", "mosaic-v1", "dist");
  const frontendTarget = path.join(dist, "mosaic-v1");
  fs.rmSync(frontendTarget, { recursive: true, force: true });
  fs.cpSync(frontendSource, frontendTarget, { recursive: true });
  console.log(`  COPY mosaic-v1 frontend (${fs.readdirSync(frontendTarget).length} file(s))`);
}
if (!fail) {
  const describe = spawnSync("git", ["-C", root, "describe", "--always", "--dirty", "--broken"], { encoding: "utf8" });
  if (describe.status !== 0 || !String(describe.stdout).trim()) {
    fail++;
    console.log(`  FAIL build metadata: git describe failed (${String(describe.stderr || "").trim()})`);
  } else {
    const bundles = Object.fromEntries(fs.readdirSync(dist).filter((name) => name.endsWith(".cjs")).sort().map((name) => [
      name,
      createHash("sha256").update(fs.readFileSync(path.join(dist, name))).digest("hex").toUpperCase(),
    ]));
    const sourceField = (field) => {
      const r = spawnSync("git", ["-C", root, "show", "-s", `--format=${field}`, "HEAD"], { encoding: "utf8" });
      if (r.status !== 0) throw new Error("BUILD_SOURCE_IDENTITY_UNAVAILABLE");
      return r.stdout.trim();
    };
    const metadata = deterministicMetadata({
      packageVersion: JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version,
      sourceCommit: sourceField("%H"), sourceTree: sourceField("%T"),
      commitEpoch: sourceField("%ct"), sourceDateEpoch: process.env.SOURCE_DATE_EPOCH,
      bundles,
    });
    fs.writeFileSync(path.join(dist, "akasha-build-metadata-v1.json"), JSON.stringify(metadata, null, 2) + "\n");
    console.log(`  STAMP akasha-build-metadata-v1.json (${Object.keys(bundles).length} bundle SHA(s))`);
    const packageManifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    const componentRows = Object.keys({ ...(packageManifest.dependencies || {}), ...(packageManifest.optionalDependencies || {}) })
      .sort()
      .map((name) => {
        const installedManifestPath = path.join(root, "node_modules", ...name.split("/"), "package.json");
        if (!fs.existsSync(installedManifestPath)) throw new Error(`SBOM_RUNTIME_DEPENDENCY_MISSING: ${name}`);
        const installedManifest = JSON.parse(fs.readFileSync(installedManifestPath, "utf8"));
        const license = typeof installedManifest.license === "string" ? installedManifest.license : "NOASSERTION";
        return {
          type: "library",
          name,
          version: String(installedManifest.version),
          licenses: [{ license: { ...(license === "NOASSERTION" ? { name: license } : { id: license }) } }],
          purl: `pkg:npm/${encodeURIComponent(name)}@${encodeURIComponent(String(installedManifest.version))}`,
        };
      });
    // Browser assets are vendored rather than installed through the root npm
    // dependency graph, so they must be represented explicitly in the SBOM.
    componentRows.push({
      type: "library",
      name: "three",
      version: "0.134.0",
      licenses: [{ license: { id: "MIT" } }],
      purl: "pkg:npm/three@0.134.0",
      properties: [
        { name: "akasha:distribution", value: "bundled-vendored" },
        { name: "akasha:shipped-assets", value: "dist/mosaic-v1/three.min.js;dist/mosaic-v1/OrbitControls.js" },
        { name: "akasha:upstream", value: "https://github.com/mrdoob/three.js" },
      ],
    });
    const sbom = {
      bomFormat: "CycloneDX",
      specVersion: "1.5",
      serialNumber: `urn:uuid:${createHash("sha256").update(`${packageManifest.name}@${packageManifest.version}`).digest("hex").slice(0, 8)}-0000-4000-8000-${createHash("sha256").update(JSON.stringify(componentRows)).digest("hex").slice(0, 12)}`,
      version: 1,
      metadata: { component: { type: "application", name: packageManifest.name, version: packageManifest.version, licenses: [{ license: { id: packageManifest.license } }] } },
      components: componentRows,
    };
    fs.writeFileSync(path.join(dist, "akasha-sbom.cdx.json"), JSON.stringify(sbom, null, 2) + "\n");
    console.log(`  STAMP akasha-sbom.cdx.json (${componentRows.length} runtime component(s))`);
  }
}
if (!fail) {
  const stamp = JSON.parse(fs.readFileSync(path.join(dist, "akasha-build-metadata-v1.json"), "utf8"));
  if (cleanSource() !== originalHead || stamp.sourceCommit !== originalHead || stamp.gitDescribe !== originalHead) {
    throw new Error("BUILD_SOURCE_MISMATCH");
  }
}
console.log(`\nbundles: OK=${ok} FAIL=${fail}`);
process.exitCode = fail ? 1 : 0;
