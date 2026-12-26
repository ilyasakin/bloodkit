# Swarm Handoff — `bloodkit`

> Origin conversation: [Setup & Architecture](conversation://9423bd7b-0892-445e-b9a5-713c9d5ed4e3)
> Commit email requirement: `git config user.email` is already set to `ashnwor@gmail.com` in this repo — preserve it on all commits.

## Goal
Build **`bloodkit`**: a sandboxed virtual Bash interpreter + in-memory VFS written in **pure Blood (`caps: []`)**, inspired by `bashkit` / `just-bash`, compiling from a single codebase to **both Native (`dist/bloodkit`) and zero-import WebAssembly (`dist/bloodkit.wasm`)**, verified 1:1 against **GNU Bash + GNU coreutils (`debian:bookworm-slim`)**.

## Environment & Blood v0.0.23 Ground Truth
- Blood `0.0.23` is installed at `/Users/ilyasakin/.blood/bin/blood`.
- **Mandatory reading before writing Blood code:**
  - `/Users/ilyasakin/.blood/toolchains/v0.0.23/share/skill/SKILL.md`
  - `blood guide language`, `blood guide effects`, `blood guide std`, `blood guide testing`
- Key Blood v0.0.23 rules:
  - `self` is a reserved keyword — name method receivers `st: ShellState`, `v: Vfs`, `p: Parser`.
  - `let` is mutable (no `let mut`); params borrow unless `mut` / `move`; repeat `mut` / `move` at call sites.
  - No trailing `;`, no `/* */` comments, `$$` for literal `$` inside strings.
  - Core package `core/package.blood` MUST stay `caps: []` (compile-time proven zero host syscalls!).
  - Wasm linking uses `BLOOD_WASM_LD="$PWD/scripts/wasm-ld"` (wraps `rust-lld -flavor wasm` if `wasm-ld` is absent).

## Verification Gate (Run Before Every Land)
```sh
export PATH="$HOME/.blood/bin:$PATH"
blood check && blood test && blood lint
./scripts/build.sh
node parity/run.mjs          # Fast (<1s): checks Native vs GNU golden AND Native === Wasm
node parity/run.mjs --update # Regenerates parity/golden/gnu-bookworm.json via Docker
```

## Current Baseline (Commit `9274c5d`)
- `6/6` Blood unit tests pass, `20/20` GNU bookworm differential parity pass, `20/20` `NATIVE == WASM`.
- Clean module split:
  - `core/src/vfs.blood` — In-memory VFS + ChangeSet diff
  - `core/src/lexer.blood` — Shell tokenizer
  - `core/src/parser.blood` — AST + recursive-descent parser
  - `core/src/eval.blood` — Evaluator, env, pipelines, redirects, step limits
  - `core/src/builtins.blood` — Initial 20 builtins
  - `core/src/api.blood` — Public API + JSON codec
  - `parity/` — Docker `debian:bookworm-slim` GNU Bash oracle + 3-way runner
  - `web/` — Interactive browser Wasm terminal demo

## Suggested Swarm Workstreams (Clean File Boundaries)
1. **Shell Language & Expansions (`lexer.blood`, `parser.blood`, `eval.blood`):**
   - Control flow: `if/elif/else/fi`, `for x in ...; do ... done`, `while`/`until`, `case ... esac`, functions, subshells `( ... )`, `{ ...; }`, `[[ ... ]]`, arithmetic `$(( ... ))`, command substitution `$(...)`, heredocs `<<EOF`, globbing (`*`, `?`, `[...]`), arrays, parameter expansions (`${#x}`, `${x%pat}`, `${x#pat}`, `${x/a/b}`, `${x//a/b}`).
2. **Coreutils & Text Processing (`core/src/builtins/`):**
   - Split `builtins.blood` cleanly per family and implement GNU-parity applets: `grep` (`-r`, `-n`, `-i`, `-v`, `-l`, `-c`, `-E`, `-F`, `--include`), `sed` (`-n`, `-i`, `-E`, `s///g`, ranges, `d`, `p`), `sort` (`-r`, `-n`, `-u`, `-k`, `-t`), `uniq` (`-c`, `-d`, `-u`), `cut`, `tr`, `find` (`-name`, `-type`, `-maxdepth`, `-not`, `-path`, `-exec`), `xargs`, `tee`, `seq`, `basename`, `dirname`, `stat`, `rev`, `paste`, `diff`, `awk` (subset), `jq` (subset).
3. **Differential Parity & Fuzzing (`parity/`):**
   - Expand `parity/cases/` into modular suites (`shell.json`, `text.json`, `vfs.json`, `agent-loops.json`), add seeded random differential generator against `bloodkit-gnu-oracle:bookworm`, auto-generate README parity table, and eliminate all `blood lint` warnings.
4. **Browser Wasm Playground (`web/`):**
   - Upgrade `web/index.html` into a polished interactive playground with VFS file explorer sidebar, example agent scripts, ChangeSet diff viewer, and zero-server static deployment.

## Ready-to-Paste `/swarm` Prompt
> Read `HANDOFF.md` and `/Users/ilyasakin/.blood/toolchains/v0.0.23/share/skill/SKILL.md`. Coordinate a swarm to take `bloodkit` from v0.1 (20 GNU parity cases) to a comprehensive v0.5 pure-Blood (`caps: []`) Bash sandbox with 150+ passing GNU bookworm differential parity tests (100% Native == Wasm), zero `blood lint` warnings, and a polished browser Wasm playground. Keep `git config user.email` as `ashnwor@gmail.com`.
