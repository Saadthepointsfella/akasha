// In the packaged CLI every child the scan spawns runs as `node <dist>/<name>.cjs`, so each must be a
// `tsx scripts/<name>.ts` spawn with a bundle entry. Render-pack validation and context-packet assembly were
// pnpm script aliases: packaged mode turned them into a no-op returning `{}`, validation never passed, packets
// were never built, and every scan that rendered recorded framework:context-packet-generation as blocked.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const scan = fs.readFileSync(path.join(ROOT, "scripts/run-akasha-repo-scan-v0.ts"), "utf8");
const builder = fs.readFileSync(path.join(ROOT, "scripts/build-akasha-cli-bundles-v0.mjs"), "utf8");

const entriesBlock = /const ENTRIES = \[([\s\S]*?)\];/.exec(builder)?.[1];
assert.ok(entriesBlock, "the bundle builder declares ENTRIES");
const entries = new Set([...entriesBlock.matchAll(/"([^"]+)"/g)].map((match) => match[1]!));

const spawns = [...scan.matchAll(/pnpmSpawn\(\[\s*("[^"]*"|[A-Za-z_]\w*)\s*,\s*("[^"]*"|[A-Za-z_]\w*)/g)].map((match) => ({ first: match[1]!, second: match[2]! }));
assert.ok(spawns.length >= 10, `found the scan's child spawns (got ${spawns.length})`);
for (const { first, second } of spawns) {
  assert.equal(first, "\"tsx\"", `a scan child is a tsx script, not a pnpm alias the package cannot run: pnpmSpawn([${first}, ${second}, ...])`);
  const script = /^"scripts\/(.+)\.ts"$/.exec(second)?.[1];
  assert.ok(script, `a scan child names its script literally: ${second}`);
  assert.ok(entries.has(script), `scripts/${script}.ts is spawned by the scan but has no bundle in build-akasha-cli-bundles-v0.mjs ENTRIES`);
}
for (const script of ["validate-akasha-target-v0", "build-agent-context-packets"]) {
  assert.ok(spawns.some((row) => row.second === `"scripts/${script}.ts"`), `the scan runs ${script} as a bundled child`);
}

console.log("PACKAGED_SCAN_CHILDREN_V1_PASS");
