// akasha setup — agent-executable wiring instructions with REAL resolved paths.
//
// WHY THIS EXISTS. The exit exam (audits/split-and-pack-v0/exit-exam.md) failed at links 4 and 5, and
// audits/package-delta-v0/findings.md named the two blockers B1 and B2:
//
//   B1  MCP registration is not shipped, so a fresh MCP who-calls is impossible.
//   B2  the autoboot gate reports ui_status "skipped" on a degraded scan, so link 4 needs a manual
//       `akasha ui` that the README never mentioned.
//
// B1's *binary* half is now fixed by packaging: dist/akasha-repo-agent-mcp-v0.cjs ships. What was still
// missing is the registration knowledge — and the operator ruling is that the package's user IS an agent,
// which can wire its own MCP config from printed instructions. So this verb prints them.
//
// THREE RULES THIS FILE OBEYS.
//
//  1. SHIPPED PATHS ONLY. Every path printed is resolved at runtime from the installed dist directory
//     (AKASHA_DIST_DIR, which the bin sets to its own __dirname). Nothing is read from a dev tree, and no
//     path is templated from the repo layout. If the resolved MCP bundle is not on disk, setup says so and
//     refuses to print a registration command that would not work.
//  2. NEVER WRITE UNASKED. Config locations are DETECTED and NAMED. Nothing is modified without --write,
//     and --write performs only the `claude mcp add` registration, only after the binary is confirmed.
//  3. DETERMINISTIC. Agents parse this. No timestamps, no spinners, no colour, no interactive prompts;
//     stable section order; commands in fenced blocks.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

const SERVER_NAME = "akasha";
const MCP_BUNDLE = "akasha-repo-agent-mcp-v0.cjs";

export interface SetupPaths {
  distDir: string;
  mcpBundle: string;
  mcpBundleExists: boolean;
  nodeExec: string;
}

/** Resolve the installed package's own dist dir. Runtime only — never a build-time constant. */
export function resolveInstallPaths(distDirOverride?: string): SetupPaths {
  // The bin sets AKASHA_DIST_DIR to its own __dirname before any verb runs. Under a global install that
  // is <prefix>/node_modules/akasha-cli/dist; under a local install, <repo>/node_modules/akasha-cli/dist.
  const distDir = distDirOverride || process.env.AKASHA_DIST_DIR || __dirname;
  const mcpBundle = path.join(distDir, MCP_BUNDLE);
  return {
    distDir,
    mcpBundle,
    mcpBundleExists: fs.existsSync(mcpBundle),
    nodeExec: process.execPath,
  };
}

export interface DetectedConfig {
  agent: string;
  path: string;
  exists: boolean;
}

/**
 * Look for the well-known agent config locations. Presence is REPORTED, never acted on. A location that
 * does not exist is still listed, so the agent knows the canonical path to create if it wants one.
 */
export function detectAgentConfigs(home = os.homedir()): DetectedConfig[] {
  const candidates: Array<[string, string]> = [
    ["claude-code (user)", path.join(home, ".claude.json")],
    ["claude-code (project)", path.join(process.cwd(), ".mcp.json")],
    ["codex", path.join(home, ".codex", "config.toml")],
    ["generic mcp (project)", path.join(process.cwd(), "mcp.json")],
  ];
  return candidates.map(([agent, p]) => ({ agent, path: p, exists: fs.existsSync(p) }));
}

const fence = (lang: string, body: string) => ["```" + lang, body, "```"].join("\n");

/**
 * The single source of truth for both `akasha setup` stdout and the shipped SETUP.md, so the two can never
 * drift. `placeholderDist` renders the doc variant, where a literal install path would be a lie.
 */
