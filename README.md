<p align="center">
  <img src="docs/assets/bloodkit-banner.png" alt="bloodkit — Pure Blood Sandboxed Virtual Bash & VFS" width="100%" />
</p>

<p align="center">
  <a href="https://ilyasakin.dev/bloodkit/"><img src="https://img.shields.io/badge/Live%20Playground-ilyasakin.dev%2Fbloodkit-e5192e?style=flat-square" alt="Live Playground" /></a>
  <img src="https://img.shields.io/badge/version-v1.1.0-e5192e?style=flat-square" alt="v1.1.0" />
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

## Why bloodkit v1.1.0 Turbo

- **Compile-time sandbox proof (`caps: []`)**: Both `core/` and `wasm/` declare zero Blood capabilities — no filesystem, network, clock, process, or FFI syscalls can even compile. The resulting `bloodkit.wasm` is verified on every build to have **`0` WebAssembly host imports**.
- **Single codebase, five targets**: Native CLI (`dist/bloodkit`), in-process Node N-API addon (`dist/bloodkit_napi.node` + `dist/libbloodkit.{dylib,so}`), zero-import Wasm (`web/bloodkit.wasm` at `491.6 KiB` brotli with `--opt z`, or `dist/bloodkit.wasm` at `644.6 KiB` brotli with `--opt 3 --lto full`), C ABI shared library (`dist/bloodkit.h`), and a zero-dependency JS/TS SDK (`sdk/js/`).
- **v1.1.0 Turbo Engine**:
  - **O(1) Copy-on-Write VFS journal & directory index**: Eliminates full-VFS cloning and directory scans per command — `echo` takes **3.1 µs** and single-file `sed -i` takes **13.1 µs** over a 500-file (1.19 MiB) virtual repo.
  - **Bitset / Prefilter / Thompson-NFA regex & zero-copy streaming coreutils**: Linear-time regex engine with byte-slice zero-copy VFS reads (`Vfs.read_bytes_view`) across `grep`, `sed`, `awk`, `wc`, `cut`, `tr`, `sort`, `uniq`, and `diff`.
  - **Zero-JSON Binary ABI & persistent scratch buffer**: Wasm and native sessions communicate over a compact binary framing protocol with reusable linear-memory buffers, eliminating per-command JSON encode/decode overhead.
  - **In-Process Node N-API addon (`sdk/native/`)**: Direct C ABI binding inside Node.js (`52.2 KiB` addon, `0` IPC overhead) delivering **0.002 ms** warm latency and **1.57 ms** for 100 AI agent commands (**63,889 ops/s**, **731×** faster than GNU bash).
  - **AST script cache (`eval_script_cached`)**: Caches parsed ASTs across repeated session commands to skip redundant lexing and parsing on hot loops.
- **100% GNU Bookworm differential parity**: Every shell construct, expansion, text filter, and VFS utility is differentially verified against real Debian bookworm GNU Bash + GNU coreutils, with strict byte-for-byte `Native === Wasm` determinism.
- **Persistent sessions & ChangeSet diffs**: Execute multi-turn agent workflows with persistent `cwd`, environment, functions, arrays, and VFS state, inspecting exact per-command and cumulative file diffs.
- **Interactive Wasm Playground**: Zero-CDN browser workbench (`web/`) with VFS explorer, live ChangeSet diff viewer, interactive REPL terminal, and JSON ABI inspector.

## Architecture

| Package | Path | Capabilities | Purpose |
|---|---|---|---|
| `bloodkit` | `core/` | `caps: []` | Pure binary-safe CoW VFS + dir index + symlinks + ChangeSet diff, lexer, parser, AST cache, evaluator, `Session`, `SandboxLimits`/`GuardPolicy`, Thompson-NFA regex & zero-copy GNU-parity builtins, JSON + Binary API |
| `bloodkit.cli` | `cli/` | `caps: [.Stdio, .Env]` | Native CLI (`bloodkit -c "..."`, `--json-stdio`, persistent `--session-ndjson`) |
| `bloodkit.wasm` | `wasm/` | `caps: []` | Zero-import WebAssembly & native C ABI cdylib (`bloodkit_run_json` + JSON & Zero-JSON Binary ABI session exports) |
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

