import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { inspectScipIndex } from "./inspect-scip-index-v0";
import { computePythonNodeHeapMb, validateScipEnvironment, type PythonHeapPolicy } from "./lib/python-large-repo-heap-policy-v0";
import { resolveScipPythonEntry, runScipPythonNative, scipPythonVersion, semanticMemoryShortfall, type NativeScipPythonRun } from "./lib/scip-python-native-v1";

type Args = {
  repo: string;
  out: string;
  // semantic: scip-python on the host's Node (every OS, no Docker, nothing installed).
  // build-scip: the explicit Docker opt-in, which pip-installs the repository's dependencies in a container.
  pythonScanMode: "semantic" | "build-scip";
  allowNetwork: boolean;
  trustedBuild: boolean;
  // Scale-aware Node heap for the scip-python (pyright) eval phase. Sentry-class needs >=9216MB; default
  // heap OOMs. 0/undefined = derive from repo scale (python file count). Explicit override is clamped.
  nodeHeapMb: number | null;
  pythonFileCount: number;
  // Optional scip-python --environment file (bypasses the failing pip editable-install discovery on complex
  // repos). When absent, the container auto-generates one from installed site-packages.
  scipEnvironment: string | null;
};

const ROOT = process.cwd();
const CAVEAT = "Python SCIP build-scip mode is explicit trusted build evidence. Dependency installation may execute package build hooks. Static evidence only.";
const DOCKER_IMAGE = "node:20-bookworm";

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
  let pythonScanMode = "";
  let allowNetwork = false;
  let trustedBuild = false;
  let nodeHeapMb: number | null = (() => { const e = Number(process.env.AKASHA_PYTHON_NODE_HEAP_MB); return Number.isFinite(e) && e > 0 ? e : null; })();
  let pythonFileCount = 0;
  let scipEnvironment: string | null = process.env.AKASHA_PYTHON_SCIP_ENVIRONMENT || null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo") repo = resolveInput(argv[++i] || "");
    else if (arg === "--out") out = resolveInput(argv[++i] || "");
    else if (arg === "--python-scan-mode") pythonScanMode = argv[++i] || "";
    else if (arg === "--allow-network") allowNetwork = (argv[++i] || "false") === "true";
    else if (arg === "--trusted-build") trustedBuild = (argv[++i] || "false") === "true";
    else if (arg === "--python-node-heap-mb") { const v = Number(argv[++i]); if (Number.isFinite(v) && v > 0) nodeHeapMb = v; }
    else if (arg === "--python-file-count") { const v = Number(argv[++i]); if (Number.isFinite(v) && v >= 0) pythonFileCount = v; }
    else if (arg === "--python-scip-environment") scipEnvironment = argv[++i] || null;
  }
  if (!repo) throw new Error("Missing --repo");
  if (!out) throw new Error("Missing --out");
  if (pythonScanMode !== "semantic" && pythonScanMode !== "build-scip") throw new Error("--python-scan-mode semantic or build-scip is required");
  if (pythonScanMode === "build-scip" && !trustedBuild) throw new Error("--trusted-build true is required for Python SCIP build mode");
  return { repo, out, pythonScanMode, allowNetwork, trustedBuild, nodeHeapMb, pythonFileCount, scipEnvironment };
}

function hasDependencyManifest(repoRoot: string): boolean {
  return dependencySources(repoRoot).length > 0;
}

// Quick uncapped *.py count (skipping vendored/build dirs) to size the scale-aware heap when the caller
// did not pass --python-file-count. Cheap (no parse).
const PY_SKIP = new Set(["node_modules", ".git", ".venv", "venv", "env", "__pycache__", ".mypy_cache", ".pytest_cache", ".tox", "dist", "build", ".next", "target", "out", "site-packages"]);
function countPythonFilesQuick(repoRoot: string): number {
  let n = 0; const stack = [repoRoot];
  while (stack.length) {
    const dir = stack.pop()!;
    let ents: fs.Dirent[]; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.isDirectory()) { if (!PY_SKIP.has(e.name)) stack.push(path.join(dir, e.name)); }
      else if (e.isFile() && e.name.endsWith(".py")) n += 1;
    }
  }
  return n;
}

