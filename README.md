<p align="center">
  <img src="docs/assets/bloodkit-banner.png" alt="bloodkit — Pure Blood Sandboxed Virtual Bash & VFS" width="100%" />
</p>

<p align="center">
  <a href="https://ilyasakin.dev/bloodkit/"><img src="https://img.shields.io/badge/Live%20Playground-ilyasakin.dev%2Fbloodkit-e5192e?style=flat-square" alt="Live Playground" /></a>
  <img src="https://img.shields.io/badge/version-v1.0.0-e5192e?style=flat-square" alt="v1.0.0" />
  <img src="https://img.shields.io/badge/Blood-caps%3A%20%5B%5D-111827?style=flat-square&labelColor=b91c1c" alt="caps: []" />
  <img src="https://img.shields.io/badge/Wasm%20Imports-0-16a34a?style=flat-square" alt="0 Wasm imports" />
  <img src="https://img.shields.io/badge/GNU%20Bookworm%20Parity-100%25-2563eb?style=flat-square" alt="100% GNU Parity" />
</p>

<p align="center">
  <strong><a href="https://ilyasakin.dev/bloodkit/">Launch Live Wasm Playground &rarr; https://ilyasakin.dev/bloodkit/</a></strong>
</p>

# bloodkit

A sandboxed virtual Bash interpreter and in-memory virtual filesystem written in **pure Blood (`caps: []`)**, compiling from a single codebase to **native binaries, a zero-import WebAssembly module (browser & Node), and a C ABI shared library**.

