#!/usr/bin/env node
/** Native TypeScript Rename provider plus an independent syntax census. */
import fs from "node:fs";
import path from "node:path";
import { loadPrograms, loadTypeScript, loadedFiles, ownerProgram, repoFile, slash } from "./typescript_programs_v0.mjs";

function arg(name) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}
function fail(code, detail = "") {
  process.stdout.write(JSON.stringify({ schemaVersion: "akasha.typescript_rename_semantic_evidence.v0", status: "REFUSED", reason: code, detail }));
  process.exit(0);
}

const repo = path.resolve(arg("--repo") ?? ".");
const relative = slash(arg("--file") ?? "");
const oldName = arg("--old-name") ?? "";
const newName = arg("--new-name") ?? "";
const containerName = arg("--container") ?? "";
const lineHint = Number(arg("--line") ?? -1);
const characterHint = Number(arg("--character") ?? -1);
if (!relative || !oldName || !newName) fail("RENAME_TARGET_DESCRIPTOR_REQUIRED");

let compiler;
try { compiler = loadTypeScript(repo); } catch (error) { fail(error.code === "TYPESCRIPT_COMPILER_API_UNAVAILABLE" ? error.code : "TYPESCRIPT_NOT_REPO_PINNED", String(error)); }
const ts = compiler.ts;
const compilerEvidence = { authority: compiler.authority, version: compiler.version, pinnedVersion: compiler.pinnedVersion };
const programs = loadPrograms(ts, repo);
const targetFile = path.resolve(repo, relative);
const owner = ownerProgram(programs, targetFile);
if (!owner) fail("TARGET_SOURCE_NOT_IN_PROGRAM", relative);
const targetSource = owner.program.getSourceFile(targetFile);

function identifierAt(sf, offset) {
  let token;
  (function at(node) {
    if (node.getStart(sf) <= offset && offset < node.getEnd()) {
      if (ts.isIdentifier(node)) token = node;
      ts.forEachChild(node, at);
    }
  })(sf);
  return token;
}

// Read-only definition queries for the public F2 bridge. The caller is the
// server's independently-built candidate census, never an agent site list.
// Existing rename output below is byte-shape unchanged when this mode is absent.
if (arg("--definition-queries")) {
  const queries = JSON.parse(fs.readFileSync(arg("--definition-queries"), "utf8"));
  const results = queries.map(query => {
    const absolute = path.resolve(repo, query.path);
    const rel = slash(path.relative(repo, absolute));
    if (rel.startsWith("../") || path.isAbsolute(rel)) fail("QUERY_OUTSIDE_REPOSITORY");
    const queryOwner = ownerProgram(programs, absolute);
    if (!queryOwner) return { key: query.key, definitions: [] };
    const sf = queryOwner.program.getSourceFile(absolute), checker = queryOwner.checker;
    const token = identifierAt(sf, sf.getPositionOfLineAndCharacter(query.line, query.character));
    let symbol = token ? checker.getSymbolAtLocation(token) : undefined;
    if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const definitions = (symbol?.declarations ?? []).map(declaration => {
      const source = declaration.getSourceFile(), name = declaration.name ?? declaration;
      const start = source.getLineAndCharacterOfPosition(name.getStart(source));
      const end = source.getLineAndCharacterOfPosition(name.getEnd());
      return { path: slash(path.relative(repo, source.fileName)), range: { start, end } };
    });
    return { key: query.key, definitions };
  });
  process.stdout.write(JSON.stringify({ authority: `${compiler.authority}-TypeScript-TypeChecker`, version: ts.version, compiler: compilerEvidence, results }));
  process.exit(0);
}

