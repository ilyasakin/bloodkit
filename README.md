<p align="center">
  <img src="docs/assets/bloodkit-banner.png" alt="bloodkit — Pure-Blood Sandboxed Virtual Bash and VFS" width="100%" />
</p>

<p align="center">
  <a href="https://ilyasakin.dev/bloodkit/"><img src="https://img.shields.io/badge/Live%20Playground-ilyasakin.dev%2Fbloodkit-e5192e?style=for-the-badge" alt="Live Playground" /></a>
  <a href="https://www.npmjs.com/package/bloodkit-wasm"><img src="https://img.shields.io/npm/v/bloodkit-wasm?style=for-the-badge&logo=npm&color=cb3837" alt="npm" /></a>
  <a href="https://pypi.org/project/bloodkit-bash/"><img src="https://img.shields.io/pypi/v/bloodkit-bash?style=for-the-badge&logo=pypi&logoColor=white&color=3775a9" alt="PyPI" /></a>
  <a href="https://www.nuget.org/packages/BloodKit"><img src="https://img.shields.io/nuget/v/BloodKit?style=for-the-badge&logo=nuget&color=004880" alt="NuGet" /></a>
  <a href="https://github.com/ilyasakin/homebrew-tap"><img src="https://img.shields.io/badge/Homebrew-bloodkit-fbb040?style=for-the-badge&logo=homebrew&logoColor=white" alt="Homebrew" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-0f172a?style=for-the-badge" alt="MIT License" /></a>
</p>

# bloodkit

