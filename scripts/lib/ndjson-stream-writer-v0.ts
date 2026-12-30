// Streamed/atomic NDJSON read+write helpers (Akasha scale fix v0).
//
// WHY: the legacy `fs.writeFileSync(fp, rows.map(r => JSON.stringify(r)).join("\n") + "\n")`
// writer materializes the ENTIRE file as one in-memory string. On large repos (Hyperswitch:
// ~1.47M Rust SCIP reference rows ≈ 700 MB) that single string exceeds V8's max string length
// (~536 MB / 2^29-1 chars) and throws `RangeError: Invalid string length`, aborting the overlay
// emit mid-write. The legacy `fs.readFileSync(fp, "utf8")` reader has the SAME ceiling on the
// read side (one UTF-8 string for the whole file).
//
// FIX: write row-by-row in bounded chunks to a temp file, fsync, then atomically rename into
// place; read via a Buffer (Buffer max ≈ 2 GB, not subject to the string-length limit) split on
// newlines. No entire-file string is ever built. Output is BYTE-IDENTICAL to the legacy writer
// on every input (empty rows -> empty file; non-empty -> each row followed by "\n").
//
// This is the synchronous "equivalent" to createWriteStream: synchronous writeSync calls block
// until the OS accepts the bytes, so there is no async backpressure surface to mishandle, and the
// chunk buffer bounds peak memory regardless of row count. Errors propagate; a failed write never
// leaves a corrupt FINAL file (only a removed/absent .tmp).

import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { finished } from "node:stream/promises";

type Json = Record<string, any>;

// Rows per flush. Keeps the in-flight chunk string far below the V8 string ceiling
// (~1k rows * a few hundred bytes ≈ sub-MB) while amortizing syscalls.
const CHUNK_ROWS = 1000;

/**
 * Write NDJSON to `fp` from any iterable of rows (array OR generator/iterator), streamed in
 * bounded chunks via a temp file + atomic rename. Byte-identical to the legacy single-string
 * writer: non-empty -> `JSON.stringify(row)\n` per row; empty -> 0-byte file.
 */
export function writeNdjsonStreamed(fp: string, rows: Iterable<Json>): void {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = `${fp}.tmp`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, "w");
    let buf = "";
    let pending = 0;
    for (const row of rows) {
      buf += `${JSON.stringify(row)}\n`;
      pending += 1;
      if (pending >= CHUNK_ROWS) { fs.writeSync(fd, buf); buf = ""; pending = 0; }
    }
    if (buf.length > 0) fs.writeSync(fd, buf);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    // Atomic publish: the FINAL file only ever appears fully written.
    fs.renameSync(tmp, fp);
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* best-effort */ } }
    try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort */ }
    throw err;
  }
}

/**
 * Long-lived atomic NDJSON sink for producers that cannot retain their full row set. Rows may be
 * appended batch-by-batch while the FINAL path stays absent. `finish()` flushes + fsyncs + closes
 * the temp file and atomically renames it into place; `abort()` removes the temp file. The emitted
 * bytes are identical to `writeNdjsonStreamed` for the same row order.
 */
export interface AtomicNdjsonSink {
  readonly finalPath: string;
  readonly tempPath: string;
  readonly rowsWritten: number;
  write(row: Json): void;
  writeMany(rows: Iterable<Json>): void;
  finish(): void;
  abort(): void;
}

export function createAtomicNdjsonSink(fp: string): AtomicNdjsonSink {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = `${fp}.tmp`;
  let fd: number | null = fs.openSync(tmp, "w");
  let buffer = "";
  let pending = 0;
  let rowCount = 0;
  let published = false;

  const flush = (): void => {
    if (fd === null || buffer.length === 0) return;
    fs.writeSync(fd, buffer);
    buffer = "";
    pending = 0;
  };
  const write = (row: Json): void => {
    if (fd === null) throw new Error(`NDJSON sink is closed: ${fp}`);
    buffer += `${JSON.stringify(row)}\n`;
    pending += 1;
    rowCount += 1;
    if (pending >= CHUNK_ROWS) flush();
  };

  return {
    finalPath: fp,
    tempPath: tmp,
    get rowsWritten(): number { return rowCount; },
    write,
    writeMany(rows: Iterable<Json>): void { for (const row of rows) write(row); },
    finish(): void {
      if (published) return;
      if (fd === null) throw new Error(`NDJSON sink was aborted before finish: ${fp}`);
      flush();
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmp, fp);
      published = true;
    },
    abort(): void {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* best-effort */ } fd = null; }
      if (!published) { try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort */ } }
    },
  };
}

/**
 * Async createWriteStream variant for producers whose summary is an awaited commit marker.
 * It honors backpressure, publishes through the same temp+rename discipline, and emits exactly
 * the same bytes as writeNdjsonStreamed / the legacy writer.
 */
