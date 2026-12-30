// Per-cell corpus evidence for docs/SUPPORT-MATRIX.md: one row per matrix cell with each repository's outcome.
// Usage: node bench/boot/cells.mjs --label <run label> [--rows <rows.jsonl>] [--check docs/SUPPORT-MATRIX.md]
//   Reads bench/boot/results/<label>/rows.jsonl unless --rows names another file (a new run writes
//   $AKASHA_BOOT_WORK/runs/<label>/rows.jsonl). --check fails unless the document holds exactly this table.
import fs from "node:fs";
import path from "node:path";

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const label = arg("--label");
if (!label) { console.error("usage: node bench/boot/cells.mjs --label <run label> [--rows <rows.jsonl>] [--check <doc.md>]"); process.exit(2); }
const rowsFile = arg("--rows") ?? path.join(import.meta.dirname, "results", label, "rows.jsonl");
const rows = fs.readFileSync(rowsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));

const short = { PASS_CLEAN: "clean", PASS_TYPED_GAP: "typed gap", PASS_TYPED: "typed refusal" };
const cells = new Map();
for (const r of rows) {
  if (!cells.has(r.cell)) cells.set(r.cell, []);
  cells.get(r.cell).push(r);
}
const table = ["| Cell (language, layout, data) | Repos | Passed | Outcomes |", "|---|---|---|---|"];
for (const [cell, list] of [...cells].sort(([a], [b]) => a.localeCompare(b))) {
  const passed = list.filter((r) => /^PASS/.test(r.outcome)).length;
  const outcomes = list.map((r) => `${r.repo.split("/")[1]}: ${short[r.outcome] ?? r.outcome}`).join("; ");
  table.push(`| ${cell.replaceAll("|", ", ")} | ${list.length} | ${passed} | ${outcomes} |`);
}
const check = arg("--check");
if (check) {
  const doc = fs.readFileSync(check, "utf8").replaceAll("\r\n", "\n");
  const missing = table.filter((line) => !doc.includes(line));
  if (missing.length) { console.error(`CORPUS_TABLE_MISMATCH ${check}: ${missing.length} row(s) differ from ${rowsFile}\n${missing.join("\n")}`); process.exit(1); }
  console.log(JSON.stringify({ verdict: "CORPUS_TABLE_MATCHES_RESULTS", label, rows: rows.length, cells: cells.size }));
} else {
  console.log(`Corpus run \`${label}\`: ${rows.length} repositories. Outcome per repository; "typed gap" is a map with a named expectation gap.\n`);
  console.log(table.join("\n"));
}
