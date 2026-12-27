#!/usr/bin/env sh
set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

case "$(uname -s)" in
  Darwin) LIB_PATH="$ROOT/dist/libbloodkit.dylib" ;;
  *)      LIB_PATH="$ROOT/dist/libbloodkit.so" ;;
esac

if [ ! -f "$LIB_PATH" ] || [ ! -f "$ROOT/dist/bloodkit.h" ]; then
  echo "dist/libbloodkit or dist/bloodkit.h missing — running scripts/build-c.sh"
  "$ROOT/scripts/build-c.sh"
fi

# Locate Node's N-API headers (node_api.h) automatically — zero node-gyp required.
NODE_INC=""
if [ -n "${NODE_INCLUDE_DIR:-}" ] && [ -f "$NODE_INCLUDE_DIR/node_api.h" ]; then
  NODE_INC="$NODE_INCLUDE_DIR"
else
  NODE_BIN="$(command -v node || true)"
  if [ -n "$NODE_BIN" ]; then
    NODE_EXEC="$(node -p "process.execPath" 2>/dev/null || echo "$NODE_BIN")"
    NODE_PREFIX="$(cd "$(dirname "$NODE_EXEC")/.." && pwd)"
    for cand in \
      "$NODE_PREFIX/include/node" \
      "/opt/homebrew/include/node" \
      "/usr/local/include/node" \
      "/usr/include/node" \
      "/usr/include/nodejs/src"; do
      if [ -f "$cand/node_api.h" ]; then
        NODE_INC="$cand"
        break
      fi
    done
  fi
fi

if [ -z "$NODE_INC" ]; then
  echo "ERROR: could not find node_api.h. Set NODE_INCLUDE_DIR to the directory containing node_api.h." >&2
  exit 1
fi

OUT_PATH="$ROOT/dist/bloodkit_napi.node"
mkdir -p "$ROOT/dist"

echo "Building Node N-API addon -> dist/bloodkit_napi.node (headers: $NODE_INC)"
case "$(uname -s)" in
  Darwin)
    cc -O3 -std=c11 -Wall -Wextra -Werror -fPIC -shared \
      -undefined dynamic_lookup \
      -I"$NODE_INC" -I"$ROOT/dist" \
      "$ROOT/sdk/native/bloodkit_napi.c" \
      -L"$ROOT/dist" -lbloodkit \
      -Wl,-rpath,@loader_path \
      -Wl,-rpath,"$ROOT/dist" \
      -o "$OUT_PATH"
    ;;
  *)
    cc -O3 -std=c11 -Wall -Wextra -Werror -fPIC -shared \
      -I"$NODE_INC" -I"$ROOT/dist" \
      "$ROOT/sdk/native/bloodkit_napi.c" \
      -L"$ROOT/dist" -lbloodkit \
      -Wl,-rpath,'$ORIGIN' \
      -Wl,-rpath,"$ROOT/dist" \
      -o "$OUT_PATH"
    ;;
esac

ls -lh "$OUT_PATH"