export async function writeNdjsonStreamedAsync(fp: string, rows: Iterable<Json>): Promise<void> {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = `${fp}.tmp`;
  const stream = fs.createWriteStream(tmp, { encoding: "utf8" });
  try {
    let chunk = "";
    let pending = 0;
    for (const row of rows) {
      chunk += `${JSON.stringify(row)}\n`;
      pending += 1;
      if (pending >= CHUNK_ROWS) {
        if (!stream.write(chunk)) await once(stream, "drain");
        chunk = "";
        pending = 0;
      }
    }
    if (chunk.length > 0 && !stream.write(chunk)) await once(stream, "drain");
    stream.end();
    await finished(stream);
    // Windows rejects fsync on a read-only descriptor; reopen read/write after the stream closes.
    const fd = fs.openSync(tmp, "r+");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, fp);
  } catch (err) {
    stream.destroy();
    try { await finished(stream); } catch { /* original error wins */ }
    try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort */ }
    throw err;
  }
}

// Read buffer for the chunked reader. 8 MB amortizes syscalls; peak transient memory is this chunk +
// at most one partial line of carry — independent of total file size.
const READ_CHUNK_BYTES = 8 * 1024 * 1024;

/**
 * Stream NDJSON from `fp` line by line via a CHUNKED synchronous read, invoking `onRow(parsedRow, index)`
 * for each non-blank line — WITHOUT ever holding the whole file (no whole-file Buffer/string) or the whole
 * parsed array. This is the BOUNDED-MEMORY primitive: a consumer that only needs a filtered subset (e.g.
 * the resolved references the Django adapter keeps, or the callee-occurrence refs CALLS needs) can keep
 * peak memory proportional to its KEPT set, not the total file. Survives BOTH the V8 ~536 MB max-string
 * ceiling AND the ~2 GB Buffer kMaxLength ceiling. Skips blank lines; CRLF- and partial-line-safe. Missing
 * file -> 0 rows. Same line semantics as `readNdjsonStreamed` (which is now a thin collector over this).
 */
export function forEachNdjsonStreamed(fp: string, onRow: (row: Json, index: number) => void): number {
  if (!fs.existsSync(fp)) return 0;
  let count = 0;
  const fd = fs.openSync(fp, "r");
  try {
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let carry: Buffer = Buffer.alloc(0); // bytes after the last newline in the previous chunk
    const emit = (buf: Buffer, s: number, e: number): void => {
      let end = e;
      if (end > s && buf[end - 1] === 0x0d) end -= 1; // trailing \r
      if (end <= s) return;
      const line = buf.toString("utf8", s, end);
      if (line.trim().length === 0) return;
      onRow(JSON.parse(line), count);
      count += 1;
    };
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, chunk, 0, READ_CHUNK_BYTES, null)) > 0) {
      const data = carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
      let start = 0;
      for (let i = 0; i < data.length; i += 1) {
        if (data[i] === 0x0a) { emit(data, start, i); start = i + 1; }
      }
      carry = start < data.length ? Buffer.from(data.subarray(start)) : EMPTY;
    }
    if (carry.length > 0) emit(carry, 0, carry.length);
  } finally {
    fs.closeSync(fd);
  }
  return count;
}

/**
 * Read NDJSON from `fp` into a full array via the chunked streaming reader. Equivalent output to the legacy
 * `readFileSync(fp,"utf8").trim().split(/\r?\n/).filter(Boolean).map(JSON.parse)` reader, but never allocates
 * a whole-file Buffer/string. Missing file -> []. NOTE: still holds every parsed row in heap — for behemoth
 * files, prefer `forEachNdjsonStreamed` with a filter so peak memory tracks the kept subset, not the total.
 */
export function readNdjsonStreamed(fp: string): Json[] {
  if (!fs.existsSync(fp)) return [];
  const rows: Json[] = [];
  const fd = fs.openSync(fp, "r");
  try {
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let carry: Buffer = Buffer.alloc(0); // bytes after the last newline in the previous chunk
    const pushLine = (buf: Buffer, s: number, e: number): void => {
      let end = e;
      if (end > s && buf[end - 1] === 0x0d) end -= 1; // trailing \r
      if (end <= s) return;
      const line = buf.toString("utf8", s, end);
      if (line.trim().length === 0) return;
      rows.push(JSON.parse(line));
    };
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, chunk, 0, READ_CHUNK_BYTES, null)) > 0) {
      // Scan carry + this chunk for newlines. A single ndjson row is small, so carry stays bounded.
      const data = carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
      let start = 0;
      for (let i = 0; i < data.length; i += 1) {
        if (data[i] === 0x0a) { pushLine(data, start, i); start = i + 1; }
      }
      // Copy the partial trailing line OUT of the reused chunk buffer into the next carry.
      carry = start < data.length ? Buffer.from(data.subarray(start)) : EMPTY;
    }
    if (carry.length > 0) pushLine(carry, 0, carry.length);
  } finally {
    fs.closeSync(fd);
  }
  return rows;
}

const EMPTY = Buffer.alloc(0);
