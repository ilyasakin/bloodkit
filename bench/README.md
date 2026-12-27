# bloodkit Head-to-Head Benchmark Suite

Reproducible micro- and macro-benchmarks comparing **bloodkit** (Native In-Process N-API, Native `--session-ndjson`, and zero-import Wasm across Cold Liftoff, Warm V8 TurboFan, Batch ABI, and Wasmtime AOT `.cwasm`) head-to-head against its closest real-world sandboxed-Bash alternatives (**`just-bash`** by Vercel Labs and **`bashkit`** by Everruns) plus system **`GNU bash`** on the exact same hardware and identical workloads.

## How to Run

### 1. Build bloodkit artifacts

Choose the optimization profile you want to benchmark:

```sh
# Size-optimized release build (--release --opt z --lto full; runs wasm-opt -Oz if installed; updates web/bloodkit.wasm)
./scripts/build.sh --release --emit-c

# Speed-optimized build (--release --opt 3 --lto full; runs wasm-opt -O4 if installed; preserves small web/bloodkit.wasm)
./scripts/build.sh --speed --emit-c

# Speed build + Wasmtime AOT precompiled artifact (dist/bloodkit.cwasm via wasmtime compile -O opt-level=2)
./scripts/build.sh --speed --emit-c --aot

# Maximum speed with Profile-Guided Optimization for native & C ABI/N-API targets
./scripts/build.sh --speed --pgo --emit-c
```

> When `sdk/native/build.sh` is present, `--emit-c` automatically builds `dist/bloodkit_napi.node` alongside `dist/libbloodkit.{dylib,so}` and `dist/bloodkit.h`. When `wasm-opt` (Binaryen) is installed on `PATH`, `--speed` runs `-O4` and `--release` runs `-Oz` with `--enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int --enable-simd` and re-verifies **0 Wasm host imports**.

### 2. (Optional) Install competitor packages outside the repository

Install `just-bash`, `@everruns/bashkit` (native Rust NAPI-RS), and `@everruns/bashkit-wasm` (Rust `wasm-bindgen`) into an isolated temporary directory so `node_modules` never enters the repo:

```sh
mkdir -p /tmp/bloodkit-bench-deps
cd /tmp/bloodkit-bench-deps
npm init -y
npm install just-bash @everruns/bashkit @everruns/bashkit-wasm
```

`bench/run.mjs` auto-detects competitors from:

- `BLOODKIT_BENCH_JUST_BASH`, `/tmp/bloodkit-bench-deps/node_modules/just-bash`, or `bench/.deps/node_modules/just-bash`
- `BLOODKIT_BENCH_BASHKIT_NAPI`, `/tmp/bloodkit-bench-deps/node_modules/@everruns/bashkit`, or `bench/.deps/node_modules/@everruns/bashkit`
- `BLOODKIT_BENCH_BASHKIT_WASM`, `/tmp/bloodkit-bench-deps/node_modules/@everruns/bashkit-wasm`, or `bench/.deps/node_modules/@everruns/bashkit-wasm`
- `BLOODKIT_BENCH_BASHKIT`, `/tmp/bloodkit-bench-deps/bin/bashkit`, `bench/.deps/bin/bashkit`, or `PATH` (`bashkit` CLI)

It also auto-detects:

- `dist/bloodkit_napi.node` + `sdk/native/index.mjs` (**bloodkit Native In-Process N-API**)
- `bloodkit_session_exec_raw` (**Binary ABI**), `bloodkit_session_exec_raw32` (**Zero-BigInt `u32` ABI**), `bloodkit_session_exec_batch_raw32` (**Batch ABI**), and `bloodkit_prewarm_mem` exports on `dist/bloodkit.wasm`
- `wasmtime` CLI on `PATH` for **Wasmtime AOT (`.cwasm`)** benchmarks via [`bench/wasmtime-aot/probe.mjs`](wasmtime-aot/probe.mjs) (see [`bench/wasmtime-aot/README.md`](wasmtime-aot/README.md))

Any uninstalled competitor, optional tool, or unbuilt addon is cleanly skipped (safe for offline/CI runs).

### 3. Execute the benchmark suite

```sh
# Record results with optimization profile metadata
node bench/run.mjs --profile "--opt 3 --lto full --pgo"

# Dry run without modifying bench/results.json
node bench/run.mjs --no-write
```

### Options

- `--cold-runs <N>`: Number of cold-start / fresh-sandbox iterations per engine (default: `20`; fresh Node isolate uncached loads use `min(5, coldRuns)`)
- `--warm-runs <N>`: Number of warm single-command iterations per engine (default: `100`)
- `--profile <NAME>`: Build optimization profile label recorded in `results.json` metadata (default: `auto`, e.g. `--opt z`, `--opt 3 --lto full`, `--opt 3 --lto full --pgo`)
- `--out <PATH>`: Output path for machine-readable JSON results (default: `bench/results.json`)
- `--no-write`: Print the Markdown report without writing `results.json`

