<p align="center">
  <img src="docs/assets/bloodkit-banner.png" alt="bloodkit — Pure Blood Sandboxed Virtual Bash & VFS" width="100%" />
</p>

<p align="center">
  <a href="https://ilyasakin.dev/bloodkit/"><img src="https://img.shields.io/badge/Live%20Playground-ilyasakin.dev%2Fbloodkit-e5192e?style=flat-square" alt="Live Playground" /></a>
  <img src="https://img.shields.io/badge/version-v1.2.0-e5192e?style=flat-square" alt="v1.2.0" />
  <img src="https://img.shields.io/badge/Blood-caps%3A%20%5B%5D-111827?style=flat-square&labelColor=b91c1c" alt="caps: []" />
  <img src="https://img.shields.io/badge/Wasm%20Imports-0-16a34a?style=flat-square" alt="0 Wasm imports" />
  <img src="https://img.shields.io/badge/GNU%20Bookworm%20Parity-100%25-2563eb?style=flat-square" alt="100% GNU Parity" />
</p>

<p align="center">
  <strong><a href="https://ilyasakin.dev/bloodkit/">Launch Live Wasm Playground &rarr; https://ilyasakin.dev/bloodkit/</a></strong>
</p>

# bloodkit

A sandboxed virtual Bash interpreter and in-memory virtual filesystem written in **pure Blood (`caps: []`)**, compiling from a single codebase to **native binaries, an in-process Node N-API addon, a zero-import WebAssembly module (browser & Node), and a C ABI shared library**.

