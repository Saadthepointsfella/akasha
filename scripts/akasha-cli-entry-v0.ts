#!/usr/bin/env node
// akasha-cli — the single installed-package entry (bin: "akasha"). Bundled to dist/akasha-cli-v0.cjs via
// esbuild; runs with NO tsx, NO pnpm, NO npx, and NEVER invokes a package manager in the user's cwd.
//
// It sets AKASHA_DIST_DIR to its own dist dir so the whole scan spawn-tree runs from bundled .cjs (see
// lib/akasha-pkg-runtime-v0), then routes each verb to the corresponding module's exported entrypoint. Each
// sub-CLI reads process.argv.slice(2) itself, and slice(2)[0] is exactly the verb it expects — so most verbs
// dispatch with no argv munging.
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { PACKAGE_VERSION } from "./lib/package-version-v1";
import { publicErrorRecord, type UnknownSite } from "./lib/public-error-boundary-v1";
// The browser facade also invokes this entry through tsx in a source checkout.
// Only the bundled entry owns a dist directory; scripts/ is never dist/core4.
if (!/\.tsx?$/i.test(__filename)) process.env.AKASHA_DIST_DIR = process.env.AKASHA_DIST_DIR || __dirname;

import { cli as initV0Cli } from "./akasha-init-v0";
import { main as agentCliMain } from "./akasha-agent-cli-v0";
import { cli as callGraphCli } from "./akasha-call-graph-v0";
import { renderPackCli } from "./akasha-render-pack-v1";
import { runLiveCli } from "./akasha-live-v0.mjs";
import { runUiCli } from "./akasha-ui-backend-v0";
import { runSetupCli } from "./akasha-setup-v0";
import { runCustomCli, runDemoCli, runPublicCli } from "./akasha-public-runtime-v0";
import { runConnectCli } from "./akasha-connect-v1";
import { main as repoAgentMcpMain } from "./akasha-repo-agent-mcp-v0";
import { findVerbHelp, renderTopHelp, renderVerbHelp } from "./lib/akasha-cli-help-v1";
import { decideTierGuard, detectLanguagesForGuard, renderDeepscanDoctor, renderAgentRunbook } from "./lib/akasha-tier-guard-v0";
import { nodeVersionDiagnostic } from "./lib/boot-contract-v1";

const HELP = renderTopHelp(PACKAGE_VERSION);

// UX-FIX-WAVE-V0 / FIX 4 (F12): one place decides argument defaults. Pre-fix, init/scan/status/rescan
// defaulted --repo to cwd and agent-scan did not — so `akasha agent-scan --allow-network true` died with
// a raw Node stack trace ("Missing --repo") exposing node_modules internals.
function withRepoDefault(argv: string[]): string[] {
  return argv.includes("--repo") ? argv : [...argv, "--repo", process.cwd()];
}

