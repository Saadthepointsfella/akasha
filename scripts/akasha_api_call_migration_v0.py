from __future__ import annotations

"""Bounded API_CALL_PATTERN_MIGRATION candidate universes and actuator.

This is intentionally not a pattern language.  Operation contexts select from
a closed recipe vocabulary; every emitted replacement is recomputed from
captured source syntax before the transactional actuator may write it.
"""

import ast
import hashlib
import json
import re
import subprocess
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Protocol

from akasha_candidate_universe_v0 import canonical_json, digest, execution_gate, make_universe, receipt_fields, reconcile_program_boundary
from akasha_move_candidate_universe_v0 import _tracked_containing
from rust_call_candidate_universe_v0 import mask_rust_non_code
from akasha_raw_recipe_v0 import (
    RawRecipeRefusal,
    apply_raw_preflight_plan,
    compile_raw_recipe,
    deterministic_pack_sha,
    frozen_execution_readiness,
    preflight_raw_recipes,
)


ALLOWED_RECIPE_IDS = {"REORDER_POSITIONAL_2", "WRAP_POSITIONAL_2_OBJECT", "RECEIVER_TO_ARGUMENT_1"}
MIGRATION_STATES = {"OLD_SHAPE", "ALREADY_COMPLIANT", "UNKNOWN_STATE"}


@dataclass
class ApiCallMigrationContext:
    language: str
    canonical_target: str
    terminal: str
    old_api_shape: str
    new_api_shape: str
    frozen_recipe_definitions: dict[str, dict[str, Any]]
    repository_identity: dict[str, str]
    ownership_policy: str = "tracked_source_only"
    target_aliases: list[str] = field(default_factory=list)
    target_qualifiers: list[str] = field(default_factory=list)
    positive_alternate_qualifiers: list[str] = field(default_factory=list)
    old_role_order: list[str] = field(default_factory=list)
    new_role_order: list[str] = field(default_factory=list)
    role_definitions: dict[str, dict[str, Any]] = field(default_factory=dict)
    expression_role_facts: dict[str, str] = field(default_factory=dict)
    shape_state_contracts: dict[str, dict[str, Any]] = field(default_factory=dict)


class ApiCallCandidateUniversePlugin(Protocol):
    language: str

    def seeds(self, repo: Path, context: ApiCallMigrationContext) -> list[dict[str, Any]]: ...


def _position(text: str, offset: int) -> dict[str, int]:
    before=text[:offset]
    return {"line":before.count("\n"),"character":len(before.rsplit("\n",1)[-1])}


def _span(text: str, start: int, end: int) -> dict[str, Any]:
    return {"start":_position(text,start),"end":_position(text,end)}


def _utf8_ast_column_to_codepoint(line: str, byte_column: int) -> int:
    """Python AST columns are UTF-8 bytes, not Python string indexes."""
    raw = line.encode("utf-8")
    if byte_column < 0 or byte_column > len(raw):
        raise ValueError("Python AST UTF-8 byte column is out of range")
    return len(raw[:byte_column].decode("utf-8", errors="strict"))


def _site_key(path: str, text: str, offset: int) -> str:
    pos=_position(text,offset)
    return f"{path}:{pos['line']+1}:{pos['character']+1}"


def _candidate_id(language: str, path: str, offset: int, kind: str) -> str:
    return "F2-"+hashlib.sha256(f"{language}\0{path}\0{offset}\0{kind}".encode()).hexdigest()[:20].upper()


def _single_quote_opens_literal(text: str, index: int) -> bool:
    """Distinguish quoted literals from Rust lifetimes such as `'_` and `'a`."""
    newline=text.find("\n",index+1)
    limit=len(text) if newline<0 else newline
    return text.find("'",index+1,limit)>=0


def _matching_paren(text: str, opening: int) -> int | None:
    depth=0; quote=""; escape=False; line_comment=False; block_comment=False; index=opening
    while index < len(text):
        char=text[index]; nxt=text[index+1] if index+1<len(text) else ""
        if line_comment:
            if char=="\n": line_comment=False
        elif block_comment:
            if char=="*" and nxt=="/": block_comment=False; index+=1
        elif quote:
            if escape: escape=False
            elif char=="\\": escape=True
            elif char==quote: quote=""
        elif char=="/" and nxt=="/": line_comment=True; index+=1
        elif char=="/" and nxt=="*": block_comment=True; index+=1
        elif char in {'"','`'} or (char=="'" and _single_quote_opens_literal(text,index)): quote=char
        elif char=="(": depth+=1
        elif char==")":
            depth-=1
            if depth==0: return index
        index+=1
    return None


def _split_arguments(text: str) -> list[str]:
    if not text.strip(): return []
    rows=[]; start=0; stack=[]; quote=""; escape=False
    pairs={")":"(","]":"[","}":"{"}
    for index,char in enumerate(text):
        if quote:
            if escape: escape=False
            elif char=="\\": escape=True
            elif char==quote: quote=""
        elif char in {'"','`'} or (char=="'" and _single_quote_opens_literal(text,index)): quote=char
        elif char in "([{": stack.append(char)
        elif char in ")]}" and stack and stack[-1]==pairs[char]: stack.pop()
        elif char=="," and not stack:
            rows.append(text[start:index].strip()); start=index+1
    rows.append(text[start:].strip())
    if rows and not rows[-1]: rows.pop()
    return rows


