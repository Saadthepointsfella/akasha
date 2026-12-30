"""Bounded AST definition exposure for F2's existing independent census.

Reuses the shipped Python source/token/parent representation. Only unique static
module/function bindings and direct local class construction are admitted. This
is not dynamic Python evaluation: unresolved receivers, decorators, inheritance,
conditional/rebound names and attribute writes return no definition.
"""
from __future__ import annotations
import ast
import hashlib
import tempfile
import traceback
from pathlib import Path
from typing import Any
from akasha_rename_operation_v0 import _source_files, _python_file, _token_for_name


class BridgeRefusal(Exception):
    def __init__(self, code, detail):
        self.code, self.detail = code, detail
        super().__init__(code)


def query_definitions(repo: Path, queries: list[dict[str, Any]], *, diagnostic_dir: Path | None = None,
                      target_name: str | None = None) -> dict[str, Any]:
    """Total public boundary: failures are explicit, never empty evidence."""
    try:
        return _query_definitions(repo, queries, target_name=target_name)
    except BridgeRefusal as error:
        return {'status': 'REFUSED', 'reason': error.code, 'detail': error.detail}
    except Exception:
        # Internal failure is NOT interpreted as absence. Full details stay local.
        trace = traceback.format_exc()
        reference = 'PYF2-' + hashlib.sha256(trace.encode()).hexdigest()[:24].upper()
        directory = diagnostic_dir or Path(tempfile.gettempdir()) / 'akasha-python-f2-diagnostics'
        try:
            directory.mkdir(parents=True, exist_ok=True)
            (directory / (reference + '.log')).write_text(trace, encoding='utf-8')
            stored = True
        except OSError:
            stored = False
        return {'status': 'REFUSED', 'reason': 'PYTHON_F2_INTERNAL_ANALYSIS_FAILURE',
                'detail': {'diagnosticRef': reference, 'diagnosticStored': stored}}


