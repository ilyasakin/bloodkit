#!/usr/bin/env python3
"""Runs differential parity cases inside Debian bookworm GNU Bash + coreutils.

Reads JSON on stdin:
  { "files": { "rel/path": "content" }, "cases": [ { "name", "suite"?, "category"?, "script", "stdin", "env", "files" } ] }

Writes JSON on stdout:
  { "oracle": "gnu-bookworm", "versions": {...}, "results": [ { "name", "suite"?, "category"?, "exit_code", "stdout", "stderr", "changes" } ] }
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
            if os.path.islink(full):
                continue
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


def prepare_sandbox() -> tuple[str, str, bool]:
    """Use deterministic /work and /home/sandbox inside container; fallback to tempdir outside."""
    if os.geteuid() == 0 and os.path.isdir("/"):
        work = "/work"
        home = "/home/sandbox"
        shutil.rmtree(work, ignore_errors=True)
        shutil.rmtree(home, ignore_errors=True)
        os.makedirs(work, exist_ok=True)
        os.makedirs(home, exist_ok=True)
        if os.path.isdir("/tmp"):
            for entry in os.listdir("/tmp"):
                p = os.path.join("/tmp", entry)
                try:
                    if os.path.islink(p) or os.path.isfile(p):
                        os.unlink(p)
                    else:
                        shutil.rmtree(p, ignore_errors=True)
                except OSError:
                    pass
        return work, home, False
    base = tempfile.mkdtemp(prefix="bloodkit-oracle-")
    work = os.path.join(base, "work")
    os.makedirs(work, exist_ok=True)
    return work, base, True


def run_case(shared_files: dict[str, str], case: dict) -> dict:
    work, home, is_temp = prepare_sandbox()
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
            "SOURCE_DATE_EPOCH": "1700000000",
            "HOME": home,
            "PWD": work,
        }
        for k, v in (case.get("env") or {}).items():
            env[k] = v

        try:
            proc = subprocess.run(
                ["bash", "-c", case["script"]],
                input=(case.get("stdin") or "").encode("utf-8"),
                cwd=work,
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=10,
            )
            exit_code = proc.returncode
            stdout = proc.stdout.decode("utf-8", errors="replace")
            stderr = proc.stderr.decode("utf-8", errors="replace")
        except subprocess.TimeoutExpired as exc:
            exit_code = 124
            stdout = (exc.stdout or b"").decode("utf-8", errors="replace")
            stderr = (exc.stderr or b"").decode("utf-8", errors="replace") + "\n[oracle timeout]"

        after = walk_files(work)
        result: dict = {
            "name": case["name"],
        }
        if case.get("suite"):
            result["suite"] = case["suite"]
        if case.get("category"):
            result["category"] = case["category"]
        result.update(
            {
                "exit_code": exit_code,
                "stdout": stdout,
                "stderr": stderr,
                "changes": compute_changes(initial, after),
            }
        )
        return result
    finally:
        if is_temp:
            shutil.rmtree(home, ignore_errors=True)
        else:
            shutil.rmtree(work, ignore_errors=True)
            shutil.rmtree(home, ignore_errors=True)


def tool_version(cmd: list[str]) -> str:
    try:
        out = subprocess.check_output(cmd, stderr=subprocess.STDOUT, timeout=5)
        return out.decode("utf-8", errors="replace").splitlines()[0].strip()
    except Exception:
        return "unknown"


def main() -> None:
    payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    shared = payload.get("files") or {}
    cases = payload.get("cases") or []
    results = [run_case(shared, c) for c in cases]
    out = {
        "oracle": "gnu-bookworm",
        "versions": {
            "bash": tool_version(["bash", "--version"]),
            "coreutils": tool_version(["cat", "--version"]),
            "diff": tool_version(["diff", "--version"]),
            "find": tool_version(["find", "--version"]),
            "grep": tool_version(["grep", "--version"]),
            "sed": tool_version(["sed", "--version"]),
            "awk": tool_version(["awk", "--version"]),
            "jq": tool_version(["jq", "--version"]),
            "patch": tool_version(["patch", "--version"]),
        },
        "results": results,
    }
    json.dump(out, sys.stdout, indent=2)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
