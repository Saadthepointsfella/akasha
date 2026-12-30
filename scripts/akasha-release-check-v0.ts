#!/usr/bin/env tsx
// UX-FIX-WAVE-V0 / FIX 1c — RELEASE CHECK. Dev-only (never shipped): it is the gate that makes the
// audit's top three classes structurally unshippable.
//
//   (a) every package name we tell a user to INSTALL resolves on the registry
//   (b) every in-package file path we EMIT or WRITE is actually in the packed tarball
//   (c) no emitted string carries a dev-script / workspace / tsx shape
//
// (b) is the check that would have caught the live-hook defect on day one: the hook command pointed at
// `scripts/akasha-live-v0.mjs`, which the tarball does not contain, so live silently never fired.
//
//   pnpm akasha:release-check:v0            (or: tsx scripts/akasha-release-check-v0.ts)
//   ... --allow-unpublished-self            tolerate OUR OWN name being unpublished (pre-publish state)
//   ... --offline                           skip registry resolution, report it as SKIPPED (never a pass)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { FORBIDDEN_EMISSION_PATTERNS, findEmissionViolations } from "./lib/akasha-command-emitter-v0";

const ROOT = process.cwd();
const argv = process.argv.slice(2);
const OFFLINE = argv.includes("--offline");
const ALLOW_UNPUBLISHED_SELF = argv.includes("--allow-unpublished-self");
const slash = (p: string) => p.replace(/\\/g, "/");

type Finding = { check: "a_package_resolves" | "b_file_in_tarball" | "c_no_dev_script" | "d_manifest_v1_stamp" | "e_live_backend_assets" | "f_render_pack_v1"; severity: "FAIL" | "SKIPPED"; where: string; detail: string };
const findings: Finding[] = [];
const log = (s: string) => console.log(s);

// ---------- tarball contents ----------
function tarballFiles(): string[] {
  const r = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: ROOT, encoding: "utf8", shell: process.platform === "win32", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error("npm pack --dry-run failed: " + String(r.stderr || "").slice(-400));
  const json = JSON.parse(String(r.stdout).slice(String(r.stdout).indexOf("[")));
  return (json?.[0]?.files ?? []).map((f: any) => slash(String(f.path)));
}

// ---------- run the real CLI and capture everything it says ----------
function fixture(): string {
  // Package qualification fixtures must never live under the package root: a prior run must not
  // silently alter the next `npm pack` inventory or deterministic artifact identity.
  const releaseScratch = path.join(os.tmpdir(), "akasha-release-check-v0");
  fs.mkdirSync(releaseScratch, { recursive: true });
  const dir = fs.mkdtempSync(path.join(releaseScratch, "akasha-relcheck-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "relcheck-fixture", version: "1.0.0", dependencies: { "@supabase/supabase-js": "1.0.0" } }, null, 2));
  fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ include: ["src"] }, null, 2));
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export function helper(): number { return 1; }\nexport function useHelper(): number { return helper(); }\nexport async function users(supabase: any) { return supabase.from(\"users\").select(\"*\"); }\n");
  fs.writeFileSync(path.join(dir, "app.py"), "def helper():\n    return 1\n\ndef use_helper():\n    return helper()\n");
  fs.mkdirSync(path.join(dir, "migrations"), { recursive: true });
  fs.writeFileSync(path.join(dir, "migrations", "001_create_users.sql"), "CREATE TABLE users (id text PRIMARY KEY, email text NOT NULL);\n");
  fs.writeFileSync(path.join(dir, ".gitignore"), ".akasha/\n");
  spawnSync("git", ["init", "-q", "."], { cwd: dir, encoding: "utf8" });
  spawnSync("git", ["config", "user.email", "release-check@akasha.invalid"], { cwd: dir, encoding: "utf8" });
  spawnSync("git", ["config", "user.name", "Akasha Release Check"], { cwd: dir, encoding: "utf8" });
  spawnSync("git", ["add", "."], { cwd: dir, encoding: "utf8" });
  const committed = spawnSync("git", ["commit", "-q", "-m", "release check fixture"], { cwd: dir, encoding: "utf8" });
  if (committed.status !== 0) throw new Error("release-check fixture commit failed: " + String(committed.stderr || ""));
  return dir;
}

