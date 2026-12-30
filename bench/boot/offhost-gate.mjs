// Gate: loading the UI makes zero requests off the server's own host. Starts the packaged UI server on a scan,
// opens the page in headless Chromium, waits for the map, and lists every request whose host is not 127.0.0.1.
//   node bench/boot/offhost-gate.mjs --repo <repo> --run <runRoot>
// Needs Playwright: set AKASHA_PLAYWRIGHT_FROM to a folder where `npm i playwright` was run (AKASHA_CHROMIUM optional).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const repo = arg("--repo"), run = arg("--run");
if (!repo || !run) { console.error("usage: node bench/boot/offhost-gate.mjs --repo <repo> --run <runRoot>"); process.exit(2); }
const root = path.resolve(import.meta.dirname, "..", "..");
const require = createRequire(import.meta.url);
const PW_FROM = process.env.AKASHA_PLAYWRIGHT_FROM || process.cwd();
const pw = createRequire(path.join(PW_FROM, "package.json"))("playwright");
const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-offhost-state-"));
process.env.AKASHA_STATE_ROOT = stateRoot; process.env.AKASHA_EXTERNAL_STATE_ROOT = stateRoot;
// The backend finds its frontend through AKASHA_DIST_DIR (packaged commands set it), never through the cwd, so the
// gate works from any folder.
process.env.AKASHA_DIST_DIR = path.join(root, "dist");
const { AkashaUiBackend } = require(path.join(root, "dist", "akasha-ui-backend-v0.cjs"));

const backend = new AkashaUiBackend({ repoPath: path.resolve(repo), runRoot: path.resolve(run), host: "127.0.0.1", port: 0, noOpen: true, agentMode: true });
const { url } = await backend.listen();
const browser = await pw.chromium.launch({ headless: true, executablePath: process.env.AKASHA_CHROMIUM || undefined });
const requests = [], failures = [];
try {
  const page = await browser.newPage();
  page.on("request", (r) => requests.push(r.url()));
  page.on("requestfailed", (r) => failures.push(`${r.url()} ${r.failure()?.errorText}`));
  await page.goto(url, { waitUntil: "networkidle", timeout: 120_000 });
  await page.waitForFunction(() => ["ready", "degraded", "error"].includes(document.documentElement.dataset.akashaStartup), null, { timeout: 120_000 }).catch(() => {});
  await page.waitForTimeout(3000);
  const startup = await page.evaluate(() => document.documentElement.dataset.akashaStartup);
  const fonts = await page.evaluate(async () => { await document.fonts.ready; return [...document.fonts].filter((f) => f.status === "loaded").map((f) => `${f.family}`).filter((v, i, a) => a.indexOf(v) === i); });
  const offHost = requests.filter((u) => { try { const h = new URL(u); return !["data:", "blob:"].includes(h.protocol) && h.hostname !== "127.0.0.1"; } catch { return true; } });
  const apiForbidden = failures.filter((f) => / 403/.test(f));
  console.log(JSON.stringify({ url, startup, requests: requests.length, offHost: offHost.length, offHostUrls: offHost, failures, fontsLoaded: fonts }, null, 2));
  // A page that never reached a startup state did not load the map: that is a failure, not a clean result.
  const loaded = ["ready", "settled", "degraded"].includes(startup);
  if (!loaded) console.error(`OFFHOST_GATE_MAP_NOT_LOADED: startup=${startup} after ${requests.length} request(s)`);
  process.exitCode = loaded && offHost.length === 0 && apiForbidden.length === 0 ? 0 : 1;
} finally { await browser.close(); await backend.close(); fs.rmSync(stateRoot, { recursive: true, force: true }); }
