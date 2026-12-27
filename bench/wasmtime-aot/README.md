# Wasmtime AOT (`.cwasm`) Benchmark & Embedding Guide

Because `dist/bloodkit.wasm` is a **0-import** WebAssembly module (no WASI, no JS glue, no host syscalls), it can be ahead-of-time (AOT) compiled once into native Cranelift machine code (`.cwasm`) and deserialized via `mmap` in microseconds by any Wasmtime embedder (Rust, C, Go, Python, .NET).

## 1. Build the `.cwasm` AOT Artifact

```sh
./scripts/build.sh --speed --aot
```

Under the hood, `scripts/build.sh --aot` invokes:

```sh
wasmtime compile -O opt-level=2 dist/bloodkit.wasm -o dist/bloodkit.cwasm
```

## 2. Run the Standalone Zero-Dependency CLI Probe

When the `wasmtime` CLI is installed (without requiring `libwasmtime` headers or external Rust crates), `probe.mjs` benchmarks:

1. **AOT Compilation Time**: `wasmtime compile -O opt-level=2` latency and `.cwasm` raw / gzip / brotli footprint.
2. **Cold AOT Load + Invoke**: `wasmtime run --allow-precompiled --invoke __wasm_call_ctors dist/bloodkit.cwasm` (process spawn + `mmap` + instantiate + execute).
3. **Cold JIT Baseline**: `wasmtime run --invoke __wasm_call_ctors dist/bloodkit.wasm` to show the exact JIT → AOT cold-start speedup.
4. **Standalone Peak RSS**: Measured via `/usr/bin/time`.

```sh
node bench/wasmtime-aot/probe.mjs
```

`bench/run.mjs` automatically invokes `runWasmtimeAotProbe()` whenever `wasmtime` is detected on `PATH`, and cleanly skips it if absent.

## 3. How In-Process Wasmtime Embedders Achieve Near-Native Throughput

The CLI probe spawns a fresh `wasmtime` OS process per invocation (`~20 ms` including process startup). In production server/agent sandboxes that embed Wasmtime in-process:

1. Precompile `dist/bloodkit.wasm` once at build/deploy time into `dist/bloodkit.cwasm` (`wasmtime compile -O opt-level=2`).
2. Load the module once at daemon startup via `Module::deserialize_file(&engine, "dist/bloodkit.cwasm")` (zero JIT compile time, zero V8 Liftoff tier-up delay).
3. Instantiate per-tenant sandboxes with an empty import list (`Instance::new(&mut store, &module, &[])` — strictly **0 host imports**).
4. Call `bloodkit_prewarm_mem` (when exported), `bloodkit_session_create32`, and `bloodkit_session_exec_raw32` / `bloodkit_session_exec_batch_raw32` directly against linear memory using Cranelift `-O opt-level=2` native code from the very first instruction.
