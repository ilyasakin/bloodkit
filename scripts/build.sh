#!/usr/bin/env sh
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.blood/bin:$PATH"

MODE="dev"
USE_PGO=0
EMIT_C=0
BUILD_NATIVE=1
BUILD_WASM=1
BUILD_AOT=0
UPDATE_WEB=""

usage() {
  cat <<'EOF'
Usage: ./scripts/build.sh [options]

Options:
  --dev           Fast development build (default, backwards-compatible)
  --release       Size-optimized release build (--release --opt z --lto full; runs wasm-opt -Oz if on PATH; updates web/bloodkit.wasm)
  --speed         Speed-optimized build (--release --opt 3 --lto full; runs wasm-opt -O4 if on PATH; preserves web/bloodkit.wasm unless --update-web)
  --pgo           Profile-Guided Optimization for native & C ABI targets (implies --speed unless --release is set)
  --emit-c        Also build C ABI shared library (dist/libbloodkit.{dylib,so}) + dist/bloodkit.h
                  and N-API addon (dist/bloodkit_napi.node) if sdk/native/build.sh exists
  --aot           Also AOT-compile dist/bloodkit.wasm -> dist/bloodkit.cwasm via wasmtime compile -O opt-level=2 (if wasmtime is on PATH)
  --update-web    Copy dist/bloodkit.wasm to web/bloodkit.wasm (default on for --dev/--release, off for --speed)
  --wasm-only     Build only dist/bloodkit.wasm
  --native-only   Build only dist/bloodkit
  -h, --help      Show this help message
EOF
}

for arg in "$@"; do
  case "$arg" in
    --release)
      MODE="release"
      ;;
    --speed)
      MODE="speed"
      ;;
    --pgo)
      USE_PGO=1
      ;;
    --dev)
      MODE="dev"
      ;;
    --emit-c)
      EMIT_C=1
      ;;
    --aot)
      BUILD_AOT=1
      ;;
    --update-web)
      UPDATE_WEB=1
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

# --pgo implies --speed unless the caller explicitly asked for --release
if [ "$USE_PGO" -eq 1 ] && [ "$MODE" = "dev" ]; then
  MODE="speed"
fi

# Default web/bloodkit.wasm update behavior:
#   dev / release -> update web/bloodkit.wasm (100% backwards-compatible)
#   speed         -> preserve browser-optimized web/bloodkit.wasm unless --update-web is passed
if [ -z "$UPDATE_WEB" ]; then
  if [ "$MODE" = "speed" ]; then
    UPDATE_WEB=0
  else
    UPDATE_WEB=1
  fi
fi

mkdir -p "$ROOT/dist"
cd "$ROOT"

OS_NAME="$(uname -s)"
case "$OS_NAME" in
  Darwin) C_LIB_PATH="dist/libbloodkit.dylib" ;;
  *)      C_LIB_PATH="dist/libbloodkit.so" ;;
esac

OPT_LEVEL=""
case "$MODE" in
  release) OPT_LEVEL="z" ;;
  speed)   OPT_LEVEL="3" ;;
  dev)     OPT_LEVEL="" ;;
esac

find_llvm_profdata() {
  if command -v llvm-profdata >/dev/null 2>&1; then
    command -v llvm-profdata
    return 0
  fi
  if [ "$OS_NAME" = "Darwin" ] && command -v xcrun >/dev/null 2>&1; then
    p="$(xcrun -f llvm-profdata 2>/dev/null || true)"
    if [ -n "$p" ] && [ -x "$p" ]; then
      printf '%s\n' "$p"
      return 0
    fi
  fi
  for cand in llvm-profdata-20 llvm-profdata-19 llvm-profdata-18 llvm-profdata-17 llvm-profdata-16; do
    if command -v "$cand" >/dev/null 2>&1; then
      command -v "$cand"
      return 0
    fi
  done
  return 1
}

PGO_DIR=""
PGO_PROFDATA=""
PGO_ACTIVE=0

cleanup_pgo() {
  if [ -n "$PGO_DIR" ] && [ -d "$PGO_DIR" ]; then
    rm -rf "$PGO_DIR"
  fi
}
trap cleanup_pgo EXIT INT TERM

if [ "$USE_PGO" -eq 1 ] && [ "$BUILD_NATIVE" -eq 0 ] && [ "$EMIT_C" -eq 0 ]; then
  echo "Note: --pgo only applies to native/C ABI targets (Wasm targets do not support PGO); building Wasm with --opt $OPT_LEVEL --lto full."
  USE_PGO=0
fi

