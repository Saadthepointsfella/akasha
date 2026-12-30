#!/usr/bin/env node
// Release gate on the ARTIFACT, not the checkout: pack the tarball, install it into an empty folder, scan a fixture
// repository with the installed CLI, and require INDEX_READY with context packets built.
//   node scripts/release-artifact-gate-v1.mjs [--tarball <file.tgz>] [--refs <n>] [--keep]
// --tarball tests an existing tarball (an earlier export, say) instead of packing this checkout.
// The fixture is fixtures/prisma-basic (accepted DATA rays, so a render pack and context packets are due) plus
// generated TypeScript sized so the scan's merged references file passes V8's string limit (~512 MiB): a reader
// that loads a substrate file as one string fails there, as the export did on documenso (600 MB of references).
// The gate refuses to pass if the fixture did not cross that size, so it cannot go green on a fixture too small
// to show the defect.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
const STRING_LIMIT = 0x1fffffe8; // V8's longest string, in UTF-16 code units; one ASCII byte is one unit
const REFS = Number(opt("--refs") ?? 220000); // about 2.8 KB per merged reference row: ~600 MB
const win = process.platform === "win32";
const work = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-artifact-gate-"));
const checks = [];
const check = (name, pass, detail) => { checks.push({ name, pass, detail }); console.error(`${pass ? "PASS" : "FAIL"} ${name}: ${detail}`); };
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, shell: win && (cmd === "npm" || /\.cmd$/i.test(cmd)), ...opts }); // Windows runs npm and .cmd shims only through a shell
const finish = (extra = {}) => {
  const pass = checks.length > 0 && checks.every((c) => c.pass);
  console.log(JSON.stringify({ schemaVersion: "akasha.release_artifact_gate.v1", verdict: pass ? "ARTIFACT_GATE_PASS" : "ARTIFACT_GATE_FAIL", checks, work: argv.includes("--keep") ? work : null, ...extra }, null, 1));
  if (!argv.includes("--keep")) fs.rmSync(work, { recursive: true, force: true });
  process.exit(pass ? 0 : 1);
};

// 1. The tarball: packed from this checkout (prepack builds the bundles and runs the hygiene gate), or given.
let tgz = opt("--tarball") ? path.resolve(opt("--tarball")) : null;
if (!tgz) {
  const r = run("npm", ["pack", "--pack-destination", work], { cwd: ROOT });
  tgz = fs.readdirSync(work).filter((f) => f.endsWith(".tgz")).map((f) => path.join(work, f))[0] ?? null;
  check("pack", r.status === 0 && !!tgz, tgz ? path.basename(tgz) : String(r.stderr).slice(-300));
  if (!tgz) finish();
}

// 2. Install into an empty prefix: the CLI that runs below is the installed one, with nothing from this checkout.
const prefix = path.join(work, "prefix"); fs.mkdirSync(prefix);
const inst = run("npm", ["install", "-g", "--no-audit", "--no-fund", "--prefix", prefix, tgz], { cwd: work });
const bin = win ? path.join(prefix, "akasha.cmd") : path.join(prefix, "bin", "akasha");
check("install", inst.status === 0 && fs.existsSync(bin), inst.status === 0 ? "into an empty prefix" : String(inst.stderr).slice(-300));
if (!fs.existsSync(bin)) finish();

// 3. The fixture, outside the package root, committed so the scan is pinned.
const repo = path.join(work, "fixture");
fs.cpSync(path.join(ROOT, "fixtures", "prisma-basic"), repo, { recursive: true });
fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "artifact-gate-fixture", version: "1.0.0", private: true }, null, 1));
fs.writeFileSync(path.join(repo, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: false, target: "ES2020", module: "commonjs" }, include: ["src"] }, null, 1));
const load = path.join(repo, "src", "load"); fs.mkdirSync(load, { recursive: true });
const NAME = "sharedValueReferencedFromEveryArtifactGateLoadModuleToGrowTheReferencesFile";
fs.writeFileSync(path.join(load, "shared.ts"), `export const ${NAME} = 1;\n\nexport function artifactGateSharedHelper(): number {\n  return ${NAME};\n}\n`);
const PER_FILE = 2000, FILES = Math.ceil(REFS / PER_FILE);
for (let f = 0; f < FILES; f++) {
  const n = String(f).padStart(4, "0");
  const body = Array.from({ length: PER_FILE }, () => `  total += ${NAME};`).join("\n");
  fs.writeFileSync(path.join(load, `artifact-gate-load-module-${n}.ts`), `import { ${NAME}, artifactGateSharedHelper } from "./shared";\n\n// one proven cross-file call per module: a scan with no proven calls ends TOPOLOGY_ONLY, not READY\nexport function artifactGateLoadFunction${n}(): number {\n  let total = artifactGateSharedHelper();\n${body}\n  return total;\n}\n`);
}
for (const a of [["init", "-q", "."], ["config", "user.email", "artifact-gate@akasha.invalid"], ["config", "user.name", "Akasha Artifact Gate"], ["add", "."], ["commit", "-q", "-m", "artifact gate fixture"]]) { const g = run("git", a, { cwd: repo }); if (g.status !== 0) { check("fixture commit", false, `git ${a[0]}: ${String(g.stderr).slice(-200)}`); finish(); } }

// 4. Scan with the installed CLI into an empty state folder.
const state = path.join(work, "state");
const t0 = Date.now();
const scan = run(bin, ["init", "--json"], { cwd: repo, timeout: 60 * 60 * 1000, env: { ...process.env, AKASHA_STATE_ROOT: state, AKASHA_DISABLE_UI_AUTOSTART: "1" } });
let init = null; try { init = JSON.parse(scan.stdout); } catch { /* not JSON */ }
const seconds = Math.round((Date.now() - t0) / 1000);
if (!init) { check("scan", false, `no JSON from akasha init (exit ${scan.status}): ${String(scan.stderr).slice(-300)}`); finish({ seconds }); }

// 5. What the scan must show.
const runRoot = init.index?.runRoot ?? init.inspection?.runRoot ?? (() => { const runs = path.join(state, "repos"); for (const r of fs.readdirSync(runs)) { const d = path.join(runs, r, "index", "runs"); if (fs.existsSync(d)) return path.join(d, fs.readdirSync(d)[0]); } return null; })();
const refs = runRoot ? path.join(runRoot, "language-substrate", "typescript", "merged", "v1", "language_references.ndjson") : null;
const refBytes = refs && fs.existsSync(refs) ? fs.statSync(refs).size : 0;
check("fixture crosses the string limit", refBytes > STRING_LIMIT, `merged references ${refBytes} bytes, limit ${STRING_LIMIT}${refBytes > STRING_LIMIT ? "" : "; raise --refs"}`);
check("INDEX_READY", String(init.status).startsWith("INDEX_READY"), `status ${init.status}`);
const blocked = (init.index?.diagnostics ?? []).filter((d) => /BLOCKED|FAIL/.test(String(d.code)));
check("no blocked lane", blocked.length === 0, blocked.length ? blocked.map((d) => `${d.code}: ${String(d.message).slice(0, 200)}`).join(" | ") : "none");
const manifest = runRoot ? path.join(runRoot, "context-packets", "context-packet-manifest.v0.json") : null;
const packets = manifest && fs.existsSync(manifest) ? fs.readdirSync(path.dirname(manifest)).filter((f) => f.endsWith(".json")).length : 0;
check("context packets built", packets > 0, manifest && fs.existsSync(manifest) ? `${packets} packet files` : "no context-packets/context-packet-manifest.v0.json in the run");
finish({ tarball: path.basename(tgz), seconds, referencesBytes: refBytes });