async function main(): Promise<void> {
  const verb = process.argv[2] === "discover" ? "explore" : process.argv[2] || "help";
  const rest = process.argv.slice(3);
  const publicVerbs = new Set(["brief", "card", "path", "reach", "ask", "explore", "journeys", "authorize-rust-project-load", "init", "open", "scan", "status", "index-status", "rescan", "render", "capabilities", "preview", "execute", "verify", "preview-patch", "execute-patch", "verify-patch", "list-plan-candidates", "explain-plan-candidate", "resolve-target"]);
  const callGraphVerbs = new Set(["who-calls", "who-implements", "references", "what-it-calls", "reachability", "summary", "definition"]);
  const liveHookVerbs = new Set(["live-hook-route", "live-hook-topup", "live-hook-verify"]);
  if (verb === "help" || verb === "--help" || verb === "-h") { console.log(HELP); return; }
  if (verb === "--version" || verb === "version" || verb === "-v") { console.log(PACKAGE_VERSION); return; }
  if (rest.includes("--help") || rest.includes("-h")) {
    const entry = findVerbHelp(verb);
    console.log(entry ? renderVerbHelp(entry) : `akasha: unknown verb '${verb}'. Run akasha --help for the verb list.`);
    if (!entry) process.exitCode = 2;
    return;
  }
  // Boot contract: an unsupported Node is a typed refusal before any verb runs, never a crash deep in a stage.
  const nodeProblem = nodeVersionDiagnostic(process.versions.node);
  if (nodeProblem) {
    console.log(rest.includes("--json") ? JSON.stringify({ ok: false, code: nodeProblem.code, message: nodeProblem.message, nextStep: nodeProblem.nextStep }) : `akasha: ${nodeProblem.code}: ${nodeProblem.message} — next: ${nodeProblem.nextStep}`);
    process.exitCode = 2;
    return;
  }
  if (verb === "change") {
    if (rest[0] !== "reorder" || ![3, 4].includes(rest.length)) {
      console.error('Usage: akasha change reorder [file] <name> "first, second"');
      process.exitCode = 2;
      return;
    }
    const dir = process.env.AKASHA_DIST_DIR ? path.join(process.env.AKASHA_DIST_DIR, "core4") : __dirname;
    const result = spawnSync(process.platform === "win32" ? "python" : "python3",
      [path.join(dir, "akasha_change_command.py"), ...rest.slice(1)], {
        stdio: "inherit", env: { ...process.env, AKASHA_TSC: require.resolve("typescript/bin/tsc") },
      });
    if (result.error) console.error("NEEDS_YOU", result.error.message);
    process.exitCode = result.status ?? 2;
    return;
  }
  if (["preview", "execute", "verify", "preview-patch", "execute-patch", "verify-patch", "custom"].includes(verb)
      && process.env.AKASHA_LEGACY_EDITS !== "1") {
    console.error("Legacy edit tools are disabled. Use akasha change reorder for argument order changes.");
    process.exitCode = 2;
    return;
  }
  if (verb === "setup") return runSetupCli(rest);
  if (verb === "connect") return runConnectCli(rest);
  if (verb === "mcp") return repoAgentMcpMain(rest);
  if (verb === "custom") return runCustomCli(rest);
  if (verb === "demo") return runDemoCli(rest);
  if (publicVerbs.has(verb)) return runPublicCli(verb, rest);
  if (verb === "doctor") {
    // --deepscan: plain text, deterministic, nonzero exit when a deepscan prereq is missing. The default
    // stays the JSON runbook so existing agent parsers are untouched.
    // --agent: the executable runbook. Same probes as --deepscan, but emitted as per-OS command blocks
    // plus a state machine, so an agent can act on it without inferring anything.
    if (rest.includes("--agent")) {
      const repoArg = rest.includes("--repo") ? rest[rest.indexOf("--repo") + 1]! : process.cwd();
      const { text, exitCode } = renderAgentRunbook(repoArg);
      console.log(text);
      process.exitCode = exitCode;
      return;
    }
    if (rest.includes("--deepscan")) {
      const repoArg = rest.includes("--repo") ? rest[rest.indexOf("--repo") + 1]! : process.cwd();
      const { text, exitCode } = renderDeepscanDoctor(repoArg);
      console.log(text);
      process.exitCode = exitCode;
      return;
    }
    process.argv = [process.argv[0], process.argv[1], "doctor", ...rest]; return agentCliMain();
  }
  if (verb === "agent-scan") {
    // DEEPSCAN-FIRST tier guard, before anything is scanned. Blocking by default when EVERY detected
    // language would be lexical; loud-but-proceeding when only some would be.
    const withRepo = withRepoDefault(rest.filter((a) => a !== "--allow-degraded"));
    const repoArg = withRepo[withRepo.indexOf("--repo") + 1] || process.cwd();
    const guard = decideTierGuard(detectLanguagesForGuard(repoArg), rest.includes("--allow-degraded"));
    for (const line of guard.lines) console.error(line);
    if (guard.verdict === "REFUSE_FULLY_DEGRADED") { process.exitCode = guard.exitCode; return; }
    process.argv = [process.argv[0], process.argv[1], "scan", ...withRepo];
    return agentCliMain();
  }
  if (callGraphVerbs.has(verb)) return callGraphCli();
  if (verb === "render-pack") return renderPackCli(process.argv.slice(2));
  if (verb === "claude") return initV0Cli();
  if (verb === "ui") return runUiCli(withRepoDefault(rest));
  // Packaged hook commands: the installed package ships no scripts/, so hooks route through this bin
  // (`akasha live-hook-route`) instead of a source path that does not exist. See akasha-live-v0 FIX 3.
  if (liveHookVerbs.has(verb)) { await runLiveCli([verb.replace(/^live-/, ""), ...rest]); return; }
  if (verb === "live-install" || verb === "live-doctor" || verb === "live-log") { await runLiveCli(process.argv.slice(2)); return; }
  console.log(`akasha: unknown verb '${verb}'.\n`);
  console.log(HELP);
  process.exitCode = 2;
}

// Public output never includes raw stacks/paths. --debug is an explicit local
// diagnostic mode; JSON remains bounded even when both flags are supplied.
const isMalformedRequest=(code:string)=>/^(PUBLIC_INTENT|PUBLIC_REQUEST|WRONG_IDENTIFIER)/.test(code);
main().catch((e) => {
  if (process.argv.includes("--json")) console.log(JSON.stringify(publicErrorRecord(e)));
  else if (process.argv.includes("--debug")) console.error(String(e?.stack || e));
  else {
    const error=publicErrorRecord(e);
    const next=isMalformedRequest(error.code)?`akasha ${process.argv[2]} --help`:/^UI_PORT_/.test(error.code)?`akasha ${process.argv[2]} --port <free port>`:"akasha doctor --repo .";
    // Each line Akasha could not prove, with an optional scorer hint. The hint is advisory; only --confirm changes a role.
    const hint=(row:UnknownSite)=>row.suggestion?[`      hint: ${row.suggestion.choice==="yes"?"change it":"leave it"} (${row.suggestion.choice}, confidence ${row.suggestion.confidence.toFixed(2)}, ${row.suggestion.scorer})`]
      :row.suggestionDiagnostic?[`      hint: none (${row.suggestionDiagnostic})`]:[];
    const unknown=(error.unknownCandidates??[]).flatMap((row)=>[`  unknown: ${row.path}${row.line1Based?`:${row.line1Based}`:""}${row.reason?` (${row.reason})`:""}  ${row.candidateId}`,
      ...(row.lineText!=null?[`      ${row.line1Based??""} | ${row.lineText.trim()}`]:[]),...hint(row)]);
    const confirm=error.planId&&unknown.length?[`  confirm: akasha execute --id ${error.planId} --confirm <candidateId>[,...]  (append :keep to leave a site alone)`]:[];
    console.error([`akasha: ${error.code}: ${error.message}`,...unknown,...(error.planId?[`  plan: ${error.planId}`]:[]),...confirm,`  diagnostic: ${error.diagnosticRef}`,`  next: ${next}`].join("\n"));
  }
  process.exit(1);
});
