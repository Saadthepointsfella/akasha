// DEEPSCAN-FIRST TIER GUARD.
//
// Operator ruling: the semantic tier IS the product, and a stranger reaching lexical-only by accident is
// a launch failure. Both the 0.2.0 exit exam and the 0.2.2 acceptance agent did exactly that — scanned,
// got `semanticEvidenceTier: absent`, and only discovered the graph was empty when a later query came
// back with nothing. The scan knew, before it started, that it could not produce proven CALLS. It said
// nothing.
//
// This guard runs BEFORE the scan and is blocking by default:
//   - every detected language would be lexical  -> REFUSE unless --allow-degraded
//   - some would be lexical                     -> WARN loudly, proceed (partial semantic is real value)
//   - none                                      -> silent
//
// It never installs anything and never reaches the network: it reads the same capability gates `doctor`
// and `init` render from, so the three can never disagree about what this machine can do.

import { NODE_MIN_MAJOR, resolveBundledScipTypescriptPath } from "./akasha-capability-lanes-v0";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

// Self-contained marker-file detection. Deliberately NOT imported from akasha-agent-cli-v0: the CLI entry
// already imports that module, and the added edge made esbuild hand the guard an undefined function, so
// the guard silently saw zero languages and never fired. A guard that fails open is worse than no guard.
export function detectLanguagesForGuard(repo: string): string[] {
  const root = path.resolve(repo || ".");
  if (!fs.existsSync(root)) return [];
  const out = new Set<string>();
  const has = (rel: string) => fs.existsSync(path.join(root, rel));
  if (has("package.json") || has("tsconfig.json") || has("jsconfig.json")) out.add("typescript");
  if (has("pyproject.toml") || has("requirements.txt") || has("setup.py") || has("Pipfile")) out.add("python");
  if (has("Cargo.toml")) out.add("rust");
  if (out.size) return [...out];
  const EXT: Record<string, string> = { ".ts": "typescript", ".tsx": "typescript", ".js": "typescript", ".py": "python", ".rs": "rust" };
  const SKIP = new Set([".git", "node_modules", ".akasha", "dist", "build", "target", "__pycache__", ".venv", "venv"]);
  let budget = 2000;
  const walk = (dir: string, depth: number): void => {
    if (budget <= 0 || depth > 4) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (budget-- <= 0) return;
      if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(path.join(dir, e.name), depth + 1); }
      else { const lang = EXT[path.extname(e.name)]; if (lang) out.add(lang); }
    }
  };
  walk(root, 0);
  return [...out];
}

export interface LangTierVerdict {
  language: string;
  semanticAvailable: boolean;
  requirement: string;
  missing: string | null;
  fix: string;
}

