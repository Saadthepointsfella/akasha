#!/usr/bin/env node
// A leftover build never satisfies the UI gate: plant an outdated UI page and server bundle, run the gate, and
// require that both were rebuilt from the tree and the gate passed on the rebuilt files.
//   node scripts/ui-gate-v1-test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STALE = "STALE-BUILD-PLANTED-BY-ui-gate-v1-test";
const planted = [path.join(root, "dev", "mosaic-v1", "dist", "index.html"), path.join(root, "dist", "akasha-ui-backend-v0.cjs")];
for (const file of planted) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `// ${STALE}\n`); }

const gate = spawnSync(process.execPath, ["scripts/ui-gate-v1.mjs"], { cwd: root, encoding: "utf8", windowsHide: true, maxBuffer: 1 << 26 });
assert.equal(gate.status, 0, `the gate failed after rebuilding:\n${gate.stdout.slice(-3000)}\n${gate.stderr.slice(-3000)}`);
for (const file of planted) assert.ok(!fs.readFileSync(file, "utf8").includes(STALE), `${path.relative(root, file)} is still the planted outdated build`);
assert.match(gate.stdout, /"verdict":"UI_GATE_PASS"/);
console.log("ui-gate-v1-test: PASS");
