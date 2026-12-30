/** Exact-state consent. This module never starts a tool or loads project code. */
import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {PublicIntentRefusal, schemaErrors, type PublicSchema} from "./public-operation-schema-v1";

export const RUST_TRUST_SCOPE = "EXACT_REPOSITORY_STATE" as const;
const POLICY = "akasha.rust_project_trust.v1";
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").toUpperCase();
export const PUBLIC_RUST_AUTHORIZATION_SCHEMA: PublicSchema = {
  type:"object", additionalProperties:false, required:["expectedRepositoryIdentity","consent"],
  properties:{expectedRepositoryIdentity:{type:"string",pattern:"^[A-F0-9]{64}$"},consent:{type:"boolean"}}
};
export function assertRustAuthorizationInput(value:unknown):asserts value is {expectedRepositoryIdentity:string;consent:boolean} {
  const errors=schemaErrors(PUBLIC_RUST_AUTHORIZATION_SCHEMA,value);
  if(errors.length)throw new PublicIntentRefusal("RUST_AUTHORIZATION_INPUT_INVALID","Supply only expectedRepositoryIdentity and explicit boolean consent.",PUBLIC_RUST_AUTHORIZATION_SCHEMA);
}
export type TrustContext = {
  repositoryId:string; repositoryRoot:string; stateRoot:string; stateNamespace:string;
  repositoryIdentity:string; rustProjectRoot:string; analyzerProvenance:unknown;
};
type Authorization = {
  schemaVersion:typeof POLICY; authorizationId:string; repositoryId:string;
  repositoryRootIdentity:string; repositoryIdentityHash:string; rustProjectRoot:string;
  scope:typeof RUST_TRUST_SCOPE; permissionReason:string; authorizedAt:string;
  analyzerProvenance:unknown; stateNamespace:string; rustProjectLoadAuthorized:true;
};
const recordPath = (c:TrustContext):string => path.join(c.stateRoot,"manifest","trust.v0.json");
function read(c:TrustContext):Partial<Authorization> {
  try{return JSON.parse(fs.readFileSync(recordPath(c),"utf8"));}catch{return {};}
}
function rootIdentity(c:TrustContext):string{return digest(path.resolve(c.repositoryRoot));}
function namespaceIdentity(c:TrustContext):string{return digest(path.resolve(c.stateNamespace));}
export function rustTrustStatus(c:TrustContext) {
  const old=read(c);
  const current=old.schemaVersion===POLICY && old.rustProjectLoadAuthorized===true &&
    old.scope===RUST_TRUST_SCOPE && old.repositoryId===c.repositoryId &&
    old.repositoryRootIdentity===rootIdentity(c) && old.stateNamespace===namespaceIdentity(c) &&
    old.rustProjectRoot===c.rustProjectRoot && old.repositoryIdentityHash===c.repositoryIdentity &&
    digest(old.analyzerProvenance)===digest(c.analyzerProvenance);
  const status=current?"CURRENT":old.rustProjectLoadAuthorized===true?"STALE":"MISSING";
  return {status,scope:RUST_TRUST_SCOPE,
    previousAuthorizationId:old.authorizationId??null,
    previousRepositoryIdentity:old.repositoryIdentityHash??null,
    currentRepositoryIdentity:c.repositoryIdentity,
    invalidationReason:current?null:!old.rustProjectLoadAuthorized?"AUTHORIZATION_MISSING":
      old.repositoryIdentityHash!==c.repositoryIdentity?"REPOSITORY_IDENTITY_CHANGED":"AUTHORIZATION_SCOPE_OR_POLICY_CHANGED"};
}
export class RustTrustRefusal extends PublicIntentRefusal {
  requestId?:string;
  intentIdentity?:Record<string,unknown>;
  readonly projectLoadPerformed=false;
  readonly permissionProposal={kind:"AUTHORIZE_RUST_PROJECT_LOAD",requiresExplicitConsent:true,
    repositoryCodeMayExecute:true,risks:["build scripts","procedural macros"]};
  constructor(readonly authorizationState:ReturnType<typeof rustTrustStatus>) {
    super("RUST_PROJECT_LOAD_AUTHORIZATION_REQUIRED",authorizationState.status==="STALE"
      ?"The repository changed after Rust project loading was authorized."
      :"Rust project loading requires explicit authorization for the current repository state.");
  }
}
export function requireRustTrust(c:TrustContext):void {
  const status=rustTrustStatus(c);
  if(status.status!=="CURRENT")throw new RustTrustRefusal(status);
}
/** Two independent captures bracket record construction. Execution rechecks again. */
export function authorizeExactRustState(input:{expectedRepositoryIdentity:string;consent:boolean}, capture:()=>TrustContext) {
  const c=capture();
  if(input.consent!==true)throw new PublicIntentRefusal("RUST_PROJECT_LOAD_AUTHORIZATION_DECLINED","Rust project loading was not authorized.");
  if(input.expectedRepositoryIdentity!==c.repositoryIdentity)
    throw new PublicIntentRefusal("RUST_PROJECT_LOAD_AUTHORIZATION_STALE","The repository changed before authorization. Review the current state and approve again.");
  const relative=path.relative(c.repositoryRoot,c.stateRoot);
  if(relative===""||(!relative.startsWith(`..${path.sep}`)&&relative!==".."&&!path.isAbsolute(relative)))
    throw new PublicIntentRefusal("RUST_TRUST_STATE_ROOT_INSIDE_REPOSITORY","Authorization must be stored outside the target repository.");
  const old=read(c), status=rustTrustStatus(c);
  const record:Authorization={schemaVersion:POLICY,
    authorizationId:status.status==="CURRENT"&&old.authorizationId?old.authorizationId:`RUSTTRUST-${digest([POLICY,c.repositoryId,rootIdentity(c),namespaceIdentity(c),c.repositoryIdentity,c.rustProjectRoot,digest(c.analyzerProvenance)]).slice(0,32)}`,
    repositoryId:c.repositoryId,repositoryRootIdentity:rootIdentity(c),repositoryIdentityHash:c.repositoryIdentity,
    rustProjectRoot:c.rustProjectRoot,scope:RUST_TRUST_SCOPE,
    permissionReason:"Explicit consent to current-state Rust project loading; build scripts and procedural macros may execute.",
    authorizedAt:status.status==="CURRENT"&&old.authorizedAt?old.authorizedAt:new Date().toISOString(),
    analyzerProvenance:c.analyzerProvenance,stateNamespace:namespaceIdentity(c),rustProjectLoadAuthorized:true};
  const final=capture();
  if(digest(final)!==digest(c))throw new PublicIntentRefusal("RUST_PROJECT_LOAD_AUTHORIZATION_STALE","The repository or project context changed during authorization.");
  if(status.status!=="CURRENT"){
    fs.mkdirSync(path.dirname(recordPath(c)),{recursive:true});
    const tmp=`${recordPath(c)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp,JSON.stringify(record,null,2)+"\n",{mode:0o600});
    fs.renameSync(tmp,recordPath(c));
  }
  return {status:"RUST_PROJECT_LOAD_AUTHORIZED",authorizationId:record.authorizationId,
    repositoryIdentity:c.repositoryIdentity,scope:RUST_TRUST_SCOPE,projectLoadPerformed:false};
}
