// Minimal SCIP protobuf wire-format inspector.
// Counts: documents, occurrences, symbols, plus a cross-file reference proxy.
// No claim semantics beyond raw counts. Not an adapter. Does not mutate substrate.
//
// SCIP schema (relevant subset, https://github.com/sourcegraph/scip):
//   Index {
//     Metadata metadata = 1;
//     repeated Document documents = 2;
//     repeated SymbolInformation external_symbols = 3;
//   }
//   Document {
//     string language = 1;
//     string relative_path = 2;
//     repeated Occurrence occurrences = 3;
//     repeated SymbolInformation symbols = 4;
//   }
//   Occurrence {
//     repeated int32 range = 1;
//     string symbol = 2;
//     int32 symbol_roles = 3;          // bitfield: 1=Definition, 2=Import, ...
//   }
//   SymbolInformation { string symbol = 1; ... }
//
// Wire format: each field starts with a varint key = (field_number << 3) | wire_type.
// Wire types we care about:
//   0 (Varint)             — int32, int64, bool, enum
//   2 (Length-delimited)   — string, bytes, embedded message, packed repeated

import fs from "node:fs";

function decodeVarint(buf: Uint8Array, pos: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let i = pos;
  while (i < buf.length) {
    const b = buf[i]!;
    result |= (b & 0x7f) << shift;
    i += 1;
    if ((b & 0x80) === 0) break;
    shift += 7;
    if (shift > 63) throw new Error(`Varint too long at offset ${pos}`);
  }
  return { value: result, next: i };
}

interface Occurrence {
  symbol: string;
  roles: number;
}

interface DocumentView {
  relativePath: string;
  occurrences: Occurrence[];
  definedSymbols: Set<string>;
}

function parseOccurrence(buf: Uint8Array, start: number, end: number): Occurrence {
  let pos = start;
  let symbol = "";
  let roles = 0;
  while (pos < end) {
    const key = decodeVarint(buf, pos);
    pos = key.next;
    const fieldNumber = key.value >>> 3;
    const wireType = key.value & 0x7;
    if (wireType === 0) {
      const v = decodeVarint(buf, pos);
      pos = v.next;
      if (fieldNumber === 3) roles = v.value;
    } else if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      pos = len.next;
      if (fieldNumber === 2) {
        symbol = Buffer.from(buf.subarray(pos, pos + len.value)).toString("utf8");
      }
      pos += len.value;
    } else if (wireType === 5) {
      pos += 4;
    } else if (wireType === 1) {
      pos += 8;
    } else {
      throw new Error(`Unhandled wire type ${wireType} in Occurrence at ${pos}`);
    }
  }
  return { symbol, roles };
}

function parseSymbolInformation(buf: Uint8Array, start: number, end: number): string {
  let pos = start;
  let symbol = "";
  while (pos < end) {
    const key = decodeVarint(buf, pos);
    pos = key.next;
    const fieldNumber = key.value >>> 3;
    const wireType = key.value & 0x7;
    if (wireType === 0) {
      const v = decodeVarint(buf, pos);
      pos = v.next;
    } else if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      pos = len.next;
      if (fieldNumber === 1) {
        symbol = Buffer.from(buf.subarray(pos, pos + len.value)).toString("utf8");
      }
      pos += len.value;
    } else if (wireType === 5) {
      pos += 4;
    } else if (wireType === 1) {
      pos += 8;
    } else {
      throw new Error(`Unhandled wire type ${wireType} in SymbolInformation at ${pos}`);
    }
  }
  return symbol;
}

// Two scip.proto Document layouts in the wild:
//   OLD (used by scip-python):
//     string relative_path = 1
//     repeated Occurrence occurrences = 2
//     repeated SymbolInformation symbols = 3
//   CURRENT (used by rust-analyzer, scip-typescript, etc.):
//     string language = 1
//     string relative_path = 2
//     repeated Occurrence occurrences = 3
//     repeated SymbolInformation symbols = 4
// We auto-detect per-document by peeking at field 1's content: if it's a short
// alphanumeric language identifier (no slash, no dot), we're on the CURRENT layout
// and field numbers shift by one. Otherwise we treat field 1 as relative_path (OLD).
const KNOWN_LANGUAGE_TOKENS = new Set([
  "python", "rust", "typescript", "javascript", "go", "java", "c", "cpp", "csharp",
  "ruby", "php", "kotlin", "scala", "swift", "haskell", "elixir", "ocaml", "lua",
]);
function looksLikeLanguageToken(s: string): boolean {
  if (!s || s.length > 24) return false;
  if (!/^[a-z][a-z0-9+_-]*$/.test(s)) return false;
  if (KNOWN_LANGUAGE_TOKENS.has(s.toLowerCase())) return true;
  return !s.includes("/") && !s.includes(".") && !s.includes("\\");
}
function peekField1String(buf: Uint8Array, start: number, end: number): string | null {
  let pos = start;
  while (pos < end) {
    const key = decodeVarint(buf, pos);
    pos = key.next;
    const fieldNumber = key.value >>> 3;
    const wireType = key.value & 0x7;
    if (wireType === 0) {
      pos = decodeVarint(buf, pos).next;
    } else if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      pos = len.next;
      if (fieldNumber === 1) {
        return Buffer.from(buf.subarray(pos, pos + len.value)).toString("utf8");
      }
      pos += len.value;
    } else if (wireType === 5) pos += 4;
    else if (wireType === 1) pos += 8;
    else return null;
  }
  return "";
}
function parseDocument(buf: Uint8Array, start: number, end: number): DocumentView {
  const field1 = peekField1String(buf, start, end);
  const isCurrentSchema = field1 !== null && looksLikeLanguageToken(field1);
  const pathField = isCurrentSchema ? 2 : 1;
  const occField = isCurrentSchema ? 3 : 2;
  const symField = isCurrentSchema ? 4 : 3;
  let pos = start;
  let relativePath = "";
  const occurrences: Occurrence[] = [];
  const definedSymbols = new Set<string>();
  while (pos < end) {
    const key = decodeVarint(buf, pos);
    pos = key.next;
    const fieldNumber = key.value >>> 3;
    const wireType = key.value & 0x7;
    if (wireType === 0) {
      const v = decodeVarint(buf, pos);
      pos = v.next;
    } else if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      pos = len.next;
      const subEnd = pos + len.value;
      if (fieldNumber === pathField) {
        relativePath = Buffer.from(buf.subarray(pos, subEnd)).toString("utf8");
      } else if (fieldNumber === occField) {
        occurrences.push(parseOccurrence(buf, pos, subEnd));
      } else if (fieldNumber === symField) {
        const sym = parseSymbolInformation(buf, pos, subEnd);
        if (sym) definedSymbols.add(sym);
      }
      pos = subEnd;
    } else if (wireType === 5) {
      pos += 4;
    } else if (wireType === 1) {
      pos += 8;
    } else {
      throw new Error(`Unhandled wire type ${wireType} in Document at ${pos}`);
    }
  }
  return { relativePath, occurrences, definedSymbols };
}

