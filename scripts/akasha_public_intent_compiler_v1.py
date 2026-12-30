"""Trusted engineering-intent adapter; never accepts caller-supplied recipes.

The TypeScript public boundary owns exact JSON-schema validation and target
resolution. This adapter receives its server-resolved anchor and translates the
bounded language policies using the existing Contract declaration reader. It
does not enumerate change sites, classify membership, or weaken engine refusal.
"""
from __future__ import annotations

import hashlib
import ast
import json
import os
import subprocess
import keyword
import re
from pathlib import Path, PurePosixPath
from typing import Any

from akasha_contract_operation_v0 import (
    _discover_declarations, _explicit_parameters, _format_parameter,
    _name_of_parameter, _split_top_level,
)
from akasha_patch_plan_v0 import make_patch_intent
from akasha_repository_path_v1 import python_module_name, repository_membership


class PublicCompilerRefusal(RuntimeError):
    def __init__(self, code: str, detail: str, expected_input: dict[str, Any] | None = None):
        super().__init__(f"{code}: {detail}")
        self.code, self.detail, self.expected_input = code, detail, expected_input


def _clarify(detail: str, field: str) -> None:
    raise PublicCompilerRefusal("PUBLIC_INTENT_CLARIFICATION_REQUIRED", detail, {"field": field})


def _identifier(value: str, language: str) -> str:
    pattern = r"[A-Za-z_$][A-Za-z0-9_$]*" if language == "typescript" else r"[A-Za-z_][A-Za-z0-9_]*"
    reserved = set(keyword.kwlist) if language == "python" else set((
        "as break const continue crate else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while async await dyn abstract become box do final macro override priv typeof unsized virtual yield try"
        if language == "rust" else
        "break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public await"
    ).split())
    if not re.fullmatch(pattern, value) or value in reserved:
        raise PublicCompilerRefusal("PUBLIC_IDENTIFIER_INVALID", f"Use a supported {language} identifier, not a keyword or expression.")
    return value


def _source(repo: Path, target: dict[str, Any]) -> tuple[str, str]:
    relative = str(target["path"])
    file = repo / relative
    if not repository_membership(repo, file)["insideRepository"]:
        raise PublicCompilerRefusal("REPOSITORY_PATH_OUTSIDE_ROOT", "Resolved target escapes the repository.")
    raw = file.read_bytes()
    if hashlib.sha256(raw).hexdigest().upper() != target["sourceSha256"]:
        raise PublicCompilerRefusal("TARGET_SOURCE_CHANGED", "Source changed after target resolution; resolve the target again.")
    return relative, raw.decode("utf-8-sig").replace("\r\n", "\n").replace("\r", "\n")


def _declaration(relative: str, text: str, target: dict[str, Any]):
    candidates = _declaration_candidates(relative, text, target)
    if len(candidates) != 1:
        _clarify("Bound source does not provide one supported declaration for this exact owner/location.", "target")
    return candidates[0]


def _declaration_candidates(relative: str, text: str, target: dict[str, Any]):
    candidates = [row for row in _discover_declarations(relative, text, target["language"])
                  if row.name == target["name"] and (row.container == target.get("container") or
                     target["language"] == "rust" and target.get("container") is None and target.get("line1Based") is not None)]
    # Exact anchor narrows overloads; never fall back from a wrong owner.
    line = target.get("line1Based")
    if line is not None:
        candidates = [row for row in candidates
                      if text.count("\n", 0, row.start) + 1 <= line <= text.count("\n", 0, row.params_end) + 1]
    return candidates


RUST_ITEM_KEYWORDS = {"struct", "enum", "union", "trait", "type", "const", "static"}


def _rust_item_name_offset(text: str, target: dict[str, Any]) -> int | None:
    """Name token of the one non-fn Rust item the tokenizer finds on the anchor line.

    Returns None when the line declares no such item, so callables keep the
    existing fn path. Comments and literals never count; `*const T` and
    `&'static T` are types, not items. More than one declaration of this name
    on the line refuses instead of choosing.
    """
    line = target.get("line1Based")
    if line is None:
        return None
    from rust_move_module_identity_v1 import tokens, name
    ts = tokens(text)
    items, callables = [], 0
    for i in range(len(ts) - 1):
        keyword_token, name_token = ts[i], ts[i + 1]
        if keyword_token.value not in RUST_ITEM_KEYWORDS | {"fn"} or name(name_token) != target["name"]:
            continue
        if i and ts[i - 1].value in {"*", "'"}:
            continue
        if text.count("\n", 0, name_token.start) + 1 != line:
            continue
        if keyword_token.value == "fn":
            callables += 1
        else:
            items.append(name_token.start + (2 if name_token.value.startswith("r#") else 0))
    if not items:
        return None
    if len(items) != 1 or callables:
        _clarify("The anchor line declares this name more than once; no declaration was chosen.", "target")
    return items[0]