def _top_level_argument_chunks(text: str) -> tuple[list[str], str, bool]:
    """Return raw argument chunks, trailing trivia, and trailing-comma state."""
    chunks=[]; start=0; stack=[]; quote=""; escape=False
    pairs={")":"(","]":"[","}":"{"}
    for index,char in enumerate(text):
        if quote:
            if escape: escape=False
            elif char=="\\": escape=True
            elif char==quote: quote=""
        elif char in {'"','`'} or (char=="'" and _single_quote_opens_literal(text,index)): quote=char
        elif char in "([{": stack.append(char)
        elif char in ")]}" and stack and stack[-1]==pairs[char]: stack.pop()
        elif char=="," and not stack:
            chunks.append(text[start:index]); start=index+1
    tail=text[start:]
    trailing=bool(chunks and not tail.strip())
    if not trailing: chunks.append(tail); tail=""
    return chunks,tail,trailing


def _swap_two_preserving_layout(preimage: str) -> str:
    opening=preimage.find("(")
    closing=_matching_paren(preimage,opening) if opening>=0 else None
    if opening<0 or closing is None: raise ValueError("call preimage lacks balanced argument list")
    chunks,tail,trailing=_top_level_argument_chunks(preimage[opening+1:closing])
    if len(chunks)!=2: raise ValueError("REORDER_POSITIONAL_2 requires exactly two raw argument chunks")
    def slot(chunk:str)->tuple[str,str,str]:
        leading=chunk[:len(chunk)-len(chunk.lstrip())]
        trailing_space=chunk[len(chunk.rstrip()):]
        return leading,chunk.strip(),trailing_space
    first_lead,first_body,first_tail=slot(chunks[0]); second_lead,second_body,second_tail=slot(chunks[1])
    inner=first_lead+second_body+first_tail+","+second_lead+first_body+second_tail
    if trailing: inner+=","+tail
    return preimage[:opening+1]+inner+preimage[closing:]


def _classify_shape(seed: dict[str, Any]) -> str:
    if seed.get("forcedUnknown"): return "UNSUPPORTED_SHAPE"
    args=seed.get("arguments") or []
    if seed.get("spread") or seed.get("doubleStar"): return "SPREAD_OR_STAR_ARGUMENTS"
    if seed.get("optional"): return "OPTIONAL_CALL"
    if seed.get("generic"): return "GENERIC_CALL"
    if seed.get("keyword") and args: return "POSITIONAL_PLUS_KEYWORD"
    if seed.get("keyword"): return "KEYWORD_ONLY"
    if seed.get("receiver") and len(args)==1: return "RECEIVER_PLUS_POSITIONAL"
    if seed.get("declaration") and len(args)==2: return "DECLARATION_POSITIONAL_2"
    return {0:"POSITIONAL_0",1:"POSITIONAL_1",2:"POSITIONAL_2"}.get(len(args),"POSITIONAL_N")


def _normalized_expression(text: str) -> str:
    return re.sub(r"\s+", "", text)


def _lexical_expression_kind(text: str) -> str:
    """Return a narrow structural fact, never a semantic role guess."""
    value = text.strip()
    while value.startswith(("&mut ", "&")):
        value = value[5:].lstrip() if value.startswith("&mut ") else value[1:].lstrip()
    if re.fullmatch(r"(?:r|u|b|f|fr|rf)?(['\"]).*\1", value, re.DOTALL | re.IGNORECASE):
        return "STRING_LITERAL"
    if value.startswith("[") and value.endswith("]"):
        return "SEQUENCE_LITERAL"
    if value.startswith("{") and value.endswith("}"):
        return "OBJECT_LITERAL"
    if re.fullmatch(r"[-+]?(?:\d+(?:\.\d*)?|\.\d+)", value):
        return "NUMBER_LITERAL"
    if value in {"true", "false", "True", "False"}:
        return "BOOLEAN_LITERAL"
    return "UNKNOWN_EXPRESSION"


def _python_literal_kind(node: ast.AST) -> str:
    if isinstance(node, ast.Constant):
        if isinstance(node.value, str): return "STRING_LITERAL"
        if isinstance(node.value, bool): return "BOOLEAN_LITERAL"
        if isinstance(node.value, (int, float, complex)): return "NUMBER_LITERAL"
    if isinstance(node, (ast.List, ast.Tuple, ast.Set, ast.ListComp, ast.SetComp, ast.GeneratorExp)):
        return "SEQUENCE_LITERAL"
    if isinstance(node, (ast.Dict, ast.DictComp)):
        return "OBJECT_LITERAL"
    return "UNKNOWN_EXPRESSION"


def _python_assignment_kinds(tree: ast.AST) -> dict[str, str]:
    """Resolve only names whose static assignments have one structural kind."""
    observed: dict[str, set[str]] = {}
    for node in ast.walk(tree):
        targets: list[ast.AST] = []
        value: ast.AST | None = None
        if isinstance(node, ast.Assign): targets=list(node.targets); value=node.value
        elif isinstance(node, ast.AnnAssign): targets=[node.target]; value=node.value
        if value is None: continue
        kind=_python_literal_kind(value)
        if kind=="UNKNOWN_EXPRESSION": continue
        for target in targets:
            if isinstance(target, ast.Name): observed.setdefault(target.id,set()).add(kind)
    return {name:next(iter(kinds)) for name,kinds in observed.items() if len(kinds)==1}


