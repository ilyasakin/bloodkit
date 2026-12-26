#!/usr/bin/env sh
set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

case "$(uname -s)" in
  Darwin) LIB_PATH="$ROOT/dist/libbloodkit.dylib" ;;
  *)      LIB_PATH="$ROOT/dist/libbloodkit.so" ;;
esac

if [ ! -f "$LIB_PATH" ] || [ ! -f "$ROOT/dist/bloodkit.h" ]; then
  "$ROOT/scripts/build-c.sh"
fi

TMP_BIN="$(mktemp "${TMPDIR:-/tmp}/bloodkit-c-smoke.XXXXXX")"
trap 'rm -f "$TMP_BIN"' EXIT

cc -Wall -Wextra -Werror -std=c11 \
  -I"$ROOT/dist" \
  "$ROOT/sdk/c/smoke.c" \
  -L"$ROOT/dist" -lbloodkit \
  -Wl,-rpath,"$ROOT/dist" \
  -o "$TMP_BIN"

"$TMP_BIN"
