#!/usr/bin/env node
// Secrets check: run detect-secrets against the reviewed baseline (.secrets.baseline). Every finding in the
// baseline was reviewed (hashes, fixture tokens, detection regexes); only a new finding fails this check.
//   node scripts/secrets-check-v1.mjs
// The scanner (detect-secrets 1.5.0) comes from DETECT_SECRETS_HOOK, or a private virtual environment this script
// creates under the OS temp folder; it never installs into the global Python.
// To accept a reviewed new finding: detect-secrets scan --baseline .secrets.baseline, then audit it.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const VERSION = "1.5.0";
function scannerHook() {
  if (process.env.DETECT_SECRETS_HOOK) return process.env.DETECT_SECRETS_HOOK;
  const venv = path.join(os.tmpdir(), `akasha-detect-secrets-${VERSION}`);
  const bin = path.join(venv, process.platform === "win32" ? "Scripts" : "bin");
  const hook = path.join(bin, process.platform === "win32" ? "detect-secrets-hook.exe" : "detect-secrets-hook");
  if (fs.existsSync(hook)) return hook;
  const python = process.platform === "win32" ? "python" : "python3";
  const made = spawnSync(python, ["-m", "venv", venv], { stdio: "inherit" });
  const pip = spawnSync(path.join(bin, process.platform === "win32" ? "python.exe" : "python"), ["-m", "pip", "install", "--quiet", `detect-secrets==${VERSION}`], { stdio: "inherit" });
  if (made.status !== 0 || pip.status !== 0 || !fs.existsSync(hook)) { console.error(`SECRETS_CHECK_TOOL_MISSING: could not install detect-secrets ${VERSION} into ${venv}`); process.exit(2); }
  return hook;
}

const hook = scannerHook();
const files = spawnSync("git", ["ls-files"], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout.trim().split("\n")
  .filter((f) => f && f !== "pnpm-lock.yaml" && !/\.(woff2|ttf|png|wasm|ico)$/.test(f));
let failed = false;
// Batches keep each command line under the Windows limit.
for (let i = 0; i < files.length; i += 40) {
  const run = spawnSync(hook, ["--baseline", ".secrets.baseline", ...files.slice(i, i + 40)], { encoding: "utf8" });
  if (run.error) { console.error(`SECRETS_CHECK_TOOL_MISSING: ${run.error.message}`); process.exit(2); }
  if (run.status !== 0) { failed = true; process.stdout.write(run.stdout); process.stderr.write(run.stderr); }
}
console.log(JSON.stringify({ files: files.length, verdict: failed ? "NEW_SECRET_FINDINGS" : "SECRETS_BASELINE_CLEAN" }));
process.exit(failed ? 1 : 0);
