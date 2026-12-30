// Print the declarations of a TypeScript repository and how often each name is referenced, as JSON.
// References are identifier tokens found by the TypeScript parser in tracked .ts/.tsx/.mts/.cts files.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import ts from "typescript";

const NON_SOURCE = /(^|\/)(tests?|__tests__|docs?|examples?|playground|benchmarks?|scripts?|dist|build)\/|\.(test|spec|bench)\.[cm]?tsx?$|\.d\.[cm]?ts$/;

const root = process.argv[2];
const files = execFileSync("git", ["ls-files", "*.ts", "*.tsx", "*.mts", "*.cts"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean);
const counts = new Map();
const declared = new Map();
const decls = [];
const lineOf = (sf, node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
const plain = (fn) => fn.parameters.every((p) => !p.questionToken && !p.initializer && !p.dotDotDotToken) && !fn.typeParameters;

for (const path of files) {
  const sf = ts.createSourceFile(path, fs.readFileSync(`${root}/${path}`, "utf8"), ts.ScriptTarget.Latest, true);
  const visit = (node) => {
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) counts.set(node.text, (counts.get(node.text) ?? 0) + 1);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (NON_SOURCE.test(path)) continue;
  for (const st of sf.statements) {
    const add = (nameNode, kind, extra = {}) => {
      declared.set(nameNode.text, (declared.get(nameNode.text) ?? 0) + 1);
      decls.push({ path, name: nameNode.text, line: lineOf(sf, nameNode), kind, ...extra });
    };
    if (ts.isFunctionDeclaration(st) && st.name) add(st.name, "function", { topLevel: true, params: st.parameters.length, plainParams: plain(st) && Boolean(st.body) });
    else if (ts.isClassDeclaration(st) && st.name) {
      add(st.name, "class", { topLevel: true });
      for (const m of st.members) if (ts.isMethodDeclaration(m) && m.name && ts.isIdentifier(m.name)) add(m.name, "method", { topLevel: false });
    } else if (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st)) add(st.name, "type", { topLevel: true });
    else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) continue;
        const fn = d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)) ? d.initializer : null;
        add(d.name, fn ? "function" : "variable", { topLevel: true, ...(fn ? { params: fn.parameters.length, plainParams: plain(fn) && !d.type } : {}) });
      }
    }
  }
}
for (const d of decls) {
  d.refs = (counts.get(d.name) ?? 0) - (declared.get(d.name) ?? 0);
  if (d.kind === "function" && (declared.get(d.name) ?? 0) > 1) d.plainParams = false;
}
process.stdout.write(JSON.stringify({ declarations: decls, names: [...counts.keys()].sort() }));
