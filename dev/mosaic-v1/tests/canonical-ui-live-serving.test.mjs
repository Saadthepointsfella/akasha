import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, "..", "..", "..");
const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-canonical-ui-state-"));
process.env.AKASHA_STATE_ROOT = stateRoot;
process.env.AKASHA_EXTERNAL_STATE_ROOT = stateRoot;
const { AkashaUiBackend } = require(path.join(root, "dist", "akasha-ui-backend-v0.cjs"));
const request = (url, extra = {}) => new Promise((resolve, reject) => {
  const call = http.get(url, { agent: false, headers: { connection: "close", ...extra } }, (response) => {
    const chunks = [];
    response.on("data", (chunk) => chunks.push(chunk));
    response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
  });
  call.on("error", reject);
});

test("packaged backend serves identity, CSS and font while missing assets stay 404", async (t) => {
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-canonical-ui-"));
  const backend = new AkashaUiBackend({ repoPath, host: "127.0.0.1", port: 0, noOpen: true, agentMode: true });
  const listening = await backend.listen();
  t.after(async () => { await backend.close(); fs.rmSync(repoPath, { recursive: true, force: true }); fs.rmSync(stateRoot, { recursive: true, force: true }); });

  const identityResponse = await request(`${listening.url}/api/ui/identity`, { "x-akasha-token": backend.sessionToken });
  assert.equal(identityResponse.status, 200);
  const identity = JSON.parse(identityResponse.body.toString("utf8"));
  assert.equal(identity.uiBuildId, "akasha.ui.v1");
  assert.match(identity.assetManifestSha256, /^[0-9A-F]{64}$/);

  for (const [name, contentType] of [["startup-hud-port.css", "text/css"], ["yatra-one.woff2", "font/woff2"]]) {
    const response = await request(`${listening.url}/${name}`);
    assert.equal(response.status, 200, name);
    assert.match(response.headers["content-type"] || "", new RegExp(contentType));
    assert.equal(response.headers["x-akasha-ui-build-id"], "akasha.ui.v1");
    assert.equal(response.headers["x-akasha-ui-manifest-sha256"], identity.assetManifestSha256);
  }

  const missing = await request(`${listening.url}/definitely-missing.css`);
  assert.equal(missing.status, 404);
  assert.match(missing.headers["content-type"] || "", /^text\/plain/);
  assert.doesNotMatch(missing.body.toString("utf8"), /<!DOCTYPE html>/i);
});
