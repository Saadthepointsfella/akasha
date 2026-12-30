import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { cargoBinTargets, extractRustFile, loadRustParser } from "./lib/rust-syntax-tree-sitter-v1";

type RustScanMode = "no-install" | "cargo-fetch" | "build-check";
type EvidenceTier = "lexical_only" | "fetched_metadata" | "semantic_build_check" | "blocked";
type Json = Record<string, any>;

const ROOT = process.cwd();
const DEFAULT_REPO = "fixtures/rust-basic";
const DEFAULT_OUT = "topology/__rust_fixture__/language-substrate/v1";
const CAVEATS = [
  "Language substrate is static evidence only. It is not runtime lineage, safe-edit proof, or a complete dependency graph.",
  "Static Rust evidence only.",
  "Not runtime proof.",
  "Not safe-edit proof.",
  "Not a complete dependency graph.",
  "Unknown means not determined from available accepted artifacts.",
  "The Rust syntax pass (tree-sitter-rust) does not prove full symbol resolution.",
];

type Args = {
  repo: string;
  out: string;
  rustScanMode: RustScanMode;
  allowNetwork: boolean;
  noInstall: boolean;
};

function parseArgs(): Args {
  const out: Args = {
    repo: path.join(ROOT, DEFAULT_REPO),
    out: path.join(ROOT, DEFAULT_OUT),
    rustScanMode: "no-install",
    allowNetwork: false,
    noInstall: true,
  };
  const args = process.argv.slice(2).filter((arg) => arg !== "--");
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--repo") out.repo = args[++i] || out.repo;
    else if (arg === "--out") out.out = args[++i] || out.out;
    else if (arg === "--rust-scan-mode") out.rustScanMode = (args[++i] || "no-install") as RustScanMode;
    else if (arg === "--allow-network") out.allowNetwork = String(args[++i] || "false").toLowerCase() === "true";
    else if (arg === "--no-install") out.noInstall = true;
  }
  if (!["no-install", "cargo-fetch", "build-check"].includes(out.rustScanMode)) {
    throw new Error(`Unsupported --rust-scan-mode: ${out.rustScanMode}`);
  }
  out.repo = path.isAbsolute(out.repo) ? out.repo : path.join(ROOT, out.repo);
  out.out = path.isAbsolute(out.out) ? out.out : path.join(ROOT, out.out);
  return out;
}

function toRepoPath(fullPath: string): string {
  return path.relative(ROOT, fullPath).replace(/\\/g, "/");
}

function toSourcePath(repoRoot: string, fullPath: string): string {
  return path.relative(repoRoot, fullPath).replace(/\\/g, "/");
}

function writeNdjson(filePath: string, rows: Json[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, rows.length ? `${rows.map((row) => JSON.stringify(row)).join("\n")}\n` : "", "utf8");
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function listRustFiles(repoRoot: string): string[] {
  const files: string[] = [];
  function walk(dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "target" || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".rs")) files.push(full);
    }
  }
  if (fs.existsSync(repoRoot)) walk(repoRoot);
  return files.sort((a, b) => toSourcePath(repoRoot, a).localeCompare(toSourcePath(repoRoot, b)));
}

function commandAvailable(command: string): boolean {
  const probe = spawnSync(process.platform === "win32" ? "where.exe" : "which", [command], { encoding: "utf8", timeout: 10000 });
  return probe.status === 0;
}

function runCargo(repoRoot: string, args: string[]): { ran: boolean; status: number | null; diagnostic?: string } {
  const result = spawnSync("cargo", args, { cwd: repoRoot, encoding: "utf8", timeout: 120000 });
  return {
    ran: true,
    status: result.status,
    diagnostic: (result.stderr || result.stdout || "").trim().slice(0, 2000),
  };
}

function stableId(prefix: string, value: string): string {
  return `${prefix}:${value.replace(/[^A-Za-z0-9_.:/-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 180)}`;
}

