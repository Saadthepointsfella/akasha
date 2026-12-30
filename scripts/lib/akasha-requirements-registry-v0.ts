/**
 * Akasha Requirements Registry v0 — single source of truth for toolchain dependencies.
 *
 * Every entry: stack, tool, probe command, why it's needed, what degrades without it,
 * install hint per OS, optional flag.
 */
import { execSync } from "node:child_process";
import os from "node:os";

export type InstallMethod = "npm" | "script" | "system_pkg" | "manual_link";

export interface InstallSpec {
  method: InstallMethod;
  command: { darwin: string; win32: string; linux: string };
  consent_required: true;        // always true, per-item
  user_local: boolean;           // true = no sudo needed
  smoke_tier: string;            // tier this toolchain unlocks
  smoke_fixture?: string;        // path to smoke test fixture
  why_manual?: string;           // present for manual_link entries; shown to the user
}

export interface ToolRequirement {
  stack: "core" | "python" | "typescript" | "rust" | "docker";
  tool: string;
  probe: string[];               // command + args to test presence
  versionExtract?: RegExp;       // regex to extract version from probe output
  minVersion?: string;           // minimum version (informational)
  why: string;                   // what it unlocks
  degradation_without: string;   // what happens without it
  optional: boolean;
  install_hint: {
    darwin: string;
    win32: string;
    linux: string;
  };
  install?: InstallSpec;         // install automation (absent = manual only)
}

export const REQUIREMENTS: readonly ToolRequirement[] = [
  // ── Core ──
  {
    stack: "core", tool: "node", probe: ["node", "--version"],
    versionExtract: /v?(\d+\.\d+\.\d+)/, minVersion: "18.0.0",
    why: "Runtime for all Akasha scripts",
    degradation_without: "Nothing runs",
    optional: false,
    install_hint: { darwin: "brew install node", win32: "winget install OpenJS.NodeJS.LTS", linux: "nvm install --lts" },
  },
  {
    stack: "core", tool: "pnpm", probe: ["pnpm", "--version"],
    versionExtract: /(\d+\.\d+\.\d+)/,
    why: "Package manager for the monorepo",
    degradation_without: "Cannot install dependencies or run scripts",
    optional: false,
    install_hint: { darwin: "npm install -g pnpm", win32: "npm install -g pnpm", linux: "npm install -g pnpm" },
  },
  {
    stack: "core", tool: "git", probe: ["git", "--version"],
    versionExtract: /git version (\d+\.\d+\.\d+)/,
    why: "Source control, commit tracking",
    degradation_without: "Cannot clone repos or track commits",
    optional: false,
    install_hint: { darwin: "xcode-select --install", win32: "winget install Git.Git", linux: "apt install git" },
  },
  // ── Python ──
  {
    stack: "python", tool: "python3", probe: ["python3", "--version"],
    versionExtract: /Python (\d+\.\d+\.\d+)/,
    why: "Python AST substrate builder (scripts/build-python-language-substrate-v0.py)",
    degradation_without: "Python substrate skipped — no Python CALLS edges, no Python coverage",
    optional: true,
    install_hint: { darwin: "brew install python3 OR xcode-select --install (includes python3)", win32: "winget install Python.Python.3.12", linux: "apt install python3" },
    install: {
      method: "system_pkg",
      command: { darwin: "brew install python3", win32: "winget install Python.Python.3.12", linux: "sudo apt install -y python3" },
      consent_required: true,
      user_local: false,
      smoke_tier: "python_ast",
      smoke_fixture: "test-fixtures/init-smoke/python-mini",
    },
  },
  // ── TypeScript ──
  {
    stack: "typescript", tool: "ts-morph", probe: ["node", "-e", "try{require.resolve('ts-morph');console.log('present')}catch{process.exit(1)}"],
    why: "TypeScript base substrate builder (syntactic observation via ts-morph)",
    degradation_without: "TypeScript substrate skipped — no TS CALLS edges, no TS coverage",
    optional: true,
    install_hint: { darwin: "pnpm install (already in devDependencies)", win32: "pnpm install", linux: "pnpm install" },
  },
  {
    stack: "typescript", tool: "scip-typescript", probe: ["pnpm", "dlx", "@sourcegraph/scip-typescript", "--help"],
    why: "TypeScript SCIP semantic overlay (scip_typescript precise tier, resolves references for CALLS edges)",
    degradation_without: "TypeScript stuck at syntax tier (search_based) — no resolved references, no CALLS edges",
    optional: true,
    install_hint: { darwin: "pnpm dlx @sourcegraph/scip-typescript (invoked automatically by scan with --allow-network)", win32: "pnpm dlx @sourcegraph/scip-typescript", linux: "pnpm dlx @sourcegraph/scip-typescript" },
    install: {
      method: "npm",
      command: { darwin: "pnpm dlx @sourcegraph/scip-typescript --help", win32: "pnpm dlx @sourcegraph/scip-typescript --help", linux: "pnpm dlx @sourcegraph/scip-typescript --help" },
      consent_required: true,
      user_local: true,
      smoke_tier: "scip_typescript",
      smoke_fixture: "test-fixtures/init-smoke/ts-mini",
    },
  },
  // ── Rust ──
  {
    stack: "rust", tool: "cargo", probe: ["cargo", "--version"],
    versionExtract: /cargo (\d+\.\d+\.\d+)/,
    why: "Rust substrate builder + rust-analyzer SCIP",
    degradation_without: "Rust substrate skipped — no Rust CALLS edges, no Rust coverage",
    optional: true,
    install_hint: { darwin: "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh", win32: "winget install Rustlang.Rustup", linux: "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh" },
    install: {
      method: "script",
      command: { darwin: "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --no-modify-path", win32: "winget install Rustlang.Rustup", linux: "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --no-modify-path" },
      consent_required: true,
      user_local: true,
      smoke_tier: "lexical_only",
      smoke_fixture: "test-fixtures/init-smoke/rust-mini",
    },
  },
  {
    stack: "rust", tool: "rust-analyzer", probe: ["rust-analyzer", "--version"],
    versionExtract: /rust-analyzer (\d+-\d+-\d+)/,
    why: "SCIP semantic index for Rust (precise tier)",
    degradation_without: "Rust semantic tier unavailable — lexical-only substrate",
    optional: true,
    install_hint: { darwin: "rustup component add rust-analyzer", win32: "rustup component add rust-analyzer", linux: "rustup component add rust-analyzer" },
  },
  // ── Docker ──
  {
    stack: "docker", tool: "docker", probe: ["docker", "--version"],
    versionExtract: /Docker version (\d+\.\d+\.\d+)/,
    why: "Python SCIP precise mode (scip_python via Docker)",
    degradation_without: "Python precise tier unavailable — AST-only substrate (search_based)",
    optional: true,
    install_hint: { darwin: "brew install --cask docker OR https://docs.docker.com/desktop/", win32: "winget install Docker.DockerDesktop", linux: "https://docs.docker.com/engine/install/" },
    install: {
      method: "manual_link",
      command: {
        darwin: "https://docs.docker.com/desktop/setup/install/mac-install/",
        win32: "https://docs.docker.com/desktop/setup/install/windows-install/",
        linux: "https://docs.docker.com/engine/install/",
      },
      consent_required: true,
      user_local: false,
      smoke_tier: "scip_python",
      why_manual: "Docker includes a daemon and platform-specific desktop or engine setup, so Akasha does not install or start it automatically.",
    },
  },
];