def _argument_fact(expression: str, *, keyword_label: str | None = None, resolved_kind: str | None = None) -> dict[str, Any]:
    syntax_kind=resolved_kind or _lexical_expression_kind(expression)
    evidence={"authority":"syntax_structure","kind":syntax_kind,"expression":expression}
    if resolved_kind:
        evidence={"authority":"static_local_assignment","kind":resolved_kind,"expression":expression}
    return {"expression":expression,"keywordLabel":keyword_label,"syntaxKind":syntax_kind,"evidence":[evidence]}


def _scan_c_like(repo: Path, context: ApiCallMigrationContext, suffix: str) -> list[dict[str, Any]]:
    rows=[]; terminal=context.terminal
    candidate_names=sorted(set([terminal,*context.target_aliases]))
    name_pattern="(?:"+"|".join(re.escape(name) for name in candidate_names)+")"
    pattern=re.compile(r"\b(?P<name>"+name_pattern+r")\b(?P<generic>\s*(?:::)?\s*<[^()\n>]+>)?\s*(?P<optional>\?\.)?\s*\(")
    for path in _tracked_containing(repo,(suffix,),tuple(candidate_names)):
        rel=path.relative_to(repo).as_posix(); text=path.read_text(encoding="utf-8",errors="replace"); masked=mask_rust_non_code(text)
        call_name_offsets=set()
        for match in pattern.finditer(masked):
            opening=masked.find("(",match.start(),match.end()); close=_matching_paren(text,opening)
            if close is None: continue
            start=match.start()
            while start>0 and text[start-1] in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_$.:?": start-=1
            callee=text[start:opening].strip()
            qualifier=text[start:match.start()].rstrip(".?:")
            args=_split_arguments(text[opening+1:close]); call_name_offsets.add(match.start())
            argument_facts=[_argument_fact(argument) for argument in args]
            macro_line=text[text.rfind("\n",0,start)+1:text.find("\n",start) if text.find("\n",start)>=0 else len(text)]
            line_prefix=text[text.rfind("\n",0,match.start())+1:match.start()]
            declaration=bool(re.search(r"(?:\bfn|\bfunction)\s*$",line_prefix))
            rows.append({"path":rel,"offset":match.start(),"span":_span(text,start,close+1),"callSpan":_span(text,start,close+1),
                "calleeSpan":_span(text,match.start(),match.start()+len(match.group("name"))),"syntacticCallKind":"declaration" if declaration else "qualified_call" if qualifier else "direct_call",
                "callee":callee,"qualifier":qualifier,"receiver":callee.rsplit(".",1)[0] if "." in callee else "","arguments":args,
                "argumentFacts":argument_facts,
                "name":match.group("name"),
                "preimage":text[start:close+1],"sourceCoordinateEvidence":{"kind":"NORMALIZED_TEXT_OFFSET","start":start,"end":close+1,"normalization":"UNIVERSAL_NEWLINE"},"generic":bool(match.group("generic")),"optional":bool(match.group("optional") or "?." in callee),
                "spread":any(arg.lstrip().startswith(("...","*")) for arg in args),"doubleStar":False,"keyword":False,"declaration":declaration,
                "forcedUnknown":context.language=="rust" and "macro_rules!" in macro_line,"siteKey":_site_key(rel,text,match.start())})
        for match in re.finditer(r"\b(?P<name>"+name_pattern+r")\b",masked):
            if match.start() in call_name_offsets: continue
            rows.append({"path":rel,"offset":match.start(),"span":_span(text,match.start(),match.end()),"callSpan":None,
                "calleeSpan":_span(text,match.start(),match.end()),"syntacticCallKind":"non_call_reference","callee":match.group("name"),"name":match.group("name"),
                "qualifier":"","receiver":"","arguments":[],"preimage":text[match.start():match.end()],"generic":False,"optional":False,
                "argumentFacts":[],
                "spread":False,"doubleStar":False,"keyword":False,"forcedUnknown":False,"siteKey":_site_key(rel,text,match.start())})
        if context.language=="typescript":
            for match in re.finditer(r"\[\s*(['\"])"+re.escape(terminal)+r"\1\s*\]\s*\(",text):
                rows.append({"path":rel,"offset":match.start(),"span":_span(text,match.start(),match.end()),"callSpan":_span(text,match.start(),match.end()),
                    "calleeSpan":_span(text,match.start(),match.end()),"syntacticCallKind":"dynamic_property_call","callee":match.group(0),
                    "qualifier":"","receiver":"","arguments":[],"preimage":match.group(0),"name":terminal,"generic":False,"optional":False,
                    "argumentFacts":[],
                    "spread":False,"doubleStar":False,"keyword":False,"forcedUnknown":True,"siteKey":_site_key(rel,text,match.start())})
    return rows


class TypeScriptApiCallAdapter:
    language="typescript"
    def seeds(self,repo:Path,context:ApiCallMigrationContext)->list[dict[str,Any]]: return _scan_c_like(repo,context,".ts")+_scan_c_like(repo,context,".tsx")


class RustApiCallAdapter:
    language="rust"
    def seeds(self,repo:Path,context:ApiCallMigrationContext)->list[dict[str,Any]]: return _scan_c_like(repo,context,".rs")


