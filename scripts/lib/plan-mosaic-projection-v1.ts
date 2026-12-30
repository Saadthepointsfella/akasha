import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

type Tile = {file_id: string; repo_relative_path: string};
const roles = ['MUST_CHANGE','DO_NOT_TOUCH','UNKNOWN','ALREADY_COMPLIANT'] as const;
const array = (value: unknown): any[] => Array.isArray(value) ? value : [];
const relative = (value: unknown): string | null => typeof value === 'string' && value.length > 0 && !value.includes('\\') && !value.includes(':') && !value.startsWith('/') && !value.split('/').some(s=>s==='..'||s==='.'||!s) ? value : null;

/** Frozen public candidate rows in, display-only mapping out. Never queries source. */
export function projectPlanCandidates(payload: any, tiles: Tile[], unavailableReason: string | null = null, identity: any = null): any {
  const byPath = new Map<string, Tile[]>();
  for (const tile of tiles) {
    const p = relative(tile.repo_relative_path);
    if (!p || !tile.file_id) continue;
    byPath.set(p, [...(byPath.get(p) || []), tile]);
  }
  const candidates = array(payload.publicEvidence?.candidates).length ? payload.publicEvidence.candidates : array(payload.candidates);
  const collected = candidates.length ? candidates : array(payload.customSteps).flatMap((s:any,i:number)=>array(s.preview?.publicEvidence?.candidates || s.preview?.candidates).map(c=>({...c,step:c.step || {stepId:s.stepId,stepIndex:i}})));
  // Collapse identical repeated evidence only. Conflicting occurrences remain
  // visible and explicitly nonprojectable; a UI join must never discard one.
  const seen = new Set<string>();
  const occurrences = new Map<string, number>();
  const fingerprints = new Map<string, Set<string>>();
  for (const c of collected) {
    const key = JSON.stringify([c.step?.stepIndex ?? c.step?.stepId ?? null,c.candidateId ?? null]);
    const values = fingerprints.get(key) || new Set<string>(); values.add(JSON.stringify(c)); fingerprints.set(key,values);
  }
  const rows = [];
  for (const candidate of collected) {
    const candidateId = candidate.candidateId ?? null;
    const key = JSON.stringify([candidate.step?.stepIndex ?? candidate.step?.stepId ?? null,candidateId]);
    const fingerprint = JSON.stringify(candidate), duplicateKey = key + fingerprint;
    if (candidateId !== null && seen.has(duplicateKey)) continue;
    seen.add(duplicateKey);
    const occurrence = occurrences.get(key) || 0; occurrences.set(key,occurrence+1);
    const projectionKey = JSON.stringify([key,occurrence]);
    const role = candidate.role || candidate.state || null;
    const operationState = candidate.operationState || candidate.renameState || candidate.contractState || candidate.callMigrationState || null;
    const sourcePath = relative(candidate.path || candidate.sourceLocation?.path || candidate.candidateIdentity?.path);
    const matches = sourcePath ? byPath.get(sourcePath) || [] : [];
    let reason = unavailableReason || (!candidateId ? 'CANDIDATE_ID_UNAVAILABLE' : !roles.includes(role) ? 'PLAN_ROLE_UNAVAILABLE' : !sourcePath ? 'SOURCE_PATH_UNAVAILABLE' : matches.length > 1 ? 'AMBIGUOUS_RENDER_FILE_IDENTITY' : !matches.length ? 'NOT_RENDERED_IN_CURRENT_PACK' : null);
    if (!reason && (fingerprints.get(key)?.size || 0)>1) reason='CONFLICTING_CANDIDATE_OCCURRENCES';
    const file = matches.length === 1 ? matches[0] : null;
    if (!reason && candidate.candidateIdentity?.fileId && candidate.candidateIdentity.fileId !== file?.file_id) reason = 'RENDER_FILE_IDENTITY_MISMATCH';
    rows.push({projectionKey,candidateId,role,operationState,path:sourcePath,step:candidate.step || null,
      symbolNodeId:null,fileNodeId:reason ? null : file?.file_id ?? null,projectable:reason===null,
      notProjectableReason:reason,projectionLevel:reason ? null : 'FILE',
      visualRole:role==='MUST_CHANGE' && ['ALREADY_COMPLIANT','ALREADY_RENAMED'].includes(operationState) ? 'ALREADY_COMPLIANT' : role});
  }
  const roleIds: Record<string,string[]> = Object.fromEntries(roles.map(r=>[r,[]]));
  for (const row of rows) if (row.projectable && row.fileNodeId) roleIds[row.visualRole]?.push(row.fileNodeId);
  for (const role of roles) roleIds[role]=[...new Set(roleIds[role])];
  const matched = rows.filter(r=>r.projectable).length;
  return {schemaVersion:'akasha.ui_plan_projection.v2',planId:payload.planId || null,patchPlanId:payload.patchPlanId || null,
    packIdentity:identity,roles:roleIds,affectedFiles:[...new Set(rows.filter(r=>r.projectable).map(r=>r.fileNodeId))],
    candidateEvidence:collected,candidateProjections:rows,
    reconciliation:{requestedCandidateProjections:rows.length,matchedSymbolProjections:0,matchedFileProjections:matched,
      explicitlyNonprojectable:rows.length-matched,unexplainedUnmatched:0}};
}

export function projectPlanForRunRoot(payload: any, runRoot: string | null, expectedCommit: string | null): any {
  if (!runRoot) return projectPlanCandidates(payload,[],'RENDER_PACK_NOT_AVAILABLE');
  try {
    const root=path.join(runRoot,'render-pack','v1');
    const physicalRoot=fs.realpathSync(runRoot);
    for (const name of ['render_pack_manifest.v1.json','render_file_tiles.ndjson']) {
      const rel=path.relative(physicalRoot,fs.realpathSync(path.join(root,name)));
      if (path.isAbsolute(rel)||rel==='..'||rel.startsWith('..'+path.sep)) return projectPlanCandidates(payload,[],'RENDER_PACK_PATH_OUTSIDE_RUN_ROOT');
    }
    const raw=fs.readFileSync(path.join(root,'render_pack_manifest.v1.json'));
    const manifest=JSON.parse(raw.toString('utf8'));
    if (manifest.schemaVersion!=='akasha.render_pack_manifest.v1') return projectPlanCandidates(payload,[],'RENDER_PACK_INVALID');
    if (!expectedCommit || manifest.sourceCommit!==expectedCommit) return projectPlanCandidates(payload,[],'RENDER_PACK_SOURCE_COMMIT_MISMATCH');
    const section=array(manifest.sections).find(s=>s.path==='render_file_tiles.ndjson');
    if (!section) return projectPlanCandidates(payload,[],'RENDER_FILE_SECTION_UNAVAILABLE');
    const bytes=fs.readFileSync(path.join(root,'render_file_tiles.ndjson'));
    const digest=createHash('sha256').update(bytes).digest('hex').toUpperCase();
    if (digest!==section.sha256) return projectPlanCandidates(payload,[],'RENDER_FILE_SECTION_SHA_MISMATCH');
    const tiles=bytes.toString('utf8').split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line));
    return projectPlanCandidates(payload,tiles,null,{manifestSha256:createHash('sha256').update(raw).digest('hex').toUpperCase(),fileTilesSha256:digest,sourceCommit:manifest.sourceCommit});
  } catch { return projectPlanCandidates(payload,[],'RENDER_PACK_NOT_AVAILABLE_OR_INVALID'); }
}
