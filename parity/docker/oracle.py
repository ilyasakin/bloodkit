#!/usr/bin/env python3
"""Runs differential parity cases inside Debian bookworm GNU Bash + coreutils.

Reads JSON on stdin:
  { "files": { "rel/path": "content" }, "cases": [ { "name", "script", "stdin", "env", "files" } ] }

Writes JSON on stdout:
  { "oracle": "gnu-bookworm", "versions": {...}, "results": [ { "name", "exit_code", "stdout", "stderr", "changes" } ] }
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile


def walk_files(root: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for dirpath, _dirnames, filenames in os.walk(root):
        for fn in filenames:
            full = os.path.join(dirpath, fn)
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            with open(full, "rb") as f:
                out[rel] = f.read().decode("utf-8", errors="replace")
    return out


def compute_changes(before: dict[str, str], after: dict[str, str]) -> list[dict]:
    keys = sorted(set(before.keys()) | set(after.keys()))
    changes: list[dict] = []
    for k in keys:
        if k not in after:
            changes.append({"path": k, "deleted": True, "content": ""})
        elif k not in before or before[k] != after[k]:
            changes.append({"path": k, "deleted": False, "content": after[k]})
    return changes


def run_case(shared_files: dict[str, str], case: dict) -> dict:
    base = tempfile.mkdtemp(prefix="bloodkit-oracle-")
    work = os.path.join(base, "work")
    os.makedirs(work, exist_ok=True)
    try:
        initial = dict(shared_files)
        for k, v in (case.get("files") or {}).items():
            initial[k] = v
        for rel, content in initial.items():
            target = os.path.join(work, rel)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with open(target, "wb") as f:
                f.write(content.encode("utf-8"))

        env = {
            "PATH": "/usr/bin:/bin",
            "LC_ALL": "C.UTF-8",
            "TZ": "UTC",
            "HOME": base,
            "PWD": work,
        }
        for k, v in (case.get("env") or {}).items():
            env[k] = v

        proc = subprocess.run(
            ["bash", "-c", case["script"]],
            input=(case.get("stdin") or "").encode("utf-8"),
            cwd=work,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=10,
        )
        after = walk_files(work)
        return {
            "name": case["name"],
            "exit_code": proc.returncode,
            "stdout": proc.stdout.decode("utf-8", errors="replace"),
            "stderr": proc.stderr.decode("utf-8", errors="replace"),
            "changes": compute_changes(initial, after),
        }
    finally:
        shutil.rmtree(base, ignore_errors=True)


def tool_version(cmd: list[str]) -> str:
    try:
        out = subprocess.check_output(cmd, stderr=subprocess.STDOUT, timeout=5)
        return out.decode("utf-8", errors="replace").splitlines()[0].strip()
    except Exception:
        return "unknown"


def main() -> None:
    payload = json.load(sys.stdin)
    shared = payload.get("files") or {}
    cases = payload.get("cases") or []
    results = [run_case(shared, c) for c in cases]
    out = {
        "oracle": "gnu-bookworm",
        "versions": {
            "bash": tool_version(["bash", "--version"]),
            "coreutils": tool_version(["cat", "--version"]),
            "sed": tool_version(["sed", "--version"]),
            "grep": tool_version(["grep", "--version"]),
            "awk": tool_version(["awk", "--version"]),
            "jq": tool_version(["jq", "--version"]),
        },
        "results": results,
    }
    json.dump(out, sys.stdout, indent=2)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