# 4. Speed-optimized build (--release --opt 3 --lto full) + C ABI + Node N-API addon
./scripts/build.sh --speed --emit-c

# 5. Run the Native CLI (one-shot, JSON stdio, or persistent NDJSON session)
./dist/bloodkit -c 'echo hello > a.txt && cat a.txt'
./dist/bloodkit --json-stdio < request.json
./dist/bloodkit --session-ndjson
```

### Build Script Flags (`scripts/build.sh`)

| Flag | Behavior |
|---|---|
| *(default)* / `--dev` | Fast incremental dev build of `dist/bloodkit` and `dist/bloodkit.wasm` |
| `--release` | Size-optimized build with `blood build --release --opt z --lto full` (updates `web/bloodkit.wasm` at `491.6 KiB` brotli) |
| `--speed` | Speed-optimized build with `blood build --release --opt 3 --lto full` (preserves `web/bloodkit.wasm` unless `--update-web` is passed) |
| `--pgo` | Optional Profile-Guided Optimization pass for native targets (implies `--speed` unless `--release` is set) |
| `--emit-c` | Also emits `dist/libbloodkit.{dylib,so}`, generated `dist/bloodkit.h`, and the Node N-API addon `dist/bloodkit_napi.node` |
| `--update-web` | Copy `dist/bloodkit.wasm` to `web/bloodkit.wasm` (default on for `--dev`/`--release`, off for `--speed`) |
| `--wasm-only` | Builds only `dist/bloodkit.wasm` (used with `--release` for `web/bloodkit.wasm` / Vercel / GitHub Pages) |
| `--native-only` | Builds only `dist/bloodkit` |

Every build prints a raw / `gzip -9` / `brotli` size telemetry table and asserts `WebAssembly.Module.imports(mod).length === 0`.

## Embeddable SDKs, Node N-API & C ABI

### JavaScript / TypeScript SDK (`sdk/js/`) & In-Process Node N-API (`sdk/native/`)

Zero-dependency ESM package with full `.d.ts` types, supporting **zero-import Wasm** with automatic Zero-JSON Binary ABI (Browser & Node), **In-Process Node N-API** (`dist/bloodkit_napi.node`, microsecond latency), and **Native CLI `--session-ndjson`** (Node):

```js
import { createSession, runOnce } from './sdk/js/lib/index.js';

// One-shot sandboxed run
const res = await runOnce({
  script: 'grep -rn TODO src/ | wc -l',
  files: [{ path: 'src/app.js', content: '// TODO: ship v1.1\n' }],
});

// Persistent multi-turn AI agent session (preserves VFS, cwd, env, functions, arrays)
const session = await createSession({
  cwd: '/work',
  files: [{ path: 'README.md', content: '# Demo\n' }],
});
await session.exec('export ROLE=agent && mkdir -p out');
const step = await session.exec('echo "hello $ROLE" > out/msg.txt && cat out/msg.txt');
console.log(step.stdout, step.changes); // per-call ChangeSet diff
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

Reproduce locally after `./scripts/build.sh --speed --emit-c` (and `./scripts/build.sh --release --wasm-only` for the browser `--opt z` Wasm footprint):

```sh
# Optional: install competitor packages in an isolated temp folder outside the repo
mkdir -p /tmp/bloodkit-bench-deps && (cd /tmp/bloodkit-bench-deps && npm init -y && npm install just-bash @everruns/bashkit @everruns/bashkit-wasm)

# Run the full head-to-head suite and refresh bench/results.json
node bench/run.mjs --profile "--opt 3 --lto full"
```

