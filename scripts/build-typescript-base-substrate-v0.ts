// TypeScript Base Substrate Builder v0 — Pass 4.
//
// Builds the missing TypeScript SYNTACTIC base tier with ts-morph, mirroring the Rust lexical and
// Python AST base tiers. Emits OBSERVATION ONLY into language-substrate/typescript/base/v1:
//
//   syntax: { observed: true, source: "ts_morph", file, range, kind, observedName, evidenceRefs }
//
// HARD CONSTRAINTS: no network, no dependency install, no Docker, no semantic resolution, no
// guessing. Unresolved residue is preserved as observation only. canPresentAsCompleteGraph false.
//
// This is the "existence" layer. scip_typescript remains the semantic-proof overlay; merged/v1
// (built separately) overlays SCIP proof onto these surviving syntax rows — precedence-only,
// never survival. No tree-sitter.

import fs from "node:fs";
import path from "node:path";
import { Project, SyntaxKind, Node, type SourceFile } from "ts-morph";
import { createAtomicNdjsonSink, type AtomicNdjsonSink } from "./lib/ndjson-stream-writer-v0";
import { lineLocator } from "./lib/line-locator-v1";

type Json = Record<string, any>;

const ROOT = process.cwd();
const CAVEATS = [
  "Language substrate is static evidence only. It is not runtime lineage, safe-edit proof, or a complete dependency graph.",
  "TypeScript base substrate is ts-morph syntactic observation only.",
  "No semantic resolution is performed in the base tier; unresolved residue is observation, not absence.",
  "Not runtime proof. Not safe-edit proof. Not a complete dependency graph.",
  "Unknown means not determined from available accepted artifacts.",
];

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", "out", "coverage", ".turbo", ".cache", "vendor"]);
const SRC_RE = /\.(c|m)?[jt]sx?$/;
const DECL_RE = /\.d\.ts$/;

interface Args { repo: string; out: string; }
function parseArgs(): Args {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const out: Args = { repo: "", out: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--repo") out.repo = argv[++i] || "";
    else if (a === "--out") out.out = argv[++i] || "";
  }
  if (!out.repo) throw new Error("Missing --repo");
  if (!out.out) throw new Error("Missing --out");
  out.repo = path.isAbsolute(out.repo) ? out.repo : path.join(ROOT, out.repo);
  out.out = path.isAbsolute(out.out) ? out.out : path.join(ROOT, out.out);
  return out;
}

function toRepoPath(p: string): string { return path.relative(ROOT, p).replace(/\\/g, "/"); }
function writeJsonAtomic(fp: string, v: unknown): void {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = `${fp}.tmp`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, "w");
    fs.writeSync(fd, `${JSON.stringify(v, null, 2)}\n`, undefined, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, fp);
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* best-effort */ } }
    try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort */ }
    throw err;
  }
}
function stableId(prefix: string, value: string): string { return `${prefix}:${value.replace(/[^A-Za-z0-9_.:/-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 220)}`; }

type BuildStage = "discover" | "open_outputs" | "parse_batch" | "publish_rows" | "publish_provenance" | "publish_summary";
const failureContext: { stage: BuildStage; batchIndex: number | null; filesDone: number; totalFiles: number } = {
  stage: "discover", batchIndex: null, filesDone: 0, totalFiles: 0,
};

function memoryHint(): { rssMb: number; heapUsedMb: number; heapTotalMb: number; externalMb: number } {
  const m = process.memoryUsage();
  const mb = (n: number) => Math.round(n / 1024 / 1024);
  return { rssMb: mb(m.rss), heapUsedMb: mb(m.heapUsed), heapTotalMb: mb(m.heapTotal), externalMb: mb(m.external) };
}
let peakBatchMemory = { rssMb: 0, heapUsedMb: 0, heapTotalMb: 0, externalMb: 0 };
function observeMemory(): ReturnType<typeof memoryHint> {
  const current = memoryHint();
  for (const key of Object.keys(peakBatchMemory) as Array<keyof typeof peakBatchMemory>) {
    peakBatchMemory[key] = Math.max(peakBatchMemory[key], current[key]);
  }
  return current;
}

function sortEntryRows(rows: Json[]): void {
  const key = (r: Json) => `${r.path}\u0000${String(r.line).padStart(8, "0")}\u0000${r.evidenceKind}\u0000${JSON.stringify(r.functionRange ?? r.referenceRange ?? r.target ?? "")}\u0000${r.argumentIndex ?? ""}`;
  rows.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

// Declared entries named by a package.json: `bin` targets and source files a `scripts` command runs.
// A target that is not an indexed source file (dist/, a CLI name like `next dev`) is not an entry here.
// The package a bare import specifier names (`@scope/name/sub` -> `@scope/name`, `lodash/fp` -> `lodash`); null for
// relative paths, node: builtins and path aliases (`@/x`, `~/x`, `#x`).
function packageOfSpecifier(spec: string): string | null {
  if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:") || /^[~#]/.test(spec)) return null;
  if (spec.startsWith("@")) return /^(@[^/]+\/[^/]+)/.exec(spec)?.[1] ?? null;
  return spec.split("/")[0] || null;
}

// Every package.json under the source tree: the workspace's own package names, and which packages each one lists.
function loadManifests(repoRoot: string, sourceRelPaths: Set<string>): { workspace: Set<string>; listed(rel: string, pkg: string): boolean } {
  const dirs = new Set<string>();
  for (const rel of sourceRelPaths) { let d = path.posix.dirname(rel); while (!dirs.has(d)) { dirs.add(d); if (d === "." || d === "") break; d = path.posix.dirname(d); } }
  const workspace = new Set<string>(); const deps = new Map<string, Set<string>>();
  for (const dir of dirs) {
    const abs = path.join(repoRoot, dir === "." ? "package.json" : `${dir}/package.json`);
    if (!fs.existsSync(abs)) continue;
    let pkg: any; try { pkg = JSON.parse(fs.readFileSync(abs, "utf8")); } catch { continue; }
    if (typeof pkg?.name === "string") workspace.add(pkg.name);
    const listed = new Set<string>();
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) for (const name of Object.keys(pkg?.[field] ?? {})) listed.add(name);
    deps.set(dir, listed);
  }
  return {
    workspace,
    listed(rel: string, name: string): boolean {
      for (let d = path.posix.dirname(rel); ; d = path.posix.dirname(d)) { if (deps.get(d)?.has(name)) return true; if (d === "." || d === "") return false; }
    },
  };
}

