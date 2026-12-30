"""Bounded, source-only Rust module/use identity. No Cargo or repository execution.

This is deliberately not rustc name resolution. Ambiguous configuration,
generated ownership, globs and alias cycles retain explicit unresolved results.
All locations and identities are repository-relative and codepoint-based.
"""
from __future__ import annotations

from dataclasses import dataclass
import fnmatch
import hashlib
import json
from pathlib import Path
import re
try:
    import tomllib
except ModuleNotFoundError as error:
    if error.name != 'tomllib':
        raise
    from _akasha_vendor import tomli as tomllib
from typing import Any

AUTHORITY = 'rust_module_identity_v1'


class RustModuleIdentityRefusal(RuntimeError):
    def __init__(self,code,detail):
        super().__init__(f'{code}: {detail}'); self.code=code; self.detail=detail


@dataclass(frozen=True)
class Token:
    value: str
    start: int
    end: int


def tokens(text: str) -> list[Token]:
    result = []
    i = 0
    while i < len(text):
        if text[i].isspace():
            i += 1
            continue
        if text.startswith('//', i):
            i = text.find('\n', i) if '\n' in text[i:] else len(text)
            continue
        if text.startswith('/*', i):
            depth = 1
            i += 2
            while i < len(text) and depth:
                if text.startswith('/*', i): depth += 1; i += 2
                elif text.startswith('*/', i): depth -= 1; i += 2
                else: i += 1
            continue
        start = i
        raw = re.match(r'(?:br|r)(#+)?"', text[i:])
        if raw:
            end = '"' + (raw.group(1) or '')
            finish = text.find(end, i + raw.end())
            i = len(text) if finish < 0 else finish + len(end)
        elif text[i] == '"' or text[i] == "'" and re.match(r"'(?:[^'\\]|\\.)'", text[i:]):
            quote = text[i]; i += 1
            while i < len(text):
                if text[i] == '\\': i += 2
                elif text[i] == quote: i += 1; break
                else: i += 1
        else:
            match = re.match(r'(?:r#)?[A-Za-z_][A-Za-z0-9_]*|::|->|=>|.', text[i:], re.S)
            i += len(match.group())
        result.append(Token(text[start:i], start, i))
    return result


def name(token: Token) -> str:
    return token.value.removeprefix('r#')


def use_leaves(items: list[Token]) -> list[dict[str, Any]]:
    """Flatten use trees while retaining the original segment token positions."""
    out = []
    def walk(index, prefix):
        parts = list(prefix)
        while index < len(items):
            token = items[index]
            if token.value == '{':
                index += 1
                while index < len(items) and items[index].value != '}':
                    index = walk(index, parts)
                    if index < len(items) and items[index].value == ',': index += 1
                    elif index < len(items) and items[index].value != '}': break
                return index + 1
            if token.value in {',', '}'}: break
            if token.value == 'as':
                alias = name(items[index+1]) if index+1 < len(items) else None
                out.append({'parts':parts, 'alias':alias}); return index+2
            if token.value != '::': parts.append(token)
            index += 1
        # `a::{self}` refers to a, not an item literally named self.
        if len(parts)>1 and name(parts[-1]) == 'self':
            out.append({'parts':parts[:-1], 'alias':name(parts[-2])})
        elif parts: out.append({'parts':parts, 'alias':name(parts[-1])})
        return index
    index = 0
    while index < len(items):
        nxt = walk(index, [])
        index = max(index+1, nxt)
        if index < len(items) and items[index].value == ',': index += 1
    return out


