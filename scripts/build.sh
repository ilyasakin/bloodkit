#!/usr/bin/env sh
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.blood/bin:$PATH"

mkdir -p "$ROOT/dist"
cd "$ROOT"

echo "Building native binary -> dist/bloodkit"
blood build bloodkit.cli.main -o dist/bloodkit

echo "Building wasm module -> dist/bloodkit.wasm"
BLOOD_WASM_LD="$ROOT/scripts/wasm-ld" blood build bloodkit.wasm --target wasm32-unknown-unknown --emit cdylib -o dist/bloodkit.wasm

cp dist/bloodkit.wasm web/bloodkit.wasm
ls -lh dist/bloodkit dist/bloodkit.wasm
