// Boot contract v1: no boot stage may hang or exit 0 without a printed status. Each stage has a time limit and a
// typed outcome; a boot that cannot finish (old Node, a missing runtime, a repository too large for the deadline)
// is refused before any minutes are spent; a scan phase over its budget is stopped with its own code; every boot
// verb prints JSON with --json, one human status line without it, and sets its exit code from that status.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BOOT_STAGES, bootPreflight, diskSpaceDiagnostic, nodeVersionDiagnostic, predictedScanMs, repoSizeDiagnostic, scanStageBudgetsMs, toolchainDiagnostics, DEFAULT_SCAN_DEADLINE_MS,
} from "./lib/boot-contract-v1";
import { publicScan } from "./akasha-public-runtime-v0";

const ROOT = path.resolve(__dirname, "..");
const zero = { typescript: 0, python: 0, rust: 0 };
const READY = { status: "READY", reason: null, version: "3.12.0" };
const MISSING = (reason: string) => ({ status: "BLOCKED", reason, version: null });

// 1. The stage table names every boot stage with a limit and its typed codes.
{
  const stages = BOOT_STAGES.map((row) => row.stage);
  for (const stage of ["cli preflight", "scan child (init/scan/rescan)", "scan phases", "render pack compile", "UI server start", "UI page boot"]) assert.ok(stages.includes(stage), stage);
  for (const row of BOOT_STAGES) { assert.ok(row.limit.length > 0, row.stage); assert.ok(row.codes.length > 0, row.stage); }
  const codes = BOOT_STAGES.flatMap((row) => row.codes);
  for (const code of ["NODE_VERSION_UNSUPPORTED", "PYTHON_RUNTIME_MISSING", "RUST_SEMANTIC_TOOLCHAIN_UNAVAILABLE", "REPO_TOO_LARGE", "DISK_SPACE_LOW", "SCAN_STAGE_OVER_BUDGET", "UI_PAGE_NOT_SETTLED", "UI_PORT_IN_USE", "UI_SERVER_START_TIMEOUT"]) assert.ok(codes.includes(code), code);
}

// 2. Toolchain: Node older than the engines floor, a missing Python for Python sources, cargo/rustc for Rust sources.
{
  assert.equal(nodeVersionDiagnostic("v16.20.2")?.code, "NODE_VERSION_UNSUPPORTED");
  assert.ok(nodeVersionDiagnostic("v16.20.2")?.nextStep);
  assert.equal(nodeVersionDiagnostic("v20.20.2")?.code, "NODE_VERSION_UNSUPPORTED", "Node 20 is below the engines floor");
  assert.equal(nodeVersionDiagnostic("22.0.0"), null);
  const tools = toolchainDiagnostics({ sourceFiles: { ...zero, python: 12, rust: 3 }, python: MISSING("PYTHON_RUNTIME_MISSING"), cargo: MISSING("CARGO_MISSING"), rustc: READY });
  assert.deepEqual(tools.map((row) => row.code), ["PYTHON_RUNTIME_MISSING", "RUST_SEMANTIC_TOOLCHAIN_UNAVAILABLE"]);
  assert.ok(tools.every((row) => row.nextStep));
  assert.deepEqual(toolchainDiagnostics({ sourceFiles: { ...zero, typescript: 5 }, python: MISSING("PYTHON_RUNTIME_MISSING"), cargo: null, rustc: null }), [], "no Python sources, no Python requirement");
  // Python-only repo without Python: refused. TypeScript beside it: proceeds with the diagnostic.
  const base = { nodeVersion: "22.0.0", trackedFiles: 20, deadlineMs: DEFAULT_SCAN_DEADLINE_MS, cargo: READY, rustc: READY };
  assert.equal(bootPreflight({ ...base, sourceFiles: { ...zero, python: 12 }, python: MISSING("PYTHON_RUNTIME_MISSING") }).verdict, "REFUSE");
  const mixed = bootPreflight({ ...base, sourceFiles: { ...zero, python: 12, typescript: 4 }, python: MISSING("PYTHON_RUNTIME_MISSING") });
  assert.equal(mixed.verdict, "PROCEED");
  assert.deepEqual(mixed.diagnostics.map((row) => row.code), ["PYTHON_RUNTIME_MISSING"]);
}

