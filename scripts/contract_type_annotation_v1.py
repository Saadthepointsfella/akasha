"""Bounded complete annotation identity, not assignability or alias resolution.

Unknown syntax never authorizes an edit. Tokens preserve literal content and
identifier boundaries; only comments/whitespace outside literals are trivia.
"""
import ast
import re


def compare_annotations(existing: str, requested: str, language: str) -> str:
    """Three-valued whole-annotation identity; unknown never licenses mutation."""
    before = canonical_annotation(existing, language)
    after = canonical_annotation(requested, language)
    if before is None or after is None:
        return 'ANNOTATION_COMPARISON_UNKNOWN'
    return 'EXACT_ANNOTATION_MATCH' if before == after else 'DIFFERENT_ANNOTATION'


def render_annotation(text: str, language: str) -> str | None:
    """Emit a compared annotation without comments that could swallow its suffix."""
    canonical = canonical_annotation(text, language)
    if canonical is None: return None
    if language == 'python': return ast.unparse(ast.parse(text.strip(), mode='eval').body)
    return ' '.join(canonical)


def canonical_annotation(text: str, language: str):
    if not isinstance(text, str) or not text.strip() or len(text) > 8192:
        return None
    if language == 'python':
        try:
            tree = ast.parse(text.strip(), mode='eval')
            allowed = (ast.Expression, ast.Name, ast.Load, ast.Attribute, ast.Subscript,
                       ast.Tuple, ast.List, ast.Constant, ast.BinOp, ast.BitOr)
            if any(not isinstance(n, allowed) for n in ast.walk(tree)):
                return None
            return ast.dump(tree, include_attributes=False)
        except (SyntaxError, ValueError, RecursionError):
            return None
    if language not in {'typescript', 'rust'}:
        return None
    tokens = []
    i = 0
    while i < len(text):
        if text[i].isspace():
            i += 1
            continue
        if text.startswith('//', i):
            end = text.find('\n', i + 2)
            i = len(text) if end < 0 else end + 1
            continue
        if text.startswith('/*', i):
            depth = 1
            i += 2
            while i < len(text) and depth:
                if text.startswith('/*', i) and language == 'rust':
                    depth += 1; i += 2
                elif text.startswith('*/', i):
                    depth -= 1; i += 2
                else:
                    i += 1
            if depth: return None
            continue
        pattern = (r"'[A-Za-z_][A-Za-z_0-9]*" if language == 'rust' else r"(?:\"(?:\\.|[^\"\\\r\n])*\"|'(?:\\.|[^'\\\r\n])*')")
        m = re.match(pattern + r'|[A-Za-z_$][A-Za-z_0-9$]*|[0-9]+|::|[<>,.\[\]();&*|]', text[i:])
        if not m: return None
        tokens.append(m.group()); i += len(m.group())
    p = 0

    def take(t):
        nonlocal p
        if p < len(tokens) and tokens[p] == t:
            p += 1; return True
        return False

    def typ(depth=0):
        nonlocal p
        if depth > 48: raise ValueError('type nesting')
        if language == 'rust' and take('&'):
            if p < len(tokens) and tokens[p].startswith("'"): p += 1
            take('mut')
            typ(depth + 1)
            return
        readonly = language == 'typescript' and take('readonly')
        if take('('):
            if not take(')'):
                typ(depth + 1)
                while take(','):
                    if p < len(tokens) and tokens[p] == ')': break
                    typ(depth + 1)
                if not take(')'): raise ValueError('unclosed tuple')
        elif language == 'rust' and take('['):
            typ(depth + 1)
            if take(';'):
                if p >= len(tokens) or not tokens[p].isdigit(): raise ValueError('array length')
                p += 1
            if not take(']'): raise ValueError('unclosed array')
        else:
            if p >= len(tokens): raise ValueError('missing type')
            name = tokens[p]
            reserved = {'return','function','class','let','const','var','new','typeof','keyof','infer','extends','import','export'} if language == 'typescript' else {'pub','fn','mut','impl','dyn','where','let','const','return','struct','enum','trait','type'}
            if name in reserved: raise ValueError('unsupported keyword type')
            if not re.fullmatch(r'[A-Za-z_$][A-Za-z_0-9$]*', name):
                if language != 'typescript' or name[0] not in "\"'" and not name.isdigit():
                    raise ValueError('unsupported type')
            p += 1
            separator = '::' if language == 'rust' else '.'
            while take(separator):
                if p >= len(tokens) or not re.fullmatch(r'[A-Za-z_$][A-Za-z_0-9$]*', tokens[p]): raise ValueError('path')
                p += 1
            if take('<'):
                typ(depth + 1)
                while take(','): typ(depth + 1)
                if not take('>'): raise ValueError('unclosed generic')
        if language == 'typescript':
            array = False
            while take('['):
                if not take(']'): raise ValueError('unsupported indexed access')
                array = True
            if readonly and not array: raise ValueError('readonly requires supported array type')
            if take('|') or take('&'): typ(depth + 1)
    try:
        typ()
        return tuple(tokens) if p == len(tokens) else None
    except (ValueError, RecursionError):
        return None
