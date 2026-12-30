// The installed TypeScript checker owns symbol identity and call resolution.
const ts = require("typescript");
const fs = require("node:fs");
const path = require("node:path");

function run([files, target, name, order, line]) {
if (!target) {
  const matches = [];
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8");
    if (!text.includes(name)) continue;
    const src = ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true);
    function walk(n) {
      if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name?.text === name)
        matches.push([f, src.getLineAndCharacterOfPosition(n.getStart()).line + 1, name]);
      ts.forEachChild(n, walk);
    }
    walk(src);
  }
  return matches;
}
const cfg = ts.findConfigFile(path.dirname(target), ts.sys.fileExists);
const options = cfg ? ts.parseJsonConfigFileContent(ts.readConfigFile(cfg, ts.sys.readFile).config, ts.sys, path.dirname(cfg)).options : {};
const program = ts.createProgram(files, { ...options, noEmit: true });
const checker = program.getTypeChecker();
if (!name) return [];
const edits = [];
let places = 0;
const visit = (n, f) => { f(n); ts.forEachChild(n, c => visit(c, f)); };
const decls = [];
visit(program.getSourceFile(target), n => {
  if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name?.text === name &&
      (!line || n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line + 1 === line)) decls.push(n);
});
function stop(n) {
  const src = n.getSourceFile();
  throw Error(src.fileName + ":" + (src.getLineAndCharacterOfPosition(n.getStart()).line + 1));
}
if (decls.length !== 1) stop(program.getSourceFile(target));
const decl = decls[0];
// Virtual dispatch, overloads and decorators require a wider migration.
if (ts.isMethodDeclaration(decl) || !decl.body || ts.getDecorators(decl)?.length ||
    checker.getSymbolAtLocation(decl.name)?.declarations?.length !== 1) stop(decl);
const names = decl.parameters.map(p => p.name.getText());
if (decl.parameters.some((p,i) => (p.initializer || p.questionToken) && names[i] !== order[i])) stop(decl);
if (names.length !== order.length || order.some(x => !names.includes(x)) || decl.parameters.some(p => p.dotDotDotToken)) stop(decl);
function plan(n, args) {
  const before = edits.length;
  const src = n.getSourceFile();
  if (args.length > order.length || args.some(ts.isSpreadElement)) stop(n);
  for (const [i, old] of args.entries()) {
    const replacement = args[names.indexOf(order[i])];
    if (!replacement) stop(n);
    if (old.getText() !== replacement.getText()) edits.push([path.relative(process.cwd(),src.fileName).split(path.sep).join("/"),
      Buffer.byteLength(src.text.slice(0,old.getStart())), Buffer.byteLength(src.text.slice(0,old.end)), replacement.getText()]);
  }
  if (edits.length !== before) places++;
}
plan(decl, decl.parameters);
for (const file of files) {
  const src = program.getSourceFile(file);
  if (!src) throw Error(file);
  visit(src, n => {
    // Signature identity alone misses values passed through a typed callback,
    // assigned to a container, wrapped, or replaced after a direct call.
    if ((ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && n !== decl.name) {
      const parent = n.parent;
      let ref = ts.isShorthandPropertyAssignment(parent)
        ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(n);
      if (ref && ref.flags & ts.SymbolFlags.Alias) ref = checker.getAliasedSymbol(ref);
      if (ref?.declarations?.includes(decl)) {
        if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isExportSpecifier(parent)) return;
        const access = ts.isPropertyAccessExpression(parent) && parent.name === n ? parent : n;
        if (!ts.isCallExpression(access.parent) || access.parent.expression !== access ||
            checker.getResolvedSignature(access.parent)?.declaration !== decl) stop(n);
      }
    }
    if (!ts.isCallExpression(n)) return;
    const expr = n.expression;
    const id = ts.isPropertyAccessExpression(expr) ? expr.name : expr;
    let sym = checker.getSymbolAtLocation(id);
    if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
    const resolved = checker.getResolvedSignature(n)?.declaration;
    if (resolved === decl) plan(n, n.arguments);
    else if (sym?.declarations?.includes(decl) || (id.text === name && !resolved)) stop(n);
  });
}
return { edits, places };
}
function reply(text) {
  try { return JSON.stringify(run(JSON.parse(text))); }
  catch (error) { return JSON.stringify({error: String(error.message)}); }
}
process.stdout.write(reply(fs.readFileSync(0,"utf8")));