const SCRIPT_RUNNERS = new Set(["node", "tsx", "ts-node", "ts-node-esm", "bun", "deno", "esno", "esrun", "vite-node", "babel-node", "nodemon", "jiti"]);
function manifestEntryEvidence(repoRoot: string, sourceRelPaths: Set<string>): Json[] {
  const dirs = new Set<string>();
  for (const rel of sourceRelPaths) {
    let d = path.posix.dirname(rel);
    while (!dirs.has(d)) { dirs.add(d); if (d === "." || d === "") break; d = path.posix.dirname(d); }
  }
  const rows: Json[] = [];
  for (const dir of Array.from(dirs).sort()) {
    const manifest = dir === "." ? "package.json" : `${dir}/package.json`;
    const abs = path.join(repoRoot, manifest);
    if (!fs.existsSync(abs)) continue;
    let pkg: any;
    try { pkg = JSON.parse(fs.readFileSync(abs, "utf8")); } catch { continue; }
    const targets: Array<{ reason: string; key: string; command: string; file: string }> = [];
    const consider = (reason: string, key: string, command: string, candidates: string[]) => {
      for (const c of candidates) {
        const rel = path.posix.normalize(dir === "." ? c : `${dir}/${c}`).replace(/^\.\//, "");
        if (sourceRelPaths.has(rel)) targets.push({ reason, key, command, file: rel });
      }
    };
    const bin = typeof pkg?.bin === "string" ? { [String(pkg.name || "bin")]: pkg.bin } : (pkg?.bin && typeof pkg.bin === "object" ? pkg.bin : {});
    for (const name of Object.keys(bin).sort()) if (typeof bin[name] === "string") consider("package_bin", `bin.${name}`, bin[name], [bin[name]]);
    const scripts = pkg?.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
    for (const name of Object.keys(scripts).sort()) {
      const command = String(scripts[name] ?? "");
      // Only the file a runner executes (`tsx src/cli.ts`, `node ./bin/x.js`); a config file handed to a tool
      // (`rollup -c rollup.config.mjs`, `vite --config v.ts`) is read by that tool, not run as a program.
      const tokens = command.split(/[\s;&|()]+/).map((t) => t.replace(/^['"]|['"]$/g, "")).filter(Boolean);
      const files: string[] = [];
      tokens.forEach((t, i) => {
        if (!SCRIPT_RUNNERS.has(t.replace(/^.*[\\/]/, ""))) return;
        let j = i + 1;
        while (j < tokens.length && (tokens[j]!.startsWith("-") || ["watch", "run"].includes(tokens[j]!))) j += 1;
        if (j < tokens.length && /\.(?:[cm]?[jt]sx?)$/.test(tokens[j]!)) files.push(tokens[j]!);
      });
      consider("package_script", `scripts.${name}`, command, files);
    }
    const seen = new Set<string>();
    for (const t of targets) {
      const id = `${t.key}|${t.file}`; if (seen.has(id)) continue; seen.add(id);
      rows.push({ schemaVersion: "akasha.language_entry_evidence.v1", language: "typescript", path: t.file, line: 1, testFile: false,
        evidenceKind: "manifest", reason: t.reason, manifest, manifestKey: t.key, command: t.command.slice(0, 200) });
    }
  }
  return rows;
}

function listSourceFiles(repoRoot: string): string[] {
  const files: string[] = [];
  function walk(dir: string): void {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith(".") && e.name !== ".") { if (SKIP_DIRS.has(e.name)) continue; }
      if (SKIP_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && SRC_RE.test(e.name) && !DECL_RE.test(e.name)) files.push(full);
    }
  }
  if (fs.existsSync(repoRoot)) walk(repoRoot);
  return files.sort();
}

// Map ts-morph declaration kinds to the coarse scip_typescript vocabulary so merged-tier anchor
// matching aligns (function | class_or_member | local). This is a NAMING normalization for
// matching only; it adds no semantic claim.
function contractKind(node: Node): string {
  if (Node.isArrowFunction(node)) return "arrow_function";
  if (Node.isFunctionDeclaration(node) || Node.isFunctionExpression(node)) return "function";
  if (Node.isConstructorDeclaration(node)) return "constructor";
  if (Node.isGetAccessorDeclaration(node)) return "getter";
  if (Node.isSetAccessorDeclaration(node)) return "setter";
  if (Node.isMethodDeclaration(node) || Node.isMethodSignature(node)) return "method";
  if (Node.isClassDeclaration(node)) return "class";
  if (Node.isInterfaceDeclaration(node)) return "interface";
  if (Node.isEnumDeclaration(node)) return "enum";
  if (Node.isTypeAliasDeclaration(node)) return "type_alias";
  if (Node.isPropertyDeclaration(node)) return "property";
  return "local";
}

function nativeKind(node: Node): string {
  return SyntaxKind[node.getKind()] || "unknown";
}

// One locator per file: ts-morph's getLineAndColumnAtPos rescans the text from offset 0 on every call, which made
// each file cost rows x size (paperclip's large files alone took minutes). Same numbers, O(log n) per lookup.
const locators = new WeakMap<SourceFile, ReturnType<typeof lineLocator>>();
function loc(sf: SourceFile, start: number, end: number): { startLine: number; startColumn: number; endLine: number; endColumn: number } {
  let at = locators.get(sf);
  if (!at) { at = lineLocator(sf.getFullText()); locators.set(sf, at); }
  const s = at(start);
  const e = at(end);
  return { startLine: s.line, startColumn: s.column, endLine: e.line, endColumn: e.column };
}

function main(): void {
  const args = parseArgs();
  if (!fs.existsSync(args.repo)) throw new Error(`TypeScript repo path not found: ${args.repo}`);
  const sourceFilePaths = listSourceFiles(args.repo);
  failureContext.totalFiles = sourceFilePaths.length;
  const configuredBatchSize = Number(process.env.AKASHA_TYPESCRIPT_BASE_BATCH_FILES);
  const batchSize = Number.isFinite(configuredBatchSize) && configuredBatchSize > 0 ? Math.floor(configuredBatchSize) : 25;
  const batchCount = Math.ceil(sourceFilePaths.length / batchSize);
  const counts = { files: 0, imports: 0, symbols: 0, relationships: 0, references: 0, calls: 0, assignments: 0, unknowns: 0 };
  const resolutionCounts = { resolved: 0, unresolved: 0, ambiguous: 0, external: 0, unknown: 0 };
  failureContext.stage = "open_outputs";
  const sinks: Record<string, AtomicNdjsonSink> = {
    files: createAtomicNdjsonSink(path.join(args.out, "language_files.ndjson")),
    symbols: createAtomicNdjsonSink(path.join(args.out, "language_symbols.ndjson")),
    relationships: createAtomicNdjsonSink(path.join(args.out, "language_relationships.ndjson")),
    references: createAtomicNdjsonSink(path.join(args.out, "language_references.ndjson")),
    calls: createAtomicNdjsonSink(path.join(args.out, "language_calls.ndjson")),
    imports: createAtomicNdjsonSink(path.join(args.out, "language_imports.ndjson")),
    assignments: createAtomicNdjsonSink(path.join(args.out, "language_assignments.ndjson")),
    unknowns: createAtomicNdjsonSink(path.join(args.out, "language_unknowns.ndjson")),
    entries: createAtomicNdjsonSink(path.join(args.out, "language_entry_evidence.ndjson")),
  };
  const sourceRelPaths = new Set(sourceFilePaths.map((full) => path.relative(args.repo, full).replace(/\\/g, "/")));
  const manifests = loadManifests(args.repo, sourceRelPaths);

  try {
    for (let batchStart = 0; batchStart < sourceFilePaths.length; batchStart += batchSize) {
      const batchIndex = Math.floor(batchStart / batchSize);
      const batchFiles = sourceFilePaths.slice(batchStart, batchStart + batchSize);
      failureContext.stage = "parse_batch";
      failureContext.batchIndex = batchIndex;
      const project = new Project({
        useInMemoryFileSystem: false,
        skipAddingFilesFromTsConfig: true,
        skipFileDependencyResolution: true,
        skipLoadingLibFiles: true, // no network/lib resolution; pure syntactic parse
        compilerOptions: { allowJs: true, noLib: true, noResolve: true },
      });
      // Bounded to one batch. These rows are sorted and flushed before the Project is released.
      const fileRows: Json[] = [];
      const symbolRows: Json[] = [];
      const importRows: Json[] = [];
      const referenceRows: Json[] = [];
      const callRows: Json[] = [];
      const unknownRows: Json[] = [];
      const entryRows: Json[] = [];

      for (const full of batchFiles) {
    const rel = path.relative(args.repo, full).replace(/\\/g, "/");
    const fileId = stableId("ts-base-file", rel);
    let sf: SourceFile;
    try {
      sf = project.addSourceFileAtPath(full);
    } catch (err) {
      fileRows.push({ schemaVersion: "akasha.language_file.v0", fileId, path: rel, language: rel.endsWith("x") || /\.[jt]sx$/.test(rel) ? "typescriptreact" : "typescript", parserKind: "ts_morph", parseStatus: "failed", sourceKind: "source", provenance: { adapterId: "typescript-ts-morph-base-v0", sourceArtifact: rel, caveat: CAVEATS[1] } });
      unknownRows.push({ schemaVersion: "akasha.language_unknown.v0", unknownId: stableId("ts-base-unknown", `${rel}:parse_failed`), fileId, path: rel, unknownKind: "parse_failed", reason: `ts-morph could not parse ${rel}`, provenance: { adapterId: "typescript-ts-morph-base-v0", sourceArtifact: rel } });
      continue;
    }
    const language = /\.[jt]sx$/.test(rel) ? "typescriptreact" : /\.[cm]?js$/.test(rel) ? "javascript" : "typescript";
    const testFile = rel.includes("/test") || rel.includes(".test.") || rel.includes(".spec.");
    fileRows.push({ schemaVersion: "akasha.language_file.v0", fileId, path: rel, language, parserKind: "ts_morph", parseStatus: "parsed", sourceKind: testFile ? "test" : "source", provenance: { adapterId: "typescript-ts-morph-base-v0", sourceArtifact: rel, caveat: CAVEATS[1] } });
    // The symbol id each emitted node (and a named binding's function value) received, for entry evidence.
    const symbolIdByNode = new Map<Node, string>();

    // Callable Shape Expansion v0: when a named BINDING (variable / class field / object property) holds
    // a function-like VALUE, the symbol kind must reflect the VALUE, not the binding node. `kindNode`
    // lets callers pass the initializer (arrow / function-expression) so `const X = () => {}` is emitted
    // as a callable `function` symbol (name X, body range of the whole binding) instead of `local`.
    //
    // Caller Gap Symbol Extraction v0: `opts.callableEvidence` records WHICH source shape proved the
    // symbol is callable (no evidence, no callable claim). `opts.anonymous` marks a source-backed
    // anonymous function-like container (a callback / IIFE / JSX handler with no binding name); its
    // identity is a synthesized `<anonymous>` plus the enclosing call context — NOT a fabricated name,
    // and these rows are consumed ONLY as caller-containment fallback by the CALLS builder (they are
    // skipped by the merge body-range layer, so the shared consumer `language_symbols.ndjson` and the
    // DATA-ray function-grain join stay byte-identical).
    const emitSymbol = (
      node: Node,
      name: string,
      exported: boolean,
      kindNode?: Node,
      opts?: { anonymous?: boolean; callableShape?: string; callableEvidence?: string; anonymousContext?: string },
    ): void => {
      if (!name) return;
      const range = loc(sf, node.getStart(), node.getEnd());
      const callableShape = opts?.callableShape ?? (kindNode && kindNode !== node ? "function_valued_binding" : undefined);
      const symbolId = stableId("ts-base-symbol", `${rel}:${nativeKind(node)}:${name}:${range.startLine}:${range.startColumn}`);
      symbolIdByNode.set(node, symbolId);
      if (kindNode) symbolIdByNode.set(kindNode, symbolId);
      symbolRows.push({
        schemaVersion: "akasha.language_symbol.v0",
        symbolId,
        fileId,
        path: rel,
        symbolName: name,
        symbolKind: contractKind(kindNode ?? node),
        tsMorphKind: nativeKind(node),
        ...(opts?.callableEvidence ? { callableScope: true } : {}),
        ...(callableShape ? { callableShape } : {}),
        ...(opts?.callableEvidence ? { callableEvidence: opts.callableEvidence } : {}),
        ...(opts?.anonymous ? { anonymous: true } : {}),
        ...(opts?.anonymous ? { syntheticIdentity: true } : {}),
        ...(opts?.anonymousContext ? { anonymousContext: opts.anonymousContext } : {}),
        exported,
        visibility: "unknown",
        sourceLocation: range,
        provenance: { adapterId: "typescript-ts-morph-base-v0", sourceArtifact: rel, caveat: "ts-morph syntactic symbol observation only; no semantic resolution." },
      });
    };

    // Functions
    for (const fn of sf.getDescendantsOfKind(SyntaxKind.FunctionDeclaration)) { const n = fn.getName(); if (n) emitSymbol(fn, n, fn.isExported(), undefined, { callableEvidence: "source_function_declaration" }); }
    // Classes + members. Class expressions (`register(class extends Base { run() {} })`) have the
    // same method/constructor callable scopes as declarations even when the class itself is anonymous.
    // Emit their real named members; never fabricate a class name.
    const emitClassMembers = (cls: import("ts-morph").ClassDeclaration | import("ts-morph").ClassExpression, declaration: boolean): void => {
      const cn = cls.getName();
      if (cn) emitSymbol(cls, cn, declaration && Node.isClassDeclaration(cls) ? cls.isExported() : false);
      for (const ctor of cls.getConstructors()) emitSymbol(ctor, "constructor", false, undefined, { callableEvidence: "source_class_constructor" });
      for (const m of cls.getMethods()) emitSymbol(m, m.getName(), false, undefined, { callableEvidence: "source_class_method" });
      for (const g of cls.getGetAccessors()) emitSymbol(g, g.getName(), false, undefined, { callableEvidence: "source_class_method" });
      for (const s of cls.getSetAccessors()) emitSymbol(s, s.getName(), false, undefined, { callableEvidence: "source_class_method" });
      for (const p of cls.getProperties()) {
        const pi = p.getInitializer();
        const fnInit = pi && (Node.isArrowFunction(pi) || Node.isFunctionExpression(pi)) ? pi : undefined;
        emitSymbol(p, p.getName(), false, fnInit, fnInit ? { callableEvidence: "source_class_property_arrow" } : undefined);
      }
    };
    for (const cls of sf.getDescendantsOfKind(SyntaxKind.ClassDeclaration)) emitClassMembers(cls, true);
    for (const cls of sf.getDescendantsOfKind(SyntaxKind.ClassExpression)) emitClassMembers(cls, false);
    for (const iface of sf.getInterfaces()) { emitSymbol(iface, iface.getName(), iface.isExported()); }
    for (const ta of sf.getTypeAliases()) { emitSymbol(ta, ta.getName(), ta.isExported()); }
    for (const en of sf.getEnums()) { emitSymbol(en, en.getName(), en.isExported()); }
    // Arrow/function-expression variables (route handlers, server actions, components). Pass the
    // initializer as kindNode so the symbol is classified as a callable `function` (not `local`).
    for (const vd of sf.getVariableDeclarations()) {
      const init = vd.getInitializer();
      if (init && (Node.isArrowFunction(init) || Node.isFunctionExpression(init))) {
        emitSymbol(vd, vd.getName(), vd.isExported(), init, { callableEvidence: Node.isArrowFunction(init) ? "source_arrow_initializer" : "source_function_initializer" });
      }
    }
    // Object-literal property functions with STABLE LITERAL keys: `{ loader: () => {}, handler() {} }`.
    // Promote only directly function-valued properties / method syntax; never computed keys, never
    // non-function values. Name is the stable property key; range is the whole property/method.
    for (const obj of sf.getDescendantsOfKind(SyntaxKind.ObjectLiteralExpression)) {
      for (const prop of obj.getProperties()) {
        if (Node.isMethodDeclaration(prop)) { // `{ handler() {} }`  (method syntax)
          const nameNode = prop.getNameNode();
          if (nameNode && (Node.isIdentifier(nameNode) || Node.isStringLiteral(nameNode))) {
            const n = Node.isStringLiteral(nameNode) ? nameNode.getLiteralValue() : prop.getName();
            if (n) emitSymbol(prop, n, false, prop, { callableEvidence: "source_object_method" });
          }
        } else if (Node.isPropertyAssignment(prop)) { // `{ loader: () => {} }`
          const init = prop.getInitializer();
          const nameNode = prop.getNameNode();
          const stableKey = nameNode && (Node.isIdentifier(nameNode) || Node.isStringLiteral(nameNode));
          if (init && stableKey && (Node.isArrowFunction(init) || Node.isFunctionExpression(init))) {
            const n = Node.isStringLiteral(nameNode) ? nameNode.getLiteralValue() : prop.getName();
            if (n) emitSymbol(prop, n, false, init, { callableEvidence: "source_object_method" });
          }
        }
      }
    }

    // Caller Gap Symbol Extraction v0 — ANONYMOUS callable containers.
    // scip-typescript and the named loops above only record NAMED callables, so a call inside a
    // callback with no binding name (test closures `it("x", () => {…})`, builder callbacks
    // `.mutation(async ({ctx}) => {…})`, `forwardRef((p,ref)=>{…})`, `.map(x => f(x))`, JSX handlers,
    // IIFEs) has no enclosing callable container and abstains as caller_context_gap. Each such
    // arrow/function-expression IS a real, source-backed, brace/expression-delimited callable scope.
    // We emit it as an anonymous callable container with the EXACT AST node body range. Identity is a
    // synthesized `<anonymous>` + the enclosing call context (e.g. `it`, `mutation`); never a fabricated
    // real name, never a non-function value. We SKIP nodes that are the initializer of a named binding
    // (those are emitted as NAMED above / are honest residual if nested) to avoid double-emit, and we
    // never expand past the node's own `getStart()..getEnd()` span (no sibling/parent bleed).
    const isNamedBindingInitializer = (n: Node): boolean => {
      const p = n.getParent();
      if (!p) return false;
      if (Node.isVariableDeclaration(p) && p.getInitializer() === n) return true;
      if (Node.isPropertyAssignment(p) && p.getInitializer() === n) return true;
      if (Node.isPropertyDeclaration(p) && p.getInitializer() === n) return true;
      return false;
    };
    const enclosingCallContext = (n: Node): { isCallArg: boolean; calleeText: string } => {
      const p = n.getParent();
      if (p && (Node.isCallExpression(p) || Node.isNewExpression(p)) && p.getExpression() !== n) {
        // Clean trailing-identifier extraction (NOT raw getText, which can pull in leading JSDoc / the
        // call's own arguments). For `app.post(...)` -> `post`; for `useMemo(...)` -> `useMemo`; for
        // `new Hono<…>()` -> `new Hono`. Purely a human-readable label for the anonymous caller.
        let label = "";
        try {
          const e = p.getExpression();
          if (Node.isPropertyAccessExpression(e)) label = e.getName();
          else if (Node.isIdentifier(e)) label = e.getText();
          else if (Node.isNewExpression(p)) label = `new ${(e.getText().split(/[<(\s]/)[0] || "").slice(0, 30)}`;
          else label = (e.getText().match(/[A-Za-z0-9_$.]+/)?.[0] || "").split(".").pop() || "";
        } catch { /* getText can throw on synthetic nodes */ }
        return { isCallArg: true, calleeText: label.replace(/\s+/g, " ").trim().slice(0, 40) };
      }
      return { isCallArg: false, calleeText: "" };
    };
    const enclosingStableName = (n: Node): string => {
      let p = n.getParent();
      while (p) {
        if (Node.isFunctionDeclaration(p) || Node.isFunctionExpression(p)) {
          const name = p.getName(); if (name) return name;
        }
        if (Node.isMethodDeclaration(p) || Node.isGetAccessorDeclaration(p) || Node.isSetAccessorDeclaration(p)) return p.getName();
        if (Node.isConstructorDeclaration(p)) return "constructor";
        if (Node.isVariableDeclaration(p)) return p.getName();
        if (Node.isPropertyDeclaration(p) || Node.isPropertyAssignment(p)) return p.getName();
        p = p.getParent();
      }
      return "module";
    };
    for (const kind of [SyntaxKind.ArrowFunction, SyntaxKind.FunctionExpression] as const) {
      for (const fnLike of sf.getDescendantsOfKind(kind)) {
        if (isNamedBindingInitializer(fnLike)) continue; // emitted as a NAMED callable (or honest residual)
        if (Node.isFunctionExpression(fnLike)) {
          const internalName = fnLike.getName();
          if (internalName) {
            emitSymbol(fnLike, internalName, false, undefined, { callableEvidence: "source_named_function_expression" });
            continue;
          }
        }
        const ctx = enclosingCallContext(fnLike);
        const anonRange = loc(sf, fnLike.getStart(), fnLike.getEnd());
        const enclosing = enclosingStableName(fnLike).replace(/[^A-Za-z0-9_.:$-]+/g, "-").slice(0, 60) || "module";
        emitSymbol(fnLike, `<anonymous:${enclosing}@${anonRange.startLine}:${anonRange.startColumn}>`, false, undefined, {
          anonymous: true,
          callableShape: ctx.isCallArg ? "anonymous_callback" : "anonymous_function",
          callableEvidence: "source_anonymous_callback",
          anonymousContext: ctx.calleeText || undefined,
        });
      }
    }

    // Entry evidence (journeys): a function value handed to a call as a direct argument, and a decorated
    // declaration. Only the syntax is recorded here; whether the receiving call or decorator resolves to a
    // symbol outside the repo is decided against SCIP references in the calls postpass. Never a claim alone.
    const nameToken = (expr: Node): Node => {
      if (Node.isPropertyAccessExpression(expr)) return expr.getNameNode();
      if (Node.isCallExpression(expr)) return nameToken(expr.getExpression());
      return expr;
    };
    const rootIdentifier = (expr: Node): string => {
      let e: Node = expr;
      for (;;) {
        if (Node.isPropertyAccessExpression(e) || Node.isCallExpression(e) || Node.isElementAccessExpression(e)) e = e.getExpression();
        else if (Node.isNonNullExpression(e) || Node.isParenthesizedExpression(e)) e = e.getExpression();
        else break;
      }
      return Node.isIdentifier(e) ? e.getText() : "";
    };
    const evidenceBase = { schemaVersion: "akasha.language_entry_evidence.v1", language: "typescript", path: rel, testFile };
    // Import bindings from bare package specifiers (value imports only), for the by-import tier: a function handed
    // directly to such a binding (`forwardRef(fn)`, `ns.register(fn)`), never through a chain (`app.get(fn)`).
    const importBindings = new Map<string, { pkg: string; namespace: boolean }>();
    for (const imp of sf.getImportDeclarations()) {
      if (imp.isTypeOnly()) continue;
      const pkg = packageOfSpecifier(imp.getModuleSpecifierValue());
      if (!pkg) continue;
      const def = imp.getDefaultImport(); if (def) importBindings.set(def.getText(), { pkg, namespace: true });
      const ns = imp.getNamespaceImport(); if (ns) importBindings.set(ns.getText(), { pkg, namespace: true });
      for (const named of imp.getNamedImports()) if (!named.isTypeOnly()) importBindings.set((named.getAliasNode() ?? named.getNameNode()).getText(), { pkg, namespace: false });
    }
    const importOf = (expr: Node): Json => {
      let binding: { pkg: string; namespace: boolean } | undefined;
      if (Node.isIdentifier(expr)) binding = importBindings.get(expr.getText());
      else if (Node.isPropertyAccessExpression(expr) && Node.isIdentifier(expr.getExpression())) { const b = importBindings.get(expr.getExpression().getText()); if (b?.namespace) binding = b; }
      if (!binding) return {};
      return { importedPackage: binding.pkg, importListed: manifests.listed(rel, binding.pkg), importWorkspace: manifests.workspace.has(binding.pkg) };
    };
    // The call's result is bound straight to a name the repo keeps (`const X = forwardRef(fn)`, `export default
    // memo(fn)`, `x = lazy(fn)`): the package hands back a value the repo uses, so the function is not a way in.
    // Only a direct callee (a name or a dotted path of names) counts; a builder chain (`p.input(z).query(fn)`) does not.
    const resultBound = (call: Node, calleeExpr: Node): boolean => {
      let e: Node = calleeExpr;
      while (Node.isPropertyAccessExpression(e) || Node.isNonNullExpression(e)) e = e.getExpression();
      if (!Node.isIdentifier(e) && e.getKind() !== SyntaxKind.ThisKeyword) return false;
      let child: Node = call; let p = call.getParent();
      while (p && (Node.isParenthesizedExpression(p) || Node.isAsExpression(p) || Node.isSatisfiesExpression(p) || Node.isNonNullExpression(p) || Node.isAwaitExpression(p) || Node.isTypeAssertion(p))) { child = p; p = p.getParent(); }
      if (!p) return false;
      if (Node.isVariableDeclaration(p) || Node.isPropertyDeclaration(p)) return p.getInitializer() === child;
      if (Node.isExportAssignment(p)) return true;
      if (Node.isBinaryExpression(p)) return p.getOperatorToken().getKind() === SyntaxKind.EqualsToken && p.getRight() === child;
      return false;
    };
    for (const call of [...sf.getDescendantsOfKind(SyntaxKind.CallExpression), ...sf.getDescendantsOfKind(SyntaxKind.NewExpression)]) {
      const calleeExpr = call.getExpression();
      if (!calleeExpr) continue;
      const args = call.getArguments();
      if (!args.length) continue;
      const occ = nameToken(calleeExpr);
      const receiver = { text: occ.getText().slice(0, 120), occurrenceRange: loc(sf, occ.getStart(), occ.getEnd()), rootIdentifier: rootIdentifier(calleeExpr), ...importOf(calleeExpr), ...(resultBound(call, calleeExpr) ? { resultBound: true } : {}) };
      const callRange = loc(sf, call.getStart(), call.getEnd());
      args.forEach((arg, argumentIndex) => {
        if (Node.isArrowFunction(arg) || Node.isFunctionExpression(arg)) {
          const fnRange = loc(sf, arg.getStart(), arg.getEnd());
          entryRows.push({ ...evidenceBase, evidenceKind: "argument", functionShape: "inline", argumentIndex, functionSymbolId: symbolIdByNode.get(arg) ?? null, functionRange: fnRange, anchor: { startLine: fnRange.startLine, startColumn: fnRange.startColumn }, line: fnRange.startLine, receiver, callRange });
        } else if (Node.isIdentifier(arg) || Node.isPropertyAccessExpression(arg)) {
          const token = Node.isPropertyAccessExpression(arg) ? arg.getNameNode() : arg;
          const argRange = loc(sf, token.getStart(), token.getEnd());
          entryRows.push({ ...evidenceBase, evidenceKind: "argument", functionShape: "reference", argumentIndex, referenceText: token.getText().slice(0, 120), referenceRange: argRange, line: argRange.startLine, receiver, callRange });
        }
      });
    }
    for (const dec of sf.getDescendantsOfKind(SyntaxKind.Decorator)) {
      const target = dec.getParent();
      if (!target || !(Node.isMethodDeclaration(target) || Node.isClassDeclaration(target) || Node.isPropertyDeclaration(target) || Node.isGetAccessorDeclaration(target) || Node.isSetAccessorDeclaration(target))) continue;
      const occ = nameToken(dec.getExpression());
      const targetRange = loc(sf, target.getStart(), target.getEnd());
      const nameNode = (target as any).getNameNode?.() as Node | undefined;
      const anchorRange = nameNode ? loc(sf, nameNode.getStart(), nameNode.getEnd()) : targetRange;
      entryRows.push({ ...evidenceBase, evidenceKind: "decorator", functionSymbolId: symbolIdByNode.get(target) ?? null, functionRange: targetRange, anchor: { startLine: anchorRange.startLine, startColumn: anchorRange.startColumn }, line: anchorRange.startLine,
        receiver: { text: occ.getText().slice(0, 120), occurrenceRange: loc(sf, occ.getStart(), occ.getEnd()), rootIdentifier: rootIdentifier(dec.getExpression()), ...importOf(Node.isCallExpression(dec.getExpression()) ? (dec.getExpression() as import("ts-morph").CallExpression).getExpression() : dec.getExpression()) } });
    }

    // Imports (syntactic observation, unresolved)
    for (const imp of sf.getImportDeclarations()) {
      const spec = imp.getModuleSpecifierValue();
      const range = loc(sf, imp.getStart(), imp.getEnd());
      importRows.push({
        schemaVersion: "akasha.language_import.v0",
        importId: stableId("ts-base-import", `${rel}:${range.startLine}:${range.startColumn}:${spec}`),
        fileId, path: rel, importText: imp.getText().slice(0, 200), importKind: "import", importedModule: spec,
        resolutionState: spec.startsWith(".") || spec.startsWith("/") ? "unresolved" : "external",
        sourceLocation: range,
        provenance: { adapterId: "typescript-ts-morph-base-v0", sourceArtifact: rel, caveat: "ts-morph syntactic import observation only." },
      });
    }

    // Call/new expressions. AST proves CALLNESS; we also isolate the callee OCCURRENCE token range
    // (the identifier/property name actually invoked) so a downstream AST×SCIP exact-range join can
    // resolve the callee. callRange (sourceLocation) and calleeOccurrenceRange are SEPARATE fields.
    const emitCall = (callNode: Node, calleeExpr: Node, isNew: boolean): void => {
      // The callee occurrence is the invoked NAME token: for obj.foo() it is the `foo` name node
      // (not the whole `obj.foo`); for foo() it is the identifier; for obj['foo']() the arg expr.
      let occNode: Node = calleeExpr;
      let isMember = false, isOptional = false;
      if (Node.isPropertyAccessExpression(calleeExpr)) { occNode = calleeExpr.getNameNode(); isMember = true; isOptional = calleeExpr.hasQuestionDotToken(); }
      else if (Node.isElementAccessExpression(calleeExpr)) { occNode = calleeExpr.getArgumentExpression() ?? calleeExpr; isMember = true; }
      // The first 200 characters of the call's text, without materializing the whole (possibly file-sized) call text.
      const callStart = callNode.getStart();
      const optionalCall = isOptional || /\?\.\s*\(/.test(sf.getFullText().slice(callStart, Math.min(callNode.getEnd(), callStart + 200)));
      const callKind = isNew ? "constructor_call" : isMember ? (optionalCall ? "optional_call" : "method_call") : Node.isIdentifier(calleeExpr) ? (optionalCall ? "optional_call" : "function_call") : "unknown_call";
      const calleeText = occNode.getText().slice(0, 120);
      const callRange = loc(sf, callNode.getStart(), callNode.getEnd());
      const calleeOccurrenceRange = loc(sf, occNode.getStart(), occNode.getEnd());
      callRows.push({
        schemaVersion: "akasha.language_call.v0",
        callId: stableId("ts-base-call", `${rel}:${callRange.startLine}:${callRange.startColumn}:${calleeOccurrenceRange.startColumn}:${calleeText}`),
        fileId, path: rel, calleeText, callKind, resolutionState: "unresolved",
        sourceLocation: callRange, calleeOccurrenceRange,
        provenance: { adapterId: "typescript-ts-morph-base-v0", sourceArtifact: rel, caveat: "ts-morph syntactic call observation only; unresolved does not prove absence of a target." },
      });
    };
    for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) emitCall(call, call.getExpression(), false);
    for (const nw of sf.getDescendantsOfKind(SyntaxKind.NewExpression)) { const e = nw.getExpression(); if (e) emitCall(nw, e, true); }
        // ts-morph explicitly supports removal/forgetting after traversal. Do it per file so a batch
        // never retains completed ASTs; the batch Project itself becomes collectible after this loop.
        project.removeSourceFile(sf);
      }

      const sortBy = (rows: Json[], key: string) => rows.sort((a, b) => String(a[key]).localeCompare(String(b[key])));
      sortBy(fileRows, "fileId"); sortBy(symbolRows, "symbolId"); sortBy(importRows, "importId");
      sortBy(callRows, "callId"); sortBy(referenceRows, "referenceId"); sortBy(unknownRows, "unknownId");
      failureContext.stage = "publish_rows";
      sinks.files.writeMany(fileRows); sinks.symbols.writeMany(symbolRows);
      sinks.references.writeMany(referenceRows); sinks.calls.writeMany(callRows);
      sinks.imports.writeMany(importRows); sinks.unknowns.writeMany(unknownRows);
      sortEntryRows(entryRows); sinks.entries.writeMany(entryRows);
      counts.files += fileRows.length; counts.symbols += symbolRows.length;
      counts.references += referenceRows.length; counts.calls += callRows.length;
      counts.imports += importRows.length; counts.unknowns += unknownRows.length;
      for (const row of [...importRows, ...referenceRows, ...callRows]) {
        const state = String(row.resolutionState || "unknown");
        if (state in resolutionCounts) (resolutionCounts as any)[state] += 1;
      }
      failureContext.filesDone += batchFiles.length;
      const heartbeat = {
        kind: "base_build_progress", stage: "batch_complete", batchIndex, batchNumber: batchIndex + 1,
        batchCount, filesDone: failureContext.filesDone, totalFiles: sourceFilePaths.length, ...observeMemory(),
      };
      process.stdout.write(`${JSON.stringify(heartbeat)}\n`);
    }

    // Publish every row file only after all batches completed. Summary remains the LAST commit marker.
    failureContext.stage = "publish_rows";
    sinks.entries.writeMany(manifestEntryEvidence(args.repo, sourceRelPaths));
    for (const name of ["files", "symbols", "references", "calls", "imports", "assignments", "unknowns", "entries"]) sinks[name]!.finish();

  const summary = {
    schemaVersion: "akasha.language_substrate_summary.v0",
    targetId: path.basename(args.repo),
    adapterIds: ["typescript-ts-morph-base-v0"],
    languages: ["typescript", "javascript"],
    counts,
    resolutionCounts,
    substrateEvidenceTier: "typescript_syntax",
    parserKind: "ts_morph",
    networkAllowed: false,
    installMode: "none",
    caveats: CAVEATS,
    canPresentAsCompleteGraph: false,
  };

    failureContext.stage = "publish_provenance";
    writeJsonAtomic(path.join(args.out, "akasha-language-substrate-provenance.v0.json"), {
    schemaVersion: "akasha.language_substrate_provenance.v0",
    adapterId: "typescript-ts-morph-base-v0",
    sourceRepo: toRepoPath(args.repo),
    substrateEvidenceTier: "typescript_syntax",
    networkAllowed: false, installMode: "none",
    caveats: CAVEATS,
  });

    failureContext.stage = "publish_summary";
    writeJsonAtomic(path.join(args.out, "language_substrate_summary.json"), summary);

    console.log(JSON.stringify({ verdict: "TYPESCRIPT_BASE_SUBSTRATE_EMITTED", out: toRepoPath(args.out), batchSize, batchCount, peakBatchMemory, counts: summary.counts }, null, 2));
  } catch (err) {
    for (const sink of Object.values(sinks)) sink.abort();
    throw err;
  }
}

try {
  main();
} catch (err) {
  const failure = {
    kind: "base_build_failed",
    stage: failureContext.stage,
    batchIndex: failureContext.batchIndex,
    filesDone: failureContext.filesDone,
    totalFiles: failureContext.totalFiles,
    error: String((err as Error)?.stack || (err as Error)?.message || err),
    memory: memoryHint(),
    peakBatchMemory,
  };
  process.stderr.write(`${JSON.stringify(failure)}\n`);
  process.exitCode = 1;
}
