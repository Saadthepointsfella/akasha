import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';

export type CallsStageCode = 'CALLS_SUBSTRATE_MISSING' | 'CALLS_SUBSTRATE_IDENTITY_MISMATCH' | 'CALLS_LAUNCHER_NOT_FOUND' | 'CALLS_LAUNCHER_FAILED' | 'CALLS_OUTPUT_MISSING' | 'CALLS_OUTPUT_INVALID' | 'CALLS_STAGE_TIMED_OUT';
export class CallsStageError extends Error { constructor(public code: CallsStageCode, detail: string) { super(`${code}: ${detail}`); } }
const OUTPUTS=['calls_edges.ndjson','calls_abstains.ndjson','calls_summary.json'];
function outputStamps(root:string):Array<string|null>{return OUTPUTS.map(name=>{try{const s=fs.statSync(path.join(root,'calls/v1',name),{bigint:true});return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;}catch{return null;}});}
function assertOutputSubmitted(root:string,before:Array<string|null>):void{
  const after=outputStamps(root);
  const missing=after.findIndex(stamp=>stamp===null);
  if(missing>=0)throw new CallsStageError('CALLS_OUTPUT_MISSING',OUTPUTS[missing]!);
  for(let i=0;i<OUTPUTS.length;i++){
    if(before[i]!==null&&before[i]===after[i])throw new CallsStageError('CALLS_OUTPUT_INVALID',`Child left a prior output untouched: ${OUTPUTS[i]}`);
  }
}
export function callsNodeInvocation(sourceRoot: string, dist: string | null, runRoot: string) {
  const entry=dist ? path.join(dist,'build-scip-calls-edges-v0.cjs') : path.join(sourceRoot,'scripts/build-scip-calls-edges-v0.ts');
  const loader=path.join(sourceRoot,'node_modules/tsx/dist/loader.mjs');
  if(!fs.existsSync(entry)||(!dist&&!fs.existsSync(loader)))throw new CallsStageError('CALLS_LAUNCHER_NOT_FOUND','Owned CALLS entry or source loader is missing');
  return {command:process.execPath,args:[...(!dist?['--import',pathToFileURL(loader).href]:[]),entry,'--target',path.resolve(runRoot)],cwd:dist||sourceRoot};
}
function digest(file:string):string {const hash=createHash('sha256'),fd=fs.openSync(file,'r'),buffer=Buffer.alloc(1024*1024);try{let n;while((n=fs.readSync(fd,buffer,0,buffer.length,null))>0)hash.update(buffer.subarray(0,n));}finally{fs.closeSync(fd);}return hash.digest('hex');}
export function callsSubstrateIdentity(runRoot:string):string {
  if(!fs.existsSync(runRoot))throw new CallsStageError('CALLS_SUBSTRATE_MISSING','Run root is missing');
  const base=fs.realpathSync(runRoot),files:string[]=[];
  for(const language of ['rust','typescript','python'])for(const layer of ['base','scip-overlay','merged'])for(const name of ['language_symbols.ndjson','language_references.ndjson','language_calls.ndjson','language_substrate_summary.json']){
    const file=path.join(base,'language-substrate',language,layer,'v1',name);if(!fs.existsSync(file))continue;
    const rel=path.relative(base,fs.realpathSync(file));if(rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel))throw new CallsStageError('CALLS_SUBSTRATE_IDENTITY_MISMATCH','Substrate escapes the bound run root');
    files.push(`${rel.replaceAll('\\','/')}=${digest(file)}`);
  }
  if(!files.some(f=>f.includes('language_symbols.ndjson='))||!files.some(f=>f.includes('language_references.ndjson=')))throw new CallsStageError('CALLS_SUBSTRATE_MISSING','Symbols and references are required');
  return createHash('sha256').update(files.sort().join('\n')).digest('hex');
}
export function launchCallsNode(input:{sourceRoot:string;dist:string|null;runRoot:string;timeoutMs?:number;env?:NodeJS.ProcessEnv;signal?:AbortSignal}):{substrateSha256:string;stdout:string;stderr:string} {
  if(input.signal?.aborted)throw new CallsStageError('CALLS_LAUNCHER_FAILED','CALLS_STAGE_CANCELLED before launch');
  const substrateSha256=callsSubstrateIdentity(input.runRoot), invocation=callsNodeInvocation(input.sourceRoot,input.dist,input.runRoot),before=outputStamps(input.runRoot);
  const run=spawnSync(invocation.command,invocation.args,{cwd:invocation.cwd,env:input.env||process.env,encoding:'utf8',windowsHide:true,shell:false,timeout:input.timeoutMs??600000,killSignal:'SIGTERM',maxBuffer:4*1024*1024});
  const detail=String(run.stderr||run.stdout||run.error?.message||'').slice(-4096);
  if((run.error as NodeJS.ErrnoException|undefined)?.code==='ETIMEDOUT')throw new CallsStageError('CALLS_STAGE_TIMED_OUT','CALLS child exceeded its deadline');
  if(run.error||run.status!==0||input.signal?.aborted)throw new CallsStageError('CALLS_LAUNCHER_FAILED',`exit=${run.status}; ${detail}`);
  if(callsSubstrateIdentity(input.runRoot)!==substrateSha256)throw new CallsStageError('CALLS_SUBSTRATE_IDENTITY_MISMATCH','Substrate changed during CALLS build');
  assertOutputSubmitted(input.runRoot,before);
  return {substrateSha256,stdout:String(run.stdout).slice(-4096),stderr:String(run.stderr).slice(-4096)};
}