interface InspectionResult {
  indexPath: string;
  byteLength: number;
  documents: number;
  occurrences: number;
  symbols: number;
  externalSymbols: number;
  occurrencesByRoleDefinition: number;
  occurrencesByRoleReference: number;
  crossFileReferenceCount: number;
  crossFileReferenceSymbolsSample: string[];
  perDocument: Array<{
    relativePath: string;
    occurrences: number;
    symbols: number;
    crossFileReferences: number;
  }>;
}

export function inspectScipIndex(indexPath: string): InspectionResult {
  const raw = fs.readFileSync(indexPath);
  const buf = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  let pos = 0;
  const documents: DocumentView[] = [];
  let externalSymbols = 0;
  while (pos < buf.length) {
    const key = decodeVarint(buf, pos);
    pos = key.next;
    const fieldNumber = key.value >>> 3;
    const wireType = key.value & 0x7;
    if (wireType === 0) {
      const v = decodeVarint(buf, pos);
      pos = v.next;
    } else if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      pos = len.next;
      const subEnd = pos + len.value;
      if (fieldNumber === 2) {
        documents.push(parseDocument(buf, pos, subEnd));
      } else if (fieldNumber === 3) {
        externalSymbols += 1;
      }
      pos = subEnd;
    } else if (wireType === 5) {
      pos += 4;
    } else if (wireType === 1) {
      pos += 8;
    } else {
      throw new Error(`Unhandled wire type ${wireType} at top-level offset ${pos}`);
    }
  }

  const allDefinedSymbols = new Map<string, string>();
  for (const doc of documents) {
    for (const sym of doc.definedSymbols) {
      if (!allDefinedSymbols.has(sym)) allDefinedSymbols.set(sym, doc.relativePath);
    }
  }
  let occurrencesByRoleDefinition = 0;
  let occurrencesByRoleReference = 0;
  let totalOccurrences = 0;
  let totalSymbols = 0;
  let crossFileReferenceCount = 0;
  const crossFileReferenceSymbolsSample = new Set<string>();
  const perDocument: InspectionResult["perDocument"] = [];
  for (const doc of documents) {
    let docCrossFileRefs = 0;
    for (const occ of doc.occurrences) {
      totalOccurrences += 1;
      const isDefinition = (occ.roles & 1) === 1;
      if (isDefinition) occurrencesByRoleDefinition += 1;
      else occurrencesByRoleReference += 1;
      if (!isDefinition && occ.symbol) {
        const owner = allDefinedSymbols.get(occ.symbol);
        if (owner && owner !== doc.relativePath) {
          crossFileReferenceCount += 1;
          docCrossFileRefs += 1;
          if (crossFileReferenceSymbolsSample.size < 25) {
            crossFileReferenceSymbolsSample.add(occ.symbol);
          }
        }
      }
    }
    totalSymbols += doc.definedSymbols.size;
    perDocument.push({
      relativePath: doc.relativePath,
      occurrences: doc.occurrences.length,
      symbols: doc.definedSymbols.size,
      crossFileReferences: docCrossFileRefs,
    });
  }

  return {
    indexPath,
    byteLength: buf.byteLength,
    documents: documents.length,
    occurrences: totalOccurrences,
    symbols: totalSymbols,
    externalSymbols,
    occurrencesByRoleDefinition,
    occurrencesByRoleReference,
    crossFileReferenceCount,
    crossFileReferenceSymbolsSample: Array.from(crossFileReferenceSymbolsSample),
    perDocument,
  };
}

function main(): void {
  const indexPath = process.argv[2];
  if (!indexPath) {
    console.error("usage: tsx scripts/inspect-scip-index-v0.ts <path-to-index.scip>");
    process.exit(2);
  }
  const result = inspectScipIndex(indexPath);
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

// Bundled into another entry, require.main === module is true here too; run only when this file is the script.
if (require.main === module && /inspect-scip-index-v0\.(ts|js|cjs|mjs)$/.test(process.argv[1] ?? "")) main();