def _query_definitions(repo: Path, queries: list[dict[str, Any]], *, target_name: str | None) -> dict[str, Any]:
    files = {}
    for path in _source_files(repo, 'python'):
        relative = path.relative_to(repo).as_posix()
        try:
            text = path.read_bytes().decode('utf-8-sig')
            ast.parse(text)
        except (SyntaxError, UnicodeError) as error:
            raise BridgeRefusal('PYTHON_F2_PARSE_FAILURE', {'path': relative,
                'line1Based': getattr(error, 'lineno', None), 'column1Based': getattr(error, 'offset', None),
                'message': str(getattr(error, 'msg', 'Source is not valid UTF-8 Python'))[:240]}) from error
        row = _python_file(repo, path)
        if row is None:
            raise BridgeRefusal('PYTHON_F2_SOURCE_ANALYSIS_FAILURE', {'path': relative, 'message': 'Source token representation could not be built.'})
        files[row.path] = row
    modules = {file.module: file for file in files.values()}
    scopes: dict[tuple[str, int], dict[str, list[tuple[Any, Any]]]] = {}
    unsafe: set[tuple[str, int, str]] = set()
    chains: dict[int, tuple[ast.AST, ...]] = {}
    wildcard_scopes: set[tuple[str, int]] = set()
    def bind(file, scope, name, node, value=None):
        scopes.setdefault((file.path,id(scope)),{}).setdefault(name,[]).append((node,value))

    class ScopeVisitor(ast.NodeVisitor):
        """Statement blocks retain scope; lambdas/comprehensions own expressions."""
        def __init__(self, file):
            self.file, self.stack, self.conditional = file, [], 0

        def visit(self, node):
            chains[id(node)] = tuple(reversed(self.stack))
            return super().visit(node)

        def statements(self, rows: list[ast.stmt]):
            for statement in rows:
                if not isinstance(statement, ast.stmt):
                    raise RuntimeError('Invalid statement-list invariant')
                self.visit(statement)

        def enter(self, node, action):
            previous = self.conditional
            self.stack.append(node); self.conditional = 0
            try: action()
            finally: self.stack.pop(); self.conditional = previous

        def binding(self, name, node, value=None):
            bind(self.file, self.stack[-1], name, node, value)
            if self.conditional: self.mark_unsafe(name)

        def mark_unsafe(self, name):
            unsafe.add((self.file.path, id(self.stack[-1]), name))

        def arguments(self, args):
            for argument in [*args.posonlyargs, *args.args, *args.kwonlyargs,
                             *([args.vararg] if args.vararg else []), *([args.kwarg] if args.kwarg else [])]:
                self.binding(argument.arg, argument); self.visit(argument)

        def visit_Module(self, node):
            self.enter(node, lambda: self.statements(node.body))

        def function(self, node):
            self.binding(node.name, node)
            for expression in [*node.decorator_list, *node.args.defaults, *[x for x in node.args.kw_defaults if x],
                               *([node.returns] if node.returns else []), *getattr(node, 'type_params', [])]:
                self.visit(expression)
            self.enter(node, lambda: (self.arguments(node.args), self.statements(node.body)))
        visit_FunctionDef = function
        visit_AsyncFunctionDef = function

        def visit_ClassDef(self, node):
            self.binding(node.name, node)
            for expression in [*node.bases, *node.keywords, *node.decorator_list, *getattr(node, 'type_params', [])]: self.visit(expression)
            self.enter(node, lambda: self.statements(node.body))

        def visit_Lambda(self, node):
            for expression in [*node.args.defaults, *[x for x in node.args.kw_defaults if x]]: self.visit(expression)
            self.enter(node, lambda: (self.arguments(node.args), self.visit(node.body)))

        def comprehension(self, node):
            # A comprehension is an expression scope, not its enclosing function.
            self.enter(node, lambda: self.generic_visit(node))
        visit_ListComp = comprehension
        visit_SetComp = comprehension
        visit_DictComp = comprehension
        visit_GeneratorExp = comprehension

        def visit_Assign(self, node):
            for target in node.targets:
                if isinstance(target, ast.Name): self.binding(target.id, target, node.value)
                else: self.visit(target)
            self.visit(node.value)

        def visit_AnnAssign(self, node):
            if isinstance(node.target, ast.Name): self.binding(node.target.id, node.target, node.value)
            else: self.visit(node.target)
            self.visit(node.annotation)
            if node.value: self.visit(node.value)

        def visit_Name(self, node):
            if isinstance(node.ctx, (ast.Store, ast.Del)): self.mark_unsafe(node.id)

        def visit_NamedExpr(self, node):
            if isinstance(node.target, ast.Name):
                # Walrus binding can escape a comprehension's expression scope.
                for scope in self.stack:
                    unsafe.add((self.file.path, id(scope), node.target.id))
            self.visit(node.value)

        def visit_Global(self, node):
            for name in node.names: self.mark_unsafe(name)
        visit_Nonlocal = visit_Global

        def visit_ImportFrom(self, node):
            for alias in node.names:
                if alias.name == '*': wildcard_scopes.add((self.file.path, id(self.stack[-1])))
                elif node.level: self.mark_unsafe(alias.asname or alias.name)
                else: self.binding(alias.asname or alias.name, alias, ('from', node.module, alias.name))

        def visit_Import(self, node):
            for alias in node.names: self.binding(alias.asname or alias.name.split('.')[0], alias, ('module', alias.name))

        def block(self, node):
            # Explicit non-scope control-flow classes; generic_visit only walks
            # AST children (and lists thereof), never assumes an expr is a list.
            self.conditional += 1
            try: self.generic_visit(node)
            finally: self.conditional -= 1
        visit_If = block
        visit_For = block
        visit_AsyncFor = block
        visit_While = block
        visit_With = block
        visit_AsyncWith = block
        visit_Try = block
        visit_TryStar = block
        visit_Match = block

        def visit_ExceptHandler(self, node):
            if node.name: self.mark_unsafe(node.name)
            self.generic_visit(node)

        def visit_MatchAs(self, node):
            if node.name: self.mark_unsafe(node.name)
            self.generic_visit(node)
        visit_MatchStar = visit_MatchAs

        def visit_MatchMapping(self, node):
            if node.rest: self.mark_unsafe(node.rest)
            self.generic_visit(node)

    for file in files.values():
        ScopeVisitor(file).visit(file.tree)
        if target_name:
            for node in ast.walk(file.tree):
                parent = file.parents.get(node)
                dynamic = (isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load) and node.id == target_name
                           and not (isinstance(parent, ast.Call) and parent.func is node))
                dynamic |= isinstance(node, ast.ImportFrom) and any(a.name == '*' or (a.name == target_name and a.asname) for a in node.names)
                dynamic |= isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in {'getattr', 'setattr'} and any(isinstance(a, ast.Constant) and a.value == target_name for a in node.args[1:2])
                if dynamic:
                    raise BridgeRefusal('PYTHON_F2_DYNAMIC_BINDING_UNSUPPORTED', {'path': file.path,
                        'line1Based': getattr(node, 'lineno', None), 'message': 'Target participates in unsupported callable-value or dynamic binding; no plan compiled.'})
    def lookup(file,node,name,seen=frozenset()):
        marker=(file.path,id(node),name)
        if marker in seen: return None
        seen=seen|{marker}
        for scope in ((node,) if isinstance(node, ast.Module) else chains.get(id(node), (file.tree,))):
            if isinstance(scope,ast.ClassDef): continue  # Python methods do not close over class scope.
            if (file.path,id(scope)) in wildcard_scopes: return None
            if (file.path,id(scope),name) in unsafe: return None
            rows=scopes.get((file.path,id(scope)),{}).get(name,[])
            if len(rows)>1: return None
            if rows:
                declaration,value=rows[0]
                if isinstance(value,tuple):
                    imported=modules.get(value[1])
                    if not imported: return None
                    if value[0]=='module': return (imported,imported.tree,None)
                    return lookup(imported,imported.tree,value[2],seen)
                return file,declaration,value
        return None
    def location(file,node):
        name=getattr(node,'name',None) or getattr(node,'arg',None) or getattr(node,'id',None)
        if not name or not hasattr(node,'lineno'): return None
        token=_token_for_name(file,node.lineno-1,node.col_offset,name)
        if not token: return None
        line=file.text.splitlines()[token.line]
        start=len(line[:token.column].encode('utf-16-le'))//2
        return {'path':file.path,'range':{'start':{'line':token.line,'character':start},'end':{'line':token.line,'character':start+len(name.encode('utf-16-le'))//2}}}
    def resolve(file,node):
        if isinstance(node,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef,ast.arg)):
            if getattr(node,'decorator_list',[]): return None
            return location(file,node)
        if isinstance(node,ast.Name):
            row=lookup(file,node,node.id)
            return location(row[0],row[1]) if row and row[2] is None and not getattr(row[1],'decorator_list',[]) else None
        if isinstance(node,ast.Attribute) and isinstance(node.value,ast.Name):
            row=lookup(file,node,node.value.id)
            if not row: return None
            owner_file,declaration,value=row
            if isinstance(declaration,ast.Module):
                bound=lookup(owner_file,declaration,node.attr)
                return location(bound[0],bound[1]) if bound else None
            if isinstance(value,ast.Call) and isinstance(value.func,ast.Name):
                row=lookup(owner_file,value.func,value.func.id)
                if not row: return None
                owner_file,declaration,_=row
            if not isinstance(declaration,ast.ClassDef) or declaration.bases or declaration.decorator_list or declaration.keywords: return None
            if any(isinstance(member,(ast.FunctionDef,ast.AsyncFunctionDef)) and member.name in {'__getattr__','__getattribute__','__new__'} for member in declaration.body): return None
            # Mutation of any attribute with this spelling defeats this bounded proof.
            if any(isinstance(other,ast.Attribute) and isinstance(other.ctx,(ast.Store,ast.Del)) and other.attr==node.attr for f in files.values() for other in ast.walk(f.tree)): return None
            methods=scopes.get((owner_file.path,id(declaration)),{}).get(node.attr,[])
            if len(methods)!=1 or not isinstance(methods[0][0],(ast.FunctionDef,ast.AsyncFunctionDef)) or methods[0][0].decorator_list: return None
            return location(owner_file,methods[0][0])
        return None
    results=[]
    for query in queries:
        file=files.get(query['path'])
        matches=[]
        if file:
            lines=file.text.splitlines()
            line=query['line']; character=query['character']
            if line<len(lines):
                try: column=len(lines[line].encode('utf-16-le')[:character*2].decode('utf-16-le'))
                except UnicodeError: column=-1
                for node in ast.walk(file.tree):
                    if not isinstance(node,(ast.Name,ast.Attribute,ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef,ast.arg)): continue
                    name=getattr(node,'attr',None) or getattr(node,'name',None) or getattr(node,'arg',None) or getattr(node,'id',None)
                    if not name or not hasattr(node,'lineno') or node.lineno-1!=line: continue
                    token=_token_for_name(file,line,node.col_offset,name)
                    if token and token.column<=column<token.column+len(name): matches.append(node)
        definitions=[]
        for node in matches:
            found=resolve(file,node)
            if found and found not in definitions: definitions.append(found)
        results.append({'key':query['key'],'definitions':definitions})
    return {'authority':'python-stdlib-AST-static-binding','version':'f2-definition-bridge.v1','results':results,
            'sourceAccounting': {'examined': sorted(files), 'omitted': []}}