class ModuleGraph:
    def __init__(self, repo: Path, files: list[Path]):
        self.repo = repo.resolve()
        self.files = {p.relative_to(self.repo).as_posix(): p for p in files}
        self.crates: dict[str, dict] = {}
        self.modules: dict[str, list[dict]] = {}
        self.uses: list[dict] = []
        self.impls: list[dict] = []
        self.module_declarations: list[dict] = []
        self.declarations: dict[tuple[str,str], list[dict]] = {}
        self.regions: list[dict] = []
        self.issues: list[dict] = []
        self.texts: dict[str,str] = {}
        manifests = {}
        for relative, path in sorted(self.files.items()):
            if path.name != 'Cargo.toml': continue
            try: manifests[relative] = tomllib.loads(path.read_text(encoding='utf-8-sig'))
            except (ValueError,OSError) as error:
                self.issues.append({'path':relative,'reason':'CARGO_MANIFEST_UNRESOLVED','detail':type(error).__name__})
        workspaces = {p:v for p,v in manifests.items() if 'workspace' in v}
        self.manifests=manifests
        for relative, data in sorted(manifests.items()):
            package = data.get('package')
            if not package or not isinstance(package.get('name'),str): continue
            folder = Path(relative).parent
            owners=[]
            for wp, wd in workspaces.items():
                wf=Path(wp).parent
                try: member=folder.relative_to(wf).as_posix()
                except ValueError: continue
                members=wd['workspace'].get('members',[])
                excludes=wd['workspace'].get('exclude',[])
                if relative==wp or any(fnmatch.fnmatchcase(member,p) for p in members):
                    if not any(fnmatch.fnmatchcase(member,p) for p in excludes): owners.append(wp)
            workspace = sorted(owners,key=len,reverse=True)[0] if owners else relative
            lib=data.get('lib',{})
            roots=[]
            lib_path=(folder/lib.get('path','src/lib.rs')).as_posix()
            if lib_path in self.files: roots.append(('lib',lib.get('name',package['name'].replace('-','_')),lib_path))
            bins=data.get('bin',[])
            if not bins and (folder/'src/main.rs').as_posix() in self.files:
                bins=[{'name':package['name'],'path':'src/main.rs'}]
            for binary in bins:
                binary_name=binary.get('name',package['name'])
                file=(folder/binary.get('path','src/main.rs')).as_posix()
                if file in self.files: roots.append(('bin',binary_name.replace('-','_'),file))
            if package.get('autobins',True):
                for file in self.files:
                    prefix=(folder/'src/bin').as_posix()+'/'
                    if file.startswith(prefix):
                        tail=file[len(prefix):]
                        if '/' not in tail and tail.endswith('.rs'):
                            entry=('bin',Path(tail).stem.replace('-','_'),file)
                        elif tail.count('/')==1 and tail.endswith('/main.rs'):
                            entry=('bin',tail.split('/')[0].replace('-','_'),file)
                        else: continue
                        if entry not in roots: roots.append(entry)
            for kind, crate_name, file in roots:
                cid=f'{relative}#{kind}:{crate_name}@{file}'
                self.crates[cid]={'crateId':cid,'packageName':package['name'], 'libraryCrateName':crate_name if kind=='lib' else None,
                    'normalizedCrateName':crate_name,'crateRoot':file,'manifestPath':relative,'workspaceManifest':workspace,
                    'edition':str(workspaces.get(workspace,{}).get('workspace',{}).get('package',{}).get('edition','2015') if isinstance(package.get('edition'),dict) else package.get('edition','2015')),
                    'kind':kind,'manifest':data}
        for cid, crate in sorted(self.crates.items()):
            self._parse_file(cid, (), crate['crateRoot'], Path(crate['crateRoot']).parent, '', set())
        shape={'schemaVersion':'akasha.rust_module_graph.v1','crates':[{k:v for k,v in c.items() if k!='manifest'} for c in self.crates.values()],
            'modules':[{k:v for k,v in r.items() if k not in {'tokens'}} for r in self.regions],
            'files':[{'path':p,'sha256':hashlib.sha256(self.files[p].read_bytes()).hexdigest().upper()} for p in sorted(self.files) if p.endswith('.rs') or p.endswith('Cargo.toml')],
            'issues':self.issues}
        self.payload=shape
        self.sha=hashlib.sha256(json.dumps(shape,sort_keys=True,separators=(',',':')).encode()).hexdigest().upper()

    @staticmethod
    def mid(crate: str, segments: tuple[str,...]) -> str:
        return 'crate::<' + crate + '>' + (('::'+'::'.join(segments)) if segments else '')

    def _parse_file(self, crate, segments, file, child_dir, uncertain, active):
        if file in active:
            self.issues.append({'path':file,'reason':'MODULE_FILE_CYCLE'}); return
        if file not in self.files: return
        text=self.files[file].read_text(encoding='utf-8-sig'); self.texts[file]=text
        ts=tokens(text)
        self._scope(crate,segments,file,child_dir,ts,0,len(ts),0,len(text),uncertain,active|{file})

    def _scope(self,crate,segments,file,child_dir,ts,a,b,start,end,uncertain,active):
        mid=self.mid(crate,segments)
        region={'moduleId':mid,'crateId':crate,'segments':list(segments),'path':file,'start':start,'end':end,'uncertain':uncertain}
        self.modules.setdefault(mid,[]).append(region); self.regions.append(region)
        i=a; attrs=[]
        while i<b:
            if ts[i].value=='#' and i+1<b and ts[i+1].value in {'[','!'}:
                j=i+1
                if ts[j].value=='!': j+=1
                if j<b and ts[j].value=='[':
                    close=self._close(ts,j,b,'[',']')
                    attribute=self.texts[file][ts[i].start:ts[close].end]
                    if ts[i+1].value=='!' and re.search(r'\bcfg(?:_attr)?\b',attribute):
                        uncertain='CFG_DEPENDENT_OWNERSHIP'
                        region['uncertain']=uncertain
                    else:
                        attrs.append(attribute)
                    i=close+1; continue
            item=i
            if ts[i].value=='pub':
                i+=1
                if i<b and ts[i].value=='(': i=self._close(ts,i,b,'(',')')+1
            while i<b and ts[i].value in {'unsafe','async','extern'}:
                i+=1
                if i<b and ts[i].value.startswith('"'): i+=1
            if i>=b: break
            kind=ts[i].value
            reason=uncertain or ('CFG_DEPENDENT_OWNERSHIP' if any(re.search(r'\bcfg(?:_attr)?\b',v) for v in attrs) else '')
            if kind=='mod' and i+2<b:
                module_name=name(ts[i+1]); next_token=ts[i+2]
                child_segments=segments+(module_name,)
                decl={'path':file,'moduleId':mid,'crateId':crate,'segments':list(segments),'token':ts[i+1],
                    'childId':self.mid(crate,child_segments),'uncertain':reason,'attributes':list(attrs),'inline':next_token.value=='{',
                    'pathBase':(Path(file).parent if start==0 else child_dir).as_posix()}
                self.module_declarations.append(decl)
                if next_token.value=='{':
                    close=self._close(ts,i+2,b,'{','}')
                    self._scope(crate,child_segments,file,child_dir/module_name,ts,i+3,close,next_token.end,ts[close].start,reason,active)
                    i=close+1
                else:
                    path_attrs=[v for v in attrs if re.search(r'\bpath\b',v)]
                    candidates=[]
                    if path_attrs:
                        literal=re.fullmatch(r'#\[\s*path\s*=\s*"([^"\\]+)"\s*\]',path_attrs[0]) if len(path_attrs)==1 else None
                        if literal:
                            # File scope #[path] is relative to source's directory;
                            # inline module scope uses that module's directory.
                            base=Path(file).parent if start==0 else child_dir
                            target=(self.repo/base/literal.group(1)).resolve()
                            try: relative=target.relative_to(self.repo).as_posix()
                            except ValueError: relative=''
                            if relative in self.files: candidates=[relative]
                            attribute_start=self.texts[file].rfind(path_attrs[0],0,ts[i+1].start)
                            decl['pathLiteral']={'value':literal.group(1),'start':attribute_start+literal.start(1),'end':attribute_start+literal.end(1)}
                        if not candidates: decl['uncertain']='PATH_ATTRIBUTE_UNRESOLVED'
                    else:
                        candidates=[p.as_posix() for p in (child_dir/(module_name+'.rs'),child_dir/module_name/'mod.rs') if p.as_posix() in self.files]
                    if len(candidates)!=1:
                        decl['uncertain']=decl['uncertain'] or 'MODULE_FILE_AMBIGUOUS_OR_MISSING'
                    for target in candidates:
                        new_dir=Path(target).parent if Path(target).name=='mod.rs' or path_attrs else Path(target).with_suffix('')
                        self._parse_file(crate,child_segments,target,new_dir,decl['uncertain'],active)
                    i+=3
            elif kind=='use':
                j=i+1
                while j<b and ts[j].value!=';': j+=1
                for leaf in use_leaves(ts[i+1:j]):
                    self.uses.append({**leaf,'path':file,'moduleId':mid,'crateId':crate,'segments':list(segments),
                        'start':ts[item].start,'end':ts[j].end if j<b else end,'public':ts[item].value=='pub','uncertain':reason})
                i=j+1
            else:
                if kind in {'struct','enum','trait','fn','type','const','static','union'} and i+1<b:
                    symbol=name(ts[i+1]); self.declarations.setdefault((mid,symbol),[]).append({
                        'path':file,'token':ts[i+1],'kind':kind,'uncertain':reason,'identity':mid+'::'+symbol})
                # Skip the whole item body (not only one statement in a function).
                j=i
                while j<b and ts[j].value not in {';','{'}: j+=1
                if kind=='impl': self.impls.append({**region,'parts':ts[i+1:j],'uncertain':reason})
                i=self._close(ts,j,b,'{','}')+1 if j<b and ts[j].value=='{' else j+1
            attrs=[]

    @staticmethod
    def _close(ts,index,end,left,right):
        depth=0
        for j in range(index,end):
            if ts[j].value==left: depth+=1
            elif ts[j].value==right:
                depth-=1
                if depth==0: return j
        return end-1

    def containing(self,path,offset):
        rows=[r for r in self.regions if r['path']==path and r['start']<=offset<r['end']]
        if not rows: return None
        depth=max(len(r['segments']) for r in rows)
        rows=[r for r in rows if len(r['segments'])==depth]
        return rows[0] if len(rows)==1 and not rows[0]['uncertain'] else None

    def owned(self,mid):
        rows=self.modules.get(mid,[])
        return len(rows)==1 and not rows[0]['uncertain']

    def external_crates(self,owner,spelling):
        """Exact local Cargo dependency bindings, not a workspace-name allowlist."""
        tables=[owner['manifest'].get(key,{}) for key in ('dependencies','dev-dependencies')]
        workspace=self.manifests.get(owner['workspaceManifest'],{}).get('workspace',{})
        targets=[]
        for table in tables:
            for key,value in table.items():
                if not isinstance(value,dict): continue  # External registry source is not owned proof.
                dep=value
                base=Path(owner['manifestPath']).parent
                if value.get('workspace'):
                    dep=workspace.get('dependencies',{}).get(key,{})
                    base=Path(owner['workspaceManifest']).parent
                if not isinstance(dep,dict) or not isinstance(dep.get('path'),str): continue
                target=(self.repo/base/dep['path']/'Cargo.toml').resolve()
                try: relative=target.relative_to(self.repo).as_posix()
                except ValueError: continue
                for crate in self.crates.values():
                    if crate['kind']!='lib' or crate['manifestPath']!=relative: continue
                    binding=key.replace('-','_') if dep.get('package') and key!=dep['package'] else crate['normalizedCrateName']
                    if binding==spelling: targets.append(crate)
        # Duplicate workspace crate names never provide unique source authority,
        # even if one path was selected by an unqualified spelling.
        identities={c['crateId']:c for c in targets}
        return list(identities.values())

    def resolve(self,region,parts,seen=()):
        parsed='::'.join(parts)
        def unknown(reason): return {'status':'UNKNOWN','reason':reason,'parsedPath':parsed,'resolution':[]}
        if not region or region.get('uncertain'): return unknown((region or {}).get('uncertain') or 'CONTAINING_MODULE_UNRESOLVED')
        if not parts or '*' in parts: return unknown('GLOB_DEPENDENT_RESOLUTION')
        cid=region['crateId']; segments=tuple(region['segments']); index=0
        if parts[0]=='crate': segments=(); index=1
        elif parts[0]=='self': index=1
        elif parts[0]=='super':
            while index<len(parts) and parts[index]=='super':
                if not segments: return unknown('SUPER_ABOVE_CRATE_ROOT')
                segments=segments[:-1]; index+=1
        else:
            # Resolve a local module or explicit local import before extern names.
            mid=self.mid(cid,segments)
            local=self.mid(cid,segments+(parts[0],))
            aliases=[u for u in self.uses if u['moduleId']==mid and u['alias']==parts[0]]
            if local not in self.modules and not aliases:
                owner=self.crates[cid]
                extern=self.external_crates(owner,parts[0])
                if len(extern)==1: cid=extern[0]['crateId']; segments=(); index=1
                elif len(extern)>1: return unknown('WORKSPACE_CRATE_NAME_AMBIGUOUS')
                elif owner['edition']=='2015' and self.owned(self.mid(cid,(parts[0],))): segments=()
        trail=[f'{parts[0]} -> {self.mid(cid,segments)}']; module_steps=[]
        remaining=parts[index:]
        mid=self.mid(cid,segments)
        for pos,segment in enumerate(remaining):
            if not self.owned(mid): return unknown('MODULE_OWNER_UNRESOLVED')
            child=self.mid(cid,segments+(segment,))
            if child in self.modules:
                if not self.owned(child): return unknown('MODULE_OWNER_AMBIGUOUS')
                mid=child; segments=segments+(segment,); trail.append(f'{segment} -> {mid}'); module_steps.append([index+pos,mid]); continue
            declarations=self.declarations.get((mid,segment),[])
            if declarations:
                if len(declarations)!=1 or declarations[0]['uncertain']: return unknown('DECLARATION_CONFIGURATION_AMBIGUOUS')
                identity=declarations[0]['identity']; trail.append(f'{segment} -> {identity}')
                # Module movement only needs the resolved declaration prefix;
                # this does NOT claim to resolve its associated method/type.
                return {'status':'RESOLVED','identity':identity,'moduleIdentity':mid,'parsedPath':parsed,'resolution':trail,
                        'path':declarations[0]['path'],'unresolvedAssociatedSuffix':remaining[pos+1:],'moduleSteps':module_steps}
            aliases=[u for u in self.uses if u['moduleId']==mid and u['alias']==segment]
            if len(aliases)!=1:
                return unknown('ALIAS_AMBIGUOUS' if aliases else 'PATH_BINDING_UNRESOLVED')
            alias=aliases[0]; key=(mid,segment)
            if key in seen: return unknown('ALIAS_REEXPORT_CYCLE')
            if alias['uncertain']: return unknown(alias['uncertain'])
            resolved=self.resolve(alias,[name(t) for t in alias['parts']],seen+(key,))
            if resolved['status']!='RESOLVED': return resolved
            suffix=remaining[pos+1:]
            if suffix and resolved['identity']==resolved['moduleIdentity']:
                owned=self.modules[resolved['moduleIdentity']][0]
                resolved=self.resolve(owned,['self',*suffix],seen+(key,))
                if resolved['status']!='RESOLVED': return resolved
            return {**resolved,'parsedPath':parsed,'resolution':trail+[f'alias {segment}']+resolved['resolution'],
                    'moduleSteps':module_steps,'unresolvedAssociatedSuffix':suffix}
        return {'status':'RESOLVED','identity':mid,'moduleIdentity':mid,'parsedPath':parsed,'resolution':trail,'path':self.modules[mid][0]['path'],'moduleSteps':module_steps} if self.owned(mid) else unknown('MODULE_OWNER_UNRESOLVED')

    def target_module(self,path,symbol):
        candidates=[r for r in self.regions if r['path']==path and r['start']==0 and not r['uncertain'] and self.owned(r['moduleId'])]
        if len(candidates)!=1: return None
        row=candidates[0]
        declarations=self.declarations.get((row['moduleId'],symbol),[])
        return row if len(declarations)==1 and not declarations[0]['uncertain'] else None