function probe(bin: string, args: string[]): boolean {
  try {
    const r = spawnSync(bin, args, { encoding: "utf8", timeout: 8000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    if (r.status === 0 && !r.error) return true;
    if (process.platform === "win32") {
      const r2 = spawnSync("cmd", ["/c", bin, ...args], { encoding: "utf8", timeout: 8000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      return r2.status === 0 && !r2.error;
    }
    return false;
  } catch { return false; }
}

/** Per-language semantic readiness. Requirements come from the real builders, not from guesswork. */
export function assessTiers(languages: string[]): LangTierVerdict[] {
  const out: LangTierVerdict[] = [];
  for (const lang of languages) {
    if (lang === "typescript" || lang === "javascript") {
      const bundled = resolveBundledScipTypescriptPath();
      out.push({
        language: lang,
        semanticAvailable: !!bundled,
        requirement: "@sourcegraph/scip-typescript (ships as a dependency of akasha-cli)",
        missing: bundled ? null : "@sourcegraph/scip-typescript not resolvable from the install",
        fix: "npm install -g akasha-cli   # reinstall: the indexer ships with the package and needs no separate step",
      });
    } else if (lang === "rust") {
      const ra = probe("rust-analyzer", ["--version"]);
      out.push({
        language: lang,
        semanticAvailable: ra,
        requirement: "rust-analyzer on PATH (SCIP semantic index for Rust)",
        missing: ra ? null : "rust-analyzer not on PATH",
        fix: "rustup component add rust-analyzer",
      });
    } else if (lang === "python") {
      // The Python lane's real prerequisite, read off the builder: scripts/build-python-language-substrate-v0.py
      // runs under `python`. The PRECISE tier additionally wants Docker or a local scip-python. There is no
      // pip requirement — the AST lane is stdlib-only.
      const py = probe(process.platform === "win32" ? "python" : "python3", ["--version"]);
      out.push({
        language: lang,
        semanticAvailable: py,
        requirement: "a python interpreter on PATH (AST lane; precise tier additionally wants Docker or scip-python)",
        missing: py ? null : "no python interpreter on PATH",
        fix: process.platform === "win32" ? "winget install Python.Python.3.12" : process.platform === "darwin" ? "brew install python3" : "sudo apt install -y python3",
      });
    }
  }
  return out;
}

export interface GuardDecision {
  verdict: "PROCEED_SEMANTIC" | "PROCEED_PARTIAL_DEGRADED" | "PROCEED_DEGRADED_OVERRIDDEN" | "REFUSE_FULLY_DEGRADED";
  lines: string[];
  exitCode: number;
  tiers: LangTierVerdict[];
}

export function decideTierGuard(languages: string[], allowDegraded: boolean): GuardDecision {
  const tiers = assessTiers(languages);
  if (!tiers.length) return { verdict: "PROCEED_SEMANTIC", lines: [], exitCode: 0, tiers };
  const degraded = tiers.filter((t) => !t.semanticAvailable);
  if (!degraded.length) return { verdict: "PROCEED_SEMANTIC", lines: [], exitCode: 0, tiers };

  const L: string[] = [];
  const consequence = (langs: string[]) =>
    `zero proven CALLS for ${langs.join(", ")} — the graph, the delivery gate and the chat will be EMPTY for these files.`;

  L.push("");
  L.push("  DEEPSCAN PREREQUISITE MISSING");
  L.push("  " + "-".repeat(74));
  for (const t of degraded) {
    L.push(`  ${t.language}: ${t.missing}`);
    L.push(`    needs : ${t.requirement}`);
    L.push(`    fix   : ${t.fix}`);
  }
  L.push("");
  L.push(`  Consequence: ${consequence(degraded.map((t) => t.language))}`);
  L.push("  This is not a partial answer — it is no answer, reported as an empty one.");
  L.push("");
  L.push("  Diagnose everything at once:   akasha doctor --repo .");

  const allDegraded = degraded.length === tiers.length;
  if (!allDegraded) {
    const ok = tiers.filter((t) => t.semanticAvailable).map((t) => t.language);
    L.push(`  Proceeding anyway: ${ok.join(", ")} will still scan at the semantic tier.`);
    L.push("");
    return { verdict: "PROCEED_PARTIAL_DEGRADED", lines: L, exitCode: 0, tiers };
  }
  if (allowDegraded) {
    L.push("  --allow-degraded given: proceeding with a LEXICAL-ONLY scan. The result is not a call graph.");
    L.push("");
    return { verdict: "PROCEED_DEGRADED_OVERRIDDEN", lines: L, exitCode: 0, tiers };
  }
  L.push("  REFUSING to scan: every detected language would be lexical-only.");
  L.push("  Install what is named above and re-run, or pass --allow-degraded to accept an empty call graph.");
  L.push("");
  return { verdict: "REFUSE_FULLY_DEGRADED", lines: L, exitCode: 3, tiers };
}

// ---------------------------------------------------------------------------
// `akasha doctor --deepscan` — plain text, deterministic, nonzero exit if any deepscan prereq is missing.
// JSON stays the default so existing agent parsers are untouched.
// ---------------------------------------------------------------------------
export function renderDeepscanDoctor(repo: string): { text: string; exitCode: number } {
  const langs = detectLanguagesForGuard(repo);
  const tiers = assessTiers(langs);
  const L: string[] = [];
  const w = (x = "") => L.push(x);
  const nodeMajor = Number(String(process.versions.node).split(".")[0]);
  const nodeOk = nodeMajor >= NODE_MIN_MAJOR;

  w("akasha doctor --deepscan");
  w("========================");
  w("");
  w(`repo                : ${path.resolve(repo || ".")}`);
  w(`detected languages  : ${langs.length ? langs.join(", ") : "(none detected)"}`);
  w("");
  w("PREREQUISITES");
  w("-".repeat(76));
  w(`node                : ${nodeOk ? "OK" : "MISSING"}  v${process.versions.node} (require >= ${NODE_MIN_MAJOR})`);
  if (!nodeOk) w(`  fix               : install Node.js ${NODE_MIN_MAJOR} or newer`);

  // TypeScript indexer ships with the package; report where it resolved from so a stranger can see it.
  const scip = resolveBundledScipTypescriptPath();
  w(`scip-typescript     : ${scip ? "OK" : "MISSING"}  ${scip ? `bundled: ${scip.replaceAll("\\", "/")}` : "not resolvable from this install"}`);
  if (!scip) w(`  fix               : npm install -g akasha-cli   # the indexer ships with the package`);

  const raOk = probe("rust-analyzer", ["--version"]);
  w(`rust-analyzer       : ${raOk ? "OK" : "MISSING"}  (needed for rust deepscan)`);
  if (!raOk) w(`  fix               : rustup component add rust-analyzer`);

  const pyBin = process.platform === "win32" ? "python" : "python3";
  const pyOk = probe(pyBin, ["--version"]);
  w(`python (${pyBin.padEnd(7)})    : ${pyOk ? "OK" : "MISSING"}  (AST lane; precise tier also wants Docker or scip-python)`);
  if (!pyOk) w(`  fix               : ${process.platform === "win32" ? "winget install Python.Python.3.12" : process.platform === "darwin" ? "brew install python3" : "sudo apt install -y python3"}`);

  // Run-root writability: a scan that cannot write its output fails late and confusingly.
  const runRootParent = path.join(path.resolve(repo || "."), ".akasha");
  let writable = false; let writeDetail = "";
  try {
    fs.mkdirSync(runRootParent, { recursive: true });
    const probeFile = path.join(runRootParent, `.write-probe-${process.pid}`);
    fs.writeFileSync(probeFile, "ok");
    fs.unlinkSync(probeFile);
    writable = true;
  } catch (e) { writeDetail = String((e as Error).message || e).slice(0, 90); }
  w(`run-root writable   : ${writable ? "OK" : "MISSING"}  ${runRootParent.replaceAll("\\", "/")}${writable ? "" : ` (${writeDetail})`}`);
  if (!writable) w(`  fix               : grant write access to that directory, or run from a repo you own`);

  w("");
  w("PER-LANGUAGE DEEPSCAN READINESS");
  w("-".repeat(76));
  if (!tiers.length) w("(no supported language detected in this repo)");
  for (const t of tiers) {
    w(`${t.language.padEnd(12)} : ${t.semanticAvailable ? "DEEPSCAN READY" : "LEXICAL ONLY"}`);
    if (!t.semanticAvailable) { w(`  missing           : ${t.missing}`); w(`  fix               : ${t.fix}`); }
  }

  // Exit nonzero if any prereq for a DETECTED language is missing, or a universal prereq is missing.
  const langBlocked = tiers.some((t) => !t.semanticAvailable);
  const universalBlocked = !nodeOk || !writable;
  const bad = langBlocked || universalBlocked;
  w("");
  w(`VERDICT: ${bad ? "DEEPSCAN_PREREQUISITES_MISSING" : "DEEPSCAN_READY"}`);
  if (bad) w("Install what is named above, then re-run `akasha doctor --deepscan`.");
  w("");
  return { text: L.join("\n"), exitCode: bad ? 2 : 0 };
}

// ---------------------------------------------------------------------------
// PYTHON LANE TRUTH (measured 2026-08-17, not assumed).
//
// `@sourcegraph/scip-python` IS an npm package (v0.6.6, bin index.js), so structurally it can get the
// same treatment as scip-typescript. It does NOT work everywhere:
//
//   dist/scip-python/src/virtualenv/PythonEnvironment.ts:4
//     const pathSepRegex = new RegExp(path.sep, 'g');
//
// On Windows path.sep is "\", producing /\/g -> SyntaxError at MODULE LOAD, before command dispatch.
// On POSIX path.sep is "/", producing /\//g, which is valid. Both branches were checked directly.
// So this is a Windows-only vendor defect, not a general one.
//
// Rather than hardcode a platform assumption we cannot test from a Windows host, the resolver SMOKE
// TESTS the binary: spawn `--help` and require a clean exit. That is self-verifying — if some POSIX box
// fails for an unrelated reason it falls back rather than producing a broken scan, and if the vendor
// fixes Windows it starts working with no code change here.
export function resolveBundledScipPython(): { path: string | null; usable: boolean; reason: string } {
  const rel = path.join("@sourcegraph", "scip-python", "index.js");
  const seeds = [process.env.AKASHA_DIST_DIR, __dirname, process.cwd()].filter(Boolean) as string[];
  let found: string | null = null;
  for (const seed of seeds) {
    let dir = path.resolve(seed);
    for (let i = 0; i < 8; i++) {
      const candidate = path.join(dir, "node_modules", rel);
      if (fs.existsSync(candidate)) { found = candidate; break; }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    if (found) break;
  }
  if (!found) return { path: null, usable: false, reason: "not installed (optionalDependency absent)" };
  const r = spawnSync(process.execPath, [found, "--help"], { encoding: "utf8", timeout: 30000, windowsHide: true });
  const broken = r.status !== 0 || /SyntaxError/.test(String(r.stderr || ""));
  if (broken) {
    const detail = /Invalid regular expression/.test(String(r.stderr || ""))
      ? "vendor bug: new RegExp(path.sep) is invalid on this platform (Windows)"
      : `smoke test failed (exit ${r.status})`;
    return { path: found, usable: false, reason: detail };
  }
  return { path: found, usable: true, reason: "bundled and smoke-tested OK" };
}

// ---------------------------------------------------------------------------
// `akasha doctor --agent` — a RUNBOOK an agent EXECUTES, not a report a human reads.
//
// A report says "rust-analyzer: MISSING". A runbook gives the agent the exact command for THIS
// operating system, in a fenced block it can copy verbatim, the line that verifies the fix, and a
// state machine so it knows what to do next without inferring.
//
// Ordering is fixed (declaration order, never probe-completion order) so two runs on one machine
// produce byte-identical output and an agent diffing them sees only real change.
// ---------------------------------------------------------------------------

type Os = "windows" | "mac" | "linux";
function currentOs(): Os { return process.platform === "win32" ? "windows" : process.platform === "darwin" ? "mac" : "linux"; }

interface RunbookItem {
  id: string;
  ok: boolean;
  detail: string;
  commands: Record<Os, string[]>;
  note?: string;
}

function runbookItems(repo: string): RunbookItem[] {
  const items: RunbookItem[] = [];
  const nodeMajor = Number(String(process.versions.node).split(".")[0]);
  items.push({
    id: `node>=${NODE_MIN_MAJOR}`,
    ok: nodeMajor >= NODE_MIN_MAJOR,
    detail: "node v" + process.versions.node,
    commands: {
      windows: ["winget install OpenJS.NodeJS.LTS"],
      mac: ["brew install node"],
      linux: ["curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash -", "sudo apt-get install -y nodejs"],
    },
  });

  const ts = resolveBundledScipTypescriptPath();
  items.push({
    id: "scip-typescript",
    ok: !!ts,
    detail: ts ? "bundled: " + ts.replaceAll("\\", "/") : "not resolvable from this install",
    commands: { windows: ["npm install -g akasha-cli"], mac: ["npm install -g akasha-cli"], linux: ["npm install -g akasha-cli"] },
    note: "ships as a dependency of akasha-cli - no separate install and no network at scan time",
  });

  const ra = probe("rust-analyzer", ["--version"]);
  items.push({
    id: "rust-analyzer",
    ok: ra,
    detail: ra ? "on PATH" : "not on PATH (required for rust deepscan)",
    // rustup is the documented distribution channel on every platform and the component name is stable.
    commands: {
      windows: ["winget install Rustlang.Rustup", "rustup component add rust-analyzer"],
      mac: ["curl --proto =https --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y", "rustup component add rust-analyzer"],
      linux: ["curl --proto =https --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y", "rustup component add rust-analyzer"],
    },
    note: "if rustup is already present only the second line is needed",
  });

  const pyBin = process.platform === "win32" ? "python" : "python3";
  const py = probe(pyBin, ["--version"]);
  items.push({
    id: "python",
    ok: py,
    detail: py ? pyBin + " on PATH" : "no " + pyBin + " on PATH (required for the Python AST lane)",
    commands: {
      windows: ["winget install Python.Python.3.12"],
      mac: ["brew install python3"],
      linux: ["sudo apt-get install -y python3"],
    },
    note: "the AST lane is stdlib-only: no pip package is required",
  });

  const sp = resolveBundledScipPython();
  items.push({
    id: "scip-python",
    ok: sp.usable,
    detail: sp.usable ? "bundled and usable: " + String(sp.path).replaceAll("\\", "/") : sp.reason,
    commands: {
      windows: [
        "# NOT INSTALLABLE ON WINDOWS: upstream crashes at load, new RegExp(path.sep) is an invalid regex.",
        "# Use Docker for the Python precise tier, or stay on the AST lane which already proves CALLS.",
        "winget install Docker.DockerDesktop",
      ],
      mac: ["npm install -g akasha-cli   # ships as an optionalDependency, no separate install"],
      linux: ["npm install -g akasha-cli   # ships as an optionalDependency, no separate install"],
    },
    note: "OPTIONAL: the AST lane already yields proven Python CALLS. This only deepens the tier.",
  });

  let writable = false;
  let writeDetail = "";
  const runRootParent = path.join(path.resolve(repo || "."), ".akasha");
  try {
    fs.mkdirSync(runRootParent, { recursive: true });
    const probeFile = path.join(runRootParent, ".write-probe-" + process.pid);
    fs.writeFileSync(probeFile, "ok");
    fs.unlinkSync(probeFile);
    writable = true;
  } catch (e) { writeDetail = String((e as Error).message || e).slice(0, 80); }
  items.push({
    id: "run-root writable",
    ok: writable,
    detail: writable ? runRootParent.replaceAll("\\", "/") : runRootParent.replaceAll("\\", "/") + " (" + writeDetail + ")",
    commands: {
      windows: ["# grant write access to the path above, or run from a repo you own"],
      mac: ["# grant write access to the path above, or run from a repo you own"],
      linux: ["# grant write access to the path above, or run from a repo you own"],
    },
  });
  return items;
}

/** Which items actually block deepscan for THIS repo. Optional items never block. */
function blockingIds(repo: string): Set<string> {
  const langs = detectLanguagesForGuard(repo);
  const s = new Set<string>([`node>=${NODE_MIN_MAJOR}`, "run-root writable"]);
  if (langs.includes("typescript") || langs.includes("javascript")) s.add("scip-typescript");
  if (langs.includes("rust")) s.add("rust-analyzer");
  if (langs.includes("python")) s.add("python");
  return s;
}

export function renderAgentRunbook(repo: string): { text: string; exitCode: number } {
  const items = runbookItems(repo);
  const blocking = blockingIds(repo);
  const os = currentOs();
  const langs = detectLanguagesForGuard(repo);
  const L: string[] = [];
  const w = (x = "") => L.push(x);

  w("AKASHA TOOLCHAIN RUNBOOK");
  w("========================");
  w("os: " + os);
  w("repo: " + path.resolve(repo || ".").replaceAll("\\", "/"));
  w("languages: " + (langs.length ? langs.join(",") : "none"));
  w("");
  w("PERMISSION NOTE FOR THE EXECUTING AGENT");
  w("The command blocks below install developer toolchains on this host. They are ordinary, publicly");
  w("documented installers, not akasha-specific scripts. If your policy requires operator approval for");
  w("host-level installs, ask once and then execute. Do not stall silently on this ambiguity.");
  w("");

  const failing: RunbookItem[] = [];
  w("STATUS");
  for (const it of items) {
    const req = blocking.has(it.id) ? "REQUIRED" : "OPTIONAL";
    const state = it.ok ? "OK" : (req === "REQUIRED" ? "FAIL" : "SKIP");
    w(state.padEnd(5) + " " + it.id.padEnd(20) + " " + req.padEnd(9) + " " + it.detail);
    if (!it.ok && req === "REQUIRED") failing.push(it);
  }
  w("");

  if (failing.length) {
    w("ACTION BLOCKS - execute in order");
    w("");
    for (const it of failing) {
      w("### " + it.id);
      if (it.note) w("note: " + it.note);
      w("```bash");
      for (const c of it.commands[os]) w(c);
      w("```");
      w("verify: akasha doctor --agent --repo .    # this item must show OK");
      w("");
    }
  } else {
    w("ACTION BLOCKS - none, every required item is OK");
    w("");
  }

  w("STATE MACHINE");
  w("  any FAIL  -> execute that item's block above, then re-run: akasha doctor --agent --repo .");
  w("  all OK    -> akasha agent-scan --repo .");
  w("");
  w("VERDICT: " + (failing.length ? "FAIL" : "ALL_OK"));
  w("NEXT: " + (failing.length ? "execute the block for " + failing.map((f) => f.id).join(", ") : "akasha agent-scan --repo ."));
  w("");
  return { text: L.join("\n"), exitCode: failing.length ? 2 : 0 };
}