class PythonApiCallAdapter:
    language="python"
    def seeds(self,repo:Path,context:ApiCallMigrationContext)->list[dict[str,Any]]:
        rows=[]; terminal=context.terminal; candidate_names=set([terminal,*context.target_aliases])
        for path in _tracked_containing(repo,(".py",),tuple(sorted(candidate_names))):
            rel=path.relative_to(repo).as_posix(); text=path.read_text(encoding="utf-8",errors="replace")
            starts=[]; offset=0
            for line in text.splitlines(keepends=True): starts.append(offset); offset+=len(line)
            try: tree=ast.parse(text,filename=rel)
            except SyntaxError:
                rows.append({"path":rel,"offset":0,"span":_span(text,0,min(1,len(text))),"callSpan":None,"calleeSpan":_span(text,0,min(1,len(text))),
                    "syntacticCallKind":"unparsed_python","callee":terminal,"qualifier":"","receiver":"","arguments":[],"preimage":"",
                    "argumentFacts":[],
                    "generic":False,"optional":False,"spread":False,"doubleStar":False,"keyword":False,"forcedUnknown":True,"siteKey":f"{rel}:1:1"}); continue
            call_nodes=[]; assignment_kinds=_python_assignment_kinds(tree)
            for node in ast.walk(tree):
                if not isinstance(node,ast.Call): continue
                dynamic=isinstance(node.func,ast.Call) and isinstance(node.func.func,ast.Name) and node.func.func.id=="getattr" and len(node.func.args)>=2 and isinstance(node.func.args[1],ast.Constant) and node.func.args[1].value==terminal
                name=node.func.id if isinstance(node.func,ast.Name) else node.func.attr if isinstance(node.func,ast.Attribute) else terminal if dynamic else ""
                if name not in candidate_names: continue
                source_lines=text.splitlines(keepends=True)
                start_col=_utf8_ast_column_to_codepoint(source_lines[node.lineno-1],node.col_offset)
                end_col=_utf8_ast_column_to_codepoint(source_lines[node.end_lineno-1],node.end_col_offset)
                start=starts[node.lineno-1]+start_col; end=starts[node.end_lineno-1]+end_col
                func_text=ast.get_source_segment(text,node.func) or name; qualifier=""
                if isinstance(node.func,ast.Attribute): qualifier=ast.get_source_segment(text,node.func.value) or ""
                positional=[ast.get_source_segment(text,value) or "" for value in node.args]
                keyword_expressions=[ast.get_source_segment(text,keyword.value) or "" for keyword in node.keywords]
                args=list(positional)
                args.extend((keyword.arg+"=" if keyword.arg else "**")+expression for keyword,expression in zip(node.keywords,keyword_expressions))
                argument_facts=[]
                for value,expression in zip(node.args,positional):
                    resolved=assignment_kinds.get(value.id) if isinstance(value,ast.Name) else None
                    literal=_python_literal_kind(value)
                    argument_facts.append(_argument_fact(expression,resolved_kind=resolved or (literal if literal!="UNKNOWN_EXPRESSION" else None)))
                for keyword,expression in zip(node.keywords,keyword_expressions):
                    resolved=assignment_kinds.get(keyword.value.id) if isinstance(keyword.value,ast.Name) else None
                    literal=_python_literal_kind(keyword.value)
                    argument_facts.append(_argument_fact(expression,keyword_label=keyword.arg,resolved_kind=resolved or (literal if literal!="UNKNOWN_EXPRESSION" else None)))
                name_offset=start+max(0,func_text.rfind(terminal)); call_nodes.append((node,name_offset))
                rows.append({"path":rel,"offset":name_offset,"span":_span(text,start,end),"callSpan":_span(text,start,end),
                    "calleeSpan":_span(text,name_offset,name_offset+len(terminal)),"syntacticCallKind":"dynamic_getattr_call" if dynamic else "attribute_call" if qualifier else "name_call",
                    "callee":func_text,"name":name,"qualifier":qualifier,"receiver":qualifier,"arguments":args,"preimage":text[start:end],"sourceCoordinateEvidence":{"kind":"UTF8_BYTE_COLUMN","start":{"line":node.lineno-1,"character":node.col_offset},"end":{"line":node.end_lineno-1,"character":node.end_col_offset}},"generic":False,"optional":False,
                    "argumentFacts":argument_facts,
                    "spread":any(isinstance(value,ast.Starred) for value in node.args),"doubleStar":any(keyword.arg is None for keyword in node.keywords),
                    "keyword":bool(node.keywords),"forcedUnknown":dynamic,"siteKey":_site_key(rel,text,name_offset)})
            occupied={(node.lineno,node.col_offset,node.end_lineno,node.end_col_offset) for node,_ in call_nodes}
            for node in ast.walk(tree):
                if isinstance(node,ast.Name) and node.id in candidate_names:
                    if any(node.lineno>=a and node.end_lineno<=c for a,_,c,_ in occupied): continue
                    start=starts[node.lineno-1]+node.col_offset
                    rows.append({"path":rel,"offset":start,"span":_span(text,start,start+len(terminal)),"callSpan":None,"calleeSpan":_span(text,start,start+len(terminal)),
                        "syntacticCallKind":"non_call_reference","callee":node.id,"name":node.id,"qualifier":"","receiver":"","arguments":[],"preimage":node.id,
                        "argumentFacts":[],
                        "generic":False,"optional":False,"spread":False,"doubleStar":False,"keyword":False,"forcedUnknown":False,"siteKey":_site_key(rel,text,start)})
        return rows


SEED_SUFFIXES={"typescript":(".ts",".tsx"),"python":(".py",),"rust":(".rs",)}
ADAPTERS:dict[str,ApiCallCandidateUniversePlugin]={"typescript":TypeScriptApiCallAdapter(),"python":PythonApiCallAdapter(),"rust":RustApiCallAdapter()}


def build_api_call_candidate_seeds(repo:Path,context:ApiCallMigrationContext)->list[dict[str,Any]]:
    rows=ADAPTERS[context.language].seeds(repo.resolve(),context)
    return sorted(rows,key=lambda row:(row["path"],row["offset"],row["syntacticCallKind"]))


