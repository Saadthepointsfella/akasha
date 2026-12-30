// Share of each key's required functions present in the output of `ask` and `explore`. No model calls.
// tsx bench/explore/retrieval.ts --repos <dir with checkouts> --split tuning|heldout|small --out <file.json>
import fs from "node:fs";
import path from "node:path";
import { publicUnderstand } from "../../scripts/akasha-public-runtime-v0";

const flag = (name: string): string => { const i = process.argv.indexOf(name); if (i < 0 || !process.argv[i + 1]) throw new Error(`${name} required`); return process.argv[i + 1]!; };
interface Required { name: string; file: string; line: number }
const here = import.meta.dirname, split = flag("--split"), repos = flag("--repos");
const names: string[] = JSON.parse(fs.readFileSync(path.join(here, "repos.json"), "utf8"))[split];
if (!names) throw new Error(`unknown split ${split}`);

/** Lines of source the text shows, per file: explore prints `<line>\t<source>` under `## file`; ask prints `file:line <source>`. */
export function shownLines(text: string, tool: "ask" | "explore"): Map<string, Set<number>> {
  const shown = new Map<string, Set<number>>(); let file = "";
  const add = (f: string, n: number): void => { (shown.get(f) ?? shown.set(f, new Set()).get(f)!).add(n); };
  for (const line of text.split("\n")) {
    if (tool === "explore") {
      const head = /^## (\S+\.\w+)(?: \(changed since the scan\))?$/.exec(line); if (head) { file = head[1]!; continue; }
      const row = /^(\d+)\t/.exec(line); if (row && file) add(file, Number(row[1]));
    } else { const cite = /^([\w@()[\]$.+/-]+\.\w+):(\d+)(?:\s|$)/.exec(line); if (cite) add(cite[1]!, Number(cite[2])); }
  }
  return shown;
}

const rows = [];
for (const name of names) {
  const key = JSON.parse(fs.readFileSync(path.join(here, "questions", `${name.split("/")[1]}.json`), "utf8")), repo = path.join(repos, name.split("/")[1]!);
  for (const q of key.questions as Array<{ id: string; type: string; question: string; requiredFunctions: Required[] }>) {
    const row: Record<string, unknown> = { id: q.id, type: q.type, required: q.requiredFunctions.length };
    for (const tool of ["ask", "explore"] as const) {
      const started = Date.now(), result: any = publicUnderstand(repo, { kind: tool, question: q.question });
      if (!result[tool]) throw new Error(`${name}: ${tool} returned ${result.code ?? result.status}`);
      const text: string = result[tool].text, shown = shownLines(text, tool);
      const missing = q.requiredFunctions.filter((r) => !shown.get(r.file)?.has(r.line));
      row[tool] = { found: q.requiredFunctions.length - missing.length, share: (q.requiredFunctions.length - missing.length) / q.requiredFunctions.length, chars: text.length, ms: Date.now() - started,
        missing: missing.map((r) => `${r.name} ${r.file}:${r.line}${text.includes(`${r.file}:${r.line}`) ? " (listed only)" : ""}`) };
    }
    rows.push(row);
  }
}
const mean = (tool: string, of = rows): number => Math.round((of.reduce((n, r: any) => n + r[tool].share, 0) / of.length) * 1000) / 1000;
const byRepo = Object.fromEntries(names.map((n) => { const of = rows.filter((r) => String(r.id).startsWith(`${n.split("/")[1]}-`)); return [n, { ask: mean("ask", of), explore: mean("explore", of) }]; }));
const summary = { split, questions: rows.length, meanShare: { ask: mean("ask"), explore: mean("explore") }, byRepo };
fs.writeFileSync(flag("--out"), `${JSON.stringify({ ...summary, rows }, null, 1)}\n`);
console.log(JSON.stringify(summary, null, 1));
for (const r of rows as any[]) console.log(`${r.id}: ask ${r.ask.found}/${r.required}, explore ${r.explore.found}/${r.required}${r.explore.missing.length ? `  missing ${r.explore.missing.join("; ")}` : ""}`);
