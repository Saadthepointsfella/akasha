// The dogfood MCP resolver has no default repo: naming none is refused, and a named repo resolves only to its own
// promoted current.json. The fixture is written here, into a temporary folder; nothing outside this test is read.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveDogfoodCurrentSelection, validateDogfoodCurrent } from "./dogfood-serve-resolver-v0";

// No flag, no env: the generic per-target mode, never a dogfood repo.
assert.deepEqual(resolveDogfoodCurrentSelection([], {}), { mode: "generic" });

// --dogfood alone names no repo and selects no file.
const bare = resolveDogfoodCurrentSelection(["--dogfood"], {});
assert.equal(bare.mode, "dogfood");
assert.equal(bare.source, "none");
assert.equal(bare.currentPath, undefined, "no current.json is chosen when no repo is named");

// Priority: --current > --repo-id > env current > env repo id.
const env = { AKASHA_DOGFOOD_CURRENT: "env/current.json", AKASHA_DOGFOOD_REPO_ID: "env-repo" };
assert.equal(resolveDogfoodCurrentSelection(["--current", "a/current.json", "--repo-id", "b"], env).source, "flag_current");
assert.equal(resolveDogfoodCurrentSelection(["--repo-id", "sample-app"], env).currentPath, "topology/dogfood/repos/sample-app/current.json");
assert.equal(resolveDogfoodCurrentSelection([], env).source, "env_current");
assert.equal(resolveDogfoodCurrentSelection([], { AKASHA_DOGFOOD_REPO_ID: "sample-app" }).repoId, "sample-app");

// A named repo that was never promoted fails loud with a structured error.
const missing = validateDogfoodCurrent("topology/dogfood/repos/sample-app/current.json", { repoId: "sample-app" });
assert.equal(missing.ok, false);
if (!missing.ok) assert.equal(missing.error.error, "AKASHA_MCP_CURRENT_NOT_FOUND");

// A synthetic promoted repo validates and is the only thing served.
const base = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-dogfood-nodefault-"));
try {
  const runRoot = path.join(base, "runs", "run-1");
  fs.mkdirSync(runRoot, { recursive: true });
  const currentFile = path.join(base, "current.json");
  fs.writeFileSync(currentFile, JSON.stringify({
    repoId: "sample-app", scanRunId: "run-1", status: "succeeded", canPresentAsCompleteGraph: false,
    source: { commitSha: "0000000000000000000000000000000000000000" }, paths: { runRoot },
  }));
  const ok = validateDogfoodCurrent(currentFile, { allowExternal: true });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  if (ok.ok) assert.equal(ok.repoId, "sample-app");
  const outside = validateDogfoodCurrent(currentFile);
  assert.equal(outside.ok, false, "a current.json outside the dogfood root needs --allow-external-current");
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}
console.log("DOGFOOD_SERVE_NO_DEFAULT_V1_PASS");