export function renderSetupText(p: SetupPaths, configs: DetectedConfig[], opts: { placeholderDist?: boolean } = {}): string {
  const dist = opts.placeholderDist ? "<install-dir>/dist" : p.distDir.replaceAll("\\", "/");
  const bundle = opts.placeholderDist ? `<install-dir>/dist/${MCP_BUNDLE}` : p.mcpBundle.replaceAll("\\", "/");
  const L: string[] = [];
  const w = (s = "") => L.push(s);

  w("akasha setup — wiring instructions for an agent");
  w("===============================================");
  w();
  w("You are reading this because someone installed akasha-cli and asked you to wire it up.");
  w("Do the four steps below IN ORDER — the scan comes first, because registration needs its");
  w("run root. Every path here was resolved from the installed package");
  w("at runtime; do not substitute paths from a source checkout.");
  w();
  w(`  install dir : ${dist}`);
  w(`  mcp server  : ${bundle}`);
  if (!opts.placeholderDist) {
    w(`  mcp present : ${p.mcpBundleExists ? "yes" : "NO — see STEP 2 note"}`);
    w(`  node        : ${p.nodeExec.replaceAll("\\", "/")}`);
  }
  w();

  // ---- step 0
  w("STEP 0 — the toolchain loop (run this first, it is a loop, not a check)");
  w("---------------------------------------------------------------------");
  w("The semantic tier IS the product. A scan that degrades to lexical produces ZERO proven CALLS and");
  w("every later question answers honestly-empty. So you close the toolchain gap first.");
  w();
  w(fence("bash", "akasha doctor --agent --repo ."));
  w();
  w("That prints a RUNBOOK, not a report. Loop on it:");
  w();
  w("  1. run `akasha doctor --agent --repo .`");
  w("  2. read VERDICT. If ALL_OK, go to STEP 1.");
  w("  3. if FAIL, each failing item has a fenced ```bash block already written for THIS operating");
  w("     system. Execute that block verbatim.");
  w("  4. re-run the doctor command. Repeat until VERDICT is ALL_OK.");
  w();
  w("Exit code is 2 while anything required is missing and 0 when it is all OK, so you can drive the");
  w("loop on the exit code alone.");
  w();
  w("PERMISSION. The blocks install developer toolchains on the host (rustup, python, node). They are");
  w("ordinary publicly documented installers, not akasha scripts. If your policy requires operator");
  w("approval for host-level installs, ask once and then proceed. Do not stall silently: an unasked");
  w("question and a refused install look identical from the outside, and both leave the user with a");
  w("lexical-only scan they did not choose.");
  w();
  w("What needs nothing from you:");
  w("  - TypeScript/JavaScript: the SCIP indexer ships inside akasha-cli. Zero steps, no network.");
  w("  - Python AST lane: only a `python` on PATH. It is stdlib-only; there is no pip package.");
  w("What may need a real install:");
  w("  - Rust: `rust-analyzer`, via rustup. The runbook prints the exact two lines.");
  w("  - Python PRECISE tier (optional): scip-python ships as an optionalDependency and works on");
  w("    macOS/Linux, but is broken upstream on Windows (it builds an invalid regex from path.sep at");
  w("    load). On Windows use Docker or stay on the AST lane, which already proves CALLS.");
  w();

  // ---- step 1
  w("STEP 1 — scan a repository");
  w("--------------------------");
  w("Exclude akasha's own output before the first scan, or the result includes itself and is");
  w("not citable:");
  w();
  w(fence("bash", ['echo ".akasha/" >> .gitignore', "akasha agent-scan --repo ."].join("\n")));
  w();
  w("A result can also be non-citable because the scan ended INCOMPLETE_WITH_DIAGNOSTICS.");
  w("That path writes a terminal manifest and exits 2. Read its diagnostics (and `akasha scan --status");
  w("--repo . --json`) before retrying; adding `.akasha/` to `.gitignore` does not repair an unrelated");
  w("incomplete phase such as render-pack provenance.");
  w();
  w("`agent-scan` REFUSES to run if every detected language would be lexical-only, naming the language,");
  w("the consequence and the fix. If only some languages would degrade it warns loudly and proceeds.");
  w("`--allow-degraded` overrides the refusal and accepts an empty call graph.");
  w();
  w("`agent-scan` auto-escalates and prints JSON with a tier verdict. Poll it with:");
  w();
  w(fence("bash", "akasha scan --status --repo . --json"));
  w();
  w("There is no `akasha scan <repo>` form: `scan` only takes `--status`. Read the reported");
  w("`semanticEvidenceTier`. If it is `absent`, the scan degraded to the lexical tier and the");
  w("proven CALLS layer will be empty — who-calls is tier-gated and returns nothing. That is a");
  w("toolchain problem, not a wiring problem; see TROUBLESHOOTING.");
  w();

  // ---- step 2
  w("STEP 2 — register the MCP server");
  w("--------------------------------");
  if (!opts.placeholderDist && !p.mcpBundleExists) {
    w(`STOP. ${bundle} does not exist, so no registration command is printed:`);
    w("running one would register a server that cannot start. The install is incomplete or the");
    w("package layout changed. Reinstall the package and run `akasha setup` again.");
    w();
  } else {
    w("STEP 1 must already be done: the server needs a scanned run root and will not start without one.");
    w("Then, if you are Claude Code, run:");
    w();
    w(fence("bash", `claude mcp add ${SERVER_NAME} -- node ${bundle} --run <repo>/.akasha/topology/<runRoot>`));
    w();
    w("Or let akasha do it for you. It verifies the binary, finds the run root under ./.akasha/");
    w("itself, and refuses rather than registering a server that cannot start:");
    w();
    w(fence("bash", "akasha setup --write            # run this from the scanned repo"));
    w();
    w("If you are Codex or any other MCP client, add this server entry to your MCP config:");
    w();
    w(fence("json", JSON.stringify({
      mcpServers: {
        [SERVER_NAME]: { command: "node", args: [bundle, "--run", "<repo>/.akasha/topology/<runRoot>"] },
      },
    }, null, 2)));
    w();
    w("Codex uses TOML; the same server as a `~/.codex/config.toml` entry:");
    w();
    w(fence("toml", [`[mcp_servers.${SERVER_NAME}]`, `command = "node"`, `args = ["${bundle}", "--run", "<repo>/.akasha/topology/<runRoot>"]`].join("\n")));
    w();
    w("`--run <runRoot>` IS REQUIRED in every form above. Without it the server exits with");
    w("`--run is required`, the MCP initialize handshake never completes, and the client shows the");
    w("server as failed. The run root is printed by the scan and lives under <repo>/.akasha/topology/.");
    w();
    w("Do not confuse this with the `akasha who-calls` CLI verb, where `--run` genuinely is optional.");
    w("The CLI resolves a single scanned run root by itself; the MCP server does not.");
    w();
  }
  w("Config locations on this machine (detected, NOT modified):");
  for (const c of configs) w(`  ${c.exists ? "FOUND   " : "absent  "} ${c.agent.padEnd(22)} ${c.path.replaceAll("\\", "/")}`);
  w();
  w("akasha does not write any of these files unless you pass --write.");
  w();

  // ---- step 3
  w("STEP 3 — open the UI (optional)");
  w("-------------------------------");
  w(fence("bash", "akasha ui --repo ."));
  w();
  w("The port is printed at startup and is not a fixed number. Do not assume one. A scan may");
  w("report `ui_status: \"skipped\"` and a null `ui_url` — that is expected on a degraded scan,");
  w("and `akasha ui` is the manual path that starts it anyway.");
  w();

  // ---- step 4
  w("STEP 4 — verify the wiring yourself");
  w("-----------------------------------");
  w("Do not assume registration worked. Make one call through the MCP server you just");
  w("registered, against a file and line you know is called from elsewhere:");
  w();
  w(fence("text", `tool: mcp__${SERVER_NAME}__akasha_who_calls\nargs: { "file": "<a source file>", "line": <a line with a called symbol> }`));
  w();
  w("Expected shape — a JSON response carrying bounds markers, for example:");
  w();
  w(fence("json", JSON.stringify({
    hop1: { shown: 5, total: 66, truncated: true },
    sameNameOtherDefs: { shown: 33, total: 33, truncated: false },
  }, null, 2)));
  w();
  w("If you receive a JSON response with truncation markers (`shown`/`total`/`truncated`),");
  w("wiring is complete. Every capped list in every verb carries them, so their presence is the");
  w("signal that you are talking to a real akasha server and not a stub.");
  w();
  w("A response with `total: 0`, `degraded: true` and `emptyReason: RUN_ROOT_DEGRADED_NO_CALLS_LAYER`");
  w("means the server answered but this run root has no proven CALLS layer at all — wiring is fine, the");
  w("scan tier is not. It carries `evidenceTier` and a remediation line. That is DIFFERENT from a normal");
  w("empty answer (layer present, symbol genuinely uncalled), and different again from an error.");
  w();
  w("The six verbs and their EXACT argument names — these are not interchangeable, and passing");
  w("`file` where `path` is expected returns `Missing path`:");
  w();
  w(fence("text", [
    "akasha_who_calls      file (string, required), line (number, required), limit (number)",
    "akasha_context_card   file (string, required), line (number, required), hops (number)",
    "akasha_abstentions    file (string), limit (number)",
    "akasha_file_summary   path (string, required), limit (number)",
    "akasha_repo_overview  topN (number)",
    "akasha_proven_chain   symbol (string, required), direction (string, required), file (string), depth, limit",
  ].join("\n")));
  w();
  w("A newly registered MCP server is loaded at client session START. If you registered it during");
  w("this session, the tool will not appear until the session restarts. To verify without waiting,");
  w("drive the same command over stdio JSON-RPC and look for the same markers:");
  w();
  w(fence("bash", `echo '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"akasha_repo_overview","arguments":{"topN":5}}}' | node ${bundle} --run <runRoot>`));
  return L.join("\n");
}

