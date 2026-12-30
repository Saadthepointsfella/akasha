// Akasha Rust SCIP Runner v0 — produces the Rust SCIP `index.scip` via one of two interchangeable backends, so
// the SAME downstream consumer (build-rust-scip-substrate-v0) can run in Docker-less environments:
//   - host  (NEW): runs the host `rust-analyzer scip <repo>` directly, writing index.scip into the OUT dir
//                  (cwd=out, CARGO_TARGET_DIR out-of-repo) so the source repo is NOT mutated.
//   - docker (existing): delegates to build-rust-scip-index-repo-v0 (rust-analyzer scip inside rust:bookworm).
// This swaps only the SCIP *runner*, not indexing semantics — STEP 0 proved host output is consumed identically
// (substrateEvidenceTier=scip_rust, references>0). Bounded + honest: timeout → RUST_SCIP_HOST_TIMEOUT; cargo
// can't resolve → RUST_SCIP_HOST_BUILD_CONTEXT_FAILED; no global install; no source mutation.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { copyRepoToScratch, makeScratchDir, normalizeScipProjectRoot, fileContainsPath, gitPorcelain, RUST_SCIP_MUTATED_TARGET_REASON, RUST_SCIP_PATH_LEAK_REASON } from "./lib/rust-scip-scratch-isolation-v0";

const ROOT = process.cwd();
const resolveAbs = (p: string) => (path.isAbsolute(p) ? p : path.join(ROOT, p));
const rustAnalyzerCommand = (): string => process.env.AKASHA_RUST_ANALYZER_PATH || "rust-analyzer";

/** The rustup toolchain owning a real binary at `<RUSTUP_HOME>/toolchains/<name>/bin/<tool>`, else null (proxy/PATH).
 *  The resolver hands us that real binary, which, unlike the rustup proxy, does not set RUSTUP_TOOLCHAIN for its
 *  children: rust-analyzer's nested cargo/rustc would then follow the repo's rust-toolchain.toml, and when that pin
 *  has no usable cargo (the resolver's RUST_ANALYZER_PINNED_TOOLCHAIN_COMPONENT_MISSING fallback) `cargo metadata`
 *  fails and the index silently keeps only workspace crates. */
export function owningRustupToolchain(binary: string): string | null {
  const parts = path.resolve(binary).split(/[\\/]+/);
  const n = parts.length;
  return n >= 4 && parts[n - 2]!.toLowerCase() === "bin" && parts[n - 4]!.toLowerCase() === "toolchains" ? parts[n - 3]! : null;
}

export type RustScipRunnerMode = "auto" | "host" | "docker";
export type RustScipBackend = "host" | "docker";
export type RustScipRunnerResult = {
  schemaVersion: "akasha.rust_scip_runner.v0";
  requestedRunner: RustScipRunnerMode;
  backend: RustScipBackend | null;
  ok: boolean;
  indexPath: string | null;
  indexBytes: number;
  durationMs: number | null;
  blockerCode: string | null;
  diagnostics: string[];
};

