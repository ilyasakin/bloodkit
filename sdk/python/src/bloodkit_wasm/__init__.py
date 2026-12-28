"""Python SDK for bloodkit — zero-import pure-Blood sandboxed Bash + VFS over Wasmtime."""

from __future__ import annotations

import base64
import importlib.resources
import json
import shlex
import struct
from dataclasses import dataclass, field
from pathlib import Path
from typing import Mapping

import wasmtime

__all__ = ["ExecResult", "FileChange", "Session", "run"]
__version__ = "1.2.0"

_DEFAULT_PREWARM_BYTES = 4 * 1024 * 1024
_DEFAULT_IN_SCRATCH = 64 * 1024
_DEFAULT_OUT_SCRATCH = 256 * 1024
_BINARY_HEADER_SIZE = 24
_CHANGE_HEADER_SIZE = 10
_FLAG_STDOUT_TRUNCATED = 1
_FLAG_STDERR_TRUNCATED = 2
_FLAG_ERROR = 4

_SHARED_ENGINE: wasmtime.Engine | None = None
_SHARED_MODULE: wasmtime.Module | None = None


@dataclass(frozen=True)
class FileChange:
    """Single virtual filesystem change recorded during a command."""

    path: str
    deleted: bool
    content: str


@dataclass(frozen=True)
class ExecResult:
    """Result of executing a Bash command inside a bloodkit Session."""

    exit_code: int
    stdout: str
    stderr: str
    cwd: str = "/work"
    stdout_truncated: bool = False
    stderr_truncated: bool = False
    changes: list[FileChange] = field(default_factory=list)


def _locate_bundled_wasm_bytes() -> bytes:
    try:
        pkg_wasm = importlib.resources.files(__name__).joinpath("bloodkit.wasm")
        if pkg_wasm.is_file():
            return pkg_wasm.read_bytes()
    except Exception:
        pass

    here = Path(__file__).resolve()
    for parent in here.parents:
        for rel in (("web", "bloodkit.wasm"), ("dist", "bloodkit.wasm")):
            candidate = parent.joinpath(*rel)
            if candidate.is_file():
                return candidate.read_bytes()

    raise FileNotFoundError(
        "Could not locate bloodkit.wasm (expected bundled in package or repo web/dist directory)."
    )


def _compile_verified_module(engine: wasmtime.Engine, wasm_bytes: bytes) -> wasmtime.Module:
    module = wasmtime.Module(engine, wasm_bytes)
    if len(module.imports) != 0:
        raise RuntimeError(
            f"bloodkit.wasm security invariant violated: expected 0 imports, got {len(module.imports)}"
        )
    return module


def _get_shared_engine_and_module() -> tuple[wasmtime.Engine, wasmtime.Module]:
    global _SHARED_ENGINE, _SHARED_MODULE
    if _SHARED_ENGINE is None or _SHARED_MODULE is None:
        _SHARED_ENGINE = wasmtime.Engine()
        _SHARED_MODULE = _compile_verified_module(_SHARED_ENGINE, _locate_bundled_wasm_bytes())
    return _SHARED_ENGINE, _SHARED_MODULE


def _normalize_relative(path: str) -> str:
    p = path.replace("\\", "/").strip()
    while p.startswith("./"):
        p = p[2:]
    return p.lstrip("/")


def _parent_dir(path: str) -> str:
    p = path.replace("\\", "/")
    idx = p.rfind("/")
    if idx <= 0:
        return ""
    return p[:idx]


