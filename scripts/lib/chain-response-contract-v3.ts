export const CHAIN_RESPONSE_VERSION='akasha.repo_agent.proven_chain.v3';
const integer=(n:unknown):n is number=>Number.isSafeInteger(n)&&Number(n)>=0;
const reasonCounts=(value:unknown):boolean=>!!value&&typeof value==='object'&&!Array.isArray(value)&&Object.values(value).every(integer);
export function normalizeChainResponse(input:any):any {
  const out={...input};delete out.abstentionsEncountered;
  const sourceVersion=input.schemaVersion;
  if(!['akasha.repo_agent.proven_chain.v1','akasha.repo_agent.proven_chain.v2',CHAIN_RESPONSE_VERSION].includes(sourceVersion))throw Error('CHAIN_RESPONSE_CONTRACT_INVALID: unsupported version');
  let count:number|null=null,has:boolean|null=null,rows:any[]=[],byReason:any=null,availability='NOT_EVALUATED';
  if(sourceVersion===CHAIN_RESPONSE_VERSION){
    const s=input.abstentionSummaries;
    if(!s||!Array.isArray(s.rows)||s.shown!==s.rows.length||(!integer(input.abstentionCount)&&input.abstentionCount!==null)||![true,false,null].includes(input.hasAbstentions))throw Error('CHAIN_RESPONSE_CONTRACT_INVALID: invalid v3 abstentions');
    if(integer(input.abstentionCount)&&(input.hasAbstentions!==(input.abstentionCount>0)||s.total!==input.abstentionCount||s.shown>s.total))throw Error('CHAIN_RESPONSE_CONTRACT_INVALID: inconsistent v3 bounds');
    if(input.abstentionCount===null&&(s.total!==null||s.truncated!==null||s.rows.length!==0||s.byReason!==null))throw Error('CHAIN_RESPONSE_CONTRACT_INVALID: unmeasured response invents accounting');
    if(!['MEASURED','NOT_EVALUATED','LEGACY_COUNT_ONLY','LEGACY_PRESENCE_ONLY'].includes(s.availability))throw Error('CHAIN_RESPONSE_CONTRACT_INVALID: invalid availability');
    if(s.availability==='MEASURED'&&(!integer(input.abstentionCount)||!reasonCounts(s.byReason)||s.truncated!==(s.total>s.shown)))throw Error('CHAIN_RESPONSE_CONTRACT_INVALID: measured accounting invalid');
    if(s.availability==='NOT_EVALUATED'&&(input.abstentionCount!==null||input.hasAbstentions!==null))throw Error('CHAIN_RESPONSE_CONTRACT_INVALID: not evaluated invents evidence');
    if(s.availability==='LEGACY_PRESENCE_ONLY'&&(input.abstentionCount!==null||typeof input.hasAbstentions!=='boolean'))throw Error('CHAIN_RESPONSE_CONTRACT_INVALID: legacy presence is not a count');
    if(s.availability==='LEGACY_COUNT_ONLY'&&(!integer(input.abstentionCount)||s.rows.length!==0||s.byReason!==null||s.truncated!==(input.abstentionCount>0)))throw Error('CHAIN_RESPONSE_CONTRACT_INVALID: legacy count invents summaries');
    return out;
  }
  const legacy=input.abstentionsEncountered;
  if(legacy===undefined){
    if(input.status==='RESOLVED')throw Error('CHAIN_RESPONSE_CONTRACT_INVALID: resolved legacy response lacks abstention accounting');
  }else if(typeof legacy==='boolean'){has=legacy;availability='LEGACY_PRESENCE_ONLY';}
  else if(integer(legacy)){count=legacy;has=count>0;availability='LEGACY_COUNT_ONLY';}
  else if(legacy&&typeof legacy==='object'&&!Array.isArray(legacy)){
    // v1 producer: rows[]; v2 wire: rows:{rows,shown,total,truncated}.
    rows=Array.isArray(legacy.rows)?legacy.rows:legacy.rows?.rows;
    if(!Array.isArray(rows)||!integer(legacy.total)||rows.length>legacy.total||!reasonCounts(legacy.byReason))throw Error('CHAIN_RESPONSE_CONTRACT_INVALID: malformed legacy abstention collection');
    if(!Array.isArray(legacy.rows)&&(legacy.rows.shown!==rows.length||legacy.rows.total!==legacy.total||legacy.rows.truncated!==(legacy.total>rows.length)))throw Error('CHAIN_RESPONSE_CONTRACT_INVALID: inconsistent archived v2 collection');
    const measuredTotal:number=legacy.total;count=measuredTotal;has=measuredTotal>0;byReason=legacy.byReason;availability='MEASURED';
  }else throw Error('CHAIN_RESPONSE_CONTRACT_INVALID: unsupported abstention shape');
  return {...out,schemaVersion:CHAIN_RESPONSE_VERSION,abstentionCount:count,hasAbstentions:has,
    abstentionSummaries:{rows,shown:rows.length,total:count,truncated:count===null?null:count>rows.length,byReason,availability},
    ...(sourceVersion==='akasha.repo_agent.proven_chain.v2'?{compatibility:{sourceVersion,disposition:'EXPLICIT_V2_COLLECTION_ADAPTER'}}:{})};
}