export interface ProbeResult {
  tool: string;
  stack: string;
  status: "ok" | "missing" | "optional_missing";
  version: string | null;
  why: string;
  hint: string;
  degradation: string;
}

// Cross-platform tool probe. On Windows, CreateProcess launches only .exe/.com directly;
// .cmd/.bat shims (pnpm, npx) resolve solely through the shell. Mirror the pnpmSpawn helper
// in run-akasha-repo-scan-v0.ts: try a direct spawn first — this keeps the `node -e` ts-morph
// probe intact, since shell:true concatenates and mangles its quoted payload — then fall back
// to `cmd /c` on Windows only when the command did not resolve (r.error / status === null).
// Also remap python3 -> python on Windows: the pipeline (run-akasha-repo-scan-v0.ts) invokes
// `python`, not the absent `python3` MS-Store alias, so the doctor must probe the same binary.
function probeTool(probe: readonly string[]): { ok: boolean; stdout: string } {
  const { spawnSync } = require("node:child_process");
  const opts = { encoding: "utf8" as const, timeout: 10000, stdio: ["pipe", "pipe", "pipe"] as const, cwd: process.cwd() };
  const argv = process.platform === "win32" && probe[0] === "python3" ? ["python", ...probe.slice(1)] : [...probe];
  let r = spawnSync(argv[0], argv.slice(1), opts);
  if (process.platform === "win32" && (r.error || r.status === null)) {
    r = spawnSync("cmd", ["/c", ...argv], opts);
  }
  return { ok: r.status === 0 && !r.error, stdout: (r.stdout || "").trim() };
}

export function probeAll(): ProbeResult[] {
  const platform = os.platform() as "darwin" | "win32" | "linux";
  return REQUIREMENTS.map((req) => {
    let version: string | null = null;
    let found = false;
    try {
      const { ok, stdout } = probeTool(req.probe);
      if (!ok) throw new Error("probe failed");
      found = true;
      if (req.versionExtract) {
        const m = stdout.match(req.versionExtract);
        if (m) version = m[1]!;
      } else {
        version = "present";
      }
    } catch {
      found = false;
    }
    return {
      tool: req.tool,
      stack: req.stack,
      status: found ? "ok" : (req.optional ? "optional_missing" : "missing"),
      version,
      why: req.why,
      hint: req.install_hint[platform] ?? req.install_hint.linux,
      degradation: req.degradation_without,
    };
  });
}

export function printDoctorTable(results: ProbeResult[]): void {
  console.log("\n  Akasha Doctor — toolchain status\n");
  console.log("  " + "Tool".padEnd(18) + "Stack".padEnd(14) + "Status".padEnd(20) + "Version".padEnd(16) + "Hint");
  console.log("  " + "─".repeat(90));
  for (const r of results) {
    const statusLabel = r.status === "ok" ? "OK" : r.status === "missing" ? "MISSING" : "OPTIONAL-MISSING";
    const statusColor = r.status === "ok" ? "\x1b[32m" : r.status === "missing" ? "\x1b[31m" : "\x1b[33m";
    console.log(`  ${statusColor}${r.tool.padEnd(18)}${r.stack.padEnd(14)}${statusLabel.padEnd(20)}${(r.version ?? "—").padEnd(16)}\x1b[0m${r.status !== "ok" ? r.hint : ""}`);
  }
  console.log();
  const coreOk = results.filter((r) => r.stack === "core" && r.status === "ok").length;
  const coreTotal = results.filter((r) => r.stack === "core").length;
  const stacksUsable = ["python", "typescript", "rust"].filter((s) => results.some((r) => r.stack === s && r.status === "ok")).length;
  console.log(`  Core: ${coreOk}/${coreTotal} OK · Stacks usable: ${stacksUsable}/3`);
  if (results.some((r) => r.status === "missing")) {
    console.log("  ⚠ Required tools missing — install them to proceed.");
  }
  console.log();
}