Inspired by [`bashkit`](https://github.com/everruns/bashkit) and [`just-bash`](https://github.com/vercel-labs/just-bash) — purpose-built for AI coding-agent sandboxes, deterministic script execution, and interactive browser terminals with **compile-time proven zero host syscalls** in the core package.

## Why bloodkit v1.0.0

- **Compile-time sandbox proof (`caps: []`)**: Both `core/` and `wasm/` declare zero Blood capabilities — no filesystem, network, clock, process, or FFI syscalls can even compile. The resulting `dist/bloodkit.wasm` is verified on every build to have **`0` WebAssembly host imports**.
- **Single codebase, four targets**: Native CLI (`dist/bloodkit`), zero-import Wasm (`dist/bloodkit.wasm`, `427.4 KiB` brotli), C ABI shared library (`dist/libbloodkit.{dylib,so}` + `dist/bloodkit.h`), and a zero-dependency JS/TS SDK (`sdk/js/`).
- **100% GNU Bookworm differential parity**: Every shell construct, expansion, text filter, and VFS utility is differentially verified against real Debian bookworm GNU Bash + GNU coreutils, with strict byte-for-byte `Native === Wasm` determinism.
- **Persistent sessions & ChangeSet diffs**: Execute multi-turn agent workflows with persistent `cwd`, environment, functions, arrays, and VFS state, inspecting exact per-command and cumulative file diffs.
- **Interactive Wasm Playground**: Zero-CDN browser workbench (`web/`) with VFS explorer, live ChangeSet diff viewer, interactive REPL terminal, and JSON ABI inspector.

## Architecture

| Package | Path | Capabilities | Purpose |
|---|---|---|---|
| `bloodkit` | `core/` | `caps: []` | Pure binary-safe VFS + symlinks + ChangeSet diff, lexer, parser, evaluator, `Session`, `SandboxLimits`/`GuardPolicy`, GNU-parity builtins, JSON API |
| `bloodkit.cli` | `cli/` | `caps: [.Stdio, .Env]` | Native CLI (`bloodkit -c "..."`, `--json-stdio`, persistent `--session-ndjson`) |
| `bloodkit.wasm` | `wasm/` | `caps: []` | Zero-import WebAssembly & native C ABI cdylib (`bloodkit_run_json` + session exports) |
| JS/TS & C SDKs | `sdk/` | Host wrapper | Zero-dependency ESM/TS SDK (`sdk/js/`) for Node & Browser + C ABI smoke suite (`sdk/c/`) |
| Parity harness & fuzzer | `parity/` | Docker (oracle only) | 3-way differential testing & seeded fuzzing: GNU Bash (Debian bookworm) vs Native vs Wasm |
| Benchmark suite | `bench/` | Node + `/usr/bin/time` | Reproducible cold/warm latency, 100-command agent edit loop, Peak RSS & binary size suite |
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

# 3. Release-optimized build (--release --opt z --lto full) + size telemetry
./scripts/build.sh --release

# 4. Also emit C ABI shared library (dist/libbloodkit.{dylib,so}) + dist/bloodkit.h
./scripts/build.sh --release --emit-c

# 5. Run the Native CLI (one-shot, JSON stdio, or persistent NDJSON session)
./dist/bloodkit -c 'echo hello > a.txt && cat a.txt'
./dist/bloodkit --json-stdio < request.json
./dist/bloodkit --session-ndjson
```

### Build Script Flags (`scripts/build.sh`)

| Flag | Behavior |
|---|---|
| *(default)* / `--dev` | Fast incremental dev build of `dist/bloodkit` and `dist/bloodkit.wasm` |
| `--release` | Builds with `blood build --release --opt z --lto full` (shrinks Wasm to `427.4 KiB` brotli) |
| `--emit-c` | Also emits `dist/libbloodkit.{dylib,so}` and generated `dist/bloodkit.h` |
| `--wasm-only` | Builds only `dist/bloodkit.wasm` and copies to `web/bloodkit.wasm` (used by GitHub Pages) |
| `--native-only` | Builds only `dist/bloodkit` |

Every build prints a raw / `gzip -9` / `brotli` size telemetry table and asserts `WebAssembly.Module.imports(mod).length === 0`.

## Embeddable SDKs & C ABI

### JavaScript / TypeScript SDK (`sdk/js/`)

Zero-dependency ESM package with full `.d.ts` types, supporting both **zero-import Wasm** (Browser & Node) and **Native CLI `--session-ndjson`** (Node):

```js
import { createSession, runOnce } from './sdk/js/lib/index.js';

// One-shot sandboxed run
const res = await runOnce({
  script: 'grep -rn TODO src/ | wc -l',
  files: [{ path: 'src/app.js', content: '// TODO: ship v1.0\n' }],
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

Run the SDK test suite:

```sh
node --test sdk/js/test/session.test.mjs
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

Reproduce locally after `./scripts/build.sh --release --emit-c`:

```sh
# Optional: install competitor packages in an isolated temp folder outside the repo
mkdir -p /tmp/bloodkit-bench-deps && (cd /tmp/bloodkit-bench-deps && npm init -y && npm install just-bash @everruns/bashkit @everruns/bashkit-wasm)

# Run the full head-to-head suite and refresh bench/results.json
node bench/run.mjs
```

_Measured on 2026-12-26 · Apple M3 Pro (11 cores, 36 GiB RAM) · macOS 27.2.1 (arm64) · Node v24.24.0 · `blood 0.0.23` (`--release --opt z --lto full`)._
_Verified engines: `bloodkit v1.0.0` · `just-bash@3.6.5` (Apache-2.0) · `@everruns/bashkit@0.25.0` (MIT, native Rust NAPI-RS) · `@everruns/bashkit-wasm@0.25.0` (MIT, Rust `wasm-bindgen`) · `GNU bash 5.3.20`. Raw JSON results live in [`bench/results.json`](bench/results.json) (see [`bench/README.md`](bench/README.md) for methodology; every command in every engine asserts exit code `0` and verified outputs)._

### 1. 100-Command AI Agent Edit Loop (`find`, `grep`, `sed -i`, `awk`, `jq`, `sort|uniq`, `diff -u`)

10 cycles of 10 identical coding-agent commands over the exact same 8-file workspace (`src/`, `config/app.json`, `data/metrics.csv`, `logs/app.log`):

| Engine | Total (100 cmds) | Throughput | Speedup vs System `bash` |
|---|---:|---:|---:|
| **bloodkit Native** (`--session-ndjson`) | **8.43 ms** | **11,862.2 ops/s** | **167.23×** |
| **bloodkit Wasm** (stateless `run_json`, 0 imports) | **13.8 ms** | **7,253.9 ops/s** | **102.23×** |
| **bloodkit Wasm** (`WasmBloodkitSession`, 0 imports) | **19.8 ms** | **5,057.4 ops/s** | **71.31×** |
| `@everruns/bashkit@0.25.0` (Native Rust NAPI-RS) | 39.2 ms | 2,551.4 ops/s | 35.97× |
| `@everruns/bashkit-wasm@0.25.0` (Rust Wasm) | 83.0 ms | 1,204.8 ops/s | 16.99× |
| `just-bash@3.6.5` (TypeScript / Node) | 150.3 ms | 665.5 ops/s | 9.38× |
| **bloodkit Native** (`--json-stdio`, process/cmd) | 285.2 ms | 350.6 ops/s | 4.94× |
| System `GNU bash 5.3.20` (disk temp workspace) | 1,409.8 ms | 70.9 ops/s | 1.00× |

### 2. Cold Start & Warm Single-Command Latency

| Engine | Fresh Sandbox / Spawn Median | Cold Load + 1st Run (Fresh Isolate) | Warm Median (100 runs) | Warm p95 |
|---|---:|---:|---:|---:|
| **bloodkit Wasm** (`WasmBloodkitSession`, 0 imports) | **0.162 ms** | **15.0 ms** | **0.018 ms** | **0.064 ms** |
| **bloodkit Wasm** (stateless `run_json`) | **0.162 ms** | **15.0 ms** | 0.020 ms | 0.054 ms |
| **bloodkit Native** (`--session-ndjson`) | 2.79 ms | 2.79 ms | 0.046 ms | 0.104 ms |
| **bloodkit Native** (`--json-stdio`, process/cmd) | 2.79 ms | 2.79 ms | 3.15 ms | 4.36 ms |
| `@everruns/bashkit@0.25.0` (Native Rust NAPI-RS) | **0.107 ms** | **8.39 ms** | **0.012 ms** | **0.017 ms** |
| `@everruns/bashkit-wasm@0.25.0` (Rust Wasm) | 0.176 ms | 43.8 ms | 0.052 ms | 0.136 ms |
| `just-bash@3.6.5` (TypeScript / Node) | 1.69 ms | 88.7 ms | 0.629 ms | 1.16 ms |
| System `GNU bash -c` | 7.47 ms | 7.47 ms | 7.14 ms | 8.55 ms |

### 3. Artifact & Bundle Footprint

| Artifact / Runtime | Raw | Gzip (-9) | Brotli | Wasm Host Imports |
|---|---:|---:|---:|---:|
| **bloodkit** `dist/bloodkit` (Native CLI) | **1.25 MiB** | 747.6 KiB | 585.8 KiB | — |
| **bloodkit** `dist/bloodkit.wasm` | **1.51 MiB** | 579.2 KiB | **427.4 KiB** | **0** (12 exports) |
| **bloodkit** `dist/libbloodkit.dylib` (C ABI) | **1.25 MiB** | 754.9 KiB | 591.3 KiB | — |
| `just-bash@3.6.5` browser bundle (`pkg: 21.28 MiB`) | 1.25 MiB | 362.9 KiB | **295.4 KiB** | JS runtime (no Wasm) |
| `@everruns/bashkit-wasm@0.25.0` `.wasm` (`pkg: 20.94 MiB`) | 7.53 MiB | 3.00 MiB | 2.42 MiB | 75 (84 exports, JS-only) |
| `@everruns/bashkit@0.25.0` `darwin-arm64.node` (`pkg: 229.35 MiB`) | 39.99 MiB | — | — | Native NAPI-RS addon |

### 4. Peak Memory Footprint

| Target | Metric | Value |
|---|---|---:|
| **bloodkit Native** (`--json-stdio`, standalone) | Peak RSS | **2.72 MiB** |
| **bloodkit Native** (`-c`, standalone) | Peak RSS | **2.84 MiB** |
| **bloodkit Wasm** (after 100-cmd session loop) | Wasm Linear Memory | **1.44 MiB** (`1,507,328 B`) |
| System `GNU bash -c` (standalone) | Peak RSS | 6.59 MiB |
| Node.js `v24.24.0` empty process (baseline) | Peak RSS | 42.38 MiB |
| `@everruns/bashkit@0.25.0` inside Node.js (fresh isolate) | Peak RSS | 56.42 MiB |
| **bloodkit Wasm** inside Node.js (fresh isolate) | Peak RSS | 56.75 MiB |
| `just-bash@3.6.5` inside Node.js (fresh isolate) | Peak RSS | 81.33 MiB |
| `@everruns/bashkit-wasm@0.25.0` inside Node.js (fresh isolate) | Peak RSS | 85.05 MiB |

## Feature Comparison (`bloodkit` vs `just-bash` vs `bashkit` vs Docker + GNU Bash)

| Dimension | `bloodkit v1.0.0` | `just-bash@3.6.5` (Vercel Labs) | `bashkit@0.25.0` (Everruns) | Docker + GNU Bash |
|---|---|---|---|---|
| **Language & License** | Pure Blood (`caps: []`) | TypeScript (Apache-2.0) | Rust (MIT) | C / Linux container (GPL-3.0) |
| **Syscall / Capability Isolation** | **Compile-time `caps: []` proof** (`0` Wasm host imports; core cannot link host I/O) | Host JS/V8 realm (no VM isolation; scoped `DefenseInDepthBox` hardening) | Rust in-process sandbox (no `fork`/`exec`; Wasm build has 75 `wasm-bindgen` JS imports) | OS kernel namespaces, cgroups, seccomp/AppArmor |
| **Native Binary** | **1.25 MiB** standalone CLI (`dist/bloodkit`) | Node.js CLI wrapper (`just-bash`) | Rust CLI (`bashkit-cli`) / `39.99 MiB` NAPI-RS addon | Full container image (~50–100+ MiB) |
| **Zero-Import Browser Wasm** | **Yes** — `1.51 MiB` (`427.4 KiB` brotli), **`0` imports** (browsers, Node, Wasmtime, Wasmer, Edge) | Pure JS browser bundle (`1.25 MiB` / `295.4 KiB` brotli; Node-only extras disabled) | `7.53 MiB` (`2.42 MiB` brotli), **75 imports** (`wasm-bindgen` JS hosts only; no Wasmtime/Wasmer) | No |
| **C ABI & Multi-Language Embedding** | **Yes** — C ABI cdylib (`libbloodkit.{dylib,so}` + `bloodkit.h` for C/C++/Rust/Go/Python) + zero-dep JS/TS SDK | JavaScript / TypeScript only | Rust crate, PyO3 Python, NAPI-RS JS/TS, Browser Wasm | Docker Engine API / CLI |
| **GNU Bookworm Differential Parity** | **371/371 (100.0%)** across 9 suites + **4,000+ seeded fuzz** runs + byte-identical `Native === Wasm` | Broad compatibility suite (minor GNU divergences e.g. `grep -rn` paths, `uniq -c` padding; no `patch`) | POSIX 1003.1-2024 + extensive Rust test suite | Reference GNU oracle itself |
| **Built-in Tools** | ~80 shell/text/VFS/data tools (`grep`, `sed`, `awk`, `jq`, `patch`, `find`, `diff`, `date`, `sha256sum`, `mktemp`, `sort`, `uniq`, `xargs`, `comm`, `paste`, `xxd`, `od`, `tree`, `stat`, …) | 60+ tools (`grep`, `rg`, `sed`, `awk`, `jq`, `yq`, `xan`, `tar`, `gzip`, `curl`, optional Node `python3`/`js-exec`/`sqlite3`; no `patch`) | **200+ tools** (`grep`, `sed`, `awk`, `jq`, `yq`, `patch`, `tar`, `curl`/`wget`, optional Monty/CPython, ZapCode TS, Turso SQLite, Git, `vi`/`less`) | Full Linux distro userspace & package manager |
| **Binary-Safe VFS & Symlinks** | In-memory binary-safe VFS + virtual symlinks (`ln -s`, `readlink`, `realpath`) | `InMemoryFs`, `OverlayFs`, `ReadWriteFs`, `MountableFs` + symlinks & hard links | `InMemoryFs`, `OverlayFs`, `MountableFs`, `LazyFs`, `RealFs` + symlinks | Full POSIX filesystem / overlay2 |
| **GuardFS / Policy / Resource Limits** | `SandboxLimits` (steps/loops/depth/regex/output/VFS) + `GuardPolicy` read-only paths & command allow/deny lists + `SecureMap` HashDoS protection | `normal`/`hardened` execution limits + URL/HTTP allowlists + `DefenseInDepthBox` | Command/loop/memory/timeout/parser-fuel caps + URL allowlists + pre-exec script analysis | cgroups, seccomp, read-only mounts, network namespaces |
| **Persistent Sessions & ChangeSet Diffs** | **Persistent `Session`** (`cwd`, env, vars, functions, arrays, VFS) + per-command & cumulative structured **ChangeSet diffs** | Shared VFS across `exec()` calls (shell state resets per call; no built-in per-call ChangeSet diff) | Persistent shell & VFS state + full binary snapshot / diff / checkout APIs | Stateful container (`docker diff` externally) |
| **Cold Start (Fresh Sandbox)** | **0.162 ms** Wasm / 2.79 ms Native (`15.0 ms` uncached Wasm compile) | 1.69 ms fresh `Bash` (`88.7 ms` cold `import`) | **0.107 ms** NAPI-RS / 0.176 ms Wasm (`8.39 ms` / `43.8 ms` cold load) | ~100–500 ms container start (`7.47 ms` bare host `bash`) |
| **100-Cmd Agent Edit Loop** | **8.43 ms** Native / **19.8 ms** Wasm Session (`13.8 ms` Wasm stateless) | 150.3 ms | 39.2 ms NAPI-RS / 83.0 ms Wasm | 1,409.8 ms (bare host `bash` on disk) |

### Where Each Tool Shines

- **Choose `bloodkit`** when you want **compile-time proven zero host syscalls (`caps: []`, `0` Wasm host imports)**, the **fastest 100-command agent edit loop** in both Native (`8.43 ms`) and Wasm (`19.8 ms`), a **tiny `427.4 KiB` brotli Wasm / `1.25 MiB` native footprint**, **100% verified GNU Bookworm differential parity** with byte-identical `Native === Wasm` determinism, built-in **per-command ChangeSet diffs**, or polyglot embedding via a **C ABI**.
- **Choose `just-bash`** when you are deep in the **TypeScript / Vercel AI SDK** ecosystem (`bash-tool`, `@vercel/sandbox`-compatible API), need **AST transform plugins**, custom TypeScript commands via `defineCommand`, optional Node-side `python3` / `js-exec` / `sqlite3`, or the smallest pure-JS brotli browser bundle (`295.4 KiB`).
- **Choose `bashkit`** when you want a **Rust-native crate** with **200+ built-ins** (including allowlisted `curl`/`wget`, `yq`, `tar`, Git, interactive `vi` terminal, and embedded Python/TS/SQLite runtimes), live `LazyFs`/`RealFs` mounts, official PyO3 Python / AI SDK adapters, or the lowest single-command NAPI-RS micro-latency (`0.012 ms`).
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