def classify_api_call_migration_state(
    candidate: dict[str, Any],
    migration_context: ApiCallMigrationContext,
    semantic_facts: dict[str, Any] | None,
    syntax_facts: list[dict[str, Any]],
) -> dict[str, Any]:
    """Classify before/after state after membership and before recipe lookup."""
    fact=semantic_facts or {}
    explicit=fact.get("migrationState")
    explicit_evidence=fact.get("stateEvidence") or []
    if explicit in MIGRATION_STATES and explicit_evidence:
        return {"migrationState":explicit,"roleBindings":fact.get("roleBindings") or [],"stateEvidence":explicit_evidence,
            "confidence":"PROVEN" if explicit!="UNKNOWN_STATE" else "UNKNOWN","textualEditRequired":explicit=="OLD_SHAPE" and candidate.get("callSpan") is not None}

    if candidate.get("callSpan") is None:
        evidence=[{"authority":"syntax_structure","kind":"NON_CALL_REFERENCE","detail":"semantic reference has no call argument state and requires no textual call migration"}]
        return {"migrationState":"ALREADY_COMPLIANT","roleBindings":[],"stateEvidence":evidence,"confidence":"PROVEN","textualEditRequired":False}

    shape=str(candidate.get("shapeId") or "")
    shape_contract=migration_context.shape_state_contracts.get(shape) or {}
    contracted=shape_contract.get("migrationState")
    if contracted in MIGRATION_STATES and shape_contract.get("authority"):
        evidence=[{"authority":shape_contract["authority"],"kind":"FROZEN_OPERATION_STATE_CONTRACT","shapeId":shape}]
        return {"migrationState":contracted,"roleBindings":[],"stateEvidence":evidence,
            "confidence":"PROVEN" if contracted!="UNKNOWN_STATE" else "UNKNOWN","textualEditRequired":contracted=="OLD_SHAPE"}

    old_order=list(migration_context.old_role_order)
    new_order=list(migration_context.new_role_order)
    if not old_order or not new_order or len(old_order)!=len(new_order) or len(syntax_facts)!=len(old_order):
        evidence=[{"authority":"migration_state_classifier","kind":"ROLE_ORDER_UNAVAILABLE_OR_ARITY_MISMATCH",
            "expectedArity":len(old_order),"actualArity":len(syntax_facts)}]
        return {"migrationState":"UNKNOWN_STATE","roleBindings":[],"stateEvidence":evidence,"confidence":"UNKNOWN","textualEditRequired":False}

    bindings=[]; unresolved=[]
    normalized_facts={_normalized_expression(key):value for key,value in migration_context.expression_role_facts.items()}
    for index,argument in enumerate(syntax_facts):
        expression=str(argument.get("expression") or "")
        keyword=argument.get("keywordLabel")
        syntax_kind=str(argument.get("syntaxKind") or "UNKNOWN_EXPRESSION")
        matches=[]; authorities=[]
        if keyword:
            for role,definition in migration_context.role_definitions.items():
                if keyword in (definition.get("keywordLabels") or []):
                    matches.append(role); authorities.append({"authority":"frozen_keyword_role","keyword":keyword,"role":role})
        explicit_role=normalized_facts.get(_normalized_expression(expression))
        if explicit_role:
            matches.append(explicit_role); authorities.append({"authority":"frozen_expression_role_fact","expression":expression,"role":explicit_role})
        for role,definition in migration_context.role_definitions.items():
            if syntax_kind in (definition.get("syntaxKinds") or []):
                matches.append(role); authorities.append({"authority":"frozen_role_schema","syntaxKind":syntax_kind,"role":role})
        unique=sorted(set(matches))
        if len(unique)!=1:
            unresolved.append({"argumentIndex":index,"expression":expression,"keywordLabel":keyword,"syntaxKind":syntax_kind,"candidateRoles":unique})
            continue
        role=unique[0]
        binding_evidence=[row for row in authorities if row.get("role")==role]
        binding_evidence.extend(argument.get("evidence") or [])
        bindings.append({"argumentIndex":index,"role":role,"expression":expression,"keywordLabel":keyword,"evidence":binding_evidence})

    if unresolved or len(bindings)!=len(syntax_facts):
        evidence=[{"authority":"migration_state_classifier","kind":"ARGUMENT_ROLE_UNRESOLVED","unresolved":unresolved}]
        return {"migrationState":"UNKNOWN_STATE","roleBindings":bindings,"stateEvidence":evidence,"confidence":"UNKNOWN","textualEditRequired":False}

    roles=[row["role"] for row in sorted(bindings,key=lambda row:row["argumentIndex"])]
    all_keyword=all(row.get("keywordLabel") for row in bindings)
    evidence=[{"authority":"migration_state_classifier","kind":"ROLE_BINDINGS_PROVEN","actualRoleOrder":roles,
        "oldRoleOrder":old_order,"newRoleOrder":new_order,"allKeywordArguments":all_keyword}]
    if all_keyword and sorted(roles)==sorted(new_order):
        return {"migrationState":"ALREADY_COMPLIANT","roleBindings":bindings,"stateEvidence":evidence,
            "confidence":"PROVEN","textualEditRequired":False}
    if roles==old_order:
        return {"migrationState":"OLD_SHAPE","roleBindings":bindings,"stateEvidence":evidence,
            "confidence":"PROVEN","textualEditRequired":True}
    if roles==new_order:
        return {"migrationState":"ALREADY_COMPLIANT","roleBindings":bindings,"stateEvidence":evidence,
            "confidence":"PROVEN","textualEditRequired":False}
    evidence=[{"authority":"migration_state_classifier","kind":"ROLE_ORDER_MATCHES_NEITHER_STATE","actualRoleOrder":roles,
        "oldRoleOrder":old_order,"newRoleOrder":new_order}]
    return {"migrationState":"UNKNOWN_STATE","roleBindings":bindings,"stateEvidence":evidence,"confidence":"UNKNOWN","textualEditRequired":False}


