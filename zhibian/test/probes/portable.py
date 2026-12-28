"""Exercise an unpacked Windows release without Node, Python or Git in PATH."""

import argparse
import hashlib
import json
import os
import subprocess
import tempfile
from pathlib import Path
from zipfile import ZipFile

cli = argparse.ArgumentParser()
cli.add_argument("file", type=Path)
args = cli.parse_args()
with tempfile.TemporaryDirectory(prefix="知变 换机-") as d:
    tmp = Path(d)
    with ZipFile(args.file) as z:
        assert all(
            name.startswith("Zhibian/") and ".." not in Path(name).parts
            for name in z.namelist()
        )
        z.extractall(tmp)
    bundle = tmp / "Zhibian"
    hashes = (bundle / "SHA256SUMS.txt").read_text("utf8").splitlines()
    for row in hashes:
        expected, rel = row.split("  ", 1)
        assert hashlib.sha256((bundle / rel).read_bytes()).hexdigest() == expected, rel
    node = bundle / "runtime" / "node.exe"
    main = bundle / "app" / "cli.mjs"
    env = {
        k: v
        for k, v in os.environ.items()
        if k.upper()
        in {"TEMP", "TMP", "TMPDIR", "COMSPEC", "SYSTEMROOT", "WINDIR", "PATHEXT", "OS"}
    }
    env["PATH"] = str(Path(env["SYSTEMROOT"]) / "System32")
    env["USERPROFILE"] = str(tmp)
    env["APPDATA"] = str(tmp)
    env["LOCALAPPDATA"] = str(tmp)

    def execute(command, *params, stdin=""):
        result = subprocess.run(
            [str(command), *map(str, params)],
            input=stdin,
            check=False,
            timeout=60,
            cwd=tmp,
            env=env,
            capture_output=True,
            encoding="utf8",
        )
        assert result.returncode == 0, (result.stdout, result.stderr)
        return result.stdout

    def call(*params, stdin=""):
        return json.loads(execute(node, main, *params, stdin=stdin))

    doctor = json.loads(execute(bundle / "zhibian.cmd", "doctor"))
    assert doctor["python"]["available"] and not doctor["git"]["available"]
    assert "MCP" in execute(bundle / "Start.cmd", stdin="0\n")
    result = call("demo")
    assert (
        result["restored"]
        and result["first_gate"] == "block"
        and result["final_gate"] == "pass"
    )
    source = tmp / "验证 工程"
    source.mkdir()
    (source / "service.py").write_text("def value(): return 0\n", encoding="utf8")
    (source / "app.py").write_text(
        "from service import value\nprint(value())\n", encoding="utf8"
    )
    (source / "app.cpp").write_text('#include "unit.hpp"\n', encoding="utf8")
    (source / "unit.hpp").write_text("int get();", encoding="utf8")
    (source / ".env").write_text("sentinel_should_stay_private", encoding="utf8")
    store = tmp / "资料"
    opts = ["--root", source, "--state", store]
    cfg = call("config", *opts)
    assert Path(cfg["mcpServers"]["zhibian"]["command"]) == node

    def tool(name, params):
        return call("call", name, *opts, "--stdin", stdin=json.dumps(params))

    for initial, expected in [("unit.hpp", "app.cpp"), ("service.py", "app.py")]:
        answer = tool("impact", {"paths": [initial]})
        assert expected in [x["path"] for x in answer["downstream"] if x["hard"]], (
            answer
        )
    assert not store.exists()
    view = tool("open", {"mode": "enroll", "op_id": "start"})
    assert view["registered"]
    report = call("report", *opts, "--out", tmp / "报告.html")
    assert "sentinel_should_stay_private" not in Path(report["report"]).read_text(
        "utf8"
    )
    assert tool("audit", {"action": "verify"})["valid"]
    print(
        json.dumps(
            {
                "hashes": len(hashes),
                "doctor": doctor,
                "check": "verified",
                "demo": result,
                "python_and_cpp": True,
                "report": True,
            },
            ensure_ascii=False,
        )
    )