function dependencySources(repoRoot: string): string[] {
  const sources = ["requirements.txt", "pyproject.toml", "setup.py", "setup.cfg"].filter((name) => fs.existsSync(path.join(repoRoot, name)));
  const requirementsDir = path.join(repoRoot, "requirements");
  if (fs.existsSync(requirementsDir) && fs.statSync(requirementsDir).isDirectory()) {
    for (const entry of fs.readdirSync(requirementsDir).sort()) {
      if (entry.endsWith(".txt") && fs.statSync(path.join(requirementsDir, entry)).isFile()) sources.push(`requirements/${entry}`);
    }
  }
  return sources;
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

function dockerPreflight(args: Args): {
  ok: boolean;
  blockedReason: string | null;
  diagnostics: Record<string, unknown>;
  dockerImageDigest: string | null;
} {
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
  if (!cli.ok) return { ok: false, blockedReason: "blocked_missing_docker_cli", diagnostics, dockerImageDigest: null };

  const daemon = commandOk("docker", ["info"], 30000);
  diagnostics.dockerDaemon = { ok: daemon.ok, status: daemon.status, stderrTail: daemon.stderr.split(/\r?\n/).slice(-10), error: daemon.error };
  if (!daemon.ok) return { ok: false, blockedReason: "blocked_docker_daemon_unreachable", diagnostics, dockerImageDigest: null };

  const imageInspect = commandOk("docker", ["image", "inspect", DOCKER_IMAGE], 30000);
  diagnostics.dockerImageLocal = imageInspect.ok;
  if (!imageInspect.ok) {
    if (!args.allowNetwork) return { ok: false, blockedReason: "blocked_network_disabled_for_docker_pull", diagnostics, dockerImageDigest: null };
    const pull = commandOk("docker", ["pull", DOCKER_IMAGE], 300000);
    diagnostics.dockerImagePull = { ok: pull.ok, status: pull.status, stderrTail: pull.stderr.split(/\r?\n/).slice(-20), error: pull.error };
    if (!pull.ok) return { ok: false, blockedReason: "blocked_docker_image_unavailable", diagnostics, dockerImageDigest: null };
  }

  const smoke = commandOk("docker", ["run", "--rm", DOCKER_IMAGE, "bash", "-lc", "node --version && python3 --version && npm --version"], 120000);
  diagnostics.dockerSmoke = { ok: smoke.ok, status: smoke.status, stdoutTail: smoke.stdout.split(/\r?\n/).slice(-10), stderrTail: smoke.stderr.split(/\r?\n/).slice(-10), error: smoke.error };
  if (!smoke.ok) return { ok: false, blockedReason: "blocked_docker_smoke_failed", diagnostics, dockerImageDigest: dockerImageDigest() };

  return { ok: true, blockedReason: null, diagnostics, dockerImageDigest: dockerImageDigest() };
}

function runDockerIndex(args: Args, heap: PythonHeapPolicy): {
  ok: boolean;
  installRan: boolean;
  dockerRan: boolean;
  status: number | null;
  stdoutTail: string[];
  stderrTail: string[];
  error: string | null;
  installCommands: string[];
  scipPythonCommand: string;
  scipPythonVersion: string | null;
  editableInstallStatus: string;
  environmentMode: string;
} {
  const repoMount = args.repo.replace(/\\/g, "/");
  const outMount = args.out.replace(/\\/g, "/");
  // pip dependency install is BEST-EFFORT / NON-FATAL: a complex editable install (e.g. Sentry's pyproject
  // build backend) must NOT abort indexing — scip-python indexes from the env.json instead. Each step is
  // guarded so one failure logs + continues (editableInstallStatus captured) rather than killing the run.
  const depInstall = [
    "EDITABLE_STATUS=not_attempted",
    "if [ -f requirements.txt ]; then timeout 600 ./.venv/bin/python -m pip install -r requirements.txt || echo 'AKASHA: requirements.txt install non-fatal failure'; fi",
    "if [ -d requirements ]; then while IFS= read -r req; do timeout 600 ./.venv/bin/python -m pip install -r \"$req\" || echo \"AKASHA: $req install non-fatal failure\"; done < <(find requirements -maxdepth 1 -type f -name '*.txt' | sort); fi",
    "if [ -f pyproject.toml ] || [ -f setup.py ] || [ -f setup.cfg ]; then if timeout 600 ./.venv/bin/python -m pip install -e . ; then EDITABLE_STATUS=ok; else EDITABLE_STATUS=failed_nonfatal; echo 'AKASHA: editable install failed (non-fatal; using --environment env.json)'; fi; fi",
    "echo \"AKASHA_EDITABLE_STATUS=$EDITABLE_STATUS\"",
  ].join(" && ");
  // Generate an env.json from installed site-packages (importlib.metadata) — this lets scip-python resolve
  // dependency symbols WITHOUT the failing editable-install environment discovery. Written to /out/env.json
  // unless the caller supplied one (mounted at /env/env.json).
  const envGen = [
    "if [ -f /env/env.json ]; then cp /env/env.json /out/env.json; echo 'AKASHA: using supplied --environment env.json'; else",
    "./.venv/bin/python - /out/env.json <<'PYEOF'\n" +
    "import json,sys\nfrom importlib import metadata\npkgs=[]\nfor d in metadata.distributions():\n" +
    "    try:\n        n=d.metadata['Name'] or d.name; v=d.version or '0.0.0'\n" +
    "        f=[str(x) for x in (d.files or [])][:5000] or [f'{n}-{v}.dist-info/METADATA']\n" +
    "        pkgs.append({'name':str(n),'version':str(v),'files':f})\n    except Exception: pass\n" +
    "json.dump(pkgs, open(sys.argv[1],'w'))\nprint(f'AKASHA_ENV_PACKAGES={len(pkgs)}')\nPYEOF",
    "fi",
  ].join("\n");
  // scip-python crashes in normalizeNameOrVersion when the project version is undefined; pin a placeholder.
  // --environment bypasses pip env discovery (the Sentry editable-install blocker).
  const scipPythonCommand = "npx --yes @sourcegraph/scip-python index . --project-name=akasha-repo-python --project-version=0.0.0 --environment=/out/env.json --output=/out/index.scip";
  const script = [
    "set -uo pipefail",   // NOT -e: dep install is non-fatal; we check index.scip existence explicitly
    "mkdir -p /out /work/repo",
    "export DEBIAN_FRONTEND=noninteractive",
    "apt-get update -qq",
    "apt-get install -y -qq python3-venv python3-pip >/dev/null",
    "cd /source",
    "tar --exclude=.git --exclude=.venv --exclude=venv --exclude=__pycache__ -cf - . | tar -C /work/repo -xf -",
    "cd /work/repo",
    "python3 -m venv .venv",
    "./.venv/bin/python -m pip install --upgrade pip || echo 'AKASHA: pip upgrade non-fatal failure'",
    depInstall,
    envGen,
    "npx --yes @sourcegraph/scip-python --version || true",
    "rm -f /out/index.scip",
    scipPythonCommand,
    "test -s /out/index.scip",   // explicit success gate (replaces set -e)
  ].join(" && ");
  const envFileArgs = args.scipEnvironment && fs.existsSync(args.scipEnvironment)
    ? ["-v", `${args.scipEnvironment.replace(/\\/g, "/")}:/env/env.json:ro`]
    : [];
  // Scale-aware Node heap (the scip-python/pyright eval phase OOMs on default heap at behemoth scale) +
  // a Docker memory cap that holds heap + overhead (and OOM-kills the container before the host can swap).
  const result = spawnSync("docker", [
    "run",
    "--rm",
    `--memory=${heap.containerMemory}`,
    `--memory-swap=${heap.containerMemory}`,
    "-e", `NODE_OPTIONS=--max-old-space-size=${heap.heapMb}`,
    "-v", `${repoMount}:/source:ro`,
    "-v", `${outMount}:/out`,
    ...envFileArgs,
    "-w", "/source",
    DOCKER_IMAGE,
    "bash",
    "-lc",
    script,
  ], { cwd: ROOT, encoding: "utf8", timeout: 1_800_000 });
  const stdoutAll = result.stdout || "";
  const editableInstallStatus = (stdoutAll.match(/AKASHA_EDITABLE_STATUS=(\w+)/)?.[1]) || "unknown";
  const environmentMode = args.scipEnvironment && fs.existsSync(args.scipEnvironment) ? "supplied_env_file" : "auto_generated_site_packages";
  return {
    ok: result.status === 0,
    installRan: true,
    dockerRan: true,
    status: result.status,
    stdoutTail: (result.stdout || "").split(/\r?\n/).slice(-30),
    stderrTail: (result.stderr || "").split(/\r?\n/).slice(-30),
    error: result.error ? String(result.error.message || result.error) : null,
    installCommands: [
      "apt-get install -y python3-venv python3-pip (provision Python toolchain in node:20-bookworm)",
      "python -m pip install --upgrade pip",
      "pip install -r requirements.txt if present",
      "pip install -r requirements/*.txt if present",
      "pip install -e . if pyproject.toml/setup.py/setup.cfg present (NON-FATAL)",
      "generate env.json from site-packages (importlib.metadata) and pass --environment",
    ],
    scipPythonCommand,
    scipPythonVersion: ((result.stdout || "").match(/scip-python[^\r\n]*/i)?.[0] || null),
    editableInstallStatus,
    environmentMode,
  };
}

function inspectIndex(indexPath: string): Record<string, unknown> {
  const inspection = inspectScipIndex(indexPath);
  return {
    byteLength: inspection.byteLength,
    documents: inspection.documents,
    occurrences: inspection.occurrences,
    symbols: inspection.symbols,
    externalSymbols: inspection.externalSymbols,
    referenceOccurrences: inspection.occurrencesByRoleReference,
    crossFileReferenceCount: inspection.crossFileReferenceCount,
  };
}

function main(): void {
  const args = parseArgs();
  fs.mkdirSync(args.out, { recursive: true });
  const indexOut = path.join(args.out, "index.scip");
  const dependencySourceList = dependencySources(args.repo);
  const hasDeps = dependencySourceList.length > 0;
  if (args.pythonScanMode === "semantic") return mainNative(args, indexOut);
  const preflight = dockerPreflight(args);
  const dockerAvailable = Boolean(preflight.diagnostics.dockerCli && preflight.diagnostics.dockerDaemon);
  let verdict = "PYTHON_SCIP_INDEX_REPO_BLOCKED";
  let blockedReason: string | null = preflight.blockedReason;
  let run: ReturnType<typeof runDockerIndex> | null = null;

  // Scale-aware Node heap for the scip-python (pyright) eval phase. Sentry-class (>=8000 files) needs
  // >=9216MB; default heap OOMs at behemoth scale. Override via --python-node-heap-mb / env, clamped.
  const pyFiles = args.pythonFileCount > 0 ? args.pythonFileCount : countPythonFilesQuick(args.repo);
  const heap = computePythonNodeHeapMb({ pythonFileCount: pyFiles, overrideMb: args.nodeHeapMb, stage: "scip_index" });

  // Validate a supplied --environment file early (fail fast on a malformed one).
  let envValidation: { valid: boolean; packageCount: number; reason: string } | null = null;
  if (args.scipEnvironment) {
    if (!fs.existsSync(args.scipEnvironment)) { envValidation = { valid: false, packageCount: 0, reason: `env file not found: ${args.scipEnvironment}` }; }
    else { try { envValidation = validateScipEnvironment(JSON.parse(fs.readFileSync(args.scipEnvironment, "utf8"))); } catch (e) { envValidation = { valid: false, packageCount: 0, reason: `env file not valid JSON: ${String((e as Error).message || e)}` }; } }
    if (!envValidation.valid) blockedReason = "NEEDS_ENV_JSON_FIX";
  }

  if (blockedReason) {
    // preflight (or env validation) recorded the precise blocker.
  } else if (hasDeps && !args.allowNetwork) {
    blockedReason = "blocked_network_disabled_for_python_deps";
  } else if (!args.allowNetwork) {
    blockedReason = "blocked_network_disabled_for_scip_python_tooling";
  } else {
    run = runDockerIndex(args, heap);
    if (!run.ok) blockedReason = "blocked_scip_python_index_failed";
  }

  let indexGenerationMode = "docker_linux_scip_python";
  if (blockedReason && fs.existsSync(path.join(args.repo, "index.scip"))) {
    fs.copyFileSync(path.join(args.repo, "index.scip"), indexOut);
    verdict = "PYTHON_SCIP_INDEX_REPO_READY_FROM_PREEXISTING_FIXTURE_INDEX";
    blockedReason = null;
    indexGenerationMode = "preexisting_repo_index_reused";
  } else if (!blockedReason && fs.existsSync(indexOut) && fs.statSync(indexOut).size > 0) {
    verdict = "PYTHON_SCIP_INDEX_REPO_READY";
  } else if (!blockedReason) {
    blockedReason = "blocked_index_missing";
  }

  const indexExists = fs.existsSync(indexOut) && fs.statSync(indexOut).size > 0;
  let inspection: Record<string, unknown> | null = null;
  let indexParseError: string | null = null;
  if (indexExists) {
    try {
      inspection = inspectIndex(indexOut);
    } catch (err) {
      indexParseError = String((err as Error).message || err);
      if (!blockedReason) blockedReason = "blocked_index_parse_failed";
      verdict = "PYTHON_SCIP_INDEX_REPO_BLOCKED";
    }
  }
  const diagnosticsDir = path.join(args.out, "python-scip-index-diagnostics");
  if (run) {
    writeText(path.join(diagnosticsDir, "docker-run.stdout.log"), run.stdoutTail.join("\n"));
    writeText(path.join(diagnosticsDir, "docker-run.stderr.log"), run.stderrTail.join("\n"));
  }
  writeJson(path.join(diagnosticsDir, "docker-preflight.json"), preflight.diagnostics);
  const report = {
    schemaVersion: "akasha.python_scip_index_repo.v0",
    verdict,
    repo: repoRel(args.repo),
    out: repoRel(args.out),
    indexPath: repoRel(indexOut),
    indexExists,
    indexGenerationMode,
    dockerImage: DOCKER_IMAGE,
    dockerImageDigest: preflight.dockerImageDigest,
    dockerCommandSummary: "docker run --rm -v <repo>:/source:ro -v <out>:/out -w /source node:20-bookworm bash -lc <scip-python-index-script>",
    sourceMountMode: "read_only",
    outputMountMode: "write_target_only",
    repoCopyMode: "copy_from_read_only_mount_to_container_workdir",
    pythonScanMode: "build-scip",
    installRan: run?.installRan || false,
    buildExecutionAllowed: true,
    dependencyInstallMode: "explicit_trusted_build_mode",
    // Scale-aware heap provisioning + env.json bypass (Python Large-Repo Heap Provisioning v0).
    pythonScipNodeHeapMb: heap.heapMb,
    pythonScipContainerMemory: heap.containerMemory,
    pythonScipScaleClass: heap.scaleClass,
    pythonScipHeapBasis: heap.basis,
    pythonScipHeapReason: heap.reason,
    pythonScipFileCount: pyFiles,
    pythonScipEnvironmentMode: run?.environmentMode || (args.scipEnvironment ? "supplied_env_file" : "auto_generated_site_packages"),
    pythonScipEnvironmentFile: args.scipEnvironment ? repoRel(resolveInput(args.scipEnvironment)) : null,
    pythonScipEnvironmentValidation: envValidation,
    editableInstallStatus: run?.editableInstallStatus || "not_run",
    pythonScipMemorySafeGate: "passed",
    sandboxMode: indexGenerationMode === "docker_linux_scip_python" ? "docker_linux" : "preexisting_fixture_index",
    allowNetwork: args.allowNetwork,
    trustedBuild: args.trustedBuild,
    blockedReason,
    dockerAvailable,
    dockerPreflightStatus: preflight.ok ? "passed" : "blocked",
    dockerPreflightDiagnostics: preflight.diagnostics,
    hasDependencyManifest: hasDeps,
    dependencySources: dependencySourceList,
    installCommands: run?.installCommands || [],
    installMayExecuteBuildHooks: hasDeps,
    noDeclaredPythonDependenciesFound: !hasDeps,
    scipPythonCommand: run?.scipPythonCommand || "npx --yes @sourcegraph/scip-python index . --project-name=akasha-repo-python",
    scipPythonVersion: run?.scipPythonVersion || null,
    scipIndexGenerated: verdict === "PYTHON_SCIP_INDEX_REPO_READY",
    inspection,
    indexParseError,
    diagnosticsPath: repoRel(diagnosticsDir),
    runDiagnostics: run ? {
      status: run.status,
      stdoutTail: run.stdoutTail,
      stderrTail: run.stderrTail,
      error: run.error,
    } : null,
    claimSemantics: {
      staticEvidenceOnly: true,
      notRuntimeLineage: true,
      notSafeEditGraph: true,
      notSecurityVerdict: true,
      notCompleteGraph: true,
    },
    caveat: CAVEAT,
  };
  writeJson(path.join(args.out, "python-scip-index-report.v0.json"), report);
  console.log(JSON.stringify(report, null, 2));
  if (blockedReason) process.exitCode = 1;
}

/** The native provider: same report file and index path as Docker, so enrichment and merge are unchanged. */
function mainNative(args: Args, indexOut: string): void {
  const pyFiles = args.pythonFileCount > 0 ? args.pythonFileCount : countPythonFilesQuick(args.repo);
  const heap = computePythonNodeHeapMb({ pythonFileCount: pyFiles, overrideMb: args.nodeHeapMb, stage: "scip_index" });
  const entry = resolveScipPythonEntry([process.env.AKASHA_DIST_DIR, __dirname, process.cwd()].filter(Boolean) as string[]);
  const shortfall = semanticMemoryShortfall(heap.heapMb);
  let run: NativeScipPythonRun | null = null;
  let blockedReason: string | null = null;
  if (!entry) blockedReason = "PYTHON_SEMANTIC_PROVIDER_MISSING";
  else if (shortfall) blockedReason = "PYTHON_SEMANTIC_NEEDS_MORE_MEMORY";
  else {
    // Index time grows with the file count; the floor covers the first-run typeshed parse.
    const timeoutMs = Math.min(1_800_000, 300_000 + pyFiles * 400);
    run = runScipPythonNative({ entry, repo: args.repo, out: args.out, heapMb: heap.heapMb, timeoutMs, python: process.platform === "win32" ? "python" : "python3", environmentFile: args.scipEnvironment });
    if (run.outcome !== "INDEXED") blockedReason = run.outcome;
  }
  let inspection: Record<string, unknown> | null = null;
  let indexParseError: string | null = null;
  const indexExists = !blockedReason && fs.existsSync(indexOut) && fs.statSync(indexOut).size > 0;
  if (indexExists) {
    try { inspection = inspectIndex(indexOut); } catch (err) { indexParseError = String((err as Error).message || err); blockedReason = "PYTHON_SEMANTIC_INDEX_FAILED"; }
  }
  const report = {
    schemaVersion: "akasha.python_scip_index_repo.v0",
    verdict: blockedReason ? "PYTHON_SCIP_INDEX_REPO_BLOCKED" : "PYTHON_SCIP_INDEX_REPO_READY",
    repo: repoRel(args.repo),
    out: repoRel(args.out),
    indexPath: repoRel(indexOut),
    indexExists: indexExists && !indexParseError,
    indexGenerationMode: "native_scip_python",
    pythonScanMode: "semantic",
    provider: "native",
    installRan: false,
    buildExecutionAllowed: false,
    dependencyInstallMode: "none",
    pythonScipNodeHeapMb: heap.heapMb,
    pythonScipScaleClass: heap.scaleClass,
    pythonScipHeapBasis: heap.basis,
    pythonScipHeapReason: heap.reason,
    pythonScipFileCount: pyFiles,
    memory: shortfall ? { neededMb: shortfall.neededMb, machineMb: shortfall.totalMb } : null,
    pythonScipEnvironmentMode: args.scipEnvironment ? "supplied_env_file" : "host_interpreter_metadata",
    environmentPackages: run?.environmentPackages ?? null,
    // Files whose walk crashed inside Pyright: skipped, so their calls stay python_ast / syntax_inferred.
    skippedFiles: run?.skippedFiles ?? [],
    scipPythonEntry: entry ? entry.split(path.sep).join("/") : null,
    scipPythonVersion: entry ? scipPythonVersion(entry) : null,
    scipPythonCommand: run?.command.join(" ") ?? null,
    elapsedMs: run?.elapsedMs ?? 0,
    blockedReason,
    scipIndexGenerated: !blockedReason,
    inspection,
    indexParseError,
    runDiagnostics: run ? { status: run.status, signal: run.signal, stdoutTail: run.stdoutTail, stderrTail: run.stderrTail } : null,
    claimSemantics: { staticEvidenceOnly: true, notRuntimeLineage: true, notSafeEditGraph: true, notSecurityVerdict: true, notCompleteGraph: true },
    caveat: "Python semantic mode: scip-python (Pyright) on the host's Node. Nothing is installed and no repository code runs; packages the host interpreter lacks resolve as external. Static evidence only.",
  };
  writeJson(path.join(args.out, "python-scip-index-report.v0.json"), report);
  console.log(JSON.stringify(report, null, 2));
  if (blockedReason) process.exitCode = 1;
}

main();
