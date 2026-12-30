import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

// Flags are checked before anything runs: a mistyped or unknown flag fails instead of being ignored.
const FLAGS = new Set(["--full", "--real-repo"]);
const [tarballArg, ...flags] = process.argv.slice(2);
for (const flag of flags) if (!FLAGS.has(flag)) throw new Error(`UNKNOWN_FLAG:${flag} (known: ${[...FLAGS].join(", ")})`);
const tarball = path.resolve(tarballArg || "");
if (!fs.existsSync(tarball)) throw new Error(`TARBALL_NOT_FOUND:${tarball}`);
// A detached UI server started by this smoke is stopped before it exits, so no run leaves a server behind.
const startedServers = [];
const stopServers = () => { for (const pid of startedServers) { try { process.kill(pid); } catch {} } };
process.on("exit", stopServers);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-release-smoke-"));
const prefix = path.join(root, "prefix"); const home = path.join(root, "home");
fs.mkdirSync(home, { recursive: true });
const originalHome = process.env.USERPROFILE || process.env.HOME || os.homedir();
const env = {
  ...process.env,
  AKASHA_LEGACY_EDITS: "0",
  HOME: home,
  USERPROFILE: home,
  npm_config_cache: path.join(root, "npm-cache"),
  AKASHA_STATE_ROOT: path.join(root, "state"),
  AKASHA_EXTERNAL_STATE_ROOT: path.join(root, "state"),
};
for (const [name, directory] of [["RUSTUP_HOME", ".rustup"], ["CARGO_HOME", ".cargo"]]) {
  const inherited = process.env[name] || path.join(originalHome, directory);
  if (fs.existsSync(inherited)) env[name] = inherited;
}
const invoke = (command, args, input = undefined) => {
  const result = spawnSync(command, args, { cwd: root, env, input, encoding: "utf8", windowsHide: true, maxBuffer: 128 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.status}): ${String(result.error?.message || result.stderr || result.stdout).slice(-4000)}`);
  return String(result.stdout);
};
if (process.platform === "win32") invoke(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "npm.cmd", "install", "--prefix", prefix, "--ignore-scripts", tarball]);
else invoke("npm", ["install", "--prefix", prefix, "--ignore-scripts", tarball]);
const packageRoot = path.join(prefix, "node_modules", "akasha-cli"); const cli = path.join(packageRoot, "dist", "akasha-cli-v0.cjs");
if (!fs.existsSync(cli)) throw new Error("INSTALLED_CLI_MISSING");
const version = invoke(process.execPath, [cli, "--version"]).trim();
if (version !== JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")).version) throw new Error(`VERSION_MISMATCH:${version}`);
const help = invoke(process.execPath, [cli, "--help"]);
for (const verb of ["open", "mcp", "connect", "preview-patch", "custom"]) if (!help.includes(`akasha ${verb}`)) throw new Error(`PUBLIC_HELP_MISSING:${verb}`);
const rpc = [JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }), JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })].join("\n") + "\n";
const responses = invoke(process.execPath, [cli, "mcp", "--surface", "full", "--repo", root], rpc).trim().split(/\r?\n/).map(JSON.parse);
if (responses[0]?.result?.serverInfo?.version !== version) throw new Error("MCP_INITIALIZE_FAILED");
const tools = responses[1]?.result?.tools ?? [];
for (const name of ["akasha_init", "akasha_scan", "akasha_render", "akasha_discover"])
  if (!tools.some(t => t.name === name)) throw new Error("FULL_TOOL_MISSING:" + name);
if (tools.some(t => /^akasha_(preview|execute|verify)/.test(t.name))) throw new Error("FULL_EDITS_ENABLED");
for (const verb of ["preview", "execute", "verify", "preview-patch", "execute-patch", "verify-patch", "custom"]) {
  const result = spawnSync(process.execPath, [cli, verb], { cwd: root, env, encoding: "utf8" });
  if (result.status !== 2 || !result.stderr.includes("disabled")) throw new Error("LEGACY_NOT_DISABLED:" + verb);
}
env.AKASHA_LEGACY_EDITS = "1";
const legacy = invoke(process.execPath, [cli, "mcp", "--surface", "full", "--repo", root], rpc).trim().split(/\r?\n/).map(JSON.parse)[1].result.tools;
env.AKASHA_LEGACY_EDITS = "0";
for (const name of ["akasha_init", "akasha_scan", "akasha_render", "akasha_preview", "akasha_execute", "akasha_verify", "akasha_preview_patch", "akasha_preview_custom_operation"]) if (!legacy.some((row) => row.name === name)) throw new Error(`MCP_TOOL_MISSING:${name}`);
// The surface `akasha connect` registers: two tools whose schemas stay small enough to load every session.
const slim = invoke(process.execPath, [cli, "mcp"], rpc).trim().split(/\r?\n/).map(JSON.parse)[1]?.result?.tools ?? [];
if (slim.map((row) => row.name).join() !== "akasha_discover,akasha_scan") throw new Error(`MCP_DEFAULT_SURFACE:${slim.map((row) => row.name).join()}`);
if (JSON.stringify(slim).length > 12_000) throw new Error(`MCP_DEFAULT_SURFACE_TOO_LARGE:${JSON.stringify(slim).length}`);
const packagePaths = [];
const walk = (dir) => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { const absolute = path.join(dir, entry.name); if (entry.isDirectory()) walk(absolute); else packagePaths.push(path.relative(packageRoot, absolute).replaceAll("\\", "/")); } };
walk(packageRoot);
if (packagePaths.some((value) => /(^|\/)(audits|topology|\.akasha)(\/|$)/.test(value))) throw new Error("PACKAGE_DEAD_WEIGHT_FOUND");
if (!fs.existsSync(path.join(packageRoot, "dist", "akasha-sbom.cdx.json"))) throw new Error("SBOM_MISSING");
const doctor = JSON.parse(invoke(process.execPath, [cli, "doctor", "--json"]));
if (!doctor.ready || doctor.verdict !== "AKASHA_ENVIRONMENT_READY") throw new Error(`DOCTOR_FAILED:${doctor.verdict}`);
const connectorDryRuns = {};
for (const client of ["claude-code", "codex"]) {
  const row = JSON.parse(invoke(process.execPath, [cli, "connect", client, "--json"]));
  if (row.changed !== false || !["DRY_RUN", "CLIENT_NOT_INSTALLED"].includes(row.status)) throw new Error(`CONNECTOR_DRY_RUN_FAILED:${client}:${row.status}`);
  connectorDryRuns[client] = row.status;
}
let full = null;
if (process.argv.includes("--full")) {
  const demoSmoke = JSON.parse(invoke(process.execPath, [cli, "demo", "smoke", "--demo-home", path.join(root, "demo-smoke"), "--json"]));
  if (demoSmoke.marker !== "AKASHA_DEMO_BACKEND_FULL_SMOKE_PASS") throw new Error(`DEMO_CORE4_FAILED:${demoSmoke.marker}`);
  const demoStart = JSON.parse(invoke(process.execPath, [cli, "demo", "start", "--demo-home", path.join(root, "demo-start"), "--render", "--no-open", "--json"]));
  if (demoStart.status !== "READY" || !(demoStart.render?.projection?.counts?.fileTiles > 0) || !demoStart.indexId || !demoStart.render?.projection?.produced || demoStart.render?.scanTriggered) throw new Error(`DEMO_SCAN_RENDER_FAILED:${demoStart.status}`);
  if (demoStart.render?.ui?.serverPid) startedServers.push(demoStart.render.ui.serverPid);
  full = { demoCore4: demoSmoke.marker, demoIndex: demoStart.indexId, demoRender: demoStart.render.renderId, scanTriggeredDuringRender: demoStart.render.scanTriggered };
}
// --real-repo: clone the smallest pinned public TypeScript + Prisma repository of the boot corpus at its pinned
// commit, scan it with the installed package, and render it. The map must have files and data, and the
// expectation check must be clean.
let realRepo = null;
if (flags.includes("--real-repo")) {
  const lock = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "bench", "boot", "corpus.lock.json"), "utf8"));
  const pick = lock.repos.filter((r) => r.cell === "typescript|single|prisma").sort((a, b) => a.files - b.files)[0];
  if (!pick) throw new Error("REAL_REPO_NOT_IN_CORPUS");
  const repoDir = path.join(root, "real-repo");
  invoke("git", ["clone", "--quiet", `https://github.com/${pick.name}.git`, repoDir]);
  invoke("git", ["-C", repoDir, "-c", "advice.detachedHead=false", "checkout", "--quiet", pick.commit]);
  const head = invoke("git", ["-C", repoDir, "rev-parse", "HEAD"]).trim();
  if (head !== pick.commit) throw new Error(`REAL_REPO_NOT_AT_PIN:${head}`);
  const init = JSON.parse(invoke(process.execPath, [cli, "init", repoDir, "--json"]));
  if (!/^INDEX_READY/.test(String(init.status))) throw new Error(`REAL_REPO_INIT_FAILED:${init.status}`);
  const status = JSON.parse(invoke(process.execPath, [cli, "status", repoDir, "--json"]));
  const counts = status.mapCounts ?? {};
  if (status.repositoryIdentity?.commit !== pick.commit) throw new Error("REAL_REPO_STATUS_COMMIT_MISMATCH");
  if (!(counts.fileTiles > 0) || !(counts.dataStars > 0)) throw new Error(`REAL_REPO_EMPTY_MAP:${JSON.stringify(counts)}`);
  if (status.expectations?.status !== "ok") throw new Error(`REAL_REPO_EXPECTATIONS:${JSON.stringify(status.expectations?.codes)}`);
  const render = JSON.parse(invoke(process.execPath, [cli, "render", repoDir, "--no-open", "--json"]));
  if (render.ui?.serverPid) startedServers.push(render.ui.serverPid);
  if (render.status !== "READY") throw new Error(`REAL_REPO_RENDER_FAILED:${render.status}`);
  realRepo = { repository: pick.name, commit: head, initStatus: init.status, mapCounts: counts, expectations: status.expectations.status, renderStatus: render.status };
}
console.log(JSON.stringify({ verdict: "RELEASE_PACKAGE_SMOKE_PASS", version, installedRoot: packageRoot.replaceAll("\\", "/"), mcpTools: tools.length, packageFiles: packagePaths.length, cleanHome: home.replaceAll("\\", "/"), doctor: doctor.verdict, connectorDryRuns, full, realRepo }, null, 2));
