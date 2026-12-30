#!/usr/bin/env node
// Doc evidence gate: every measured figure in the README and docs must point at a file that ships in this tree,
// and no doc may cite a commit id, because commits of a private history do not exist publicly.
//   node scripts/doc-evidence-check-v1.mjs [--list]
// A figure is a number with a unit or a ratio ("32 of 100", "21/25", "56%", "10,433 calls", "2.4 s"). The
// paragraph, list item or table holding it must link or name (in backticks) a tracked file or folder other than
// a Markdown page. Version numbers, ports, dates and fenced code are not figures.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8", maxBuffer: 1 << 26 }).trim().split("\n");
const trackedSet = new Set(tracked);
const dirs = new Set();
for (const f of tracked) { const p = f.split("/"); for (let i = 1; i < p.length; i++) dirs.add(p.slice(0, i).join("/")); }
// Every Markdown page except fixture and test-input trees (their text is input data, not a claim).
const docs = tracked.filter((f) => f.endsWith(".md") && !/^(fixtures|test-fixtures|bench\/verified-rate\/adversaries\/fixtures|examples\/[^/]+\/(src|tests?))\//.test(f));

const FIGURE = /\b\d[\d,]*(?:\.\d+)?\s?(?:%|×|x\b|times\b|ms\b|s\b|seconds?\b|minutes?\b|hours?\b|files?\b|repos?\b|repositories\b|tests?\b|edges?\b|callers?\b|calls?\b|operations?\b|tools?\b|sites?\b|candidates?\b|lines?\b|LOC\b|MB\b|KB\b|GB\b|tokens?\b|entries\b|labels?\b|symbols?\b|rays?\b|tables?\b|answers?\b|questions?\b|runs?\b|passes\b|failures?\b)|\b\d[\d,]*(?:\.\d+)?\s+(?:of|out of)\s+\d[\d,]*\b|\b\d+\/\d+\b(?!\/)/i;
const NOT_FIGURE = /node(?:\.js)?\s*>=|\bv?\d+\.\d+\.\d+\b|127\.0\.0\.1|localhost:\d+|\b(?:19|20)\d\d-\d\d-\d\d\b|https?:\/\//gi;
const COMMIT = /\b(?:commit|sha|SHA|rev|HEAD|at|@)\W{0,3}([0-9a-f]{7,40})\b|`([0-9a-f]{7,40})`|\b([0-9a-f]{40})\b/g;

function evidenceIn(block, docPath) {
  const refs = [];
  for (const m of block.matchAll(/\]\(([^)#\s]+)/g)) refs.push(m[1]);
  for (const m of block.matchAll(/`([A-Za-z0-9_.\/-]+\/[A-Za-z0-9_.\/-]*|[A-Za-z0-9_.-]+\.(?:json|jsonl|ndjson|csv|tsv|txt|log|mjs|cjs|js|ts|py|yml|yaml))`/g)) refs.push(m[1]);
  for (const ref of refs) {
    if (/^https?:/.test(ref)) continue;
    const candidates = [path.posix.normalize(path.posix.join(path.posix.dirname(docPath), ref)), path.posix.normalize(ref)].map((p) => p.replace(/\/$/, ""));
    for (const c of candidates) {
      if (c.endsWith(".md")) continue;
      if (trackedSet.has(c) || dirs.has(c)) return c;
    }
  }
  return null;
}

const problems = [];
let figures = 0;
for (const doc of docs) {
  const text = fs.readFileSync(doc, "utf8");
  // Blocks: paragraphs and list items; a whole table is one block. Fenced code is skipped.
  const lines = text.split("\n");
  const blocks = [];
  let cur = [], start = 0, fence = false, inTable = false;
  const flush = () => { if (cur.length) blocks.push({ start, text: cur.join("\n") }); cur = []; };
  lines.forEach((line, i) => {
    if (line.trimStart().startsWith("```")) { flush(); fence = !fence; return; }
    if (fence) return;
    const isTable = line.trimStart().startsWith("|");
    const isItem = /^\s*(?:[-*+]|\d+\.)\s/.test(line);
    if (!line.trim() || (isItem && !inTable) || (isTable !== inTable && cur.length)) flush();
    if (!line.trim()) { inTable = false; return; }
    if (!cur.length) start = i + 1;
    inTable = isTable;
    cur.push(line);
  });
  flush();
  // A list item may rely on the evidence of the paragraph that introduces its list.
  let lead = null;
  for (const b of blocks) {
    const isItem = /^\s*(?:[-*+]|\d+\.)\s/.test(b.text);
    if (!isItem) lead = b;
    for (const m of b.text.matchAll(COMMIT)) problems.push({ doc, line: b.start, code: "DOC_CITES_COMMIT_ID", value: m[1] || m[2] || m[3] });
    const scrubbed = b.text.replace(NOT_FIGURE, " ").replace(/^#.*$/gm, " ");
    if (!FIGURE.test(scrubbed)) continue;
    figures++;
    if (!evidenceIn(b.text, doc) && !(isItem && lead && evidenceIn(lead.text, doc))) problems.push({ doc, line: b.start, code: "DOC_FIGURE_WITHOUT_EVIDENCE", value: b.text.replace(/\s+/g, " ").slice(0, 140) });
  }
}
if (process.argv.includes("--list")) for (const p of problems) console.log(`${p.code} ${p.doc}:${p.line} ${p.value}`);
else for (const p of problems.slice(0, 40)) console.error(`${p.code} ${p.doc}:${p.line} ${p.value}`);
const byDoc = {};
for (const p of problems) byDoc[p.doc] = (byDoc[p.doc] || 0) + 1;
console.log(JSON.stringify({ docs: docs.length, figures, problems: problems.length, byDoc, verdict: problems.length ? "DOC_EVIDENCE_GAPS" : "DOC_EVIDENCE_COMPLETE" }));
process.exit(problems.length ? 1 : 0);