_Measured on 2026-12-27 · Apple M3 Pro (11 cores, 36 GiB RAM) · macOS 27.2.1 (arm64) · Node v24.24.0 · `blood 0.0.23` (`--release --opt 3 --lto full` for `dist/`, `--release --opt z --lto full` for browser `web/bloodkit.wasm`)._
_Verified engines: `bloodkit v1.1.0` (Wasm Binary ABI: active, Native N-API: active) · `just-bash@3.6.5` (Apache-2.0) · `@everruns/bashkit@0.25.0` (MIT, native Rust NAPI-RS) · `@everruns/bashkit-wasm@0.25.0` (MIT, Rust `wasm-bindgen`) · `GNU bash 5.3.20`. Raw JSON results live in [`bench/results.json`](bench/results.json) (see [`bench/README.md`](bench/README.md) for methodology; every command in every engine asserts exit code `0` and verified outputs)._

### 1. 100-Command AI Agent Edit Loop (`find`, `grep`, `sed -i`, `awk`, `jq`, `sort|uniq`, `diff -u`)

10 cycles of 10 identical coding-agent commands over the exact same 8-file workspace (`src/`, `config/app.json`, `data/metrics.csv`, `logs/app.log`):

| Engine | Total (100 cmds) | Throughput | Speedup vs System `bash` |
|---|---:|---:|---:|
| **bloodkit Native** (In-Process N-API) | **1.57 ms** | **63,889.3 ops/s** | **731.33×** |
| **bloodkit Native** (`--session-ndjson`) | **6.12 ms** | **16,341.2 ops/s** | **187.61×** |
| **bloodkit Wasm** (Session Binary ABI, 0 imports) | **14.0 ms** | **7,138.4 ops/s** | **81.96×** |
| **bloodkit Wasm** (stateless `run_json`, 0 imports) | **16.5 ms** | **6,064.7 ops/s** | **69.63×** |
| `@everruns/bashkit@0.25.0` (Native Rust NAPI-RS) | 41.1 ms | 2,433.3 ops/s | 27.94× |
| `@everruns/bashkit-wasm@0.25.0` (Rust Wasm) | 74.7 ms | 1,338.6 ops/s | 15.37× |
| `just-bash@3.6.5` (TypeScript / Node) | 139.4 ms | 717.2 ops/s | 8.23× |
| **bloodkit Native** (`--json-stdio`, process/cmd) | 274.3 ms | 364.6 ops/s | 4.19× |
| System `GNU bash 5.3.20` (disk temp workspace) | 1,148.2 ms | 87.1 ops/s | 1.00× |

### 2. Cold Start & Warm Single-Command Latency

| Engine | Fresh Sandbox / Spawn Median | Cold Load + 1st Run (Fresh Isolate) | Warm Median (100 runs) | Warm p95 |
|---|---:|---:|---:|---:|
| **bloodkit Native** (In-Process N-API) | **0.009 ms** | **4.33 ms** | **0.002 ms** | **0.003 ms** |
| **bloodkit Wasm** (Session Binary ABI, 0 imports) | **0.089 ms** | **14.9 ms** | **0.007 ms** | **0.032 ms** |
| **bloodkit Wasm** (stateless `run_json`) | **0.089 ms** | **14.9 ms** | 0.016 ms | 0.072 ms |
| **bloodkit Native** (`--session-ndjson`) | 2.90 ms | 2.90 ms | **0.043 ms** | **0.110 ms** |
| **bloodkit Native** (`--json-stdio`, process/cmd) | 2.90 ms | 2.90 ms | 2.71 ms | 5.70 ms |
| `@everruns/bashkit@0.25.0` (Native Rust NAPI-RS) | 0.092 ms | 7.01 ms | 0.011 ms | 0.022 ms |
| `@everruns/bashkit-wasm@0.25.0` (Rust Wasm) | 0.138 ms | 40.4 ms | 0.031 ms | 0.121 ms |
| `just-bash@3.6.5` (TypeScript / Node) | 1.16 ms | 79.9 ms | 0.564 ms | 2.02 ms |
| System `GNU bash -c` | 9.11 ms | 9.11 ms | 7.63 ms | 9.64 ms |

