// A DATA ray names the narrowest function in its own file that holds it, whatever the package is called:
// scoped workspace packages (`npm @acme/core`, `npm @x/y`) and unscoped ones join the same way.
import assert from "node:assert/strict";
import { pickEnclosingTsSymbol } from "./lib/render-pack-enclosing-v1";

const sym = (id: string, scip: string, file: string, kind: string, start: number, end: number) =>
  ({ symbolId: id, scipSymbol: scip, path: file, symbolKind: kind, sourceLocation: { startLine: start, startColumn: 1, endLine: end, endColumn: 2 } });
const at = (line: number) => ({ startLine: line, startColumn: 5 });

for (const pkg of ["@acme/core", "@x/y", "@documenso/lib", "server"]) {
  const file = `packages/${pkg.replace(/[@/]/g, "_")}/write.ts`;
  const symbols = [
    sym(`outer:${pkg}`, `scip-typescript npm ${pkg} 1.0.0 src/\`write.ts\`/outer().`, file, "function", 1, 40),
    sym(`inner:${pkg}`, `scip-typescript npm ${pkg} 1.0.0 src/\`write.ts\`/inner.`, file, "arrow_function", 10, 20),
    sym(`type:${pkg}`, `scip-typescript npm ${pkg} 1.0.0 src/\`write.ts\`/Opts#`, file, "type_alias", 1, 60),
    sym(`other:${pkg}`, `scip-typescript npm ${pkg} 1.0.0 src/\`other.ts\`/f().`, "packages/other.ts", "function", 1, 99),
  ];
  assert.equal(pickEnclosingTsSymbol(symbols, file, at(15)).symbol?.symbolId, `inner:${pkg}`, `${pkg}: narrowest callable`);
  assert.equal(pickEnclosingTsSymbol(symbols, file, at(30)).symbol?.symbolId, `outer:${pkg}`, `${pkg}: enclosing callable`);
  assert.deepEqual(pickEnclosingTsSymbol(symbols, file, at(50)).diagnostics, ["no_containing_typescript_symbol"], `${pkg}: a type is not a function`);
}
const tie = [sym("a", "", "f.ts", "function", 1, 9), sym("b", "", "f.ts", "method", 1, 9)];
assert.equal(pickEnclosingTsSymbol(tie, "f.ts", at(3)).ambiguous, true, "equal ranges stay ambiguous, never guessed");
console.log("render-pack-enclosing-v1-test: ok");
