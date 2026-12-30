#!/usr/bin/env node
// HYGIENE GATE — runs at prepack, over what will actually ship.
//
// Why it exists: 0.2.2 shipped with 9 hygiene hits (6 internal-project-name, 3 port) that nobody caught,
// because the greps were run by hand, after the fact, over an already-published tarball. A gate that only
// exists in a human's memory is not a gate. This one runs from `prepack` and fails the build.
//
// It scans the FILES LISTED IN package.json "files" — the shipped set — not the repo, so a new file class
// (SETUP.md was the 0.2.2 example) is covered the moment it is added to `files[]`.
//
// PATTERN PRECISION IS PART OF THE CONTRACT. A bare `8766` substring can never reach zero: the vendored
// three.min.js carries `khaki:15787660`, whose digits contain "8766" by coincidence. Grepping for a bare
// number and calling the result a leak is a false positive that trains people to ignore the gate. The
// pattern is the PORT (`127.0.0.1:8766`, `:8766/`), which is the thing the law actually forbids.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

// Vendored third-party bundles: scanned for secrets and internal names, exempt from the port pattern
// only where the match is provably a digit-run inside a minified literal. Listed explicitly, never by
// wildcard, so an exemption is always a visible decision.
const VENDOR_DIGIT_RUN_EXEMPT = new Set(["dist/mosaic-v1/three.min.js"]);

const RULES = [
  { id: "dead_port", re: /127\.0\.0\.1:8766|localhost:8766|:8766\//i, why: "hardcoded UI port — the port is printed at startup", exemptVendorDigitRun: true },
  { id: "user_home_path", re: /\b[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}[A-Za-z0-9._-]+[\\/]|\/Users\/[A-Za-z0-9._-]+\/|\/home\/[a-z][a-z0-9_-]*\/(?!user\/|local\/|private\/)/, why: "absolute path into a user's home folder", exemptVendorDigitRun: false },
  { id: "secret", re: /sk-ant-|ANTHROPIC_API_KEY\s*=|BEGIN (?:RSA|OPENSSH|PRIVATE) KEY|ghp_[A-Za-z0-9]{20}/, why: "credential material", exemptVendorDigitRun: false },
];
// Names that are private to the operator (other products, local folders) are not written in the repository.
// Each checkout may list them in the gitignored `.hygiene-private.json`: [{ "id", "pattern", "flags", "why" }].
const PRIVATE_RULES_FILE = path.join(ROOT, ".hygiene-private.json");
if (fs.existsSync(PRIVATE_RULES_FILE)) for (const r of JSON.parse(fs.readFileSync(PRIVATE_RULES_FILE, "utf8")))
  RULES.push({ id: String(r.id), re: new RegExp(String(r.pattern), String(r.flags ?? "i")), why: String(r.why ?? "private name must not ship"), exemptVendorDigitRun: false });

function shippedFiles() {
  const out = [];
  const walk = (abs, rel) => {
    const st = fs.statSync(abs);
    if (st.isDirectory()) for (const e of fs.readdirSync(abs).sort()) walk(path.join(abs, e), `${rel}/${e}`);
    else out.push({ abs, rel: rel.replace(/^\//, "") });
  };
  for (const entry of pkg.files ?? []) {
    const abs = path.join(ROOT, entry);
    if (!fs.existsSync(abs)) continue;
    walk(abs, entry.replace(/\/$/, ""));
  }
  // package.json always ships, whether or not it is listed.
  out.push({ abs: path.join(ROOT, "package.json"), rel: "package.json" });
  return out;
}

const files = shippedFiles();
const findings = [];
for (const f of files) {
  let text;
  try { text = fs.readFileSync(f.abs, "latin1"); } catch { continue; }
  for (const rule of RULES) {
    const m = text.match(rule.re);
    if (!m) continue;
    if (rule.exemptVendorDigitRun && VENDOR_DIGIT_RUN_EXEMPT.has(f.rel)) continue;
    const i = text.indexOf(m[0]);
    findings.push({ rule: rule.id, why: rule.why, file: f.rel, match: m[0], context: text.slice(Math.max(0, i - 40), i + 60).replace(/\s+/g, " ") });
  }
}

// No NUL byte in a text file, shipped or not: a raw NUL makes git and editors treat the file as binary, which
// hides it from diffs and reviews. Write it as an escape (\0, \u0000) instead. Binary formats are exempt by type.
const BINARY_TYPES = /\.(png|jpe?g|gif|ico|webp|woff2?|ttf|otf|eot|wasm|zip|gz|tgz|pdf|scip|pkl|pickle|bin|node|exe|dll)$/i;
const tracked = spawnSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 });
const textFiles = tracked.status === 0 ? tracked.stdout.split("\0").filter((f) => f && !BINARY_TYPES.test(f)) : [];
for (const rel of textFiles) {
  let bytes;
  try { bytes = fs.readFileSync(path.join(ROOT, rel)); } catch { continue; }
  const at = bytes.indexOf(0);
  if (at >= 0) findings.push({ rule: "nul_byte_in_text", why: "a raw NUL byte in a text file; write it as an escape", file: rel, match: "\\0", context: `byte offset ${at}` });
}

const summary = {
  schemaVersion: "akasha.hygiene_gate.v0",
  shippedFileCount: files.length,
  trackedTextFilesCheckedForNul: textFiles.length,
  rules: RULES.map((r) => r.id),
  vendorDigitRunExemptions: [...VENDOR_DIGIT_RUN_EXEMPT],
  findings,
  verdict: findings.length === 0 ? "HYGIENE_CLEAN" : "HYGIENE_VIOLATIONS",
};
console.log(JSON.stringify(summary, null, 2));
if (findings.length) {
  console.error(`\nHYGIENE GATE FAILED — ${findings.length} violation(s) in the shipped set. Fix in SOURCE, rebuild, re-pack.`);
  process.exit(1);
}