### 3. 500-File Large-VFS Scaling (500 files, 1.19 MiB virtual repo, 50 cmds)

Measures O(1) CoW VFS journal and directory-index scaling on a realistic 500-file repository across read-only commands, mixed read/search queries, and single-file in-place mutations (`sed -i`):

| Engine | Read-Only `echo` Median | Read-Only Mix Median | Single-File `sed -i` Median | Total (50 cmds) | Throughput |
|---|---:|---:|---:|---:|---:|
| **bloodkit Native** (In-Process N-API) | **3.1 µs** | **13.1 µs** | **13.1 µs** | **1.21 ms** | **41,453.7 ops/s** |
| **bloodkit Native** (`--session-ndjson`) | **20.0 µs** | **33.5 µs** | **37.2 µs** | **2.07 ms** | **24,120.1 ops/s** |
| **bloodkit Wasm** (Session Binary ABI, 0 imports) | **8.7 µs** | **58.2 µs** | **40.0 µs** | **20.9 ms** | **2,389.1 ops/s** |
| `@everruns/bashkit@0.25.0` (Native Rust NAPI-RS) | 25.8 µs | 141 µs | 91.6 µs | 22.1 ms | 2,259.4 ops/s |
| `@everruns/bashkit-wasm@0.25.0` (Rust Wasm) | 83.2 µs | 222 µs | 244 µs | 44.1 ms | 1,134.3 ops/s |
| `just-bash@3.6.5` (TypeScript / Node) | 667 µs | 978 µs | 863 µs | 63.7 ms | 785.1 ops/s |

### 4. Artifact & Bundle Footprint

| Artifact / Runtime | Raw | Gzip (-9) | Brotli | Wasm Host Imports |
|---|---:|---:|---:|---:|
| **bloodkit** `web/bloodkit.wasm` (`--opt z --lto full`, browser) | **1.77 MiB** | 674.3 KiB | **491.6 KiB** | **0** (17 exports, Binary ABI) |
| **bloodkit** `dist/bloodkit.wasm` (`--opt 3 --lto full`, speed) | 2.55 MiB | 927.9 KiB | 644.6 KiB | **0** (17 exports, Binary ABI) |
| **bloodkit** `dist/bloodkit` (`--opt 3 --lto full`, Native CLI) | **2.23 MiB** | 1.15 MiB | 833.0 KiB | — |
| **bloodkit** `dist/libbloodkit.dylib` (`--opt 3 --lto full`, C ABI) | **2.34 MiB** | 1.21 MiB | 867.7 KiB | — |
| **bloodkit** `dist/bloodkit_napi.node` (Node N-API addon) | **52.2 KiB** | 6.6 KiB | **5.4 KiB** | Native N-API addon |
| `just-bash@3.6.5` browser bundle (`pkg: 21.28 MiB`) | 1.25 MiB | 362.9 KiB | **295.4 KiB** | JS runtime (no Wasm) |
| `@everruns/bashkit-wasm@0.25.0` `.wasm` (`pkg: 20.94 MiB`) | 7.53 MiB | 3.00 MiB | 2.42 MiB | 75 (84 exports, JS-only) |
| `@everruns/bashkit@0.25.0` `darwin-arm64.node` (`pkg: 229.35 MiB`) | 39.99 MiB | — | — | Native NAPI-RS addon |

### 5. Peak Memory Footprint

