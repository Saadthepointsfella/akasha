// The local UI server talks only to its own page: every /api route and event stream needs this run's session
// token (an HttpOnly, SameSite=Strict cookie set with the page), and requests whose Host, Origin or
// Sec-Fetch-Site is not the server's own are refused. Other web pages cannot read from it or act through it.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, "..", "..", "..");
const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-ui-guard-state-"));
process.env.AKASHA_STATE_ROOT = stateRoot;
process.env.AKASHA_EXTERNAL_STATE_ROOT = stateRoot;
const { AkashaUiBackend } = require(path.join(root, "dist", "akasha-ui-backend-v0.cjs"));

// Raw HTTP so the test controls Host, Origin and Sec-Fetch-Site exactly. Event streams stay open: settle on headers.
const send = (port, method, pathname, headers = {}) => new Promise((resolve, reject) => {
  const call = http.request({ hostname: "127.0.0.1", port, path: pathname, method, agent: false, headers: { connection: "close", ...(method === "POST" ? { "content-type": "application/json" } : {}), ...headers } }, (response) => {
    const chunks = [];
    if (String(response.headers["content-type"] || "").startsWith("text/event-stream")) { resolve({ status: response.statusCode, headers: response.headers, body: "" }); response.destroy(); return; }
    response.on("data", (chunk) => chunks.push(chunk));
    response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }));
  });
  call.on("error", reject);
  call.end(method === "POST" ? "{}" : undefined);
});

const ROUTES = [
  ["GET", "/api/health"], ["GET", "/api/root"], ["GET", "/api/ui/identity"], ["GET", "/api/render-pack"], ["GET", "/api/understand/journeys"],
  ["POST", "/api/root/activate"], ["POST", "/api/rescan"], ["POST", "/api/chat"], ["POST", "/api/operations/preview"],
  ["GET", "/api/rescan/events"], ["GET", "/api/operations/events"],
];

test("another origin, another site, a foreign Host or a missing token gets 403; the page's own cookie works", async (t) => {
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-ui-guard-"));
  const backend = new AkashaUiBackend({ repoPath, host: "127.0.0.1", port: 0, noOpen: true, agentMode: true });
  const { url, port } = await backend.listen();
  t.after(async () => { await backend.close(); fs.rmSync(repoPath, { recursive: true, force: true }); fs.rmSync(stateRoot, { recursive: true, force: true }); });
  const own = `127.0.0.1:${port}`;

  const page = await send(port, "GET", "/", { host: own });
  assert.equal(page.status, 200);
  const setCookie = String([].concat(page.headers["set-cookie"] || [])[0] || "");
  assert.match(setCookie, /HttpOnly/); assert.match(setCookie, /SameSite=Strict/);
  const cookie = setCookie.split(";")[0];
  assert.equal(cookie.split("=")[1], backend.sessionToken, "the page carries this run's token");
  assert.equal(await send(port, "GET", "/", { host: "evil.example:80" }).then((r) => r.status), 403, "DNS-rebinding Host is refused, page included");

  const original = process.env.AKASHA_LEGACY_EDITS;
  t.after(() => {
    if (original === undefined) delete process.env.AKASHA_LEGACY_EDITS;
    else process.env.AKASHA_LEGACY_EDITS = original;
  });
  delete process.env.AKASHA_LEGACY_EDITS;
  for (const verb of ["preview", "execute", "verify", "preview-patch", "execute-patch", "verify-patch"]) {
    const blocked = await send(port, "POST", "/api/operations/" + verb, { host: own, origin: url, "sec-fetch-site": "same-origin", cookie });
    assert.equal(blocked.status, 403);
    assert.equal(JSON.parse(blocked.body).error, "legacy_edits_disabled");
  }
  for (const [method, pathname] of ROUTES) {
    // Keep testing real authorized previews with the legacy surface explicitly enabled.
    if (pathname === "/api/operations/preview") process.env.AKASHA_LEGACY_EDITS = "1";
    else delete process.env.AKASHA_LEGACY_EDITS;
    const label = `${method} ${pathname}`;
    const ok = await send(port, method, pathname, { host: own, origin: url, "sec-fetch-site": "same-origin", cookie });
    assert.notEqual(ok.status, 403, `${label}: the UI itself (same origin, its cookie) is not refused (got ${ok.status} ${ok.body.slice(0, 120)})`);
    const refused = async (headers, code, why) => {
      const r = await send(port, method, pathname, headers);
      assert.equal(r.status, 403, `${label}: ${why}`);
      assert.equal(JSON.parse(r.body).error, code, `${label}: ${why}`);
    };
    await refused({ host: own, origin: "https://evil.example", cookie }, "ORIGIN_NOT_ALLOWED", "another origin, even with the cookie");
    await refused({ host: own, origin: "http://127.0.0.1:1", cookie }, "ORIGIN_NOT_ALLOWED", "another local port is another origin");
    await refused({ host: own, "sec-fetch-site": "cross-site", cookie }, "CROSS_SITE_REQUEST", "a cross-site subresource request without Origin");
    await refused({ host: own }, "SESSION_TOKEN_REQUIRED", "no token");
    await refused({ host: own, cookie: `akasha_session_${port}=${"0".repeat(64)}` }, "SESSION_TOKEN_REQUIRED", "a wrong token");
    await refused({ host: `evil.example:${port}`, "x-akasha-token": backend.sessionToken }, "HOST_NOT_ALLOWED", "a foreign Host, even with the token");
  }
  assert.equal(await send(port, "GET", "/api/health", { host: own, "x-akasha-token": backend.sessionToken }).then((r) => r.status), 200, "local tools send the token as a header");
});
