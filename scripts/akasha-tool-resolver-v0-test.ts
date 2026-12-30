// Tool resolution must not depend on the process cwd and must never let a probe install a toolchain.
// Reproduces vaultwarden: the repo pins rust-toolchain 1.100.0, which has no rust-analyzer component, while the
// default toolchain has one. Run from inside the repo, the rustup proxy picks the pinned toolchain and the probe
// fails (and, with auto-install on, downloads the pinned toolchain). The fake spawn below models that proxy.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveExecutable, resolveRustAnalyzer, type ResolverDeps } from "./lib/akasha-tool-resolver-v0";

const repo = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-resolver-repo-"));
fs.writeFileSync(path.join(repo, "rust-toolchain.toml"), '[toolchain]\nchannel = "1.100.0"\nprofile = "minimal"\n');
const outside = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-resolver-outside-"));
const emptyPath = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-resolver-path-"));
const env: NodeJS.ProcessEnv = { ...process.env, PATH: emptyPath, Path: emptyPath };

const RUSTUP = path.resolve("/fake/.cargo/bin/rustup.exe");
const PROXY_RA = path.resolve("/fake/.cargo/bin/rust-analyzer.exe");
const CARGO = path.resolve("/fake/.cargo/bin/cargo.exe");
const STABLE_RA = path.resolve("/fake/.rustup/toolchains/stable/bin/rust-analyzer.exe");
const PINNED_RA = path.resolve("/fake/.rustup/toolchains/1.95/bin/rust-analyzer.exe");

type Call = { command: string; args: string[]; cwd: string; autoInstall: string | undefined };
function fakeDeps(options: { pinnedHasAnalyzer: boolean; defaultHasAnalyzer: boolean }): { deps: ResolverDeps; calls: Call[] } {
  const calls: Call[] = [];
  const inRepo = (cwd: string) => path.resolve(cwd).toLowerCase().startsWith(path.resolve(repo).toLowerCase());
  const ok = (stdout: string) => ({ status: 0, stdout, stderr: "" });
  const fail = (stderr: string) => ({ status: 1, stdout: "", stderr });
  const deps: ResolverDeps = {
    exists: (file) => [RUSTUP, PROXY_RA, CARGO, STABLE_RA, PINNED_RA].includes(path.resolve(file)),
    spawn: (command, args, spawnOptions) => {
      const cwd = spawnOptions.cwd ?? process.cwd();
      calls.push({ command, args, cwd, autoInstall: spawnOptions.env?.RUSTUP_AUTO_INSTALL });
      const base = path.basename(command).toLowerCase();
      if (base === "where.exe" || base === "which") {
        const name = String(args[0]).toLowerCase().replace(/\.exe$/, "");
        if (name === "rustup") return ok(`${RUSTUP}\r\n`);
        if (name === "rust-analyzer") return ok(`${PROXY_RA}\r\n`);
        if (name === "cargo") return ok(`${CARGO}\r\n`);
        return fail("not found");
      }
      // A rustup proxy resolves the toolchain from its cwd: inside the repo it is the pinned one.
      const activeIsPinned = inRepo(cwd);
      const activeHasAnalyzer = activeIsPinned ? options.pinnedHasAnalyzer : options.defaultHasAnalyzer;
      if (path.resolve(command) === RUSTUP && args[0] === "which") {
        const explicit = args[1] === "--toolchain" ? args[2] : null;
        const hasAnalyzer = explicit === "1.100.0" ? options.pinnedHasAnalyzer : explicit ? false : activeHasAnalyzer;
        if (!hasAnalyzer) return fail("error: 'rust-analyzer' is not installed for the toolchain");
        return ok(`${explicit === "1.100.0" || activeIsPinned ? PINNED_RA : STABLE_RA}\r\n`);
      }
      if (path.resolve(command) === PROXY_RA) return activeHasAnalyzer ? ok("rust-analyzer 1.91.1 (ed61e7d 2025-11-07)") : fail("error: 'rust-analyzer' is not installed for the toolchain '1.100.0'");
      if (path.resolve(command) === STABLE_RA) return ok("rust-analyzer 1.91.1 (ed61e7d 2025-11-07)");
      if (path.resolve(command) === PINNED_RA) return ok("rust-analyzer 1.100.0 (pinned)");
      if (path.resolve(command) === CARGO) return ok(activeIsPinned ? "cargo 1.100.0" : "cargo 1.91.1");
      return fail(`unexpected command ${command}`);
    },
    probeCwd: outside,
  };
  return { deps, calls };
}