function ownerName(node, sf) {
  let cursor = node.parent;
  while (cursor) {
    if ((ts.isClassDeclaration(cursor) || ts.isInterfaceDeclaration(cursor) || ts.isTypeLiteralNode(cursor)) && cursor.name) return cursor.name.getText(sf);
    cursor = cursor.parent;
  }
  return "";
}
function isDeclarationName(node) {
  return !!node.parent && node.parent.name === node && (
    ts.isFunctionDeclaration(node.parent) || ts.isClassDeclaration(node.parent) || ts.isInterfaceDeclaration(node.parent) ||
    ts.isTypeAliasDeclaration(node.parent) || ts.isMethodDeclaration(node.parent) || ts.isMethodSignature(node.parent) ||
    ts.isPropertyDeclaration(node.parent) || ts.isPropertySignature(node.parent) || ts.isVariableDeclaration(node.parent) ||
    ts.isParameter(node.parent) || ts.isImportSpecifier(node.parent) || ts.isExportSpecifier(node.parent)
  );
}
function declarationKind(node) { return node?.parent ? ts.SyntaxKind[node.parent.kind] : "Identifier"; }
function absoluteByteSpan(fileName, start, length) {
  const text = fs.readFileSync(fileName, "utf8");
  return { start: Buffer.byteLength(text.slice(0, start), "utf8"), end: Buffer.byteLength(text.slice(0, start + length), "utf8") };
}
function canonicalSymbol(checker, symbol) {
  if (!symbol) return symbol;
  return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

let oldTarget;
let newTarget;
function visitTarget(node) {
  if (ts.isIdentifier(node) && isDeclarationName(node)) {
    const owner = ownerName(node, targetSource);
    const location = targetSource.getLineAndCharacterOfPosition(node.getStart(targetSource));
    const matchesHint = (lineHint < 0 || lineHint === location.line) && (characterHint < 0 || characterHint === location.character);
    const matchesOwner = !containerName || owner === containerName;
    if (matchesOwner && matchesHint && node.text === oldName) oldTarget = oldTarget ?? node;
    if (matchesOwner && matchesHint && node.text === newName) newTarget = newTarget ?? node;
  }
  ts.forEachChild(node, visitTarget);
}
visitTarget(targetSource);
if (!oldTarget && !newTarget) fail("RENAME_ROOT_NOT_FOUND", `${relative}:${containerName}:${oldName}`);
const alreadyRenamed = !oldTarget && !!newTarget;
const targetNode = oldTarget ?? newTarget;
if (!canonicalSymbol(owner.checker, owner.checker.getSymbolAtLocation(targetNode))) fail("RENAME_ROOT_SYMBOL_UNRESOLVED", `${relative}:${oldName}`);
const targetPosition = targetNode.getStart(targetSource);

let providerLocationCount = 0;
const occurrences = new Map();
for (const { service, program, checker } of programs) {
  const here = program.getSourceFile(targetFile);
  const targetSymbol = here && canonicalSymbol(checker, checker.getSymbolAtLocation(identifierAt(here, targetPosition)));
  const renameLocations = [];
  if (here && !alreadyRenamed) {
    const seeds = new Map([[`${targetFile}:${targetPosition}`, { fileName: targetFile, position: targetPosition }]]);
    for (const impl of service.getImplementationAtPosition(targetFile, targetPosition) ?? []) {
      seeds.set(`${path.resolve(impl.fileName)}:${impl.textSpan.start}`, { fileName: path.resolve(impl.fileName), position: impl.textSpan.start });
    }
    // Implementations/overrides are semantic family members. Ask the native
    // rename provider at each declaration; never infer their text coordinates.
    for (const seed of seeds.values()) {
      for (const location of service.findRenameLocations(seed.fileName, seed.position, false, false, false) ?? []) renameLocations.push(location);
    }
  }
  providerLocationCount += renameLocations.length;
  const providerRows = new Map();
  for (const row of renameLocations) {
    const rel = repoFile(repo, row.fileName);
    if (!rel) continue;
    const span = absoluteByteSpan(path.resolve(row.fileName), row.textSpan.start, row.textSpan.length);
    providerRows.set(`${rel}:${span.start}:${span.end}`, row);
  }
  for (const sf of program.getSourceFiles()) {
    const rel = repoFile(repo, sf.fileName);
    if (!rel) continue;
    const abs = path.resolve(sf.fileName);
    function visit(node) {
      let spelling = null;
      let dynamic = false;
      if (ts.isIdentifier(node) && (node.text === oldName || node.text === newName)) spelling = node.text;
      if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === oldName) {
        spelling = node.text;
        dynamic = true;
      }
      if (spelling !== null) {
        const span = absoluteByteSpan(abs, dynamic ? node.getStart(sf) + 1 : node.getStart(sf), spelling.length);
        const key = `${rel}:${span.start}:${span.end}`;
        const symbol = ts.isIdentifier(node) ? canonicalSymbol(checker, checker.getSymbolAtLocation(node)) : undefined;
        const location = providerRows.get(key);
        const seen = occurrences.get(key);
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        occurrences.set(key, {
          path: rel,
          start: span.start,
          end: span.end,
          spelling,
          syntaxKind: ts.SyntaxKind[node.kind],
          declarationKind: isDeclarationName(node) ? declarationKind(node) : null,
          container: ownerName(node, sf) || null,
          line: line.line,
          character: line.character,
          providerMember: !!location && (seen?.providerMember ?? true),
          sameSymbol: (!!symbol && symbol === targetSymbol) || !!seen?.sameSymbol || (!!seen?.providerMember && !location),
          dynamic,
          isDefinition: isDeclarationName(node),
          prefixText: seen?.prefixText || location?.prefixText || "",
          suffixText: seen?.suffixText || location?.suffixText || "",
        });
      }
      ts.forEachChild(node, visit);
    }
    visit(sf);
  }
}

const result = {
  schemaVersion: "akasha.typescript_rename_semantic_evidence.v0",
  status: "OK",
  provider: `${compiler.authority}-typescript-language-service.findRenameLocations`,
  compiler: compilerEvidence,
  censusBuilder: "typescript-ast-identifier-and-string-census",
  target: {
    path: relative,
    oldName,
    newName,
    container: containerName || null,
    declarationKind: declarationKind(targetNode),
    position: targetPosition,
    alreadyRenamed,
  },
  providerLocationCount,
  loadedFiles: loadedFiles(repo, programs),
  census: [...occurrences.values()].sort((a, b) => a.path.localeCompare(b.path) || a.start - b.start || a.end - b.end),
};
process.stdout.write(JSON.stringify(result));
