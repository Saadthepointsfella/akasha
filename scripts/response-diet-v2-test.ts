/** Serializer contract matrix. Optional retained lifecycle directory adds unmodified real producer payloads. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {compactRepoAgentResponse,decodeRepoAgentResponse} from './lib/repo-agent-response-diet-v0';
import {handleRepoAgentMcpRequest,createPublicAgentTools} from './akasha-repo-agent-mcp-v0';
const rows:any[]=[];
function check(name:string,tool:string,raw:any,budget:number|null,source='deterministic contract fixture'){
  const before=JSON.stringify(raw),wire=compactRepoAgentResponse(raw,tool),text=JSON.stringify(wire),decoded=decodeRepoAgentResponse(wire);
  assert.equal(JSON.stringify(raw),before,'producer payload not mutated');
  assert.equal(wire.responseDiet.version,'akasha.repo_agent.response_diet.v2');
  assert.doesNotMatch(text,/[A-Za-z]:[\\/]|Traceback|\/home\//);
  if(budget!==null)assert.ok(Buffer.byteLength(text)<=budget,`${name} over ${budget}: ${Buffer.byteLength(text)}`);
  if(tool.includes('preview')){
    assert.equal(decoded.candidates,undefined);assert.equal(decoded.rawRecipes,undefined);assert.equal(decoded.candidateUniverse,undefined);
    if(raw.summary){assert.deepEqual(decoded.summary,raw.summary);assert.equal(decoded.counts.candidates,raw.summary.candidateCount);assert.equal(decoded.counts.mustChange,raw.summary.mustChange);assert.equal(decoded.counts.protected,raw.summary.doNotTouch);assert.equal(decoded.counts.unknown,raw.summary.unknown);assert.equal(decoded.counts.pathActions,raw.summary.pathActions);}
  }
  rows.push({name,tool,bytes:Buffer.byteLength(text),budget,source,inputSha256:createHash('sha256').update(before).digest('hex'),pass:true});return decoded;
}
const summary={candidateCount:13,mustChange:9,doNotTouch:4,unknown:0,alreadyCompliant:0,affectedFiles:4,rawRecipes:5,pathActions:3,relocations:1};
const boundCapabilities=check('bound capabilities','akasha_capabilities',{status:'ACTIONABLE',repoId:'repo',target:{kind:'SYMBOL',targetRef:'TARGET-A'},targetRef:'TARGET-A',language:'typescript',targetCapabilities:{rename:{state:'AVAILABLE'}},matrix:{}},4096);
assert.equal(boundCapabilities.status,'ACTIONABLE');assert.equal(boundCapabilities.target.targetRef,'TARGET-A');assert.equal(boundCapabilities.language,'typescript');assert.equal(boundCapabilities.targetCapabilities.rename.state,'AVAILABLE');
for(const [name,operation] of [['primitive','RENAME_SYMBOL'],['Move','MOVE_SYMBOL_OR_FILE'],['Contract','CHANGE_CONTRACT_OR_SIGNATURE'],['F2','API_CALL_PATTERN_MIGRATION']])check(`${name} preview`,'akasha_preview',{operation,summary,candidates:Array.from({length:13},(_,i)=>({candidateId:`C${i}`})),semanticClosure:{...summary,state:'RECONCILED',candidateUniverse:['PRIVATE_UNIVERSE']},validationPlan:{steps:[{argv:['compiler'],cwd:'C:/internal/repo'}]}},4096);
for(const tool of ['akasha_preview_patch','akasha_preview_custom_operation'])check(tool,tool,{patchPlanId:'PATCH-1',summary,rawRecipes:['private'],candidateUniverse:['private']},4096);
const unknown=check('unmeasured preview','akasha_preview',{},4096);assert.equal(unknown.counts.candidates,null);assert.equal(unknown.counts.unknown,null);assert.equal(unknown.validationSummary,null);
const execute=check('execute','akasha_execute',{status:'VERIFIED',receiptId:'RECEIPT-1',executedObligations:9,filesModified:['a.py'],filesRelocated:[{sourcePath:'old.py',destinationPath:'new.py'}],protectedMutations:0,outOfScopeMutations:0},2048);assert.equal(execute.affectedFiles,3);
const verify=check('verify','akasha_verify',{receiptId:'RECEIPT-1',status:'VERIFIED',receiptShaValid:true},2048);assert.equal(verify.executed,null);assert.equal(verify.affectedFiles,null);assert.equal(verify.receiptShaValid,true);
const list=check('candidate page','akasha_list_plan_candidates',{planId:'PLAN-1',rows:[{candidateId:'C1',role:'MUST_CHANGE'}],shown:1,total:13,nextCursor:'1'},null);assert.equal(list.total,13);assert.equal(list.shown,1);assert.equal(list.nextCursor,'1');
check('candidate explanation','akasha_explain_plan_candidate',{candidateId:'C1',occurrences:[{role:'MUST_CHANGE',sourceLocation:{path:'src/file.rs',line1Based:4},reason:'resolved target',evidenceReferences:{items:[{authority:'native',tier:'scip_rust'}],shown:1,total:1}}]},4096);
const proposal=[{id:'trust',status:'TRUST_REQUIRED',reason:'PROJECT_LOAD_AUTHORIZATION_REQUIRED',risk:'project loading may run build code',mutatesTarget:false}];
const caps=check('capabilities','akasha_capabilities',{matrix:{rust:{move:{state:'AVAILABLE'}}},setupProposal:proposal},2048);assert.equal(caps.setupProposal.rows[0].status,'TRUST_REQUIRED');assert.equal(caps.setupProposal.total,1);
for(const tool of ['akasha_init','akasha_status'])check(tool,tool,{repoId:'R1',stateRoot:'C:/internal/state',repositoryIdentity:{canonicalRoot:'/fixture/repo',commit:'frozen'},index:{indexId:'I1',status:'READY',runRoot:'C:/internal/run'},setupProposal:proposal},null);
check('resolution','akasha_resolve_target',{status:'TARGET_RESOLVED',targetRef:'TARGET-1',location:{path:'src/a.ts',line1Based:1}},2048);
const ambiguity=check('resolution ambiguous bounded','akasha_resolve_target',{status:'TARGET_AMBIGUOUS',choices:Array.from({length:20},(_,i)=>({targetRef:`TARGET-${i}`,displayName:`A${i}`,language:'python',kind:'SYMBOL',location:{path:'module.py',line1Based:i+1}})),total:50,shown:20},2048);assert.equal(ambiguity.shown,3);assert.equal(ambiguity.total,50);assert.equal(ambiguity.truncated,true);
const refusal:any=handleRepoAgentMcpRequest({id:1,method:'tools/call',params:{name:'failure'}},[{name:'failure',description:'fixture',inputSchema:{},run:()=>{throw Error('PROVIDER_FAILED: Traceback\nC:/internal/secret.py');}}] as any);
assert.equal(refusal.result.isError,true);const refusalText=refusal.result.content[0].text;assert.doesNotMatch(refusalText,/Traceback|[A-Za-z]:[\\/]/);assert.equal(JSON.parse(refusalText).code,'PROVIDER_FAILED');rows.push({name:'structured refusal',bytes:Buffer.byteLength(refusalText),pass:true});
if(process.argv[2]){
  const dir=path.resolve(process.argv[2]),read=(name:string)=>JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));
  const file=read('FILE-01.json'),patch=read('PATCH-02.json'),custom=read('CUSTOM-01.json'),parity=read('PERMANENT-PARITY.json');
  for(const step of file.steps.filter((s:any)=>['preview','execute','verify'].includes(s.name)))check(`retained Move ${step.name}`,`akasha_${step.name}`,step.result,step.name==='preview'?4096:2048,'unmodified retained FILE lifecycle');
  for(const [label,payload,tool,budget] of [['PatchPlan',patch.preview,'akasha_preview_patch',4096],['PatchPlan receipt',patch.receipt,'akasha_execute_patch',2048],['PatchPlan verify',patch.verify,'akasha_verify_patch',2048]] as const)check(label,tool,payload,budget,'unmodified retained PatchPlan lifecycle');
  for(const step of custom.steps.filter((s:any)=>['preview','execute','verify'].includes(s.name)))check(`retained Custom ${step.name}`,`akasha_${step.name}_custom_operation`,step.result,step.name==='preview'?4096:2048,'unmodified retained Custom lifecycle');
  for(const step of parity.steps.filter((s:any)=>s.name.startsWith('explain-')))check(step.name,'akasha_explain_plan_candidate',step.result,4096,'unmodified retained public explanation');
  const target=custom.steps.find((s:any)=>s.name==='resolve-rust').result;check('retained target','akasha_resolve_target',target,2048,'unmodified retained resolved target');
  const audits=path.dirname(dir);
  for(const language of ['typescript','python','rust']){
    const f2=JSON.parse(fs.readFileSync(path.join(audits,'rc5-python-f2-totality-v0',`${language}-PREVIEW.json`),'utf8'));
    check(`retained F2 ${language}`,'akasha_preview',f2,4096,'unmodified retained public F2 preview');
    for(const operation of ['rename','contract']){
      const record=JSON.parse(fs.readFileSync(path.join(audits,'rc5-public-boundary-resume-v1',`confirmation-01-${operation}-${language}.json`),'utf8'));
      check(`retained ${operation} ${language}`,'akasha_preview',record.steps.find((s:any)=>s.name==='preview').result,4096,'unmodified retained public Core-4 preview');
    }
  }
}
if(process.argv[3]){
  for(const name of ['akasha_init','akasha_status','akasha_capabilities','akasha_resolve_target']){
    const tools=createPublicAgentTools(path.resolve(process.argv[3])),tool=tools.find(t=>t.name===name)!;
    const raw=tool.run(name==='akasha_init'?{inspectOnly:true}:name==='akasha_resolve_target'?{target:{kind:'FILE',path:'src/old.rs'}}:{});
    check(`live ${name}`,name,raw,['akasha_capabilities','akasha_resolve_target'].includes(name)?2048:null,'current public producer, no scan/model');
  }
}
console.log(JSON.stringify({verdict:'AGENT_RESPONSE_DIET_V2_PASS',passed:rows.length,rows},null,2));
