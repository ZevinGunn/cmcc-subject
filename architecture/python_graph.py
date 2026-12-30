"""Read imports without importing any application or touching its runtime state."""
import ast
import hashlib
import json
import posixpath
import re
import sys
from pathlib import Path

def environment_key(node):
    if isinstance(node, ast.Call) and node.args:
        if not isinstance(node.func, ast.Attribute) or node.func.attr not in ('getenv', 'get'):
            return
        if ast.unparse(node.func) not in ('os.getenv', 'os.environ.get'):
            return
        key = node.args[0]
    elif isinstance(node, ast.Subscript) and isinstance(node.value, ast.Attribute):
        if node.value.attr != 'environ' or ast.unparse(node.value) != 'os.environ':
            return
        key = node.slice
    else:
        return
    if isinstance(key, ast.Constant) and isinstance(key.value, str) and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', key.value):
        return key.value


files = json.load(sys.stdin)
env = {}
edges = []
functions = []
errors = []
for file, project in files.items():
    try:
        tree = ast.parse(Path(file).read_bytes(), filename=file)
    except (SyntaxError, UnicodeError):
        errors.append(file)
        continue
    keys = {key for node in ast.walk(tree) if (key := environment_key(node))}
    if keys:
        env[file] = sorted(keys)
    parents = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.end_lineno - node.lineno >= 8:
            body = '\n'.join(ast.dump(line) for line in node.body)
            functions.append(dict(file=file, name=node.name, line=node.lineno,
                                  lines=node.end_lineno - node.lineno + 1,
                                  digest=hashlib.sha256(body.encode()).hexdigest()))
        if isinstance(node, ast.Import):
            level = 0
            modules = [alias.name for alias in node.names]
        elif isinstance(node, ast.ImportFrom):
            level = node.level
            parent = node.module or ''
            modules = [parent] + [parent + '.' + alias.name for alias in node.names]
        else:
            continue
        kind = 'sync'
        ancestor = node
        while ancestor in parents:
            child = ancestor
            ancestor = parents[child]
            if isinstance(ancestor, (ast.FunctionDef, ast.AsyncFunctionDef)):
                kind = 'lazy'
            if isinstance(ancestor, ast.If) and child in ancestor.body:
                guard = ancestor.test
                if getattr(guard, 'id', None) == 'TYPE_CHECKING' or getattr(guard, 'attr', None) == 'TYPE_CHECKING':
                    kind = 'type'
                    break
        directory = posixpath.dirname(file)
        roots = [project, directory]
        if level:
            for _ in range(level - 1):
                directory = posixpath.dirname(directory)
            roots = [directory]
        for module in modules:
            for root in roots:
                name = posixpath.normpath(posixpath.join(root, module.strip('.').replace('.', '/')))
                target = next((f for f in (name + '.py', name + '/__init__.py') if f in files), None)
                if target:
                    if target != file:
                        edges.append([file, target, kind])
                    break
print(json.dumps({'env': env, 'edges': edges, 'errors': errors, 'functions': functions}))
