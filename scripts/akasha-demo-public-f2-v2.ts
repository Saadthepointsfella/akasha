/** Demo orchestration only; target resolution and all plans use public runtime. */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {authorizeRustProjectLoad, captureRepositoryIdentity, publicScan, publicOperation} from './akasha-public-runtime-v0';
const args=process.argv.slice(2);
const value=(key:string):string=>{
 const index=args.indexOf(key),result=index>=0?args[index+1]:undefined;
 if(result===undefined||result.startsWith('--'))throw new Error(`DEMO_ARGUMENT_REQUIRED: ${key}`);
 return result;
};
const repo=path.resolve(value('--repo')),state=path.resolve(value('--state'));
process.env.AKASHA_STATE_ROOT=state;
const mode=value('--mode'),language=mode==='f2'?value('--language'):'';
assert.ok(mode==='custom'||mode==='f2','DEMO_MODE_UNSUPPORTED');
assert.ok(mode!=='f2'||['typescript','python','rust'].includes(language),'DEMO_LANGUAGE_UNSUPPORTED');
const manifest=JSON.parse(fs.readFileSync(path.join(repo,'demo-manifest.json'),'utf8'));
assert.equal(manifest.schemaVersion,'akasha.demo_manifest.v2');
if(!args.includes('--authorize-rust-load')&&(mode==='custom'||language==='rust'))throw new Error('RUST_PROJECT_LOAD_AUTHORIZATION_REQUIRED');
const authorize=()=>{if(mode==='custom'||language==='rust')authorizeRustProjectLoad(repo);};
authorize();
const index=publicScan({repo,profile:'BASE',analyzerMode:'LEXICAL',timeoutMs:120000});
function target(lang:string):any {
 const query=manifest.f2[lang].targetQuery;
 const resolved=publicOperation({repo,command:'resolve-target',payload:{target:query}});
 if(resolved.status!=='TARGET_RESOLVED')throw new Error(JSON.stringify(resolved));
 return resolved.target;
}
const run=()=>{
 if(mode==='custom'){
  const definition=JSON.parse(fs.readFileSync(path.join(repo,'custom-operations',manifest.customOperation+'.json'),'utf8'));
  const parameters=()=>Object.fromEntries(['typescript','python','rust'].map(lang=>[lang+'Target',{type:'CANONICAL_TARGET',value:target(lang)}]));
  const validation=publicOperation({repo,command:'validate-custom',payload:{definition},refresh:false});
  const payload={definition,parameterValues:parameters()};
  const preview=publicOperation({repo,command:'preview-custom',payload,refresh:false});
  const receipt=publicOperation({repo,command:'execute-custom',id:preview.patchPlanId,refresh:false});
  const verification=publicOperation({repo,command:'verify-custom',id:receipt.receiptId,refresh:false});
  authorize();
  const secondPreview=publicOperation({repo,command:'preview-custom',payload:{definition,parameterValues:parameters()},refresh:false});
  assert.equal(receipt.status,'VERIFIED');assert.equal(secondPreview.aggregateStatus,'NO_OP_ALREADY_COMPLIANT');assert.equal(verification.receiptShaValid,true);
  return {status:'PASS',mode,indexStatus:index.status,validation,publicRequest:payload,preview,receipt,verification,secondPreview};
 }
 const request={operation:'API_CALL_PATTERN_MIGRATION',target:target(language),migration:manifest.f2[language].migration};
 const preview=publicOperation({repo,command:'preview',payload:request,refresh:false});
 const receipt=publicOperation({repo,command:'execute',id:preview.planId,refresh:false});
 const verification=publicOperation({repo,command:'verify',id:receipt.receiptId,refresh:false});
 authorize();
 const repeatBefore=captureRepositoryIdentity(repo);
 const transactionsBefore=fs.readdirSync(state,{recursive:true}).map(String).filter(p=>p.replaceAll('\\','/').includes('/receipts/')&&p.endsWith('.json')).sort();
 const secondPreview=publicOperation({repo,command:'preview',payload:{...request,target:target(language)},refresh:false});
 assert.equal(receipt.status,'VERIFIED');assert.equal(secondPreview.status,'NO_OP_ALREADY_COMPLIANT');assert.equal(verification.receiptShaValid,true);
 const repeatEvidence={before:repeatBefore,after:captureRepositoryIdentity(repo),receiptShaValid:verification.receiptShaValid,executionAttempted:false,transactionsBefore,transactionsAfter:fs.readdirSync(state,{recursive:true}).map(String).filter(p=>p.replaceAll('\\','/').includes('/receipts/')&&p.endsWith('.json')).sort()};
 return {status:'PASS',mode,operation:'f2',language,idempotent:true,indexStatus:index.status,publicRequest:request,preview,receipt,verification,secondPreview,repeatEvidence};
};
const result=run();
if(args.includes('--output'))fs.writeFileSync(path.resolve(value('--output')),JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify(result));
