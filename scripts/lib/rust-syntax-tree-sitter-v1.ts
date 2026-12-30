// Rust syntax pass on a real parser: tree-sitter-rust (WASM grammar, vendored) run by web-tree-sitter.
// Pure WASM: the same code on Windows, macOS and Linux, no native build, no Rust toolchain needed.
// Rows keep the shape and ids of the earlier lexical pass (same adapter id and tiers for consumers); what a
// parser sees differently from the old regexes is listed in docs/understanding/11-journeys.md.
import fs from "node:fs";
import path from "node:path";
import type { Node, Parser as ParserType } from "web-tree-sitter";
// require(), not import: the bundler then takes the package's CommonJS build, which does not read import.meta.url
// (empty inside the CJS bundles in dist/).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Language, Parser } = require("web-tree-sitter") as typeof import("web-tree-sitter");
type Parser = ParserType;

type Json = Record<string, any>;
const ADAPTER = "rust-lexical-substrate-v0"; // stable id kept for consumers; the parser is tree-sitter-rust
const CAVEAT = "Rust syntax evidence from tree-sitter-rust; no build, rust-analyzer or type resolution was used.";

function wasmFile(name: string): string {
  const here = typeof __dirname === "string" ? __dirname : process.cwd();
  const candidates = [
    path.join(here, name), // packaged: copied next to the bundle in dist/
    path.join(here, "..", "..", "vendor", "tree-sitter", name), // scripts/lib -> repo vendor/
    path.join(process.cwd(), "vendor", "tree-sitter", name),
  ];
  if (name === "tree-sitter.wasm") {
    try { candidates.push(require.resolve("web-tree-sitter/tree-sitter.wasm")); } catch { /* bundled: dist copy above */ }
  }
  const found = candidates.find((c) => fs.existsSync(c));
  if (!found) throw new Error(`RUST_PARSER_ASSET_MISSING: ${name} (looked in ${candidates.join(", ")})`);
  return found;
}

let parserPromise: Promise<Parser> | null = null;
export function loadRustParser(): Promise<Parser> {
  parserPromise ??= (async () => {
    await Parser.init({ locateFile: () => wasmFile("tree-sitter.wasm") });
    const language = await Language.load(wasmFile("tree-sitter-rust.wasm"));
    const parser = new Parser();
    parser.setLanguage(language);
    return parser;
  })();
  return parserPromise;
}

function stableId(prefix: string, value: string): string {
  return `${prefix}:${value.replace(/[^A-Za-z0-9_.:/-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 180)}`;
}

// 1-based line/column from a JS string index, the same arithmetic the lexical pass used.
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}
function locator(text: string) {
  const starts = lineStarts(text);
  const at = (index: number) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid]! <= index) lo = mid; else hi = mid - 1; }
    return { line: lo + 1, column: index - starts[lo]! + 1 };
  };
  const range = (start: number, end: number) => { const s = at(start), e = at(end); return { startLine: s.line, startColumn: s.column, endLine: e.line, endColumn: e.column }; };
  return { at, range };
}

const ITEM_KEYWORD: Record<string, string> = { struct_item: "struct", enum_item: "enum", trait_item: "trait", function_item: "fn", function_signature_item: "fn", mod_item: "mod" };
// Attributes that are part of the language or inert helpers; none of them hands a function to a crate.
const BUILTIN_ATTRIBUTES = new Set(["derive", "cfg", "cfg_attr", "allow", "warn", "deny", "forbid", "expect", "inline", "doc", "must_use", "deprecated", "repr", "non_exhaustive", "path", "macro_use", "macro_export", "no_mangle", "export_name", "link", "link_name", "ignore", "should_panic", "track_caller", "cold", "automatically_derived", "rustfmt", "clippy", "target_feature", "used", "naked", "proc_macro", "proc_macro_derive", "proc_macro_attribute", "global_allocator", "panic_handler", "unsafe", "diagnostic", "coverage", "rustversion"]);