Inspired by [`bashkit`](https://github.com/everruns/bashkit) and [`just-bash`](https://github.com/vercel-labs/just-bash) — purpose-built for AI coding-agent sandboxes, deterministic script execution, and interactive browser terminals with **compile-time proven zero host syscalls** in the core package.

## Why bloodkit v1.2.0 Wasm Turbo

- **Compile-time sandbox proof (`caps: []`)**: Both `core/` and `wasm/` declare zero Blood capabilities — no filesystem, network, clock, process, or FFI syscalls can even compile. The resulting `bloodkit.wasm` is verified on every build to have **`0` WebAssembly host imports** (`28` exports).
- **Single codebase, six targets**: Native CLI (`dist/bloodkit`), in-process Node N-API addon (`dist/bloodkit_napi.node` + `dist/libbloodkit.{dylib,so}`), zero-import Wasm (`web/bloodkit.wasm` at `494.4 KiB` brotli with `--opt z`, or `dist/bloodkit.wasm` at `651.4 KiB` brotli with `--opt 3 --lto full`), Wasmtime AOT `.cwasm` (`dist/bloodkit.cwasm` at `4.98 MiB` via Cranelift `-O opt-level=2`), C ABI shared library (`dist/bloodkit.h`), and a zero-dependency JS/TS SDK (`sdk/js/`).
- **v1.2.0 Wasm Turbo Engine**:
  - **Zero-BigInt `u32` handle ABI, Batch Execution & `prewarm_mem`**: New `*32` Wasm ABI exports (`bloodkit_session_exec_raw32`, `bloodkit_session_exec_batch_raw32`, `bloodkit_prewarm_mem`) eliminate JS `BigInt` marshalling overhead, pre-grow linear memory to avoid mid-loop reallocations, and execute multi-command batches in a single Wasm boundary crossing (`execBatchSync` / `execBatch`).
  - **Cached Wasm memory views & ASCII UTF-8 fast-path (`sdk/js/`, `web/`)**: Reuses `Uint8Array`/`DataView` handles across calls (auto-resyncing on `memory.grow`) and encodes/decodes ASCII strings directly into linear memory without `TextEncoder`/`TextDecoder` churn.
  - **Near-native Wasm performance**: Warm V8 TurboFan Wasm reaches **0.004 ms** single-command latency (**2.00×** of Native N-API), **3.12 ms** for 100 AI agent commands (**2.24×** of Native, **8.7×** faster than `@everruns/bashkit-wasm`), and **1.60 ms** on a 500-file Large-VFS (**1.32×** of Native). With Batch ABI (`execBatchSync`), 100 agent commands run in **1.87 ms** (**1.35×** of Native, **53,532 ops/s**) and 50 Large-VFS commands run in **1.36 ms** (**1.12×** of Native)!
  - **Wasmtime 52.0.0 AOT (`.cwasm`)**: Precompiled `dist/bloodkit.cwasm` cuts cold Wasmtime CLI startup from **279.1 ms** (uncached JIT) down to **5.22 ms** (**53.46×** faster) at `12.83 MiB` peak RSS with `0` host imports.
- **v1.1.0 Turbo Core Engine**:
  - **O(1) Copy-on-Write VFS journal & directory index**: Eliminates full-VFS cloning and directory scans per command — `echo` takes **3.2 µs** (Native) / **4.3 µs** (Warm Wasm) and single-file `sed -i` takes **13.2 µs** (Native) / **23.8 µs** (Warm Wasm) over a 500-file (1.19 MiB) virtual repo.
  - **Bitset / Prefilter / Thompson-NFA regex & zero-copy streaming coreutils**: Linear-time regex engine with byte-slice zero-copy VFS reads (`Vfs.read_bytes_view`) across `grep`, `sed`, `awk`, `wc`, `cut`, `tr`, `sort`, `uniq`, and `diff`.
  - **In-Process Node N-API addon (`sdk/native/`)**: Direct C ABI binding inside Node.js (`52.2 KiB` addon, `0` IPC overhead) delivering **0.002 ms** warm latency and **1.39 ms** for 100 AI agent commands (**71,772.5 ops/s**, **723.72×** faster than GNU bash).
  - **AST script cache (`eval_script_cached`)**: Caches parsed ASTs across repeated session commands to skip redundant lexing and parsing on hot loops.
- **100% GNU Bookworm differential parity**: Every shell construct, expansion, text filter, and VFS utility is differentially verified against real Debian bookworm GNU Bash + GNU coreutils, with strict byte-for-byte `Native === Wasm` determinism.
- **Persistent sessions & ChangeSet diffs**: Execute multi-turn agent workflows with persistent `cwd`, environment, functions, arrays, and VFS state, inspecting exact per-command and cumulative file diffs.
- **Interactive Wasm Playground**: Zero-CDN browser workbench (`web/`) with VFS explorer, live ChangeSet diff viewer, interactive REPL terminal, and JSON ABI inspector.

## Architecture

| Package | Path | Capabilities | Purpose |
|---|---|---|---|
| `bloodkit` | `core/` | `caps: []` | Pure binary-safe CoW VFS + dir index + symlinks + ChangeSet diff, lexer, parser, AST cache, evaluator, `Session`, `SandboxLimits`/`GuardPolicy`, Thompson-NFA regex & zero-copy GNU-parity builtins, JSON + Binary API |
| `bloodkit.cli` | `cli/` | `caps: [.Stdio, .Env]` | Native CLI (`bloodkit -c "..."`, `--json-stdio`, persistent `--session-ndjson`) |
| `bloodkit.wasm` | `wasm/` | `caps: []` | Zero-import WebAssembly & native C ABI cdylib (`28` exports: `bloodkit_run_json`, JSON/Binary/u32/Batch session ABI & `prewarm_mem`) |
| JS/TS, N-API & C SDKs | `sdk/` | Host wrapper | Zero-dependency ESM/TS SDK (`sdk/js/`), in-process Node N-API addon (`sdk/native/`), and C ABI smoke suite (`sdk/c/`) |
| Parity harness & fuzzer | `parity/` | Docker (oracle only) | 3-way differential testing & seeded fuzzing: GNU Bash (Debian bookworm) vs Native vs Wasm |
| Benchmark suite | `bench/` | Node + `/usr/bin/time` | Reproducible cold/warm latency, 100-command agent edit loop, 500-file Large-VFS scaling, Peak RSS & binary size suite |
| Browser playground | `web/` | Browser (zero CDN) | Interactive Wasm playground with VFS explorer, ChangeSet diff viewer, REPL & examples |

## Security Model, Resource Limits & GuardFS Policy

`bloodkit` enforces defense in depth at compile time and runtime:

1. **Zero Host Capabilities (`caps: []`)**: Neither `core/` nor `wasm/` holds any host I/O capability. Even a hypothetical interpreter bug cannot open host files, spawn host processes, or open sockets because no host imports exist in `dist/bloodkit.wasm`.
2. **Hard Resource Limits (`SandboxLimits`)**: Configurable per-request caps protect against infinite loops, fork/recursion bombs, regex backtracking, and output/VFS OOM attacks:
   - `max_steps`, `max_loop_iters`, `max_call_depth`, `max_regex_steps`
   - `max_output_bytes` (with `stdout_truncated` / `stderr_truncated` indicators on `RunResponse`)
   - `max_vfs_bytes`, `max_file_size`, `max_file_count`
3. **GuardFS & Command Policy (`GuardPolicy`)**:
   - `read_only_paths` and `read_only_prefixes` block writes/mutations to protected workspace paths (redirections and mutating builtins).
   - `allow_commands` / `deny_commands` gate command execution before dispatch with customizable per-command denial hints (exit code `126`).
4. **HashDoS Resistance & Determinism**: Shell variable/env maps use `std.SecureMap` and virtual timestamps (`date`) run against a deterministic virtual epoch so `Native === Wasm` remains byte-identical.

## Quickstart & Build Modes

Requires [Blood](https://blood-lang.org) (`v0.0.23+`), Clang 16+, Node 20+, and `wasm-ld` (or `rust-lld` via `scripts/wasm-ld`).

```sh
# 1. Typecheck, test, and lint (0 warnings)
blood check
blood test
blood lint

# 2. Fast dev build (Native + Wasm -> dist/ and web/bloodkit.wasm)
./scripts/build.sh

# 3. Browser size-optimized Wasm build (--release --opt z --lto full -> web/bloodkit.wasm)
./scripts/build.sh --release --wasm-only

# 4. Speed-optimized build (--release --opt 3 --lto full) + C ABI + Node N-API + Wasmtime AOT (.cwasm)
./scripts/build.sh --speed --emit-c --aot

# 5. Run the Native CLI (one-shot, JSON stdio, or persistent NDJSON session)
./dist/bloodkit -c 'echo hello > a.txt && cat a.txt'
./dist/bloodkit --json-stdio < request.json
./dist/bloodkit --session-ndjson
```

### Build Script Flags (`scripts/build.sh`)

| Flag | Behavior |
|---|---|
| *(default)* / `--dev` | Fast incremental dev build of `dist/bloodkit` and `dist/bloodkit.wasm` |
| `--release` | Size-optimized build with `blood build --release --opt z --lto full` (runs `wasm-opt -Oz` if available; updates `web/bloodkit.wasm` at `494.4 KiB` brotli) |
| `--speed` | Speed-optimized build with `blood build --release --opt 3 --lto full` (runs `wasm-opt -O4` if available; preserves `web/bloodkit.wasm` unless `--update-web` is passed) |
| `--pgo` | Optional Profile-Guided Optimization pass for native targets (implies `--speed` unless `--release` is set) |
| `--emit-c` | Also emits `dist/libbloodkit.{dylib,so}`, generated `dist/bloodkit.h`, and the Node N-API addon `dist/bloodkit_napi.node` |
| `--aot` | Also AOT-compiles `dist/bloodkit.wasm` → `dist/bloodkit.cwasm` via `wasmtime compile -O opt-level=2` (if `wasmtime` is on `PATH`) |
| `--update-web` | Copy `dist/bloodkit.wasm` to `web/bloodkit.wasm` (default on for `--dev`/`--release`, off for `--speed`) |
| `--wasm-only` | Builds only `dist/bloodkit.wasm` (used with `--release` for `web/bloodkit.wasm` / Vercel / GitHub Pages) |
| `--native-only` | Builds only `dist/bloodkit` |

Every build prints a raw / `gzip -9` / `brotli` size telemetry table and asserts `WebAssembly.Module.imports(mod).length === 0`.

## Embeddable SDKs, Node N-API & C ABI

### JavaScript / TypeScript SDK (`sdk/js/`) & In-Process Node N-API (`sdk/native/`)

Zero-dependency ESM package with full `.d.ts` types, supporting **zero-import Wasm** with automatic Zero-JSON Binary + `u32` handle + Batch (`execBatchSync`/`execBatch`) ABI (Browser & Node), **In-Process Node N-API** (`dist/bloodkit_napi.node`, microsecond latency), and **Native CLI `--session-ndjson`** (Node):

```js
import { createSession, runOnce } from './sdk/js/lib/index.js';

// One-shot sandboxed run
const res = await runOnce({
  script: 'grep -rn TODO src/ | wc -l',
  files: [{ path: 'src/app.js', content: '// TODO: ship v1.2\n' }],
});

// Persistent multi-turn AI agent session (preserves VFS, cwd, env, functions, arrays)
const session = await createSession({
  cwd: '/work',
  files: [{ path: 'README.md', content: '# Demo\n' }],
});
await session.exec('export ROLE=agent && mkdir -p out');
const step = await session.exec('echo "hello $ROLE" > out/msg.txt && cat out/msg.txt');
console.log(step.stdout, step.changes); // per-call ChangeSet diff

// Single-crossing Wasm Turbo batch execution (execBatchSync / execBatch)
const batch = await session.execBatch(['wc -l out/msg.txt', 'cat out/msg.txt']);
const snap = await session.snapshot();  // full VFS + cumulative diff
await session.close();
```

Run the SDK and N-API test suites:

```sh
cd sdk/js && npm run build && npm test
node --test sdk/native/test.mjs
```

### Native C ABI (`dist/libbloodkit.{dylib,so}` + `dist/bloodkit.h`)

Build the native shared library and auto-generated C header with `./scripts/build.sh --release --emit-c` (or `./scripts/build-c.sh`), then embed directly from C, C++, Rust, Go, or Python `ctypes`:

```c
#include "dist/bloodkit.h"
#include <stdio.h>
#include <string.h>

int main(void) {
  const char *req = "{\"script\":\"echo hello from C ABI\",\"files\":[],\"env\":[]}";
  uint8_t out[4096];
  int64_t n = bloodkit_run_json((const uint8_t *)req, strlen(req), out, sizeof(out));
  if (n > 0) fwrite(out, 1, (size_t)n, stdout);
  return 0;
}
```

Run the C ABI smoke test:

```sh
./sdk/c/test.sh
```

## Head-to-Head Benchmarks

Reproduce locally after `./scripts/build.sh --release --wasm-only` (for browser `--opt z` `web/bloodkit.wasm`) and `./scripts/build.sh --speed --emit-c --aot` (for `--opt 3 --lto full` `dist/` binaries, N-API addon, and Wasmtime `.cwasm`):

```sh
# Optional: install competitor packages in an isolated temp folder outside the repo
mkdir -p /tmp/bloodkit-bench-deps && (cd /tmp/bloodkit-bench-deps && npm init -y && npm install just-bash @everruns/bashkit @everruns/bashkit-wasm)

# Run the full head-to-head suite and refresh bench/results.json
node bench/run.mjs --profile "--opt 3 --lto full"
```

_Measured on 2026-12-27 · Apple M3 Pro (11 cores, 36 GiB RAM) · macOS 27.2.1 (arm64) · Node v24.24.0 · `blood 0.0.23` (`--release --opt 3 --lto full` for `dist/`, `--release --opt z --lto full` for browser `web/bloodkit.wasm`)._
_Verified engines: `bloodkit v1.2.0` (Wasm ABIs: Binary+u32+Batch, `prewarm_mem`: active, Native N-API: active, Wasmtime AOT: `52.0.0`) · `just-bash@3.6.5` (Apache-2.0) · `@everruns/bashkit@0.25.0` (MIT, native Rust NAPI-RS) · `@everruns/bashkit-wasm@0.25.0` (MIT, Rust `wasm-bindgen`) · `GNU bash 5.3.20`. Raw JSON results live in [`bench/results.json`](bench/results.json) (see [`bench/README.md`](bench/README.md) for methodology; every command in every engine asserts exit code `0` and verified outputs)._

### 1. 100-Command AI Agent Edit Loop (`find`, `grep`, `sed -i`, `awk`, `jq`, `sort|uniq`, `diff -u`)

10 cycles of 10 identical coding-agent commands over the exact same 8-file workspace (`src/`, `config/app.json`, `data/metrics.csv`, `logs/app.log`):

| Engine | Total (100 cmds) | Throughput | Speedup vs System `bash` | Wasm / Native Ratio |
|---|---:|---:|---:|---:|
| **bloodkit Native** (In-Process N-API) | **1.39 ms** | **71,772.5 ops/s** | **723.72×** | **1.00×** |
| **bloodkit Wasm** (Warm TurboFan Batch ABI, 1 call, 0 imports) | **1.87 ms** | **53,532.0 ops/s** | **537.95×** | **1.35×** |
| **bloodkit Wasm** (Warm V8 TurboFan, Binary+u32+Batch, 0 imports) | **3.12 ms** | **32,078.7 ops/s** | **322.43×** | **2.24×** |
| **bloodkit Native** (`--session-ndjson`) | **4.05 ms** | **24,665.0 ops/s** | **248.39×** | 2.91× |
| **bloodkit Wasm** (stateless `run_json`, 0 imports) | 6.31 ms | 15,842.9 ops/s | 159.42× | 4.54× |
| **bloodkit Wasm** (Cold Liftoff, Binary+u32+Batch, 0 imports) | 12.9 ms | 7,756.7 ops/s | 78.04× | 9.27× |
| `@everruns/bashkit-wasm@0.25.0` (Warm V8 TurboFan) | 27.1 ms | 3,691.3 ops/s | 37.13× | — |
| `@everruns/bashkit@0.25.0` (Native Rust NAPI-RS) | 48.9 ms | 2,047.1 ops/s | 20.59× | — |
| `@everruns/bashkit-wasm@0.25.0` (Cold Liftoff) | 71.8 ms | 1,393.2 ops/s | 14.01× | — |
| `just-bash@3.6.5` (TypeScript / Node) | 168.4 ms | 593.9 ops/s | 5.97× | — |
| **bloodkit Native** (`--json-stdio`, process/cmd) | 271.0 ms | 369.0 ops/s | 3.71× | — |
| System `GNU bash 5.3.20` (disk temp workspace) | 1,006.0 ms | 99.4 ops/s | 1.00× | — |

### 2. Cold Start & Warm Single-Command Latency

| Engine | Fresh Sandbox / Spawn Median | Cold Load + 1st Run (Fresh Isolate) | Warm Median (100 runs) | Warm p95 |
|---|---:|---:|---:|---:|
| **bloodkit Native** (In-Process N-API) | **0.010 ms** | **3.77 ms** | **0.002 ms** | **0.003 ms** |
| **bloodkit Wasm** (Warm V8 TurboFan, Binary+u32+Batch, 0 imports) | **0.074 ms** | **15.2 ms** | **0.004 ms** | **0.006 ms** |
| **bloodkit Wasm** (Cold Liftoff, Binary+u32+Batch, 0 imports) | **0.074 ms** | **15.2 ms** | 0.008 ms | 0.030 ms |
| **bloodkit Wasm** (stateless `run_json`) | **0.074 ms** | **15.2 ms** | 0.012 ms | 0.033 ms |
| **bloodkit Native** (`--session-ndjson`) | 2.48 ms | 2.48 ms | **0.014 ms** | **0.073 ms** |
| **bloodkit Native** (`--json-stdio`, process/cmd) | 2.48 ms | 2.48 ms | 2.32 ms | 2.90 ms |
| `@everruns/bashkit@0.25.0` (Native Rust NAPI-RS) | 0.102 ms | 6.86 ms | 0.011 ms | 0.014 ms |
| `@everruns/bashkit-wasm@0.25.0` (Warm V8 TurboFan) | 0.162 ms | 38.2 ms | 0.018 ms | 0.022 ms |
| `@everruns/bashkit-wasm@0.25.0` (Cold Liftoff) | 0.162 ms | 38.2 ms | 0.033 ms | 0.103 ms |
| `just-bash@3.6.5` (TypeScript / Node) | 1.42 ms | 79.2 ms | 0.527 ms | 0.941 ms |
| System `GNU bash -c` | 6.62 ms | 6.62 ms | 6.14 ms | 7.04 ms |

### 3. 500-File Large-VFS Scaling (500 files, 1.19 MiB virtual repo, 50 cmds)

Measures O(1) CoW VFS journal and directory-index scaling on a realistic 500-file repository across read-only commands, mixed read/search queries, and single-file in-place mutations (`sed -i`):

| Engine | Read-Only `echo` Median | Read-Only Mix Median | Single-File `sed -i` Median | Total (50 cmds) | Throughput | Wasm / Native |
|---|---:|---:|---:|---:|---:|---:|
| **bloodkit Native** (In-Process N-API) | **3.2 µs** | **13.7 µs** | **13.2 µs** | **1.21 ms** | **41,472.3 ops/s** | **1.00×** |
| **bloodkit Wasm** (Warm TurboFan Batch ABI, 1 call, 0 imports) | — (batch) | — (batch) | — (batch) | **1.36 ms** | **36,836.9 ops/s** | **1.12×** |
| **bloodkit Wasm** (Warm V8 TurboFan, Binary+u32+Batch, 0 imports) | **4.3 µs** | **27.0 µs** | **23.8 µs** | **1.60 ms** | **31,320.1 ops/s** | **1.32×** |
| **bloodkit Native** (`--session-ndjson`) | **21.7 µs** | **38.6 µs** | **47.5 µs** | **2.55 ms** | **19,626.8 ops/s** | 2.11× |
| **bloodkit Wasm** (Cold Liftoff, Binary+u32+Batch, 0 imports) | 7.5 µs | 38.9 µs | 33.9 µs | 2.89 ms | 17,328.5 ops/s | 2.39× |
| `@everruns/bashkit@0.25.0` (Native Rust NAPI-RS) | 16.4 µs | 99.9 µs | 70.3 µs | 12.2 ms | 4,097.9 ops/s | — |
| `@everruns/bashkit-wasm@0.25.0` (Warm V8 TurboFan) | 34.1 µs | 132 µs | 104 µs | 14.4 ms | 3,463.8 ops/s | — |
| `@everruns/bashkit-wasm@0.25.0` (Cold Liftoff) | 26.6 µs | 144 µs | 106 µs | 18.3 ms | 2,728.2 ops/s | — |
| `just-bash@3.6.5` (TypeScript / Node) | 547 µs | 692 µs | 727 µs | 53.9 ms | 927.0 ops/s | — |

### 4. Wasm / Native Ratio & Liftoff → TurboFan Tier-Up Summary

| Workload | Cold Liftoff Wasm / Native | Warm TurboFan Wasm / Native | Batch Wasm / Native | Liftoff → TurboFan Speedup |
|---|---:|---:|---:|---:|
| Warm Single-Cmd Latency | 4.00× | **2.00×** | — | **2.00×** |
| 100-Cmd AI Agent Edit Loop | 9.27× | **2.24×** | **1.35×** | **4.14×** |
| 500-File Large-VFS (50 cmds) | 2.39× | **1.32×** | **1.12×** | **1.81×** |

### 5. Wasmtime AOT (`.cwasm`) — `wasmtime 52.0.0` (Cranelift `-O opt-level=2`)

| Metric | Value |
|---|---:|
| `.cwasm` AOT Artifact (`-O opt-level=2`) | **4.98 MiB** raw / 2.49 MiB gzip / 2.07 MiB brotli (`1.95×` of `.wasm`) |
| `wasmtime compile -O opt-level=2` Median | **288.9 ms** |
| Cold AOT CLI Invoke (`--allow-precompiled --invoke __wasm_call_ctors`) | **5.22 ms** median / 5.88 ms p95 |
| Uncached Cold JIT CLI Invoke (`-C cache=n --invoke __wasm_call_ctors`) | 279.1 ms median (**53.46×** faster with AOT) |
| Wasmtime AOT Cold Invoke Peak RSS | **12.83 MiB** |

_CLI-only probe (one OS process per invoke); in-process Wasmtime embedders deserialize `.cwasm` once via `Module::deserialize_file` with `0` host imports (see [`bench/wasmtime-aot/README.md`](bench/wasmtime-aot/README.md))._

### 6. Artifact & Bundle Footprint

| Artifact / Runtime | Raw | Gzip (-9) | Brotli | Wasm Host Imports |
|---|---:|---:|---:|---:|
| **bloodkit** `web/bloodkit.wasm` (`--opt z --lto full`, browser) | **1.77 MiB** | 676.0 KiB | **494.4 KiB** | **0** (28 exports, Binary+u32+Batch) |
| **bloodkit** `dist/bloodkit.wasm` (`--opt 3 --lto full`, speed) | 2.56 MiB | 934.1 KiB | 651.4 KiB | **0** (28 exports, Binary+u32+Batch) |
| **bloodkit** `dist/bloodkit.cwasm` (`wasmtime 52.0.0`, `-O opt-level=2`) | 4.98 MiB | 2.49 MiB | 2.07 MiB | **0** (Wasmtime Cranelift AOT) |
| **bloodkit** `dist/bloodkit` (`--opt 3 --lto full`, Native CLI) | **2.23 MiB** | 1.15 MiB | 832.5 KiB | — |
| **bloodkit** `dist/libbloodkit.dylib` (`--opt 3 --lto full`, C ABI) | **2.34 MiB** | 1.21 MiB | 872.6 KiB | — |
| **bloodkit** `dist/bloodkit_napi.node` (Node N-API addon) | **52.2 KiB** | 6.6 KiB | **5.4 KiB** | Native N-API addon |
| `just-bash@3.6.5` browser bundle (`pkg: 21.28 MiB`) | 1.25 MiB | 362.9 KiB | **295.4 KiB** | JS runtime (no Wasm) |
| `@everruns/bashkit-wasm@0.25.0` `.wasm` (`pkg: 20.94 MiB`) | 7.53 MiB | 3.00 MiB | 2.42 MiB | 75 (84 exports, JS-only) |
| `@everruns/bashkit@0.25.0` `darwin-arm64.node` (`pkg: 229.35 MiB`) | 39.99 MiB | — | — | Native NAPI-RS addon |

### 7. Peak Memory Footprint

| Target | Metric | Value |
|---|---|---:|
| **bloodkit Native** (`--json-stdio`, standalone) | Peak RSS | **3.20 MiB** |
| **bloodkit Native** (`-c`, standalone) | Peak RSS | **3.20 MiB** |
| **bloodkit Wasm** (after 100-cmd session loop, prewarmed) | Wasm Linear Memory | **5.13 MiB** (`5,373,952 B`) |
| System `GNU bash -c` (standalone) | Peak RSS | 6.55 MiB |
| **bloodkit Wasmtime AOT** (cold CLI invoke) | Peak RSS | **12.83 MiB** |
| Node.js `v24.24.0` empty process (baseline) | Peak RSS | 42.34 MiB |
| **bloodkit Native (N-API)** inside Node.js (fresh isolate) | Peak RSS | **49.31 MiB** |
| `@everruns/bashkit@0.25.0` inside Node.js (fresh isolate) | Peak RSS | 56.36 MiB |
| **bloodkit Wasm** inside Node.js (fresh isolate) | Peak RSS | 61.27 MiB |
| `just-bash@3.6.5` inside Node.js (fresh isolate) | Peak RSS | 80.84 MiB |
| `@everruns/bashkit-wasm@0.25.0` inside Node.js (fresh isolate) | Peak RSS | 85.27 MiB |

## Feature Comparison (`bloodkit` vs `just-bash` vs `bashkit` vs Docker + GNU Bash)

| Dimension | `bloodkit v1.2.0` | `just-bash@3.6.5` (Vercel Labs) | `bashkit@0.25.0` (Everruns) | Docker + GNU Bash |
|---|---|---|---|---|
| **Language & License** | Pure Blood (`caps: []`) | TypeScript (Apache-2.0) | Rust (MIT) | C / Linux container (GPL-3.0) |
| **Syscall / Capability Isolation** | **Compile-time `caps: []` proof** (`0` Wasm host imports; core cannot link host I/O) | Host JS/V8 realm (no VM isolation; scoped `DefenseInDepthBox` hardening) | Rust in-process sandbox (no `fork`/`exec`; Wasm build has 75 `wasm-bindgen` JS imports) | OS kernel namespaces, cgroups, seccomp/AppArmor |
| **Native Binary & N-API Addon** | **2.23 MiB** CLI (`--opt 3`) + **52.2 KiB** Node N-API addon (`2.34 MiB` `libbloodkit.dylib`) | Node.js CLI wrapper (`just-bash`) | Rust CLI (`bashkit-cli`) / `39.99 MiB` NAPI-RS addon | Full container image (~50–100+ MiB) |
| **Zero-Import Browser & AOT Wasm** | **Yes** — `1.77 MiB` (`494.4 KiB` brotli `--opt z`), **`0` imports**, Binary+u32+Batch ABI (browsers, Node, Wasmtime AOT `.cwasm`, Wasmer, Edge) | Pure JS browser bundle (`1.25 MiB` / `295.4 KiB` brotli; Node-only extras disabled) | `7.53 MiB` (`2.42 MiB` brotli), **75 imports** (`wasm-bindgen` JS hosts only; no Wasmtime/Wasmer) | No |
| **C ABI & Multi-Language Embedding** | **Yes** — C ABI cdylib (`libbloodkit.{dylib,so}` + `bloodkit.h` for C/C++/Rust/Go/Python) + In-Process Node N-API + zero-dep JS/TS SDK | JavaScript / TypeScript only | Rust crate, PyO3 Python, NAPI-RS JS/TS, Browser Wasm | Docker Engine API / CLI |
| **GNU Bookworm Differential Parity** | **371/371 (100.0%)** across 9 suites + **4,000+ seeded fuzz** runs + byte-identical `Native === Wasm` | Broad compatibility suite (minor GNU divergences e.g. `grep -rn` paths, `uniq -c` padding; no `patch`) | POSIX 1003.1-2024 + extensive Rust test suite | Reference GNU oracle itself |
| **Built-in Tools** | ~80 shell/text/VFS/data tools (`grep`, `sed`, `awk`, `jq`, `patch`, `find`, `diff`, `date`, `sha256sum`, `mktemp`, `sort`, `uniq`, `xargs`, `comm`, `paste`, `xxd`, `od`, `tree`, `stat`, …) | 60+ tools (`grep`, `rg`, `sed`, `awk`, `jq`, `yq`, `xan`, `tar`, `gzip`, `curl`, optional Node `python3`/`js-exec`/`sqlite3`; no `patch`) | **200+ tools** (`grep`, `sed`, `awk`, `jq`, `yq`, `patch`, `tar`, `curl`/`wget`, optional Monty/CPython, ZapCode TS, Turso SQLite, Git, `vi`/`less`) | Full Linux distro userspace & package manager |
| **Binary-Safe VFS & Symlinks** | O(1) CoW journal + dir-indexed binary-safe VFS + virtual symlinks (`ln -s`, `readlink`, `realpath`) | `InMemoryFs`, `OverlayFs`, `ReadWriteFs`, `MountableFs` + symlinks & hard links | `InMemoryFs`, `OverlayFs`, `MountableFs`, `LazyFs`, `RealFs` + symlinks | Full POSIX filesystem / overlay2 |
| **GuardFS / Policy / Resource Limits** | `SandboxLimits` (steps/loops/depth/regex/output/VFS) + `GuardPolicy` read-only paths & command allow/deny lists + `SecureMap` HashDoS protection | `normal`/`hardened` execution limits + URL/HTTP allowlists + `DefenseInDepthBox` | Command/loop/memory/timeout/parser-fuel caps + URL allowlists + pre-exec script analysis | cgroups, seccomp, read-only mounts, network namespaces |
| **Persistent Sessions & ChangeSet Diffs** | **Persistent `Session`** (`cwd`, env, vars, functions, arrays, VFS, AST cache) + `execBatchSync` + per-command & cumulative structured **ChangeSet diffs** | Shared VFS across `exec()` calls (shell state resets per call; no built-in per-call ChangeSet diff) | Persistent shell & VFS state + full binary snapshot / diff / checkout APIs | Stateful container (`docker diff` externally) |
| **Cold Start (Fresh Sandbox)** | **0.010 ms** N-API / **0.074 ms** Wasm (`3.77 ms` / `15.2 ms` cold load; **5.22 ms** Wasmtime AOT) | 1.42 ms fresh `Bash` (`79.2 ms` cold `import`) | 0.102 ms NAPI-RS / 0.162 ms Wasm (`6.86 ms` / `38.2 ms` cold load) | ~100–500 ms container start (`6.62 ms` bare host `bash`) |
| **Warm Single-Command Latency** | **0.002 ms** N-API / **0.004 ms** Warm Wasm (Binary+u32) | 0.527 ms | 0.011 ms NAPI-RS / 0.018 ms Warm Wasm | 6.14 ms (bare host `bash`) |
| **100-Cmd Agent Edit Loop** | **1.39 ms** N-API / **1.87 ms** Wasm Batch / **3.12 ms** Warm Wasm / **4.05 ms** NDJSON | 168.4 ms | 48.9 ms NAPI-RS / 27.1 ms Warm Wasm | 1,006.0 ms (bare host `bash` on disk) |
| **500-File Large-VFS (50 cmds)** | **1.21 ms** N-API (`13.2 µs` `sed -i`) / **1.36 ms** Wasm Batch / **1.60 ms** Warm Wasm (`23.8 µs` `sed -i`) | 53.9 ms (`727 µs` `sed -i`) | 12.2 ms NAPI-RS (`70.3 µs` `sed -i`) / 14.4 ms Warm Wasm | Disk-bound |

### Where Each Tool Shines

- **Choose `bloodkit`** when you want **compile-time proven zero host syscalls (`caps: []`, `0` Wasm host imports)**, the **fastest latency and throughput across every benchmark** (in-process N-API at `0.002 ms` warm / `1.39 ms` for 100 agent cmds / `1.21 ms` on a 500-file repo, and zero-import Wasm Turbo at `0.004 ms` warm / `1.87 ms` Batch or `3.12 ms` per-call for 100 cmds / `1.36 ms` Batch or `1.60 ms` per-call on a 500-file repo, plus `5.22 ms` Wasmtime AOT), a **compact `494.4 KiB` brotli browser Wasm / `52.2 KiB` N-API footprint**, **100% verified GNU Bookworm differential parity** with byte-identical `Native === Wasm` determinism, built-in **per-command ChangeSet diffs**, or polyglot embedding via a **C ABI**.
- **Choose `just-bash`** when you are deep in the **TypeScript / Vercel AI SDK** ecosystem (`bash-tool`, `@vercel/sandbox`-compatible API), need **AST transform plugins**, custom TypeScript commands via `defineCommand`, optional Node-side `python3` / `js-exec` / `sqlite3`, or the smallest pure-JS brotli browser bundle (`295.4 KiB`).
- **Choose `bashkit`** when you want a **Rust-native crate** with **200+ built-ins** (including allowlisted `curl`/`wget`, `yq`, `tar`, Git, interactive `vi` terminal, and embedded Python/TS/SQLite runtimes), live `LazyFs`/`RealFs` mounts, or official PyO3 Python / AI SDK adapters.
- **Choose Docker + GNU Bash** when agents must run **arbitrary untrusted native binaries**, compilers, language package managers (`pip`, `npm`, `cargo`), or full Linux kernel features.

## GNU Bookworm Differential Parity

Every test case in `parity/cases/*.json` specifies initial VFS files, stdin, env, and a Bash script.
`parity/run.mjs` verifies 3-way parity across:

1. **GNU Bash + GNU coreutils** inside a `debian:bookworm-slim` container (`parity/docker/oracle.py`), cached in `parity/golden/gnu-bookworm.json` (or run directly via `--live`).
2. **`bloodkit` Native** (`dist/bloodkit --json-stdio`).
3. **`bloodkit` Wasm** (`dist/bloodkit.wasm` instantiated in Node with `{}` imports).

Each case asserts exact parity on `exit_code`, `stdout`, normalized VFS `changes`, stderr presence, and strict byte-for-byte `Native === Wasm` JSON equality.

```sh
node parity/run.mjs                         # Full parity check (Native vs GNU golden + Native === Wasm)
node parity/run.mjs --suite text --filter jq
node parity/run.mjs --update                # Regenerate golden fixtures from Docker GNU bookworm
node parity/gen-readme-table.mjs            # Refresh the table below
```

<!-- PARITY_TABLE_START -->

| Suite | Coverage | GNU Bookworm Parity | Native == Wasm |
|---|---|---:|---:|
| `core` | Quoting, variables, lists, pipelines, redirects, core VFS & builtins | 25/25 (100.0%) | 25/25 (100.0%) |
| `shell` | Control flow (`if`/`for`/`while`/`until`/`case`), functions, subshells, `[[ ]]`, `read`, `set`, heredocs | 36/36 (100.0%) | 36/36 (100.0%) |
| `expansions` | Arithmetic `$((...))`, `$(...)`, parameter expansions, arrays, braces, globbing, ANSI-C quoting | 32/32 (100.0%) | 32/32 (100.0%) |
| `text` | `grep`, `sed`, `awk`, `jq`, `sort`, `uniq`, `cut`, `tr`, `rev`, `paste`, `nl`, `fold`, `comm`, `diff` | 49/49 (100.0%) | 49/49 (100.0%) |
| `vfs` | `find`, `xargs`, `tee`, `seq`, `basename`/`dirname`/`realpath`, `stat`, `ls`, `cat`, `head`/`tail`, `wc`, `base64`, `printf`, `expr`, `tac` | 22/22 (100.0%) | 22/22 (100.0%) |
| `agent-loops` | End-to-end AI coding-agent workflows (refactor, log analytics, JSON config, ETL, strict CI checks) | 15/15 (100.0%) | 15/15 (100.0%) |
| `coding-agent` | Real AI coding-agent edit loops: CRLF/BOM preservation, Turkish/UTF-8 text, `sed -i`, `grep`/`find`/`xargs`, `jq`/`awk`, `diff`/`patch` round-trips | 60/60 (100.0%) | 60/60 (100.0%) |
| `v1-features` | v1.0 additions: virtual symlinks (`ln -s`/`readlink`/`realpath`), `patch`, `declare -A`, `getopts`, `date`, `sha256sum`, `mktemp` | 60/60 (100.0%) | 60/60 (100.0%) |
| `deep-edge` | Deep GNU Bash & coreutils edge cases: quoting, heredocs, `awk`/`sed`/`jq` corner cases, `grep`/`sort`/`uniq`/`cut`/`tr`/`comm`/`paste`/`printf` | 72/72 (100.0%) | 72/72 (100.0%) |
| **Total** | **All 9 differential parity suites** | **371/371 (100.0%)** | **371/371 (100.0%)** |

_Oracle: Debian bookworm (`bloodkit-gnu-oracle:bookworm`) — Bash (5.2.15(1)-release), coreutils (9.1), grep (3.8), sed (4.9), gawk (5.2.1), jq-1.6, diffutils (3.8), patch (2.7.6)._

<!-- PARITY_TABLE_END -->

## Seeded Differential Fuzzing

`parity/fuzz.mjs` generates deterministic, multi-family Bash scripts (arithmetic, parameter expansions, control flow, text pipelines, `awk`, `jq`, and VFS mutations) from a seeded PRNG (`--seed <N> --count <N>`) and checks 3-way differential parity against `bloodkit-gnu-oracle:bookworm`, Native `dist/bloodkit`, and Wasm `dist/bloodkit.wasm`.

```sh
node parity/fuzz.mjs --seed 1 --count 2000 --jobs 4
```

## Interactive Browser Wasm Playground

Try it live at **[https://ilyasakin.dev/bloodkit/](https://ilyasakin.dev/bloodkit/)**, or serve `web/` locally with any static HTTP server after running `./scripts/build.sh` (or `--release`):

```sh
python3 -m http.server 8080 --directory web
```

The playground runs 100% client-side with zero external CDN dependencies and deploys to Vercel (`vercel.json` / `scripts/vercel-build.sh`) and GitHub Pages ([`.github/workflows/pages.yml`](.github/workflows/pages.yml)).
