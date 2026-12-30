// A read-only run root resists edits, but its owner can always delete it. A scan or test must never leave files
// the same user cannot remove (it used to deny DELETE and DELETE_CHILD on Windows and chmod directories 0555).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { enforceRunRootReadOnly } from "./akasha-ui-backend-v0";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-readonly-run-"));
const runRoot = path.join(base, "run");
fs.mkdirSync(path.join(runRoot, "calls", "v1"), { recursive: true });
fs.writeFileSync(path.join(runRoot, "repo-scan-manifest.v0.json"), "{}\n");
fs.writeFileSync(path.join(runRoot, "calls", "v1", "calls_edges.ndjson"), "{}\n");

const first = enforceRunRootReadOnly(runRoot);
assert.equal(first.enforced, true);

// Read-only: an existing file cannot be changed (on every OS); a new file cannot be added (Windows ACL).
assert.throws(() => fs.writeFileSync(path.join(runRoot, "calls", "v1", "calls_edges.ndjson"), "changed\n"), "an existing file cannot be rewritten");
assert.throws(() => fs.appendFileSync(path.join(runRoot, "repo-scan-manifest.v0.json"), "x"), "an existing file cannot be appended to");
if (process.platform === "win32") assert.throws(() => fs.writeFileSync(path.join(runRoot, "added.txt"), "x"), "no file can be added on Windows");

// Idempotent: enforcing again changes nothing and still leaves the tree deletable.
enforceRunRootReadOnly(runRoot);

// An older run root that denied DELETE/DELETE_CHILD is narrowed when it is enforced again.
if (process.platform === "win32") {
  const user = String(spawnSync("whoami", [], { encoding: "utf8" }).stdout).trim();
  const legacy = path.join(base, "legacy");
  fs.mkdirSync(path.join(legacy, "sub"), { recursive: true });
  fs.writeFileSync(path.join(legacy, "sub", "f.txt"), "x");
  const deny = spawnSync("icacls", [legacy, "/deny", `${user}:(OI)(CI)(WD,AD,WEA,WA,DC,DE)`], { encoding: "utf8", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
  assert.equal(deny.status, 0, String(deny.stderr || deny.stdout));
  assert.throws(() => fs.rmSync(legacy, { recursive: true, force: true }), "the old guard left an undeletable tree");
  enforceRunRootReadOnly(legacy);
  assert.throws(() => fs.writeFileSync(path.join(legacy, "sub", "f.txt"), "y"), "still read-only after narrowing");
  fs.rmSync(legacy, { recursive: true, force: true });
  assert.equal(fs.existsSync(legacy), false, "the narrowed tree deletes with an ordinary recursive remove");
}

// The owner deletes the whole run root with an ordinary recursive remove: no ACL or mode change needed.
fs.rmSync(runRoot, { recursive: true, force: true });
assert.equal(fs.existsSync(runRoot), false, "the read-only run root is deletable by its owner");
assert.match(first.detail, /delete stays allowed|directories=0755/, "the guard says delete stays allowed");
fs.rmSync(base, { recursive: true, force: true });
console.log("RUN_ROOT_READONLY_DELETABLE_V1_PASS");