| Target | Metric | Value |
|---|---|---:|
| **bloodkit Native** (`--json-stdio`, standalone) | Peak RSS | **3.16 MiB** |
| **bloodkit Native** (`-c`, standalone) | Peak RSS | **3.17 MiB** |
| **bloodkit Wasm** (after 100-cmd session loop) | Wasm Linear Memory | **2.50 MiB** (`2,621,440 B`) |
| System `GNU bash -c` (standalone) | Peak RSS | 6.55 MiB |
| Node.js `v24.24.0` empty process (baseline) | Peak RSS | 42.31 MiB |
| **bloodkit Native (N-API)** inside Node.js (fresh isolate) | Peak RSS | **49.16 MiB** |
| `@everruns/bashkit@0.25.0` inside Node.js (fresh isolate) | Peak RSS | 56.34 MiB |
| **bloodkit Wasm** inside Node.js (fresh isolate) | Peak RSS | 57.59 MiB |
| `just-bash@3.6.5` inside Node.js (fresh isolate) | Peak RSS | 81.39 MiB |
| `@everruns/bashkit-wasm@0.25.0` inside Node.js (fresh isolate) | Peak RSS | 84.89 MiB |

## Feature Comparison (`bloodkit` vs `just-bash` vs `bashkit` vs Docker + GNU Bash)

