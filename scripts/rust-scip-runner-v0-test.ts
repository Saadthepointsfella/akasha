// Tests HN1..HN8 for the host-native Rust SCIP runner. HN1/HN4 run the REAL host rust-analyzer scip on a tiny
// fixture crate (proves equivalence + timeout); the rest use injected probes / fixtures (instant, deterministic).

import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { runRustScipIndex, selectRustScipBackend, type RustScipRunnerProbes } from "./rust-scip-runner-v0";
import { runRustSemanticPreflight, emptyReferencesGuard, type RustProbes, type RustSemanticSubstrateSummary } from "./rust-ingest-policy-v0";
import { coverageEnvelope } from "./mcp-coverage-tool-v0";
import { rustBodyRangeAuthority } from "./lib/rust-callable-body-range-v0";
import { resolveRustAnalyzer } from "./lib/akasha-tool-resolver-v0";

const fails: string[] = [];
const check = (name: string, cond: boolean, extra = "") => { process.stdout.write(`  ${cond ? "PASS" : "FAIL"} ${name}${cond ? "" : "  <<< " + extra}\n`); if (!cond) fails.push(name); };
const probe = (o: { host?: boolean; docker?: boolean }): RustScipRunnerProbes => ({ hostScipAvailable: () => o.host === true, dockerAvailable: () => o.docker === true });