if [ "$USE_PGO" -eq 1 ]; then
  PROFDATA_BIN="$(find_llvm_profdata || true)"
  if [ -z "$PROFDATA_BIN" ]; then
    echo "Warning: llvm-profdata not found; falling back to --release --opt $OPT_LEVEL --lto full without PGO." >&2
  elif ! command -v node >/dev/null 2>&1; then
    echo "Warning: node not found for PGO training workload; falling back to --release --opt $OPT_LEVEL --lto full without PGO." >&2
  else
    PGO_DIR="$(mktemp -d "${TMPDIR:-/tmp}/bloodkit-pgo-XXXXXX")"
    echo "Mode: ${MODE}+pgo (--release --opt $OPT_LEVEL --lto full --pgo)"
    echo "PGO stage 1/3: Building instrumented native trainer -> dist/bloodkit"
    if blood build bloodkit.cli.main --release --opt "$OPT_LEVEL" --lto full --pgo "generate=$PGO_DIR" -o dist/bloodkit; then
      echo "PGO stage 2/3: Running training workload (GNU parity + persistent session agent loop)"
      if [ -f "$ROOT/parity/run.mjs" ]; then
        LLVM_PROFILE_FILE="$PGO_DIR/parity-%4m.profraw" node "$ROOT/parity/run.mjs" --no-wasm --quiet >/dev/null
      fi
      # Representative persistent-session agent loop + text/regex/VFS hot-path workload
      LLVM_PROFILE_FILE="$PGO_DIR/session-%4m.profraw" node - "$ROOT/dist/bloodkit" <<'EOF'
const { spawn } = require('node:child_process');
const bin = process.argv[2];

