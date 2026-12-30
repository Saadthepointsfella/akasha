"""Server-owned F2 bridge: independent census, native membership, bounded state.

No prepared-fixture manifest is read. Caller input is engineering intent; the
registry supplies recipes. Provider silence refuses before the legacy engine's
context-binding fallback can classify it. Native results never seed the census.
"""
from __future__ import annotations

from dataclasses import asdict
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from akasha_api_call_migration_v0 import ApiCallMigrationContext, build_api_call_candidate_seeds
from akasha_patch_plan_v0 import make_patch_intent
from akasha_public_intent_compiler_v1 import PublicCompilerRefusal, _source
from rust_native_semantic_provider_v0 import Position, RustSemanticProvider


def _identity(location: dict[str, Any]) -> dict[str, Any]:
    # LSP transport URIs contain checkout paths, not semantic identity.
    return {"path": location["path"], "range": location["range"]}


def _key(location: dict[str, Any]) -> str:
    return json.dumps(_identity(location), sort_keys=True, separators=(",", ":"))


def _position(path: str, text: str, offset: int) -> Position:
    prefix = text[:offset]
    return Position(path, prefix.count("\n"), len(prefix.rsplit("\n", 1)[-1].encode("utf-16-le")) // 2)


def _rust_facts(repo: Path, target: dict[str, Any], context: ApiCallMigrationContext,
                target_dir: Path) -> tuple[dict[str, Any], dict[str, Any]]:
    relative, source = _source(repo, target)
    line = target.get("line1Based")
    if not isinstance(line, int) or line < 1:
        raise PublicCompilerRefusal("PUBLIC_TARGET_ANCHOR_REQUIRED", "Resolve a unique declaration before F2 preview.")
    lines = source.splitlines(keepends=True)
    header = lines[line - 1] if line <= len(lines) else ""
    matches = list(re.finditer(r"\bfn\s+(" + re.escape(target["name"]) + r")\b", header))
    if len(matches) != 1:
        raise PublicCompilerRefusal("PUBLIC_TARGET_DECLARATION_UNRESOLVED", "Indexed target line does not identify one Rust function declaration.")
    anchor = _position(relative, source, sum(map(len, lines[:line - 1])) + matches[0].start(1))
    seeds = build_api_call_candidate_seeds(repo, context)  # FIRST: lexical census, independent of provider.
    facts: dict[str, Any] = {}
    evidence: dict[str, Any] = {"censusAuthority": "git-tracked F2 candidate adapter", "candidateCount": len(seeds), "queries": []}
    provider = RustSemanticProvider(repo, target_dir)
    try:
        readiness = provider.ensure_position_ready(anchor)
        if not readiness.get("quiescent"):
            raise PublicCompilerRefusal("PUBLIC_F2_PROVIDER_NOT_READY", "Native semantic readiness was not proven; no plan compiled.")
        target_definitions = provider.definition(anchor)["result"]
        if len(target_definitions) != 1:
            raise PublicCompilerRefusal("PUBLIC_F2_TARGET_IDENTITY_UNRESOLVED", "Target must resolve to exactly one native definition.")
        target_definition = _identity(target_definitions[0])
        target_key = _key(target_definition)
        evidence.update(targetDefinition=target_definition, providerVersion=provider.lsp.version)
        for seed in seeds:
            text = (repo / seed["path"]).read_text(encoding="utf-8")
            position = _position(seed["path"], text, seed["offset"])
            definitions = [_identity(row) for row in provider.definition(position)["result"]]
            proof = {"authority": "rust-analyzer/textDocument/definition", "candidate": {
                "path": seed["path"], "line1Based": position.line + 1, "column1Based": position.character + 1},
                "definitions": definitions, "targetDefinition": target_definition}
            evidence["queries"].append(proof)
            if len(definitions) != 1:
                raise PublicCompilerRefusal("PUBLIC_F2_SEMANTIC_EVIDENCE_INCOMPLETE", json.dumps({"unknown": seed["siteKey"], "evidence": proof}, sort_keys=True))
            same = _key(definitions[0]) == target_key
            fact: dict[str, Any] = {"status": "MUST_CHANGE" if same else "DO_NOT_TOUCH",
                "authority": "rust-analyzer/textDocument/definition", "definitionEvidence": proof,
                "detail": json.dumps(proof, sort_keys=True, separators=(",", ":"))}
            if same:
                if seed.get("callSpan") is None or seed.get("declaration"):
                    # A declaration/reference is a semantic participant, not a call
                    # to be reordered. Do NOT blanket-classify GENERIC_CALL here.
                    state, bindings = "ALREADY_COMPLIANT", []
                    state_proof = [{"authority": "syntax+native_definition", "kind": "NON_CALL_PARTICIPANT", "definition": definitions[0]}]
                else:
                    bindings = []
                    search_from = text.index("(", seed["offset"]) + 1
                    for i, argument in enumerate(seed.get("arguments") or []):
                        expression = argument.strip()
                        at = text.find(argument, search_from)
                        search_from = at + len(argument) if at >= 0 else search_from
                        # Exact public role labels + a native source binding; no
                        # guessed synonyms, qualifiers, types, or fixture roles.
                        if at < 0 or expression not in context.old_role_order or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", expression):
                            break
                        at += len(argument) - len(argument.lstrip())
                        arg_definitions = [_identity(row) for row in provider.definition(_position(seed["path"], text, at))["result"]]
                        if len(arg_definitions) != 1:
                            break
                        bindings.append({"argumentIndex": i, "role": expression, "expression": expression,
                            "evidence": [{"authority": "public_role_label+native_binding", "definition": arg_definitions[0]}]})
                    roles = [row["role"] for row in bindings]
                    state = "OLD_SHAPE" if roles == context.old_role_order else "ALREADY_COMPLIANT" if roles == context.new_role_order else "UNKNOWN_STATE"
                    state_proof = [{"authority": "native_argument_bindings+public_role_order", "actualRoleOrder": roles,
                        "oldRoleOrder": context.old_role_order, "newRoleOrder": context.new_role_order}]
                fact.update(migrationState=state, roleBindings=bindings, stateEvidence=state_proof)
            facts[seed["siteKey"]] = fact
        return facts, evidence
    finally:
        provider.close()


def compile_public_f2(repo: Path, intent: dict[str, Any], target: dict[str, Any],
                      identity: dict[str, Any], registry: dict[str, Any], state_dir: Path) -> dict[str, Any]:
    migration = intent["migration"]
    policy = registry.get("operations", {}).get("API_CALL_PATTERN_MIGRATION", {}).get("publicMigrations", {}).get(migration["kind"])
    if not policy or target["language"] not in policy.get("nativeLanguages", []):
        raise PublicCompilerRefusal("PUBLIC_F2_VARIANT_NOT_INTEGRATED", "This migration/language has not passed the public native-authority gate.")
    old, new = migration["oldRoles"], migration["newRoles"]
    if len(set(old)) != 2 or sorted(old) != sorted(new) or old == new:
        raise PublicCompilerRefusal("PUBLIC_F2_ROLE_ORDER_INVALID", "Supply two distinct roles and their reversed new order.")
    context = ApiCallMigrationContext(language=target["language"],
        canonical_target=f'{target["path"]}::{target["canonicalSymbol"]}', terminal=target["name"],
        old_api_shape=policy["oldShape"], new_api_shape=policy["newShape"],
        frozen_recipe_definitions=policy["recipes"], repository_identity={key: identity[key] for key in ("commit", "tree")},
        old_role_order=old, new_role_order=new)
    facts, evidence = (_rust_facts(repo, target, context, state_dir / "native-f2-target") if context.language == "rust"
                       else _language_facts(repo, target, context, state_dir))
    return make_patch_intent("API_CALL_PATTERN_MIGRATION", context.canonical_target, language=context.language,
        oldShape=context.old_api_shape, newShape=context.new_api_shape,
        operationDetails={"engineContext": asdict(context), "semanticFacts": facts, "nativeCensusEvidence": evidence})


def _language_facts(repo: Path, target: dict[str, Any], context: ApiCallMigrationContext, state_dir: Path):
    relative, text = _source(repo, target)
    seeds = build_api_call_candidate_seeds(repo, context)
    queries = []
    def query(key, relative, source, offset):
        position = _position(relative, source, offset)
        queries.append({"key": key, **position.__dict__})
    lines = text.splitlines(keepends=True)
    line = target.get("line1Based")
    header = lines[line - 1] if isinstance(line, int) and 0 < line <= len(lines) else ""
    match = re.search(r"\b" + ('def' if context.language == 'python' else 'function') + r"\s+(" + re.escape(target["name"]) + r")\b", header)
    if not match:
        if context.language == 'python' and re.search(r'\blambda\b', header):
            raise PublicCompilerRefusal('PYTHON_F2_LAMBDA_TARGET_UNSUPPORTED', 'Lambda targets have no supported F2 function-declaration contract.')
        raise PublicCompilerRefusal("PUBLIC_TARGET_DECLARATION_UNRESOLVED", "The current public F2 target must resolve to a function declaration.")
    query('target', relative, text, sum(map(len, lines[:line-1])) + match.start(1))
    for seed in seeds:
        source = (repo/seed['path']).read_text(encoding='utf-8')
        query(seed['siteKey'], seed['path'], source, seed['offset'])
        if seed.get('callSpan') and not seed.get('declaration'):
            cursor = source.index('(', seed['offset']) + 1
            for i, argument in enumerate(seed.get('arguments') or []):
                at = source.find(argument, cursor)
                if at < 0: break
                cursor = at + len(argument)
                expression = argument.strip()
                if expression in context.old_role_order and re.fullmatch(r'[A-Za-z_$][A-Za-z0-9_$]*', expression):
                    query(f'{seed["siteKey"]}:arg:{i}', seed['path'], source, at + len(argument)-len(argument.lstrip()))
    state_dir.mkdir(parents=True, exist_ok=True)
    if context.language == 'python':
        from python_f2_definition_bridge_v1 import query_definitions
        payload = query_definitions(repo, queries, diagnostic_dir=state_dir / 'diagnostics', target_name=context.terminal)
        if payload.get('status') == 'REFUSED':
            raise PublicCompilerRefusal(payload['reason'], json.dumps(payload['detail'], sort_keys=True))
        result_code = 0
    else:
      with tempfile.TemporaryDirectory(prefix='f2-native-', dir=state_dir) as temporary:
        request = Path(temporary)/'queries.json'
        request.write_text(json.dumps(queries), encoding='utf-8')
        command = [os.environ.get('AKASHA_NODE_PATH','node'), str(Path(__file__).with_name('typescript_rename_semantic_provider_v0.mjs')),
            '--repo', str(repo), '--file', relative, '--old-name', target['name'], '--new-name', target['name'], '--definition-queries', str(request)]
        result = subprocess.run(command, capture_output=True, text=True, encoding='utf-8', timeout=120, cwd=repo)
        result_code = result.returncode
        try: payload = json.loads(result.stdout)
        except ValueError: raise PublicCompilerRefusal('PUBLIC_F2_NATIVE_PROVIDER_FAILED', result.stderr[-2000:])
    if result_code or payload.get('status') == 'REFUSED':
        raise PublicCompilerRefusal('PUBLIC_F2_NATIVE_PROVIDER_FAILED', json.dumps(payload))
    by_key = {row['key']: row['definitions'] for row in payload['results']}
    definitions = by_key['target']
    if len(definitions) != 1: raise PublicCompilerRefusal('PUBLIC_F2_TARGET_IDENTITY_UNRESOLVED', 'Native target definition is not unique.')
    target_definition = definitions[0]
    facts = {}
    for seed in seeds:
        definitions = by_key[seed['siteKey']]
        proof = {'authority':payload['authority'], 'coordinateKind':'ZERO_BASED_UTF16_LSP_RANGE', 'definitions':definitions, 'targetDefinition':target_definition}
        if len(definitions) != 1:
            raise PublicCompilerRefusal('PUBLIC_F2_SEMANTIC_EVIDENCE_INCOMPLETE', json.dumps({'siteKey':seed['siteKey'],'evidence':proof}))
        member = _key(definitions[0]) == _key(target_definition)
        fact = {'status':'MUST_CHANGE' if member else 'DO_NOT_TOUCH','authority':payload['authority'], 'definitionEvidence':proof, 'detail':json.dumps(proof,sort_keys=True)}
        if member:
            bindings = []
            if seed.get('declaration') or seed.get('callSpan') is None:
                state = 'ALREADY_COMPLIANT'
            else:
                for i, argument in enumerate(seed.get('arguments') or []):
                    definition = by_key.get(f'{seed["siteKey"]}:arg:{i}',[])
                    if len(definition) == 1:
                        bindings.append({'argumentIndex':i,'role':argument.strip(),'expression':argument.strip(),'evidence':[{'authority':'public_role_label+native_binding','definition':definition[0]}]})
                roles = [row['role'] for row in bindings]
                state = 'OLD_SHAPE' if roles == context.old_role_order else 'ALREADY_COMPLIANT' if roles == context.new_role_order else 'UNKNOWN_STATE'
            fact.update(migrationState=state,roleBindings=bindings,stateEvidence=[{'authority':'native_argument_bindings+public_role_order','kind':'NON_CALL_PARTICIPANT' if seed.get('declaration') or seed.get('callSpan') is None else 'ROLE_ORDER','bindings':bindings,'oldRoleOrder':context.old_role_order,'newRoleOrder':context.new_role_order}])
        facts[seed['siteKey']] = fact
    return facts, {'providerVersion':payload['version'],'queries':payload['results'],'candidateCount':len(seeds),'censusAuthority':'git-tracked F2 adapter before native queries'}
