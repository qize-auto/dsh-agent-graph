"""Independent Python reference. Parse source strings without importing the project."""
import ast
import json
import sys
from pathlib import PurePosixPath

files = json.loads(sys.stdin.buffer.read())
modules = {}
for name in files:
    path = PurePosixPath(name).with_suffix("")
    parts = path.parts[1:] if path.parts[0] == "src" else path.parts
    key = ".".join(parts[:-1] if parts[-1] == "__init__" else parts)
    if key in modules:
        raise ValueError("Ambiguous module")
    modules[key] = name

edges = {}
for module, name in modules.items():
    package = module.split(".")
    if not name.endswith("/__init__.py"):
        package.pop()
    targets = set()
    for node in ast.walk(ast.parse(files[name].lstrip("\ufeff"))):
        if isinstance(node, ast.Import):
            targets.update(item.name for item in node.names)
        elif isinstance(node, ast.ImportFrom):
            prefix = package[:len(package) + 1 - node.level] if node.level else []
            base = ".".join(prefix + ([node.module] if node.module else []))
            targets.add(base)
            targets.update(f"{base}.{item.name}" for item in node.names)
    edges[name] = sorted(modules[key] for key in targets if key in modules)
print(json.dumps(edges))
