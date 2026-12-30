// Compare two projections of the same Rust index. A caller whose symbol ID changed
// should not turn an existing invocation at the same source location into a new one.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
const [before,after,repo,output] = process.argv.slice(2);
if (!output) throw new Error("usage: node audit-rust.mjs <beforeRoot> <afterRoot> <checkout> <sample.json>");
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const indexHash = dir => sha(fs.readFileSync(path.join(dir,"language-substrate/rust/scip-overlay/v1/index.scip")));
const index = indexHash(after);
if (indexHash(before)!==index) throw new Error("two different SCIP indexes");
const rows = (dir,file) => fs.readFileSync(path.join(dir,file),"utf8").split("\n").filter(Boolean).map(s=>JSON.parse(s));
const edges = dir => rows(dir,"calls/v1/calls_edges.ndjson").filter(e=>e.language==="rust" && e.tier==="scip_rust" && e.confidence==="proven_static");
const symbols = new Map(rows(after,"language-substrate/rust/merged/v1/language_symbols.ndjson").map(s=>[s.symbolId,s]));
const key = e => JSON.stringify([e.caller.symbolId,e.callee.symbolId]);
const sites = e => e.callSites.map(s=>JSON.stringify([s.file,s.startLine,s.startColumn,e.callee.symbolId]));
const old=edges(before), current=edges(after), existing=new Set(old.map(key)), prior=new Set(old.flatMap(sites));
const added=current.filter(e=>!existing.has(key(e)) && !sites(e).some(k=>prior.has(k)));
const seed="akasha-explore-herdr-rust-v1";
const draw = e => sha(seed+"\n"+key(e));
const sample = added.sort((a,b)=>draw(a)<draw(b)?-1:draw(a)>draw(b)?1:0).slice(0,30);
if (new Set(sample.map(key)).size!==30) throw new Error("insufficient unique links");
function point(ref) {
  const symbol = symbols.get(ref.symbolId);
  if (!symbol || symbol.path!==ref.file) throw new Error("missing symbol "+ref.symbolId);
  return {file:ref.file, name:ref.name, line:symbol.sourceLocation.startLine,end:symbol.sourceLocation.endLine};
}
function source(file,n) {
  return fs.readFileSync(path.join(repo,file),"utf8").split(/\r?\n/)[n-1]?.trim();
}
const links=sample.map((e,j)=>{
  const caller=point(e.caller), callee=point(e.callee);
  const calls=e.callSites.map(s=>({line:s.startLine,column:s.startColumn}));
  console.log((j+1)+". "+caller.file+":"+caller.line+" "+caller.name+" -> "+callee.file+":"+callee.line+" "+callee.name);
  console.log("  ",source(caller.file,caller.line));
  for(const c of calls) console.log("  ",c.line+":"+c.column,source(caller.file,c.line));
  console.log("  ",source(callee.file,callee.line));
  return {caller,callee,calls};
});
fs.writeFileSync(output,JSON.stringify({sameScipIndex:true,seed,before:old.length,after:current.length,added:added.length,links},null,1)+"\n");
console.log(JSON.stringify({before:old.length,after:current.length,added:added.length,checked:links.length}));
