/** Public transport errors are references to local diagnostics, never stderr. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {PublicIntentRefusal} from './public-operation-schema-v1';
import {RustTrustRefusal} from './rust-project-trust-v1';

export type PublicErrorRecord = {
  status:'REFUSED'; code:string; message:string; detail:string;
  diagnosticRef:string; diagnosticStored:boolean; expectedInput?:unknown;
  authorizationState?:unknown; permissionProposal?:unknown; projectLoadPerformed?:false;
  requestId?:string; intentIdentity?:unknown;
  planId?:string; siteScorer?:SiteScorerReport; unknownCandidates?:UnknownSite[];
};
/** Yes/no choice answer for "Must this site change?". Advisory output only: never a role or plan input. */
export type SiteSuggestion = {type:'choice'; choice:'yes'|'no'; confidence:number; probabilities:{yes:number; no:number}; scorer:string};
export type SiteScorerReport = {configured:boolean; name:string|null; diagnostics:Array<{code:string; message:string; candidateId:string|null}>};
export type UnknownSite = {candidateId:string; path:string; line1Based:number|null; column1Based?:number|null; reason:string|null;
  lineText?:string|null; suggestion?:SiteSuggestion|null; suggestionDiagnostic?:string};
export class PublicTransportRefusal extends Error {
  constructor(readonly record:PublicErrorRecord){super(`${record.code}: ${record.message}`);this.name='PublicTransportRefusal';}
  get code():string{return this.record.code;}
  get detail():string{return this.record.message;}
  get expectedInput():unknown{return this.record.expectedInput;}
}
const internal = /[A-Za-z]:[\\/]|(?:^|\s)\/(?:[^\s/]+\/)+|Traceback|\bnode:internal\b|\bat\s+\S+\s*\(|engineContext|recipeRegistry|rawRecipes|[\r\n]/i;
const MAX_EXPECTED_INPUT_DEPTH=12;
function safeExpected(value:unknown, depth=0):unknown {
  if(depth>MAX_EXPECTED_INPUT_DEPTH)return undefined;
  if(typeof value==='string')return internal.test(value)?undefined:value.slice(0,512);
  if(value===null||typeof value==='boolean'||typeof value==='number')return value;
  if(Array.isArray(value))return value.slice(0,32).map(v=>safeExpected(v,depth+1)).filter(v=>v!==undefined);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).slice(0,32).filter(([k])=>!internal.test(k)).map(([k,v])=>[k,safeExpected(v,depth+1)]).filter(([,v])=>v!==undefined));
  return undefined;
}
export function publicErrorRecord(cause:unknown, env:NodeJS.ProcessEnv=process.env):PublicErrorRecord {
  if(cause instanceof PublicTransportRefusal)return cause.record;
  const raw=cause instanceof Error?(cause.stack||cause.message):String(cause);
  const detail=cause instanceof Error?cause.message:String(cause);
  const candidate=cause instanceof PublicIntentRefusal?cause.code:detail.match(/^([A-Z][A-Z0-9_]{3,})\b/)?.[1];
  const code=candidate&&/^[A-Z][A-Z0-9_]{3,80}$/.test(candidate)?candidate:'PUBLIC_OPERATION_FAILED';
  const diagnosticRef=`DIAG-${createHash('sha256').update(raw).digest('hex').toUpperCase().slice(0,32)}`;
  let diagnosticStored=false;
  try {
    const directory=path.join(path.resolve(env.AKASHA_STATE_ROOT||path.join(os.homedir(),'.akasha')),'diagnostics');
    fs.mkdirSync(directory,{recursive:true});
    const native=cause instanceof PublicIntentRefusal&&cause.diagnostic!==undefined?{native:cause.diagnostic}:{};
    fs.writeFileSync(path.join(directory,`${diagnosticRef}.json`),JSON.stringify({diagnosticRef,code,raw,...native})+'\n',{mode:0o600});
    diagnosticStored=true;
  } catch { /* A readonly state root must not turn refusal into a second error. */ }
  const supplied=cause instanceof PublicIntentRefusal?cause.detail:'';
  const message=supplied&&!internal.test(supplied)?supplied.slice(0,320):
    code==='VALIDATION_FAILED'?'Configured validation failed; execution did not complete successfully.':
    code==='REPOSITORY_BINDING_REQUIRED'?'Bind a repository with akasha_init before this request.':
    code==='INDEX_REQUIRED'?'Scan the bound repository before this request.':
    'The request could not complete. Refer to the local diagnostic for details.';
  const expectedInput=cause instanceof PublicIntentRefusal?safeExpected(cause.expectedInput):undefined;
  return {status:'REFUSED',code,message,detail:message,diagnosticRef,diagnosticStored,...(expectedInput===undefined?{}:{expectedInput}),
    ...(cause instanceof RustTrustRefusal?{authorizationState:cause.authorizationState,permissionProposal:cause.permissionProposal,projectLoadPerformed:false as const,...(cause.requestId?{requestId:cause.requestId,intentIdentity:cause.intentIdentity}:{})}:{})};
}
/** Only rehydrate the bounded, already-public CLI envelope; never its stderr. */
export function readPublicErrorRecord(text:string):PublicErrorRecord|null {
  try {
    const value=JSON.parse(text);
    if(value.status!=='REFUSED'||!/^[A-Z][A-Z0-9_]{3,80}$/.test(value.code)||!/^DIAG-[A-F0-9]{32}$/.test(value.diagnosticRef)||typeof value.message!=='string'||value.message.length>320||internal.test(value.message))return null;
    const expectedInput=safeExpected(value.expectedInput);
    return {status:'REFUSED',code:value.code,message:value.message,detail:value.message,diagnosticRef:value.diagnosticRef,diagnosticStored:value.diagnosticStored===true,...(expectedInput===undefined?{}:{expectedInput}),
      ...(value.code==='RUST_PROJECT_LOAD_AUTHORIZATION_REQUIRED'&&value.projectLoadPerformed===false?{authorizationState:safeExpected(value.authorizationState),permissionProposal:safeExpected(value.permissionProposal),projectLoadPerformed:false as const,...(typeof value.requestId==='string'&&/^[A-Za-z0-9-]{1,128}$/.test(value.requestId)?{requestId:value.requestId,intentIdentity:safeExpected(value.intentIdentity)}:{})}:{})};
  }catch{return null;}
}
