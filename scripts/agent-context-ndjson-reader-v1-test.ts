// The context-packet assembler reads NDJSON in chunks, so a file past V8's string limit still loads. With a chunk
// smaller than a row, every row crosses a chunk boundary; CRLF endings, blank lines, multi-byte UTF-8 and a last
// line without a newline must all come back exactly.   tsx scripts/agent-context-ndjson-reader-v1-test.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readNdjsonPath } from "./agent-context-packet-assembler";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ndjson-reader-"));
const rows = Array.from({ length: 200 }, (_, i) => ({ i, text: `row ${i} ` + "é漢🙂".repeat(i % 7), nested: { list: [i, i * 2] } }));
const file = path.join(dir, "rows.ndjson");
fs.writeFileSync(file, rows.map((r, i) => JSON.stringify(r) + (i % 3 === 0 ? "\r\n" : "\n") + (i % 50 === 0 ? "\n  \n" : "")).join("").replace(/\n$/, ""));
for (const chunk of [7, 64, 1 << 20]) assert.deepEqual(readNdjsonPath(file, chunk), rows, `chunk ${chunk}`);
fs.writeFileSync(path.join(dir, "empty.ndjson"), "");
assert.deepEqual(readNdjsonPath(path.join(dir, "empty.ndjson")), []);
fs.rmSync(dir, { recursive: true, force: true });
console.log(JSON.stringify({ test: "agent-context-ndjson-reader-v1", verdict: "PASS" }));