export type RustScipRunnerProbes = {
  hostScipAvailable: () => boolean;   // `rust-analyzer scip --help` works (subcommand present)
  dockerAvailable: () => boolean;     // docker daemon reachable
};
function defaultProbes(timeoutMs: number): RustScipRunnerProbes {
  const ok = (cmd: string, args: string[]) => { try { spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"] }); return true; } catch { return false; } };
  // hostScipAvailable: rust-analyzer present AND `scip` subcommand recognized (exit 0 on --help).
  const hostScip = () => { try { const r = spawnSync(rustAnalyzerCommand(), ["scip", "--help"], { encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"] }); return r.status === 0; } catch { return false; } };
  const docker = () => { try { const r = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"] }); return r.status === 0 && !!String(r.stdout || "").trim(); } catch { return false; } };
  return { hostScipAvailable: hostScip, dockerAvailable: docker };
}

/** Pick the backend: auto = host-if-available-else-docker; explicit host/docker forced. Returns null if the
 *  requested/auto backend is unavailable. */
export function selectRustScipBackend(mode: RustScipRunnerMode, probes: RustScipRunnerProbes): { backend: RustScipBackend | null; reason: string } {
  const host = probes.hostScipAvailable(); const docker = probes.dockerAvailable();
  if (mode === "host") return host ? { backend: "host", reason: "host rust-analyzer scip available" } : { backend: null, reason: "host_scip_subcommand_missing" };
  if (mode === "docker") return docker ? { backend: "docker", reason: "docker daemon reachable" } : { backend: null, reason: "docker_unavailable" };
  // auto: prefer host (no container needed), else docker
  if (host) return { backend: "host", reason: "auto: host rust-analyzer scip preferred" };
  if (docker) return { backend: "docker", reason: "auto: host scip unavailable, docker fallback" };
  return { backend: null, reason: "no_scip_runner_available" };
}

/** HOST backend (rust-scip-build-isolation-v0): copy the target to a disposable SCRATCH dir, run
 *  `rust-analyzer scip <scratch>` THERE (cwd=out, CARGO_TARGET_DIR out-of-repo), then normalize the index's
 *  project_root back to the original repo path so no scratch path leaks. CARGO_TARGET_DIR alone is insufficient —
 *  build scripts write into the SOURCE tree, so we must not run on the original clone. A mutation tripwire asserts
 *  the original clone is unchanged. Bounded; honest failure. */
function runHostIndex(repoAbs: string, outAbs: string, timeoutMs: number, diagnostics: string[]): { ok: boolean; blockerCode: string | null; durationMs: number } {
  fs.mkdirSync(outAbs, { recursive: true });
  const indexPath = path.join(outAbs, "index.scip");
  // Mutation tripwire baseline: capture the ORIGINAL clone's porcelain BEFORE we do anything.
  const beforePorcelain = new Set(gitPorcelain(repoAbs));
  // Copy to scratch (exclude .git/target/node_modules/...) and build+index there — the original is never touched.
  const scratchRepo = makeScratchDir(repoAbs);
  // CARGO_TARGET_DIR must NOT be under the served run root: cargo/build-script output (e.g. tauri's generated
  // resource.rc / global-api-script.js) embeds ABSOLUTE scratch paths, which would leak into the served overlay
  // tree. Keep it in a disposable scratch sibling that is deleted with the scratch copy.
  const cargoTarget = `${scratchRepo}-cargo-target`;
  const t0 = Date.now();
  let run: ReturnType<typeof spawnSync>;
  try {
    const copied = copyRepoToScratch(repoAbs, scratchRepo);
    // NOTE: never log the absolute scratch path — the runner report is served provenance (§B.4 no-leak).
    diagnostics.push(`scratch copy: ${copied.copiedFiles} files / ${copied.copiedDirs} dirs -> <scratch>`);
    const toolchain = process.env.RUSTUP_TOOLCHAIN ? null : owningRustupToolchain(rustAnalyzerCommand());
    if (toolchain) diagnostics.push(`cargo/rustc pinned to rust-analyzer's toolchain: RUSTUP_TOOLCHAIN=${toolchain}`);
    run = spawnSync(rustAnalyzerCommand(), ["scip", scratchRepo], {
      cwd: outAbs, encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, CARGO_TARGET_DIR: cargoTarget, ...(toolchain ? { RUSTUP_TOOLCHAIN: toolchain } : {}) },
    });
  } finally {
    // scratch (repo copy + cargo target) is disposable — remove regardless of outcome (best-effort).
    try { fs.rmSync(scratchRepo, { recursive: true, force: true }); } catch { /* best-effort */ }
    try { fs.rmSync(cargoTarget, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
  const durationMs = Date.now() - t0;
  const timedOut = Boolean(run.error && (run.error as any).code === "ETIMEDOUT") || run.signal === "SIGTERM";
  const tail = `${run.stdout || ""}\n${run.stderr || ""}`;

  // MUTATION TRIPWIRE: the isolated build must not have introduced any new dirty entries in the ORIGINAL clone.
  const afterPorcelain = gitPorcelain(repoAbs);
  const introduced = afterPorcelain.filter((e) => !beforePorcelain.has(e));
  if (introduced.length > 0) {
    diagnostics.push(`${RUST_SCIP_MUTATED_TARGET_REASON}: original clone gained ${introduced.length} dirty entries: ${introduced.slice(0, 8).join(" | ")}`);
    return { ok: false, blockerCode: RUST_SCIP_MUTATED_TARGET_REASON, durationMs };
  }

  const indexOk = fs.existsSync(indexPath) && fs.statSync(indexPath).size > 0;
  if (timedOut) { diagnostics.push(`host rust-analyzer scip exceeded ${timeoutMs}ms`); return { ok: false, blockerCode: "RUST_SCIP_HOST_TIMEOUT", durationMs }; }
  if (!indexOk) {
    if (/failed to (load workspace|run.*cargo)|cargo metadata|could not.*fetch|no matching package|error: could not/i.test(tail)) {
      diagnostics.push(`host scip build context failed: ${tail.trim().slice(-300)}`);
      return { ok: false, blockerCode: "RUST_SCIP_HOST_BUILD_CONTEXT_FAILED", durationMs };
    }
    diagnostics.push(`host scip produced no index.scip (status=${run.status}): ${tail.trim().slice(-300)}`);
    return { ok: false, blockerCode: "RUST_SCIP_HOST_INDEX_MISSING", durationMs };
  }
  // rust-analyzer still writes an index when `cargo metadata` fails, but with workspace crates only; say so.
  if (/cargo metadata: failed/i.test(tail)) diagnostics.push("RUST_SCIP_CARGO_METADATA_FAILED: index written without dependency crates");
  // PATH NORMALIZATION: rewrite index.scip project_root from scratch -> original; assert no scratch leak remains.
  try { const norm = normalizeScipProjectRoot(indexPath, scratchRepo, repoAbs); if (norm.changed) diagnostics.push("normalized scip project_root scratch -> original"); } catch (e) { diagnostics.push(`project_root normalize warning: ${String((e as Error).message || e)}`); }
  if (fileContainsPath(indexPath, scratchRepo)) {
    diagnostics.push(`${RUST_SCIP_PATH_LEAK_REASON}: scratch path present in index.scip after normalization`);
    return { ok: false, blockerCode: RUST_SCIP_PATH_LEAK_REASON, durationMs };
  }
  return { ok: true, blockerCode: null, durationMs };
}

/** DOCKER backend: delegate to the existing container index builder (unchanged path). */
function runDockerIndex(repo: string, outAbs: string, timeoutMs: number, allowNetwork: boolean, diagnostics: string[]): { ok: boolean; blockerCode: string | null; durationMs: number } {
  const t0 = Date.now();
  const run = spawnSync("cmd", ["/c", "pnpm", "tsx", "scripts/build-rust-scip-index-repo-v0.ts", "--",
    "--repo", repo, "--out", outAbs, "--rust-scan-mode", "build-scip", "--allow-network", String(allowNetwork), "--trusted-build", "true",
  ], { cwd: ROOT, encoding: "utf8", timeout: timeoutMs });
  const durationMs = Date.now() - t0;
  const indexOk = fs.existsSync(path.join(outAbs, "index.scip")) && fs.statSync(path.join(outAbs, "index.scip")).size > 0;
  if (run.status === 0 && indexOk) return { ok: true, blockerCode: null, durationMs };
  let blocked = "RUST_SCIP_DOCKER_INDEX_FAILED";
  try { const rep = JSON.parse(fs.readFileSync(path.join(outAbs, "rust-scip-index-report.v0.json"), "utf8")); if (rep?.blockedReason) blocked = `RUST_SCIP_DOCKER:${rep.blockedReason}`; } catch { /* best-effort */ }
  diagnostics.push(`docker index failed (status=${run.status}, blocked=${blocked})`);
  return { ok: false, blockerCode: blocked, durationMs };
}

export function runRustScipIndex(opts: { repo: string; out: string; runner?: RustScipRunnerMode; timeoutMs?: number; allowNetwork?: boolean; probe?: Partial<RustScipRunnerProbes> }): RustScipRunnerResult {
  const requestedRunner = opts.runner ?? "auto";
  const timeoutMs = Math.max(1000, Number(opts.timeoutMs ?? 300000) | 0);
  const repoAbs = resolveAbs(opts.repo); const outAbs = resolveAbs(opts.out);
  const probes: RustScipRunnerProbes = { ...defaultProbes(30000), ...(opts.probe ?? {}) };
  const diagnostics: string[] = [];
  const { backend, reason } = selectRustScipBackend(requestedRunner, probes);
  diagnostics.push(`runner selection: ${reason}`);
  if (!backend) {
    const toolchainFile = ["rust-toolchain.toml", "rust-toolchain"].map((name) => path.join(repoAbs, name)).find((file) => fs.existsSync(file));
    const toolchainText = toolchainFile ? fs.readFileSync(toolchainFile, "utf8") : "";
    const declaredChannel = toolchainText.match(/channel\s*=\s*["']([^"']+)/)?.[1];
    const channel = declaredChannel ?? toolchainText.split(/\r?\n/).map((line) => line.trim()).find((line) => line && !line.startsWith("#") && !line.startsWith("[")) ?? "host-default";
    diagnostics.push(`rust-analyzer scip unavailable (command=${rustAnalyzerCommand()}; declaredToolchain=${channel}); docker daemon unavailable`);
  }

  const base: RustScipRunnerResult = { schemaVersion: "akasha.rust_scip_runner.v0", requestedRunner, backend, ok: false, indexPath: null, indexBytes: 0, durationMs: null, blockerCode: null, diagnostics };
  if (!backend) {
    const result = { ...base, blockerCode: `RUST_SCIP_NO_RUNNER:${reason}` };
    try { fs.mkdirSync(outAbs, { recursive: true }); fs.writeFileSync(path.join(outAbs, "rust-scip-runner-report.v0.json"), `${JSON.stringify(result, null, 2)}\n`); } catch { /* best-effort */ }
    return result;
  }

  const r = backend === "host"
    ? runHostIndex(repoAbs, outAbs, timeoutMs, diagnostics)
    : runDockerIndex(opts.repo, outAbs, timeoutMs, opts.allowNetwork !== false, diagnostics);
  const indexPath = path.join(outAbs, "index.scip");
  const indexBytes = (r.ok && fs.existsSync(indexPath)) ? fs.statSync(indexPath).size : 0;
  // record a runner report next to the index for MCP/provenance
  try { fs.mkdirSync(outAbs, { recursive: true }); fs.writeFileSync(path.join(outAbs, "rust-scip-runner-report.v0.json"), JSON.stringify({ ...base, backend, ok: r.ok, indexPath: r.ok ? indexPath : null, indexBytes, durationMs: r.durationMs, blockerCode: r.blockerCode, diagnostics }, null, 2)); } catch { /* best-effort */ }
  return { ...base, ok: r.ok, indexPath: r.ok ? indexPath : null, indexBytes, durationMs: r.durationMs, blockerCode: r.blockerCode, diagnostics };
}

// CLI: `tsx scripts/rust-scip-runner-v0.ts -- --repo <repo> --out <out> [--runner auto|host|docker]`
function isMain(): boolean { try { return path.resolve(process.argv[1] ?? "") === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")); } catch { return false; } }
if (isMain()) {
  const a = process.argv.slice(2); const get = (f: string) => { const i = a.indexOf(f); return i >= 0 ? a[i + 1] : undefined; };
  const repo = get("--repo"); const out = get("--out");
  if (!repo || !out) { process.stderr.write("usage: --repo <repo> --out <out> [--runner auto|host|docker] [--timeout-ms N]\n"); process.exit(2); }
  const res = runRustScipIndex({ repo, out, runner: (get("--runner") as RustScipRunnerMode) ?? "auto", ...(get("--timeout-ms") ? { timeoutMs: Number(get("--timeout-ms")) } : {}) });
  process.stdout.write(JSON.stringify(res, null, 2) + "\n");
  process.exit(res.ok ? 0 : 1);
}
