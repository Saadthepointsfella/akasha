import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {callsNodeInvocation,callsSubstrateIdentity,launchCallsNodeAsync} from './lib/calls-node-launcher-v1';
import {validateCallsOutput} from './rust-calls-postpass-v0';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'akasha calls launcher '));
const run=path.join(root,'run with spaces'),dist=path.join(root,'dist'),source=path.join(root,'source');
const put=(name:string,text:string)=>{fs.mkdirSync(path.dirname(name),{recursive:true});fs.writeFileSync(name,text);};
const substrate=path.join(run,'language-substrate/rust/merged/v1');
for(const name of ['language_symbols.ndjson','language_references.ndjson'])put(path.join(substrate,name),'{}\n');
const entry=path.join(dist,'build-scip-calls-edges-v0.cjs');
const options={sourceRoot:source,dist,runRoot:run};let passed=0;
async function test(name:string,fn:()=>unknown){await fn();passed++;console.log(`PASS ${name}`);}
const outputs="const fs=require('node:fs'),path=require('node:path');const out=path.join(process.argv[3],'calls/v1');fs.mkdirSync(out,{recursive:true});for(const name of ['calls_edges.ndjson','calls_abstains.ndjson','calls_summary.json'])fs.writeFileSync(path.join(out,name),'');";
async function main(){
 await test('missing substrate typed',()=>assert.throws(()=>callsSubstrateIdentity(path.join(root,'missing')),{code:'CALLS_SUBSTRATE_MISSING'}));
 await test('missing owned entry typed',()=>assert.throws(()=>callsNodeInvocation(source,dist,run),{code:'CALLS_LAUNCHER_NOT_FOUND'}));
 put(entry,outputs);
 await test('packaged CJS argv preserves spaces',()=>{const i=callsNodeInvocation(source,dist,run);assert.equal(i.command,process.execPath);assert.deepEqual(i.args,[entry,'--target',run]);assert.equal(i.cwd,dist);});
 put(path.join(source,'scripts/build-scip-calls-edges-v0.ts'),'');put(path.join(source,'node_modules/tsx/dist/loader.mjs'),'');
 await test('source ESM loader is file URL, never cmd/pnpm',()=>{const i=callsNodeInvocation(source,null,run);assert.equal(i.args[0],'--import');assert.match(i.args[1]!,/^file:\/\//);assert.ok(i.args[1]!.includes('%20'));assert.equal(i.args.at(-1),run);});
 await test('child executes and identity unchanged',async()=>{const before=callsSubstrateIdentity(run),r=await launchCallsNodeAsync(options);assert.equal(r.substrateSha256,before);});
 await test('bounded diagnostic tails',async()=>{put(entry,outputs+"process.stdout.write('x'.repeat(100000));process.stderr.write('y'.repeat(100000));");const r=await launchCallsNodeAsync(options);assert.equal(r.stdout.length,4096);assert.equal(r.stderr.length,4096);});
 await test('stale prior outputs never promoted',async()=>{put(entry,'');await assert.rejects(launchCallsNodeAsync(options),{code:'CALLS_OUTPUT_INVALID'});});
 await test('nonzero exit typed',async()=>{put(entry,"process.exit(7)");await assert.rejects(launchCallsNodeAsync(options),{code:'CALLS_LAUNCHER_FAILED'});});
 await test('missing output typed',async()=>{fs.unlinkSync(path.join(run,'calls/v1/calls_summary.json'));put(entry,'');await assert.rejects(launchCallsNodeAsync(options),{code:'CALLS_OUTPUT_MISSING'});});
 await test('timeout typed',async()=>{put(entry,'setInterval(()=>{},1000)');await assert.rejects(launchCallsNodeAsync({...options,timeoutMs:80}),{code:'CALLS_STAGE_TIMED_OUT'});});
 await test('active cancellation kills child',async()=>{const c=new AbortController();setTimeout(()=>c.abort(),80);await assert.rejects(launchCallsNodeAsync({...options,signal:c.signal}),/CALLS_STAGE_CANCELLED/);});
 await test('pre-cancellation refuses launch',async()=>{const c=new AbortController();c.abort();await assert.rejects(launchCallsNodeAsync({...options,signal:c.signal}),/before launch/);});
 await test('changed substrate typed',async()=>{put(entry,outputs+`fs.appendFileSync(${JSON.stringify(path.join(substrate,'language_symbols.ndjson'))},'{}\\n');`);await assert.rejects(launchCallsNodeAsync(options),{code:'CALLS_SUBSTRATE_IDENTITY_MISMATCH'});});
 await test('malformed output never promoted',()=>{put(path.join(run,'calls/v1/calls_summary.json'),'{}');assert.throws(()=>validateCallsOutput(run),{code:'CALLS_OUTPUT_INVALID'});});
 await test('valid measured empty output accepted',()=>{put(path.join(run,'calls/v1/calls_summary.json'),JSON.stringify({schemaVersion:'akasha.calls_summary.v0',provenCallEdges:0,provenCallSites:0}));assert.equal(validateCallsOutput(run).calls_edges,0);});
 await test('row shape and summary accounting enforced',()=>{put(path.join(run,'calls/v1/calls_edges.ndjson'),'{}\n');assert.throws(()=>validateCallsOutput(run),{code:'CALLS_OUTPUT_INVALID'});});
 console.log(JSON.stringify({verdict:'CALLS_LAUNCHER_CROSS_PLATFORM_INVOCATION_PASS',passed,host:process.platform,scope:'Portable argv/file-URL contracts plus real host subprocess, timeout and cancellation; no claim of a second operating-system run.'}));
}
main().catch(error=>{console.error(error);process.exitCode=1;});
