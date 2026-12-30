from __future__ import annotations

"""Operation-aware MOVE_SYMBOL_OR_FILE candidate universes.

Construction is deterministic and independent of language-server positives.
Providers may adjudicate candidates, but provider silence never removes one.
"""

import ast
import hashlib
import json
import posixpath
import re
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

from akasha_candidate_universe_v0 import canonical_json, digest, execution_gate, make_universe, receipt_fields, reconcile_program_boundary
from akasha_path_lifecycle_v0 import PathLifecycleRefusal, make_path_action, preflight_patch_inputs
from akasha_repository_path_v1 import python_module_name
from akasha_raw_recipe_v0 import compile_raw_recipe, deterministic_pack_sha, frozen_execution_readiness, sha_bytes
from akasha_validation_plan_v0 import validate_validation_plan
from rust_call_candidate_universe_v0 import mask_rust_non_code
from rust_move_module_identity_v1 import ModuleGraph, AUTHORITY, name as rust_name, tokens as rust_tokens


@dataclass(frozen=True)
class MoveContext:
    language: str
    target_semantic_id: str
    source_path: str
    destination_path: str
    old_module: str
    new_module: str
    symbol: str


class MoveCandidateUniversePlugin(Protocol):
    language: str

    def build_move_candidate_universe(
        self, repo: Path, context: MoveContext, *, provider_positives: set[str] | None = None,
        provider_evidence_supplied: bool = False,
    ) -> dict[str, Any]: ...


def _tracked(repo: Path, suffixes: tuple[str, ...]) -> list[Path]:
    top = subprocess.run(
        ["git", "-c", f"safe.directory={repo.resolve()}", "rev-parse", "--show-toplevel"], cwd=repo,
        text=True, encoding="utf-8", errors="replace", capture_output=True,
    )
    owns_git_boundary = top.returncode == 0 and Path(top.stdout.strip()).resolve() == repo.resolve()
    result = subprocess.run(
        ["git", "-c", f"safe.directory={repo.resolve()}", "ls-files"], cwd=repo,
        text=True, encoding="utf-8", errors="replace", capture_output=True,
    ) if owns_git_boundary else None
    names = result.stdout.splitlines() if result is not None and result.returncode == 0 else []
    paths = [repo / name for name in names if name.endswith(suffixes)]
    return sorted(paths if paths else [p for p in repo.rglob("*") if p.is_file() and p.name.endswith(suffixes)])


def _tracked_containing(repo: Path, suffixes: tuple[str, ...], needles: tuple[str, ...]) -> list[Path]:
    """Use the tracked-source index to select files capable of containing a candidate."""
    top = subprocess.run(
        ["git", "-c", f"safe.directory={repo.resolve()}", "rev-parse", "--show-toplevel"], cwd=repo,
        text=True, encoding="utf-8", errors="replace", capture_output=True,
    )
    if top.returncode != 0 or Path(top.stdout.strip()).resolve() != repo.resolve():
        return [p for p in _tracked(repo, suffixes) if any(n in p.read_text(encoding="utf-8", errors="replace") for n in needles)]
    names: set[str] = set()
    for needle in needles:
        result = subprocess.run(
            ["git", "-c", f"safe.directory={repo.resolve()}", "grep", "-l", "-I", "-F", "-e", needle, "--"],
            cwd=repo, text=True, encoding="utf-8", errors="replace", capture_output=True,
        )
        if result.returncode in {0, 1}:
            names.update(row for row in result.stdout.splitlines() if row.endswith(suffixes))
        else:
            return [p for p in _tracked(repo, suffixes) if any(n in p.read_text(encoding="utf-8", errors="replace") for n in needles)]
    return sorted(repo / name for name in names)


def _pos(text: str, offset: int) -> dict[str, int]:
    before = text[:offset]
    return {"line": before.count("\n"), "character": len(before.rsplit("\n", 1)[-1])}


def _span(text: str, start: int, end: int) -> dict[str, Any]:
    return {"start": _pos(text, start), "end": _pos(text, end)}


def _candidate_id(language: str, path: str, start: int, role: str) -> str:
    return "MOVE-" + hashlib.sha256(f"{language}\0{path}\0{start}\0{role}".encode()).hexdigest()[:20].upper()


def _row(*, language: str, path: str, span: dict[str, Any], start: int, kind: str,
         role: str, status: str, reason: str, textual: bool,
         semantic: list[dict[str, Any]], negative: list[dict[str, Any]] | None = None,
         disagreement: bool = False, edit: dict[str, Any] | None = None) -> dict[str, Any]:
    row = {
        "candidateId": _candidate_id(language, path, start, role), "path": path,
        "span": span, "syntacticKind": kind, "semanticEvidence": semantic,
        "negativeEvidence": negative or [],
        "ownershipEvidence": [{"authority": "git_tracked_source", "ownership": "SOURCE_OWNED_STATIC"}],
        "status": status, "reason": reason, "providerDisagreement": disagreement,
        "operationRole": role, "textualEditRequired": textual,
    }
    if edit is not None:
        row["edit"] = edit
    return row