/**
 * Find a scanned run root under ./.akasha/topology. The MCP server exits with `--run is required`, so a
 * registration without one produces an entry whose initialize handshake never completes — the exact
 * failure the 0.2.2 acceptance agent hit. --write refuses rather than writing that.
 */
export function findRunRoot(cwd = process.cwd()): { runRoot: string | null; candidates: string[] } {
  const topo = path.join(cwd, ".akasha", "topology");
  if (!fs.existsSync(topo)) return { runRoot: null, candidates: [] };
  const candidates = fs.readdirSync(topo, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(topo, e.name))
    .sort();
  return { runRoot: candidates.length === 1 ? candidates[0] : null, candidates };
}

function performWrite(p: SetupPaths): number {
  if (!p.mcpBundleExists) {
    console.error(`akasha setup --write: refusing — ${p.mcpBundle} does not exist.`);
    console.error("  Registering a server whose binary is missing would produce a broken entry.");
    return 2;
  }
  const { runRoot, candidates } = findRunRoot();
  if (!runRoot) {
    console.error("akasha setup --write: refusing — no single scanned run root under ./.akasha/topology.");
    if (candidates.length === 0) console.error("  Nothing has been scanned here. Do STEP 2 first: akasha agent-scan --repo .");
    else { console.error(`  ${candidates.length} run roots found; pick one and register it explicitly:`); for (const c of candidates) console.error(`    ${c.replaceAll("\\", "/")}`); }
    console.error("  The MCP server exits with `--run is required`, so registering without one would");
    console.error("  create an entry whose initialize handshake never completes.");
    return 5;
  }
  const probe = spawnSync("claude", ["--version"], { encoding: "utf8", windowsHide: true });
  if (probe.status !== 0) {
    console.error("akasha setup --write: the `claude` CLI is not on PATH, so nothing was written.");
    console.error("  Register manually with the command printed above, or add the JSON/TOML block to your own client.");
    return 3;
  }
  const args = ["mcp", "add", SERVER_NAME, "--", "node", p.mcpBundle, "--run", runRoot];
  console.log(`akasha setup --write: claude ${args.join(" ")}`);
  const r = spawnSync("claude", args, { encoding: "utf8", stdio: "inherit", windowsHide: true });
  if (r.status !== 0) {
    console.error(`akasha setup --write: registration failed (exit ${r.status}). Nothing else was changed.`);
    return 4;
  }
  console.log(`akasha setup --write: registered MCP server '${SERVER_NAME}' with --run ${runRoot.replaceAll("\\", "/")}.`);
  console.log(`  A newly registered server loads at the NEXT client session start, not this one.`);
  console.log(`  Now do STEP 4 and verify it yourself.`);
  return 0;
}

