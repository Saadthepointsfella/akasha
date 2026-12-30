import fs from "node:fs";
import path from "node:path";
import { walkRepoFiles } from "./repo-file-walk-v0";

// A Prisma schema is the set of .prisma files that form it, not one file named schema.prisma. Detection,
// DATA inventory, call-site dispatch and the evidence census all decide membership here, so they agree
// on which models exist. A .prisma file is part of a schema when it is:
//   - named schema.prisma (the single-file schema, or the main file of a multi-file one);
//   - inside a prisma/schema/ folder (Prisma's multi-file schema folder; every file there, at any depth);
//   - next to a schema.prisma and declares no datasource of its own (the schema.prisma folder holds the rest
//     of the schema). A sibling with its own datasource is a separate standalone schema, e.g. a dated snapshot.
// Any other .prisma file (an example or fixture schema elsewhere in the tree) is not read.

const SCHEMA_FILE = "schema.prisma";
const SCHEMA_FOLDER = /(^|\/)prisma\/schema\//;
const DATASOURCE = /^\s*datasource\s+[A-Za-z_]\w*\s*\{/m;

const dirOf = (rel: string): string => { const index = rel.lastIndexOf("/"); return index < 0 ? "" : rel.slice(0, index); };
const baseOf = (rel: string): string => rel.slice(rel.lastIndexOf("/") + 1);

export const isPrismaFile = (name: string): boolean => name.toLowerCase().endsWith(".prisma");

/** Path-only test for the files that alone prove a Prisma schema exists (schema.prisma, or a file in a prisma/schema/ folder). */
export function isPrismaSchemaAnchor(rel: string): boolean {
  return baseOf(rel) === SCHEMA_FILE || (SCHEMA_FOLDER.test(rel) && isPrismaFile(rel));
}

/** The folder a schema file belongs to: the prisma/schema folder for multi-file folders, else its own directory. */
export function prismaSchemaRoot(rel: string): string {
  const match = SCHEMA_FOLDER.exec(rel);
  return match ? rel.slice(0, match.index + match[0].length - 1) : dirOf(rel);
}

export function declaresDatasource(text: string): boolean {
  return DATASOURCE.test(text.replace(/\/\/.*$/gm, ""));
}

/** Repo-relative paths (forward slashes) of every .prisma file that is part of a Prisma schema, sorted. */
export function prismaSchemaFiles(relPaths: string[], read: (rel: string) => string): string[] {
  const prisma = relPaths.filter(isPrismaFile);
  const schemaDirs = new Set(prisma.filter((rel) => baseOf(rel) === SCHEMA_FILE).map(dirOf));
  return prisma
    .filter((rel) => isPrismaSchemaAnchor(rel) || (schemaDirs.has(dirOf(rel)) && !declaresDatasource(read(rel))))
    .sort();
}

export type PrismaSchemaFile = { rel: string; root: string; text: string };

/** Every Prisma schema file under repoRoot with its text, over the shared repo walk. */
export function readPrismaSchemaFiles(repoRoot: string): PrismaSchemaFile[] {
  const rels = walkRepoFiles(repoRoot, isPrismaFile).map((full) => path.relative(repoRoot, full).replace(/\\/g, "/"));
  const texts = new Map<string, string>();
  const read = (rel: string): string => {
    if (!texts.has(rel)) {
      let text = "";
      try { text = fs.readFileSync(path.join(repoRoot, rel), "utf8"); } catch { /* unreadable file: no models */ }
      texts.set(rel, text);
    }
    return texts.get(rel)!;
  };
  return prismaSchemaFiles(rels, read).map((rel) => ({ rel, root: prismaSchemaRoot(rel), text: read(rel) }));
}