def _root(repo: Path, c: MoveContext) -> dict[str, Any]:
    text = (repo / c.source_path).read_text(encoding="utf-8", errors="replace")
    return _row(
        language=c.language, path=c.source_path, span=_span(text, 0, min(1, len(text))), start=0,
        kind="source_declaration", role="DECLARATION_RELOCATION", status="MUST_CHANGE",
        reason="developer-selected source relocation", textual=True,
        semantic=[{"authority": "operation_context", "targetSemanticId": c.target_semantic_id}],
        edit={"sourcePath": c.source_path, "destinationPath": c.destination_path},
    )


def _finalize(repo: Path, c: MoveContext, candidates: list[dict[str, Any]], sources: list[str], builder: str, loaded: list[Path]) -> dict[str, Any]:
    unique = {row["candidateId"]: row for row in candidates}
    universe = make_universe(
        # Local checkout paths are deliberately excluded: identical source and
        # operation inputs must stamp identically on another machine.
        universe_id="move-" + hashlib.sha256(canonical_json(c.__dict__).encode()).hexdigest()[:20].upper(),
        operation_family="MOVE_SYMBOL_OR_FILE", target_semantic_id=c.target_semantic_id,
        builder=builder, candidates=list(unique.values()), candidate_sources=sources,
        boundary=reconcile_program_boundary(
            repo=repo, language=c.language, provider=builder,
            loaded_files=[path.relative_to(repo).as_posix() for path in loaded], needles=[c.old_module],
        ),
    )
    return universe


TS_MODULE = re.compile(r"(?P<prefix>\bfrom\s*|\bimport\s*\()(?P<quote>['\"])(?P<spec>[^'\"]+)(?P=quote)")
TS_NAMED = re.compile(r"\b(?:import|export)\s*(?:type\s*)?\{(?P<names>[^}]*)\}\s*from\s*['\"](?P<spec>[^'\"]+)['\"]", re.S)


def _ts_resolve(path: str, spec: str) -> str | None:
    if not spec.startswith("."):
        return None
    base = (Path(path).parent / spec).as_posix()
    parts: list[str] = []
    for part in base.split("/"):
        if part == ".." and parts: parts.pop()
        elif part not in {".", ""}: parts.append(part)
    return "/".join(parts)


