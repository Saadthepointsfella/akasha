import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { resolveInstallPaths } from "./akasha-setup-v0";

type ClientId = "claude-code" | "codex";
type ClientSpec = { id: ClientId; binary: string; configPath: string; addPrefix: string[]; getArgs: string[]; removeArgs: string[] };
const SERVER_NAME = "akasha";

function specs(home = os.homedir()): Record<ClientId, ClientSpec> {
  return {
    "claude-code": { id: "claude-code", binary: "claude", configPath: path.join(home, ".claude.json"), addPrefix: ["mcp", "add", "--scope", "user", SERVER_NAME, "--"], getArgs: ["mcp", "get", SERVER_NAME], removeArgs: ["mcp", "remove", "--scope", "user", SERVER_NAME] },
    codex: { id: "codex", binary: "codex", configPath: path.join(home, ".codex", "config.toml"), addPrefix: ["mcp", "add", SERVER_NAME, "--"], getArgs: ["mcp", "get", SERVER_NAME], removeArgs: ["mcp", "remove", SERVER_NAME] },
  };
}

function run(binary: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(binary, args, { encoding: "utf8", windowsHide: true });
  return { status: result.status, stdout: String(result.stdout ?? "").trim(), stderr: String(result.stderr ?? "").trim() };
}
function installed(spec: ClientSpec): boolean { return run(spec.binary, ["--version"]).status === 0; }
function serverCommand(): { command: string; args: string[] } {
  const paths = resolveInstallPaths();
  const cli = path.join(paths.distDir, "akasha-cli-v0.cjs");
  if (!fs.existsSync(cli)) throw new Error(`PACKAGED_CLI_MISSING: ${cli}`);
  return { command: process.execPath, args: [cli, "mcp"] };
}
function printable(parts: string[]): string { return parts.map((part) => /\s/.test(part) ? JSON.stringify(part) : part).join(" "); }
function backupConfig(spec: ClientSpec): string | null {
  if (!fs.existsSync(spec.configPath)) return null;
  const backup = `${spec.configPath}.akasha-backup-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  fs.copyFileSync(spec.configPath, backup);
  return backup;
}
function inspect(spec: ClientSpec): Record<string, unknown> {
  const onPath = installed(spec);
  if (!onPath) return { client: spec.id, status: "CLIENT_NOT_INSTALLED", changed: false, onPath: false, configured: false, configPath: spec.configPath };
  const result = run(spec.binary, spec.getArgs);
  return { client: spec.id, status: result.status === 0 ? "CONNECTED" : "NOT_CONNECTED", changed: false, onPath: true, configured: result.status === 0, configPath: spec.configPath, detail: result.status === 0 ? result.stdout : result.stderr };
}
function connectOne(spec: ClientSpec, apply: boolean): Record<string, unknown> {
  const current = inspect(spec);
  if (current.status === "CLIENT_NOT_INSTALLED") return current;
  const server = serverCommand(); const args = [...spec.addPrefix, server.command, ...server.args];
  if (!apply) return { ...current, status: "DRY_RUN", proposedCommand: printable([spec.binary, ...args]), changed: false };
  if (current.status === "CONNECTED") return { ...current, changed: false, idempotent: true };
  const backup = backupConfig(spec); const result = run(spec.binary, args); const verified = inspect(spec);
  return { ...verified, status: result.status === 0 && verified.status === "CONNECTED" ? "CONNECTED" : "FAILED", changed: result.status === 0, backup, command: printable([spec.binary, ...args]), stderr: result.stderr || null, recoveryCommand: printable([spec.binary, ...spec.removeArgs]) };
}
function removeOne(spec: ClientSpec, apply: boolean): Record<string, unknown> {
  const current = inspect(spec);
  if (current.status === "CLIENT_NOT_INSTALLED") return current;
  if (!apply) return { ...current, status: "DRY_RUN", proposedCommand: printable([spec.binary, ...spec.removeArgs]), changed: false };
  if (current.status !== "CONNECTED") return { ...current, status: "REMOVED", changed: false, idempotent: true };
  const backup = backupConfig(spec); const result = run(spec.binary, spec.removeArgs); const verified = inspect(spec);
  return { ...verified, status: result.status === 0 && verified.status !== "CONNECTED" ? "REMOVED" : "FAILED", changed: result.status === 0, backup, command: printable([spec.binary, ...spec.removeArgs]), stderr: result.stderr || null };
}
function print(value: unknown, json: boolean): void {
  if (json) { console.log(JSON.stringify(value, null, 2)); return; }
  const rows = Array.isArray(value) ? value : [value];
  for (const row of rows as Array<Record<string, unknown>>) { console.log(`${row.client}: ${row.status}`); if (row.proposedCommand) console.log(`  proposed: ${row.proposedCommand}`); if (row.backup) console.log(`  backup: ${row.backup}`); }
}

const reorderNote = "To change the order of a function's arguments everywhere, run `akasha change reorder <name> \"<new order>\"` first. Don't search for the function. If it is still running, wait once with yield_time_ms 300000. DONE means the edits are made and the compiler passed: answer and stop. NEEDS_YOU: fix only the listed lines.";

function projectNote(apply: boolean, json: boolean): void {
  const file = "AGENTS.md";
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("CONNECT_UNSAFE_AGENTS_FILE");
  const previous = stat ? fs.readFileSync(file, "utf8") : "";
  const present = previous.includes(reorderNote);
  const preview = { file, note: reorderNote, present, apply };
  console.log(json ? JSON.stringify(preview) : [file, reorderNote, present ? "Already present." :
    apply ? "Adding this note." : "Run akasha connect --apply to add it."].join("\n"));
  if (apply && !present) {
    const newline = previous.includes("\r\n") ? "\r\n" : "\n";
    fs.appendFileSync(file, (previous ? newline.repeat(previous.endsWith("\n") ? 1 : 2) : "") + reorderNote + newline,
      { flag: stat ? "a" : "wx" });
  }
}

export function runConnectCli(argv: string[]): void {
  const all = specs(); const json = argv.includes("--json"); const apply = argv.includes("--apply"); const subcommand = argv[0] ?? "status";
  if (argv.every(a => ["--apply", "--json"].includes(a))) return projectNote(apply, json);
  if (subcommand === "--help" || subcommand === "-h") { console.log("akasha connect <claude-code|codex|status|remove CLIENT> [--apply] [--json]"); console.log("Without --apply, connect/remove only print the proposed native client command."); return; }
  if (subcommand === "status") { print([inspect(all["claude-code"]), inspect(all.codex)], json); return; }
  if (subcommand === "remove") { const client = argv[1] as ClientId; if (!all[client]) throw new Error("CONNECT_CLIENT_REQUIRED: claude-code or codex"); print(removeOne(all[client], apply), json); return; }
  const client = subcommand as ClientId; if (!all[client]) throw new Error(`CONNECT_CLIENT_UNKNOWN: ${subcommand}`); print(connectOne(all[client], apply), json);
}
