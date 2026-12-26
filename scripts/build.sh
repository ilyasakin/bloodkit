#!/usr/bin/env sh
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.blood/bin:$PATH"

MODE="dev"
EMIT_C=0
BUILD_NATIVE=1
BUILD_WASM=1

usage() {
  cat <<'EOF'
Usage: ./scripts/build.sh [options]

Options:
  --dev           Fast development build (default, backwards-compatible)
  --release       Size- & speed-optimized release build (--release --opt z --lto full)
  --emit-c        Also build C ABI shared library (dist/libbloodkit.{dylib,so}) + dist/bloodkit.h
  --wasm-only     Build only dist/bloodkit.wasm (and copy to web/bloodkit.wasm)
  --native-only   Build only dist/bloodkit
  -h, --help      Show this help message
EOF
}

for arg in "$@"; do
  case "$arg" in
    --release)
      MODE="release"
      ;;
    --dev)
      MODE="dev"
      ;;
    --emit-c)
      EMIT_C=1
      ;;
    --wasm-only)
      BUILD_NATIVE=0
      BUILD_WASM=1
      ;;
    --native-only)
      BUILD_NATIVE=1
      BUILD_WASM=0
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done

mkdir -p "$ROOT/dist"
cd "$ROOT"

OS_NAME="$(uname -s)"
case "$OS_NAME" in
  Darwin) C_LIB_PATH="dist/libbloodkit.dylib" ;;
  *)      C_LIB_PATH="dist/libbloodkit.so" ;;
esac

if [ "$MODE" = "release" ]; then
  echo "Mode: release (--release --opt z --lto full)"
else
  echo "Mode: dev (fast incremental)"
fi

if [ "$BUILD_NATIVE" -eq 1 ]; then
  echo "Building native binary -> dist/bloodkit"
  if [ "$MODE" = "release" ]; then
    blood build bloodkit.cli.main --release --opt z --lto full -o dist/bloodkit
  else
    blood build bloodkit.cli.main -o dist/bloodkit
  fi
fi

if [ "$BUILD_WASM" -eq 1 ]; then
  echo "Building wasm module -> dist/bloodkit.wasm"
  if [ "$MODE" = "release" ]; then
    BLOOD_WASM_LD="$ROOT/scripts/wasm-ld" blood build bloodkit.wasm \
      --target wasm32-unknown-unknown --emit cdylib --release --opt z --lto full \
      -o dist/bloodkit.wasm
  else
    BLOOD_WASM_LD="$ROOT/scripts/wasm-ld" blood build bloodkit.wasm \
      --target wasm32-unknown-unknown --emit cdylib \
      -o dist/bloodkit.wasm
  fi
  cp dist/bloodkit.wasm web/bloodkit.wasm
fi

if [ "$EMIT_C" -eq 1 ]; then
  if [ -x "$ROOT/scripts/build-c.sh" ] && [ "$MODE" = "dev" ]; then
    echo "Building C ABI via scripts/build-c.sh"
    "$ROOT/scripts/build-c.sh"
  else
    echo "Building C ABI shared library -> $C_LIB_PATH + dist/bloodkit.h"
    if [ "$MODE" = "release" ]; then
      blood build bloodkit.wasm --emit cdylib --emit-header dist/bloodkit.h \
        --release --opt z --lto full -o "$C_LIB_PATH"
    else
      blood build bloodkit.wasm --emit cdylib --emit-header dist/bloodkit.h \
        -o "$C_LIB_PATH"
    fi
  fi
fi

# Size telemetry table (raw / gzip -9 / brotli) + 0 Wasm host imports verification
if command -v node >/dev/null 2>&1; then
  node - "$MODE" "$BUILD_NATIVE" "$BUILD_WASM" "$EMIT_C" "$C_LIB_PATH" <<'EOF'
const fs = require('node:fs');
const zlib = require('node:zlib');

const [mode, buildNative, buildWasm, emitC, cLibPath] = process.argv.slice(2);
const targets = [];
if (buildNative === '1' && fs.existsSync('dist/bloodkit')) targets.push('dist/bloodkit');
if (buildWasm === '1' && fs.existsSync('dist/bloodkit.wasm')) targets.push('dist/bloodkit.wasm');
if (emitC === '1' && fs.existsSync(cLibPath)) targets.push(cLibPath);

const fmt = (bytes) => {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
};

console.log(`\n=== bloodkit Size Telemetry (${mode}) ===`);
console.log('  ARTIFACT                 RAW          GZIP (-9)    BROTLI (q11)');
console.log('  -----------------------  -----------  -----------  ------------');
for (const file of targets) {
  const buf = fs.readFileSync(file);
  const gz = zlib.gzipSync(buf, { level: 9 });
  const br = zlib.brotliCompressSync(buf, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
  });
  console.log(
    `  ${file.padEnd(23)}  ${fmt(buf.length).padStart(11)}  ${fmt(gz.length).padStart(11)}  ${fmt(br.length).padStart(12)}`
  );
}

if (buildWasm === '1' && fs.existsSync('dist/bloodkit.wasm')) {
  const bytes = fs.readFileSync('dist/bloodkit.wasm');
  const mod = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(mod);
  const exportsList = WebAssembly.Module.exports(mod);
  if (imports.length !== 0) {
    console.error(`\nERROR: dist/bloodkit.wasm has ${imports.length} host import(s):`, imports);
    process.exit(1);
  }
  console.log(
    `\n  Wasm Sandbox Check: PASS — 0 host imports verified (${exportsList.length} exports, copied to web/bloodkit.wasm)`
  );
}
EOF
else
  ls -lh dist/
fi
