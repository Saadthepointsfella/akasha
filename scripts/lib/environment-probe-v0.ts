// Akasha environment probe + OS-aware remediation (Agent-Driven Setup CLI v0).
//
// READ-ONLY. This module NEVER mutates machine state (never starts docker, never installs anything).
// It only PROBES (docker installed? daemon up? node version? per-language extraction availability?)
// and EMITS exact, OS-aware remediation commands for an AGENT to run. The agent (or the CLI wrapper
// under the explicit --auto-start-docker opt-in) is what executes a remedy — the engine stays hands-off.
//
// Determinism: probe results can be OVERRIDDEN (probeOverrides) so the decision/remedy logic is unit-
// testable for every OS + docker state without touching a real daemon. Overrides change only what is
// observed; they never fabricate scan results.

import { spawnSync } from "node:child_process";
import { NODE_MIN_MAJOR } from "./akasha-capability-lanes-v0";

export type OSKind = "windows" | "macos" | "linux" | "unknown";

export function osKind(platform: string = process.platform): OSKind {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "macos";
  if (platform === "linux") return "linux";
  return "unknown";
}

export interface DockerProbe {
  installed: boolean;
  daemonRunning: boolean;
  cliVersion: string | null;
  daemonError: string | null;
}

export interface NodeProbe { version: string; majorOk: boolean; }

export interface LanguageExtractionAvailability {
  language: string;
  // What the SCIP/data extraction path needs beyond the default scan.
  dataExtractionRequires: "docker" | "cargo" | "none";
  // Is that requirement currently satisfied?
  available: boolean;
  note: string;
}

export interface EnvironmentProbe {
  os: OSKind;
  node: NodeProbe;
  docker: DockerProbe;
  cargo: { installed: boolean; version: string | null };
  network: { allowedByDefault: boolean; note: string };
  languages: LanguageExtractionAvailability[];
}

export interface ProbeOverrides {
  os?: OSKind;
  dockerInstalled?: boolean;
  dockerDaemonRunning?: boolean;
  cargoInstalled?: boolean;
}

function runOk(cmd: string, args: string[]): { ok: boolean; out: string; err: string } {
  try {
    const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 20_000 });
    return { ok: r.status === 0, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
  } catch {
    return { ok: false, out: "", err: "spawn_failed" };
  }
}

export function probeDocker(overrides: ProbeOverrides = {}): DockerProbe {
  if (overrides.dockerInstalled !== undefined || overrides.dockerDaemonRunning !== undefined) {
    const installed = overrides.dockerInstalled ?? true;
    const daemonRunning = installed ? (overrides.dockerDaemonRunning ?? false) : false;
    return { installed, daemonRunning, cliVersion: installed ? "overridden" : null, daemonError: daemonRunning ? null : "overridden_down" };
  }
  const version = runOk("docker", ["--version"]);
  if (!version.ok) return { installed: false, daemonRunning: false, cliVersion: null, daemonError: "docker CLI not found" };
  // `docker info` returns non-zero when the CLI is present but the daemon is unreachable.
  const info = runOk("docker", ["info", "--format", "{{.ServerVersion}}"]);
  return {
    installed: true,
    daemonRunning: info.ok,
    cliVersion: version.out || null,
    daemonError: info.ok ? null : (info.err || "docker daemon unreachable"),
  };
}

