#!/usr/bin/env sh
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

export PATH="$HOME/.blood/bin:$PATH"

WASM_OUT="$ROOT/web/bloodkit.wasm"
BLOOD_VERSION="${BLOOD_VERSION:-v0.0.23}"
BLOOD_RELEASE_BASE="https://github.com/anomalyco/blood/releases/download/${BLOOD_VERSION}"

verify_wasm() {
  if [ ! -s "$WASM_OUT" ]; then
    echo "bloodkit vercel-build: ERROR — $WASM_OUT is missing or empty" >&2
    exit 1
  fi
  if command -v node >/dev/null 2>&1; then
    node - "$WASM_OUT" <<'EOF'
const fs = require('node:fs');
const wasmPath = process.argv[2];
const bytes = fs.readFileSync(wasmPath);
const mod = new WebAssembly.Module(bytes);
const imports = WebAssembly.Module.imports(mod);
const exportsList = WebAssembly.Module.exports(mod);
if (imports.length !== 0) {
  console.error(`FAIL: ${wasmPath} has ${imports.length} host import(s):`, imports);
  process.exit(1);
}
const mb = (bytes.length / (1024 * 1024)).toFixed(2);
console.log(`bloodkit vercel-build: OK — ${wasmPath} (${mb} MiB, 0 host imports, ${exportsList.length} exports)`);
EOF
  else
    ls -lh "$WASM_OUT"
  fi
}

install_blood_linux_x86_64() {
  ver_num="${BLOOD_VERSION#v}"
  tarball="blood-${ver_num}-linux-x86_64.tar.gz"
  tmpdir="$(mktemp -d)"
  trap 'rm -rf "$tmpdir"' EXIT

  echo "bloodkit vercel-build: installing Blood ${BLOOD_VERSION} (${tarball})..."
  curl -fsSL --retry 3 --max-time 120 -o "$tmpdir/$tarball" "${BLOOD_RELEASE_BASE}/${tarball}"
  curl -fsSL --retry 3 --max-time 60 -o "$tmpdir/SHA256SUMS.txt" "${BLOOD_RELEASE_BASE}/SHA256SUMS.txt"

  expected_line="$(grep -F " ${tarball}" "$tmpdir/SHA256SUMS.txt" || grep -F "*${tarball}" "$tmpdir/SHA256SUMS.txt" || true)"
  if [ -z "$expected_line" ]; then
    echo "bloodkit vercel-build: ERROR — ${tarball} not found in SHA256SUMS.txt" >&2
    exit 1
  fi
  printf '%s\n' "$expected_line" > "$tmpdir/expected.sha256"
  (cd "$tmpdir" && sha256sum -c expected.sha256)

  toolchain_dir="$HOME/.blood/toolchains/${BLOOD_VERSION}"
  mkdir -p "$toolchain_dir" "$HOME/.blood/bin"
  tar -xzf "$tmpdir/$tarball" -C "$tmpdir"

  blood_bin="$(find "$tmpdir" -maxdepth 3 -type f -name blood | head -n 1 || true)"
  if [ -z "$blood_bin" ]; then
    echo "bloodkit vercel-build: ERROR — blood binary not found in ${tarball}" >&2
    exit 1
  fi
  src_dir="$(dirname "$blood_bin")"
  cp -R "$src_dir"/. "$toolchain_dir"/
  chmod +x "$toolchain_dir/blood"
  ln -sfn "toolchains/${BLOOD_VERSION}" "$HOME/.blood/default"
  ln -sfn "../default/blood" "$HOME/.blood/bin/blood"

  rm -rf "$tmpdir"
  trap - EXIT
}

# Fast zero-fail Vercel path: use staged release web/bloodkit.wasm unless BLOOD_FORCE_BUILD is set
if [ -z "${BLOOD_FORCE_BUILD:-}" ] && [ -s "$WASM_OUT" ]; then
  echo "bloodkit vercel-build: using staged web/bloodkit.wasm (set BLOOD_FORCE_BUILD=1 to rebuild)"
  verify_wasm
  exit 0
fi

# Fallback build path: ensure blood is available (installing v0.0.23 on Linux x86_64) and build release Wasm
if ! command -v blood >/dev/null 2>&1; then
  os_name="$(uname -s)"
  arch_name="$(uname -m)"
  if [ "$os_name" = "Linux" ] && [ "$arch_name" = "x86_64" ]; then
    install_blood_linux_x86_64
  else
    echo "bloodkit vercel-build: ERROR — 'blood' not found on PATH (${os_name}/${arch_name}) and web/bloodkit.wasm is missing." >&2
    echo "Install Blood ${BLOOD_VERSION} or stage web/bloodkit.wasm via ./scripts/build.sh --release --wasm-only." >&2
    exit 1
  fi
fi

echo "bloodkit vercel-build: building release Wasm via ./scripts/build.sh --release --wasm-only"
"$ROOT/scripts/build.sh" --release --wasm-only
verify_wasm