def adjudicate_api_call_candidate(seed:dict[str,Any],context:ApiCallMigrationContext,semantic_facts:dict[str,dict[str,Any]],*,provider_positives:set[str]|None=None,provider_evidence_supplied:bool=False)->dict[str,Any]:
    fact=semantic_facts.get(seed["siteKey"]); provider_positives=provider_positives or set(); status="UNKNOWN"; semantic=[]; negative=[]; reason="semantic identity is unresolved"
    if fact and fact.get("status")=="MUST_CHANGE":
        status="MUST_CHANGE"; semantic=[{"authority":fact.get("authority","semantic_fact"),"semanticTargetId":context.canonical_target,**({"definitionEvidence":fact["definitionEvidence"]} if fact.get("definitionEvidence") else {})}]; reason="positive semantic identity binds frozen API"
    elif fact and fact.get("status")=="DO_NOT_TOUCH":
        status="DO_NOT_TOUCH"; negative=[{"authority":fact.get("authority","semantic_fact"),"kind":"positive_alternate_identity","detail":fact.get("detail","surviving alternate binding"),**({"definitionEvidence":fact["definitionEvidence"]} if fact.get("definitionEvidence") else {})}]; reason="positive evidence proves another semantic identity"
    else:
        callee=seed.get("callee",""); candidate_name=seed.get("name",context.terminal); qualifier=seed.get("qualifier","")
        if candidate_name in set([context.terminal,*context.target_aliases]) and (not qualifier or qualifier in set(context.target_qualifiers)):
            status="MUST_CHANGE"; semantic=[{"authority":"operation_context_binding","semanticTargetId":context.canonical_target}]; reason="frozen alias/qualifier binds target"
        elif qualifier and qualifier in set(context.positive_alternate_qualifiers):
            status="DO_NOT_TOUCH"; negative=[{"authority":"operation_context_binding","kind":"positive_alternate_identity","qualifier":qualifier}]; reason="qualifier positively names alternate API"
    shape="REFERENCE_NO_TEXT_CHANGE" if seed["callSpan"] is None else _classify_shape(seed); recipe=None; textual=False
    state={"migrationState":None,"roleBindings":[],"stateEvidence":[],"confidence":None,"textualEditRequired":False}
    if status=="MUST_CHANGE":
        state=classify_api_call_migration_state({"callSpan":seed["callSpan"],"shapeId":shape},context,fact,seed.get("argumentFacts") or [])
        migration_state=state["migrationState"]
        definition=context.frozen_recipe_definitions.get(shape) or {}
        if migration_state=="OLD_SHAPE" and shape not in {"UNSUPPORTED_SHAPE","SPREAD_OR_STAR_ARGUMENTS"} and definition.get("recipeId"):
            recipe=definition["recipeId"]; textual=seed["callSpan"] is not None; reason="semantic target is proven and argument roles match the frozen old API state"
        elif migration_state=="ALREADY_COMPLIANT":
            textual=False; reason="semantic target is proven and argument roles already match the frozen new API state"
        elif migration_state=="UNKNOWN_STATE":
            status="UNKNOWN"; textual=False; reason="semantic target is proven but argument-role migration state is unresolved"
        else:
            status="UNKNOWN"; textual=False; reason="semantic target old state is proven but no frozen deterministic recipe covers this call shape"
        if migration_state=="OLD_SHAPE" and not recipe:
            status="UNKNOWN"; textual=False; reason="semantic target old state is proven but no frozen deterministic recipe covers this call shape"
    row={"candidateId":_candidate_id(context.language,seed["path"],seed["offset"],seed["syntacticCallKind"]),"path":seed["path"],"span":seed["span"],
        "callSpan":seed["callSpan"],"calleeSpan":seed["calleeSpan"],"syntacticKind":seed["syntacticCallKind"],"syntacticCallKind":seed["syntacticCallKind"],
        "semanticEvidence":semantic,"negativeEvidence":negative,"ownershipEvidence":[{"authority":"git_tracked_source","ownership":"SOURCE_OWNED_STATIC"}],
        "status":status,"reason":reason,"providerDisagreement":provider_evidence_supplied and status=="MUST_CHANGE" and seed["siteKey"] not in provider_positives,
        "semanticTargetId":context.canonical_target,"shapeId":shape,"migrationState":state["migrationState"],"roleBindings":state["roleBindings"],
        "stateEvidence":state["stateEvidence"],"stateConfidence":state["confidence"],"recipeId":recipe,"textualEditRequired":textual,"siteKey":seed["siteKey"],
        "captures":{"callee":seed.get("callee","") ,"receiver":seed.get("receiver","") ,"arguments":seed.get("arguments",[]),
        "argumentFacts":seed.get("argumentFacts",[]),"callPreimage":seed.get("preimage","")},"preimage":seed.get("preimage",""),"sourceCoordinateEvidence":seed.get("sourceCoordinateEvidence") or {"kind":"LINE_CODEPOINT_COLUMN","start":(seed.get("callSpan") or {}).get("start",{}),"end":(seed.get("callSpan") or {}).get("end",{})}}
    return row


