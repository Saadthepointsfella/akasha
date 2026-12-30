import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { inspectScipIndex } from "./inspect-scip-index-v0";

type Args = {
  repo: string;
  out: string;
  rustScanMode: "build-scip";
  allowNetwork: boolean;
  trustedBuild: boolean;
};

const ROOT = process.cwd();
const CAVEAT = "Rust SCIP build-scip mode is explicit trusted build evidence. Dependency fetch and cargo metadata/build-script/proc-macro expansion may run as part of rust-analyzer analysis. Static evidence only.";
const DOCKER_IMAGE = "rust:bookworm";

function resolveInput(value: string): string {
  return path.isAbsolute(value) ? value : path.join(ROOT, value);
}
function repoRel(fullPath: string): string {
  return path.relative(ROOT, fullPath).replace(/\\/g, "/");
}
function writeJson(fullPath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}
function writeText(fullPath: string, value: string): void {
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, value, "utf8");
}

function parseArgs(): Args {
  const argv = process.argv.slice(2);
  let repo = "";
  let out = "";
  let rustScanMode = "";
  let allowNetwork = false;
  let trustedBuild = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo") repo = resolveInput(argv[++i] || "");
    else if (arg === "--out") out = resolveInput(argv[++i] || "");
    else if (arg === "--rust-scan-mode") rustScanMode = argv[++i] || "";
    else if (arg === "--allow-network") allowNetwork = (argv[++i] || "false") === "true";
    else if (arg === "--trusted-build") trustedBuild = (argv[++i] || "false") === "true";
  }
  if (!repo) throw new Error("Missing --repo");
  if (!out) throw new Error("Missing --out");
  if (rustScanMode !== "build-scip") throw new Error("--rust-scan-mode build-scip is required");
  if (!trustedBuild) throw new Error("--trusted-build true is required for Rust SCIP build mode");
  return { repo, out, rustScanMode: "build-scip", allowNetwork, trustedBuild };
}

function commandOk(command: string, args: string[], timeout = 30000): { ok: boolean; status: number | null; stdout: string; stderr: string; error: string | null } {
  const result = spawnSync(command, args, { cwd: ROOT, encoding: "utf8", timeout });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    error: result.error ? String(result.error.message || result.error) : null,
  };
}