| Dimension | `bloodkit v1.1.0` | `just-bash@3.6.5` (Vercel Labs) | `bashkit@0.25.0` (Everruns) | Docker + GNU Bash |
|---|---|---|---|---|
| **Language & License** | Pure Blood (`caps: []`) | TypeScript (Apache-2.0) | Rust (MIT) | C / Linux container (GPL-3.0) |
| **Syscall / Capability Isolation** | **Compile-time `caps: []` proof** (`0` Wasm host imports; core cannot link host I/O) | Host JS/V8 realm (no VM isolation; scoped `DefenseInDepthBox` hardening) | Rust in-process sandbox (no `fork`/`exec`; Wasm build has 75 `wasm-bindgen` JS imports) | OS kernel namespaces, cgroups, seccomp/AppArmor |
| **Native Binary & N-API Addon** | **2.23 MiB** CLI (`--opt 3`) + **52.2 KiB** Node N-API addon (`2.34 MiB` `libbloodkit.dylib`) | Node.js CLI wrapper (`just-bash`) | Rust CLI (`bashkit-cli`) / `39.99 MiB` NAPI-RS addon | Full container image (~50–100+ MiB) |
| **Zero-Import Browser Wasm** | **Yes** — `1.77 MiB` (`491.6 KiB` brotli `--opt z`), **`0` imports**, Zero-JSON Binary ABI (browsers, Node, Wasmtime, Wasmer, Edge) | Pure JS browser bundle (`1.25 MiB` / `295.4 KiB` brotli; Node-only extras disabled) | `7.53 MiB` (`2.42 MiB` brotli), **75 imports** (`wasm-bindgen` JS hosts only; no Wasmtime/Wasmer) | No |
| **C ABI & Multi-Language Embedding** | **Yes** — C ABI cdylib (`libbloodkit.{dylib,so}` + `bloodkit.h` for C/C++/Rust/Go/Python) + In-Process Node N-API + zero-dep JS/TS SDK | JavaScript / TypeScript only | Rust crate, PyO3 Python, NAPI-RS JS/TS, Browser Wasm | Docker Engine API / CLI |
| **GNU Bookworm Differential Parity** | **371/371 (100.0%)** across 9 suites + **4,000+ seeded fuzz** runs + byte-identical `Native === Wasm` | Broad compatibility suite (minor GNU divergences e.g. `grep -rn` paths, `uniq -c` padding; no `patch`) | POSIX 1003.1-2024 + extensive Rust test suite | Reference GNU oracle itself |
| **Built-in Tools** | ~80 shell/text/VFS/data tools (`grep`, `sed`, `awk`, `jq`, `patch`, `find`, `diff`, `date`, `sha256sum`, `mktemp`, `sort`, `uniq`, `xargs`, `comm`, `paste`, `xxd`, `od`, `tree`, `stat`, …) | 60+ tools (`grep`, `rg`, `sed`, `awk`, `jq`, `yq`, `xan`, `tar`, `gzip`, `curl`, optional Node `python3`/`js-exec`/`sqlite3`; no `patch`) | **200+ tools** (`grep`, `sed`, `awk`, `jq`, `yq`, `patch`, `tar`, `curl`/`wget`, optional Monty/CPython, ZapCode TS, Turso SQLite, Git, `vi`/`less`) | Full Linux distro userspace & package manager |
| **Binary-Safe VFS & Symlinks** | O(1) CoW journal + dir-indexed binary-safe VFS + virtual symlinks (`ln -s`, `readlink`, `realpath`) | `InMemoryFs`, `OverlayFs`, `ReadWriteFs`, `MountableFs` + symlinks & hard links | `InMemoryFs`, `OverlayFs`, `MountableFs`, `LazyFs`, `RealFs` + symlinks | Full POSIX filesystem / overlay2 |
| **GuardFS / Policy / Resource Limits** | `SandboxLimits` (steps/loops/depth/regex/output/VFS) + `GuardPolicy` read-only paths & command allow/deny lists + `SecureMap` HashDoS protection | `normal`/`hardened` execution limits + URL/HTTP allowlists + `DefenseInDepthBox` | Command/loop/memory/timeout/parser-fuel caps + URL allowlists + pre-exec script analysis | cgroups, seccomp, read-only mounts, network namespaces |
| **Persistent Sessions & ChangeSet Diffs** | **Persistent `Session`** (`cwd`, env, vars, functions, arrays, VFS, AST cache) + per-command & cumulative structured **ChangeSet diffs** | Shared VFS across `exec()` calls (shell state resets per call; no built-in per-call ChangeSet diff) | Persistent shell & VFS state + full binary snapshot / diff / checkout APIs | Stateful container (`docker diff` externally) |
| **Cold Start (Fresh Sandbox)** | **0.009 ms** N-API / **0.089 ms** Wasm (`4.33 ms` / `14.9 ms` cold load) | 1.16 ms fresh `Bash` (`79.9 ms` cold `import`) | 0.092 ms NAPI-RS / 0.138 ms Wasm (`7.01 ms` / `40.4 ms` cold load) | ~100–500 ms container start (`9.11 ms` bare host `bash`) |
| **Warm Single-Command Latency** | **0.002 ms** N-API / **0.007 ms** Wasm Binary ABI | 0.564 ms | 0.011 ms NAPI-RS / 0.031 ms Wasm | 7.63 ms (bare host `bash`) |
| **100-Cmd Agent Edit Loop** | **1.57 ms** N-API / **6.12 ms** NDJSON / **14.0 ms** Wasm Binary ABI | 139.4 ms | 41.1 ms NAPI-RS / 74.7 ms Wasm | 1,148.2 ms (bare host `bash` on disk) |
| **500-File Large-VFS (50 cmds)** | **1.21 ms** N-API (`13.1 µs` `sed -i`) / **20.9 ms** Wasm Binary ABI | 63.7 ms (`863 µs` `sed -i`) | 22.1 ms NAPI-RS (`91.6 µs` `sed -i`) / 44.1 ms Wasm | Disk-bound |

### Where Each Tool Shines

- **Choose `bloodkit`** when you want **compile-time proven zero host syscalls (`caps: []`, `0` Wasm host imports)**, the **fastest latency and throughput across every benchmark** (in-process N-API at `0.002 ms` warm / `1.57 ms` for 100 agent cmds / `1.21 ms` on a 500-file repo, and zero-import Wasm Binary ABI at `0.007 ms` warm / `14.0 ms` for 100 cmds), a **compact `491.6 KiB` brotli browser Wasm / `52.2 KiB` N-API footprint**, **100% verified GNU Bookworm differential parity** with byte-identical `Native === Wasm` determinism, built-in **per-command ChangeSet diffs**, or polyglot embedding via a **C ABI**.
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