class TypeScriptMoveAdapter:
    language = "typescript"

    def build_move_candidate_universe(self, repo: Path, c: MoveContext, *, provider_positives: set[str] | None = None, provider_evidence_supplied: bool = False) -> dict[str, Any]:
        provider_positives = provider_positives or set()
        rows = [_root(repo, c)]
        source_stem = c.source_path.rsplit(".", 1)[0]
        files = _tracked_containing(repo, (".ts", ".tsx"), (c.old_module, c.symbol))
        for path in files:
            rel = path.relative_to(repo).as_posix(); text = path.read_text(encoding="utf-8", errors="replace")
            relevant_lines: set[int] = set()
            for match in TS_MODULE.finditer(text):
                spec = match.group("spec"); start = match.start("spec"); resolved = _ts_resolve(rel, spec)
                plausible = spec.split("/")[-1] == c.old_module
                if not plausible: continue
                exact = resolved == source_stem
                statement_prefix = text[max(0, text.rfind("\n", 0, match.start()) + 1):match.start()]
                role = "REEXPORT_REWRITE" if re.search(r"\bexport\b", statement_prefix) else "IMPORT_PATH_REWRITE"
                key = f"{rel}:{_pos(text, start)['line'] + 1}:{role}"
                disagreement = provider_evidence_supplied and key not in provider_positives
                if exact:
                    relevant_lines.add(_pos(text, start)["line"] + 1)
                    new = spec[:-len(c.old_module)] + c.new_module
                    rows.append(_row(language=c.language, path=rel, span=_span(text, start, match.end("spec")), start=start,
                        kind="typescript_module_specifier", role=role, status="MUST_CHANGE", textual=True,
                        reason="module specifier resolves to moved source module",
                        semantic=[{"authority": "typescript_syntax_resolution", "resolvedModule": resolved}],
                        disagreement=disagreement, edit={"oldText": spec, "newText": new}))
                else:
                    rows.append(_row(language=c.language, path=rel, span=_span(text, start, match.end("spec")), start=start,
                        kind="typescript_module_specifier", role="DO_NOT_TOUCH", status="DO_NOT_TOUCH", textual=False,
                        reason="module specifier positively resolves to another module",
                        semantic=[{"authority": "typescript_syntax_resolution", "resolvedModule": resolved}],
                        negative=[{"authority": "typescript_module_resolution", "kind": "positive_alternate_module", "resolvedModule": resolved}]))
            if relevant_lines:
                lines = text.splitlines(keepends=True)
                offsets: list[int] = []
                running = 0
                for value in lines:
                    offsets.append(running); running += len(value)
                for line_no, line in enumerate(lines, 1):
                    if line_no in relevant_lines or not re.search(r"\b" + re.escape(c.symbol) + r"\b", line): continue
                    offset = offsets[line_no - 1] + line.index(c.symbol)
                    rows.append(_row(language=c.language, path=rel, span=_span(text, offset, offset + len(c.symbol)), start=offset,
                        kind="typescript_bound_identifier", role="REFERENCE_NO_TEXT_CHANGE", status="MUST_CHANGE", textual=False,
                        reason="identifier is in a file positively importing the moved declaration",
                        semantic=[{"authority": "typescript_import_binding", "symbol": c.symbol}]))
            if rel == c.source_path:
                # Static self-references move with the source file but need no
                # textual rewrite. They remain first-class semantic participants.
                for match in re.finditer(r"\b" + re.escape(c.symbol) + r"\b", text):
                    rows.append(_row(language=c.language, path=rel, span=_span(text, match.start(), match.end()), start=match.start(),
                        kind="typescript_source_local_reference", role="REFERENCE_NO_TEXT_CHANGE", status="MUST_CHANGE", textual=False,
                        reason="source-local symbol reference moves with its declaration",
                        semantic=[{"authority": "typescript_source_syntax", "symbol": c.symbol}]))
            for match in re.finditer(r"['\"]([^'\"]*" + re.escape(c.old_module) + r"[^'\"]*)['\"]", text):
                if any(row["path"] == rel and row["span"]["start"] == _pos(text, match.start(1)) for row in rows): continue
                value = match.group(1)
                if value == c.old_module or value.endswith("/" + c.old_module):
                    rows.append(_row(language=c.language, path=rel, span=_span(text, match.start(1), match.end(1)), start=match.start(1),
                        kind="dynamic_module_string", role="UNKNOWN", status="UNKNOWN", textual=False,
                        reason="string-based module reference is not statically linked", semantic=[]))
        return _finalize(repo, c, rows, ["tracked_typescript_syntax", "module_specifier_resolution", "import_binding_census", "dynamic_string_census"], "typescript_move_candidate_universe_v0", files)