export type RustFileSyntax = { symbols: Json[]; unknowns: Json[]; imports: Json[]; calls: Json[]; entries: Json[] };

export function extractRustFile(parser: Parser, rel: string, fileId: string, text: string, opts: { binTarget?: string | null; testFile?: boolean } = {}): RustFileSyntax {
  const tree = parser.parse(text);
  if (!tree) throw new Error(`RUST_PARSE_FAILED: ${rel}`);
  const loc = locator(text);
  const symbols: Json[] = []; const unknowns: Json[] = []; const imports: Json[] = []; const calls: Json[] = []; const entries: Json[] = [];
  const fnIds = new Map<number, { symbolId: string; name: string }>(); // function_item node id -> symbol
  const prov = { adapterId: ADAPTER, sourceArtifact: rel };

  const keywordChild = (n: Node, kw: string): Node | null => { for (const c of n.children) if (c && c.type === kw) return c; return null; };
  const enclosingFn = (n: Node): Node | null => { for (let p = n.parent; p; p = p.parent) if (p.type === "function_item") return p; return null; };
  const inOwner = (n: Node): boolean => { for (let p = n.parent; p; p = p.parent) { if (p.type === "function_item") return false; if (p.type === "impl_item" || p.type === "trait_item") return true; } return false; };

  // Symbols, in source order (the order the lexical pass produced them).
  const items: Node[] = [];
  const walk = (n: Node) => { if (ITEM_KEYWORD[n.type]) items.push(n); for (const c of n.namedChildren) if (c) walk(c); };
  walk(tree.rootNode);
  items.sort((a, b) => a.startIndex - b.startIndex);
  for (const item of items) {
    const kw = keywordChild(item, ITEM_KEYWORD[item.type]!);
    const nameNode = item.childForFieldName("name");
    if (!kw || !nameNode) continue;
    const start = kw.startIndex; const p = loc.at(start);
    const isFn = item.type === "function_item" || item.type === "function_signature_item";
    const parentFnNode = isFn ? enclosingFn(item) : null;
    const parentFn = parentFnNode ? fnIds.get(parentFnNode.id) : undefined;
    const kind = !isFn ? ITEM_KEYWORD[item.type]! : !parentFn && inOwner(item) ? "method" : "function";
    const body = item.type === "function_item" ? item.childForFieldName("body") : null;
    const end = body ? item.endIndex : nameNode.endIndex;
    const exported = item.children.some((c) => c?.type === "visibility_modifier" && /^pub\b/.test(c.text));
    const sid = stableId("rust-symbol", `${rel}:${kind}:${nameNode.text}:${p.line}:${p.column}`);
    const row: Json = { schemaVersion: "akasha.language_symbol.v0", symbolId: sid, fileId, path: rel, symbolName: nameNode.text, symbolKind: kind, exported, visibility: exported ? "public" : "unknown", sourceLocation: loc.range(start, end), ...(parentFn ? { parentSymbolId: parentFn.symbolId } : {}), provenance: { ...prov, caveat: CAVEAT } };
    if (body) { row.callableScope = true; row.callableEvidence = "parsed_rust_function_body"; fnIds.set(item.id, { symbolId: sid, name: nameNode.text }); }
    symbols.push(row);
  }

  // Regions: the file itself, plus each macro's arguments that parse as an ordinary expression (format!,
  // vec!, assert!, json!(...)) re-parsed in place, so closures and calls written inside them are seen.
  // A macro whose arguments are its own syntax keeps a token scan for `name(` (calls only).
  type Region = { root: Node; offset: number; lo: number; hi: number; outerFn: { symbolId: string; name: string } | null; fromMacro: boolean };
  const regions: Region[] = [];
  const subTrees: Array<{ delete(): void }> = [];
  const tokenScanCalls: Array<{ startIndex: number; text: string }> = [];
  const WRAP = "fn __akasha_macro_arguments() { let _ = ";
  const fnOf = (n: Node, r: Region): { symbolId: string; name: string } | null => {
    for (let p = n.parent; p; p = p.parent) if (p.type === "function_item" && p.startIndex >= r.lo && p.startIndex < r.hi) return fnIds.get(p.id) ?? null;
    return r.outerFn;
  };
  const inRegion = (n: Node, r: Region) => n.startIndex >= r.lo && n.startIndex < r.hi;
  const addRegion = (r: Region) => {
    regions.push(r);
    for (const m of r.root.descendantsOfType("macro_invocation")) {
      if (!m || !inRegion(m, r)) continue;
      const tt = [...m.children].reverse().find((k) => k?.type === "token_tree");
      if (!tt) continue;
      const argText = tt.text;
      const sub = argText.startsWith("(") || argText.startsWith("[") ? parser.parse(`${WRAP}${argText}; }`) : null;
      if (sub && !sub.rootNode.hasError) {
        subTrees.push(sub);
        addRegion({ root: sub.rootNode, offset: r.offset + tt.startIndex - WRAP.length, lo: WRAP.length, hi: WRAP.length + argText.length, outerFn: fnOf(m, r), fromMacro: true });
      } else {
        sub?.delete();
        const scan = (t: Node) => {
          const kids = t.children.filter((k): k is Node => Boolean(k));
          kids.forEach((k, i) => {
            if (k.type === "token_tree") scan(k);
            else if (k.type === "identifier" && kids[i + 1]?.type === "token_tree" && kids[i + 1]!.text.startsWith("(") && !["fn", "if", "for", "while", "match", "loop"].includes(k.text)) tokenScanCalls.push({ startIndex: k.startIndex + r.offset, text: k.text });
          });
        };
        scan(tt);
      }
    }
  };
  addRegion({ root: tree.rootNode, offset: 0, lo: 0, hi: text.length, outerFn: null, fromMacro: false });

  // Closures: every closure_expression is a callable scope from its first pipe to the end of its body.
  const closureRows: Json[] = [];
  for (const r of regions) for (const cl of r.root.descendantsOfType("closure_expression")) {
    if (!cl || !inRegion(cl, r)) continue;
    const params = cl.childForFieldName("parameters"); const body = cl.childForFieldName("body");
    if (!params || !body) { const s = loc.at(cl.startIndex + r.offset); unknowns.push({ schemaVersion: "akasha.language_unknown.v0", unknownId: stableId("rust-unknown", `${rel}:closure-span:${s.line}:${s.column}`), unknownKind: "unsupported_syntax", path: rel, sourceLocation: loc.range(cl.startIndex + r.offset, cl.endIndex + r.offset), impact: "medium", caveat: "Closure without parameters or body in the parse tree; no callable scope emitted.", provenance: prov }); continue; }
    const start = params.startIndex + r.offset; const s = loc.at(start);
    const enclosing = fnOf(cl, r);
    const parent = cl.parent;
    const binding = parent?.type === "let_declaration" && parent.childForFieldName("value")?.id === cl.id ? bindingName(parent.childForFieldName("pattern")) : null;
    const display = binding || `<anonymous:${enclosing?.name || "module"}@${s.line}:${s.column}>`;
    const sid = stableId("rust-symbol", `${rel}:closure:${display}:${s.line}:${s.column}`);
    closureRows.push({ schemaVersion: "akasha.language_symbol.v0", symbolId: sid, fileId, path: rel, symbolName: display, symbolKind: "closure", callableScope: true, anonymous: !binding, syntheticIdentity: !binding, callableShape: binding ? "bound_closure" : "anonymous_closure", callableEvidence: "parsed_rust_closure", ...(r.fromMacro ? { inMacroArguments: true } : {}), ...(enclosing ? { parentSymbolId: enclosing.symbolId } : {}), exported: false, visibility: "private", sourceLocation: loc.range(start, cl.endIndex + r.offset), provenance: { ...prov, caveat: CAVEAT } });
  }
  closureRows.sort((a, b) => a.sourceLocation.startLine - b.sourceLocation.startLine || a.sourceLocation.startColumn - b.sourceLocation.startColumn);
  symbols.push(...closureRows);

  // use declarations (including pub use); importText is what sits between `use` and `;`.
  for (const u of tree.rootNode.descendantsOfType("use_declaration")) {
    if (!u) continue;
    const arg = u.childForFieldName("argument"); if (!arg) continue;
    const imported = arg.text.trim(); const s = loc.at(u.startIndex);
    imports.push({ schemaVersion: "akasha.language_import.v0", importId: stableId("rust-import", `${rel}:${s.line}:${s.column}:${imported}`), fileId, path: rel, importText: imported, importKind: "use",
      resolutionState: /^(crate|super|self)::/.test(imported) ? "unresolved" : "external", sourceLocation: loc.range(u.startIndex, u.endIndex), provenance: { ...prov, caveat: "Parsed import evidence only; no rust-analyzer or SCIP index was used." } });
  }

  // Calls: the invoked name token of each call expression (attribute arguments are not calls).
  const seenCall = new Set<number>();
  const callRow = (startIndex: number, name: string, fromMacro: boolean) => {
    if (seenCall.has(startIndex)) return; seenCall.add(startIndex);
    const s = loc.at(startIndex);
    calls.push({ schemaVersion: "akasha.language_call.v0", callId: stableId("rust-call", `${rel}:${s.line}:${s.column}:${name}`), fileId, path: rel, calleeText: name, resolutionState: "unresolved",
      sourceLocation: { startLine: s.line, startColumn: s.column, endLine: s.line, endColumn: s.column + name.length }, ...(fromMacro ? { inMacroArguments: true } : {}), provenance: { ...prov, caveat: "Parsed call evidence only; unresolved does not prove absence of a target." } });
  };
  const calleeName = (fn: Node | null): Node | null => {
    if (!fn) return null;
    if (fn.type === "identifier") return fn;
    if (fn.type === "field_expression") return fn.childForFieldName("field");
    if (fn.type === "scoped_identifier") return fn.childForFieldName("name");
    if (fn.type === "generic_function") return calleeName(fn.childForFieldName("function"));
    return null;
  };
  for (const r of regions) for (const c of r.root.descendantsOfType("call_expression")) {
    if (!c || !inRegion(c, r)) continue;
    const n = calleeName(c.childForFieldName("function")); if (n) callRow(n.startIndex + r.offset, n.text, r.fromMacro);
  }
  for (const t of tokenScanCalls) callRow(t.startIndex, t.text, true);
  calls.sort((a, b) => a.sourceLocation.startLine - b.sourceLocation.startLine || a.sourceLocation.startColumn - b.sourceLocation.startColumn || String(a.calleeText).localeCompare(String(b.calleeText)));

  // Entry evidence (journeys). Resolution against the SCIP index happens in the calls postpass.
  const base = { schemaVersion: "akasha.language_entry_evidence.v1", language: "rust", path: rel, testFile: Boolean(opts.testFile) };
  const anchorOf = (n: Node, offset = 0) => { const s = loc.at(n.startIndex + offset); return { startLine: s.line, startColumn: s.column }; };
  const rangeOf = (n: Node, offset = 0) => loc.range(n.startIndex + offset, n.endIndex + offset);
  for (const item of items) {
    if (item.type !== "function_item" || !fnIds.has(item.id)) continue;
    const nameNode = item.childForFieldName("name")!;
    const anchor = anchorOf(nameNode);
    if (nameNode.text === "main" && item.parent?.type === "source_file" && opts.binTarget) {
      entries.push({ ...base, evidenceKind: "declared", reason: opts.binTarget, anchor, line: anchor.startLine, functionRange: rangeOf(item) });
    }
    // The trait a method's impl block implements (`impl AddressbookStore for Sqlite`): the repo may reach the
    // method through that trait. Recorded from syntax because macro-built impls (#[async_trait]) get no SCIP symbol.
    let implTrait: string | null = null;
    for (let p = item.parent; p; p = p.parent) {
      if (p.type !== "impl_item") continue;
      let t = p.childForFieldName("trait");
      while (t && t.type !== "type_identifier") t = t.type === "generic_type" ? t.childForFieldName("type") : t.type === "scoped_type_identifier" ? t.childForFieldName("name") : null;
      implTrait = t?.text ?? null; break;
    }
    // Outer attributes are the attribute_item siblings directly before the item.
    for (let prev = item.previousSibling; prev && (prev.type === "attribute_item" || prev.type === "line_comment" || prev.type === "block_comment"); prev = prev.previousSibling) {
      if (prev.type !== "attribute_item") continue;
      const attr = prev.namedChildren.find((c) => c?.type === "attribute");
      const pathNode = attr?.namedChildren.find((c) => c && (c.type === "identifier" || c.type === "scoped_identifier"));
      if (!pathNode) continue;
      const attributePath = pathNode.text.replace(/\s+/g, "");
      const segments = attributePath.split("::");
      if (attributePath === "test") { entries.push({ ...base, evidenceKind: "decorator", attributePath, builtinTest: true, anchor, line: anchor.startLine, functionRange: rangeOf(item) }); continue; }
      if (BUILTIN_ATTRIBUTES.has(segments[0]!)) continue; // derive, cfg, allow, rustfmt::skip, clippy::…
      const last = pathNode.type === "scoped_identifier" ? pathNode.childForFieldName("name")! : pathNode;
      entries.push({ ...base, evidenceKind: "decorator", attributePath, anchor, line: anchor.startLine, functionRange: rangeOf(item),
        receiver: { text: last.text, rootIdentifier: segments[0], occurrenceRange: rangeOf(last) }, ...(implTrait ? { implTrait } : {}) });
    }
  }
  // The call's result is bound straight to a name the repo keeps (`static X: Lazy<T> = Lazy::new(f)`,
  // `let db = CELL.get_or_init(f).await`): the package hands back a value the repo uses, so `f` is not a way in.
  // Only a direct callee (a path of names) counts; a builder chain (`Router::new().route(..)`) does not.
  const resultBound = (c: Node): boolean => {
    for (let e: Node | null = c.childForFieldName("function"); e; ) {
      if (e.type === "identifier" || e.type === "self" || e.type === "scoped_identifier") break;
      if (e.type === "field_expression") e = e.childForFieldName("value");
      else if (e.type === "generic_function") e = e.childForFieldName("function");
      else return false;
    }
    let child: Node = c; let p = c.parent;
    while (p && ["await_expression", "try_expression", "parenthesized_expression", "reference_expression"].includes(p.type)) { child = p; p = p.parent; }
    if (!p) return false;
    if (p.type === "let_declaration") return p.childForFieldName("value")?.id === child.id && p.childForFieldName("pattern")?.text !== "_";
    if (p.type === "static_item" || p.type === "const_item") return p.childForFieldName("value")?.id === child.id;
    if (p.type === "assignment_expression") return p.childForFieldName("right")?.id === child.id;
    return false;
  };
  // Functions handed to a call as a direct argument: a closure, or a path naming a function.
  for (const r of regions) for (const c of r.root.descendantsOfType("call_expression")) {
    if (!c || !inRegion(c, r)) continue;
    const callee = calleeName(c.childForFieldName("function")); const args = c.childForFieldName("arguments");
    if (!callee || !args) continue;
    let root: Node | null = c.childForFieldName("function");
    while (root && (root.type === "field_expression" || root.type === "call_expression" || root.type === "scoped_identifier" || root.type === "generic_function")) root = root.type === "field_expression" ? root.childForFieldName("value") : root.type === "scoped_identifier" ? root.childForFieldName("path") : root.childForFieldName("function");
    const receiver = { text: callee.text, rootIdentifier: root?.type === "identifier" ? root.text : "", occurrenceRange: rangeOf(callee, r.offset), ...(resultBound(c) ? { resultBound: true } : {}) };
    const callRange = rangeOf(c, r.offset);
    args.namedChildren.forEach((a, argumentIndex) => {
      if (!a) return;
      if (a.type === "closure_expression") {
        const params = a.childForFieldName("parameters"); if (!params) return;
        const anchor = anchorOf(params, r.offset);
        entries.push({ ...base, evidenceKind: "argument", functionShape: "inline", argumentIndex, anchor, line: anchor.startLine, functionRange: loc.range(params.startIndex + r.offset, a.endIndex + r.offset), receiver, callRange });
      } else if (a.type === "identifier" || a.type === "scoped_identifier" || a.type === "generic_function") {
        // `f`, `module::f`, or `f::<T>` / `module::f::<T>` (turbofish: `Handler::with_state(route_get::<C>, state)`).
        const path = a.type === "generic_function" ? a.childForFieldName("function") : a;
        if (!path || (path.type !== "identifier" && path.type !== "scoped_identifier")) return;
        const token = path.type === "scoped_identifier" ? path.childForFieldName("name")! : path;
        entries.push({ ...base, evidenceKind: "argument", functionShape: "reference", argumentIndex, referenceText: token.text, referenceRange: rangeOf(token, r.offset), line: loc.at(token.startIndex + r.offset).line, receiver, callRange });
      }
    });
  }
  for (const t of subTrees) t.delete();
  entries.sort((a, b) => a.line - b.line || String(a.evidenceKind).localeCompare(String(b.evidenceKind)) || JSON.stringify(a.anchor ?? a.referenceRange).localeCompare(JSON.stringify(b.anchor ?? b.referenceRange)) || (a.argumentIndex ?? 0) - (b.argumentIndex ?? 0));
  tree.delete();
  return { symbols, unknowns, imports, calls, entries };
}