async function main(): Promise<void> {
  const args = parseArgs();
  if (!fs.existsSync(args.repo)) throw new Error(`Rust repo path not found: ${args.repo}`);
  const cargoToml = path.join(args.repo, "Cargo.toml");
  const diagnostics: string[] = [];
  let cargoFetchRan = false;
  let cargoCheckRan = false;
  let substrateEvidenceTier: EvidenceTier = "lexical_only";
  let blockedReason: string | null = null;

  const cargoAvailable = commandAvailable("cargo");
  const rustcAvailable = commandAvailable("rustc");

  if (args.rustScanMode === "cargo-fetch") {
    if (!args.allowNetwork) {
      blockedReason = "blocked_network_disabled_for_cargo_fetch";
      substrateEvidenceTier = "blocked";
    } else if (!cargoAvailable) {
      blockedReason = "blocked_missing_cargo";
      substrateEvidenceTier = "blocked";
    } else if (fs.existsSync(cargoToml)) {
      const fetch = runCargo(args.repo, ["fetch", "--locked"]);
      cargoFetchRan = fetch.ran && fetch.status === 0;
      diagnostics.push(`cargo_fetch_status=${fetch.status}`);
      if (fetch.diagnostic) diagnostics.push(fetch.diagnostic);
      substrateEvidenceTier = cargoFetchRan ? "fetched_metadata" : "lexical_only";
    }
  }

  if (args.rustScanMode === "build-check") {
    if (!cargoAvailable) {
      blockedReason = "blocked_missing_cargo";
      substrateEvidenceTier = "blocked";
    } else if (!rustcAvailable) {
      blockedReason = "blocked_missing_rustc";
      substrateEvidenceTier = "blocked";
    } else if (fs.existsSync(cargoToml)) {
      const check = runCargo(args.repo, ["check", "--locked"]);
      cargoCheckRan = check.ran && check.status === 0;
      diagnostics.push(`cargo_check_status=${check.status}`);
      if (check.diagnostic) diagnostics.push(check.diagnostic);
      substrateEvidenceTier = cargoCheckRan ? "semantic_build_check" : "lexical_only";
    }
  }

  if (blockedReason) {
    const summary = {
      schemaVersion: "akasha.language_substrate_summary.v0",
      targetId: path.basename(args.repo),
      adapterIds: ["rust-lexical-substrate-v0"],
      languages: ["rust"],
      counts: { files: 0, imports: 0, symbols: 0, references: 0, calls: 0, assignments: 0, unknowns: 1 },
      resolutionCounts: { resolved: 0, unresolved: 0, ambiguous: 0, external: 0, unknown: 1 },
      rustScanMode: args.rustScanMode,
      networkAllowed: args.allowNetwork,
      installMode: args.noInstall ? "none" : "explicit",
      buildExecutionAllowed: args.rustScanMode === "build-check",
      cargoFetchRan,
      cargoCheckRan,
      substrateEvidenceTier,
      blockedReason,
      caveats: CAVEATS,
      canPresentAsCompleteGraph: false,
    };
    writeNdjson(path.join(args.out, "language_files.ndjson"), []);
    writeNdjson(path.join(args.out, "language_symbols.ndjson"), []);
    writeNdjson(path.join(args.out, "language_relationships.ndjson"), []);
    writeNdjson(path.join(args.out, "language_references.ndjson"), []);
    writeNdjson(path.join(args.out, "language_calls.ndjson"), []);
    writeNdjson(path.join(args.out, "language_imports.ndjson"), []);
    writeNdjson(path.join(args.out, "language_assignments.ndjson"), []);
    writeNdjson(path.join(args.out, "language_unknowns.ndjson"), [{
      schemaVersion: "akasha.language_unknown.v0",
      unknownId: stableId("rust-unknown", blockedReason),
      kind: "rust_substrate_blocked",
      path: "",
      reason: blockedReason,
      provenance: { adapterId: "rust-lexical-substrate-v0", sourceArtifact: toRepoPath(args.repo), caveat: CAVEATS[0] },
    }]);
    writeJson(path.join(args.out, "language_substrate_summary.json"), summary);
    writeJson(path.join(args.out, "akasha-language-substrate-provenance.v0.json"), {
      schemaVersion: "akasha.language_substrate_provenance.v0",
      adapterId: "rust-lexical-substrate-v0",
      rustScanMode: args.rustScanMode,
      substrateEvidenceTier,
      blockedReason,
      caveats: CAVEATS,
    });
    console.log(JSON.stringify({ verdict: "RUST_SUBSTRATE_BLOCKED_WITH_DIAGNOSTICS", blockedReason, substrate: toRepoPath(args.out) }, null, 2));
    return;
  }

  const rustFiles = listRustFiles(args.repo);
  const parser = await loadRustParser();
  const binTargets = cargoBinTargets(args.repo, rustFiles.map((f) => toSourcePath(args.repo, f)));
  const entryRows: Json[] = [];
  const fileRows: Json[] = [];
  const symbolRows: Json[] = [];
  const importRows: Json[] = [];
  const referenceRows: Json[] = [];
  const callRows: Json[] = [];
  const assignmentRows: Json[] = [];
  const unknownRows: Json[] = [];

  for (const filePath of rustFiles) {
    const rel = toSourcePath(args.repo, filePath);
    const fileId = stableId("rust-file", rel);
    const text = fs.readFileSync(filePath, "utf8");
    fileRows.push({
      schemaVersion: "akasha.language_file.v0",
      fileId,
      path: rel,
      language: "rust",
      parserKind: "tree_sitter_rust",
      parseStatus: "parsed",
      sourceKind: "source",
      provenance: {
        adapterId: "rust-lexical-substrate-v0",
        sourceArtifact: rel,
        caveat: "Parsed with tree-sitter-rust; the syntax pass does not run build scripts, cargo check, rust-analyzer, or SCIP in no-install mode.",
      },
    });
    const extracted = extractRustFile(parser, rel, fileId, text, { binTarget: binTargets.get(rel) ?? null, testFile: /(^|\/)tests\//.test(rel) });
    symbolRows.push(...extracted.symbols);
    unknownRows.push(...extracted.unknowns);
    importRows.push(...extracted.imports);
    callRows.push(...extracted.calls);
    entryRows.push(...extracted.entries);
  }

  const resolutionCounts = { resolved: 0, unresolved: 0, ambiguous: 0, external: 0, unknown: 0 };
  for (const row of [...importRows, ...referenceRows, ...callRows, ...assignmentRows]) {
    const state = String(row.resolutionState || "unknown");
    if (state in resolutionCounts) (resolutionCounts as any)[state] += 1;
  }

  const summary = {
    schemaVersion: "akasha.language_substrate_summary.v0",
    targetId: path.basename(args.repo),
    adapterIds: ["rust-lexical-substrate-v0"],
    languages: ["rust"],
    counts: {
      files: fileRows.length,
      imports: importRows.length,
      symbols: symbolRows.length,
      relationships: 0,
      references: referenceRows.length,
      calls: callRows.length,
      assignments: assignmentRows.length,
      unknowns: unknownRows.length,
    },
    resolutionCounts,
    rustScanMode: args.rustScanMode,
    networkAllowed: args.allowNetwork,
    installMode: args.noInstall ? "none" : "explicit",
    buildExecutionAllowed: args.rustScanMode === "build-check",
    cargoFetchRan,
    cargoCheckRan,
    substrateEvidenceTier,
    diagnostics,
    caveats: CAVEATS,
    canPresentAsCompleteGraph: false,
  };

  writeNdjson(path.join(args.out, "language_files.ndjson"), fileRows);
  writeNdjson(path.join(args.out, "language_symbols.ndjson"), symbolRows);
  writeNdjson(path.join(args.out, "language_relationships.ndjson"), []);
  writeNdjson(path.join(args.out, "language_references.ndjson"), referenceRows);
  writeNdjson(path.join(args.out, "language_calls.ndjson"), callRows);
  writeNdjson(path.join(args.out, "language_imports.ndjson"), importRows);
  writeNdjson(path.join(args.out, "language_assignments.ndjson"), assignmentRows);
  writeNdjson(path.join(args.out, "language_unknowns.ndjson"), unknownRows);
  writeNdjson(path.join(args.out, "language_entry_evidence.ndjson"), entryRows);
  writeJson(path.join(args.out, "language_substrate_summary.json"), summary);
  writeJson(path.join(args.out, "akasha-language-substrate-provenance.v0.json"), {
    schemaVersion: "akasha.language_substrate_provenance.v0",
    adapterId: "rust-lexical-substrate-v0",
    sourceRepo: toRepoPath(args.repo),
    rustScanMode: args.rustScanMode,
    networkAllowed: args.allowNetwork,
    buildExecutionAllowed: args.rustScanMode === "build-check",
    cargoFetchRan,
    cargoCheckRan,
    substrateEvidenceTier,
    caveats: CAVEATS,
  });

  console.log(JSON.stringify({
    verdict: "RUST_SUBSTRATE_EMITTED",
    substrate: toRepoPath(args.out),
    rustScanMode: args.rustScanMode,
    substrateEvidenceTier,
    cargoFetchRan,
    cargoCheckRan,
    counts: summary.counts,
    resolutionCounts,
  }, null, 2));
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