def identity_contract_error(universe: dict, language: str | None = None) -> str | None:
    """Defense against replay of formerly executable spelling-only Rust packs."""
    if not universe and language=='rust': return 'LEGACY_RUST_MOVE_IDENTITY_UNPROVEN'
    if universe.get('operationFamily')!='MOVE_SYMBOL_OR_FILE': return None
    rust=language=='rust' or universe.get('builder','').startswith('rust_')
    if not rust: return None
    if not universe.get('candidates'): return 'LEGACY_RUST_MOVE_IDENTITY_UNPROVEN'
    for row in universe.get('candidates',[]):
        status=row.get('status')
        if status=='UNKNOWN':
            if row.get('textualEditRequired') or row.get('edit'): return 'RUST_MOVE_UNKNOWN_HAS_EDIT'
            continue
        proofs=[e for e in row.get('semanticEvidence',[]) if e.get('authority')==AUTHORITY]
        if status=='DO_NOT_TOUCH': proofs=[e for e in row.get('negativeEvidence',[]) if e.get('authority')==AUTHORITY]
        if not proofs: return 'LEGACY_RUST_MOVE_IDENTITY_UNPROVEN'
        for proof in proofs:
            if not all(proof.get(k) for k in ('targetIdentity','resolvedIdentity','containingModule','resolution','moduleGraphSha256')):
                return 'RUST_MOVE_IDENTITY_EVIDENCE_INCOMPLETE'
            equal=proof['targetIdentity']==proof['resolvedIdentity']
            if equal != (status=='MUST_CHANGE') or proof.get('identityEqual')!=equal:
                return 'RUST_MOVE_IDENTITY_EVIDENCE_CONFLICT'
    return None
