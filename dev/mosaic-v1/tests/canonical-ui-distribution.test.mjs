import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const here = path.resolve(import.meta.dirname, "..");
const root = path.resolve(here, "..", "..");
const dist = path.join(here, "dist");
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex").toUpperCase();
const required = [
  "index.html",
  "startup-hud-port.css",
  "yatra-one.woff2",
  "map-unpark-bootstrap.js",
  "map-unpark-renderer.js",
  "details-panel-v1.js",
  "operation-ui-v1.js",
  "akasha-map-renderer.v1.js",
  "flow-layout-v0.js",
  "calls-vein-renderer-v0.js",
  "canonical-ui-asset-manifest.json",
];

test("canonical UI manifest binds the complete packaged shell to akasha.ui.v1", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(dist, "canonical-ui-asset-manifest.json"), "utf8"));
  assert.equal(manifest.schemaVersion, "akasha.canonical_ui_asset_manifest.v1");
  assert.equal(manifest.uiBuildId, "akasha.ui.v1");
  assert.equal(manifest.packageVersion, JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version);
  const rows = new Map(manifest.assets.map((row) => [row.path, row]));
  for (const name of required.filter((entry) => entry !== "canonical-ui-asset-manifest.json")) {
    const bytes = fs.readFileSync(path.join(dist, name));
    assert.equal(rows.get(name)?.sha256, sha256(bytes), name);
    assert.equal(rows.get(name)?.bytes, bytes.length, name);
  }
});

test("startup shell and identity guard are part of authoring source and built HTML", () => {
  for (const rel of ["chrome/startup-hud-port.css", "vendor/yatra-one.woff2"]) assert.equal(fs.existsSync(path.join(here, rel)), true, rel);
  const html = fs.readFileSync(path.join(dist, "index.html"), "utf8");
  const bootstrap = fs.readFileSync(path.join(here, "src", "map-unpark-bootstrap.js"), "utf8");
  assert.match(html, /dataset\.akashaStartup="loading"/);
  assert.match(html, /dataset\.akashaUiBuild="akasha\.ui\.v1"/);
  assert.match(html, /startup-hud-port\.css\?v=[0-9A-F]{64}/);
  assert.match(bootstrap, /fetch\("\/api\/ui\/identity"/);
  assert.match(bootstrap, /UI_BUILD_ID_MISMATCH/);
});

test("static serving contract has strict 404s, fonts, and an identity endpoint", () => {
  const backend = fs.readFileSync(path.join(root, "scripts", "akasha-ui-backend-v0.ts"), "utf8");
  const devServer = fs.readFileSync(path.join(here, "serve.mjs"), "utf8");
  assert.match(backend, /frontend asset not found/);
  assert.match(devServer, /frontend asset not found/);
  assert.match(backend, /"\.ttf": "font\/ttf"/);
  assert.match(devServer, /"\.ttf": "font\/ttf"/);
  assert.match(backend, /url\.pathname === "\/api\/ui\/identity"/);
  assert.doesNotMatch(backend, /\? absolute : index/);
  assert.doesNotMatch(devServer, /\? file : path\.join\(dist, "index\.html"\)/);
});
