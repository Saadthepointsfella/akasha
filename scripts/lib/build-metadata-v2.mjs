import {createHash} from 'node:crypto';
export function deterministicMetadata({packageVersion,sourceCommit,sourceTree,commitEpoch,sourceDateEpoch,bundles}) {
  const raw=sourceDateEpoch ?? commitEpoch ?? null;
  if(raw!==null && (!/^\d+$/.test(String(raw)) || !Number.isSafeInteger(Number(raw)))) throw Error('INVALID_SOURCE_DATE_EPOCH');
  const epoch=raw===null?null:Number(raw);
  const sorted=Object.fromEntries(Object.entries(bundles).sort(([a],[b])=>a.localeCompare(b)));
  const value={schemaVersion:'akasha.build_metadata.v2',packageVersion,sourceCommit,sourceTree,
    sourceDateEpoch:epoch,sourceCommitTime:epoch===null?null:new Date(epoch*1000).toISOString(),
    gitDescribe:sourceCommit,bundles:sorted,
    bundleManifestSha256:createHash('sha256').update(JSON.stringify(sorted)).digest('hex').toUpperCase()};
  validateBuildMetadata(value);return value;
}
export function validateBuildMetadata(v) {
  const keys=['schemaVersion','packageVersion','sourceCommit','sourceTree','sourceDateEpoch','sourceCommitTime','gitDescribe','bundles','bundleManifestSha256'].sort();
  if(JSON.stringify(Object.keys(v).sort())!==JSON.stringify(keys)||v.schemaVersion!=='akasha.build_metadata.v2'||typeof v.packageVersion!=='string'||!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(v.packageVersion))throw Error('INVALID_BUILD_METADATA');
  if(!/^[0-9a-f]{40,64}$/.test(v.sourceCommit)||!/^[0-9a-f]{40,64}$/.test(v.sourceTree)||v.gitDescribe!==v.sourceCommit)throw Error('INVALID_BUILD_SOURCE_IDENTITY');
  if(v.sourceDateEpoch!==null&&(!Number.isSafeInteger(v.sourceDateEpoch)||v.sourceDateEpoch<0))throw Error('INVALID_BUILD_EPOCH');
  if(v.sourceCommitTime!==(v.sourceDateEpoch===null?null:new Date(v.sourceDateEpoch*1000).toISOString()))throw Error('INVALID_BUILD_SOURCE_TIME');
  if(!Object.entries(v.bundles).every(([k,h])=>/^[a-z0-9-]+\.cjs$/.test(k)&&/^[A-F0-9]{64}$/.test(h)))throw Error('INVALID_BUILD_BUNDLES');
  if(v.bundleManifestSha256!==createHash('sha256').update(JSON.stringify(v.bundles)).digest('hex').toUpperCase())throw Error('INVALID_BUILD_MANIFEST_SHA');
}
