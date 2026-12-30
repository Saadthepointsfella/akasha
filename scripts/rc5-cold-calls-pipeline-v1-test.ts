import fs from 'node:fs';import path from 'node:path';import assert from 'node:assert/strict';import {spawnSync} from 'node:child_process';
import {publicScan,publicRender,authorizeRustProjectLoad} from './akasha-public-runtime-v0';
const out=path.resolve(process.argv[2]!);fs.mkdirSync(out,{recursive:true});const repo=path.join(out,'repo'),state=path.join(out,'state');
assert.equal(fs.existsSync(repo),false,'Fresh output directory required');
fs.cpSync(path.join(__dirname,'fixtures/rust-move-frozen-v2'),repo,{recursive:true});
for(const args of [['init'],['add','.'],['-c','user.name=Akasha fixture','-c','user.email=fixture@akasha.local','commit','-m','Frozen cold CALLS fixture']]){const r=spawnSync('git',args,{cwd:repo,encoding:'utf8',windowsHide:true});assert.equal(r.status,0,r.stderr);}
process.env.AKASHA_STATE_ROOT=state;const log:any={};const save=()=>fs.writeFileSync(path.join(out,'RESULT.json'),JSON.stringify(log,null,2)+'\n');
async function main(){try{
 authorizeRustProjectLoad(repo);
 log.index=publicScan({repo,force:true,profile:'SEMANTIC',analyzerMode:'AUTO',timeoutMs:120000});save();
 assert.notEqual(log.index.reused,true);
 log.calls=JSON.parse(fs.readFileSync(path.join(log.index.runRoot,'calls/calls-postpass-summary.v0.json'),'utf8'));save();assert.equal(log.calls.succeeded,true);assert.equal(log.calls.failed,false);assert.match(log.calls.substrateSha256,/^[a-f0-9]{64}$/);
 log.manifest=JSON.parse(fs.readFileSync(path.join(log.index.runRoot,'repo-scan-manifest.v0.json'),'utf8'));save();
 assert.ok(log.manifest.pipelineVersion.gitDescribe);assert.equal(log.manifest.pipelineVersion.artifactKind,'typescript_dev_entry');
 assert.ok(log.manifest.machineReadable.flags.includes('UNBUNDLED_PIPELINE'));assert.equal(log.manifest.machineReadable.citable,false);
 assert.ok(fs.existsSync(path.join(log.index.runRoot,'render-pack/v1/render_pack_manifest.v1.json')),'Normal scan must build its pack');
 log.render=await publicRender({repo,indexId:log.index.indexId,noOpen:true,agentMode:true});save();
 assert.equal(log.render.indexId,log.index.indexId);assert.equal(log.render.scanTriggered,false);assert.equal(log.render.sourceManifestUnchanged,true);assert.equal(log.render.status,'READY');assert.ok(['started','reused'].includes(log.render.ui.status));assert.ok(log.render.ui.ui_root_id);
 log.markers=['COLD_SOURCE_SCAN_CALLS_PIPELINE_PASS','SCAN_GIT_IDENTITY_STAMPING_PASS'];log.verdict='PASS';
}catch(e){log.verdict='FAIL';log.error=String(e);process.exitCode=1;}
finally{if(log.render?.ui?.status==='started'&&log.render.ui.serverPid){try{process.kill(log.render.ui.serverPid);log.testOwnedServerStopped=true;}catch{log.testOwnedServerStopped=false;}}}
save();console.log(JSON.stringify({verdict:log.verdict,error:log.error}));}
main();