export function probeEnvironment(overrides: ProbeOverrides = {}): EnvironmentProbe {
  const os = overrides.os ?? osKind();
  const nodeVersion = process.version;
  const major = Number((nodeVersion.match(/^v(\d+)/) || [])[1] || 0);
  const docker = probeDocker(overrides);
  const cargoCheck = overrides.cargoInstalled !== undefined
    ? { ok: overrides.cargoInstalled, out: overrides.cargoInstalled ? "overridden" : "" }
    : runOk("cargo", ["--version"]);

  const languages: LanguageExtractionAvailability[] = [
    {
      language: "python",
      dataExtractionRequires: "docker",
      available: docker.daemonRunning,
      note: "Python ORM DATA extraction needs SCIP, which runs scip-python inside a Docker container. Requires a running Docker daemon.",
    },
    {
      language: "typescript",
      dataExtractionRequires: "none",
      available: true,
      note: "TS/JS DATA bridges dispatch from the default scan; no docker needed.",
    },
    {
      language: "rust",
      dataExtractionRequires: "cargo",
      available: Boolean(cargoCheck.ok),
      note: "Rust SCIP (build-scip) needs the cargo/scip-rust toolchain; lexical DATA bridges work without it.",
    },
  ];

  return {
    os,
    node: { version: nodeVersion, majorOk: major >= NODE_MIN_MAJOR },
    docker,
    cargo: { installed: Boolean(cargoCheck.ok), version: cargoCheck.ok ? (cargoCheck.out || null) : null },
    network: { allowedByDefault: false, note: "Akasha defaults network OFF; build-scip dependency install needs --allow-network true (agent-mode passes it automatically when escalating)." },
    languages,
  };
}

export interface Remedy {
  description: string;
  commands: string[];
  waitForReady: string | null;
  note: string;
}

// OS-aware command(s) to START the Docker daemon. EMITTED for an agent to run — never auto-run here.
export function dockerStartRemedy(os: OSKind): Remedy {
  switch (os) {
    case "macos":
      return {
        description: "Start Docker Desktop (the daemon must be running for SCIP-backed Python DATA extraction).",
        commands: ["open -a Docker"],
        waitForReady: 'until docker info >/dev/null 2>&1; do sleep 2; done',
        note: "Docker Desktop takes ~10-30s to become ready; wait for `docker info` to succeed before re-running.",
      };
    case "linux":
      return {
        description: "Start the Docker daemon (systemd).",
        commands: ["sudo systemctl start docker"],
        waitForReady: 'until docker info >/dev/null 2>&1; do sleep 1; done',
        note: "If not using systemd, start your docker service equivalently. Wait for `docker info` to succeed.",
      };
    case "windows":
      return {
        description: "Start Docker Desktop (the daemon must be running for SCIP-backed Python DATA extraction).",
        commands: ['Start-Process "$Env:ProgramFiles\\Docker\\Docker\\Docker Desktop.exe"'],
        waitForReady: 'do { Start-Sleep -Seconds 2 } until (docker info 2>$null)',
        note: "PowerShell. Docker Desktop takes ~20-60s to become ready on Windows; wait for `docker info` to succeed before re-running.",
      };
    default:
      return {
        description: "Start the Docker daemon for your platform.",
        commands: ["# start the Docker daemon (platform-specific)"],
        waitForReady: 'until docker info >/dev/null 2>&1; do sleep 2; done',
        note: "Could not determine OS; start Docker manually and wait for `docker info` to succeed.",
      };
  }
}

// The exact command an agent runs to start docker under the --auto-start-docker opt-in (no wait wrapper;
// the CLI polls separately). Returns null when we cannot form one.
export function dockerStartCommand(os: OSKind): { cmd: string; args: string[] } | null {
  switch (os) {
    case "macos": return { cmd: "open", args: ["-a", "Docker"] };
    case "linux": return { cmd: "sudo", args: ["systemctl", "start", "docker"] };
    case "windows": return { cmd: "powershell", args: ["-NoProfile", "-Command", 'Start-Process "$Env:ProgramFiles\\Docker\\Docker\\Docker Desktop.exe"'] };
    default: return null;
  }
}

// Poll the docker daemon until ready or timeout. READ-ONLY (does not start anything).
export function waitForDockerReady(timeoutMs = 180_000, intervalMs = 2_000): boolean {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (probeDocker().daemonRunning) return true;
    if (Date.now() >= deadline) return false;
    const wait = spawnSync(process.platform === "win32" ? "powershell" : "sh",
      process.platform === "win32" ? ["-NoProfile", "-Command", `Start-Sleep -Milliseconds ${intervalMs}`] : ["-c", `sleep ${Math.ceil(intervalMs / 1000)}`],
      { timeout: intervalMs + 5_000 });
    void wait;
  }
}
