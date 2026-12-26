# bloodkit Benchmark Suite

Reproducible micro- and macro-benchmarks comparing **bloodkit Wasm** (zero-import WebAssembly), **bloodkit Native** (`--json-stdio`, `-c`, and persistent `--session-ndjson` when available), system **`bash`**, and optional **`bashkit`** (when installed in `PATH`).

## How to Run

```sh
# 1. Build size- and speed-optimized release binaries
./scripts/build.sh --release

# 2. Execute the benchmark suite and update bench/results.json
node bench/run.mjs
```

### Options

- `--cold-runs <N>`: Number of cold-start iterations per target (default: `20`)
- `--warm-runs <N>`: Number of warm single-command iterations per target (default: `100`)
- `--out <PATH>`: Output path for machine-readable JSON results (default: `bench/results.json`)

## Workload Breakdown

1. **Binary Footprint**: Raw, `gzip -9`, and `brotli` (`quality=11`) sizes of `dist/bloodkit`, `dist/bloodkit.wasm`, and (when built) `dist/libbloodkit.{dylib,so}`, plus strict `0` Wasm host-import verification.
2. **Cold Start**: Full spawn / `WebAssembly.Module` compile + instantiate + first `echo ok` execution.
3. **Warm Single-Command Latency**: Median and p95 latency across 100 executions of `x=41; echo $((x + 1))`.
4. **100-Command AI Agent Edit Loop**: 10 cycles of 10 realistic coding-agent commands (`find`, `grep -rn`, `jq`, `awk`, `sed -i`, `grep -E | awk | sort | uniq -c | sort -rn`, `wc -l`, `diff -u`, `jq > file`) over a multi-file workspace.
5. **Peak Memory**: Native & `bash` peak RSS via `/usr/bin/time -l` (macOS) or `/usr/bin/time -v` (Linux), plus Wasm linear memory bytes before and after the 100-command agent loop.