def build_api_call_candidate_universe(repo:Path,context:ApiCallMigrationContext,semantic_facts:dict[str,dict[str,Any]]|None=None,**kwargs:Any)->dict[str,Any]:
    seeds=build_api_call_candidate_seeds(repo,context); facts=semantic_facts or {}
    names=tuple(sorted(set([context.terminal,*context.target_aliases])))
    loaded=_tracked_containing(repo,SEED_SUFFIXES[context.language],names)
    rows=[adjudicate_api_call_candidate(seed,context,facts,**kwargs) for seed in seeds]
    universe=make_universe(universe_id="f2-"+hashlib.sha256(canonical_json(asdict(context)).encode()).hexdigest()[:20].upper(),operation_family="API_CALL_PATTERN_MIGRATION",
        target_semantic_id=context.canonical_target,builder=context.language+"_api_call_candidate_universe_v0",candidates=rows,
        candidate_sources=["tracked_source_call_syntax","operation_binding_facts","argument_role_state_facts","non_call_reference_census"],
        boundary=reconcile_program_boundary(repo=repo,language=context.language,provider=context.language+"_api_call_candidate_universe_v0",
            loaded_files=[path.relative_to(repo).as_posix() for path in loaded],needles=names))
    target_rows=[row for row in universe["candidates"] if row.get("semanticEvidence")]
    state_accounting={
        "semanticTargetMembers":len(target_rows),
        "oldShapeMembers":sum(row.get("migrationState")=="OLD_SHAPE" for row in target_rows),
        "alreadyCompliantMembers":sum(row.get("migrationState")=="ALREADY_COMPLIANT" for row in target_rows),
        "unknownStateMembers":sum(row.get("migrationState")=="UNKNOWN_STATE" for row in target_rows),
        "dntMembers":sum(row.get("status")=="DO_NOT_TOUCH" for row in universe["candidates"]),
        "membershipUnknownMembers":sum(row.get("status")=="UNKNOWN" and not row.get("semanticEvidence") for row in universe["candidates"]),
        "textualEdits":sum(bool(row.get("textualEditRequired")) for row in target_rows),
    }
    state_accounting["targetStateSumValid"]=(state_accounting["semanticTargetMembers"]==state_accounting["oldShapeMembers"]+state_accounting["alreadyCompliantMembers"]+state_accounting["unknownStateMembers"])
    state_accounting["candidatePartitionValid"]=(universe["accounting"]["candidateCount"]==state_accounting["semanticTargetMembers"]+state_accounting["dntMembers"]+state_accounting["membershipUnknownMembers"])
    universe.pop("universeSha256",None)
    universe["migrationStateAccounting"]=state_accounting
    universe["universeSha256"]=digest(universe)
    return universe


def _emit_postimage(row:dict[str,Any],definition:dict[str,Any])->str:
    recipe=definition["recipeId"]; captures=row["captures"]; callee=captures["callee"]; args=captures["arguments"]
    if recipe=="REORDER_POSITIONAL_2":
        if len(args)!=2: raise ValueError("REORDER_POSITIONAL_2 requires exactly two captured arguments")
        return _swap_two_preserving_layout(captures["callPreimage"])
    if recipe=="WRAP_POSITIONAL_2_OBJECT":
        if len(args)!=2: raise ValueError("WRAP_POSITIONAL_2_OBJECT requires exactly two captured arguments")
        fields=definition.get("fields") or ["a","b"]
        if len(fields)!=2: raise ValueError("WRAP_POSITIONAL_2_OBJECT requires two field names")
        if definition.get("style")=="python_kwargs": return f"{callee}({fields[0]}={args[0]}, {fields[1]}={args[1]})"
        if definition.get("style")=="rust_record": return f"{callee}({definition['recordType']} {{ {fields[0]}: {args[0]}, {fields[1]}: {args[1]} }})"
        return f"{callee}({{ {fields[0]}: {args[0]}, {fields[1]}: {args[1]} }})"
    if recipe=="RECEIVER_TO_ARGUMENT_1":
        if len(args)!=1 or not captures.get("receiver"): raise ValueError("RECEIVER_TO_ARGUMENT_1 requires receiver plus one argument")
        return f"{definition['newCallee']}({captures['receiver']}, {args[0]})"
    raise ValueError("unsupported F2 recipe "+str(recipe))


def _git(repo:Path,*args:str)->str:
    result=subprocess.run(["git","-c",f"safe.directory={repo.resolve()}",*args],cwd=repo,text=True,encoding="utf-8",errors="replace",capture_output=True)
    if result.returncode: raise RuntimeError(result.stderr.strip())
    return result.stdout.strip()


