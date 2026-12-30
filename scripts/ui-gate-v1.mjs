#!/usr/bin/env node
// UI gate: the UI server refuses a request without its session token or from another origin, and serves the UI this
// tree builds. It always rebuilds the UI and the CLI bundles from the current tree first, so a build left over from
// another commit can never satisfy it.
//   node scripts/ui-gate-v1.mjs
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TESTS = ["dev/mosaic-v1/tests/ui-server-origin-guard.test.mjs", "dev/mosaic-v1/tests/canonical-ui-distribution.test.mjs", "dev/mosaic-v1/tests/canonical-ui-live-serving.test.mjs"];

const build = spawnSync(process.execPath, ["scripts/build-akasha-cli-bundles-v0.mjs"], { cwd: root, stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
if (build.status !== 0) { console.error(`UI_GATE_BUILD_FAILED: the build exited ${build.status}`); process.exit(1); }
const tests = spawnSync(process.execPath, ["--test", ...TESTS], { cwd: root, stdio: "inherit", windowsHide: true });
console.log(JSON.stringify({ rebuilt: true, tests: TESTS.length, verdict: tests.status === 0 ? "UI_GATE_PASS" : "UI_GATE_FAIL" }));
process.exit(tests.status === 0 ? 0 : 1);
