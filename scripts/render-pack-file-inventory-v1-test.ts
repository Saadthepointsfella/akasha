// A scan that indexed source files but produced no call edges and no DATA evidence is a topology-only map, not a
// refusal. Reproduces the boot corpus: songquanpeng/one-api, lingdu1234/axum_admin, louisgv/local.ai and others
// indexed hundreds of files (ts-morph base substrate) but the CALLS postpass was skipped (no semantic references), so
// no calls/v1 existed, the scan never compiled a render pack (hasRenderableEvidence was DATA rays || calls/v1 only)
// and `akasha render` refused with RENDER_PACK_NO_RENDERABLE_EVIDENCE.
// Run: tsx scripts/render-pack-file-inventory-v1-test.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileRenderPackV1 } from "./akasha-render-pack-v1";
import { indexedSourceFiles } from "./build-repo-render-pack-v0";

const pending = { repo: { safeRepoSlug: "inventory-only" }, sourceCommit: "0123456789abcdef0123456789abcdef01234567", sourceDirty: false, capturedAt: "2026-12-01T00:00:00.000Z", unknownCount: 0, unsupportedSurfaceCount: 0 };

function runRoot(files: Record<string, string[]>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-inventory-pack-"));
  fs.writeFileSync(path.join(root, "akasha-repo-source.v0.json"), JSON.stringify({ schemaVersion: "akasha.repo_source.v0", resolvedRepoInput: { sourceCommit: pending.sourceCommit, sourceDirty: false, capturedAt: pending.capturedAt } }));
  for (const [language, paths] of Object.entries(files)) {
    const dir = path.join(root, "language-substrate", language, "merged", "v1");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "language_files.ndjson"), paths.map((p) => JSON.stringify({ schemaVersion: "akasha.language_file.v0", fileId: `ts-base-file:${p}`, path: p, language, parseStatus: "parsed", sourceKind: "source" })).join("\n") + (paths.length ? "\n" : ""));
    fs.writeFileSync(path.join(dir, "merged_substrate_summary.json"), JSON.stringify({ syntaxEvidenceTier: "typescript_syntax", semanticEvidenceTier: "absent" }));
  }
  return root;
}

// 1. Indexed files, no CALLS, no DATA: the pack is a file-tile map of those files.
{
  const root = runRoot({ typescript: ["web/src/b.js", "web/src/a.js", "src/routes/+page.ts"], python: ["tools/gen.py"] });
  assert.deepEqual(indexedSourceFiles(root), ["src/routes/+page.ts", "tools/gen.py", "web/src/a.js", "web/src/b.js"]);
  const pack = compileRenderPackV1({ runRoot: root, allowPendingManifest: true, repoScanManifest: pending });
  assert.equal(pack.produced, true);
  assert.equal(pack.renderableEvidenceReason, "file_inventory");
  assert.equal(pack.counts.fileTiles, 4);
  assert.equal(pack.counts.callsEdges, 0);
  assert.equal(pack.counts.dataStars, 0);
  const renderRoot = path.join(root, "render-pack", "v1");
  const tiles = fs.readFileSync(path.join(renderRoot, "render_file_tiles.ndjson"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.deepEqual(tiles.map((tile) => tile.repo_relative_path), ["src/routes/+page.ts", "tools/gen.py", "web/src/a.js", "web/src/b.js"]);
  assert.ok(tiles.every((tile) => tile.render_kind === "file_tile" && tile.incoming_degree === 0 && tile.outgoing_degree === 0), "no call edges are invented");
  assert.equal(fs.readFileSync(path.join(renderRoot, "render_calls_edges.ndjson"), "utf8").trim(), "");
  const manifest = JSON.parse(fs.readFileSync(path.join(renderRoot, "render_pack_manifest.v1.json"), "utf8"));
  assert.ok(manifest.sourceArtifacts.some((row: any) => row.path === "language-substrate/typescript/merged/v1/language_files.ndjson"), "the inventory the tiles came from is a hashed source artifact");
  assert.equal(manifest.sectionCounts["render_file_tiles.ndjson"], 4);
  const summary = JSON.parse(fs.readFileSync(path.join(renderRoot, "render_pack_summary.json"), "utf8"));
  assert.equal(summary.file_tile_count, 4);
  assert.equal(summary.inventory_file_count, 4);
  fs.rmSync(root, { recursive: true, force: true });
}

// A module-level call has a location but no enclosing caller.
{
  const root = runRoot({ typescript: ["choose.ts"] });
  const dir = path.join(root, "calls/v1");
  fs.mkdirSync(dir, { recursive: true });
  const write = (site: object) => fs.writeFileSync(path.join(dir, "calls_abstains.ndjson"),
    JSON.stringify({ caller: null, callSite: site, reason: "caller_context_gap" }) + "\n");
  const render = () => compileRenderPackV1({ runRoot: root, allowPendingManifest: true, repoScanManifest: pending });
  write({ file: "choose.ts", startLine: 2 });
  const pack = render();
  assert.equal(pack.counts.fileTiles, 1);
  assert.equal(pack.counts.callsEdges, 0);
  assert.equal(pack.counts.callsAbstentions, 1);
  write({});
  assert.throws(render, /RENDER_PACK_NO_RENDERABLE_EVIDENCE/);
  fs.rmSync(root, { recursive: true, force: true });
}

// 2. Nothing indexed at all: still a typed refusal, never an empty map.
{
  const root = runRoot({ typescript: [] });
  assert.deepEqual(indexedSourceFiles(root), []);
  assert.throws(() => compileRenderPackV1({ runRoot: root, allowPendingManifest: true, repoScanManifest: pending }), /RENDER_PACK_NO_RENDERABLE_EVIDENCE/);
  fs.rmSync(root, { recursive: true, force: true });
}

console.log("render-pack-file-inventory-v1-test: ok");
