"""Create a Windows x64 distribution from an exact lock file and verified offline inputs."""

import argparse
import hashlib
import json
import shutil
import subprocess
import zipfile
from pathlib import Path

BASE = Path(__file__).resolve().parent
SOURCE = BASE.parent
RUNTIMES = {
    "node.exe": "833569f1bb586ea2e7547383f02b5f1fc3fb70fd9204399c40625603c3794588",
    "node-license.txt": "8e603aa87c70d36e497004f0dec63111511cb61b7d65ace12e10ea791599286c",
    "python-embed.zip": "52b9775fe08eb7344068fb2ea161482cd78fdccbbe921603271cd60aaaec5964",
}


def sha(p):
    with p.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def check_inputs(runtime):
    for name, expected in RUNTIMES.items():
        file = runtime / name
        if not file.is_file() or sha(file) != expected:
            raise SystemExit("RUNTIME_MISMATCH " + name)


def build(runtime, target, offline):
    check_inputs(runtime)
    if (
        target.exists()
        or target.with_name(target.name + ".zip").exists()
        or target.is_relative_to(SOURCE.parent)
    ):
        raise SystemExit("NEW_EXTERNAL_DESTINATION_REQUIRED")
    app = target / "app"
    bin_dir = target / "runtime"
    target.mkdir(parents=True)
    app.mkdir()
    bin_dir.mkdir()
    for p in [
        *SOURCE.glob("*.mjs"),
        SOURCE / "python-index.py",
        SOURCE / "package.json",
        SOURCE / "package-lock.json",
    ]:
        shutil.copyfile(p, app / p.name)
    for folder in ("contracts", "view"):
        shutil.copytree(SOURCE / folder, app / folder)
    (app / "distribution").mkdir()
    shutil.copyfile(BASE / "setup.mjs", app / "distribution" / "setup.mjs")
    for name in ("Start.cmd", "zhibian.cmd"):
        (target / name).write_text(
            (BASE / name).read_text("ascii"), encoding="ascii", newline="\r\n"
        )
    for name in ("node.exe", "node-license.txt"):
        shutil.copyfile(runtime / name, bin_dir / name)
    with zipfile.ZipFile(runtime / "python-embed.zip") as package:
        package.extractall(bin_dir / "python")
    shutil.copyfile(SOURCE.parent / "LICENSE", target / "LICENSE")
    for name in ("README.md", "AGENT-GUIDE.md", "OPERATIONS.md", "ATTESTATIONS.md"):
        if (SOURCE / name).is_file():
            shutil.copyfile(SOURCE / name, target / name)
    if (SOURCE / "examples").is_dir():
        shutil.copytree(SOURCE / "examples", target / "examples")
    npm = shutil.which("npm.cmd")
    if not npm:
        raise SystemExit("NPM_REQUIRED_FOR_BUILD")
    opts = ["--offline"] if offline else []
    subprocess.run(
        [npm, "ci", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund", *opts],
        check=True,
        cwd=app,
    )
    for key in ("doctor", "demo"):
        result = subprocess.run(
            [str(bin_dir / "node.exe"), str(app / "cli.mjs"), key],
            encoding="utf8",
            capture_output=True,
            check=True,
            cwd=target,
            timeout=90,
        )
        data = json.loads(result.stdout)
        if key == "doctor":
            assert (
                data["tools"] == 24
                and data["sqlite_write"]
                and data["python"]["available"]
            )
        else:
            assert data["restored"] and data["final_gate"] == "pass"
        print(result.stdout)
    manifest = {
        f.relative_to(target).as_posix(): sha(f)
        for f in sorted(target.rglob("*"))
        if f.is_file()
    }
    (target / "SHA256SUMS.txt").write_text(
        "".join(f"{v}  {k}\n" for k, v in manifest.items()),
        encoding="utf8",
        newline="\n",
    )
    archive = target.with_name(target.name + ".zip")
    with zipfile.ZipFile(archive, "x", zipfile.ZIP_DEFLATED, compresslevel=6) as out:
        for file in sorted(target.rglob("*")):
            if file.is_file():
                out.write(file, Path("Zhibian") / file.relative_to(target))
    with zipfile.ZipFile(archive) as package:
        if package.testzip():
            raise SystemExit("ARCHIVE_INTEGRITY")
    print(
        json.dumps(
            {
                "name": archive.name,
                "sha256": sha(archive),
                "bytes": archive.stat().st_size,
                "files": len(manifest),
            }
        )
    )


if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("--runtime", required=True, type=Path)
    cli.add_argument("--out", required=True, type=Path)
    cli.add_argument("--offline", action="store_true")
    args = cli.parse_args()
    build(args.runtime.resolve(), args.out.resolve(), args.offline)