A sandboxed virtual Bash interpreter and in-memory copy-on-write virtual filesystem written in pure [Blood](https://blood-lang.org) (`caps: []`, zero `unsafe`, **0 WebAssembly host imports**).

It compiles from a single codebase into a native CLI (`1.06 MiB` `--opt z` / `2.02 MiB` `--opt 3`), an in-process Node N-API addon (`52.2 KiB`), a C ABI shared library, and a `1.27 MiB` (`397.0 KiB` Brotli) zero-import `.wasm` module with deterministic `Native == Wasm` execution and 371/371 GNU Bookworm differential parity.

> **Try it in your browser (client-side, zero server calls):** **[ilyasakin.dev/bloodkit](https://ilyasakin.dev/bloodkit/)** · [Mirror](https://bloodkit.bloodpkgs.org/)

---

## Install & Quick Start

```sh
npm i bloodkit-wasm                     # JavaScript / TypeScript (Browser & Node, bundled Wasm)
pip install bloodkit-bash               # Python 3.10+ (Wasmtime + bundled Wasm)
dotnet add package BloodKit             # .NET 6+ (NuGet, Wasmtime + embedded Wasm)
brew install ilyasakin/tap/bloodkit     # Native CLI (macOS & Linux)
```

### JavaScript / TypeScript

```js
import { createSession, runOnce } from 'bloodkit-wasm';

// One-shot sandboxed execution
const res = await runOnce({
  script: 'grep -rn TODO src/ | wc -l',
  files: [{ path: 'src/app.js', content: '// TODO: ship v1.2\n' }],
});

// Persistent multi-turn session (preserves VFS, cwd, env, functions, arrays)
const session = await createSession({
  cwd: '/work',
  files: [{ path: 'README.md', content: '# Demo\n' }],
});
await session.exec('export ROLE=agent && mkdir -p out');
const step = await session.exec('echo "hello $ROLE" > out/msg.txt && cat out/msg.txt');
console.log(step.stdout, step.changes); // per-call ChangeSet diff

// Single-crossing batch execution
const batch = await session.execBatch(['wc -l out/msg.txt', 'cat out/msg.txt']);
const snap = await session.snapshot(); // full VFS + cumulative diff
await session.close();
```

### Native CLI

```sh
bloodkit -c 'echo hello > a.txt && cat a.txt'
bloodkit --json-stdio < request.json
bloodkit --session-ndjson
```

<details>
<summary><strong>Python, .NET / C#, C ABI &amp; Browser examples</strong></summary>

#### Python

```python
from bloodkit_wasm import Session, run

res = run("echo 'hello from bloodkit'")
with Session() as s:
    s.write_file("data.json", b'{"nums":[10,20,30]}\n')
    out = s.exec("jq '.nums[]' data.json | awk '{s+=$1} END {print s}'")
    print(out.stdout.strip())  # 60
```

#### .NET / C#

```csharp
using BloodKit;

using var session = new BloodKitSession();
session.WriteFile("data.json", "{\"nums\":[10,20,30]}\n");
var res = session.Exec("jq '.nums[]' data.json | awk '{s+=$1} END {print s}'");
Console.WriteLine(res.Stdout.Trim()); // 60
```

#### Native C ABI (`dist/libbloodkit.{dylib,so}` + `dist/bloodkit.h`)

Build with `./scripts/build.sh --release --emit-c` (or `./scripts/build-c.sh`) to embed from C, C++, Rust, Go, or Python `ctypes`:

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

#### Browser (Zero-Import Wasm)

```js
import { BloodkitWasm } from 'bloodkit-wasm/wasm';

const wasm = await BloodkitWasm.load('/bloodkit.wasm');
const session = wasm.createSession({ cwd: '/work' });
const res = await session.exec('echo "running in browser wasm"');
await session.close();
```

</details>

---

## Release Artifact Sizes

Built with [Blood](https://blood-lang.org) `v0.0.30` on darwin arm64 (`./scripts/build.sh --release --wasm-only` for browser Wasm; `./scripts/build.sh --speed --emit-c --aot` for speed-tuned native/Wasm/AOT artifacts):

| Artifact | Raw | `gzip -9` | `brotli` | Notes |
|---|---:|---:|---:|---|
| `web/bloodkit.wasm` (`--opt z --lto full`) | 1.27 MiB | 512.5 KiB | 397.0 KiB | 0 host imports, 28 exports, `caps: []`, 0 `unsafe` |
| `dist/bloodkit.wasm` (`--opt 3 --lto full`) | 2.31 MiB | 851.8 KiB | 612.7 KiB | Speed-optimized Wasm, 0 host imports, 28 exports |
| `dist/bloodkit.cwasm` (`wasmtime -O opt-level=2`) | 4.75 MiB | 2.40 MiB | 2.02 MiB | Cranelift AOT precompiled from `dist/bloodkit.wasm` |
| `dist/bloodkit` (`--opt z` / `--opt 3`) | 1.06 / 2.02 MiB | 1.04 MiB (`--opt 3`) | 772.0 KiB (`--opt 3`) | Native CLI (`caps: [.Stdio, .Env]`) |
| `dist/libbloodkit.dylib` (`--opt 3 --lto full`) | 2.12 MiB | 1.08 MiB | 801.7 KiB | Native C ABI cdylib (`caps: []`) |
| `dist/bloodkit_napi.node` | 52.2 KiB | 6.6 KiB | 5.4 KiB | In-process Node N-API binding |

---

## Benchmarks

### Methodology & Scope

- **Timing baseline:** Head-to-head latency, throughput, and memory measurements in [`bench/results.json`](bench/results.json) were recorded on 2026-12-27 on Apple M3 Pro (11 cores, 36 GiB RAM, macOS 27.2.1 arm64, Node v24.24.0, Docker 29.10.1) using the Blood `0.0.23` build baseline (`bloodkit v1.2.0`, `--opt 3 --lto full`). Artifact sizes above reflect the current Blood `0.0.30` build.
- **Verification:** Every command across every engine asserts exit code `0` and verified stdout/file outputs so error paths are not benchmarked. Full methodology and competitor setup live in [`bench/README.md`](bench/README.md).
- **Verified engines:** `bloodkit v1.2.0` (Wasm Binary+u32+Batch ABI, Native N-API, Wasmtime AOT `52.0.0`), `just-bash@3.6.5` (Apache-2.0), `@everruns/bashkit@0.25.0` & `@everruns/bashkit-wasm@0.25.0` (MIT), `gbash-extras 0.0.41` (Go / `mvdan/sh`), `brush 0.5.0` (Rust), `gosh` (`mvdan/sh v3.15.0`, Go), Docker `29.10.1` (`bloodkit-gnu-oracle:bookworm`), `dash`, `zsh 5.9`, and `GNU bash 5.3.20`.
- **Known limitations & trade-offs:**
  - `bloodkit` implements an in-memory ~80-tool coreutils subset (`grep`, `sed`, `awk`, `jq`, `patch`, `diff`, `find`, `sort`, `uniq`, `xargs`, etc.). It cannot execute arbitrary native binaries, compilers, or package managers — use containers or microVMs for arbitrary native workloads.
  - It intentionally omits host network clients (`curl`/`wget`), Git, and embedded Python/SQLite runtimes (`bashkit` and `just-bash` provide broader external integrations).
  - Cold Liftoff Wasm execution incurs V8 JIT tier-up overhead before reaching steady-state TurboFan throughput (see Cold Liftoff vs Warm TurboFan rows below; Wasmtime AOT `.cwasm` avoids JIT tier-up).
  - `just-bash`'s pure-JS browser bundle (`295.4 KiB` Brotli) is smaller over the wire than `web/bloodkit.wasm` (`397.0 KiB` Brotli).

### 100-Command Agent Edit Loop

10 cycles of 10 commands (`find`, `grep`, `sed -i`, `awk`, `jq`, `sort | uniq`, `wc -l`, `diff -u`) over the same 8-file workspace (`src/`, `config/app.json`, `data/metrics.csv`, `logs/app.log`):

| Engine | Total (100 cmds) | Throughput | vs `GNU bash` | vs `Docker exec` | Ratio vs N-API |
|---|---:|---:|---:|---:|---:|
| `bloodkit` Native (In-Process N-API) | **0.87 ms** | 115,340.3 ops/s | 1,887.7× | 2,926.8× | 1.00× |
| `bloodkit` Wasm (Warm TurboFan Batch ABI, 1 call, 0 imports) | **3.57 ms** | 28,019.1 ops/s | 460.0× | 713.3× | 4.10× |
| `bloodkit` Wasm (Warm V8 TurboFan, 0 imports) | 4.64 ms | 21,542.4 ops/s | 353.9× | 548.8× | 5.33× |
| `bloodkit` Wasm (stateless `run_json`, 0 imports) | 9.92 ms | 10,080.9 ops/s | 165.6× | 256.7× | 11.40× |
| `bloodkit` Wasm (Cold Liftoff, 0 imports) | 15.1 ms | 6,609.1 ops/s | 108.5× | 168.3× | 17.39× |
| `bloodkit` Native (`--session-ndjson`) | 19.9 ms | 5,020.8 ops/s | 82.4× | 127.8× | 22.90× |
| `@everruns/bashkit@0.25.0` (Native Rust NAPI-RS) | 28.5 ms | 3,509.4 ops/s | 57.6× | 89.3× | 32.76× |
| `gbash --server` (`gbash-extras 0.0.41`, Go JSON-RPC) | 80.6 ms | 1,241.3 ops/s | 20.4× | 31.6× | 92.60× |
| `@everruns/bashkit-wasm@0.25.0` (Warm V8 TurboFan) | 94.2 ms | 1,061.6 ops/s | 17.4× | 27.0× | 108.28× |
| `@everruns/bashkit-wasm@0.25.0` (Cold Liftoff) | 96.3 ms | 1,037.9 ops/s | 17.0× | 26.4× | 110.75× |
| `just-bash@3.6.5` (TypeScript / Node) | 265.6 ms | 376.5 ops/s | 6.2× | 9.6× | 305.31× |
| `bloodkit` Native (`--json-stdio`, process/cmd) | 597.6 ms | 167.3 ops/s | 2.8× | 4.3× | 686.93× |
| System `dash` (disk workspace) | 804.9 ms | 124.2 ops/s | 2.0× | 3.2× | 925.20× |
| System `zsh 5.9` (disk workspace) | 862.0 ms | 116.0 ops/s | 1.9× | 3.0× | 990.83× |
| `gosh` (`mvdan/sh v3.15.0`, Go CLI) | 867.0 ms | 115.3 ops/s | 1.9× | 2.9× | 996.53× |
| `brush 0.5.0` (Rust Bash CLI) | 1,018.6 ms | 98.2 ops/s | 1.6× | 2.5× | 1,170.86× |
| System `GNU bash 5.3.20` (host disk workspace) | 1,642.3 ms | 60.9 ops/s | 1.0× | 1.6× | 1,887.68× |
| Docker persistent (`docker exec`, Debian bookworm) | 2,546.3 ms | 39.3 ops/s | 0.6× | 1.0× | 2,926.80× |

### 500-File Large-VFS Scaling (1.19 MiB Repo, 50 Mixed Commands)

Seeds 500 `.js`/`.json`/`.log` files across 10 directories once, then runs 50 mixed `echo`, `ls`, `find`, `grep -rn`, `wc -l`, `sed -i`, and `diff -u` commands:

| Engine | `echo` Median | Read Mix Median | `sed -i` Median | Total (50 cmds) | Throughput | Wasm / Native |
|---|---:|---:|---:|---:|---:|---:|
| `bloodkit` Native (In-Process N-API) | 2.9 µs | 12.9 µs | 12.6 µs | **1.01 ms** | 49,615.5 ops/s | 1.00× |
| `bloodkit` Wasm (Warm Batch ABI, 1 call, 0 imports) | — (batch) | — (batch) | — (batch) | **1.54 ms** | 32,390.4 ops/s | 1.52× |
| `bloodkit` Wasm (Warm V8 TurboFan, 0 imports) | 6.7 µs | 31.2 µs | 28.9 µs | 1.73 ms | 28,832.3 ops/s | 1.71× |
| `bloodkit` Native (`--session-ndjson`) | 18.6 µs | 35.1 µs | 35.1 µs | 2.20 ms | 22,715.2 ops/s | 2.18× |
| `@everruns/bashkit-wasm@0.25.0` (Warm TurboFan) | 30.8 µs | 141 µs | 123 µs | 15.2 ms | 3,293.8 ops/s | — |
| `@everruns/bashkit@0.25.0` (Native Rust NAPI-RS) | 24.9 µs | 112 µs | 92.2 µs | 16.9 ms | 2,952.5 ops/s | — |
| `@everruns/bashkit-wasm@0.25.0` (Cold Liftoff) | 26.8 µs | 149 µs | 108 µs | 19.5 ms | 2,568.1 ops/s | — |
| `bloodkit` Wasm (Cold Liftoff, 0 imports) | 10.4 µs | 64.7 µs | 46.4 µs | 35.9 ms | 1,394.7 ops/s | 35.50× |
| `just-bash@3.6.5` (TypeScript / Node) | 597 µs | 712 µs | 817 µs | 57.7 ms | 866.0 ops/s | — |
| `gbash --server` (`gbash-extras 0.0.41`, Go RPC) | 406 µs | 710 µs | 265 µs | 340.0 ms | 147.1 ops/s | — |

<details>
<summary><strong>Cold start, warm single-command latency, Wasmtime AOT, peak memory &amp; ecosystem comparison</strong></summary>

#### Cold Start & Warm Single-Command Latency

| Engine | Fresh Sandbox / Spawn | Cold Load + 1st Run | Warm Median (100 runs) | Warm p95 |
|---|---:|---:|---:|---:|
| `bloodkit` Native (In-Process N-API) | 0.009 ms | 3.96 ms | 0.002 ms | 0.003 ms |
| `bloodkit` Wasm (Warm V8 TurboFan, 0 imports) | 0.073 ms | 21.2 ms | 0.004 ms | 0.004 ms |
| `bloodkit` Wasm (Cold Liftoff, 0 imports) | 0.073 ms | 21.2 ms | 0.007 ms | 0.021 ms |
| `bloodkit` Wasm (stateless `run_json`, 0 imports) | 0.073 ms | 21.2 ms | 0.012 ms | 0.056 ms |
| `bloodkit` Native (`--session-ndjson`) | 3.31 ms | 3.31 ms | 0.015 ms | 0.074 ms |
| `bloodkit` Native (`--json-stdio`, process/cmd) | 3.31 ms | 3.31 ms | 2.94 ms | 4.09 ms |
| `@everruns/bashkit@0.25.0` (Native Rust NAPI-RS) | 0.109 ms | 7.56 ms | 0.012 ms | 0.032 ms |
| `@everruns/bashkit-wasm@0.25.0` (Warm TurboFan) | 0.159 ms | 41.3 ms | 0.019 ms | 0.033 ms |
| `@everruns/bashkit-wasm@0.25.0` (Cold Liftoff) | 0.159 ms | 41.3 ms | 0.031 ms | 0.079 ms |
| `gbash --server` (Go JSON-RPC) | 0.150 ms | 9.87 ms | 0.088 ms | 0.342 ms |
| `just-bash@3.6.5` (TypeScript / Node) | 1.29 ms | 102.7 ms | 0.504 ms | 0.727 ms |
| System `dash -c` | 2.37 ms | 2.37 ms | 3.60 ms | 6.61 ms |
| `gosh -c` (`mvdan/sh v3.15.0`) | 3.92 ms | 3.92 ms | 8.02 ms | 27.6 ms |
| `brush -c` (`brush 0.5.0`) | 4.84 ms | 4.84 ms | 6.38 ms | 9.74 ms |
| System `zsh -c` (`zsh 5.9`) | 4.89 ms | 4.89 ms | 4.96 ms | 7.59 ms |
| `bashkit -c` (`bashkit 0.25.0` CLI) | 5.38 ms | 5.38 ms | 5.95 ms | 6.61 ms |
| System `GNU bash -c` (`5.3.20`) | 6.98 ms | 6.98 ms | 7.86 ms | 11.3 ms |
| Docker persistent (`docker exec`) | 22.2 ms | 143.7 ms | 32.7 ms | 39.6 ms |
| Docker cold (`docker run --rm`) | 143.7 ms | 143.7 ms | — | — |

#### Wasmtime 52.0.0 AOT (`.cwasm`, Cranelift `-O opt-level=2`, 0 host imports)

CLI-only probe (one OS process per invoke; in-process embedders deserialize `.cwasm` once via `Module::deserialize_file` — see [`bench/wasmtime-aot/README.md`](bench/wasmtime-aot/README.md)):

| Metric | Value |
|---|---:|
| `wasmtime compile -O opt-level=2` Median | 291.9 ms |
| Cold AOT CLI Invoke (`--allow-precompiled --invoke __wasm_call_ctors`) | 6.63 ms median / 7.07 ms p95 |
| Uncached Cold JIT CLI Invoke (`-C cache=n`) | 286.5 ms median (43.2× slower than AOT) |
| Wasmtime AOT Cold Invoke Peak RSS | 12.61 MiB |

#### Competitor Footprint & Peak Memory

| Runtime / Artifact | Size (Raw / Brotli) | Standalone or Node Peak RSS | Wasm Host Imports / Surface |
|---|---:|---:|---|
| `bloodkit` `web/bloodkit.wasm` (`0.0.30`, `--opt z`) | 1.27 MiB / 397.0 KiB | 5.13 MiB Wasm linear mem / 61.45 MiB Node RSS | 0 imports (28 exports) |
| `bloodkit` Native CLI / N-API (`0.0.30`) | 2.02 MiB / 52.2 KiB | 3.20 MiB CLI / 49.31 MiB Node RSS | Native (`caps: [.Stdio, .Env]` / `caps: []`) |
| `just-bash@3.6.5` browser bundle (`pkg: 21.28 MiB`) | 1.25 MiB / 295.4 KiB | 81.05 MiB Node RSS | JS runtime (no Wasm) |
| `@everruns/bashkit-wasm@0.25.0` (`pkg: 20.94 MiB`) | 7.53 MiB / 2.42 MiB | 85.11 MiB Node RSS | 75 imports (JS-only `wasm-bindgen`) |
| `@everruns/bashkit@0.25.0` NAPI-RS / CLI | 39.99 MiB / 15.03 MiB | 11.70 MiB CLI / 56.41 MiB Node RSS | Native Rust |
| `gbash` (`gbash-extras 0.0.41`; base `14.66 MiB`) | 42.38 MiB / — | 21.58 MiB CLI | Native Go CLI / RPC |
| `gosh` (`mvdan/sh v3.15.0`) / `brush 0.5.0` | 5.01 / 5.82 MiB | 6.06 / 7.84 MiB CLI | Native OS shells |
| `dash` / `zsh 5.9` / `GNU bash 5.3.20` | system | 1.03 / 2.83 / 6.58 MiB | Host OS shells |
| Node.js `v24.24.0` empty process baseline | — | 42.30 MiB | Baseline |
| Docker `bloodkit-gnu-oracle:bookworm` | 197.63 MiB | — | Linux OCI container image |

#### Feature Comparison

| Dimension | `bloodkit` | `just-bash@3.6.5` | `bashkit@0.25.0` | `gbash 0.0.41` | `brush 0.5.0` | Docker / MicroVMs |
|---|---|---|---|---|---|---|
| Language & License | Pure Blood (MIT) | TypeScript (Apache-2.0) | Rust (MIT) | Go (Apache-2.0) | Rust (MIT) | C / Linux / OCI |
| Compile-Time Syscall Proof | Yes (`caps: []`) | No (V8 realm) | No (Rust sandbox) | No (Go VFS/policy) | No (OS shell) | Kernel namespaces / KVM |
| Zero-Import Wasm | Yes (0 imports) | Pure JS bundle | 75 JS imports | Parser-only Wasm | No | No |
| Native + Wasm + C ABI | CLI, N-API, Wasm, AOT, C ABI | JS/TS only | Rust, PyO3, NAPI-RS, Wasm | Go lib, CLI, RPC | Rust lib & CLI | Container / VM APIs |
| Built-in Coreutils | ~80 zero-copy tools | 60+ tools (opt. Python/SQLite) | 200+ tools (Git, `curl`, Python/SQLite) | 100+ Go tools | Host OS coreutils | Full Linux distro |
| Per-Call ChangeSet Diff | Built-in | No | Snapshot/diff API | No | No | External (`docker diff`) |

</details>

Reproduce locally after building release/speed artifacts:

```sh
mkdir -p /tmp/bloodkit-bench-deps && (cd /tmp/bloodkit-bench-deps && npm init -y && npm install just-bash @everruns/bashkit @everruns/bashkit-wasm)
node bench/run.mjs --profile "--opt 3 --lto full"
```

---

## GNU Bookworm Differential Parity

Every test case in `parity/cases/*.json` specifies initial VFS files, stdin, env, and a Bash script. `parity/run.mjs` checks 3-way parity across GNU Bash + GNU coreutils inside `debian:bookworm-slim` (`parity/docker/oracle.py`, cached in `parity/golden/gnu-bookworm.json`), `bloodkit` Native (`dist/bloodkit --json-stdio`), and `bloodkit` Wasm (`dist/bloodkit.wasm` instantiated with `{}` imports), asserting exact parity on `exit_code`, `stdout`, normalized VFS `changes`, stderr presence, and byte-for-byte `Native === Wasm` JSON equality.

```sh
node parity/run.mjs                     # Full parity check (Native vs GNU golden + Native == Wasm)
node parity/run.mjs --suite text --filter jq
node parity/run.mjs --update            # Regenerate golden fixtures via Docker
node parity/fuzz.mjs --seed 1 --count 2000 --jobs 4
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

---

## Security Model

- **Zero Host Capabilities (`caps: []`)**: Neither `core/` nor `wasm/` holds filesystem, network, clock, or process capabilities; `bloodkit.wasm` compiles with `WebAssembly.Module.imports(mod).length === 0`.
- **Zero `unsafe`**: No `unsafe` blocks or `std.Unsafe` usage anywhere in `core/` or `wasm/`.
- **Configurable Resource Limits (`SandboxLimits`)**: Per-request caps on execution steps (`max_steps`), loop iterations (`max_loop_iters`), call depth (`max_call_depth`), Thompson-NFA regex steps (`max_regex_steps`), output bytes (`max_output_bytes` with truncation flags), and VFS size/file count (`max_vfs_bytes`, `max_file_size`, `max_file_count`).
- **GuardFS & Command Policy (`GuardPolicy`)**: Configurable `read_only_paths` / `read_only_prefixes` and `allow_commands` / `deny_commands` (denials return exit code `126` with optional hints).
- **Determinism & HashDoS Defense**: Shell maps use `std.SecureMap` and virtual timestamps (`date`) run against a deterministic virtual epoch.

See [`SECURITY.md`](SECURITY.md) for architecture details, pre-alpha compiler caveats, and vulnerability reporting.

---

## Architecture

| Package | Path | Capabilities | Role |
|---|---|---|---|
| `bloodkit` | `core/` | `caps: []` | Binary-safe CoW VFS + dir index + symlinks + ChangeSet diff, lexer, parser, AST cache, evaluator, `Session`, `SandboxLimits`/`GuardPolicy`, linear-time regex, ~80 GNU-parity builtins, JSON + binary codecs |
| `bloodkit.wasm` | `wasm/` | `caps: []` | Zero-import WebAssembly & native C ABI cdylib (28 exports: `bloodkit_run_json`, JSON/binary/u32/batch session ABI & `prewarm_mem`) |
| `bloodkit.cli` | `cli/` | `caps: [.Stdio, .Env]` | Native CLI (`-c`, `--json-stdio`, persistent `--session-ndjson`) |
| Official SDKs | `sdk/{js,python,dotnet,native,c}/` | Zero-import Wasm / C ABI | [JS/TS](sdk/js/README.md) · [Python](sdk/python/README.md) · [.NET](sdk/dotnet/BloodKit/README.md) · [Node N-API](sdk/native/README.md) · C smoke test |
| Parity & Benchmarks | `parity/`, `bench/` | Docker (oracle) / Node | 3-way GNU Bookworm differential harness, seeded fuzzer, reproducible benchmark suite |
| Browser Playground | `web/` | Browser (client-side) | Interactive Wasm playground with VFS explorer, ChangeSet diff viewer & REPL ([ilyasakin.dev/bloodkit](https://ilyasakin.dev/bloodkit/)) |

---

## Build from Source

Requires [Blood](https://blood-lang.org) `v0.0.30`, Clang 16+, Node.js 20+, and `wasm-ld` (or `rust-lld` via `scripts/wasm-ld`).

```sh
export PATH="$HOME/.blood/bin:$PATH"
blood check && blood test && blood lint     # Pure-Blood unit tests (95/95, 0 lint findings)
./scripts/build.sh --release --wasm-only    # Size-optimized browser Wasm -> web/bloodkit.wasm
./scripts/build.sh --speed --emit-c --aot   # Speed-optimized CLI, Wasm, C ABI, N-API & .cwasm
node parity/run.mjs                         # 371/371 GNU parity + Native == Wasm
./sdk/c/test.sh                             # C ABI smoke tests (10/10)
node --test sdk/native/test.mjs             # Node N-API parity tests (4/4)
(cd sdk/js && npm run build && npm test)    # JS/TS SDK tests (11/11)
python3 -m http.server 8080 --directory web # Run browser playground locally
```

<details>
<summary><strong><code>scripts/build.sh</code> options</strong></summary>

| Flag | Behavior |
|---|---|
| *(default)* / `--dev` | Fast incremental dev build of `dist/bloodkit` and `dist/bloodkit.wasm` |
| `--release` | Size-optimized build (`--release --opt z --lto full`; runs `wasm-opt -Oz` if available; updates `web/bloodkit.wasm`) |
| `--speed` | Speed-optimized build (`--release --opt 3 --lto full`; runs `wasm-opt -O4` if available; preserves `web/bloodkit.wasm` unless `--update-web` is passed) |
| `--pgo` | Optional Profile-Guided Optimization pass for native/C ABI targets (implies `--speed` unless `--release` is set) |
| `--emit-c` | Also emits `dist/libbloodkit.{dylib,so}`, generated `dist/bloodkit.h`, and `dist/bloodkit_napi.node` |
| `--aot` | Also AOT-compiles `dist/bloodkit.wasm` to `dist/bloodkit.cwasm` via `wasmtime compile -O opt-level=2` |
| `--update-web` | Copy `dist/bloodkit.wasm` to `web/bloodkit.wasm` (on by default for `--dev`/`--release`, off for `--speed`) |
| `--wasm-only` / `--native-only` | Build only Wasm or only Native CLI |

Every build prints a raw / `gzip -9` / `brotli` size telemetry table and verifies `WebAssembly.Module.imports(mod).length === 0`.

</details>

---

## License

[MIT License](LICENSE) © 2026 İlyas Akın
