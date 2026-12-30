import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {terminalPackCanRender,ensureUiForCompletedScan} from './akasha-ui-backend-v0';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'akasha-terminal-render-'));
const manifest:any={schemaVersion:'akasha.repo_scan_manifest.v1',completionTier:'complete',terminalState:'PARTIAL_READY',sourceCommit:'fixture'};
const completion:any={schemaVersion:'akasha.scan_completion.v0',status:'INCOMPLETE',canAutoboot:false,completionTier:'incomplete',sourceCommit:'fixture',terminalState:'PARTIAL_READY',usableSubstrate:true,components:{stamped:{pass:true},citable:{pass:false},renderPackReady:{pass:true}}};
const save=()=>{fs.writeFileSync(path.join(root,'repo-scan-manifest.v0.json'),JSON.stringify(manifest));fs.writeFileSync(path.join(root,'scan-completion.v0.json'),JSON.stringify(completion));};
async function main(){
 save();assert.equal(terminalPackCanRender(root),true);
 const skipped=await ensureUiForCompletedScan({repoPath:root,runRoot:root,noOpen:true,agentMode:true});assert.equal(skipped.status,'skipped');assert.equal(skipped.reason,'canonical_scan_completion_not_complete');
 for(const state of ['INCOMPLETE_WITH_DIAGNOSTICS','FAILED','IN_PROGRESS']){manifest.terminalState=state;completion.terminalState=state;save();assert.equal(terminalPackCanRender(root),false);}
 manifest.terminalState=completion.terminalState='PARTIAL_READY';manifest.completionTier='incomplete';save();assert.equal(terminalPackCanRender(root),false);
 manifest.completionTier='complete';completion.components.renderPackReady.pass=false;save();assert.equal(terminalPackCanRender(root),false);
 completion.components.renderPackReady.pass=true;completion.sourceCommit='different';save();assert.equal(terminalPackCanRender(root),false);
 console.log('EXPLICIT_RENDER_DOES_NOT_PROMOTE_INCOMPLETE_OR_CITABILITY_PASS');
}
main().catch(error=>{console.error(error);process.exitCode=1;});