## Workload & Fairness Rules

1. **Artifact & Bundle Footprint**: Raw, `gzip -9`, and `brotli` (`quality=11` for files `<= 4 MiB`, `quality=9` for files `> 4 MiB`) sizes of `dist/bloodkit`, `dist/bloodkit.wasm`, `dist/bloodkit.cwasm` (if built with `--aot`), `dist/libbloodkit.{dylib,so}`, `dist/bloodkit_napi.node`, plus competitor browser/Wasm/NAPI binaries and disk package sizes. Strictly verifies `bloodkit.wasm` has **`0` Wasm host imports** (vs `75` JS-host imports in `@everruns/bashkit-wasm`) and records `wasmBinaryAbiDetected`, `wasmU32AbiDetected`, `wasmBatchAbiDetected`, and `wasmPrewarmMemDetected` in `results.json`.
2. **Cold Start**:
   - *Fresh Sandbox / Spawn*: Fresh `WebAssembly.Instance`, `createSession()` (N-API), or `new Bash()` + first `echo ok` (post-compile/post-import), or OS process spawn for native CLIs.
   - *Cold Load + 1st Run*: Fresh Node.js isolate measuring full uncached `WebAssembly.Module` compile or `import()` + first `echo ok`.
3. **Warm Single-Command Latency**: Median and p95 across 100 executions of `x=41; echo $((x + 1))` asserting `exit_code === 0` and `stdout === "42\n"`. Reports both light-warmup Cold Liftoff (`bloodkitWasmSession` / `bashkitWasmInProcess`) and **V8 TurboFan Pre-Warmed** (`bloodkitWasmSessionWarm` / `bashkitWasmInProcessWarm` after 500 warmup ops + 60 ms background tier-up settle) for apples-to-apples fairness.
4. **100-Command AI Agent Edit Loop**: 10 cycles of 10 identical realistic coding-agent commands (`find`, `grep -rn`, `jq -r`, `awk`, `sed -i`, `grep -E | awk | sort | uniq -c | sort -rn`, `wc -l`, `diff -u`, `jq > file`, `sed -i`) over the exact same 8-file workspace. Every single command asserts exit code `0` and verifies matching outputs across every engine so no error paths are benchmarked. Reports:
   - **Cold Liftoff** (`bloodkitWasmSession` / `bashkitWasm`) on a fresh module load.
   - **Warm V8 TurboFan** (`bloodkitWasmSessionWarm` / `bashkitWasmWarm`): 3 full warmup passes on throwaway sessions + 60 ms settle so V8's background TurboFan compiler finishes optimizing all hot Wasm functions, then timed on a brand-new session — applied identically to both `bloodkit` Wasm and `@everruns/bashkit-wasm`.
   - **Batch ABI** (`bloodkitWasmBatch`): When `execBatchSync` / Batch ABI is available, executes all 100 commands in 1 Wasm boundary crossing on the warmed module and asserts every command's exit code and exact output.
5. **Large-VFS Scaling (500 files, ~1 MiB virtual repo)**: Seeds 500 realistic `.js`, `.json`, and `.log` files (~2 KiB each across 10 directories `pkg00`..`pkg09`) ONCE into each persistent session (`bloodkit` Native N-API, `bloodkit` Native NDJSON, `bloodkit` Wasm Cold Liftoff / Warm V8 TurboFan / Batch ABI, `@everruns/bashkit`, `@everruns/bashkit-wasm` Cold Liftoff / Warm V8 TurboFan, `just-bash`), then executes a 50-command realistic session mix (5 cycles of `echo`, `ls`, `find`, `grep -rn`, `wc -l`, `sed -i`, `diff -u`, `grep -rn`, arithmetic `echo`, `sed -i` revert). Asserts exit code `0` and matching outputs on every single command and reports read-only `echo` median (µs), overall read-only median (µs), single-file `sed -i` edit median (µs), total 50-command time (ms), and **Wasm / Native ratio** (`1.xx×`).
6. **Peak Memory**: Standalone process Peak RSS via `/usr/bin/time -l` (macOS) or `/usr/bin/time -v` (Linux), Wasm linear memory bytes after the 100-command session loop, and fresh Node.js isolate Peak RSS (alongside an empty Node baseline) for all JS/Wasm/N-API runtimes.
7. **Wasm / Native Ratio & Wasmtime AOT (`.cwasm`)**: Summarizes Cold Liftoff Wasm / Native N-API, Warm V8 TurboFan Wasm / Native N-API, Batch Wasm / Native N-API, and Liftoff → TurboFan tier-up speedups (`x.xx×`), plus Wasmtime AOT compile time, `.cwasm` footprint, and cold AOT vs uncached JIT (`-C cache=n`) invoke latency.