def _decode_raw_exec_response(buf: bytes | bytearray, fallback_cwd: str) -> ExecResult:
    if len(buf) < _BINARY_HEADER_SIZE:
        raise ValueError(f"bloodkit binary response truncated ({len(buf)} < {_BINARY_HEADER_SIZE})")

    exit_code, flags, stdout_len, stderr_len, cwd_len, changes_count = struct.unpack_from(
        "<iIIIII", buf, 0
    )
    pos = _BINARY_HEADER_SIZE
    if pos + stdout_len + stderr_len + cwd_len > len(buf):
        raise ValueError("bloodkit binary response body truncated")

    stdout = bytes(buf[pos : pos + stdout_len]).decode("utf-8", errors="replace") if stdout_len else ""
    pos += stdout_len
    stderr = bytes(buf[pos : pos + stderr_len]).decode("utf-8", errors="replace") if stderr_len else ""
    pos += stderr_len
    cwd = bytes(buf[pos : pos + cwd_len]).decode("utf-8", errors="replace") if cwd_len else fallback_cwd
    pos += cwd_len

    if flags & _FLAG_ERROR:
        raise RuntimeError(stderr.strip() or "bloodkit session exec failed")

    changes: list[FileChange] = []
    for _ in range(changes_count):
        if pos + _CHANGE_HEADER_SIZE > len(buf):
            raise ValueError("bloodkit binary response change header truncated")
        path_len, deleted_byte, encoding, content_len = struct.unpack_from("<IBBI", buf, pos)
        pos += _CHANGE_HEADER_SIZE
        if pos + path_len + content_len > len(buf):
            raise ValueError("bloodkit binary response change payload truncated")
        path = bytes(buf[pos : pos + path_len]).decode("utf-8", errors="replace") if path_len else ""
        pos += path_len
        deleted = deleted_byte != 0
        content = ""
        if not deleted and content_len:
            raw_content = bytes(buf[pos : pos + content_len]).decode("utf-8", errors="replace")
            if encoding == 1:
                content = f"base64:{raw_content}"
            elif encoding == 2:
                content = f"hex:{raw_content}"
            else:
                content = raw_content
        pos += content_len
        changes.append(FileChange(path=path, deleted=deleted, content=content))

    return ExecResult(
        exit_code=exit_code,
        stdout=stdout,
        stderr=stderr,
        cwd=cwd,
        stdout_truncated=bool(flags & _FLAG_STDOUT_TRUNCATED),
        stderr_truncated=bool(flags & _FLAG_STDERR_TRUNCATED),
        changes=changes,
    )


