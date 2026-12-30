// GATED-INIT-V0 — capability lane REGISTRY + preflight gate runner.
//
// `init` no longer has a single golden path. It offers LANES, each gated by preflight checks that run
// BEFORE the lane is offered, so a user is never handed a path their machine cannot walk (the class the
// UX audit kept hitting: an offered path that fails later, with a remediation that did not work).
//
// DESIGN CONTRACT
//   - DATA-DRIVEN: adding a lane later = one LANES entry. init/doctor contain no per-lane logic.
//   - PROBE ONLY: a gate NEVER auto-fixes. It starts no daemon, installs nothing, and mutates nothing.
//     With explicit per-scan permission, TS performs one read-only registry metadata probe; otherwise
//     reachability is UNKNOWN rather than guessed AVAILABLE.
//   - BUDGETED: every gate check gets <2s and runs in parallel. A timeout is a first-class
//     LOCKED(timeout) with a retry command — never an implicit AVAILABLE and never a hang.
//   - EMITTER-ONLY STRINGS: every command comes from lib/akasha-command-emitter-v0, so the release check
//     covers this surface too (no dev scripts, no paths outside the tarball).
//   - STRENGTH-HONEST: whatYouGet says "proven cross-file callers" or "syntax-level, weaker" in plain
//     English. A lane never oversells its evidence tier.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { cmds, remediation, type Remediation } from "./akasha-command-emitter-v0";

/** Oldest Node major Akasha supports: CI tests it and the newest LTS; pnpm 11 needs 22.13 for development. */
export const NODE_MIN_MAJOR = 22;
import { listRunRoots, findRepoRoot } from "./akasha-run-root-resolver-v0";

export const GATE_BUDGET_MS = 2000;

export type GateCheckId =
  | "node" | "pnpm" | "ts_fetch" | "docker_daemon" | "scip_python_local" | "rust_analyzer_scip" | "claude_code" | "ready_run_root";

