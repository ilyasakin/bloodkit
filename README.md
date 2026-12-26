# bloodkit

A sandboxed virtual Bash interpreter and in-memory virtual filesystem written in **pure Blood (`caps: []`)**, compiling from a single codebase to **both native binaries and zero-import WebAssembly (browser & Node)**.

Inspired by [`bashkit`](https://github.com/everruns/bashkit) and [`just-bash`](https://github.com/vercel-labs/just-bash) — built for AI coding-agent sandboxes, deterministic script execution, and interactive browser terminals with **compile-time proven zero host syscalls** in the core package.

## Architecture

| Package | Path | Capabilities | Purpose |
|---|---|---|---|
| `bloodkit` | `core/` | `caps: []` | Pure VFS + ChangeSet diff, lexer, parser, evaluator, GNU-parity builtins, JSON API |
| `bloodkit.cli` | `cli/` | `caps: [.Stdio, .Env]` | Native CLI (`bloodkit -c "..."`, `bloodkit --json-stdio`) |
| `bloodkit.wasm` | `wasm/` | `caps: []` | Zero-import WebAssembly cdylib (`@export("bloodkit_run_json")`) |
| Parity harness & fuzzer | `parity/` | Docker (oracle only) | 3-way differential testing & fuzzing: GNU Bash (Debian bookworm) vs Native vs Wasm |
| Browser playground | `web/` | Browser | Interactive Wasm playground with VFS explorer, ChangeSet diff viewer & examples |

## Quickstart

Requires [Blood](https://blood-lang.org) (`v0.0.23+`), Clang 16+, Node 20+, and `wasm-ld` (or `rust-lld` via `scripts/wasm-ld`).

```sh
# 1. Typecheck, test, and lint
blood check
blood test
blood lint

# 2. Build both Native (dist/bloodkit) and Wasm (dist/bloodkit.wasm)
./scripts/build.sh

# 3. Run the CLI
./dist/bloodkit -c 'echo hello > a.txt && cat a.txt'

# 4. Run GNU Bash differential parity tests (Native + Wasm, checks Native === Wasm)
node parity/run.mjs

# 5. Run a single suite, filter by substring, or emit a JSON report
node parity/run.mjs --suite core
node parity/run.mjs --suite text --filter jq
node parity/run.mjs --json-report /tmp/parity.json

# 6. Run the seeded random differential fuzzer against Docker GNU bookworm
node parity/fuzz.mjs --seed 42 --count 50

# 7. Regenerate golden oracle fixtures from real Debian bookworm GNU Bash (requires Docker)
node parity/run.mjs --update

# 8. Refresh the README parity table from the latest parity run
node parity/gen-readme-table.mjs
```

## GNU Bookworm Differential Parity

Every test case in `parity/cases/*.json` specifies initial VFS files, stdin, env, and a Bash script.
`parity/run.mjs` verifies 3-way parity across:

1. **GNU Bash + GNU coreutils** inside a `debian:bookworm-slim` container (`parity/docker/oracle.py`), cached in `parity/golden/gnu-bookworm.json` (or run directly via `--live`).
2. **`bloodkit` Native** (`dist/bloodkit --json-stdio`).
3. **`bloodkit` Wasm** (`dist/bloodkit.wasm` instantiated in Node with `{}` imports).

Each case asserts exact parity on `exit_code`, `stdout`, normalized VFS `changes`, stderr presence, and strict byte-for-byte `Native === Wasm` JSON equality.

<!-- PARITY_TABLE_START -->

| Suite | Coverage | GNU Bookworm Parity | Native == Wasm |
|---|---|---:|---:|
| `core` | Quoting, variables, lists, pipelines, redirects, core VFS & builtins | 25/25 (100.0%) | 25/25 (100.0%) |
| `shell` | Control flow (`if`/`for`/`while`/`until`/`case`), functions, subshells, `[[ ]]`, `read`, `set`, heredocs | 36/36 (100.0%) | 36/36 (100.0%) |
| `expansions` | Arithmetic `$((...))`, `$(...)`, parameter expansions, arrays, braces, globbing, ANSI-C quoting | 32/32 (100.0%) | 32/32 (100.0%) |
| `text` | `grep`, `sed`, `awk`, `jq`, `sort`, `uniq`, `cut`, `tr`, `rev`, `paste`, `nl`, `fold`, `comm`, `diff` | 49/49 (100.0%) | 49/49 (100.0%) |
| `vfs` | `find`, `xargs`, `tee`, `seq`, `basename`/`dirname`/`realpath`, `stat`, `ls`, `cat`, `head`/`tail`, `wc`, `base64`, `printf`, `expr`, `tac` | 22/22 (100.0%) | 22/22 (100.0%) |
| `agent-loops` | End-to-end AI coding-agent workflows (refactor, log analytics, JSON config, ETL, strict CI checks) | 15/15 (100.0%) | 15/15 (100.0%) |
| **Total** | **All 6 differential parity suites** | **179/179 (100.0%)** | **179/179 (100.0%)** |

_Oracle: Debian bookworm (`bloodkit-gnu-oracle:bookworm`) — Bash (5.2.15(1)-release), coreutils (9.1), grep (3.8), sed (4.9), gawk (5.2.1), jq-1.6, diffutils (3.8)._

<!-- PARITY_TABLE_END -->

## Seeded Differential Fuzzing

`parity/fuzz.mjs` generates deterministic, multi-family Bash scripts (arithmetic, parameter expansions, control flow, text pipelines, `awk`, `jq`, and VFS mutations) from a seeded PRNG (`--seed <N> --count <N>`) and checks 3-way differential parity against `bloodkit-gnu-oracle:bookworm`, Native `dist/bloodkit`, and Wasm `dist/bloodkit.wasm`.