class Session:
    """Persistent sandboxed Bash session backed by zero-import ``bloodkit.wasm``."""

    def __init__(
        self,
        *,
        cwd: str = "/work",
        files: Mapping[str, bytes | str] | None = None,
        env: Mapping[str, str] | None = None,
        wasm_bytes: bytes | None = None,
    ) -> None:
        self._initial_cwd = cwd or "/work"
        self._closed = False
        self._handle32 = 0
        self._in_ptr = 0
        self._in_cap = 0
        self._out_ptr = 0
        self._out_cap = 0

        if wasm_bytes is not None:
            engine = wasmtime.Engine()
            module = _compile_verified_module(engine, wasm_bytes)
        else:
            engine, module = _get_shared_engine_and_module()

        self._store = wasmtime.Store(engine)
        instance = wasmtime.Instance(self._store, module, [])
        exports = instance.exports(self._store)

        self._memory: wasmtime.Memory = exports["memory"]  # type: ignore[assignment]
        ctors = exports.get("__wasm_call_ctors")
        if ctors is not None:
            ctors(self._store)  # type: ignore[operator]
        prewarm = exports.get("bloodkit_prewarm_mem")
        if prewarm is not None:
            prewarm(self._store, _DEFAULT_PREWARM_BYTES)  # type: ignore[operator]

        self._blood_alloc = exports["blood_alloc"]
        self._blood_free = exports["blood_free"]
        self._exec_raw32 = exports["bloodkit_session_exec_raw32"]
        self._read_raw_output32 = exports["bloodkit_session_read_raw_output32"]
        self._snapshot32 = exports["bloodkit_session_snapshot32"]
        self._read_output32 = exports["bloodkit_session_read_output32"]
        self._reset32 = exports["bloodkit_session_reset32"]
        self._destroy32 = exports["bloodkit_session_destroy32"]
        create32 = exports["bloodkit_session_create32"]

        wire_files = []
        if files:
            for k in sorted(files.keys()):
                v = files[k]
                raw = v.encode("utf-8") if isinstance(v, str) else bytes(v)
                wire_files.append(
                    {
                        "path": k,
                        "content": base64.b64encode(raw).decode("ascii"),
                        "encoding": "base64",
                    }
                )
        wire_env = [{"key": k, "value": env[k]} for k in sorted(env.keys())] if env else []
        cfg_bytes = json.dumps(
            {"cwd": self._initial_cwd, "files": wire_files, "env": wire_env},
            separators=(",", ":"),
        ).encode("utf-8")

        cfg_alloc_len = max(1, len(cfg_bytes))
        cfg_ptr = int(self._blood_alloc(self._store, cfg_alloc_len, 16)) & 0xFFFFFFFF  # type: ignore[operator]
        if cfg_ptr == 0:
            raise MemoryError("blood_alloc failed for session config")
        try:
            self._memory.write(self._store, cfg_bytes, cfg_ptr)
            self._handle32 = int(create32(self._store, cfg_ptr, len(cfg_bytes))) & 0xFFFFFFFF  # type: ignore[operator]
        finally:
            self._blood_free(self._store, cfg_ptr, cfg_alloc_len)  # type: ignore[operator]

        if self._handle32 == 0:
            raise RuntimeError("bloodkit_session_create32 failed")

        self._in_cap = _DEFAULT_IN_SCRATCH
        self._in_ptr = int(self._blood_alloc(self._store, self._in_cap, 16)) & 0xFFFFFFFF  # type: ignore[operator]
        self._out_cap = _DEFAULT_OUT_SCRATCH
        self._out_ptr = int(self._blood_alloc(self._store, self._out_cap, 16)) & 0xFFFFFFFF  # type: ignore[operator]
        if self._in_ptr == 0 or self._out_ptr == 0:
            self.close()
            raise MemoryError("blood_alloc failed for session scratch buffers")

    def __enter__(self) -> Session:
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()

    def _assert_open(self) -> None:
        if self._closed or self._handle32 == 0:
            raise RuntimeError("bloodkit session is closed")

    def _ensure_in_cap(self, needed: int) -> None:
        if needed <= self._in_cap:
            return
        next_cap = max(needed, self._in_cap * 2)
        next_ptr = int(self._blood_alloc(self._store, next_cap, 16)) & 0xFFFFFFFF  # type: ignore[operator]
        if next_ptr == 0:
            raise MemoryError(f"blood_alloc({next_cap}) failed for input scratch")
        self._blood_free(self._store, self._in_ptr, self._in_cap)  # type: ignore[operator]
        self._in_ptr = next_ptr
        self._in_cap = next_cap

    def _ensure_out_cap(self, needed: int) -> None:
        if needed <= self._out_cap:
            return
        next_cap = max(needed + 1024, self._out_cap * 2)
        next_ptr = int(self._blood_alloc(self._store, next_cap, 16)) & 0xFFFFFFFF  # type: ignore[operator]
        if next_ptr == 0:
            raise MemoryError(f"blood_alloc({next_cap}) failed for output scratch")
        self._blood_free(self._store, self._out_ptr, self._out_cap)  # type: ignore[operator]
        self._out_ptr = next_ptr
        self._out_cap = next_cap

    def exec(self, command: str, stdin: str = "") -> ExecResult:
        """Execute a Bash command inside this persistent session."""
        self._assert_open()
        script_bytes = command.encode("utf-8")
        stdin_bytes = stdin.encode("utf-8") if stdin else b""
        frame = struct.pack("<II", len(script_bytes), len(stdin_bytes)) + script_bytes + stdin_bytes
        self._ensure_in_cap(len(frame))
        self._memory.write(self._store, frame, self._in_ptr)

        n = int(
            self._exec_raw32(  # type: ignore[operator]
                self._store, self._handle32, self._in_ptr, len(frame), self._out_ptr, self._out_cap
            )
        )
        if n < 0:
            self._ensure_out_cap(-n)
            n = int(
                self._read_raw_output32(  # type: ignore[operator]
                    self._store, self._handle32, self._out_ptr, self._out_cap
                )
            )
        if n < 0:
            raise RuntimeError(f"bloodkit_session_read_raw_output32 failed (code {n})")

        raw = self._memory.read(self._store, self._out_ptr, self._out_ptr + n)
        return _decode_raw_exec_response(raw, self._initial_cwd)

    def write_file(self, path: str, data: bytes | str) -> None:
        """Write bytes or UTF-8 text into the session's virtual filesystem."""
        self._assert_open()
        if not path or not path.strip():
            raise ValueError("File path must not be empty")
        raw = data.encode("utf-8") if isinstance(data, str) else bytes(data)

        parent = _parent_dir(path)
        mkdir_prefix = f"mkdir -p {shlex.quote(parent)} && " if parent else ""
        quoted = shlex.quote(path)

        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            b64 = base64.b64encode(raw).decode("ascii")
            res = self.exec(f"{mkdir_prefix}base64 -d > {quoted}", stdin=b64)
        else:
            res = self.exec(f"{mkdir_prefix}cat > {quoted}", stdin=text)

        if res.exit_code != 0:
            raise OSError(f"Failed to write VFS file {path!r}: {res.stderr.strip()}")

    def _snapshot(self) -> dict:
        self._assert_open()
        n = int(self._snapshot32(self._store, self._handle32, self._out_ptr, self._out_cap))  # type: ignore[operator]
        if n < 0:
            self._ensure_out_cap(-n)
            n = int(self._read_output32(self._store, self._handle32, self._out_ptr, self._out_cap))  # type: ignore[operator]
        if n < 0:
            raise RuntimeError(f"bloodkit_session_snapshot32 failed (code {n})")
        raw = bytes(self._memory.read(self._store, self._out_ptr, self._out_ptr + n))
        parsed = json.loads(raw.decode("utf-8"))
        if not parsed.get("ok", True):
            raise RuntimeError(parsed.get("error", "bloodkit snapshot failed"))
        return parsed

    def read_file(self, path: str) -> bytes:
        """Read raw bytes of a file from the session's virtual filesystem."""
        self._assert_open()
        if not path or not path.strip():
            raise ValueError("File path must not be empty")

        snap = self._snapshot()
        current_cwd = snap.get("cwd") or self._initial_cwd
        candidates = {path.replace("\\", "/").strip(), _normalize_relative(path)}

        init_prefix = self._initial_cwd.rstrip("/") + "/"
        p_norm = path.replace("\\", "/").strip()
        if init_prefix != "/" and p_norm.startswith(init_prefix):
            candidates.add(p_norm[len(init_prefix) :])
        if not p_norm.startswith("/"):
            cur_trimmed = current_cwd.rstrip("/")
            if cur_trimmed.startswith(init_prefix):
                sub = cur_trimmed[len(init_prefix) :]
                candidates.add(f"{sub}/{_normalize_relative(p_norm)}")

        for entry in snap.get("files", []):
            ep = entry.get("path", "")
            if ep not in candidates and _normalize_relative(ep) not in candidates:
                continue
            content = entry.get("content", "")
            encoding = entry.get("encoding", "utf8")
            if encoding == "base64":
                return base64.b64decode(content)
            if encoding == "hex":
                return bytes.fromhex(content)
            return content.encode("utf-8")

        raise FileNotFoundError(f"File not found in bloodkit VFS: {path}")

    def read_file_text(self, path: str) -> str:
        """Read a file from the session's virtual filesystem as UTF-8 text."""
        return self.read_file(path).decode("utf-8")

    def reset(self) -> None:
        """Reset VFS, cwd, variables, and shell state to the initial Session config."""
        self._assert_open()
        ok = int(self._reset32(self._store, self._handle32))  # type: ignore[operator]
        if ok != 1:
            raise RuntimeError("bloodkit_session_reset32 failed")

    def close(self) -> None:
        """Release all Wasm memory and session resources."""
        if self._closed:
            return
        self._closed = True
        if self._in_ptr:
            self._blood_free(self._store, self._in_ptr, self._in_cap)  # type: ignore[operator]
            self._in_ptr = 0
        if self._out_ptr:
            self._blood_free(self._store, self._out_ptr, self._out_cap)  # type: ignore[operator]
            self._out_ptr = 0
        if self._handle32:
            self._destroy32(self._store, self._handle32)  # type: ignore[operator]
            self._handle32 = 0


def run(
    command: str,
    stdin: str = "",
    *,
    cwd: str = "/work",
    files: Mapping[str, bytes | str] | None = None,
    env: Mapping[str, str] | None = None,
) -> ExecResult:
    """Execute a one-shot Bash command in a fresh temporary sandboxed session."""
    with Session(cwd=cwd, files=files, env=env) as session:
        return session.exec(command, stdin=stdin)