async function run() {
  const child = spawn(bin, ['--session-ndjson'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const pending = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line && pending.length > 0) pending.shift().resolve(JSON.parse(line));
    }
  });
  const send = (obj) => new Promise((res, rej) => {
    pending.push({ resolve: res, reject: rej });
    child.stdin.write(JSON.stringify(obj) + '\n');
  });

  const files = [];
  for (let d = 0; d < 5; d++) {
    for (let f = 0; f < 20; f++) {
      const lines = [];
      for (let l = 0; l < 24; l++) {
        const tag = (l === 10 && f === 0) ? 'TODO_PERF' : (l % 6 === 0 ? 'ERROR' : 'INFO');
        lines.push(`// pkg${d}/file${f}.js line ${l} ${tag} v0.5 latency=${(l + 1) * 1.5}`);
      }
      files.push({ path: `pkg${d}/file${f}.js`, content: lines.join('\n') + '\n' });
    }
  }
  files.push({
    path: 'config/app.json',
    content: JSON.stringify({
      name: 'pgo-train',
      version: '0.5.0',
      services: [
        { name: 'gateway', port: 8080, replicas: 3 },
        { name: 'sandbox', port: 9000, replicas: 6 },
        { name: 'metrics', port: 9100, replicas: 2 },
      ],
    }, null, 2) + '\n',
  });
  files.push({ path: 'pkg0/file0.orig', content: files[0].content });

  await send({ op: 'init', cwd: '/work', files, env: [] });
  const cmds = [
    'echo ok',
    'x=41; echo $((x + 1))',
    'ls pkg0',
    "find pkg0 -type f -name '*.js' | sort",
    "grep -rn 'TODO_PERF' pkg0 pkg1 pkg2 | sort",
    "grep -E 'ERROR' pkg0/file0.js | awk '{print $4}' | sort | uniq -c | sort -rn",
    'jq -r \'.services[] | "\\(.name):\\(.port)"\' config/app.json | sort',
    'wc -l pkg0/file0.js',
    "sed -i 's/v0\\.5/v1.0/g' pkg0/file0.js",
    'diff -u pkg0/file0.orig pkg0/file0.js || true',
    "sed -i 's/v1\\.0/v0.5/g' pkg0/file0.js",
  ];
  for (let cycle = 0; cycle < 6; cycle++) {
    for (const script of cmds) {
      const out = await send({ op: 'exec', script, stdin: '' });
      if (out.exit_code !== 0) {
        throw new Error(`PGO training command failed: ${script}: ${out.stderr}`);
      }
    }
  }
  await send({ op: 'close' });
  child.stdin.end();
  await new Promise((r) => child.once('exit', r));
}
run().catch((err) => { console.error(err); process.exit(1); });
EOF

      RAW_COUNT=0
      for f in "$PGO_DIR"/*.profraw; do
        if [ -f "$f" ]; then
          RAW_COUNT=$((RAW_COUNT + 1))
        fi
      done
      if [ "$RAW_COUNT" -gt 0 ]; then
        PGO_PROFDATA="$PGO_DIR/merged.profdata"
        "$PROFDATA_BIN" merge -output="$PGO_PROFDATA" "$PGO_DIR"/*.profraw
        PGO_ACTIVE=1
        echo "PGO stage 3/3: Merged $RAW_COUNT profile file(s) -> optimizing native targets"
      else
        echo "Warning: No .profraw files produced during PGO training; falling back to --opt $OPT_LEVEL --lto full." >&2
      fi
    else
      echo "Warning: blood build --pgo generate failed; falling back to --release --opt $OPT_LEVEL --lto full." >&2
    fi
  fi
fi

PROFILE_LABEL="$MODE"
if [ "$PGO_ACTIVE" -eq 1 ]; then
  PROFILE_LABEL="${MODE}+pgo"
fi

if [ "$PGO_ACTIVE" -eq 0 ]; then
  case "$MODE" in
    release) echo "Mode: release (--release --opt z --lto full)" ;;
    speed)   echo "Mode: speed (--release --opt 3 --lto full)" ;;
    dev)     echo "Mode: dev (fast incremental)" ;;
  esac
fi

if [ "$BUILD_NATIVE" -eq 1 ]; then
  echo "Building native binary -> dist/bloodkit"
  if [ "$MODE" = "dev" ]; then
    blood build bloodkit.cli.main -o dist/bloodkit
  elif [ "$PGO_ACTIVE" -eq 1 ]; then
    blood build bloodkit.cli.main --release --opt "$OPT_LEVEL" --lto full --pgo "use=$PGO_PROFDATA" -o dist/bloodkit
  else
    blood build bloodkit.cli.main --release --opt "$OPT_LEVEL" --lto full -o dist/bloodkit
  fi
fi

WASM_OPT_APPLIED="none"
if [ "$BUILD_WASM" -eq 1 ]; then
  echo "Building wasm module -> dist/bloodkit.wasm"
  if [ "$MODE" = "dev" ]; then
    BLOOD_WASM_LD="$ROOT/scripts/wasm-ld" blood build bloodkit.wasm \
      --target wasm32-unknown-unknown --emit cdylib \
      -o dist/bloodkit.wasm
  else
    # Note: Blood v0.0.23 does not support --pgo on wasm32-unknown-unknown
    BLOOD_WASM_LD="$ROOT/scripts/wasm-ld" blood build bloodkit.wasm \
      --target wasm32-unknown-unknown --emit cdylib --release --opt "$OPT_LEVEL" --lto full \
      -o dist/bloodkit.wasm
    WASM_OPT_LEVEL="-Oz"
    if [ "$MODE" = "speed" ]; then
      WASM_OPT_LEVEL="-O4"
    fi
    if command -v wasm-opt >/dev/null 2>&1; then
      echo "Optimizing dist/bloodkit.wasm with wasm-opt ($WASM_OPT_LEVEL)"
      wasm-opt "$WASM_OPT_LEVEL" \
        --enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int --enable-simd \
        dist/bloodkit.wasm -o dist/bloodkit.wasm.opt
      mv dist/bloodkit.wasm.opt dist/bloodkit.wasm
      WASM_OPT_APPLIED="$WASM_OPT_LEVEL"
      if command -v node >/dev/null 2>&1; then
        node -e '
          const fs = require("node:fs");
          const mod = new WebAssembly.Module(fs.readFileSync("dist/bloodkit.wasm"));
          const imports = WebAssembly.Module.imports(mod);
          if (imports.length !== 0) {
            console.error(`ERROR: post-wasm-opt dist/bloodkit.wasm has ${imports.length} host import(s):`, imports);
            process.exit(1);
          }
        '
      fi
    else
      echo "Note: wasm-opt (Binaryen) not found on PATH; skipping post-link Wasm optimization (install Binaryen for optional $WASM_OPT_LEVEL pass)."
    fi
  fi
  if [ "$UPDATE_WEB" -eq 1 ]; then
    cp dist/bloodkit.wasm web/bloodkit.wasm
  fi
fi

AOT_BUILT=0
if [ "$BUILD_AOT" -eq 1 ]; then
  if [ ! -f dist/bloodkit.wasm ]; then
    echo "Warning: dist/bloodkit.wasm not found; skipping --aot compilation." >&2
  elif command -v wasmtime >/dev/null 2>&1; then
    WT_VER="$(wasmtime --version 2>/dev/null | head -n 1 || echo wasmtime)"
    echo "Compiling Wasm AOT artifact -> dist/bloodkit.cwasm ($WT_VER, -O opt-level=2)"
    wasmtime compile -O opt-level=2 dist/bloodkit.wasm -o dist/bloodkit.cwasm
    AOT_BUILT=1
  else
    echo "Note: wasmtime not found on PATH; skipping --aot compilation to dist/bloodkit.cwasm."
  fi
fi

if [ "$EMIT_C" -eq 1 ]; then
  if [ -x "$ROOT/scripts/build-c.sh" ] && [ "$MODE" = "dev" ]; then
    echo "Building C ABI via scripts/build-c.sh"
    "$ROOT/scripts/build-c.sh"
  else
    echo "Building C ABI shared library -> $C_LIB_PATH + dist/bloodkit.h"
    if [ "$MODE" = "dev" ]; then
      blood build bloodkit.wasm --emit cdylib --emit-header dist/bloodkit.h \
        -o "$C_LIB_PATH"
    elif [ "$PGO_ACTIVE" -eq 1 ]; then
      blood build bloodkit.wasm --emit cdylib --emit-header dist/bloodkit.h \
        --release --opt "$OPT_LEVEL" --lto full --pgo "use=$PGO_PROFDATA" -o "$C_LIB_PATH"
    else
      blood build bloodkit.wasm --emit cdylib --emit-header dist/bloodkit.h \
        --release --opt "$OPT_LEVEL" --lto full -o "$C_LIB_PATH"
    fi
  fi

  if [ -f "$ROOT/sdk/native/build.sh" ]; then
    echo "Building Node N-API addon via sdk/native/build.sh -> dist/bloodkit_napi.node"
    sh "$ROOT/sdk/native/build.sh"
  fi
fi

# Size telemetry table (raw / gzip -9 / brotli) + 0 Wasm host imports verification
if command -v node >/dev/null 2>&1; then
  node - "$PROFILE_LABEL" "$BUILD_NATIVE" "$BUILD_WASM" "$EMIT_C" "$C_LIB_PATH" "$UPDATE_WEB" "$WASM_OPT_APPLIED" "$AOT_BUILT" <<'EOF'
const fs = require('node:fs');
const zlib = require('node:zlib');

const [mode, buildNative, buildWasm, emitC, cLibPath, updateWeb, wasmOptApplied, aotBuilt] = process.argv.slice(2);
const targets = [];
if (buildNative === '1' && fs.existsSync('dist/bloodkit')) targets.push('dist/bloodkit');
if (buildWasm === '1' && fs.existsSync('dist/bloodkit.wasm')) targets.push('dist/bloodkit.wasm');
if (aotBuilt === '1' && fs.existsSync('dist/bloodkit.cwasm')) targets.push('dist/bloodkit.cwasm');
if (emitC === '1' && fs.existsSync(cLibPath)) targets.push(cLibPath);
if (emitC === '1' && fs.existsSync('dist/bloodkit_napi.node')) targets.push('dist/bloodkit_napi.node');

const fmt = (bytes) => {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
};

console.log(`\n=== bloodkit Size Telemetry (${mode}) ===`);
console.log('  ARTIFACT                  RAW          GZIP (-9)    BROTLI (q11)');
console.log('  ------------------------  -----------  -----------  ------------');
for (const file of targets) {
  const buf = fs.readFileSync(file);
  const gz = zlib.gzipSync(buf, { level: 9 });
  const brQ = buf.length > 4 * 1024 * 1024 ? 9 : 11;
  const br = zlib.brotliCompressSync(buf, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: brQ },
  });
  console.log(
    `  ${file.padEnd(24)}  ${fmt(buf.length).padStart(11)}  ${fmt(gz.length).padStart(11)}  ${fmt(br.length).padStart(12)}`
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
  const hasBinary = exportsList.some((e) => e.name === 'bloodkit_session_exec_raw');
  const hasU32 = exportsList.some((e) => e.name === 'bloodkit_session_exec_raw32');
  const hasBatch = exportsList.some((e) => e.name === 'bloodkit_session_exec_batch_raw32' || e.name === 'bloodkit_session_exec_batch_raw');
  const abis = [hasBinary ? 'Binary' : null, hasU32 ? 'u32' : null, hasBatch ? 'Batch' : null].filter(Boolean);
  const abiNote = abis.length > 0 ? `, ABIs: ${abis.join('+')}` : '';
  const optNote = wasmOptApplied !== 'none' ? `, wasm-opt: ${wasmOptApplied}` : '';
  const webNote = updateWeb === '1'
    ? 'copied to web/bloodkit.wasm'
    : 'web/bloodkit.wasm preserved (pass --update-web to overwrite)';
  console.log(
    `\n  Wasm Sandbox Check: PASS — 0 host imports verified (${exportsList.length} exports${abiNote}${optNote}, ${webNote})`
  );
}
if (aotBuilt === '1' && fs.existsSync('dist/bloodkit.cwasm')) {
  const st = fs.statSync('dist/bloodkit.cwasm');
  console.log(`  Wasm AOT Artifact:  PASS — dist/bloodkit.cwasm (${fmt(st.size)}, wasmtime Cranelift -O opt-level=2)`);
}
EOF
else
  ls -lh dist/
fi