class PythonMoveAdapter:
    language = "python"

    def build_move_candidate_universe(self, repo: Path, c: MoveContext, *, provider_positives: set[str] | None = None, provider_evidence_supplied: bool = False) -> dict[str, Any]:
        provider_positives = provider_positives or set(); rows = [_root(repo, c)]
        files = _tracked_containing(repo, (".py",), (c.old_module, c.symbol))
        for path in files:
            rel = path.relative_to(repo).as_posix(); text = path.read_text(encoding="utf-8", errors="replace")
            try: tree = ast.parse(text, filename=rel)
            except SyntaxError:
                rows.append(_row(language=c.language, path=rel, span=_span(text, 0, min(1, len(text))), start=0,
                    kind="unparsed_python_source", role="UNKNOWN", status="UNKNOWN", textual=False,
                    reason="Python syntax could not be parsed", semantic=[])); continue
            imported: set[str] = set(); import_lines: set[int] = set()
            starts=[]; off=0
            for line in text.splitlines(keepends=True): starts.append(off); off += len(line)
            for node in ast.walk(tree):
                module = node.module if isinstance(node, ast.ImportFrom) else None
                aliases = node.names if isinstance(node, (ast.ImportFrom, ast.Import)) else []
                if isinstance(node, ast.Import):
                    for alias in aliases:
                        if alias.name == c.old_module:
                            imported.add(alias.asname or alias.name.split(".")[0]); import_lines.add(node.lineno)
                            start = starts[node.lineno-1] + text.splitlines()[node.lineno-1].index(c.old_module)
                            rows.append(_row(language=c.language, path=rel, span=_span(text,start,start+len(c.old_module)), start=start,
                                kind="python_import", role="IMPORT_PATH_REWRITE", status="MUST_CHANGE", textual=True,
                                reason="absolute import names moved module", semantic=[{"authority":"python_ast","module":alias.name}],
                                disagreement=provider_evidence_supplied and f"{rel}:{node.lineno}" not in provider_positives,
                                edit={"oldText":c.old_module,"newText":c.new_module}))
                elif isinstance(node, ast.ImportFrom):
                    absolute = module or ""
                    if node.level:
                        module_name = python_module_name(repo, rel)
                        package = module_name.split(".") if rel.endswith("/__init__.py") else module_name.split(".")[:-1]
                        base = package[:max(0, len(package)-node.level+1)]
                        absolute = ".".join([*base, module or ""]).strip(".")
                    if absolute == c.old_module:
                        imported.update(alias.asname or alias.name for alias in aliases); import_lines.add(node.lineno)
                        line_text=text.splitlines()[node.lineno-1]; local=line_text.index(module or c.old_module.split(".")[-1]); start=starts[node.lineno-1]+local
                        old_text=module or c.old_module.split(".")[-1]; new_text=c.new_module if not node.level else c.new_module.split(".")[-1]
                        rows.append(_row(language=c.language,path=rel,span=_span(text,start,start+len(old_text)),start=start,
                            kind="python_from_import",role="REEXPORT_REWRITE" if rel.endswith("/__init__.py") else "IMPORT_PATH_REWRITE",status="MUST_CHANGE",textual=True,
                            reason="from-import resolves to moved module",semantic=[{"authority":"python_ast","absoluteModule":absolute}],
                            disagreement=provider_evidence_supplied and f"{rel}:{node.lineno}" not in provider_positives,
                            edit={"oldText":old_text,"newText":new_text}))
                    elif any(".".join(filter(None, (absolute, alias.name))) == c.old_module for alias in aliases):
                        line_text=text.splitlines()[node.lineno-1]; start=starts[node.lineno-1]+max(0,line_text.rfind(c.old_module.split(".")[-1]))
                        rows.append(_row(language=c.language,path=rel,span=_span(text,start,start+len(c.old_module.split(".")[-1])),start=start,
                            kind="python_submodule_import",role="UNKNOWN",status="UNKNOWN",textual=False,
                            reason="from-import binds the moved module object; its attribute uses are not rewritten",semantic=[]))
                    elif absolute.split(".")[-1:] == c.old_module.split(".")[-1:]:
                        line_text=text.splitlines()[node.lineno-1]; token=module or c.old_module.split(".")[-1]
                        local=max(0,line_text.find(token)); start=starts[node.lineno-1]+local
                        rows.append(_row(language=c.language,path=rel,span=_span(text,start,start+len(token)),start=start,
                            kind="python_from_import",role="DO_NOT_TOUCH",status="DO_NOT_TOUCH",textual=False,
                            reason="import positively resolves to a different absolute module",
                            semantic=[{"authority":"python_ast","absoluteModule":absolute}],
                            negative=[{"authority":"python_import_resolution","kind":"positive_alternate_module","absoluteModule":absolute}]))
                if isinstance(node, ast.Constant) and isinstance(node.value,str) and c.old_module in node.value and node.lineno not in import_lines:
                    start=starts[node.lineno-1]+max(0,text.splitlines()[node.lineno-1].find(c.old_module))
                    rows.append(_row(language=c.language,path=rel,span=_span(text,start,start+len(c.old_module)),start=start,
                        kind="python_dynamic_module_string",role="UNKNOWN",status="UNKNOWN",textual=False,
                        reason="runtime string may name moved module",semantic=[]))
            for node in ast.walk(tree):
                if isinstance(node, ast.Name) and node.id in imported and node.lineno not in import_lines:
                    start=starts[node.lineno-1]+node.col_offset
                    rows.append(_row(language=c.language,path=rel,span=_span(text,start,start+len(node.id)),start=start,
                        kind="python_bound_name",role="REFERENCE_NO_TEXT_CHANGE",status="MUST_CHANGE",textual=False,
                        reason="name is bound by import from moved module",semantic=[{"authority":"python_ast_binding","localName":node.id}]))
        return _finalize(repo,c,rows,["tracked_python_ast","relative_import_resolution","bound_name_census","dynamic_import_string_census"],"python_move_candidate_universe_v0",files)


RUST_USE = re.compile(r"\b(?P<pub>pub\s+)?use\s+(?P<body>[^;]+);", re.S)