// --bin lets the gate be pointed at another build (used to PROVE it catches the historical live-hook
// defect by running it against the pre-fix bundle).
const binArg = argv.indexOf("--bin");
const BIN = binArg >= 0 ? path.resolve(argv[binArg + 1]!) : path.join(ROOT, "dist", "akasha-cli-v0.cjs");
const BIN_DIST = path.dirname(BIN);
function runCli(args: string[], cwd: string): { out: string; code: number | null } {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8", maxBuffer: 1 << 28, timeout: 10 * 60 * 1000, env: { ...process.env, AKASHA_DIST_DIR: BIN_DIST, AKASHA_DISABLE_UI_AUTOSTART: "1", AKASHA_DISABLE_BACKGROUND_SCAN: "1" } });
  return { out: String(r.stdout || "") + String(r.stderr || ""), code: r.status };
}

function main(): void {
  if (!fs.existsSync(BIN)) throw new Error(`missing ${slash(BIN)} — run the bundle build first`);
  const files = tarballFiles();
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  log(`  tarball: ${files.length} file(s); package ${pkg.name}@${pkg.version}`);
  for (const required of ["dist/akasha-ui-backend-v0.cjs", "dist/akasha-repo-agent-mcp-v0.cjs", "dist/akasha-repo-agent-system-prompt.v0.md", "dist/akasha-repo-agent-system-prompt.v1.md", "dist/akasha-repo-agent-system-prompt.v2.md", "dist/akasha-repo-agent-system-prompt.v3.md", "dist/akasha-repo-agent-system-prompt.v4.md", "dist/ui-api.v0.json", "dist/ui-api.v0.1.json", "dist/ui-api.v0.2.json", "dist/ui-api.v0.2.1.json", "dist/ui-api.v0.2.2.json", "dist/ui-api.v0.2.3.json", "dist/ui-api.v0.2.4.json", "dist/ui-api.v0.2.5.json", "dist/ui-api.v0.2.6.json", "dist/render-pack.v1.json", "dist/akasha-render-pack-v1.cjs", "dist/mosaic-v1/index.html", "dist/mosaic-v1/akasha-live-ui.js", "dist/mosaic-v1/startup-hud-port.css", "dist/mosaic-v1/yatra-one.woff2", "dist/mosaic-v1/map-unpark-bootstrap.js", "dist/mosaic-v1/map-unpark-renderer.js", "dist/mosaic-v1/details-panel-v1.js", "dist/mosaic-v1/operation-ui-v1.js", "dist/mosaic-v1/canonical-ui-asset-manifest.json"]) {
    if (!files.includes(required)) findings.push({ check: "e_live_backend_assets", severity: "FAIL", where: required, detail: "live backend runtime asset missing from packed tarball" });
  }

  const dir = fixture();
  // Packed-build stamp proof: execute the actual packaged scan bundle over a committed clean fixture.
  // A source-only dev invocation does not satisfy this release gate.
  const scanBundle = path.join(BIN_DIST, "run-akasha-repo-scan-v0.cjs");
  const scanOut = path.join(dir, ".akasha", "topology", "release-check-v1");
  if (!fs.existsSync(scanBundle)) {
    findings.push({ check: "d_manifest_v1_stamp", severity: "FAIL", where: scanBundle, detail: "packed scan bundle missing" });
  } else {
    const scan = spawnSync(process.execPath, [scanBundle, "--", "--repo", dir, "--out", scanOut, "--python-scan-mode", "ast", "--rust-scan-mode", "no-install", "--no-install", "--no-ui-autoboot"], {
      cwd: dir, encoding: "utf8", maxBuffer: 1 << 28, timeout: 10 * 60 * 1000, env: { ...process.env, AKASHA_DIST_DIR: BIN_DIST },
    });
    const manifestPath = path.join(scanOut, "repo-scan-manifest.v0.json");
    let manifest: any = null;
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")); } catch { /* reported below */ }
    // The scan runner may return a typed nonzero status for a lower-tier fixture with no render pack;
    // the release invariant here is specifically that the packed writer still stamps the root honestly.
    const valid = manifest?.schemaVersion === "akasha.repo_scan_manifest.v1"
      && typeof manifest?.sourceCommit === "string"
      && manifest?.sourceDirty === false
      && typeof manifest?.capturedAt === "string"
      && typeof manifest?.pipelineVersion?.gitDescribe === "string"
      && /^[0-9A-F]{64}$/i.test(String(manifest?.pipelineVersion?.bundleSha256 ?? ""))
      && manifest?.pipelineVersion?.artifactKind === "cjs_bundle"
      && manifest?.machineReadable?.citable === true;
    if (!valid) findings.push({ check: "d_manifest_v1_stamp", severity: "FAIL", where: manifestPath, detail: `packed scan did not produce a citable v1 stamp (exit=${scan.status}; stderr=${String(scan.stderr || "").slice(-300)})` });
    else log(`  packed manifest v1: ${slash(manifestPath)} source=${manifest.sourceCommit} bundle=${manifest.pipelineVersion.bundleSha256}`);
    const renderManifestPath = path.join(scanOut, "render-pack", "v1", "render_pack_manifest.v1.json");
    let renderManifest: any = null; try { renderManifest = JSON.parse(fs.readFileSync(renderManifestPath, "utf8")); } catch { /* reported below */ }
    const renderValid = renderManifest?.schemaVersion === "akasha.render_pack_manifest.v1"
      && renderManifest?.compilerVersion === "render-projection-v0"
      && /^[0-9A-F]{64}$/.test(String(renderManifest?.sourceRootSha256 ?? ""))
      && renderManifest?.canPresentAsCompleteGraph === false
      && renderManifest?.honesty?.pureProjection === true;
    if (!renderValid) findings.push({ check: "f_render_pack_v1", severity: "FAIL", where: renderManifestPath, detail: "packed scan did not compile a deterministic render-pack v1 manifest" });
    else log(`  render pack v1: ${slash(renderManifestPath)} sourceRoot=${renderManifest.sourceRootSha256}`);
  }
  const surfaces: { label: string; text: string }[] = [];
  const invocations: string[][] = [
    [], ["--help"], ["init"], ["init", "--yes"], ["scan", "--status"], ["status"],
    ["doctor"], ["doctor", "--repo", "."], ["agent-scan", "--repo", "."],
    ["who-calls", "--help"], ["who-calls", "--file", "src/a.ts", "--line", "1"],
    ["who-calls"], ["summary"], ["nonexistent-verb"],
    ["live-doctor", "--yes"], ["live-log"], ["live-log", "--json"],
    ["ui", "--help"],
  ];
  for (const inv of invocations) {
    const { out } = runCli(inv, dir);
    surfaces.push({ label: `cli ${inv.join(" ") || "(bare)"}`, text: out });
  }
  // Files the CLI WRITES into the user's repo are user-facing surfaces too (this is where the live hook
  // command lives — the defect that made live inert).
  for (const rel of [".claude/settings.json", ".akasha/config.json", ".akasha/live.json", ".mcp.json"]) {
    const p = path.join(dir, rel);
    if (fs.existsSync(p)) surfaces.push({ label: `written ${rel}`, text: fs.readFileSync(p, "utf8") });
  }
  surfaces.push({ label: "README.md", text: fs.readFileSync(path.join(ROOT, "README.md"), "utf8") });
  for (const sk of files.filter((f) => f.startsWith("skills/") && f.endsWith(".md"))) {
    surfaces.push({ label: sk, text: fs.readFileSync(path.join(ROOT, sk), "utf8") });
  }

  // ---------- (c) no dev-script shapes ----------
  for (const s of surfaces) {
    for (const v of findEmissionViolations(s.text, s.label)) {
      findings.push({ check: "c_no_dev_script", severity: "FAIL", where: s.label, detail: `[${v.pattern}] ${firstLineContaining(s.text, v.value)}` });
    }
  }

  // ---------- (b) emitted in-package paths must be in the tarball ----------
  // Anchor on every spelling of "inside the package": the repo root, an installed node_modules copy, and
  // the package root of the bundle actually under test (so --bin builds are judged too).
  const pkgRootPatterns = [slash(ROOT), "node_modules/akasha-cli", slash(path.dirname(BIN_DIST))];
  const seen = new Set<string>();
  for (const s of surfaces) {
    for (const tok of s.text.match(/[A-Za-z]:[\\/][^\s"'`,;)]+|(?:\.\.?)?[\\/][^\s"'`,;)]+/g) ?? []) {
      // Strip JSON/shell escaping debris: a hook command inside settings.json arrives as
      // `node \"C:/…/x.mjs\"`, and slash() has already turned that trailing backslash into a slash.
      const t = slash(tok).replace(/[/\\"'`]+$/, "").replace(/[.,;:)]+$/, "");
      const anchor = pkgRootPatterns.find((p) => t.toLowerCase().includes(p.toLowerCase()));
      if (!anchor) continue;
      const rel = t.slice(t.toLowerCase().lastIndexOf(anchor.toLowerCase()) + anchor.length).replace(/^\//, "");
      if (!rel || rel.includes("*")) continue;
      if (/^\.tmp\/akasha-relcheck-[^/]+\//i.test(rel)) continue; // disposable release fixture, not an in-package path
      const key = s.label + "|" + rel;
      if (seen.has(key)) continue;
      seen.add(key);
      // Only judge paths that LOOK like shipped assets (have an extension); run roots/dirs are runtime.
      if (!/\.[a-z0-9]{1,5}$/i.test(rel)) continue;
      if (rel.startsWith(".akasha/") || rel.startsWith(".claude/") || rel.startsWith(".mcp")) continue; // user-repo artifacts
      if (!files.includes(rel)) {
        findings.push({ check: "b_file_in_tarball", severity: "FAIL", where: s.label, detail: `emits in-package path not present in the tarball: ${rel}` });
      }
    }
  }

  // ---------- (a) install-able package names must resolve ----------
  const named = new Set<string>();
  for (const s of surfaces) {
    for (const m of s.text.matchAll(/\b(?:npm\s+(?:install|i)(?:\s+-g|\s+--global)?|npx|pnpm\s+add|yarn\s+add)\s+((?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*)/gi)) {
      const name = m[1];
      if (!name || name.startsWith("-") || name === "." ) continue;
      named.add(name);
    }
  }
  log(`  install-able names referenced: ${[...named].join(", ") || "(none)"}`);
  for (const name of named) {
    if (OFFLINE) { findings.push({ check: "a_package_resolves", severity: "SKIPPED", where: name, detail: "--offline: registry resolution skipped (NOT a pass)" }); continue; }
    const r = spawnSync("npm", ["view", name, "version"], { encoding: "utf8", shell: process.platform === "win32", timeout: 60_000 });
    const resolved = r.status === 0 && String(r.stdout).trim().length > 0;
    if (resolved) continue;
    const isSelf = name === pkg.name;
    if (isSelf && ALLOW_UNPUBLISHED_SELF) {
      findings.push({ check: "a_package_resolves", severity: "SKIPPED", where: name, detail: "our own name is unpublished; tolerated by --allow-unpublished-self. PUBLISH BLOCKER until published." });
      continue;
    }
    findings.push({ check: "a_package_resolves", severity: "FAIL", where: name, detail: `does not resolve on the registry — we tell users to install a name they cannot install${isSelf ? " (this is our own package: publish it or stop advertising it)" : ""}` });
  }

  // ---------- report ----------
  const fails = findings.filter((f) => f.severity === "FAIL");
  const skips = findings.filter((f) => f.severity === "SKIPPED");
  log("");
  for (const f of [...fails, ...skips]) log(`  ${f.severity === "FAIL" ? "FAIL" : "SKIP"}  ${f.check}  ${f.where}\n        ${f.detail}`);
  log("");
  log(`  surfaces scanned: ${surfaces.length} · findings: ${fails.length} FAIL, ${skips.length} SKIPPED`);
  if (fails.length) { log("\nAKASHA_RELEASE_CHECK_FAIL\n"); process.exit(1); }
  log("\nAKASHA_RELEASE_CHECK_PASS" + (skips.length ? " (with SKIPPED checks — not a full pass)" : "") + "\n");
}

function firstLineContaining(text: string, needle: string): string {
  const line = text.split(/\r?\n/).find((l) => l.includes(needle.slice(0, 40)));
  return (line ?? needle).trim().slice(0, 180);
}

export { FORBIDDEN_EMISSION_PATTERNS };
main();
