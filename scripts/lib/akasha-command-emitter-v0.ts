// UX-FIX-WAVE-V0 / FIX 1 — the single emitter for EVERY user-facing command string.
//
// The audit's #1 finding: akasha printed commands from its own development package.json
// (`pnpm akasha:agent:scan:v0 …`) into nextAction / remediation.commands / retry_command / golden-path
// text. Obeying one of them destroyed a user's node_modules (FRESH-INSTALL-V0 S1 Step 6). Root cause:
// command strings were literals written from inside the dev repo.
//
// Contract:
//   1. every emitted command is built here, from the ACTUALLY-INVOKED binary name (never a literal);
//   2. assertEmittable() THROWS on dev-script / workspace-path / package-manager-script shapes, so a
//      regression cannot reach a user — it fails the build and the selftest instead;
//   3. `commands` carries executables only; prose moves to `instructions` (F13).
//
// Deviation from the spec, logged: the spec says "derives binary name from argv". process.argv[1] is the
// resolved .cjs bundle path (Windows npm shims are .cmd wrappers Node never sees), so argv alone cannot
// yield the invoked name. We resolve the nearest package.json ABOVE argv[1] and read its `bin` key — the
// installed manifest's own declaration of how the user invokes it. Still derived, never hardcoded;
// AKASHA_BIN_NAME overrides (test seam), and "akasha" is the last-resort fallback.
import * as fs from "node:fs";
import * as path from "node:path";

export type Remediation = {
  description: string;
  instructions: string[];
  commands: string[];
  then?: string;
  [k: string]: unknown;
};