class RustMoveAdapter:
    language = "rust"

    def build_move_candidate_universe(self, repo: Path, c: MoveContext, *, provider_positives: set[str] | None = None, provider_evidence_supplied: bool = False,
                                    provider_identities: dict[str,str] | None = None) -> dict[str, Any]:
        # Provider omission is not disagreement. Explicit alternate identities
        # are reconciled below; a positive site set never defines membership.
        graph=ModuleGraph(repo, _tracked(repo,('.rs','Cargo.toml')))
        target=graph.target_module(c.source_path,c.symbol)
        target_id=target['moduleId'] if target else None
        static_owner=next((d for d in graph.module_declarations if d['childId']==target_id and d.get('pathLiteral')),None)
        rows=[]

        def evidence(owner,resolved):
            return {'authority':AUTHORITY,'schemaVersion':'akasha.rust_move_identity.v1',
                'targetIdentity':target_id,'resolvedIdentity':resolved.get('moduleIdentity'),
                'resolvedSymbolIdentity':resolved.get('identity'),
                'identityEqual':resolved.get('moduleIdentity')==target_id,
                'containingModule':(owner or {}).get('moduleId'),
                'parsedPath':resolved.get('parsedPath'), 'resolution':resolved.get('resolution',[]),
                'moduleGraphSha256':graph.sha}

        def emit(path,start,end,role,owner,resolved,edit=None,kind='rust_use_path'):
            text=(repo/path).read_text(encoding='utf-8-sig')
            if not target_id or resolved['status']!='RESOLVED':
                status='UNKNOWN'; reason=resolved.get('reason') or 'TARGET_MODULE_IDENTITY_UNRESOLVED'; proof=[]
            else:
                equal=resolved['moduleIdentity']==target_id
                status='MUST_CHANGE' if equal else 'DO_NOT_TOUCH'
                reason='resolved module identity equals selected owner' if equal else 'resolved positive alternate module owner'
                proof=[evidence(owner,resolved)]
            row=_row(language='rust',path=path,span=_span(text,start,end),start=start,kind=kind,role=role,status=status,
                textual=status=='MUST_CHANGE' and edit is not None,reason=reason,
                semantic=proof,negative=proof if status=='DO_NOT_TOUCH' else [],
                edit=edit if status=='MUST_CHANGE' else None)
            provider=(provider_identities or {}).get(f"{path}:{_pos(text,start)['line']+1}")
            if provider:
                row['semanticEvidence'].append({'authority':'native_provider_module_identity','resolvedIdentity':provider})
                if resolved.get('moduleIdentity')!=provider:
                    row.update(status='UNKNOWN',reason='PROVIDER_LOCAL_IDENTITY_DISAGREEMENT',providerDisagreement=True,textualEditRequired=False,negativeEvidence=[])
                    row.pop('edit',None)
            rows.append(row)
            return row

        root_text=(repo/c.source_path).read_text(encoding='utf-8-sig')
        emit(c.source_path,0,min(1,len(root_text)),'DECLARATION_RELOCATION',target,
            {'status':'RESOLVED','moduleIdentity':target_id,'identity':target_id,'parsedPath':c.source_path,
             'resolution':['Cargo root -> declared module -> selected source declaration']} if target else
            {'status':'UNKNOWN','reason':'TARGET_MODULE_IDENTITY_UNRESOLVED'},
            {'sourcePath':c.source_path,'destinationPath':c.destination_path},'source_declaration')
        covered={}
        for use in graph.uses:
            parts=[rust_name(t) for t in use['parts']]
            resolved=graph.resolve(use,parts)
            relevant=c.old_module in parts or c.symbol in parts or resolved.get('moduleIdentity')==target_id and target_id is not None
            if not relevant: continue
            path=use['path']; covered.setdefault(path,[]).append((use['start'],use['end']))
            # Shared group prefixes generate one recipe but leaf-specific evidence.
            target_steps=[index for index,mid in resolved.get('moduleSteps',[]) if mid==target_id]
            token=use['parts'][target_steps[-1]] if target_steps else next((t for t in use['parts'] if rust_name(t)==c.old_module),use['parts'][-1])
            edit={'oldText':token.value,'newText':c.new_module} if target_steps and not static_owner else None
            row=emit(path,token.start,token.end,'PUB_USE_REWRITE' if use['public'] else 'USE_PATH_REWRITE',use,resolved,edit)
            row['parsedLeaf']='::'.join(parts)
            # Different leaves sharing a prefix are distinct candidates. Existing
            # simple-use IDs are stable; only grouped collisions mint successors.
            if any(r['candidateId']==row['candidateId'] for r in rows[:-1]):
                row['previousId']=row['candidateId']
                row['candidateId']+='-'+hashlib.sha256(row['parsedLeaf'].encode()).hexdigest()[:8].upper()
        for declaration in graph.module_declarations:
            token=declaration['token']
            if rust_name(token)!=c.old_module and declaration['childId']!=target_id: continue
            resolved={'status':'RESOLVED','moduleIdentity':declaration['childId'],'identity':declaration['childId'],
                'parsedPath':'mod '+rust_name(token),'resolution':['containing module declaration -> '+declaration['childId']]}
            if declaration['uncertain'] or not graph.owned(declaration['childId']):
                resolved={'status':'UNKNOWN','reason':declaration['uncertain'] or 'MODULE_OWNER_UNRESOLVED'}
            literal=declaration.get('pathLiteral')
            if literal:
                start,end=literal['start'],literal['end']
                edit={'oldText':literal['value'],'newText':posixpath.relpath(c.destination_path,declaration['pathBase'])}
            else:
                start,end=token.start,token.end; edit={'oldText':token.value,'newText':c.new_module}
            emit(declaration['path'],start,end,'MODULE_DECLARATION_REWRITE',declaration,resolved,edit,'rust_module_declaration')
        for impl in graph.impls:
            for token_index,token in enumerate(impl['parts']):
                spelling=rust_name(token)
                if not re.fullmatch(r'[A-Za-z_]\w*',spelling): continue
                if token_index and impl['parts'][token_index-1].value=='::' or token_index+1<len(impl['parts']) and impl['parts'][token_index+1].value=='::':
                    continue  # Qualified references are adjudicated by the path census below.
                resolved=graph.resolve(impl,['self',spelling])
                # Alias spelling is only a census candidate. The resolved owner
                # still decides MUST vs positive DNT; no alias is presumed local.
                if spelling!=c.symbol and not (resolved['status']=='RESOLVED' and resolved.get('identity','').rsplit('::',1)[-1]==c.symbol):
                    continue
                if impl['parts'] and impl['parts'][0].value=='<':
                    # Generic binding shadowing needs a more specific type scope;
                    # the module binding alone must never assert equality here.
                    close=next((i for i,t in enumerate(impl['parts']) if t.value=='>'),len(impl['parts']))
                    if any(rust_name(t)==spelling for t in impl['parts'][:close]):
                        resolved={'status':'UNKNOWN','reason':'IMPL_GENERIC_BINDING_SHADOW'}
                emit(impl['path'],token.start,token.end,'REFERENCE_NO_TEXT_CHANGE',impl,resolved,None,'rust_impl_header')
        # Preserve relevant paths outside module-level use items: qualified
        # references, function-local imports, macros, and unowned source files.
        files=_tracked_containing(repo,('.rs',),(c.old_module,c.symbol))
        for path in files:
            rel=path.relative_to(repo).as_posix(); text=path.read_text(encoding='utf-8-sig'); syntax=mask_rust_non_code(text)
            ranges=covered.get(rel,[])
            ts=rust_tokens(text); macro_ranges=[]
            for i,token in enumerate(ts):
                if token.value!='!': continue
                j=i+1
                if i and ts[i-1].value=='macro_rules': j+=1
                if j>=len(ts) or ts[j].value not in {'{','(','['}: continue
                left=ts[j].value; right={'{':'}','(':')','[':']'}[left]
                end_index=graph._close(ts,j,len(ts),left,right)
                macro_ranges.append((ts[j].start,ts[end_index].end))
                relevant=next((t for t in ts[j:end_index+1] if rust_name(t) in {c.old_module,c.symbol}),None)
                if relevant:
                    emit(rel,relevant.start,relevant.end,'UNKNOWN',graph.containing(rel,relevant.start),
                         {'status':'UNKNOWN','reason':'MACRO_OWNED_PATH'},None,'rust_macro_owned_path')
            if not any(r['path']==rel for r in graph.regions):
                relevant=next((t for t in ts if rust_name(t) in {c.old_module,c.symbol}),None)
                if relevant:
                    emit(rel,relevant.start,relevant.end,'UNKNOWN',None,
                         {'status':'UNKNOWN','reason':'CONTAINING_MODULE_UNRESOLVED'},None,'rust_unowned_source')
            qualified=[]; ti=0
            while ti<len(ts):
                if not re.fullmatch(r'(?:r#)?[A-Za-z_]\w*',ts[ti].value): ti+=1; continue
                segments=[ts[ti]]; tj=ti
                while tj+2<len(ts) and ts[tj+1].value=='::' and re.fullmatch(r'(?:r#)?[A-Za-z_]\w*',ts[tj+2].value):
                    segments.append(ts[tj+2]); tj+=2
                if len(segments)>1: qualified.append(segments)
                ti=tj+1
            for segments in qualified:
                begin=segments[0].start
                if any(a<=begin<b for a,b in ranges): continue
                parts=[rust_name(t) for t in segments]
                if c.old_module not in parts and c.symbol not in parts: continue
                owner=graph.containing(rel,begin)
                resolved=graph.resolve(owner,parts)
                # Macro-generated code and local lexical bindings require a
                # scope authority unavailable in this module-only graph.
                if any(a<=begin<b for a,b in macro_ranges):
                    resolved={'status':'UNKNOWN','reason':'MACRO_OWNED_PATH'}
                steps=[index for index,mid in resolved.get('moduleSteps',[]) if mid==target_id]
                index=steps[-1] if steps else parts.index(c.old_module) if c.old_module in parts else 0
                offset=segments[index].start
                width=segments[index].end-offset if steps or c.old_module in parts else segments[-1].end-offset
                emit(rel,offset,offset+width,'QUALIFIED_REFERENCE_REWRITE',owner,resolved,
                    {'oldText':parts[index],'newText':c.new_module} if steps and not static_owner else None,'rust_qualified_reference')
            if rel==c.source_path and target:
                for token in rust_tokens(text):
                    if rust_name(token)!=c.symbol: continue
                    owner=graph.containing(rel,token.start)
                    resolved=graph.resolve(owner,['self',c.symbol])
                    emit(rel,token.start,token.end,'REFERENCE_NO_TEXT_CHANGE',owner,resolved,None,'rust_source_local_reference')
        return _finalize(repo,c,rows,['repository_cargo_manifests','declared_module_graph_v1','use_tree_leaf_census','contextual_path_resolution'],
                         'rust_move_candidate_universe_v1',files)


