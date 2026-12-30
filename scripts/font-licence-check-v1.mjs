#!/usr/bin/env node
// Font licence gate: every font file in the tree must have a licence entry in THIRD_PARTY_NOTICES.md, listed by its
// SHA-256 (so a swapped or edited font fails too), and a licence file next to it in the same folder.
//   node scripts/font-licence-check-v1.mjs
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const notices = fs.readFileSync("THIRD_PARTY_NOTICES.md", "utf8");
const listed = new Map([...notices.matchAll(/^([0-9a-f]{64}) \*(\S+)$/gm)].map((m) => [m[2], m[1]]));
const fonts = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout
  .split("\n").filter((f) => /\.(ttf|otf|woff2?|eot)$/i.test(f));
const problems = [];
for (const file of fonts) {
  const name = path.basename(file);
  const sha = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  if (!listed.has(name)) problems.push(`FONT_WITHOUT_LICENCE_ENTRY: ${file} is not listed in THIRD_PARTY_NOTICES.md`);
  else if (listed.get(name) !== sha) problems.push(`FONT_HASH_MISMATCH: ${file} is ${sha}, THIRD_PARTY_NOTICES.md lists ${listed.get(name)}`);
  const licences = fs.readdirSync(path.dirname(file)).filter((f) => /-(OFL|LICENSE)\.txt$/.test(f));
  if (licences.length === 0) problems.push(`FONT_WITHOUT_LICENCE_FILE: no *-OFL.txt or *-LICENSE.txt beside ${file}`);
}
for (const p of problems) console.error(p);
console.log(JSON.stringify({ fonts: fonts.length, verdict: problems.length ? "FONT_LICENCE_GAPS" : "FONT_LICENCES_COMPLETE" }));
process.exit(problems.length ? 1 : 0);