// 3. Too large: the scan's own per-file budgets against the deadline. 28,800 TypeScript files fit in 2 h; one more does not.
{
  assert.equal(predictedScanMs({ ...zero, typescript: 28_800 }), DEFAULT_SCAN_DEADLINE_MS);
  assert.equal(repoSizeDiagnostic({ sourceFiles: { ...zero, typescript: 28_800 }, trackedFiles: 30_000, deadlineMs: DEFAULT_SCAN_DEADLINE_MS }), null);
  const large = repoSizeDiagnostic({ sourceFiles: { ...zero, typescript: 28_801 }, trackedFiles: 30_000, deadlineMs: DEFAULT_SCAN_DEADLINE_MS });
  assert.equal(large?.code, "REPO_TOO_LARGE");
  assert.match(String(large?.nextStep), /--timeout \d+h/);
  assert.equal(repoSizeDiagnostic({ sourceFiles: { ...zero, rust: 4_801 }, trackedFiles: 5_000, deadlineMs: DEFAULT_SCAN_DEADLINE_MS })?.code, "REPO_TOO_LARGE");
  // Disk: paperclip (174 MB of TypeScript source) wrote about 10 GB of scan state. A volume with less room than the
  // estimate is refused before the scan starts, instead of failing a builder halfway with the disk full.
  const GB = 1024 ** 3;
  assert.equal(diskSpaceDiagnostic({ sourceBytes: 174e6, freeBytes: 20 * GB, stateRoot: "/state" }), null);
  const full = diskSpaceDiagnostic({ sourceBytes: 174e6, freeBytes: 2 * GB, stateRoot: "/state" });
  assert.equal(full?.code, "DISK_SPACE_LOW");
  assert.match(String(full?.nextStep), /AKASHA_STATE_ROOT/);
  assert.equal(diskSpaceDiagnostic({ sourceBytes: 174e6, freeBytes: null, stateRoot: "/state" }), null, "unknown free space never refuses");
  const diskBase = { nodeVersion: "22.0.0", trackedFiles: 20, deadlineMs: DEFAULT_SCAN_DEADLINE_MS, python: READY, cargo: READY, rustc: READY, sourceFiles: { ...zero, typescript: 4 } };
  assert.equal(bootPreflight({ ...diskBase, sourceBytes: 174e6, freeBytes: 2 * GB, stateRoot: "/state" }).verdict, "REFUSE");
  assert.equal(bootPreflight({ ...diskBase, sourceBytes: 1e6, freeBytes: 2 * GB, stateRoot: "/state" }).verdict, "PROCEED");
  const budgets = scanStageBudgetsMs({ ...zero, typescript: 5_000 });
  for (const phase of ["source_resolve", "detection", "data_dispatch", "language_substrate", "calls_postpass", "scan_expectations", "render_pack"]) assert.ok(budgets[phase]! > 0, phase);
  assert.equal(scanStageBudgetsMs({ ...zero }, 2).detection, 2 * scanStageBudgetsMs({ ...zero }).detection!);
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-boot-"));
const put = (root: string, relative: string, text: string): void => { const file = path.join(root, relative); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const gitRepo = (name: string, files: Record<string, string>): string => {
  const repo = path.join(scratch, name); fs.mkdirSync(repo);
  for (const [relative, text] of Object.entries(files)) put(repo, relative, text);
  for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]]) assert.equal(spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" }).status, 0);
  return repo;
};
const cli = (args: string[], env: NodeJS.ProcessEnv, cwd: string) => {
  const run = spawnSync(process.execPath, ["--import", "tsx", path.join(ROOT, "scripts", "akasha-cli-entry-v0.ts"), ...args], { encoding: "utf8", env, cwd: ROOT, timeout: 240_000 });
  return { status: run.status, stdout: String(run.stdout ?? ""), stderr: String(run.stderr ?? ""), cwd };
};
const humanLines = (stdout: string): string[] => stdout.split(/\r?\n/).filter((line) => line.trim() && !line.startsWith(" "));
try {
  const stateRoot = path.join(scratch, "state");
  const env = { ...process.env, AKASHA_STATE_ROOT: stateRoot };

  // 4. A repository too large for the deadline is refused before the scan child starts.
  const tsFiles = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`src/f${i}.ts`, `export const f${i} = () => ${i};\n`]));
  const large = gitRepo("large", { "package.json": "{\"name\":\"large\"}\n", ...tsFiles });
  const started = Date.now();
  const refused: any = publicScan({ repo: large, env, timeoutMs: 60_000 });
  assert.ok(Date.now() - started < 30_000, "refused before spending minutes");
  assert.equal(refused.status, "FAILED");
  assert.equal(refused.repositoryStatus, "FAILED");
  assert.equal(refused.diagnostics[0]?.code, "REPO_TOO_LARGE");
  assert.ok(refused.diagnostics[0]?.nextStep);
  assert.ok(!fs.existsSync(path.join(refused.runRoot, "scan-diagnostics", "phase-progress.v0.ndjson")), "no scan phase ran");

  // 5. A Python-only repository without a usable Python is refused with the runtime's code and next step.
  const python = gitRepo("python", { "pyproject.toml": "[project]\nname='p'\n", "pkg/a.py": "def f():\n    return g()\n\ndef g():\n    return 1\n" });
  const noPython: any = publicScan({ repo: python, env: { ...env, AKASHA_PYTHON_PATH: path.join(scratch, "no-such-python.exe") } });
  assert.equal(noPython.status, "FAILED");
  assert.equal(noPython.diagnostics[0]?.code, "PYTHON_RUNTIME_MISSING");

  // 6. A scan phase over its budget is stopped by the watchdog, even while the scan's main thread is blocked.
  const watchdogProbe = path.join(scratch, "watchdog-probe.ts");
  const probeRun = path.join(scratch, "probe-run");
  fs.writeFileSync(watchdogProbe, [
    `import fs from "node:fs"; import path from "node:path";`,
    `import { startStageWatchdog } from ${JSON.stringify(path.join(ROOT, "scripts", "lib", "scan-stage-watchdog-v1.ts").replaceAll("\\", "/"))};`,
    `const runRoot = process.argv[2]!; fs.mkdirSync(path.join(runRoot, "scan-diagnostics"), { recursive: true });`,
    `startStageWatchdog({ runRoot, budgets: { detection: 300 }, pollMs: 100 });`,
    `fs.appendFileSync(path.join(runRoot, "scan-diagnostics", "phase-progress.v0.ndjson"), JSON.stringify({ phase: "detection", event: "enter", ts: new Date().toISOString() }) + "\\n");`,
    `const until = Date.now() + 20_000; while (Date.now() < until) { /* a blocked main thread, like spawnSync */ }`,
    `console.log("NOT_STOPPED");`,
  ].join("\n"));
  const probeStarted = Date.now();
  const probe = spawnSync(process.execPath, ["--import", "tsx", watchdogProbe, probeRun], { encoding: "utf8", cwd: ROOT, timeout: 60_000 });
  assert.ok(!String(probe.stdout).includes("NOT_STOPPED"), "the blocked process was stopped");
  assert.ok(Date.now() - probeStarted < 15_000, "stopped near its budget, not at the end of the blocking work");
  const overrun = JSON.parse(fs.readFileSync(path.join(probeRun, "scan-diagnostics", "stage-overrun.v1.json"), "utf8"));
  assert.equal(overrun.code, "SCAN_STAGE_OVER_BUDGET");
  assert.equal(overrun.phase, "detection");
  assert.equal(overrun.budgetMs, 300);

  // 7. Through publicScan, a phase over budget ends the index TIMED_OUT with SCAN_STAGE_OVER_BUDGET and its next step.
  const small = gitRepo("small", { "package.json": "{\"name\":\"small\"}\n", "tsconfig.json": "{\"compilerOptions\":{\"strict\":true}}\n", "src/a.ts": "export function a() { return b(); }\nexport function b() { return 1; }\n" });
  const overBudget: any = publicScan({ repo: small, env: { ...env, AKASHA_SCAN_STAGE_BUDGETS_MS: JSON.stringify({ language_substrate: 1 }) } });
  assert.equal(overBudget.repositoryStatus, "TIMED_OUT", JSON.stringify(overBudget.diagnostics));
  assert.equal(overBudget.diagnostics[0]?.code, "SCAN_STAGE_OVER_BUDGET");
  assert.equal(overBudget.diagnostics[0]?.phase, "language_substrate");
  assert.ok(overBudget.diagnostics[0]?.nextStep);

  // 8. Every boot verb: JSON with --json, one human status line without it, exit code from the status.
  const fresh = gitRepo("fresh", { "package.json": "{\"name\":\"fresh\"}\n", "src/a.ts": "export const a = 1;\n" });
  const statusHuman = cli(["status", fresh], env, fresh);
  assert.equal(humanLines(statusHuman.stdout).length, 1, statusHuman.stdout);
  assert.match(statusHuman.stdout, /^Akasha status: .*no index/);
  assert.equal(statusHuman.status, 2, "no index is not a ready status");
  const statusJson = cli(["status", fresh, "--json"], env, fresh);
  assert.equal(JSON.parse(statusJson.stdout).schemaVersion, "akasha.public_status.v0");
  assert.equal(statusJson.status, 2);

  const initRefused = cli(["init", large, "--timeout", "1m"], env, large);
  assert.match(humanLines(initRefused.stdout)[0] ?? "", /REPO_TOO_LARGE/, initRefused.stdout + initRefused.stderr);
  assert.equal(initRefused.status, 3, "a refused boot exits with the FAILED terminal code");
  const initJson = cli(["init", large, "--timeout", "1m", "--json"], env, large);
  assert.equal(JSON.parse(initJson.stdout).index.diagnostics[0].code, "REPO_TOO_LARGE");
  assert.equal(initJson.status, 3);

  const doctorHuman = cli(["doctor", "--repo", fresh], env, fresh);
  assert.equal(humanLines(doctorHuman.stdout).length, 1, doctorHuman.stdout);
  assert.match(doctorHuman.stdout, /^Akasha doctor: AKASHA_ENVIRONMENT_(READY|NEEDS_SETUP)/);
  assert.equal(doctorHuman.status, /NEEDS_SETUP/.test(doctorHuman.stdout) ? 2 : 0);
  const doctorJson = cli(["doctor", "--repo", fresh, "--json"], env, fresh);
  assert.equal(JSON.parse(doctorJson.stdout).schemaVersion, "akasha.agent_doctor.v0");

  const renderHuman = cli(["render", fresh, "--no-open", "--port", "47911"], env, fresh);
  assert.match(renderHuman.stderr + renderHuman.stdout, /INDEX_NOT_FOUND/);
  assert.notEqual(renderHuman.status, 0);
  const renderJson = cli(["render", fresh, "--no-open", "--port", "47911", "--json"], env, fresh);
  assert.equal(JSON.parse(renderJson.stdout).code, "INDEX_NOT_FOUND");
  assert.notEqual(renderJson.status, 0);

  // 9. UI start and render acknowledgement failures are typed codes, never lowercase prose or an unbounded wait.
  const backend = fs.readFileSync(path.join(ROOT, "scripts", "akasha-ui-backend-v0.ts"), "utf8");
  const failedReasons = [...backend.matchAll(/status: "failed"[^)]*?reason: ([`"])([^`"]*)/g)].map((match) => match[2]!);
  assert.ok(failedReasons.length >= 5);
  for (const reason of failedReasons) assert.match(reason, /^UI_[A-Z_]+/, reason);
  const runtime = fs.readFileSync(path.join(ROOT, "scripts", "akasha-public-runtime-v0.ts"), "utf8");
  assert.match(runtime, /fetch\(new URL\("\/api\/root", ui\.ui_url\), \{[^}]*\bsignal: AbortSignal\.timeout\(/, "render acknowledgement has a deadline");
  console.log(JSON.stringify({ verdict: "BOOT_CONTRACT_V1_PASS", stages: BOOT_STAGES.length }, null, 2));
} finally { fs.rmSync(scratch, { recursive: true, force: true }); }