ADAPTERS: dict[str, MoveCandidateUniversePlugin] = {"typescript":TypeScriptMoveAdapter(),"python":PythonMoveAdapter(),"rust":RustMoveAdapter()}


def build_move_candidate_universe(repo: Path, context: MoveContext, **kwargs: Any) -> dict[str, Any]:
    return ADAPTERS[context.language].build_move_candidate_universe(repo.resolve(),context,**kwargs)


def build_move_pack(context: MoveContext, universe: dict[str, Any], validation_command: list[str]) -> dict[str, Any]:
    nodes=[{"candidateId":r["candidateId"],"status":r["status"],"operationRole":r["operationRole"],"textualEditRequired":r["textualEditRequired"]} for r in universe["candidates"]]
    textual=sum(1 for r in universe["candidates"] if r["status"]=="MUST_CHANGE" and r["textualEditRequired"])
    semantic_no_text=sum(1 for r in universe["candidates"] if r["status"]=="MUST_CHANGE" and not r["textualEditRequired"])
    pack={"schemaVersion":"akasha.move_execution_pack.v1","operation":"MOVE_SYMBOL_OR_FILE","language":context.language,
        "targetSemanticId":context.target_semantic_id,"candidateUniverse":universe,"nodes":nodes,
        "summary":{"candidates":len(nodes),"unknown":universe["accounting"]["unknown"],"textualEdits":textual,"semanticNoText":semantic_no_text,"reconciliation":{"sumMatchesUniverse":True}},
        "validation":{"commands":[{"argv":validation_command}],"rollbackOnFailure":True}}
    pack["packSha256"]=hashlib.sha256(canonical_json(pack).encode()).hexdigest().upper()
    return pack


