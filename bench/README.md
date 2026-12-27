# bloodkit Head-to-Head Benchmark Suite

Reproducible micro- and macro-benchmarks comparing **bloodkit** (Native In-Process N-API, Native `--session-ndjson`, and zero-import Wasm with Binary ABI) head-to-head against its closest real-world sandboxed-Bash alternatives (**`just-bash`** by Vercel Labs and **`bashkit`** by Everruns) plus system **`GNU bash`** on the exact same hardware and identical workloads.

## How to Run

### 1. Build bloodkit artifacts

Choose the optimization profile you want to benchmark:

```sh
# Size-optimized release build (--release --opt z --lto full; also updates web/bloodkit.wasm)
./scripts/build.sh --release --emit-c

# Speed-optimized build (--release --opt 3 --lto full; preserves small web/bloodkit.wasm)
./scripts/build.sh --speed --emit-c

# Maximum speed with Profile-Guided Optimization for native & C ABI/N-API targets
./scripts/build.sh --speed --pgo --emit-c
```

> When `sdk/native/build.sh` is present, `--emit-c` automatically builds `dist/bloodkit_napi.node` alongside `dist/libbloodkit.{dylib,so}` and `dist/bloodkit.h`.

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
- `bloodkit_session_exec_raw` export on `dist/bloodkit.wasm` (**bloodkit Wasm Session Binary ABI**)

Any uninstalled competitor or unbuilt optional addon is cleanly skipped (safe for offline/CI runs).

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

1. **Artifact & Bundle Footprint**: Raw, `gzip -9`, and `brotli` (`quality=11` for files `<= 4 MiB`, `quality=9` for files `> 4 MiB`) sizes of `dist/bloodkit`, `dist/bloodkit.wasm`, `dist/libbloodkit.{dylib,so}`, `dist/bloodkit_napi.node`, plus competitor browser/Wasm/NAPI binaries and disk package sizes. Strictly verifies `bloodkit.wasm` has **`0` Wasm host imports** (vs `75` JS-host imports in `@everruns/bashkit-wasm`) and reports whether the Zero-JSON Binary ABI (`bloodkit_session_exec_raw`) is active.
2. **Cold Start**:
   - *Fresh Sandbox / Spawn*: Fresh `WebAssembly.Instance`, `createSession()` (N-API), or `new Bash()` + first `echo ok` (post-compile/post-import), or OS process spawn for native CLIs.
   - *Cold Load + 1st Run*: Fresh Node.js isolate measuring full uncached `WebAssembly.Module` compile or `import()` + first `echo ok`.
3. **Warm Single-Command Latency**: Median and p95 across 100 executions of `x=41; echo $((x + 1))` asserting `exit_code === 0` and `stdout === "42\n"`.
4. **100-Command AI Agent Edit Loop**: 10 cycles of 10 identical realistic coding-agent commands (`find`, `grep -rn`, `jq -r`, `awk`, `sed -i`, `grep -E | awk | sort | uniq -c | sort -rn`, `wc -l`, `diff -u`, `jq > file`, `sed -i`) over the exact same 8-file workspace. Every single command asserts exit code `0` and verifies matching outputs across every engine so no error paths are benchmarked. (On `@everruns/bashkit-wasm`, commands that suspend like `uniq` automatically fall back from `executeSync` to `await execute`.)
5. **Large-VFS Scaling (500 files, ~1 MiB virtual repo)**: Seeds 500 realistic `.js`, `.json`, and `.log` files (~2 KiB each across 10 directories `pkg00`..`pkg09`) ONCE into each persistent session (`bloodkit` Native N-API, `bloodkit` Native NDJSON, `bloodkit` Wasm Session, `@everruns/bashkit`, `@everruns/bashkit-wasm`, `just-bash`), then executes a 50-command realistic session mix (5 cycles of `echo`, `ls`, `find`, `grep -rn`, `wc -l`, `sed -i`, `diff -u`, `grep -rn`, arithmetic `echo`, `sed -i` revert). Asserts exit code `0` and matching outputs on every single command and reports read-only `echo` median (µs), overall read-only median (µs), single-file `sed -i` edit median (µs), and total 50-command time (ms).
6. **Peak Memory**: Standalone process Peak RSS via `/usr/bin/time -l` (macOS) or `/usr/bin/time -v` (Linux), Wasm linear memory bytes after the 100-command session loop, and fresh Node.js isolate Peak RSS (alongside an empty Node baseline) for all JS/Wasm/N-API runtimes.