/** Normal orchestrator route: cancellable child, bounded diagnostic tails, no shell. */
export async function launchCallsNodeAsync(input: Parameters<typeof launchCallsNode>[0]): Promise<ReturnType<typeof launchCallsNode>> {
  if(input.signal?.aborted)throw new CallsStageError('CALLS_LAUNCHER_FAILED','CALLS_STAGE_CANCELLED before launch');
  const substrateSha256=callsSubstrateIdentity(input.runRoot), invocation=callsNodeInvocation(input.sourceRoot,input.dist,input.runRoot),before=outputStamps(input.runRoot);
  const result=await new Promise<{stdout:string;stderr:string}>((resolve,reject)=>{
    let stdout='',stderr='',timedOut=false,cancelled=false,launchError:Error|undefined,forceKill:ReturnType<typeof setTimeout>|undefined;
    const child=spawn(invocation.command,invocation.args,{cwd:invocation.cwd,env:input.env??process.env,windowsHide:true,shell:false,stdio:['ignore','pipe','pipe']});
    child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
    child.stdout.on('data',(s:string)=>{stdout=(stdout+s).slice(-4096);});
    child.stderr.on('data',(s:string)=>{stderr=(stderr+s).slice(-4096);});
    const terminate=()=>{child.kill('SIGTERM');forceKill??=setTimeout(()=>child.kill('SIGKILL'),500);};
    const cancel=()=>{cancelled=true;terminate();};
    const timer=setTimeout(()=>{timedOut=true;terminate();},input.timeoutMs??600000);
    input.signal?.addEventListener('abort',cancel,{once:true});
    process.once('SIGINT',cancel);process.once('SIGTERM',cancel);
    if(input.signal?.aborted)cancel();
    child.on('error',error=>{launchError=error;});
    child.on('close',(code)=>{
      clearTimeout(timer);if(forceKill)clearTimeout(forceKill);input.signal?.removeEventListener('abort',cancel);process.removeListener('SIGINT',cancel);process.removeListener('SIGTERM',cancel);
      if(timedOut)return reject(new CallsStageError('CALLS_STAGE_TIMED_OUT','CALLS child exceeded its deadline'));
      if(cancelled||launchError||code!==0)return reject(new CallsStageError('CALLS_LAUNCHER_FAILED',cancelled?'CALLS_STAGE_CANCELLED':`exit=${code}; ${stderr||stdout||launchError?.message||''}`));
      resolve({stdout,stderr});
    });
  });
  if(callsSubstrateIdentity(input.runRoot)!==substrateSha256)throw new CallsStageError('CALLS_SUBSTRATE_IDENTITY_MISMATCH','Substrate changed during CALLS build');
  assertOutputSubmitted(input.runRoot,before);
  return {substrateSha256,...result};
}
