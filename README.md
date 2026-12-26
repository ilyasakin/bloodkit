# bloodkit

A sandboxed virtual Bash interpreter and in-memory virtual filesystem written in **pure Blood (`caps: []`)**, compiling from a single codebase to **both native binaries and WebAssembly (browser & Node)**.

Inspired by [`bashkit`](https://github.com/everruns/bashkit) and [`just-bash`](https://github.com/vercel-labs/just-bash) — built for AI agent sandboxes, deterministic script execution, and interactive browser terminals with **compile-time proven zero host syscalls** in the core package.

## Architecture

| Package | Path | Capabilities | Purpose |
|---|---|---|---|
| `bloodkit` | `core/` | `caps: []` | Pure VFS + ChangeSet diff, lexer, parser, evaluator, builtins, JSON API |
| `bloodkit.cli` | `cli/` | `caps: [.Stdio, .Env]` | Native CLI (`bloodkit -c "..."`, `bloodkit --json-stdio`) |
| `bloodkit.wasm` | `wasm/` | `caps: []` | Zero-import WebAssembly cdylib (`@export("bloodkit_run_json")`) |
| Parity harness | `parity/` | Docker (update only) | 3-way differential testing: GNU Bash (Debian bookworm) vs Native vs Wasm |
| Browser demo | `web/` | Browser | Interactive Wasm terminal over in-memory VFS |

## Quickstart

Requires [Blood](https://blood-lang.org) (`v0.0.23+`), Clang 16+, Node 20+, and `wasm-ld` (or `rust-lld` via `scripts/wasm-ld`).

```sh
# 1. Typecheck, lint, and run unit tests
blood check
blood test
blood lint

# 2. Build both Native (dist/bloodkit) and Wasm (dist/bloodkit.wasm)
./scripts/build.sh

# 3. Run the CLI
./dist/bloodkit -c 'echo hello > a.txt && cat a.txt'

# 4. Run GNU Bash differential parity tests (Native + Wasm, checks native === wasm)
node parity/run.mjs

# 5. Regenerate golden oracle fixtures from real Debian bookworm GNU Bash (requires Docker)
node parity/run.mjs --update
```

## Differential Parity Strategy

Every test case in `parity/cases/*.json` specifies initial files, stdin, env, and a Bash script.
`parity/run.mjs` executes every case against:

1. **GNU Bash + GNU coreutils** inside a single `debian:bookworm-slim` container (`parity/docker/oracle.py`), cached in `parity/golden/gnu-bookworm.json`.
2. **`bloodkit` Native** (`dist/bloodkit --json-stdio`).
3. **`bloodkit` Wasm** (`dist/bloodkit.wasm` instantiated in Node with `{}` imports).

Each case verifies byte-for-byte parity on `exit_code`, `stdout`, VFS `changes`, stderr presence, and strict `native === wasm` equality.
