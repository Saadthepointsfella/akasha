#!/usr/bin/env node
/**
 * TypeScript Contract semantic evidence adapter.
 *
 * The TypeScript Language Service is the authority for references and
 * implementations. This program emits source spans only; the Python Contract
 * compiler independently builds the repository candidate universe and
 * reconciles these provider facts against it.
 */
import fs from "node:fs";
import path from "node:path";
import { loadPrograms, loadTypeScript, loadedFiles, ownerProgram, slash } from "./typescript_programs_v0.mjs";

function arg(name) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

const repo = path.resolve(arg("--repo") ?? ".");
const relative = slash(arg("--file") ?? "");
const methodName = arg("--name");
const containerName = arg("--container") ?? "";
if (!relative || !methodName) throw new Error("usage: --repo ROOT --file PATH --name NAME [--container NAME]");

const compiler = loadTypeScript(repo);
const ts = compiler.ts;
const programs = loadPrograms(ts, repo);
const file = path.resolve(repo, relative);
const owner = ownerProgram(programs, file);
if (!owner) throw new Error("TARGET_SOURCE_NOT_IN_PROGRAM:" + relative);
const source = owner.program.getSourceFile(file);

let target;
function visit(node, container) {
  let nextContainer = container;
  if ((ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)) && node.name) {
    nextContainer = node.name.text;
  }
  if (
    (ts.isMethodDeclaration(node) || ts.isMethodSignature(node) || ts.isFunctionDeclaration(node) ||
      (ts.isVariableDeclaration(node) && node.initializer &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)))) &&
    node.name && node.name.getText(source) === methodName &&
    (!containerName || nextContainer === containerName)
  ) {
    target = target ?? node.name;
  }
  ts.forEachChild(node, (child) => visit(child, nextContainer));
}
visit(source, "");
if (!target) throw new Error("TARGET_DECLARATION_NOT_FOUND:" + relative + ":" + containerName + "." + methodName);
const position = target.getStart(source);
const spans = [];
const textCache = new Map();
function semanticOwner(program, fileName, utf16Offset) {
  const sf = program.getSourceFile(path.resolve(fileName));
  if (!sf) return {};
  let found = sf;
  function descend(node) {
    if (node.getFullStart() <= utf16Offset && utf16Offset < node.getEnd()) {
      found = node;
      ts.forEachChild(node, descend);
    }
  }
  descend(sf);
  let cursor = found;
  while (cursor && !ts.isMethodDeclaration(cursor) && !ts.isMethodSignature(cursor) && !ts.isFunctionDeclaration(cursor)) cursor = cursor.parent;
  if (!cursor) return {};
  const owner = cursor.parent;
  const container = owner?.name && typeof owner.name.getText === "function" ? owner.name.getText(sf) : null;
  return { container, declarationKind: ts.SyntaxKind[cursor.kind] };
}
function normalizedCodepointOffset(fileName, utf16Offset) {
  let text = textCache.get(fileName);
  if (text === undefined) {
    text = fs.readFileSync(fileName, "utf8");
    textCache.set(fileName, text);
  }
  const normalized = text.slice(0, utf16Offset).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return [...normalized].length;
}
function push(program, kind, fileName, textSpan, extra = {}) {
  const absolute = path.resolve(fileName);
  const rel = slash(path.relative(repo, absolute));
  if (rel.startsWith("../")) return;
  spans.push({
    kind,
    path: rel,
    start: normalizedCodepointOffset(absolute, textSpan.start),
    end: normalizedCodepointOffset(absolute, textSpan.start + textSpan.length),
    coordinateKind: "NORMALIZED_TEXT_CODEPOINT",
    ...semanticOwner(program, absolute, textSpan.start),
    ...extra,
  });
}
for (const { service, program } of programs) {
  if (!program.getSourceFile(file)) continue;
  for (const group of service.findReferences(file, position) ?? []) {
    push(program, "DEFINITION", group.definition.fileName, group.definition.textSpan);
    for (const ref of group.references ?? []) push(program, ref.isDefinition ? "DEFINITION" : "REFERENCE", ref.fileName, ref.textSpan, { isWriteAccess: !!ref.isWriteAccess });
  }
  for (const impl of service.getImplementationAtPosition(file, position) ?? []) {
    push(program, "IMPLEMENTATION", impl.fileName, impl.textSpan);
  }
}
const unique = new Map();
for (const row of spans) unique.set([row.kind, row.path, row.start, row.end].join(":"), row);
const result = {
  schemaVersion: "akasha.typescript_contract_semantic_evidence.v0",
  provider: "typescript-language-service",
  compiler: { authority: compiler.authority, version: compiler.version, pinnedVersion: compiler.pinnedVersion },
  target: { path: relative, name: methodName, container: containerName, position },
  spans: [...unique.values()].sort((a, b) => a.path.localeCompare(b.path) || a.start - b.start || a.kind.localeCompare(b.kind)),
  loadedFiles: loadedFiles(repo, programs),
};
process.stdout.write(JSON.stringify(result));
