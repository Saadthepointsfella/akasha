import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { CLI_VERBS, findVerbHelp } from "./lib/akasha-cli-help-v1";

const root = path.resolve(__dirname, "..");
const shipped: string[] = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).files;

function markdownFiles(): string[] {
  const out: string[] = [];
  const walk = (relative: string) => {
    const absolute = path.join(root, relative);
    if (!fs.existsSync(absolute)) return;
    if (fs.statSync(absolute).isDirectory()) { for (const name of fs.readdirSync(absolute)) walk(path.posix.join(relative, name)); return; }
    if (relative.endsWith(".md")) out.push(relative);
  };
  for (const entry of shipped) if (!entry.startsWith("dist")) walk(entry.replace(/\/$/, ""));
  return out;
}

function codeText(markdown: string): string[] {
  const blocks = [...markdown.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((match) => match[1]!);
  const prose = markdown.replace(/```[^\n]*\n[\s\S]*?```/g, "");
  return [...blocks, ...[...prose.matchAll(/`([^`\n]+)`/g)].map((match) => match[1]!)];
}

function invocations(code: string): string[][] {
  const rows: string[][] = [];
  for (const line of code.split("\n")) for (const match of line.matchAll(/(?:^|[\s($])akasha((?:\s+[^\s|;&)#]+)+)/g)) rows.push(match[1]!.trim().split(/\s+/));
  return rows;
}

function flagsOf(verb: string): Set<string> {
  const entry = findVerbHelp(verb)!;
  return new Set(["--help", "-h", ...(entry.repo ? ["--repo"] : []), ...[...(entry.required ?? []), ...(entry.optional ?? [])].map((row) => row.flag)]);
}

test("shipped docs name only verbs and flags the help table defines", () => {
  const problems: string[] = [];
  const files = markdownFiles();
  assert.ok(files.includes("skills/claude-code/SKILL.md") && files.includes("docs/OPERATIONS.md"), "package.json files no longer ships the skills and docs this test expects");
  for (const file of files) {
    const markdown = fs.readFileSync(path.join(root, file), "utf8");
    if (markdown.includes(".akasha/topology")) problems.push(`${file}: mentions .akasha/topology; the packaged runtime keeps its index under ~/.akasha`);
    for (const code of codeText(markdown)) for (const [verb, ...words] of invocations(code)) {
      if (["--help", "-h", "--version"].includes(verb!)) continue;
      if (verb!.startsWith("<")) continue;
      if (!findVerbHelp(verb!)) { problems.push(`${file}: unknown verb \`akasha ${verb}\``); continue; }
      const allowed = flagsOf(verb!);
      for (const raw of words) {
        const word = raw.replace(/^\[|\]$/g, "");
        if (word.startsWith("-") && !allowed.has(word.split("=")[0]!)) problems.push(`${file}: \`akasha ${verb}\` has no flag ${word}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test("the help table covers every verb the CLI dispatches", () => {
  const entry = fs.readFileSync(path.join(root, "scripts", "akasha-cli-entry-v0.ts"), "utf8");
  const internal = new Set(["help", "--help", "-h", "version", "--version", "-v", "live-hook-route", "live-hook-topup", "live-hook-verify"]);
  const dispatched = new Set<string>();
  for (const match of entry.matchAll(/new Set\(\[([^\]]+)\]\)/g)) for (const verb of match[1]!.matchAll(/"([a-z-]+)"/g)) dispatched.add(verb[1]!);
  for (const match of entry.matchAll(/verb === "([a-z-]+)"/g)) dispatched.add(match[1]!);
  const missing = [...dispatched].filter((verb) => !internal.has(verb) && !findVerbHelp(verb));
  assert.deepEqual(missing, []);
  assert.ok(CLI_VERBS.length >= 30);
});