export function runSetupCli(argv: string[]): void {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("akasha setup [--write] [--json]   print agent-executable wiring instructions with resolved paths");
    console.log("  --write   perform the `claude mcp add` registration (verifies the binary first)");
    console.log("  --json    emit the resolved paths and detected config locations as JSON");
    return;
  }
  const p = resolveInstallPaths();
  const configs = detectAgentConfigs();
  if (argv.includes("--json")) {
    console.log(JSON.stringify({
      schemaVersion: "akasha.setup.v0",
      distDir: p.distDir.replaceAll("\\", "/"),
      mcpBundle: p.mcpBundle.replaceAll("\\", "/"),
      mcpBundleExists: p.mcpBundleExists,
      serverName: SERVER_NAME,
      registerCommand: p.mcpBundleExists ? `claude mcp add ${SERVER_NAME} -- node ${p.mcpBundle.replaceAll("\\", "/")}` : null,
      mcpServersBlock: p.mcpBundleExists ? { mcpServers: { [SERVER_NAME]: { command: "node", args: [p.mcpBundle.replaceAll("\\", "/")] } } } : null,
      detectedConfigs: configs.map((c) => ({ ...c, path: c.path.replaceAll("\\", "/") })),
      verbs: ["akasha_who_calls", "akasha_context_card", "akasha_abstentions", "akasha_file_summary", "akasha_repo_overview", "akasha_proven_chain"],
      verificationSignal: "a JSON response carrying shown/total/truncated bounds markers",
    }, null, 2));
    return;
  }
  console.log(renderSetupText(p, configs));
  if (argv.includes("--write")) {
    console.log();
    process.exitCode = performWrite(p);
  }
}