def _contract(repo: Path, intent: dict[str, Any], target: dict[str, Any], identity: dict[str, Any]):
    relative, text = _source(repo, target)
    site = _declaration(relative, text, target)
    language = target["language"]
    _, parameters = _explicit_parameters(_split_top_level(text[site.params_start:site.params_end]), language)
    names = [_name_of_parameter(row, language) for row in parameters]
    request = intent["delta"]
    kind = request["kind"]
    delta = {key: value for key, value in request.items() if key != "callerAdaptation"}
    adaptation = dict(request["callerAdaptation"]) if "callerAdaptation" in request else None
    position = request.get("position")
    removed_preimage = kind == "REMOVE_PARAMETER" and bool(request.get("expectedName")) and request["expectedName"] not in names
    if not removed_preimage and position is not None and (position > len(names) or kind != "INSERT_PARAMETER" and position == len(names)):
        _clarify("Parameter position is outside the bound declaration's explicit parameter list.", "delta.position")
    if kind == "INSERT_PARAMETER":
        name = _identifier(request["parameter"]["name"], language)
        declaration = request["parameter"]["declaration"].strip()
        # Lossless representability in the existing name/type engine contract.
        # Defaults, rest/destructuring and optional syntax are not silently lost.
        match = re.fullmatch(re.escape(name) + r"(?:\s*:\s*(.+))?", declaration, re.S)
        if not match or len(_split_top_level(declaration)) != 1 or "=" in declaration or "\n" in declaration:
            _clarify("Parameter declaration cannot be represented by the current bounded name/type contract.", "delta.parameter.declaration")
        type_name = match.group(1).strip() if match.group(1) else None
        if language != "python" and not type_name:
            _clarify("This language requires an explicit parameter type.", "delta.parameter.declaration")
        parameter = {"name": name, "position": position, **({"type": type_name} if type_name else {})}
        if re.sub(r"\s+", "", _format_parameter(language, parameter)) != re.sub(r"\s+", "", declaration):
            _clarify("Parameter declaration would change meaning in the bounded compiler.", "delta.parameter.declaration")
        delta = {"kind": kind, "parameter": parameter}
    elif kind == "REMOVE_PARAMETER":
        if not removed_preimage and request.get("expectedName") is not None and request["expectedName"] != names[position]:
            _clarify("Requested parameter preimage disagrees with the bound declaration.", "delta.expectedName")
        # Preserve explicit engineering preimage on repeat. The engine still
        # checks every family declaration/caller; absence here is not a verdict.
        delta["expectedName"] = request["expectedName"] if removed_preimage else names[position]
        if not adaptation.get("expectedExpression"):
            _clarify("Removing a caller argument requires the old argument expression policy; its value cannot be inferred from the parameter name.", "delta.callerAdaptation.expectedExpression")
    elif kind == "REORDER_PARAMETERS":
        order = request["order"]
        if sorted(order) != list(range(len(names))):
            _clarify("Parameter order must permute every bound explicit parameter exactly once.", "delta.order")
        before = adaptation.get("beforeExpressions")
        if not before:
            _clarify("Caller reordering requires explicit old argument expressions; declaration names are not call-site values.", "delta.callerAdaptation.beforeExpressions")
        caller_order = adaptation["order"]
        if sorted(caller_order) != list(range(len(before))):
            _clarify("Caller order must be a complete permutation of the supplied old expressions.", "delta.callerAdaptation.order")
        expected_names = request.get('expectedNames')
        if not expected_names:
            _clarify("Repeat-safe reordering requires the original parameter names in order; current source may already be reordered.", "delta.expectedNames")
        if len(expected_names) != len(names) or len(set(expected_names)) != len(expected_names):
            _clarify("Original parameter names must identify every explicit parameter once.", "delta.expectedNames")
        for name in expected_names: _identifier(name, language)
        after_names = [expected_names[i] for i in order]
        if names not in [expected_names, after_names]:
            _clarify("Bound declaration matches neither the supplied original nor requested parameter order.", "delta.expectedNames")
        delta.pop('expectedNames', None)
        delta.update(beforeNames=expected_names, afterNames=after_names)
        adaptation["afterExpressions"] = [before[i] for i in caller_order]
    elif kind not in {"CHANGE_PARAMETER_TYPE", "CHANGE_RETURN_TYPE"}:
        _clarify("Unsupported Contract variant.", "delta.kind")
    # A line-qualified lexical Rust anchor has no parent ID. Its exact parsed
    # declaration supplies ownership; this does not classify any caller/member.
    container = site.container
    canonical = f'{container}::{site.name}' if language == 'rust' and container else target['canonicalSymbol']
    descriptor = {"path": relative, "canonicalSymbol": canonical,
                  "line": text.count("\n", 0, site.start),
                  **({"container": container} if container is not None else {})}
    return make_patch_intent("CHANGE_CONTRACT_OR_SIGNATURE", descriptor, language=language,
                             delta=delta, **({"callerAdaptation": adaptation} if adaptation else {}),
                             expectedRepositoryIdentity=identity, operationDetails={})