function assertProbesAreNeutral(calls: Call[], label: string): void {
  assert.ok(calls.length > 0, `${label}: resolver spawned nothing`);
  for (const call of calls) {
    assert.ok(!path.resolve(call.cwd).toLowerCase().startsWith(path.resolve(repo).toLowerCase()), `${label}: probe ${path.basename(call.command)} ${call.args.join(" ")} ran with cwd inside the repository (${call.cwd})`);
    assert.equal(call.autoInstall, "0", `${label}: probe ${path.basename(call.command)} ${call.args.join(" ")} ran without RUSTUP_AUTO_INSTALL=0`);
  }
}

const originalCwd = process.cwd();
try {
  // 1. Pinned toolchain lacks rust-analyzer: the default toolchain's analyzer is used and the fallback recorded,
  //    with the same answer from inside and outside the repo.
  const results = [];
  for (const cwd of [repo, outside]) {
    process.chdir(cwd);
    const { deps, calls } = fakeDeps({ pinnedHasAnalyzer: false, defaultHasAnalyzer: true });
    const resolved = resolveRustAnalyzer(repo, env, deps);
    assert.equal(resolved.status, "READY", `from ${cwd === repo ? "repo" : "outside"}: ${JSON.stringify(resolved)}`);
    assert.equal(resolved.path, STABLE_RA, "the real default-toolchain binary is returned, not the cwd-sensitive proxy");
    assert.match(String(resolved.version), /1\.91\.1/);
    assert.equal(resolved.fallback?.code, "RUST_ANALYZER_PINNED_TOOLCHAIN_COMPONENT_MISSING");
    assert.equal(resolved.fallback?.pinnedToolchain, "1.100.0");
    assert.match(String(resolved.fallback?.nextStep), /rustup component add rust-analyzer --toolchain 1\.100\.0/);
    assertProbesAreNeutral(calls, `rust-analyzer from ${cwd === repo ? "repo" : "outside"}`);
    results.push(resolved);
  }
  assert.deepEqual(results[0], results[1], "resolution must not depend on the process cwd");

  // 2. Pinned toolchain has rust-analyzer: it is used, no fallback.
  {
    process.chdir(repo);
    const { deps, calls } = fakeDeps({ pinnedHasAnalyzer: true, defaultHasAnalyzer: true });
    const resolved = resolveRustAnalyzer(repo, env, deps);
    assert.equal(resolved.status, "READY");
    assert.equal(resolved.path, PINNED_RA);
    assert.equal(resolved.provenance, "rustup:1.100.0");
    assert.equal(resolved.fallback ?? null, null);
    assertProbesAreNeutral(calls, "pinned analyzer");
  }

  // 3. No analyzer anywhere: BLOCKED, and the pinned toolchain is named so the next step can be exact.
  {
    process.chdir(repo);
    const { deps, calls } = fakeDeps({ pinnedHasAnalyzer: false, defaultHasAnalyzer: false });
    const resolved = resolveRustAnalyzer(repo, env, deps);
    assert.equal(resolved.status, "BLOCKED");
    assert.equal(resolved.reason, "RUST_ANALYZER_BINARY_MISSING");
    assert.equal(resolved.fallback?.pinnedToolchain, "1.100.0");
    assert.match(String(resolved.fallback?.nextStep), /rustup component add rust-analyzer --toolchain 1\.100\.0/);
    assertProbesAreNeutral(calls, "missing analyzer");
  }

  // 4. cargo/rustc version probes are the other auto-install trigger: same neutral cwd, auto-install off.
  {
    process.chdir(repo);
    const { deps, calls } = fakeDeps({ pinnedHasAnalyzer: false, defaultHasAnalyzer: true });
    const cargo = resolveExecutable("cargo", env, deps);
    assert.equal(cargo.status, "READY");
    assertProbesAreNeutral(calls, "cargo");
  }
} finally {
  process.chdir(originalCwd);
  for (const dir of [repo, outside, emptyPath]) fs.rmSync(dir, { recursive: true, force: true });
}
console.log("AKASHA_TOOL_RESOLVER_V0_PASS");