def build_move_receipt(pack: dict[str, Any]) -> dict[str, Any]:
    """Return the compact Move receipt only after invoking the shared gate."""
    gate=execution_gate(pack); universe=pack.get("candidateUniverse") or {}; rows=universe.get("candidates") or []
    receipt=receipt_fields(pack,executed_obligations=0,protected_mutations=0,
        validation_result="CONFIGURED_NOT_RUN",status="EXECUTION_AUTHORIZED" if gate["allowed"] else "EXECUTION_REFUSED")
    receipt.update({
        "textualEditCount":sum(1 for row in rows if row.get("status")=="MUST_CHANGE" and row.get("textualEditRequired")),
        "semanticNoTextCount":sum(1 for row in rows if row.get("status")=="MUST_CHANGE" and not row.get("textualEditRequired")),
        "affectedFiles":sorted({row["path"] for row in rows if row.get("status")=="MUST_CHANGE"}),
        "protectedCount":sum(1 for row in rows if row.get("status")=="DO_NOT_TOUCH"),
        "reconciliationState":universe.get("state"),"validation":pack.get("validation"),"gate":gate,
    })
    receipt["receiptSHA"]=digest({key:value for key,value in receipt.items() if key!="receiptSHA"})
    return receipt


def _repository_identity(repo: Path) -> dict[str, str]:
    def value(rev: str) -> str:
        result = subprocess.run(
            ["git", "-c", f"safe.directory={repo.resolve()}", "rev-parse", rev],
            cwd=repo, text=True, encoding="utf-8", errors="replace", capture_output=True,
        )
        if result.returncode:
            raise RuntimeError(result.stderr.strip())
        return result.stdout.strip()
    return {"root": str(repo.resolve()), "commit": value("HEAD"), "tree": value("HEAD^{tree}")}