/** Shapes that must NEVER reach a user-facing string. */
export const FORBIDDEN_EMISSION_PATTERNS: { name: string; re: RegExp }[] = [
  { name: "package_manager_script", re: /\b(?:pnpm|npm\s+run|yarn|bun)\s+[a-z0-9@._-]*:[a-z0-9:._-]+/i },
  { name: "akasha_dev_script", re: /\bakasha:[a-z0-9:._-]+/i },
  { name: "pnpm_workspace_flag", re: /\bpnpm\s+(?:--dir|-C|-r|--filter)\b/i },
  { name: "dev_repo_script_path", re: /[\\/]scripts[\\/][a-z0-9._-]+\.(?:ts|mjs)\b/i },
  // An INVOCATION of tsx, not the word: ".tsx" is a file extension and "no tsx, no pnpm" is honest
  // documentation. Both are legitimate; `tsx some.ts` and `--import tsx` are not.
  { name: "tsx_invocation", re: /--import\s+tsx\b|(?:^|[\s;&|(])(?:npx\s+|pnpm\s+|yarn\s+)?tsx\s+[^\s]+\.[cm]?tsx?\b/i },
  { name: "dogfood_env_command", re: /\bAKASHA_DOGFOOD_TARGET=/i },
];

export class EmitterRejection extends Error {
  constructor(public readonly pattern: string, public readonly value: string, ctx?: string) {
    super(`AKASHA_EMITTER_REJECTED [${pattern}]${ctx ? " in " + ctx : ""}: ${value}`);
    this.name = "EmitterRejection";
  }
}

/** Throw if `s` contains a shape that must never be shown to a user. Returns `s` unchanged. */
export function assertEmittable(s: string, ctx?: string): string {
  const v = String(s);
  for (const { name, re } of FORBIDDEN_EMISSION_PATTERNS) {
    if (re.test(v)) throw new EmitterRejection(name, v, ctx);
  }
  return v;
}

/** Non-throwing form: collect every violation in an arbitrary JSON payload (selftest + release check). */
export function findEmissionViolations(value: unknown, at = "$"): { at: string; pattern: string; value: string }[] {
  const out: { at: string; pattern: string; value: string }[] = [];
  const walk = (v: unknown, where: string): void => {
    if (typeof v === "string") {
      for (const { name, re } of FORBIDDEN_EMISSION_PATTERNS) {
        if (re.test(v)) out.push({ at: where, pattern: name, value: v });
      }
      return;
    }
    if (Array.isArray(v)) { v.forEach((x, i) => walk(x, `${where}[${i}]`)); return; }
    if (v && typeof v === "object") { for (const [k, x] of Object.entries(v)) walk(x, `${where}.${k}`); }
  };
  walk(value, at);
  return out;
}

let cachedBin: string | null = null;
/** The name the user actually types, read from the installed manifest's `bin` map. */
export function binName(): string {
  if (process.env.AKASHA_BIN_NAME) return process.env.AKASHA_BIN_NAME;
  if (cachedBin) return cachedBin;
  cachedBin = manifestBinName() ?? "akasha";
  return cachedBin;
}
export function resetBinNameCache(): void { cachedBin = null; }

function manifestBinName(): string | null {
  const entry = process.argv[1];
  const starts = [entry ? path.dirname(path.resolve(entry)) : null, process.env.AKASHA_DIST_DIR ?? null].filter(Boolean) as string[];
  for (const start of starts) {
    let dir = start;
    for (let i = 0; i < 6; i++) {
      const pkg = path.join(dir, "package.json");
      if (fs.existsSync(pkg)) {
        try {
          const j = JSON.parse(fs.readFileSync(pkg, "utf8"));
          const bin = j?.bin;
          if (typeof bin === "string" && j?.name) return String(j.name).replace(/^@[^/]+\//, "");
          if (bin && typeof bin === "object") {
            const keys = Object.keys(bin);
            const hit = entry ? keys.find((k) => path.resolve(dir, String(bin[k])) === path.resolve(entry)) : null;
            if (hit) return hit;
            if (keys.length) return keys[0];
          }
        } catch { /* unreadable manifest: keep walking */ }
      }
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  return null;
}

const quote = (v: string): string => (/[\s"]/.test(v) ? `"${v.replace(/"/g, '\\"')}"` : v);

/** Build an akasha command: `<bin> <verb> [flags]`. The only way a command string is created. */
export function akashaCmd(verb: string, flags: (string | number | null | undefined)[] = []): string {
  const parts = [binName(), verb, ...flags.filter((f) => f !== null && f !== undefined && f !== "").map((f) => quote(String(f)))];
  return assertEmittable(parts.join(" "), `akashaCmd(${verb})`);
}

/** Build a command for a third-party executable while retaining the same emission guard. */
export function externalCmd(executable: string, args: (string | number | null | undefined)[] = []): string {
  const parts = [executable, ...args.filter((value) => value !== null && value !== undefined && value !== "").map((value) => quote(String(value)))];
  return assertEmittable(parts.join(" "), `externalCmd(${executable})`);
}

// ---- The canonical verb set. Every caller uses these, never a literal. ----
export const cmds = {
  init: (repo?: string) => akashaCmd("init", repo ? [repo] : []),
  scanStatus: (repo?: string) => akashaCmd("status", repo ? [repo] : []),
  rescan: (repo?: string) => akashaCmd("rescan", repo ? [repo] : []),
  status: (repo?: string) => akashaCmd("status", repo ? ["--repo", repo] : []),
  doctor: () => akashaCmd("doctor", []),
  agentScan: (repo: string, opts: { network?: boolean } = {}) =>
    akashaCmd("agent-scan", ["--repo", repo, ...(opts.network ? ["--allow-network", "true"] : [])]),
  whoCalls: (o: { run?: string; file?: string; line?: number | string }) =>
    akashaCmd("who-calls", [...(o.run ? ["--run", o.run] : []), ...(o.file ? ["--file", o.file] : []), ...(o.line ? ["--line", o.line] : [])]),
  summary: (run: string) => akashaCmd("summary", ["--run", run]),
  claudeInstall: (withMcp = false) => akashaCmd("claude", ["install", ...(withMcp ? ["--with-mcp"] : [])]),
  liveInstall: (o: { run?: string; lang?: string } = {}) =>
    akashaCmd("live-install", [...(o.run ? ["--run", o.run] : []), ...(o.lang ? ["--lang", o.lang] : []), "--yes"]),
  liveDoctor: () => akashaCmd("live-doctor", ["--yes"]),
  liveLog: () => akashaCmd("live-log", []),
  codexLogin: () => externalCmd("codex", ["login"]),
  claudeLogin: () => externalCmd("claude", ["auth", "login"]),
};

/**
 * Build a remediation. Prose (anything starting with `#`, or an entry with no executable shape) is
 * routed to `instructions`; `commands` keeps executables only. Fixes the audit's "shell comment inside
 * the commands array" class (F13) for every producer at once.
 */
export function remediation(o: {
  description: string;
  instructions?: string[];
  commands?: (string | null | undefined)[];
  then?: string;
  extra?: Record<string, unknown>;
}): Remediation {
  const instructions = [...(o.instructions ?? [])].map((s) => String(s).trim()).filter(Boolean);
  const commands: string[] = [];
  for (const raw of o.commands ?? []) {
    const s = String(raw ?? "").trim();
    if (!s) continue;
    if (s.startsWith("#")) { instructions.push(s.replace(/^#\s*/, "")); continue; }
    commands.push(assertEmittable(s, "remediation.commands"));
  }
  return {
    description: assertEmittable(o.description, "remediation.description"),
    instructions,
    commands,
    ...(o.then ? { then: assertEmittable(o.then, "remediation.then") } : {}),
    ...(o.extra ?? {}),
  };
}

/** One-line nextAction rendered from a remediation — keeps prose and executables distinguishable. */
export function nextActionFrom(rem: Remediation | null, fallback: string): string {
  if (!rem) return assertEmittable(fallback, "nextAction.fallback");
  const bits = [rem.description];
  if (rem.instructions.length) bits.push(`Do: ${rem.instructions.join(" ; ")}`);
  if (rem.commands.length) bits.push(`Run: ${rem.commands.join(" ; ")}`);
  return assertEmittable(bits.join(" "), "nextAction");
}