def compile_bound_intent(repo: Path, intent: dict[str, Any], target: dict[str, Any], identity: dict[str, Any]):
    """Compile only server-resolved anchors; caller schemas are checked upstream.

    F2 is compiled by the separate native-definition adapter. Move translates
    only its source anchor; the Move engine derives every ownership decision.
    """
    operation, language = intent["operation"], target["language"]
    if operation == "MOVE_SYMBOL_OR_FILE":
        return _move(repo, intent, target, identity)
    if operation not in {"RENAME_SYMBOL", "CHANGE_CONTRACT_OR_SIGNATURE"}:
        raise PublicCompilerRefusal("PUBLIC_COMPILER_VARIANT_NOT_INTEGRATED", "This compiler foundation is not the shipped dispatch path yet.")
    if target["kind"] != "SYMBOL":
        raise PublicCompilerRefusal("TARGET_KIND_MISMATCH", "This operation requires a resolved symbol, not a file.")
    if operation == "CHANGE_CONTRACT_OR_SIGNATURE":
        return _contract(repo, intent, target, identity)
    relative, text = _source(repo, target)
    new_name = _identifier(intent["newName"], language)
    descriptor = {"path": relative, "canonicalSymbol": target["canonicalSymbol"],
                  **({"container": target["container"]} if target.get("container") is not None else {})}
    details = {"oldName": target["name"]}
    item_offset = _rust_item_name_offset(text, target) if language == "rust" else None
    if target['name'] == new_name and item_offset is None:
        site = _declaration(relative, text, target)
        token = re.search(r'\b'+re.escape(site.name)+r'\s*\(', text[site.start:site.params_start+1])
        if token is None:
            _clarify('Exact declaration name token is unavailable.', 'target')
        offset=site.start+token.start()
        prefix=text[:offset]
        line,column=prefix.count('\n'),len(prefix.rsplit('\n',1)[-1])
        details['nameEqualityAnchor'] = {'path': relative, 'name': site.name,
            'line1Based': text.count('\n', 0, site.start) + 1,
            'sourceSha256': target['sourceSha256'],
            'span':{'kind':'LINE_CODEPOINT_COLUMN','start':{'line':line,'character':column},
                    'end':{'line':line,'character':column+len(site.name)}}}
    if language == "rust":
        if item_offset is not None:
            offset = item_offset
        else:
            site = _declaration(relative, text, target)
            header = text[site.start:site.params_start]
            matches = list(re.finditer(r"\bfn\s+(" + re.escape(target["name"]) + r")\b", header))
            if len(matches) != 1:
                _clarify("Rust declaration does not supply an exact name token for native rename.", "target")
            offset = site.start + matches[0].start(1)
        prefix = text[:offset]
        # Native Position is zero-based UTF-16, including non-BMP prefixes.
        details.update(newName=new_name, position={"path": relative, "line": prefix.count("\n"),
                      "character": len(prefix.rsplit("\n", 1)[-1].encode("utf-16-le")) // 2})
        descriptor = target["canonicalSymbol"]
    return make_patch_intent(operation, descriptor, language=language, newName=new_name, operationDetails=details)


def _move(repo: Path, intent: dict[str, Any], target: dict[str, Any], identity: dict[str, Any]):
    """Translate a bounded whole-module anchor, never a membership/recipe plan.

    The current engine relocates the source file. A SYMBOL request therefore
    requires a single top-level declaration, rather than silently relocating
    unrelated declarations. Cross-directory rebasing is not an adapter guess.
    """
    if set(intent) - {'operation', 'target', 'destination'}:
        raise PublicCompilerRefusal('PUBLIC_MOVE_FIELDS_FORBIDDEN', 'Move accepts only target and destination engineering intent.')
    if target['kind'] not in {'FILE', 'SYMBOL'}:
        raise PublicCompilerRefusal('TARGET_KIND_MISMATCH', 'Move requires a resolved file or symbol.')
    relative, text = _source(repo, target)
    source = PurePosixPath(relative)
    destination_text = intent.get('destination')
    if not isinstance(destination_text, str) or '\\' in destination_text:
        _clarify('Use a repository-relative destination with forward slashes.', 'destination')
    destination = PurePosixPath(destination_text)
    if destination.is_absolute() or '..' in destination.parts or ':' in destination_text:
        raise PublicCompilerRefusal('REPOSITORY_PATH_OUTSIDE_ROOT', 'Move destination must remain in the repository.')
    if destination.parent != source.parent or destination.suffix != source.suffix:
        _clarify('The current bounded public Move supports same-directory module renaming with the same source extension.', 'destination')
    if destination == source or source.stem in {'lib', 'main', 'mod', '__init__', 'index'}:
        _clarify('Choose a distinct destination for a non-root source module.', 'destination')
    if not repository_membership(repo, repo / str(destination.parent))['insideRepository']:
        raise PublicCompilerRefusal('REPOSITORY_PATH_OUTSIDE_ROOT', 'Move destination parent escapes the repository.')
    language = target['language']
    # TS module filenames are string specifiers, not language identifiers (new.ts
    # and kebab-case.ts are valid); Rust/Python module tokens are identifiers.
    new_name = destination.stem if language == 'typescript' else _identifier(destination.stem, language)
    if language == 'rust':
        # Lexical declaration inventory only; no ModuleGraph or owner verdicts.
        from rust_move_module_identity_v1 import tokens, name
        ts = tokens(text); depth = 0; declarations = []
        for i, token in enumerate(ts):
            if depth == 0 and token.value in {'fn', 'struct', 'enum', 'trait', 'type', 'const', 'static'} and i + 1 < len(ts):
                declarations.append(name(ts[i + 1]))
            if token.value == '{': depth += 1
            elif token.value == '}': depth -= 1
    elif language == 'python':
        declarations = [node.name for node in ast.parse(text).body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))]
    elif language == 'typescript':
        # Syntax only: comments and nested declarations cannot become file anchors.
        # Resolve the product's existing TypeScript dependency, not repository code.
        script = """const fs=require('node:fs');
const ts=require(require.resolve('typescript',{paths:[process.argv[1]]}));
const source=ts.createSourceFile('anchor.ts',fs.readFileSync(0,'utf8'),ts.ScriptTarget.Latest,true);
if(source.parseDiagnostics.length)process.exit(2);
const kinds=new Set([ts.SyntaxKind.ClassDeclaration,ts.SyntaxKind.InterfaceDeclaration,
ts.SyntaxKind.FunctionDeclaration,ts.SyntaxKind.TypeAliasDeclaration,ts.SyntaxKind.EnumDeclaration]);
console.log(JSON.stringify(source.statements.filter(s=>kinds.has(s.kind)).map(s=>s.name?.text??null)));"""
        result = subprocess.run([os.environ.get('AKASHA_NODE_PATH', 'node'), '-e', script,
            str(Path(__file__).resolve().parent)], input=text, text=True, capture_output=True,
            timeout=30, **({'creationflags': subprocess.CREATE_NO_WINDOW} if os.name == 'nt' else {}))
        if result.returncode:
            _clarify('TypeScript syntax inventory is unavailable or invalid; no Move anchor was guessed.', 'target')
        declarations = json.loads(result.stdout)
    else:
        _clarify('Unsupported Move language.', 'target')
    if len(declarations) != 1 or not declarations[0]:
        _clarify('This whole-file Move descriptor requires exactly one top-level declaration; the compiler will not choose among declarations.', 'target')
    symbol = declarations[0]
    if target['kind'] == 'SYMBOL' and (target.get('name') != symbol or target.get('container')):
        _clarify('The resolved symbol is not the sole top-level declaration of this whole-file Move.', 'target')
    old_module = python_module_name(repo, relative) if language == 'python' else source.stem
    new_module = python_module_name(repo, str(destination)) if language == 'python' else new_name
    return make_patch_intent('MOVE_SYMBOL_OR_FILE', f'{relative}::{symbol}', language=language,
        destination=str(destination), expectedRepositoryIdentity=identity,
        operationDetails={'sourcePath': relative, 'oldModule': old_module, 'newModule': new_module, 'symbol': symbol})