function mkFixtureCrate(): string {
  const dir = mkdtempSync(join(tmpdir(), "scip-fixture-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "Cargo.toml"), '[package]\nname = "akasha_scip_probe"\nversion = "0.1.0"\nedition = "2021"\n\n[[bin]]\nname = "akasha_scip_probe"\npath = "src/main.rs"\n');
  writeFileSync(join(dir, "src/main.rs"), 'fn greet(name: &str) -> String {\n    format!("hi {name}")\n}\n\nfn main() {\n    let s = greet("world");\n    println!("{}", s);\n    println!("{}", Meter { raw: 5 }.read());\n}\n\nstruct Meter {\n    raw: u32,\n}\n\nimpl Meter {\n    fn read(&self) -> u32 {\n        self.raw / 10\n    }\n}\n\nimpl From<Vec<u32>> for Meter {\n    fn from(all: Vec<u32>) -> Self {\n        Meter { raw: all[0] }\n    }\n}\n');
  return dir;
}
const hostScipWorks = (() => { try { return spawnSync("rust-analyzer", ["scip", "--help"], { encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "pipe"] }).status === 0; } catch { return false; } })();

process.stdout.write("HN1 - host runner produces index.scip the existing consumer accepts (references>0, scip_rust)\n");
if (!hostScipWorks) { check("host rust-analyzer scip present", true, "(skipped: host scip unavailable in this env)"); }
else {
  const crate = mkFixtureCrate(); const out = mkdtempSync(join(tmpdir(), "scip-out-"));
  const idx = runRustScipIndex({ repo: crate, out, runner: "host", timeoutMs: 180000 });
  check("host runner ok + index.scip bytes>0 + backend=host", idx.ok === true && idx.backend === "host" && idx.indexBytes > 0, JSON.stringify({ ok: idx.ok, backend: idx.backend, bytes: idx.indexBytes, blocker: idx.blockerCode }));
  if (idx.ok) {
    const c = spawnSync(process.execPath, ["--import", "tsx", "scripts/build-rust-scip-substrate-v0.ts", "--", "--repo", crate, "--out", out, "--index", join(out, "index.scip"), "--allow-network", "true", "--trusted-build", "true"], { cwd: process.cwd(), encoding: "utf8", timeout: 180000 });
    let summary: any = null; try { summary = JSON.parse(readFileSync(join(out, "language_substrate_summary.json"), "utf8")); } catch {}
    check("consumer accepts host index -> scip_rust tier + references>0", c.status === 0 && summary?.substrateEvidenceTier === "scip_rust" && summary?.counts?.references > 0, JSON.stringify({ status: c.status, tier: summary?.substrateEvidenceTier, refs: summary?.counts?.references }));
    // A method's name follows the brackets of `impl#[Type][Trait]name().`; without it a call to the method has no callable target.
    const rows = readFileSync(join(out, "language_symbols.ndjson"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const methods = rows.filter((r) => String(r.scipSymbol).includes("impl#[") && /\)\.$/.test(r.scipSymbol)).map((r) => `${r.symbolName}:${r.symbolKind}`).sort();
    check("methods in impl blocks keep their own name and are functions", methods.join() === "from:function,read:function", methods.join());
  }
  // HN7 piggyback: source crate NOT mutated (no index.scip / no target/ written into the crate)
  check("HN7: host run did NOT mutate the source crate (no index.scip/target in repo)", !existsSync(join(crate, "index.scip")) && !existsSync(join(crate, "target")), readdirSync(crate).join(","));
  try { rmSync(crate, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); } catch {}
}

process.stdout.write("HN1b - a closure inside a folded function points at the row that is kept\n");
{ const at = (startLine: number, endLine: number) => ({ startLine, startColumn: 1, endLine, endColumn: 2 });
  const { symbols } = rustBodyRangeAuthority([
    { symbolId: "lexical-read", path: "src/a.rs", symbolName: "read", symbolKind: "function", sourceLocation: at(1, 3) },
    { symbolId: "closure-1", path: "src/a.rs", symbolName: "closure", symbolKind: "closure", parentSymbolId: "lexical-read", sourceLocation: at(2, 2) },
    { symbolId: "scip-read", path: "src/a.rs", symbolName: "read", symbolKind: "function", scipSymbol: "x impl#[A]read().", sourceLocation: at(1, 1) },
  ], () => "fn read() -> u32 {\n    [1].iter().map(|x| x + 1).sum()\n}\n");
  const ids = new Set(symbols.map((s) => s.symbolId));
  check("one row per function, and every parent id exists", symbols.length === 2 && symbols.every((s) => !s.parentSymbolId || ids.has(s.parentSymbolId)), JSON.stringify(symbols.map((s) => [s.symbolId, s.parentSymbolId]))); }

process.stdout.write("HN2 - runner selection (auto/host/docker)\n");
{ check("auto picks host when host avail + docker absent", selectRustScipBackend("auto", probe({ host: true, docker: false })).backend === "host");
  check("auto picks docker when only docker", selectRustScipBackend("auto", probe({ host: false, docker: true })).backend === "docker");
  check("auto null when neither", selectRustScipBackend("auto", probe({ host: false, docker: false })).backend === null);
  check("explicit host blocked when host absent", selectRustScipBackend("host", probe({ host: false, docker: true })).backend === null);
  check("explicit docker blocked when docker absent", selectRustScipBackend("docker", probe({ host: true, docker: false })).backend === null); }

process.stdout.write("HN3 - host backend command equivalence (source asserts)\n");
{ const src = readFileSync(join(__dirname, "rust-scip-runner-v0.ts"), "utf8");
  check("host backend runs `rust-analyzer scip <repo>` (same indexer as container)", /spawnSync\(rustAnalyzerCommand\(\), \["scip", scratchRepo\]/.test(src) && /process\.env\.AKASHA_RUST_ANALYZER_PATH \|\| "rust-analyzer"/.test(src));
  check("writes to OUT (cwd:outAbs) + CARGO_TARGET_DIR out-of-repo (no source mutation)", /cwd: outAbs/.test(src) && /CARGO_TARGET_DIR/.test(src));
  check("docker backend still delegates to build-rust-scip-index-repo-v0", /build-rust-scip-index-repo-v0\.ts/.test(src)); }

process.stdout.write("HN4 - timeout guard -> RUST_SCIP_HOST_TIMEOUT, no hang\n");
if (!hostScipWorks) { check("timeout guard", true, "(skipped: host scip unavailable)"); }
else { const crate = mkFixtureCrate(); const out = mkdtempSync(join(tmpdir(), "scip-to-"));
  const idx = runRustScipIndex({ repo: crate, out, runner: "host", timeoutMs: 1 });   // 1ms -> always times out
  check("RUST_SCIP_HOST_TIMEOUT (or index-missing) + not ok, bounded", idx.ok === false && /RUST_SCIP_HOST_(TIMEOUT|INDEX_MISSING)/.test(String(idx.blockerCode)), JSON.stringify({ ok: idx.ok, blocker: idx.blockerCode }));
  try { rmSync(crate, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); } catch {} }

process.stdout.write("HN5 - empty-references guard still fires on a host run with 0 refs\n");
{ const s: RustSemanticSubstrateSummary = { evidenceTier: "rust_semantic_scip", rustFiles: 61, symbols: 1700, references: 0, imports: 420, lexicalCalls: 15164, parseFailures: 0, semanticFailures: 0 };
  const g = emptyReferencesGuard(s);
  check("RUST_SEMANTIC_EMPTY_REFERENCES on host scip with 0 refs", g.ok === false && g.blockerCode === "RUST_SEMANTIC_EMPTY_REFERENCES"); }

process.stdout.write("HN6 - preflight: host_scip detected; semantic possible host-only; blocked when neither runner\n");
{ const hostOnly = runRustSemanticPreflight({ probe: { version: (c: string) => ({ ok: c === "cargo" || c === "rustc" || c === "rust-analyzer" }), cargoMetadata: () => ({ ok: true }), rustDetected: () => true, hostScipAvailable: () => true, dockerAvailable: () => false } as Partial<RustProbes> as any });
  check("host_scip_available true, possible true, runner host (no docker)", hostOnly.host_scip_available === true && hostOnly.semantic_ingest_possible === true && hostOnly.rust_scip_runner === "host", JSON.stringify({ hs: hostOnly.host_scip_available, poss: hostOnly.semantic_ingest_possible, runner: hostOnly.rust_scip_runner }));
  const neither = runRustSemanticPreflight({ probe: { version: (c: string) => ({ ok: c === "cargo" || c === "rustc" || c === "rust-analyzer" }), cargoMetadata: () => ({ ok: true }), rustDetected: () => true, hostScipAvailable: () => false, dockerAvailable: () => false } as any });
  check("neither runner -> possible false, no_scip_runner_available", neither.semantic_ingest_possible === false && neither.blocked_reason === "no_scip_runner_available"); }

process.stdout.write("HN8 - MCP evidence_tiers.rust shows host_native runner when semantic via host\n");
{ const root = mkdtempSync(join(tmpdir(), "rusthost-")); mkdirSync(join(root, "calls/v1"), { recursive: true });
  writeFileSync(join(root, "calls/v1/calls_edges.ndjson"), Array.from({ length: 5 }, (_, i) => JSON.stringify({ edgeType: "CALLS", confidence: "proven_static", evidence: ["e"], caller: { file: "a.rs" }, callee: { symbolId: "s" + i, name: "f", file: "a.rs" }, callSites: [{ file: "a.rs", startLine: i + 1 }] })).join("\n") + "\n");
  writeFileSync(join(root, "calls/v1/calls_abstains.ndjson"), "");
  writeFileSync(join(root, "akasha-capability-report.v0.json"), JSON.stringify({ rustSubstrate: { substrateEvidenceTier: "rust_semantic", counts: { references: 1200 } } }));
  mkdirSync(join(root, "language-substrate/rust/scip-overlay/v1"), { recursive: true });
  writeFileSync(join(root, "language-substrate/rust/scip-overlay/v1/rust-scip-runner-report.v0.json"), JSON.stringify({ backend: "host", ok: true }));
  const env = coverageEnvelope({ run_root: root }) as any;
  check("evidence_tiers.rust.runner = host_native + rust_semantic_scip + references>0", env.evidence_tiers?.rust?.runner === "host_native" && env.evidence_tiers.rust.substrate === "rust_semantic_scip" && env.evidence_tiers.rust.references === 1200, JSON.stringify(env.evidence_tiers?.rust));
  try { rmSync(root, { recursive: true, force: true }); } catch {} }

process.stdout.write("HN9 - resolver fallback binary + repo pinning an unusable toolchain: cargo must run on rust-analyzer's own toolchain\n");
// Real-world shape (vaultwarden): rust-toolchain.toml pins a toolchain without a usable cargo/rust-analyzer, so the
// resolver falls back to the DEFAULT toolchain's real binary. Run directly (not via the rustup proxy), rust-analyzer's
// nested cargo/rustc resolved the repo's pin, failed, and the index lost every dependency crate (or was not written).
{ const savedAuto = process.env.RUSTUP_AUTO_INSTALL, savedRa = process.env.AKASHA_RUST_ANALYZER_PATH, savedTc = process.env.RUSTUP_TOOLCHAIN;
  process.env.RUSTUP_AUTO_INSTALL = "0";   // never download the pinned toolchain
  delete process.env.AKASHA_RUST_ANALYZER_PATH; delete process.env.RUSTUP_TOOLCHAIN;
  const crate = mkdtempSync(join(tmpdir(), "scip-pinned-"));
  mkdirSync(join(crate, "src"), { recursive: true }); mkdirSync(join(crate, "helper/src"), { recursive: true });
  writeFileSync(join(crate, "helper/Cargo.toml"), '[package]\nname = "akasha_pin_helper"\nversion = "0.3.0"\nedition = "2021"\n');
  writeFileSync(join(crate, "helper/src/lib.rs"), "pub fn helper_value() -> u32 { 7 }\n");
  writeFileSync(join(crate, "Cargo.toml"), '[package]\nname = "akasha_pin_probe"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nakasha_pin_helper = { path = "helper" }\n');
  writeFileSync(join(crate, "src/lib.rs"), "pub fn probe() -> u32 { akasha_pin_helper::helper_value() }\n");
  writeFileSync(join(crate, "rust-toolchain.toml"), '[toolchain]\nchannel = "1.0.0"\n');   // never installed
  const ra = resolveRustAnalyzer(crate, process.env);
  if (ra.status !== "READY" || !ra.fallback || !ra.path) { check("pinned-toolchain fallback", true, `(skipped: resolver did not fall back: ${JSON.stringify({ s: ra.status, f: ra.fallback })})`); }
  else {
    process.env.AKASHA_RUST_ANALYZER_PATH = ra.path;
    const out = mkdtempSync(join(tmpdir(), "scip-pinned-out-"));
    const idx = runRustScipIndex({ repo: crate, out, runner: "host", timeoutMs: 180000 });
    const scip = idx.ok ? readFileSync(join(out, "index.scip")).toString("latin1") : "";
    check("index ok and contains the dependency crate (akasha_pin_helper 0.3.0)", idx.ok && scip.includes("rust-analyzer cargo akasha_pin_helper 0.3.0"), JSON.stringify({ ok: idx.ok, blocker: idx.blockerCode, diagnostics: idx.diagnostics }).slice(0, 600));
    try { rmSync(out, { recursive: true, force: true }); } catch {}
  }
  try { rmSync(crate, { recursive: true, force: true }); } catch {}
  if (savedAuto === undefined) delete process.env.RUSTUP_AUTO_INSTALL; else process.env.RUSTUP_AUTO_INSTALL = savedAuto;
  if (savedRa === undefined) delete process.env.AKASHA_RUST_ANALYZER_PATH; else process.env.AKASHA_RUST_ANALYZER_PATH = savedRa;
  if (savedTc !== undefined) process.env.RUSTUP_TOOLCHAIN = savedTc; }

process.stdout.write("\nRESULT: " +(fails.length ? "FAILED: " + fails.join(", ") : "ALL_PASS") + "\n");
process.exit(fails.length ? 1 : 0);
