#!/usr/bin/env node
// The release smoke must do what its flags say.
//   node scripts/release-package-smoke-flags-v1-test.mjs                  flag parsing only
//   node scripts/release-package-smoke-flags-v1-test.mjs <smoke-output>   also check a `--real-repo` run's output
// 1. An unknown or mistyped flag fails before anything runs, so a flag can never be silently ignored.
// 2. Given the JSON a `--real-repo` run printed, the real repository was cloned at the commit pinned in
//    bench/boot/corpus.lock.json, scanned, and rendered, with files and data on the map.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const smoke = path.join(import.meta.dirname, "release-package-smoke-v1.mjs");
const run = (...args) => spawnSync(process.execPath, [smoke, ...args], { encoding: "utf8" });

const typo = run("no-such.tgz", "--real-repos");
assert.notEqual(typo.status, 0, "a mistyped flag must fail");
assert.match(typo.stderr, /UNKNOWN_FLAG:--real-repos/, "the failure names the unknown flag");
const known = run("no-such.tgz", "--real-repo");
assert.notEqual(known.status, 0);
assert.match(known.stderr, /TARBALL_NOT_FOUND/, "a known flag passes parsing and reaches the tarball check");

const output = process.argv[2];
if (output) {
  const text = fs.readFileSync(output, "utf8");
  const result = JSON.parse(text.slice(text.indexOf("{")));
  assert.equal(result.verdict, "RELEASE_PACKAGE_SMOKE_PASS");
  assert.ok(result.realRepo, "--real-repo ran no real repository (realRepo is missing from the smoke output)");
  const lock = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "bench", "boot", "corpus.lock.json"), "utf8"));
  const pin = lock.repos.find((r) => r.name === result.realRepo.repository);
  assert.ok(pin, `the real repository ${result.realRepo.repository} is not pinned in the boot corpus`);
  assert.equal(result.realRepo.commit, pin.commit, "the real repository was not scanned at its pinned commit");
  assert.ok(result.realRepo.mapCounts.fileTiles > 0 && result.realRepo.mapCounts.dataStars > 0, "the real repository's map is empty");
  assert.equal(result.realRepo.expectations, "ok");
  assert.equal(result.realRepo.renderStatus, "READY");
}
console.log(output ? "RELEASE_PACKAGE_SMOKE_REAL_REPO_V1_PASS" : "RELEASE_PACKAGE_SMOKE_FLAGS_V1_PASS");
