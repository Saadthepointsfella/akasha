import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { forEachNdjsonStreamed } from "./ndjson-stream-writer-v0";
import { PublicIntentRefusal, assertIdentifier, assertPublicSchema, PUBLIC_PATH_SCHEMA, PUBLIC_TARGET_SCHEMA } from "./public-operation-schema-v1";

export type TargetBinding = { repo: string; repositoryId: string; stateRoot: string; indexId: string | null; runRoot: string | null };
export type ResolvedTarget = {
  targetRef: string; kind: "FILE" | "SYMBOL"; repositoryId: string; indexId: string | null;
  path: string; language: "typescript" | "python" | "rust"; name: string;
  canonicalSymbol: string | null; container: string | null; symbolId: string | null; fileId: string | null;
  line1Based: number | null; column1Based: number | null;
  sourceSha256: string; evidence: { artifact: string; row: number } | null;
};
const slash = (value: string): string => value.replaceAll("\\", "/");
const sha = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex").toUpperCase();
export function containedPublicPath(repo: string, relative: string, existing = true): string {
  assertPublicSchema(PUBLIC_PATH_SCHEMA, relative);
  const root = fs.realpathSync(repo);
  const absolute = path.resolve(root, relative);
  let cursor = absolute;
  while (!fs.existsSync(cursor) && cursor !== path.dirname(cursor)) cursor = path.dirname(cursor);
  const real = fs.realpathSync(cursor);
  const delta = path.relative(root, real);
  if (delta === ".." || delta.startsWith(`..${path.sep}`) || path.isAbsolute(delta)) throw new PublicIntentRefusal("REPOSITORY_PATH_OUTSIDE_ROOT", "Path escapes the bound repository.");
  if (existing && (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile())) throw new PublicIntentRefusal("TARGET_NOT_STRUCTURALLY_ACTIONABLE", "Target file does not exist in the bound repository.");
  return absolute;
}
function languageFor(relative: string): ResolvedTarget["language"] {
  if (/\.tsx?$/.test(relative)) return "typescript";
  if (/\.py$/.test(relative)) return "python";
  if (/\.rs$/.test(relative)) return "rust";
  throw new PublicIntentRefusal("TARGET_NOT_STRUCTURALLY_ACTIONABLE", "Core-4 currently supports TypeScript, Python, and Rust source targets.");
}
function targetFile(binding: TargetBinding, id: string): string {
  assertIdentifier("targetRef", id);
  return path.join(binding.stateRoot, "targets", `${id}.json`);
}
function targetIdentity(value: Omit<ResolvedTarget, "targetRef">): string {
  return `TARGET-${sha(JSON.stringify([value.repositoryId,value.kind,value.path,value.canonicalSymbol,value.symbolId])).slice(0,32)}`;
}
function store(binding: TargetBinding, value: Omit<ResolvedTarget, "targetRef">): ResolvedTarget {
  const targetRef = targetIdentity(value);
  const result: ResolvedTarget = { ...value, targetRef };
  const file = targetFile(binding,targetRef); fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,`${JSON.stringify(result,null,2)}\n`,"utf8");
  return result;
}
export function readResolvedTarget(binding: TargetBinding, targetRef: string, existingSource = true): ResolvedTarget {
  let value: ResolvedTarget;
  try { value=JSON.parse(fs.readFileSync(targetFile(binding,targetRef),"utf8")); }
  catch (error) { if(error instanceof PublicIntentRefusal)throw error;throw new PublicIntentRefusal("TARGET_REFERENCE_NOT_FOUND","Resolve the target in this repository first."); }
  if(value.repositoryId!==binding.repositoryId||value.targetRef!==targetRef)throw new PublicIntentRefusal("TARGET_REPOSITORY_MISMATCH","Target belongs to a different repository.");
  if(targetIdentity(value)!==targetRef)throw new PublicIntentRefusal("TARGET_IDENTITY_MISMATCH","Stored target identity no longer matches its reference; resolve again.");
  containedPublicPath(binding.repo,value.path,existingSource);
  // Target refs identify a source anchor, not permission to reuse frozen bytes.
  // Engines always rebuild identity/census/recipes at preview and recheck on execute.
  return value;
}
function publicView(row: ResolvedTarget): Record<string,unknown> {
  return {targetRef:row.targetRef,target:{kind:row.kind,...(row.kind==="FILE"?{path:row.path}:{targetRef:row.targetRef})},displayName:row.canonicalSymbol??row.path,language:row.language,kind:row.kind,canonicalIdentity:{path:row.path,symbolId:row.symbolId,fileId:row.fileId,name:row.name,container:row.container},location:{path:row.path,line1Based:row.line1Based,column1Based:row.column1Based},evidence:row.evidence};
}
export function resolvePublicTarget(binding: TargetBinding, input: any): Record<string,any> {
  const selection=input?.selection;
  const selectedTarget=selection?.canonicalTarget;
  const requested=input?.target??(selection ? selection.kind==="file"
    ?{kind:"FILE",path:selection.path??selectedTarget?.path}
    :{kind:"SYMBOL_QUERY",path:selection.path??selectedTarget?.path,symbolName:selectedTarget?.canonicalSymbol??selection.displayName,...(input.line1Based?{line1Based:input.line1Based}:{})}
    :{kind:"SYMBOL_QUERY",path:input?.path,symbolName:input?.symbolName,...(input?.line1Based?{line1Based:input.line1Based}:{})});
  assertPublicSchema(PUBLIC_TARGET_SCHEMA,requested);
  if(requested.kind==="SYMBOL")return {status:"TARGET_RESOLVED",...publicView(readResolvedTarget(binding,requested.targetRef))};
  const absolute=containedPublicPath(binding.repo,requested.path),language=languageFor(requested.path);
  const common={repositoryId:binding.repositoryId,indexId:binding.indexId,path:requested.path,language,sourceSha256:sha(fs.readFileSync(absolute))};
  if(requested.kind==="FILE")return {status:"TARGET_RESOLVED",...publicView(store(binding,{...common,kind:"FILE",name:path.posix.basename(requested.path),canonicalSymbol:null,container:null,symbolId:null,fileId:null,line1Based:null,column1Based:null,evidence:null}))};
  if(!binding.runRoot||!binding.indexId)throw new PublicIntentRefusal("INDEX_REQUIRED","Create a repository index before resolving a symbol.");
  const artifact=`language-substrate/${language}/merged/v1/language_symbols.ndjson`;
  const file=path.join(binding.runRoot,artifact);
  if(!fs.existsSync(file))return {status:"TARGET_NOT_STRUCTURALLY_ACTIONABLE",reason:"LANGUAGE_SYMBOL_INVENTORY_UNAVAILABLE",choices:[],shown:0,total:0};
  const rows:any[]=[];
  forEachNdjsonStreamed(file,(row,index)=>{if(slash(String(row.path??""))===requested.path)rows.push({...row,__row:index+1});});
  const byId=new Map(rows.map(row=>[row.symbolId,row]));
  const queryName=String(requested.symbolName),terminal=queryName.split(/::|\./).at(-1)!;
  const candidates:ResolvedTarget[]=[];
  const candidateRows:any[]=[];
  for(const row of rows){
    if(row.symbolName!==terminal)continue;
    const location=row.definitionLocation??row.sourceLocation;
    const line=Number(location?.startLine),column=Number(location?.startColumn);
    if(requested.line1Based&&line!==requested.line1Based)continue;
    let container:string|null=byId.get(row.parentSymbolId)?.symbolName??null;
    if(!container&&row.scipSymbol){
      const part=String(row.scipSymbol).split('/').at(-1)??"";
      const match=part.match(/^([^#]+)#/);if(match&&part.includes(`${terminal}(`))container=match[1]??null;
    }
    // Lexical Rust rows lack a parent ID. Do not invent one from proximity.
    // An explicit line-qualified query remains a usable native-provider anchor.
    const short=container?`${container}${language==="rust"?"::":"."}${terminal}`:terminal;
    if(queryName!==terminal&&!container&&language==="rust"&&!requested.line1Based)continue;
    const canonicalSymbol=language==="python"?`${requested.path.replace(/\.py$/,"").replaceAll("/",".")}.${short}`:short;
    // A suffix is not an identity match: NotA.run must not resolve A.run.
    if(queryName!==terminal&&queryName!==short&&queryName!==canonicalSymbol)continue;
    candidates.push(store(binding,{...common,kind:"SYMBOL",name:terminal,canonicalSymbol,container,symbolId:row.symbolId??null,fileId:row.fileId??null,line1Based:Number.isInteger(line)&&line>0?line:null,column1Based:Number.isInteger(column)&&column>0?column:null,evidence:{artifact,row:row.__row}}));
    candidateRows.push(row);
  }
  // At an exact Rust line anchor the lexical scan and rust-analyzer can each
  // report the same declaration. The merge folds such twins only for callables,
  // so struct/enum/trait/type/const/static rows arrive twice. rust-analyzer's
  // single definition is the identity; lexical rows carry none of their own.
  // Two rust-analyzer definitions, or a row from any other source, stay ambiguous.
  if(language==="rust"&&requested.line1Based&&candidates.length>1){
    const semantic=candidateRows.flatMap((row,index)=>row.scipSymbol?[index]:[]);
    const lexicalTwins=candidateRows.every(row=>row.scipSymbol||row.provenance?.adapterId==="rust-lexical-substrate-v0");
    if(semantic.length===1&&lexicalTwins)return {status:"TARGET_RESOLVED",...publicView(candidates[semantic[0]!]!)};
  }
  if(candidates.length!==1)return {status:candidates.length?"TARGET_AMBIGUOUS":"TARGET_NOT_STRUCTURALLY_ACTIONABLE",choices:candidates.slice(0,20).map(publicView),shown:Math.min(20,candidates.length),total:candidates.length};
  return {status:"TARGET_RESOLVED",...publicView(candidates[0]!)};
}
