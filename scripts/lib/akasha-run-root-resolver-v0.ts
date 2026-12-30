// UX-FIX-WAVE-V0 / FIX 2 — run-root resolution + typed emptiness for the CALLS surface.
//
// The audit's sharpest finding (F3): `who-calls` without --run resolved to nothing and returned a
// well-formed EMPTY graph — `callEdgesTotal: 0, found: false, reason: "not_found"` — sixty seconds after
// `scan --status` printed `callsEdges=49` for the same repo. Same query WITH --run returned 7 proven
// callers. A confident false negative on the flagship verb of a tool that sells "proven, never invented".
//
// Contract enforced here:
//   - exactly one READY root  -> use it, and SAY which (resolvedFrom + note travel in the payload);
//   - several READY roots     -> MULTIPLE_RUN_ROOTS, list them, ask;
//   - roots exist, none ready -> RUN_ROOT_DEGRADED, name the tier gap + the escalation command;
//   - no roots at all         -> RUN_ROOT_NOT_FOUND + the init command;
//   - "found:false while edges are on disk" is impossible: readiness is measured from the edge file
//     itself, so an empty answer from a READY root is SYMBOL_NOT_FOUND_AT_LOCATION / NO_EDGES_FOR_SYMBOL,
//     never an unlabelled miss.
import * as fs from "node:fs";
import * as path from "node:path";
import { cmds, remediation, nextActionFrom, type Remediation } from "./akasha-command-emitter-v0";

const slash = (v: string): string => String(v || "").replace(/\\/g, "/");
export const CALLS_EDGES_REL = "calls/v1/calls_edges.ndjson";

export type RunRootInfo = {
  runRoot: string;
  slug: string;
  hasCallsLayer: boolean;
  callsBytes: number;
  ready: boolean;
  degradedReason: string | null;
};

export type RunRootResolution =
  | { status: "OK"; runRoot: string; resolvedFrom: "explicit" | "sole_ready_run_root" | "config_declared"; note: string; candidates: RunRootInfo[] }
  | { status: "RUN_ROOT_NOT_FOUND" | "RUN_ROOT_DEGRADED" | "MULTIPLE_RUN_ROOTS"; runRoot: null; candidates: RunRootInfo[]; explanation: string; remediation: Remediation; nextAction: string };

/** Walk up from `startDir` for the repo that owns a `.akasha` dir. */
export function findRepoRoot(startDir: string): string | null {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(path.join(dir, ".akasha"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

export function inspectRunRoot(runRoot: string): RunRootInfo {
  const edges = path.join(runRoot, CALLS_EDGES_REL);
  let bytes = 0;
  let exists = false;
  try { const st = fs.statSync(edges); exists = st.isFile(); bytes = st.size; } catch { /* absent */ }
  const ready = exists && bytes > 0;
  return {
    runRoot: slash(runRoot),
    slug: path.basename(runRoot),
    hasCallsLayer: exists,
    callsBytes: bytes,
    ready,
    degradedReason: ready ? null : (exists ? "calls_layer_empty" : "no_calls_layer"),
  };
}

/** Every run root under `<repoRoot>/.akasha/topology` (including dot-prefixed ones, which `ls` hides). */
export function listRunRoots(repoRoot: string): RunRootInfo[] {
  const topo = path.join(repoRoot, ".akasha", "topology");
  let names: string[] = [];
  try { names = fs.readdirSync(topo, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; }
  return names.map((n) => inspectRunRoot(path.join(topo, n))).sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}

function declaredRunRoot(repoRoot: string): string | null {
  for (const rel of [["config.json"], ["scan.json"]]) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(repoRoot, ".akasha", ...rel), "utf8"));
      if (typeof j?.runRoot === "string" && j.runRoot) return j.runRoot;
    } catch { /* unreadable/absent: try the next */ }
  }
  return null;
}

/**
 * Resolve the run root for a CALLS query.
 * `explicit` (--run) always wins and is only inspected, never second-guessed.
 */
export function resolveRunRoot(opts: { explicit?: string | null; cwd?: string }): RunRootResolution {
  const cwd = opts.cwd ?? process.cwd();
  if (opts.explicit) {
    const abs = path.isAbsolute(opts.explicit) ? opts.explicit : path.join(cwd, opts.explicit);
    const info = inspectRunRoot(abs);
    return { status: "OK", runRoot: slash(abs), resolvedFrom: "explicit", note: `--run supplied${info.ready ? "" : ` (no proven CALLS layer: ${info.degradedReason})`}`, candidates: [info] };
  }

  const repoRoot = findRepoRoot(cwd);
  if (!repoRoot) {
    const rem = remediation({
      description: "No akasha run root was found for this directory (no .akasha in this directory or any parent).",
      instructions: ["Run this from inside a repo you have initialised with akasha."],
      commands: [cmds.init()],
    });
    return { status: "RUN_ROOT_NOT_FOUND", runRoot: null, candidates: [], explanation: "No .akasha directory in this directory or any parent, so no scan has been registered here.", remediation: rem, nextAction: nextActionFrom(rem, "") };
  }

  const candidates = listRunRoots(repoRoot);
  const ready = candidates.filter((c) => c.ready);

  if (candidates.length === 0) {
    const rem = remediation({
      description: "This repo has a .akasha directory but no scan has produced a run root yet.",
      commands: [cmds.init(slash(repoRoot)), cmds.scanStatus(slash(repoRoot))],
    });
    return { status: "RUN_ROOT_NOT_FOUND", runRoot: null, candidates, explanation: `No run roots under ${slash(path.join(repoRoot, ".akasha", "topology"))}.`, remediation: rem, nextAction: nextActionFrom(rem, "") };
  }

  if (ready.length === 1) {
    return { status: "OK", runRoot: ready[0].runRoot, resolvedFrom: "sole_ready_run_root", note: `resolved automatically: the only run root in this repo with a proven CALLS layer (${ready[0].slug}). Pass --run to override.`, candidates };
  }

  if (ready.length === 0) {
    const declared = declaredRunRoot(repoRoot);
    const rem = remediation({
      description: "No run root in this repo has a proven CALLS layer yet, so who-calls cannot be answered from proven edges.",
      instructions: ["The scan completed at a tier that does not produce CALLS edges (lexical/DEGRADED). Escalate the tier, then retry."],
      commands: [cmds.agentScan(slash(repoRoot), { network: true }), cmds.scanStatus(slash(repoRoot))],
    });
    return {
      status: "RUN_ROOT_DEGRADED", runRoot: null, candidates,
      explanation: `${candidates.length} run root(s) exist${declared ? ` (config declares ${slash(declared)})` : ""} but none contains a non-empty ${CALLS_EDGES_REL}. This is a tier gap, NOT an absence of callers — nothing may be concluded about callers from this state.`,
      remediation: rem, nextAction: nextActionFrom(rem, ""),
    };
  }

  const rem = remediation({
    description: `This repo has ${ready.length} run roots with proven CALLS layers; pick one with --run.`,
    instructions: [`Ready run roots: ${ready.map((r) => r.slug).join(", ")}`],
    commands: ready.slice(0, 3).map((r) => cmds.whoCalls({ run: r.runRoot, file: "<file>", line: "<line>" })),
  });
  return { status: "MULTIPLE_RUN_ROOTS", runRoot: null, candidates, explanation: `Ambiguous: ${ready.length} run roots carry a proven CALLS layer. Refusing to guess which one you mean.`, remediation: rem, nextAction: nextActionFrom(rem, "") };
}
