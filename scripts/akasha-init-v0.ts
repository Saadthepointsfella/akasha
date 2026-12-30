#!/usr/bin/env tsx
/**
 * Akasha Init v0 — registration + toolchain verification + routing line.
 *
 * Verbs:
 *   akasha claude install  — register MCP server + optional routing hook
 *   akasha doctor          — probe all toolchains
 *   akasha verify <stack>  — smoke-scan fixture to prove the stack works
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { probeAll, printDoctorTable, REQUIREMENTS, type ProbeResult } from "./lib/akasha-requirements-registry-v0";
import { cmds } from "./lib/akasha-command-emitter-v0";
import * as pkgRuntime from "./lib/akasha-pkg-runtime-v0";

const ROOT = process.cwd();
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ── The measured T4 routing line (verbatim from akasha-mcp-adoption-v1) — --with-mcp ONLY now ──
// Retired from the default install: it summons MCP ceremony that the `akasha` skill now carries as
// routing. Kept behind --with-mcp for adoption-study parity. (idle-cost-v1)
const ROUTING_LINE = "For exhaustive enumeration questions, call the corresponding verified navigation tool before answering.";

// ── Default SessionStart line: one sentence pointing at the skill (the discovery layer) ──
const SKILL_POINTER_LINE = "Akasha topology is available via the akasha skill — verified caller/reference/blast-radius queries on indexed repos, with exact CLI commands and an honest when-to-decline row.";

// ── Editor config paths ──
const EDITOR_CONFIGS: Record<string, { mcpJsonPath: (repoRoot: string) => string; settingsJsonPath: (repoRoot: string) => string }> = {
  claude: {
    mcpJsonPath: (r) => path.join(r, ".mcp.json"),
    settingsJsonPath: (r) => path.join(r, ".claude", "settings.json"),
  },
  // cursor, windsurf, etc. — same writer, different config path (stubbed)
};

// ── MCP registration payload ──
function mcpRegistration(): Record<string, unknown> {
  return {
    mcpServers: {
      "akasha-dogfood-context": {
        type: "stdio",
        command: "pnpm",
        args: ["akasha:mcp:dogfood:v0"],
        env: {},
      },
    },
  };
}

// ── SessionStart hook content ──
const ROUTING_HOOK = {   // --with-mcp: today's T4 line
  matcher: "startup",
  hooks: [{ type: "command", command: `echo "${ROUTING_LINE}"` }],
};
const SKILL_HOOK = {     // default: slim pointer at the skill
  matcher: "startup",
  hooks: [{ type: "command", command: `echo '${SKILL_POINTER_LINE}'` }],
};

const CLAUDE_PROJECT_FILES = Object.freeze([
  ".claude/commands/onboard.md",
  ".claude/commands/akasha.md",
  ".claude/skills/onboard/SKILL.md",
  ".claude/skills/akasha/SKILL.md",   // idle-cost-v1: the discovery skill (default install)
]);

function portableAbsolute(input: string): string {
  return path.resolve(input).replaceAll("\\", "/");
}

function findRunRoot(repoRoot: string): string | null {
  const topologyRepos = path.join(PACKAGE_ROOT, "topology", "repos");
  if (!fs.existsSync(topologyRepos)) return null;
  const target = portableAbsolute(repoRoot).toLowerCase();
  const matches: Array<{ runRoot: string; capturedAt: number }> = [];
  for (const entry of fs.readdirSync(topologyRepos, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const runRoot = path.join(topologyRepos, entry.name);
    const metadataPath = path.join(runRoot, "akasha-repo-source.v0.json");
    if (!fs.existsSync(metadataPath)) continue;
    try {
      const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
      const source = metadata?.resolvedRepoInput;
      if (typeof source?.workingTreePath !== "string") continue;
      if (portableAbsolute(source.workingTreePath).toLowerCase() !== target) continue;
      const timestamp = Date.parse(source.capturedAt ?? source.resolvedAt ?? "");
      matches.push({ runRoot, capturedAt: Number.isFinite(timestamp) ? timestamp : 0 });
    } catch {
      // Ignore malformed unrelated run metadata; it cannot identify this target.
    }
  }
  matches.sort((a, b) => b.capturedAt - a.capturedAt || b.runRoot.localeCompare(a.runRoot));
  return matches[0]?.runRoot ?? null;
}

function renderProjectFile(relativePath: string, repoRoot: string): string {
  const template = fs.readFileSync(path.join(PACKAGE_ROOT, relativePath), "utf8");
  if (relativePath !== ".claude/skills/akasha/SKILL.md") return template;
  const runRoot = findRunRoot(repoRoot);
  const runRootValue = runRoot
    ? portableAbsolute(runRoot)
    : "NOT_SCANNED_YET -- run the absolute scan command below first";
  return template
    .replaceAll("{{AKASHA_ROOT}}", portableAbsolute(PACKAGE_ROOT))
    .replaceAll("{{RUN_ROOT}}", runRootValue);
}

function mergeClaudeSettings(existing: Record<string, any>, withMcp: boolean): Record<string, any> {
  const existingHooks = existing.hooks && typeof existing.hooks === "object" ? existing.hooks : {};
  const existingSessionStart = Array.isArray(existingHooks.SessionStart) ? existingHooks.SessionStart : [];
  // Strip ANY prior akasha startup hook (either the T4 routing line or the skill pointer) so re-install
  // and mode-switch (--with-mcp ↔ default) are idempotent.
  const akashaCommands = new Set([ROUTING_HOOK.hooks[0]!.command, SKILL_HOOK.hooks[0]!.command]);
  const isAkashaHookCommand = (command: unknown): boolean => akashaCommands.has(command as string)
    || (typeof command === "string" && command.includes("Akasha topology is available via the"));
  const withoutPriorAkashaHook = existingSessionStart.filter((group: any) => !(
    group?.matcher === "startup"
    && Array.isArray(group?.hooks)
    && group.hooks.some((hook: any) => hook?.type === "command" && isAkashaHookCommand(hook?.command))
  ));
  const hookToAdd = withMcp ? ROUTING_HOOK : SKILL_HOOK;
  return {
    ...existing,
    hooks: {
      ...existingHooks,
      SessionStart: [...withoutPriorAkashaHook, hookToAdd],
    },
  };
}

// ── akasha claude install ──
export function claudeInstall(
  opts: { yes: boolean; withMcp: boolean },
  repoRoot = ROOT,
): void {
  const editor = "claude";
  const config = EDITOR_CONFIGS[editor]!;
  const mcpPath = config.mcpJsonPath(repoRoot);
  const settingsPath = config.settingsJsonPath(repoRoot);

  console.log(`\n  Akasha Claude Install  ${opts.withMcp ? "(--with-mcp: MCP server enabled)" : "(default: skill + CLI; MCP on-demand)"}\n`);

  // 1. MCP registration — DEFAULT OMITS IT (on-demand). The skill + CLI carry the work surface with
  //    zero idle schema cost; the MCP server (stateful doors: transplant, /onboard) is started with
  //    consent via /onboard or restored wholesale with --with-mcp. (idle-cost-v1)
  let mcpContent: string | null = null;
  // UX-FIX-WAVE-V0 / FIX 1 (F2 class, packaged mode): the MCP registration points at a repo dev script
  // (`pnpm akasha:mcp:dogfood:v0`) that does not exist in the published package, so writing it into a
  // user's .mcp.json would register a server that can never start. Refuse honestly instead of shipping a
  // broken config. Bundling the MCP server as a CLI verb is an OPERATOR DECISION.
  if (opts.withMcp && pkgRuntime.packaged()) {
    console.log(`  MCP server: not written to .mcp.json. The installed package serves MCP as \`akasha mcp\`;`);
    console.log(`    register it once for your user with: akasha connect claude-code --apply`);
    opts = { ...opts, withMcp: false };
  }
  if (opts.withMcp) {
    const mcpPayload = mcpRegistration();
    const existingMcp = fs.existsSync(mcpPath) ? JSON.parse(fs.readFileSync(mcpPath, "utf8")) : {};
    const merged = { ...existingMcp, mcpServers: { ...(existingMcp.mcpServers || {}), ...mcpPayload.mcpServers } };
    mcpContent = JSON.stringify(merged, null, 2) + "\n";
    console.log(`  Will write ${mcpPath}:`);
    console.log(`    + mcpServers.akasha-dogfood-context (stdio, started on demand by the akasha CLI)`);
  } else {
    console.log(`  MCP server: OMITTED by default (no idle schema load). Start on-demand for stateful`);
    console.log(`    doors (transplant, /onboard), or re-run with --with-mcp to register it.`);
  }

  // 2. SessionStart hook — always written; default = slim skill pointer, --with-mcp = T4 routing line.
  const existingSettings = fs.existsSync(settingsPath) ? JSON.parse(fs.readFileSync(settingsPath, "utf8")) : {};
  const settingsContent: string | null = JSON.stringify(mergeClaudeSettings(existingSettings, opts.withMcp), null, 2) + "\n";
  console.log(`  Will merge ${settingsPath}:`);
  console.log(`    + hooks.SessionStart[matcher=startup] (${opts.withMcp ? "T4 routing line" : "skill pointer"})`);

  // Tolerant: a .claude template that isn't present (e.g. not bundled in the published package) is SKIPPED,
  // never a crash. The onboarding skill ships separately under the package's skills/ dir; this .claude
  // registration is best-effort. Honest: skipped files are reported, not silently dropped.
  const skippedProjectFiles: string[] = [];
  const projectFiles = CLAUDE_PROJECT_FILES.map((relativePath) => {
    try {
      return { relativePath, destination: path.join(repoRoot, relativePath), content: renderProjectFile(relativePath, repoRoot) };
    } catch {
      skippedProjectFiles.push(relativePath);
      return null;
    }
  }).filter((f): f is { relativePath: string; destination: string; content: string } => f !== null);
  for (const file of projectFiles) console.log(`  Will write ${file.destination}`);
  if (skippedProjectFiles.length) console.log(`  (skipped ${skippedProjectFiles.length} unbundled .claude template(s): ${skippedProjectFiles.join(", ")} — the akasha skill ships under the package's skills/ dir)`);

  if (!opts.yes) {
    console.log("\n  Pass --yes to write. Showing what would be written.\n");
    return;
  }

  // Write
  if (mcpContent) {
    fs.writeFileSync(mcpPath, mcpContent);
    console.log(`  ✓ ${mcpPath} written`);
  }

  if (settingsContent) {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, settingsContent);
    console.log(`  ✓ ${settingsPath} written`);
  }

  for (const file of projectFiles) {
    fs.mkdirSync(path.dirname(file.destination), { recursive: true });
    fs.writeFileSync(file.destination, file.content);
    console.log(`  ✓ ${file.destination} written`);
  }

  // 3. Golden path — CLI-first (skill = discovery, CLI = work, MCP = sessions).
  // UX-FIX-WAVE-V0 / FIX 1: these were dev-repo `pnpm akasha:*` scripts that do not exist for an
  // installed user; the emitter renders the real invocation. FIX 4 (F14): only surfaces that were
  // ACTUALLY installed are advertised — /onboard used to be recommended in the same breath as being
  // skipped.
  const onboardInstalled = !skippedProjectFiles.some((f) => /commands[\\/]onboard\.md$/.test(f));
  console.log("\n  Golden path (CLI-first):");
  console.log(`    1. ${cmds.scanStatus()}          (poll the scan → tier verdict)`);
  console.log(`    2. ${cmds.whoCalls({ file: "<f>", line: "<l>" })}   (verified callers)`);
  console.log("       --run <runRoot> is the index to read. Without it, who-calls reads .akasha/topology,");
  console.log("       which only `akasha agent-scan` writes. After `akasha init`, pass index.runRoot from `akasha status --json`.");
  console.log("       (the `akasha` skill carries the exact commands + when to prefer grep)");
  if (onboardInstalled) {
    console.log("\n  Next steps:");
    console.log("    open claude in this directory → type /onboard (offers to start the server for stateful doors)\n");
  } else {
    console.log("\n  Next steps:");
    console.log(`    ${cmds.scanStatus()}   (watch the scan; the tier verdict prints on completion)`);
    console.log(`    stateful doors (transplant, /onboard) are NOT installed here — register the MCP server with: akasha connect claude-code --apply\n`);
  }
}

// ── akasha verify <stack> ──
function verifyStack(stack: string): void {
  const req = REQUIREMENTS.find((r) => r.stack === stack && r.install?.smoke_fixture);
  if (!req) {
    console.log(JSON.stringify({ error: `no smoke fixture for stack: ${stack}`, available: REQUIREMENTS.filter((r) => r.install?.smoke_fixture).map((r) => r.stack) }));
    return;
  }

  const fixture = path.join(ROOT, req.install!.smoke_fixture!);
  if (!fs.existsSync(fixture)) {
    console.log(JSON.stringify({ error: `fixture not found: ${fixture}` }));
    return;
  }

  console.log(`\n  Verifying ${stack} via fixture scan: ${req.install!.smoke_fixture}\n`);

  const { spawnSync } = require("node:child_process");
  const cmd = process.platform === "win32" ? "cmd" : "pnpm";
  const args = process.platform === "win32"
    ? ["/c", "pnpm", "akasha:repo:scan:v0", "--", "--repo", fixture, "--no-ui-autoboot"]
    : ["akasha:repo:scan:v0", "--", "--repo", fixture, "--no-ui-autoboot"];
  const result = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", timeout: 120000, shell: process.platform !== "win32" });

  // Check if substrate was produced
  const slugDir = fs.readdirSync(path.join(ROOT, "topology/repos")).find((d) => d.includes(path.basename(fixture)));
  if (!slugDir) {
    console.log(JSON.stringify({ status: "FAILED", reason: "scan produced no run root", stderr: (result.stderr || "").slice(-300) }));
    return;
  }

  const baseDir = path.join(ROOT, "topology/repos", slugDir, `language-substrate/${stack}/base/v1`);
  const summaryPath = path.join(baseDir, "language_substrate_summary.json");
  if (!fs.existsSync(summaryPath)) {
    console.log(JSON.stringify({ status: "FAILED", reason: `no substrate summary at ${summaryPath}` }));
    return;
  }

  const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
  console.log(JSON.stringify({
    status: "INSTALLED_VERIFIED",
    stack,
    tier: summary.substrateEvidenceTier || req.install!.smoke_tier,
    files: summary.counts?.files,
    symbols: summary.counts?.symbols,
    references: summary.counts?.references,
    fixture: req.install!.smoke_fixture,
  }, null, 2));
}

// ── MCP tool: akasha.setup_status ──
export function setupStatus(targetRepo?: string): Record<string, unknown> {
  return setupStatusFromResults(probeAll(), targetRepo);
}

export function setupStatusFromResults(results: readonly ProbeResult[], targetRepo?: string): Record<string, unknown> {
  const platform = os.platform() as "darwin" | "win32" | "linux";

  const stacks: Record<string, unknown> = {};
  for (const r of results) {
    if (r.stack === "core") continue;
    const req = REQUIREMENTS.find((rq) => rq.tool === r.tool);
    stacks[r.tool] = {
      state: r.status === "ok"
        ? "ready"
        : (req?.install?.method === "manual_link" ? "manual_required" : (req?.install ? "installable" : "manual_required")),
      unlocks: r.why,
      degradation_without: r.degradation,
      probe: r.tool,
      ...(req?.install ? {
        install: {
          method: req.install.method,
          command: req.install.command[platform],
          user_local: req.install.user_local,
          consent_note: req.install.method === "manual_link" ? "Manual install required — cannot be automated." : req.install.user_local ? "User-local install, no sudo needed." : "System package — requires consent.",
        },
      } : {}),
      ...(req?.install?.method === "manual_link" ? {
        manual: {
          url: req.install.command[platform],
          why: req.install.why_manual ?? "Manual installation is required for this toolchain.",
        },
      } : {}),
    };
  }

  return {
    schemaVersion: "akasha.setup_status.v0",
    core: Object.fromEntries(results.filter((r) => r.stack === "core").map((r) => [r.tool, { status: r.status, version: r.version }])),
    stacks,
    golden_path: {
      scan: cmds.init(),
      serve: cmds.scanStatus(),
      mosaic: "run `akasha ui --repo .` — the URL is printed at startup",
    },
    canPresentAsCompleteGraph: false,
  };
}

// ── MCP tool: akasha.setup_verify ──
export function setupVerify(stack: string): Record<string, unknown> {
  const req = REQUIREMENTS.find((r) => r.stack === stack && r.install?.smoke_fixture);
  if (!req) return { error: `no smoke fixture for stack: ${stack}` };
  // Delegate to the fixture scan (same as CLI verify)
  const fixture = path.join(ROOT, req.install!.smoke_fixture!);
  if (!fs.existsSync(fixture)) return { error: `fixture not found: ${fixture}` };

  const { spawnSync } = require("node:child_process");
  const cmd = process.platform === "win32" ? "cmd" : "pnpm";
  const args = process.platform === "win32"
    ? ["/c", "pnpm", "akasha:repo:scan:v0", "--", "--repo", fixture, "--no-ui-autoboot"]
    : ["akasha:repo:scan:v0", "--", "--repo", fixture, "--no-ui-autoboot"];
  spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", timeout: 120000, shell: process.platform !== "win32" });

  const slugDir = fs.readdirSync(path.join(ROOT, "topology/repos")).find((d) => d.includes(path.basename(fixture)));
  if (!slugDir) return { status: "FAILED", reason: "scan produced no run root" };

  const summaryPath = path.join(ROOT, "topology/repos", slugDir, `language-substrate/${stack}/base/v1/language_substrate_summary.json`);
  if (!fs.existsSync(summaryPath)) return { status: "FAILED", reason: "no substrate produced" };

  const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
  return {
    status: "INSTALLED_VERIFIED",
    stack,
    tier: summary.substrateEvidenceTier || req.install!.smoke_tier,
    files: summary.counts?.files,
    symbols: summary.counts?.symbols,
    references: summary.counts?.references,
  };
}

// ── CLI dispatch ──
export function cli(): void {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const cmd = argv[0];
  const sub = argv[1];
  const hasFlag = (f: string) => argv.includes(f);

  switch (cmd) {
    case "claude":
      if (sub === "install") {
        claudeInstall({ yes: hasFlag("--yes"), withMcp: hasFlag("--with-mcp") });
      } else {
        console.log("Usage: akasha claude install [--yes] [--with-mcp]   (default: skill + CLI, MCP on-demand; --with-mcp registers the server + T4 routing line)");
      }
      break;
    case "doctor":
      printDoctorTable(probeAll());
      break;
    case "verify":
      verifyStack(sub || "python");
      break;
    case "status":
      console.log(JSON.stringify(setupStatus(), null, 2));
      break;
    default:
      console.log("Usage: akasha <claude install|doctor|verify <stack>|status>");
      break;
  }
}

if (!process.env.AKASHA_DIST_DIR && process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  cli();
}