function bindingName(pattern: Node | null): string | null {
  if (!pattern) return null;
  if (pattern.type === "identifier") return pattern.text;
  if (pattern.type === "mut_pattern") return bindingName(pattern.namedChildren[pattern.namedChildren.length - 1] ?? null);
  return null;
}

// Cargo binary targets in one manifest: src/main.rs, src/bin/*.rs, src/bin/*/main.rs and [[bin]] path = "...".
export function cargoBinTargets(repoRoot: string, rustRelPaths: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const manifests = new Set<string>();
  for (const rel of rustRelPaths) { let d = path.posix.dirname(rel); for (;;) { if (fs.existsSync(path.join(repoRoot, d, "Cargo.toml"))) { manifests.add(d); break; } if (d === "." || d === "") break; d = path.posix.dirname(d); } }
  const has = new Set(rustRelPaths);
  for (const dir of [...manifests].sort()) {
    const prefix = dir === "." ? "" : `${dir}/`;
    const manifest = `${prefix}Cargo.toml`;
    if (has.has(`${prefix}src/main.rs`)) out.set(`${prefix}src/main.rs`, `cargo_bin ${manifest}`);
    for (const rel of rustRelPaths) if (rel.startsWith(`${prefix}src/bin/`) && (/^[^/]+\.rs$/.test(rel.slice(`${prefix}src/bin/`.length)) || /^[^/]+\/main\.rs$/.test(rel.slice(`${prefix}src/bin/`.length)))) out.set(rel, `cargo_bin ${manifest}`);
    const text = fs.readFileSync(path.join(repoRoot, manifest), "utf8");
    for (const block of text.split(/^\s*\[\[bin\]\]\s*$/m).slice(1)) {
      const body = block.split(/^\s*\[/m)[0] ?? "";
      const p = /^\s*path\s*=\s*"([^"]+)"/m.exec(body)?.[1];
      if (p) { const rel = path.posix.normalize(`${prefix}${p}`); if (has.has(rel)) out.set(rel, `cargo_bin ${manifest}`); }
    }
  }
  return out;
}