function outputUnderRoot(out: string): boolean {
  const rel = path.relative(ROOT, out);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function dockerImageDigest(): string | null {
  const result = commandOk("docker", ["image", "inspect", DOCKER_IMAGE, "--format", "{{json .RepoDigests}}"], 30000);
  if (!result.ok) return null;
  try {
    const digests = JSON.parse(result.stdout.trim());
    return Array.isArray(digests) && digests.length > 0 ? String(digests[0]) : null;
  } catch {
    return null;
  }
}

function dockerPreflight(args: Args): { ok: boolean; blockedReason: string | null; diagnostics: Record<string, unknown>; dockerImageDigest: string | null } {
  const diagnostics: Record<string, unknown> = {
    dockerImage: DOCKER_IMAGE,
    repoReadable: fs.existsSync(args.repo) && fs.statSync(args.repo).isDirectory(),
    outputUnderWorkspace: outputUnderRoot(args.out),
  };
  if (!diagnostics.repoReadable) return { ok: false, blockedReason: "blocked_repo_mount_unavailable", diagnostics, dockerImageDigest: null };
  if (!diagnostics.outputUnderWorkspace) return { ok: false, blockedReason: "blocked_output_escape_guard", diagnostics, dockerImageDigest: null };
  try {
    fs.mkdirSync(args.out, { recursive: true });
    const probe = path.join(args.out, ".akasha-write-probe");
    fs.writeFileSync(probe, "ok", "utf8");
    fs.unlinkSync(probe);
    diagnostics.outputWritable = true;
  } catch (err) {
    diagnostics.outputWritable = false;
    diagnostics.outputWriteError = String((err as Error).message || err);
    return { ok: false, blockedReason: "blocked_output_escape_guard", diagnostics, dockerImageDigest: null };
  }
  const cli = commandOk("docker", ["--version"], 20000);
  diagnostics.dockerCli = { ok: cli.ok, status: cli.status, stdout: cli.stdout.trim(), stderr: cli.stderr.trim(), error: cli.error };
  if (!cli.ok) return { ok: false, blockedReason: "blocked_missing_docker", diagnostics, dockerImageDigest: null };
  const daemon = commandOk("docker", ["info"], 30000);
  diagnostics.dockerDaemon = { ok: daemon.ok, status: daemon.status, stderrTail: daemon.stderr.split(/\r?\n/).slice(-10), error: daemon.error };
  if (!daemon.ok) return { ok: false, blockedReason: "blocked_docker_daemon_unreachable", diagnostics, dockerImageDigest: null };
  const imageInspect = commandOk("docker", ["image", "inspect", DOCKER_IMAGE], 30000);
  diagnostics.dockerImageLocal = imageInspect.ok;
  if (!imageInspect.ok) {
    if (!args.allowNetwork) return { ok: false, blockedReason: "blocked_network_disabled_for_docker_pull", diagnostics, dockerImageDigest: null };
    const pull = commandOk("docker", ["pull", DOCKER_IMAGE], 600000);
    diagnostics.dockerImagePull = { ok: pull.ok, status: pull.status, stderrTail: pull.stderr.split(/\r?\n/).slice(-20), error: pull.error };
    if (!pull.ok) return { ok: false, blockedReason: "blocked_docker_image_unavailable", diagnostics, dockerImageDigest: null };
  }
  return { ok: true, blockedReason: null, diagnostics, dockerImageDigest: dockerImageDigest() };
}

function runDockerIndex(args: Args): {
  ok: boolean;
  status: number | null;
  stdoutTail: string[];
  stderrTail: string[];
  error: string | null;
  command: string;
  rustAnalyzerVersion: string | null;
} {
  const repoMount = args.repo.replace(/\\/g, "/");
  const outMount = args.out.replace(/\\/g, "/");
  const script = [
    "set -uo pipefail",
    "export PATH=/usr/local/cargo/bin:$PATH",
    "export CARGO_NET_RETRY=3",
    // rust:bookworm ships rustc/cargo via rustup; rust-analyzer is an opt-in component.
    "rustup component add rust-analyzer >/dev/null 2>&1 || { echo AKASHA_RA_INSTALL_FAILED; exit 21; }",
    "mkdir -p /out /work/repo",
    "cd /source",
    "tar --exclude=.git --exclude=target --exclude=.venv -cf - . | tar -C /work/repo -xf -",
    "cd /work/repo",
    "rust-analyzer --version",
    "test -f Cargo.toml || { echo AKASHA_NO_CARGO_TOML; exit 22; }",
    // rust-analyzer scip loads cargo metadata (fetches deps over the network) and analyzes the
    // crate graph; build scripts / proc-macros may run as part of analysis. Explicit trusted mode.
    "rust-analyzer scip . ",
    "test -s index.scip || { echo AKASHA_INDEX_MISSING; exit 23; }",
    "cp index.scip /out/index.scip",
  ].join(" && ");
  const result = spawnSync("docker", [
    "run", "--rm",
    "-v", `${repoMount}:/source:ro`,
    "-v", `${outMount}:/out`,
    "-w", "/source",
    DOCKER_IMAGE,
    "bash", "-c", script,
  ], { cwd: ROOT, encoding: "utf8", timeout: 1800000 });
  const stdout = result.stdout || "";
  const stderr = result.stderr || "";
  return {
    ok: result.status === 0,
    status: result.status,
    stdoutTail: stdout.split(/\r?\n/).slice(-40),
    stderrTail: stderr.split(/\r?\n/).slice(-40),
    error: result.error ? String(result.error.message || result.error) : null,
    command: "docker run --rm -v <repo>:/source:ro -v <out>:/out -w /source rust:bookworm bash -c '<rustup component add rust-analyzer; rust-analyzer scip .>'",
    rustAnalyzerVersion: (`${stdout}\n${stderr}`.match(/rust-analyzer\s+[^\r\n]+/i)?.[0] || null),
  };
}

function blockedReasonFromRun(run: ReturnType<typeof runDockerIndex>): string {
  const tail = `${run.stdoutTail.join("\n")}\n${run.stderrTail.join("\n")}`;
  if (tail.includes("AKASHA_RA_INSTALL_FAILED")) return "blocked_rust_analyzer_install_failed";
  if (tail.includes("AKASHA_NO_CARGO_TOML")) return "blocked_cargo_metadata_failed";
  if (tail.includes("AKASHA_INDEX_MISSING")) return "blocked_index_missing";
  if (/could not.*fetch|failed to (download|get)|error: no matching package|Blocking waiting for file lock|network/i.test(tail)) return "blocked_cargo_fetch_failed";
  if (/failed to load workspace|cargo metadata|failed to run.*cargo/i.test(tail)) return "blocked_cargo_metadata_failed";
  if (run.status === 137) return "blocked_rust_analyzer_scip_failed"; // OOM kill
  return "blocked_rust_analyzer_scip_failed";
}

function main(): void {
  const args = parseArgs();
  fs.mkdirSync(args.out, { recursive: true });
  const indexOut = path.join(args.out, "index.scip");
  const hasCargo = fs.existsSync(path.join(args.repo, "Cargo.toml"));
  const preflight = dockerPreflight(args);
  let verdict = "RUST_SCIP_INDEX_REPO_BLOCKED";
  let blockedReason: string | null = preflight.blockedReason;
  let run: ReturnType<typeof runDockerIndex> | null = null;

  if (blockedReason) {
    // preflight recorded the precise blocker.
  } else if (!args.allowNetwork) {
    blockedReason = "blocked_cargo_fetch_failed"; // build-scip needs network for cargo metadata/fetch
  } else {
    run = runDockerIndex(args);
    if (!run.ok) blockedReason = blockedReasonFromRun(run);
  }

  if (!blockedReason && fs.existsSync(indexOut) && fs.statSync(indexOut).size > 0) {
    verdict = "RUST_SCIP_INDEX_REPO_READY";
  } else if (!blockedReason) {
    blockedReason = "blocked_index_missing";
  }

  const indexExists = fs.existsSync(indexOut) && fs.statSync(indexOut).size > 0;
  let inspection: Record<string, unknown> | null = null;
  let indexParseError: string | null = null;
  if (indexExists) {
    try {
      const r = inspectScipIndex(indexOut);
      inspection = {
        byteLength: r.byteLength,
        documents: r.documents,
        occurrences: r.occurrences,
        symbols: r.symbols,
        externalSymbols: r.externalSymbols,
        definitionOccurrences: r.occurrencesByRoleDefinition,
        referenceOccurrences: r.occurrencesByRoleReference,
        crossFileReferenceCount: r.crossFileReferenceCount,
      };
      if (r.documents === 0 || r.occurrences === 0) {
        blockedReason = blockedReason || "blocked_index_empty";
        verdict = "RUST_SCIP_INDEX_REPO_BLOCKED";
      }
    } catch (err) {
      indexParseError = String((err as Error).message || err);
      blockedReason = blockedReason || "blocked_index_parse_failed";
      verdict = "RUST_SCIP_INDEX_REPO_BLOCKED";
    }
  }

  const diagnosticsDir = path.join(args.out, "rust-scip-index-diagnostics");
  if (run) {
    writeText(path.join(diagnosticsDir, "rust-analyzer-scip.stdout.log"), run.stdoutTail.join("\n"));
    writeText(path.join(diagnosticsDir, "rust-analyzer-scip.stderr.log"), run.stderrTail.join("\n"));
  }
  writeJson(path.join(diagnosticsDir, "docker-preflight.json"), preflight.diagnostics);

  const report = {
    schemaVersion: "akasha.rust_scip_index_repo.v0",
    verdict,
    repo: repoRel(args.repo),
    out: repoRel(args.out),
    indexPath: repoRel(indexOut),
    indexExists,
    indexGenerationMode: "docker_linux_rust_analyzer_scip",
    dockerImage: DOCKER_IMAGE,
    dockerImageDigest: preflight.dockerImageDigest,
    dockerCommandSummary: run?.command || "docker run --rm rust:bookworm bash -c '<rust-analyzer scip>'",
    sourceMountMode: "read_only",
    outputMountMode: "write_target_only",
    repoCopyMode: "copy_from_read_only_mount_to_container_workdir",
    rustScanMode: "build-scip",
    rustBuildExecutionAllowed: true,
    rustDependencyFetchRan: Boolean(run?.ok),
    rustCargoMetadataRan: Boolean(run?.ok),
    rustAnalyzerScipRan: Boolean(run),
    rustScipIndexGenerated: verdict === "RUST_SCIP_INDEX_REPO_READY",
    rustScipIndexPath: indexExists ? repoRel(indexOut) : null,
    rustAnalyzerVersion: run?.rustAnalyzerVersion || null,
    sandboxMode: "docker_linux",
    buildScriptExecutionPossible: true,
    procMacroExpansionPossible: true,
    allowNetwork: args.allowNetwork,
    trustedBuild: args.trustedBuild,
    blockedReason,
    dockerAvailable: Boolean(preflight.diagnostics.dockerCli && preflight.diagnostics.dockerDaemon),
    dockerPreflightStatus: preflight.ok ? "passed" : "blocked",
    dockerPreflightDiagnostics: preflight.diagnostics,
    hasCargoManifest: hasCargo,
    inspection,
    indexParseError,
    diagnosticsPath: repoRel(diagnosticsDir),
    runDiagnostics: run ? { status: run.status, stdoutTail: run.stdoutTail, stderrTail: run.stderrTail, error: run.error } : null,
    claimSemantics: {
      staticEvidenceOnly: true,
      notRuntimeLineage: true,
      notSafeEditGraph: true,
      notSecurityVerdict: true,
      notCompleteGraph: true,
      notCallGraph: true,
    },
    caveat: CAVEAT,
  };
  writeJson(path.join(args.out, "rust-scip-index-report.v0.json"), report);
  console.log(JSON.stringify(report, null, 2));
  if (blockedReason) process.exitCode = 1;
}

main();