// Filesystem walk (not require.resolve: esbuild rewrites a literal at build time). Shared shape with
// build-typescript-language-substrate-v0.ts so the gate and the builder can never disagree about
// whether the indexer is present.
export function resolveBundledScipTypescriptPath(): string | null {
  const rel = path.join("@sourcegraph", "scip-typescript", "dist", "src", "main.js");
  const seeds = [process.env.AKASHA_DIST_DIR, __dirname, process.cwd()].filter(Boolean) as string[];
  for (const seed of seeds) {
    let dir = path.resolve(seed);
    for (let i = 0; i < 8; i++) {
      const candidate = path.join(dir, "node_modules", rel);
      if (fs.existsSync(candidate)) return candidate;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

export type GateCheckResult = {
  check: GateCheckId;
  ok: boolean;
  state: "AVAILABLE" | "LOCKED" | "UNKNOWN";
  detail: string;
  ms: number;
  timedOut: boolean;
};

export type LaneStatus = "AVAILABLE" | "LOCKED" | "UNKNOWN";

export type GateResult = {
  laneId: string;
  status: LaneStatus;
  mode: "all" | "any";
  checks: GateCheckResult[];
  satisfiedBy: GateCheckId[];
  missing: GateCheckId[];
  timedOut: boolean;
  reason: string;
};

export type Lane = {
  id: string;
  displayName: string;
  /** null = applies to every repo; otherwise the detected languages that make this lane relevant. */
  languages: string[] | null;
  /** Ordering weight within the same language: higher = stronger evidence, offered first. */
  strengthRank: number;
  strengthLabel: "proven" | "syntax-level" | "session";
  whatYouGet: string;
  gate: { mode: "all" | "any"; checks: GateCheckId[] };
  unlock: (ctx: LaneContext) => Remediation;
  scanCommand: (ctx: LaneContext) => string | null;
  proveCommand: (ctx: LaneContext) => string;
};

export type LaneContext = {
  repo: string; runRoot?: string | null; lang?: string | null;
  execution?: { cwd: string; env: NodeJS.ProcessEnv; networkPermission: boolean; toolPaths?: Record<string, string | null> };
};

// ---------------------------------------------------------------------------
// Gate checks — each one observes and returns. No mutation, no network, no auto-fix.
// ---------------------------------------------------------------------------

/** Mock seam for selftests: AKASHA_GATE_MOCK={"docker_daemon":"ok"|"fail"|"timeout", ...}. */
function gateMock(): Record<string, string> {
  try { return JSON.parse(process.env.AKASHA_GATE_MOCK || "{}"); } catch { return {}; }
}

function probeCommand(bin: string, args: string[], budgetMs: number, ctx?: LaneContext): Promise<{ ok: boolean; detail: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    let done = false;
    let out = "";
    const finish = (r: { ok: boolean; detail: string; timedOut: boolean }): void => { if (!done) { done = true; resolve(r); } };
    let child: ReturnType<typeof spawn>;
    try {
      const isCmdShim = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(bin);
      const command = isCmdShim ? (ctx?.execution?.env.ComSpec || process.env.ComSpec || "cmd.exe") : bin;
      const commandArgs = isCmdShim ? ["/d", "/s", "/c", bin, ...args] : args;
      child = spawn(command, commandArgs, { cwd: ctx?.execution?.cwd, env: ctx?.execution?.env ?? process.env, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) { return finish({ ok: false, detail: `spawn failed: ${String(e).slice(0, 80)}`, timedOut: false }); }
    // A timed-out probe must not keep the CLI alive. On Windows `shell: true` runs cmd.exe, and killing it
    // leaves its pipe handles referenced by the event loop — so a single unresponsive daemon (docker) made
    // the whole command hang forever *after* correctly deciding LOCKED(timeout). Detach and destroy.
    const release = (): void => {
      try { child.kill(); } catch { /* already gone */ }
      try { child.stdout?.destroy(); child.stderr?.destroy(); } catch { /* best effort */ }
      try { child.unref(); } catch { /* best effort */ }
    };
    const timer = setTimeout(() => { release(); finish({ ok: false, detail: `no answer within ${budgetMs}ms`, timedOut: true }); }, budgetMs);
    child.stdout?.on("data", (d) => { out += String(d); });
    child.stderr?.on("data", (d) => { out += String(d); });
    child.on("error", (e) => { clearTimeout(timer); release(); finish({ ok: false, detail: String(e.message || e).slice(0, 120), timedOut: false }); });
    child.on("close", (code) => { clearTimeout(timer); finish({ ok: code === 0, detail: (out.trim().split(/\r?\n/)[0] || `exit=${code}`).slice(0, 120), timedOut: false }); });
  });
}

async function runCheck(check: GateCheckId, ctx: LaneContext): Promise<GateCheckResult> {
  const t0 = Date.now();
  const mock = gateMock()[check];
  if (mock) {
    const timedOut = mock === "timeout";
    const state = mock === "ok" ? "AVAILABLE" : mock === "unknown" ? "UNKNOWN" : "LOCKED";
    return { check, ok: state === "AVAILABLE", state, detail: `mocked:${mock}`, ms: 0, timedOut };
  }
  const wrap = (r: { ok: boolean; detail: string; timedOut: boolean }, state?: GateCheckResult["state"]): GateCheckResult => ({ check, ...r, state: state ?? (r.ok ? "AVAILABLE" : "LOCKED"), ms: Date.now() - t0 });

  switch (check) {
    case "node": {
      const major = Number(String(process.versions.node).split(".")[0]);
      return wrap({ ok: major >= NODE_MIN_MAJOR, detail: `node v${process.versions.node}`, timedOut: false });
    }
    // NOTE: probing "network" would require a network call, which a gate must never make. What is
    // observable locally is whether the FETCHER exists; network itself stays a permission the user grants
    // at scan time via --allow-network true. Stated plainly in the lane's whatYouGet/unlock text.
    case "pnpm": {
      const bin = ctx.execution?.toolPaths?.pnpm ?? ctx.execution?.env.AKASHA_PNPM_PATH ?? "pnpm";
      return wrap(await probeCommand(bin, ["--version"], GATE_BUDGET_MS, ctx));
    }
    case "ts_fetch": {
      // DEEPSCAN-FIRST: the indexer now ships as a dependency of akasha itself, so on a normal install
      // there is nothing to fetch, no pnpm needed and no network needed. Checking the registry first
      // would report LOCKED on a machine that can already index — which is how strangers were told TS
      // was unavailable while the binary sat in their own node_modules.
      const bundled = resolveBundledScipTypescriptPath();
      if (bundled) return wrap({ ok: true, detail: `BUNDLED: @sourcegraph/scip-typescript resolved from akasha's own dependencies (${bundled}) — no fetch, no network`, timedOut: false });
      if (!ctx.execution?.networkPermission) return wrap({ ok: false, detail: "NETWORK_PERMISSION_ONLY: registry was not contacted because this scan has no network permission", timedOut: false }, "UNKNOWN");
      const bin = ctx.execution?.toolPaths?.pnpm ?? ctx.execution?.env.AKASHA_PNPM_PATH ?? "pnpm";
      const result = await probeCommand(bin, ["view", "@sourcegraph/scip-typescript", "version", "--json"], GATE_BUDGET_MS, ctx);
      if (result.ok) return wrap({ ...result, detail: `FETCH_READY: ${result.detail}` });
      if (result.timedOut) return wrap({ ...result, detail: `NETWORK_PERMISSION_ONLY: registry reachability unknown (${result.detail})` }, "UNKNOWN");
      return wrap({ ...result, detail: `LOCKED_REGISTRY: ${result.detail}` });
    }
    case "docker_daemon": {
      const bin = ctx.execution?.toolPaths?.docker ?? "docker";
      return wrap(await probeCommand(bin, ["info", "--format", "{{.ServerVersion}}"], GATE_BUDGET_MS, ctx));
    }
    case "scip_python_local": return wrap(await probeCommand("scip-python", ["--version"], GATE_BUDGET_MS, ctx));
    case "rust_analyzer_scip": {
      const bin = ctx.execution?.toolPaths?.rustAnalyzer ?? ctx.execution?.env.AKASHA_RUST_ANALYZER_PATH ?? "rust-analyzer";
      const result = await probeCommand(bin, ["scip", "--help"], GATE_BUDGET_MS, ctx);
      return wrap({ ...result, detail: result.ok ? `rust-analyzer scip: ${result.detail}` : `rust-analyzer scip unavailable (${result.detail})` });
    }
    case "claude_code": {
      // Harness detection: the CLI on PATH, or a .claude dir in the target repo (a repo already used with it).
      const dotClaude = fs.existsSync(path.join(ctx.repo, ".claude"));
      if (dotClaude) return wrap({ ok: true, detail: ".claude/ present in repo", timedOut: false });
      const r = await probeCommand("claude", ["--version"], GATE_BUDGET_MS, ctx);
      return wrap({ ...r, detail: r.ok ? `claude CLI: ${r.detail}` : "claude CLI not on PATH and no .claude/ in repo" });
    }
    case "ready_run_root": {
      // Reuses the resolver's readiness rule, i.e. the same source of truth as
      // REFUSED_DEGRADED_RUN_ROOT: a run root counts only with a non-empty proven CALLS layer.
      const repoRoot = findRepoRoot(ctx.repo) ?? ctx.repo;
      const roots = listRunRoots(repoRoot);
      const ready = roots.filter((r) => r.ready);
      return wrap({
        ok: ready.length > 0,
        detail: ready.length > 0
          ? `${ready.length} run root(s) with a proven CALLS layer (${ready.map((r) => r.slug).slice(0, 2).join(", ")})`
          : roots.length === 0 ? "no scan has produced a run root yet" : `${roots.length} run root(s), none with a proven CALLS layer (degraded)`,
        timedOut: false,
      });
    }
    default: return wrap({ ok: false, detail: `unknown check ${check}`, timedOut: false });
  }
}

// ---------------------------------------------------------------------------
// THE REGISTRY. Adding a lane = one entry here. init and doctor read it; neither knows lane names.
// ---------------------------------------------------------------------------
export const LANES: Lane[] = [
  {
    id: "fast-python",
    displayName: "Fast Python (AST)",
    languages: ["python"],
    strengthRank: 20,
    strengthLabel: "proven",
    whatYouGet: "Proven cross-file callers for Python, from AST call sites. No Docker, no network, ~10s on a medium repo.",
    gate: { mode: "all", checks: ["node"] },
    unlock: () => remediation({ description: `Nothing to unlock — this lane needs only Node >= ${NODE_MIN_MAJOR}.` }),
    scanCommand: (c) => cmds.init(c.repo),
    proveCommand: (c) => cmds.scanStatus(c.repo),
  },
  {
    id: "semantic-ts",
    displayName: "Semantic TypeScript/JavaScript (SCIP)",
    languages: ["typescript"],
    strengthRank: 30,
    strengthLabel: "proven",
    whatYouGet: "Proven cross-file callers for TS/JS via scip-typescript. Without it TS/JS is syntax-level only (weaker: symbols and references, no proven call graph).",
    // pnpm dropped from the gate: with the indexer bundled as a dependency there is nothing to fetch.
    // ts_fetch reports BUNDLED when it resolves locally and only falls back to the registry path (which
    // does need pnpm) otherwise, so requiring pnpm here locked the lane on machines that could index.
    gate: { mode: "all", checks: ["node", "ts_fetch"] },
    unlock: (c) => remediation({
      description: "scip-typescript is fetched with pnpm dlx at scan time and needs network PERMISSION plus a reachable registry.",
      instructions: [
        "install pnpm if it is unavailable; shell and UI scans use the same pnpm dlx fetcher",
        "the repo's dependencies must be installed for type resolution (use the repo's own package manager)",
      ],
      commands: [cmds.agentScan(c.repo, { network: true })],
    }),
    scanCommand: (c) => cmds.agentScan(c.repo, { network: true }),
    proveCommand: (c) => cmds.scanStatus(c.repo),
  },
  {
    id: "semantic-python",
    displayName: "Semantic Python (SCIP)",
    languages: ["python"],
    strengthRank: 40,
    strengthLabel: "proven",
    whatYouGet: "Deepest Python tier: SCIP-backed symbols plus DATA rays (ORM tables/queries) on top of proven AST callers.",
    gate: { mode: "any", checks: ["docker_daemon", "scip_python_local"] },
    unlock: () => remediation({
      description: "Needs EITHER a running Docker daemon (scip-python runs in a container) OR scip-python on PATH.",
      instructions: [
        "start Docker Desktop / the Docker daemon yourself, then re-run init — gates never start it for you",
        "or install scip-python locally so no container is needed",
      ],
      commands: [cmds.doctor()],
    }),
    scanCommand: (c) => cmds.agentScan(c.repo, { network: true }),
    proveCommand: (c) => cmds.scanStatus(c.repo),
  },
  {
    id: "semantic-rust",
    displayName: "Semantic Rust (SCIP)",
    languages: ["rust"],
    strengthRank: 40,
    strengthLabel: "proven",
    whatYouGet: "Proven cross-file callers for Rust via rust-analyzer SCIP. Without it Rust is syntax-level only (weaker: no proven call graph, ORM rays abstain).",
    gate: { mode: "any", checks: ["docker_daemon", "rust_analyzer_scip"] },
    unlock: () => remediation({
      description: "Needs EITHER rust-analyzer on PATH OR a running Docker daemon. Slower and RAM-heavy; the fast lane stays available meanwhile.",
      instructions: [
        "install rust-analyzer (rustup component add rust-analyzer), or start the Docker daemon yourself",
      ],
      commands: [cmds.doctor()],
    }),
    scanCommand: (c) => cmds.agentScan(c.repo, { network: true }),
    proveCommand: (c) => cmds.scanStatus(c.repo),
  },
  {
    id: "live-mode",
    displayName: "Live session hooks",
    languages: null,
    strengthRank: 10,
    strengthLabel: "session",
    whatYouGet: "Injects proven callers into a Claude Code session automatically when you ask about a symbol. Needs a scan that produced proven CALLS — it is refused against a degraded run root, because the pack could never fire.",
    gate: { mode: "all", checks: ["claude_code", "ready_run_root"] },
    unlock: (c) => remediation({
      description: "Needs Claude Code present AND at least one run root with a proven CALLS layer.",
      instructions: ["run a scan that reaches a proven CALLS tier first (a degraded/lexical run root is refused, not silently bound)"],
      commands: [cmds.scanStatus(c.repo), cmds.liveInstall({ run: c.runRoot ?? undefined, lang: c.lang ?? undefined })],
    }),
    scanCommand: (c) => cmds.liveInstall({ run: c.runRoot ?? undefined, lang: c.lang ?? undefined }),
    proveCommand: () => cmds.liveLog(),
  },
];

export const laneById = (id: string): Lane | undefined => LANES.find((l) => l.id === id);

// ---------------------------------------------------------------------------
// Gate execution + lane offering
// ---------------------------------------------------------------------------

function reasonFor(lane: Lane, checks: GateCheckResult[], status: LaneStatus, timedOut: boolean): string {
  if (status === "AVAILABLE") return `gate satisfied (${lane.gate.mode}: ${checks.filter((c) => c.ok).map((c) => c.check).join(", ") || "no checks"})`;
  if (status === "UNKNOWN") return `UNKNOWN: ${checks.filter((c) => c.state === "UNKNOWN").map((c) => `${c.check}=${c.detail}`).join("; ")}`;
  if (timedOut) {
    const t = checks.filter((c) => c.timedOut).map((c) => c.check).join(", ");
    return `LOCKED (timeout): ${t} did not answer within ${GATE_BUDGET_MS}ms — treated as locked, never assumed available`;
  }
  const missing = checks.filter((c) => !c.ok).map((c) => c.check);
  return lane.gate.mode === "any"
    ? `LOCKED: needs any of [${lane.gate.checks.join(", ")}]; none available (${missing.join(", ")})`
    : `LOCKED: missing ${missing.join(", ")}`;
}

/**
 * Run named checks directly, in parallel. This is the SHARED DIAGNOSIS PRODUCER: `doctor` calls it for the
 * conditions it judges (docker daemon, rust-analyzer SCIP, pnpm/fetch readiness, ready run root) so its readiness and reason text
 * come from the same probe `init`'s gates use. Begins the F9 fix — one producer, several renderers.
 */
export async function runCheckResults(checks: GateCheckId[], ctx: LaneContext): Promise<GateCheckResult[]> {
  return Promise.all(checks.map((c) => runCheck(c, ctx)));
}

/** Run one lane's gate. Checks inside a gate run in parallel; each is independently budgeted. */
export async function runGate(lane: Lane, ctx: LaneContext): Promise<GateResult> {
  const checks = await Promise.all(lane.gate.checks.map((c) => runCheck(c, ctx)));
  const okChecks = checks.filter((c) => c.ok);
  const pass = lane.gate.mode === "any" ? okChecks.length > 0 : okChecks.length === checks.length;
  const unknown = !pass && checks.some((c) => c.state === "UNKNOWN") && (lane.gate.mode === "all" ? checks.every((c) => c.state !== "LOCKED") : checks.every((c) => c.state !== "AVAILABLE"));
  const timedOut = checks.some((c) => c.timedOut) && !pass;
  const status: LaneStatus = pass ? "AVAILABLE" : unknown ? "UNKNOWN" : "LOCKED";
  return {
    laneId: lane.id, status, mode: lane.gate.mode, checks,
    satisfiedBy: okChecks.map((c) => c.check),
    missing: checks.filter((c) => !c.ok).map((c) => c.check),
    timedOut,
    reason: reasonFor(lane, checks, status, timedOut),
  };
}

export type LaneOffer = {
  lane: Lane;
  applicable: boolean;
  gate: GateResult;
  whatYouGet: string;
  unlock: Remediation;
  scanCommand: string | null;
  proveCommand: string;
};

/** Relevance order: lanes for detected languages first, strongest evidence first, then universal lanes. */
export function orderLanes(detectedLanguages: string[]): Lane[] {
  const applies = (l: Lane): boolean => l.languages === null || l.languages.some((x) => detectedLanguages.includes(x));
  return [...LANES].sort((a, b) => {
    const aa = applies(a) ? 0 : 1, ba = applies(b) ? 0 : 1;
    if (aa !== ba) return aa - ba;
    const au = a.languages === null ? 1 : 0, bu = b.languages === null ? 1 : 0;   // language lanes before universal
    if (au !== bu) return au - bu;
    if (a.strengthRank !== b.strengthRank) return b.strengthRank - a.strengthRank; // strongest first
    return a.id < b.id ? -1 : 1;
  });
}

/** ALL gates for ALL lanes, in parallel, ordered by relevance. Pure query: writes nothing. */
export async function offerLanes(detectedLanguages: string[], ctx: LaneContext): Promise<LaneOffer[]> {
  const ordered = orderLanes(detectedLanguages);
  const gates = await Promise.all(ordered.map((l) => runGate(l, ctx)));
  return ordered.map((lane, i) => ({
    lane,
    applicable: lane.languages === null || lane.languages.some((x) => detectedLanguages.includes(x)),
    gate: gates[i]!,
    whatYouGet: lane.whatYouGet,
    unlock: lane.unlock(ctx),
    scanCommand: lane.scanCommand(ctx),
    proveCommand: lane.proveCommand(ctx),
  }));
}

/** `--yes` semantics: every AVAILABLE lane applicable to the detected languages. */
export const autoSelection = (offers: LaneOffer[]): string[] =>
  offers.filter((o) => o.applicable && o.gate.status === "AVAILABLE").map((o) => o.lane.id);

/** Machine-readable gate report (`akasha init --gates`). Pure query. */
export function gatesPayload(offers: LaneOffer[], detectedLanguages: string[], repo: string): Record<string, unknown> {
  return {
    schemaVersion: "akasha.init_gates.v0",
    repo,
    detectedLanguages,
    gateBudgetMs: GATE_BUDGET_MS,
    contract: "Gates are PROBE-ONLY: no daemon is started, nothing is installed or written. The TS registry probe is a non-mutating read when per-scan network permission exists; without a conclusive answer it reports UNKNOWN, never AVAILABLE. A timeout is never assumed available.",
    lanes: offers.map((o) => ({
      id: o.lane.id,
      displayName: o.lane.displayName,
      languages: o.lane.languages,
      applicable: o.applicable,
      strength: o.lane.strengthLabel,
      whatYouGet: o.whatYouGet,
      status: o.gate.status,
      reason: o.gate.reason,
      gateMode: o.gate.mode,
      checks: o.gate.checks.map((c) => ({ check: c.check, ok: c.ok, state: c.state, detail: c.detail, ms: c.ms, timedOut: c.timedOut })),
      satisfiedBy: o.gate.satisfiedBy,
      missing: o.gate.missing,
      timedOut: o.gate.timedOut,
      unlock: o.gate.status === "AVAILABLE" ? null : o.unlock,
      retryCommand: o.gate.timedOut ? cmds.init(repo).replace(" --yes", "") + " --gates" : null,
      scanCommand: o.scanCommand,
      proveCommand: o.proveCommand,
    })),
    autoSelection: autoSelection(offers),
    canPresentAsCompleteGraph: false,
  };
}

/** Shared wrapper used by init, doctor-compatible lane views, and UI rescan. */
export async function preflightForScanExecutionContext(detectedLanguages: string[], ctx: LaneContext): Promise<{ offers: LaneOffer[]; payload: Record<string, unknown> }> {
  const offers = await offerLanes(detectedLanguages, ctx);
  const payload = gatesPayload(offers, detectedLanguages, ctx.repo);
  return { offers, payload: { ...payload, execution: ctx.execution ? { cwd: ctx.execution.cwd, networkPermission: ctx.execution.networkPermission, toolPaths: ctx.execution.toolPaths ?? {} } : null } };
}

/** Parse an agent manifest: {"lanes":["semantic-ts"]} or {"auto":true}. Total, typed failures. */
export function parseManifest(raw: string, offers: LaneOffer[]): { ok: true; lanes: string[]; source: "auto" | "explicit" } | { ok: false; error: string; detail: string } {
  let j: any;
  try { j = JSON.parse(raw); } catch (e) { return { ok: false, error: "MANIFEST_NOT_JSON", detail: String((e as Error).message).slice(0, 160) }; }
  if (!j || typeof j !== "object") return { ok: false, error: "MANIFEST_NOT_OBJECT", detail: "expected {\"lanes\":[...]} or {\"auto\":true}" };
  if (j.auto === true) return { ok: true, lanes: autoSelection(offers), source: "auto" };
  if (!Array.isArray(j.lanes)) return { ok: false, error: "MANIFEST_MISSING_LANES", detail: "expected {\"lanes\":[...]} or {\"auto\":true}" };
  const known = new Set(LANES.map((l) => l.id));
  const unknown = j.lanes.filter((x: unknown) => typeof x !== "string" || !known.has(x));
  if (unknown.length) return { ok: false, error: "MANIFEST_UNKNOWN_LANE", detail: `unknown lane(s): ${unknown.join(", ")}. Known: ${[...known].join(", ")}` };
  const locked = j.lanes.filter((id: string) => offers.find((o) => o.lane.id === id)?.gate.status === "LOCKED");
  if (locked.length) return { ok: false, error: "MANIFEST_LANE_LOCKED", detail: `lane(s) locked by preflight: ${locked.join(", ")}. Query ${cmds.init().replace(" --yes", "")} --gates for the unlock path.` };
  return { ok: true, lanes: j.lanes, source: "explicit" };
}
