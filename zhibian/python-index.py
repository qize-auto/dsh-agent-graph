"""Read JSON on stdin, return declarations and uses. Never import target code."""

import ast
import json
import sys


def dotted(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return dotted(node.value) + "." + node.attr
    return ""


def string(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value[:300]
    return ""


def describe(code):
    tree = ast.parse(code)
    imports, names, routes, uses, fixtures, tests, refs = [], [], [], [], [], [], []
    signals = []
    router_prefixes = {}
    include_prefixes = {}
    router_mounts = []
    import_aliases = {}
    for node in ast.walk(tree):
        if isinstance(node, (ast.Assign, ast.AnnAssign)) and isinstance(node.value, ast.Call):
            callee_end = dotted(node.value.func).split(".")[-1]
            if callee_end in ("APIRouter", "Blueprint"):
                kw = {k.arg: k.value for k in node.value.keywords}
                prefix = string(kw.get("prefix")) or string(kw.get("url_prefix"))
                if prefix.startswith("/"):
                    targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                    for target in targets:
                        if isinstance(target, ast.Name):
                            router_prefixes[target.id] = prefix.rstrip("/")
        elif isinstance(node, ast.Call):
            callee_end = dotted(node.func).split(".")[-1]
            if callee_end in ("include_router", "register_blueprint") and node.args:
                expr = dotted(node.args[0])
                kw = {k.arg: k.value for k in node.keywords}
                prefix = string(kw.get("prefix")) or string(kw.get("url_prefix"))
                if expr and prefix.startswith("/"):
                    clean_prefix = prefix.rstrip("/")
                    router_mounts.append([getattr(node, "lineno", 1), expr, clean_prefix])
                    if isinstance(node.args[0], ast.Name):
                        include_prefixes[node.args[0].id] = clean_prefix
    for node in ast.walk(tree):
        line = getattr(node, "lineno", 1)
        if isinstance(node, (ast.If, ast.IfExp, ast.ExceptHandler)):
            signals.append([line, "branch"])
        elif isinstance(node, (ast.Return, ast.Raise, ast.Await)):
            signals.append([line, type(node).__name__.lower()])
        elif isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            for target in targets:
                signals.append([line, "write", dotted(target)[:150]])
        if isinstance(node, ast.Import):
            for n in node.names:
                imports.append([line, n.name, []])
                local = n.asname or n.name.split(".")[0]
                import_aliases[local] = n.name
        elif isinstance(node, ast.ImportFrom):
            base_mod = "." * node.level + (node.module or "")
            imports.append(
                [
                    line,
                    base_mod,
                    [n.name for n in node.names],
                ]
            )
            for n in node.names:
                if n.name == "*":
                    continue
                local = n.asname or n.name
                import_aliases[local] = base_mod
                if node.module:
                    import_aliases[local + "::member"] = base_mod + "." + n.name
                elif node.level:
                    import_aliases[local + "::member"] = base_mod + n.name
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.append(
                [
                    line,
                    node.name,
                    "class" if isinstance(node, ast.ClassDef) else "function",
                    getattr(node, "end_lineno", line),
                ]
            )
            args = (
                []
                if isinstance(node, ast.ClassDef)
                else [a.arg for a in node.args.args + node.args.kwonlyargs]
            )
            for deco in node.decorator_list:
                call = isinstance(deco, ast.Call)
                label = dotted(deco.func if call else deco)
                end = label.split(".")[-1]
                if end == "fixture":
                    kw = {k.arg: k.value for k in deco.keywords} if call else {}
                    fixtures.append(
                        [
                            line,
                            string(kw.get("name")) or node.name,
                            args,
                            getattr(kw.get("autouse"), "value", False) is True,
                        ]
                    )
                if call and end == "usefixtures":
                    args.extend(s for s in map(string, deco.args) if s)
                if (
                    call
                    and end
                    in ("get", "post", "put", "delete", "patch", "websocket", "route")
                    and deco.args
                ):
                    url = string(deco.args[0])
                    owner = label.split(".")[0]
                    inc = include_prefixes.get(owner, "")
                    own = router_prefixes.get(owner, "")
                    prefix = (inc + own) if inc and not own.startswith(inc) else (own or inc)
                    if url.startswith("/") or (url == "" and prefix):
                        full_url = (
                            (prefix + url)
                            if prefix and (not url or not url.startswith(prefix))
                            else url
                        )
                        if full_url.startswith("/"):
                            routes.append([deco.lineno, end.upper(), full_url, node.name])
            if node.name.startswith("test"):
                tests.append([line, node.name, args])
        elif isinstance(node, ast.Call):
            callee = dotted(node.func)
            if callee:
                uses.append([line, callee])
                if callee in ("importlib.import_module", "__import__") and node.args:
                    spec = string(node.args[0])
                    if spec:
                        imports.append([line, spec, []])
                    else:
                        refs.append([line, "dynamic", "import"])
                if callee in ("uvicorn.run", "uvicorn.Config") and node.args:
                    target = string(node.args[0])
                    if ":" in target:
                        imports.append([line, target.split(":")[0], []])
        elif isinstance(node, ast.Constant) and isinstance(node.value, str):
            if len(node.value) < 256 and "." in node.value and "\n" not in node.value:
                refs.append([line, "literal", node.value])
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            names.append([line, node.target.id, "field", line])
    return {
        "imports": imports,
        "names": names,
        "routes": routes,
        "uses": uses,
        "fixtures": fixtures,
        "signals": signals,
        "tests": tests,
        "refs": refs,
        "router_mounts": router_mounts,
        "import_aliases": import_aliases,
    }


def main():
    source = json.loads(sys.stdin.buffer.read())
    results = []
    for code in source:
        try:
            results.append(describe(code))
        except (SyntaxError, ValueError, RecursionError) as exc:
            results.append(
                {"error": type(exc).__name__, "line": getattr(exc, "lineno", 1)}
            )
    sys.stdout.write(json.dumps(results, ensure_ascii=True, separators=(",", ":")))


if __name__ == "__main__":
    main()
