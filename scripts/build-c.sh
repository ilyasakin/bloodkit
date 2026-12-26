#!/usr/bin/env sh
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.blood/bin:$PATH"

mkdir -p "$ROOT/dist"
cd "$ROOT"

case "$(uname -s)" in
  Darwin) LIB_OUT="dist/libbloodkit.dylib" ;;
  *)      LIB_OUT="dist/libbloodkit.so" ;;
esac

echo "Building C ABI shared library -> $LIB_OUT + dist/bloodkit.h"
blood build bloodkit.wasm --emit cdylib --emit-header dist/bloodkit.h -o "$LIB_OUT"

ls -lh "$LIB_OUT" dist/bloodkit.h
