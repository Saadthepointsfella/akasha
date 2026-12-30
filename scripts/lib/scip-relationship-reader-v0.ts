// Streaming SCIP SymbolInformation.relationships reader.
// Reads one top-level protobuf field and one Document at a time; it never retains an unbounded index.

import fs from "node:fs";

export interface ScipRelationshipEvidence {
  sourceSymbol: string;
  targetSymbol: string;
  sourceDocument: string;
  sourceKind: number;
  sourceDisplayName: string;
  isReference: boolean;
  isImplementation: boolean;
  isTypeDefinition: boolean;
  isDefinition: boolean;
}

class FileCursor {
  readonly fd: number; readonly size: number; pos = 0; private buf = Buffer.alloc(0); private bufStart = 0;
  constructor(readonly file: string) { this.fd = fs.openSync(file, "r"); this.size = fs.fstatSync(this.fd).size; }
  close(): void { fs.closeSync(this.fd); }
  private ensure(): void {
    if (this.pos >= this.bufStart && this.pos < this.bufStart + this.buf.length) return;
    const size = Math.min(1024 * 1024, this.size - this.pos); this.buf = Buffer.allocUnsafe(Math.max(0, size));
    if (size > 0) fs.readSync(this.fd, this.buf, 0, size, this.pos); this.bufStart = this.pos;
  }
  byte(): number { this.ensure(); if (this.pos >= this.size) throw new Error("unexpected_eof"); return this.buf[this.pos++ - this.bufStart]!; }
  varint(): number { let out = 0; let shift = 0; while (shift < 53) { const b = this.byte(); out += (b & 0x7f) * 2 ** shift; if ((b & 0x80) === 0) return out; shift += 7; } throw new Error("varint_overflow"); }
  read(length: number): Buffer { const out = Buffer.allocUnsafe(length); fs.readSync(this.fd, out, 0, length, this.pos); this.pos += length; return out; }
  skip(length: number): void { this.pos += length; if (this.pos > this.size) throw new Error("unexpected_eof"); }
}

function varint(buf: Buffer, pos: number): { value: number; next: number } {
  let out = 0; let shift = 0; let i = pos;
  while (i < buf.length && shift < 53) { const b = buf[i++]!; out += (b & 0x7f) * 2 ** shift; if ((b & 0x80) === 0) return { value: out, next: i }; shift += 7; }
  throw new Error("invalid_varint");
}
function skip(buf: Buffer, pos: number, wire: number): number {
  if (wire === 0) return varint(buf, pos).next;
  if (wire === 1) return pos + 8;
  if (wire === 2) { const n = varint(buf, pos); return n.next + n.value; }
  if (wire === 5) return pos + 4;
  throw new Error(`unsupported_wire_type:${wire}`);
}
function stringField(buf: Buffer, pos: number): { value: string; next: number } { const n = varint(buf, pos); const end = n.next + n.value; return { value: buf.subarray(n.next, end).toString("utf8"), next: end }; }

function parseRelationship(buf: Buffer): Omit<ScipRelationshipEvidence, "sourceSymbol" | "sourceDocument" | "sourceKind" | "sourceDisplayName"> {
  let pos = 0; let targetSymbol = ""; let isReference = false; let isImplementation = false; let isTypeDefinition = false; let isDefinition = false;
  while (pos < buf.length) { const k = varint(buf, pos); pos = k.next; const field = k.value >>> 3; const wire = k.value & 7;
    if (wire === 2 && field === 1) { const s = stringField(buf, pos); targetSymbol = s.value; pos = s.next; }
    else if (wire === 0) { const v = varint(buf, pos); pos = v.next; if (field === 2) isReference = Boolean(v.value); else if (field === 3) isImplementation = Boolean(v.value); else if (field === 4) isTypeDefinition = Boolean(v.value); else if (field === 5) isDefinition = Boolean(v.value); }
    else pos = skip(buf, pos, wire);
  }
  return { targetSymbol, isReference, isImplementation, isTypeDefinition, isDefinition };
}

function parseSymbolInformation(buf: Buffer, sourceDocument: string, emit: (row: ScipRelationshipEvidence) => void): void {
  let pos = 0; let sourceSymbol = ""; let sourceKind = 0; let sourceDisplayName = ""; const relationships: ReturnType<typeof parseRelationship>[] = [];
  while (pos < buf.length) { const k = varint(buf, pos); pos = k.next; const field = k.value >>> 3; const wire = k.value & 7;
    if (wire === 2) { const n = varint(buf, pos); const start = n.next; const end = start + n.value; pos = end;
      if (field === 1) sourceSymbol = buf.subarray(start, end).toString("utf8");
      else if (field === 4) relationships.push(parseRelationship(buf.subarray(start, end)));
      else if (field === 6) sourceDisplayName = buf.subarray(start, end).toString("utf8");
    } else if (wire === 0) { const v = varint(buf, pos); pos = v.next; if (field === 5) sourceKind = v.value; }
    else pos = skip(buf, pos, wire);
  }
  for (const r of relationships) if (sourceSymbol && r.targetSymbol) emit({ sourceSymbol, sourceDocument, sourceKind, sourceDisplayName, ...r });
}

const LANGUAGE_TOKEN = /^[a-z][a-z0-9+_-]{0,23}$/;
function parseDocument(buf: Buffer, emit: (row: ScipRelationshipEvidence) => void): void {
  // Indexes in this workspace use both historical layouts: Python path=1/occ=2/symbols=3, while
  // scip-typescript/rust-analyzer use language=1/path=2/occ=3/symbols=4.
  let firstString = ""; let pos = 0;
  while (pos < buf.length) { const k = varint(buf, pos); pos = k.next; const field = k.value >>> 3; const wire = k.value & 7; if (field === 1 && wire === 2) { firstString = stringField(buf, pos).value; break; } pos = skip(buf, pos, wire); }
  const shifted = LANGUAGE_TOKEN.test(firstString) && !firstString.includes("/") && !firstString.includes(".");
  const pathField = shifted ? 2 : 1; const symbolField = shifted ? 4 : 3; pos = 0; let documentPath = shifted ? "" : firstString;
  while (pos < buf.length) { const k = varint(buf, pos); pos = k.next; const field = k.value >>> 3; const wire = k.value & 7;
    if (wire !== 2) { pos = skip(buf, pos, wire); continue; }
    const n = varint(buf, pos); const start = n.next; const end = start + n.value; pos = end;
    if (field === pathField) documentPath = buf.subarray(start, end).toString("utf8").replace(/\\/g, "/");
    else if (field === symbolField) parseSymbolInformation(buf.subarray(start, end), documentPath, emit);
  }
}

export function forEachScipRelationship(indexPath: string, emit: (row: ScipRelationshipEvidence) => void): { documents: number; relationships: number } {
  const cursor = new FileCursor(indexPath); let documents = 0; let relationships = 0;
  const counted = (row: ScipRelationshipEvidence) => { relationships += 1; emit(row); };
  try {
    while (cursor.pos < cursor.size) {
      const key = cursor.varint(); const field = key >>> 3; const wire = key & 7;
      if (wire === 2) { const length = cursor.varint(); if (field === 2) { const doc = cursor.read(length); documents += 1; parseDocument(doc, counted); }
        else if (field === 3) parseSymbolInformation(cursor.read(length), "<external>", counted); else cursor.skip(length); }
      else if (wire === 0) cursor.varint(); else if (wire === 1) cursor.skip(8); else if (wire === 5) cursor.skip(4); else throw new Error(`unsupported_top_level_wire_type:${wire}`);
    }
  } finally { cursor.close(); }
  return { documents, relationships };
}