def build_move_product_pack(
    repo: Path,
    context: MoveContext,
    universe: dict[str, Any],
    validation_plan: dict[str, Any],
) -> dict[str, Any]:
    """Compile proven Move consequences into raw edits and one relocation."""
    root = repo.resolve()
    validate_validation_plan(validation_plan)
    recipes: list[dict[str, Any]] = []
    modified_paths: set[str] = set()
    submitted_edits: set[str] = set()
    for row in universe["candidates"]:
        if row.get("status") != "MUST_CHANGE" or not row.get("textualEditRequired"):
            continue
        if row.get("operationRole") == "DECLARATION_RELOCATION":
            continue
        edit = row.get("edit") or {}
        if "oldText" not in edit or "newText" not in edit:
            raise PathLifecycleRefusal("MOVE_TEXTUAL_EDIT_UNCOMPILABLE", str(row.get("candidateId")))
        edit_key=canonical_json({'path':row['path'],'span':row['span'],'edit':edit})
        if edit_key in submitted_edits:
            continue  # Multiple proven use-tree leaves can share one path token.
        submitted_edits.add(edit_key)
        recipe = compile_raw_recipe(
            root,
            recipe_id="MOVER-" + str(row["candidateId"]),
            operation="MOVE_SYMBOL_OR_FILE",
            candidate_id=str(row["candidateId"]),
            path=str(row["path"]),
            coordinate={"kind": "LINE_CODEPOINT_COLUMN", "start": row["span"]["start"], "end": row["span"]["end"]},
            preimage=str(edit["oldText"]),
            replacement=str(edit["newText"]),
            semantic_evidence=row.get("semanticEvidence") or [],
            preview={"operationRole": row.get("operationRole"), "oldText": edit["oldText"], "newText": edit["newText"]},
        )
        recipes.append(recipe)
        modified_paths.add(str(row["path"]).replace("\\", "/"))
    actions: list[dict[str, Any]] = []
    for index, relative in enumerate(sorted(modified_paths), 1):
        actions.append(make_path_action(
            "MODIFY_FILE", actionId=f"MOVE-MODIFY-{index:04d}", path=relative,
            sourceSha256=sha_bytes((root / relative).read_bytes()), expectedSourceIdentity=context.target_semantic_id,
        ))
    source_bytes = (root / context.source_path).read_bytes()
    if any(row.get('operationRole')=='DECLARATION_RELOCATION' and row.get('status')=='MUST_CHANGE' for row in universe['candidates']):
        actions.append(make_path_action(
        "RELOCATE_FILE", actionId="MOVE-RELOCATE-0001",
        sourcePath=context.source_path.replace("\\", "/"), destinationPath=context.destination_path.replace("\\", "/"),
        sourceSha256=sha_bytes(source_bytes), expectedSourceIdentity=context.target_semantic_id,
        destinationExpectedAbsent=True,
        ))
    preflight = preflight_patch_inputs(root, recipes, actions)
    nodes = [{
        "candidateId": row["candidateId"], "status": row["status"],
        "operationRole": row["operationRole"], "textualEditRequired": bool(row["textualEditRequired"]),
    } for row in universe["candidates"]]
    pack: dict[str, Any] = {
        "schemaVersion": "akasha.move_execution_pack.v2",
        "operation": "MOVE_SYMBOL_OR_FILE", "language": context.language,
        "targetSemanticId": context.target_semantic_id, "repository": _repository_identity(root),
        "sourcePath": context.source_path.replace("\\", "/"),
        "destinationPath": context.destination_path.replace("\\", "/"),
        "candidateUniverse": universe, "nodes": nodes,
        "rawRecipes": recipes, "pathLifecycleActions": actions, "validationPlan": validation_plan,
        "validation": {"commands": [step["argv"] for step in validation_plan["steps"]], "rollbackOnFailure": True},
        "summary": {
            "candidates": len(nodes), "unknown": universe["accounting"]["unknown"],
            "textualEdits": len(recipes) + sum(action['actionType']=='RELOCATE_FILE' for action in actions),
            "semanticNoText": sum(1 for row in universe["candidates"] if row["status"] == "MUST_CHANGE" and not row["textualEditRequired"]),
            "rawRecipes": len(recipes), "pathActions": len(actions),
            "reconciliation": {"sumMatchesUniverse": bool(universe.get("accountingValid"))},
        },
        "executionReadiness": frozen_execution_readiness(preflight.raw),
        "pathExecutionReadiness": preflight.readiness,
    }
    pack["packSha256"] = deterministic_pack_sha(pack)
    return pack