def build_api_call_migration_pack(repo:Path,context:ApiCallMigrationContext,universe:dict[str,Any],validation_commands:list[list[str]])->dict[str,Any]:
    recipes=[]
    for row in universe["candidates"]:
        if row["status"]!="MUST_CHANGE" or not row["textualEditRequired"]: continue
        definition=context.frozen_recipe_definitions[row["shapeId"]]; recipe_id=definition["recipeId"]
        if recipe_id not in ALLOWED_RECIPE_IDS: raise ValueError("recipe is outside bounded F2 vocabulary: "+recipe_id)
        recipe_key="F2R-"+row["candidateId"]
        raw=compile_raw_recipe(
            repo,recipe_id=recipe_key,operation="API_CALL_PATTERN_MIGRATION",candidate_id=row["candidateId"],path=row["path"],
            coordinate=row["sourceCoordinateEvidence"],preimage=row["preimage"],replacement=_emit_postimage(row,definition),
            semantic_evidence=row.get("semanticEvidence") or [],preview={"boundedRecipeId":recipe_id,"captures":row["captures"],"definition":definition,"range":row["callSpan"]},
        )
        raw["boundedRecipeId"]=recipe_id
        raw["semanticTargetId"]=context.canonical_target
        raw.pop("rawRecipeSha256",None); raw["rawRecipeSha256"]=digest(raw)
        recipes.append(raw)
    nodes=[{"candidateId":row["candidateId"],"status":row["status"],"migrationState":row.get("migrationState"),
        "textualEditRequired":bool(row.get("textualEditRequired"))} for row in universe["candidates"]]
    state_accounting=universe["migrationStateAccounting"]
    pack={"schemaVersion":"akasha.api_call_migration_pack.v2","operation":"API_CALL_PATTERN_MIGRATION","language":context.language,
        "repository":{"root":str(repo.resolve()),"commit":context.repository_identity["commit"],"tree":context.repository_identity["tree"]},
        "canonicalTarget":context.canonical_target,"oldApiShape":context.old_api_shape,"newApiShape":context.new_api_shape,
        "candidateUniverse":universe,"nodes":nodes,"recipes":recipes,"rawRecipes":recipes,"summary":{"candidates":len(nodes),"recipes":len(recipes),
        "semanticTarget":state_accounting["semanticTargetMembers"],"oldShape":state_accounting["oldShapeMembers"],
        "alreadyCompliant":state_accounting["alreadyCompliantMembers"],"unknownState":state_accounting["unknownStateMembers"],
        "dnt":state_accounting["dntMembers"],"unknown":universe["accounting"]["unknown"],"textualEdits":state_accounting["textualEdits"],
        "reconciliation":{"sumMatchesUniverse":state_accounting["targetStateSumValid"] and state_accounting["candidatePartitionValid"]}},
        "validation":{"commands":validation_commands,"rollbackOnFailure":True}}
    pack["executionReadiness"]=frozen_execution_readiness(preflight_raw_recipes(repo,recipes))
    pack["packSha256"]=deterministic_pack_sha(pack)
    return pack


class ApiCallActuatorRefusal(RuntimeError):
    def __init__(self,code:str,detail:str): super().__init__(code+": "+detail); self.code=code; self.detail=detail


def _offset(text:str,position:dict[str,Any])->int:
    lines=text.splitlines(keepends=True); line=int(position["line"])
    if line>=len(lines): raise ApiCallActuatorRefusal("SITE_OUT_OF_RANGE",str(position))
    return sum(len(row) for row in lines[:line])+int(position["character"])


def apply_api_call_migration_pack(project_root:str|Path,pack:dict[str,Any])->dict[str,Any]:
    repo=Path(project_root).resolve()
    claimed=pack.get("packSha256")
    if claimed!=deterministic_pack_sha(pack): raise ApiCallActuatorRefusal("PACK_SHA_MISMATCH","pack bytes differ from stamp")
    identity=pack["repository"]
    if Path(identity["root"]).resolve()!=repo or _git(repo,"rev-parse","HEAD")!=identity["commit"] or _git(repo,"rev-parse","HEAD^{tree}")!=identity["tree"]:
        raise ApiCallActuatorRefusal("REPOSITORY_IDENTITY_MISMATCH","root/commit/tree differs from frozen pack")
    try:
        plan=preflight_raw_recipes(repo,pack.get("rawRecipes") or [])
    except RawRecipeRefusal as error:
        raise ApiCallActuatorRefusal(error.code,error.detail) from error
    gate=execution_gate(pack,plan.readiness)
    if not gate["allowed"]: raise ApiCallActuatorRefusal(str(gate["code"]),str(gate.get("reason","gate refused")))
    for recipe in plan.recipes:
        if recipe.get("boundedRecipeId") not in ALLOWED_RECIPE_IDS:
            raise ApiCallActuatorRefusal("UNSUPPORTED_RECIPE_KIND",str(recipe.get("boundedRecipeId")))
    try:
        transaction=apply_raw_preflight_plan(plan,pack["validation"]["commands"])
    except RawRecipeRefusal as error:
        raise ApiCallActuatorRefusal(error.code,error.detail) from error
    result_status="VERIFIED" if plan.recipes else "NO_OP_ALREADY_COMPLIANT"
    receipt=receipt_fields({**pack,"executionReadiness":plan.readiness},executed_obligations=len(plan.recipes),protected_mutations=0,validation_result="PASS",status=result_status)
    receipt.pop("receiptSHA",None)
    state_accounting=(pack.get("candidateUniverse") or {}).get("migrationStateAccounting") or {}
    receipt.update({"semanticTargetCount":state_accounting.get("semanticTargetMembers"),"oldShapeCount":state_accounting.get("oldShapeMembers"),"alreadyCompliantCount":state_accounting.get("alreadyCompliantMembers"),"unknownStateCount":state_accounting.get("unknownStateMembers"),"textualEditCount":state_accounting.get("textualEdits"),"rawTransaction":transaction["marker"]})
    receipt["receiptSHA"]=digest(receipt)
    return {"ok":True,"status":result_status,"recipesApplied":len(plan.recipes),"filesChanged":transaction["filesChanged"],"validation":transaction["validation"],"gate":gate,"receipt":receipt}
