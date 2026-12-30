#!/usr/bin/env tsx
/**
 * Akasha Transplant CLI v0 — create/expand/exclude/decide/status/manifest/emit-files.
 *
 * Usage: pnpm akasha:transplant:v0 <command> [options]
 */
import path from "node:path";
import {
  createSession,
  expandSession,
  excludeFromSession,
  decideInSession,
  getSessionStatus,
  listSessions,
} from "./lib/transplant-session-store-v0";
import { buildManifest, buildManifestMd, emitFiles } from "./lib/transplant-manifest-v0";
import type { SessionDecisionState } from "./lib/transplant-slice-registry-v0";
import type { TraversalMode } from "./lib/transplant-slice-registry-v0";

const ROOT = process.cwd();

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  if (idx < 0) return undefined;
  return process.argv[idx + 1];
}

function argList(name: string): string[] {
  const v = arg(name);
  return v ? v.split(",").map((s) => s.trim()).filter(Boolean) : [];
}

function cli(): void {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const cmd = argv[0];
  const runRoot = path.resolve(arg("--target") ?? arg("--run-root") ?? ROOT);

  let out: unknown;

  switch (cmd) {
    case "create": {
      const symbolIds = argList("--seed");
      const filePath = arg("--file");
      const line = arg("--line") ? Number(arg("--line")) : undefined;
      const column = arg("--column") ? Number(arg("--column")) : undefined;
      const mode = (arg("--mode") ?? "calls_first") as TraversalMode;
      const seeds = symbolIds.length > 0
        ? symbolIds.map((id) => ({ symbolId: id }))
        : filePath ? [{ filePath, line, column }] : [];
      if (seeds.length === 0) { out = { error: "provide --seed <symbolId> or --file <path> --line <n>" }; break; }
      const session = createSession({
        runRoot,
        seeds,
        mode,
        maxDepth: arg("--max-depth") ? Number(arg("--max-depth")) : undefined,
        maxSymbols: arg("--max-symbols") ? Number(arg("--max-symbols")) : undefined,
        maxFiles: arg("--max-files") ? Number(arg("--max-files")) : undefined,
        includeDataRays: process.argv.includes("--include-data-rays"),
      });
      out = {
        sessionId: session.sessionId,
        symbol_members: session.slice.symbol_members.length,
        file_members: session.slice.file_members.length,
        frontier: session.slice.frontier.length,
        tier: session.slice.tier_header,
        density: session.slice.walk_density_disclosure,
        caveat: session.slice.caveat,
      };
      break;
    }
    case "expand": {
      const sessionId = arg("--session")!;
      const ids = argList("--ids");
      const note = arg("--note") ?? "expanded by operator";
      const session = expandSession(runRoot, sessionId, ids, note);
      out = { sessionId, symbol_members: session.slice.symbol_members.length, file_members: session.slice.file_members.length, frontier: session.slice.frontier.length };
      break;
    }
    case "exclude": {
      const sessionId = arg("--session")!;
      const ids = argList("--ids");
      const note = arg("--note") ?? "excluded by operator";
      const session = excludeFromSession(runRoot, sessionId, ids, note);
      out = { sessionId, symbol_members: session.slice.symbol_members.length, excluded: session.excludes.length };
      break;
    }
    case "decide": {
      const sessionId = arg("--session")!;
      const frontierId = arg("--frontier-id")!;
      const state = (arg("--state") ?? "marked_rewire") as SessionDecisionState;
      const note = arg("--note") ?? "";
      const session = decideInSession(runRoot, sessionId, frontierId, state, note);
      out = { sessionId, decisions: session.decisions.length };
      break;
    }
    case "status": {
      const sessionId = arg("--session");
      if (sessionId) {
        const session = getSessionStatus(runRoot, sessionId);
        if (!session) { out = { error: `session ${sessionId} not found` }; break; }
        out = {
          sessionId: session.sessionId,
          created_at: session.created_at,
          updated_at: session.updated_at,
          symbol_members: session.slice.symbol_members.length,
          file_members: session.slice.file_members.length,
          frontier: session.slice.frontier.length,
          decisions: session.decisions.length,
          excludes: session.excludes.length,
          agent_includes: session.agent_includes.length,
          tier: session.slice.tier_header,
          canPresentAsCompleteGraph: false,
        };
      } else {
        out = { sessions: listSessions(runRoot) };
      }
      break;
    }
    case "manifest": {
      const sessionId = arg("--session")!;
      const session = getSessionStatus(runRoot, sessionId);
      if (!session) { out = { error: `session ${sessionId} not found` }; break; }
      const format = arg("--format") ?? "json";
      if (format === "markdown" || format === "md") {
        const manifest = buildManifest(session);
        process.stdout.write(buildManifestMd(manifest));
        return;
      }
      out = buildManifest(session);
      break;
    }
    case "emit-files": {
      const sessionId = arg("--session")!;
      const outDir = arg("--out") ?? path.join(runRoot, "transplant-output", sessionId);
      const session = getSessionStatus(runRoot, sessionId);
      if (!session) { out = { error: `session ${sessionId} not found` }; break; }
      const result = emitFiles(session, outDir);
      out = { outDir, files: result.files.length, warnings: result.warnings };
      break;
    }
    default:
      out = {
        error: `unknown command: ${cmd}`,
        usage: "pnpm akasha:transplant:v0 <create|expand|exclude|decide|status|manifest|emit-files> [options]",
        commands: {
          create: "--target <runRoot> --seed <symbolId>[,...] OR --file <path> --line <n> [--mode calls_first|calls_plus_resolved_reference_usage]",
          expand: "--target <runRoot> --session <id> --ids <symbolId>[,...]",
          exclude: "--target <runRoot> --session <id> --ids <symbolId>[,...]",
          decide: "--target <runRoot> --session <id> --frontier-id <id> --state <undecided|included|excluded|marked_rewire>",
          status: "--target <runRoot> [--session <id>]",
          manifest: "--target <runRoot> --session <id> [--format json|markdown]",
          "emit-files": "--target <runRoot> --session <id> --out <dir>",
        },
      };
  }

  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
}

cli();
