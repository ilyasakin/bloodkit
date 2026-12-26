#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const casesPath = join(__dirname, 'cases', 'core.json');
const goldenPath = join(__dirname, 'golden', 'gnu-bookworm.json');
const nativeBin = join(rootDir, 'dist', 'bloodkit');
const wasmPath = join(rootDir, 'dist', 'bloodkit.wasm');
const dockerDir = join(__dirname, 'docker');
const dockerImage = 'bloodkit-gnu-oracle:bookworm';

const args = new Set(process.argv.slice(2));
const updateGolden = args.has('--update');
const liveOracle = args.has('--live');
const skipWasm = args.has('--no-wasm');

function loadCases() {
  return JSON.parse(readFileSync(casesPath, 'utf8'));
}

function ensureOracleImage() {
  const inspect = spawnSync('docker', ['image', 'inspect', dockerImage], { stdio: 'ignore' });
  if (inspect.status === 0) return;
  console.log(`Building Docker oracle image ${dockerImage}...`);
  execFileSync('docker', ['build', '-t', dockerImage, dockerDir], { stdio: 'inherit' });
}

function runDockerOracle(suite) {
  ensureOracleImage();
  const input = JSON.stringify({ files: suite.files, cases: suite.cases });
  const out = execFileSync('docker', ['run', '--rm', '-i', dockerImage], {
    input,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return JSON.parse(out);
}

function makeRequest(suite, c) {
  const merged = { ...(suite.files || {}), ...(c.files || {}) };
  const files = Object.entries(merged).map(([path, content]) => ({ path, content }));
  const env = Object.entries(c.env || {}).map(([key, value]) => ({ key, value }));
  return {
    script: c.script,
    stdin: c.stdin || '',
    cwd: '/work',
    files,
    env,
  };
}

function runNative(req) {
  const res = spawnSync(nativeBin, ['--json-stdio'], {
    input: JSON.stringify(req),
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`native runner failed (status=${res.status}): ${res.stderr}`);
  }
  return JSON.parse(res.stdout);
}

async function createWasmRunner() {
  const bytes = readFileSync(wasmPath);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const e = instance.exports;
  if (typeof e.__wasm_call_ctors === 'function') {
    e.__wasm_call_ctors();
  }
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  return function runWasm(req) {
    const reqBytes = enc.encode(JSON.stringify(req));
    const inPtr = e.blood_alloc(reqBytes.length, 16) >>> 0;
    let outCap = 256 * 1024;
    let outPtr = e.blood_alloc(outCap, 16) >>> 0;
    try {
      new Uint8Array(e.memory.buffer, inPtr, reqBytes.length).set(reqBytes);
      let n = Number(e.bloodkit_run_json(inPtr, reqBytes.length, outPtr, outCap));
      if (n < 0) {
        e.blood_free(outPtr, outCap);
        outCap = -n + 1024;
        outPtr = e.blood_alloc(outCap, 16) >>> 0;
        new Uint8Array(e.memory.buffer, inPtr, reqBytes.length).set(reqBytes);
        n = Number(e.bloodkit_run_json(inPtr, reqBytes.length, outPtr, outCap));
      }
      const raw = dec.decode(new Uint8Array(e.memory.buffer, outPtr, n));
      return JSON.parse(raw);
    } finally {
      e.blood_free(inPtr, reqBytes.length);
      e.blood_free(outPtr, outCap);
    }
  };
}

function normalizeChanges(changes) {
  return [...(changes || [])]
    .map((c) => ({ path: c.path, deleted: Boolean(c.deleted), content: c.deleted ? '' : c.content }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function compareWithOracle(actual, expected) {
  const diffs = [];
  if (actual.exit_code !== expected.exit_code) {
    diffs.push(`exit_code: got ${actual.exit_code}, want ${expected.exit_code}`);
  }
  if (actual.stdout !== expected.stdout) {
    diffs.push(`stdout:\n  got:  ${JSON.stringify(actual.stdout)}\n  want: ${JSON.stringify(expected.stdout)}`);
  }
  const gotChanges = normalizeChanges(actual.changes);
  const wantChanges = normalizeChanges(expected.changes);
  if (JSON.stringify(gotChanges) !== JSON.stringify(wantChanges)) {
    diffs.push(`changes:\n  got:  ${JSON.stringify(gotChanges)}\n  want: ${JSON.stringify(wantChanges)}`);
  }
  const gotHasErr = (actual.stderr || '').length > 0;
  const wantHasErr = (expected.stderr || '').length > 0;
  if (gotHasErr !== wantHasErr) {
    diffs.push(`stderr presence: got ${gotHasErr} (${JSON.stringify(actual.stderr)}), want ${wantHasErr} (${JSON.stringify(expected.stderr)})`);
  }
  return diffs;
}

async function main() {
  const suite = loadCases();

  if (updateGolden) {
    const oracleData = runDockerOracle(suite);
    mkdirSync(dirname(goldenPath), { recursive: true });
    writeFileSync(goldenPath, JSON.stringify(oracleData, null, 2) + '\n');
    console.log(`Updated ${goldenPath} with ${oracleData.results.length} GNU bookworm cases.`);
    return;
  }

  if (!existsSync(nativeBin)) {
    console.error(`Missing ${nativeBin}; run ./scripts/build.sh first.`);
    process.exit(1);
  }
  if (!skipWasm && !existsSync(wasmPath)) {
    console.error(`Missing ${wasmPath}; run ./scripts/build.sh first.`);
    process.exit(1);
  }

  const golden = liveOracle
    ? runDockerOracle(suite)
    : JSON.parse(readFileSync(goldenPath, 'utf8'));
  const expectedByName = new Map(golden.results.map((r) => [r.name, r]));
  const runWasm = skipWasm ? null : await createWasmRunner();

  let passed = 0;
  let failed = 0;
  let wasmMismatches = 0;
  const byCategory = new Map();

  for (const c of suite.cases) {
    const expected = expectedByName.get(c.name);
    if (!expected) {
      console.error(`FAIL [missing golden] ${c.name} — run with --update`);
      failed++;
      continue;
    }
    const req = makeRequest(suite, c);
    const nativeRes = runNative(req);
    const diffs = compareWithOracle(nativeRes, expected);

    if (runWasm) {
      const wasmRes = runWasm(req);
      if (JSON.stringify(wasmRes) !== JSON.stringify(nativeRes)) {
        wasmMismatches++;
        diffs.push(`native !== wasm:\n  native: ${JSON.stringify(nativeRes)}\n  wasm:   ${JSON.stringify(wasmRes)}`);
      }
    }

    const cat = c.category || 'general';
    const stat = byCategory.get(cat) || { pass: 0, total: 0 };
    stat.total++;
    if (diffs.length === 0) {
      passed++;
      stat.pass++;
    } else {
      failed++;
      console.error(`FAIL ${c.name}\n  script: ${c.script}\n  ${diffs.join('\n  ')}`);
    }
    byCategory.set(cat, stat);
  }

  console.log('\n=== bloodkit GNU Bookworm Differential Parity ===');
  for (const [cat, st] of byCategory.entries()) {
    console.log(`  ${cat.padEnd(12)} ${st.pass}/${st.total}`);
  }
  console.log(`  TOTAL        ${passed}/${suite.cases.length} passed (${failed} failed)`);
  if (!skipWasm) {
    console.log(`  NATIVE==WASM ${suite.cases.length - wasmMismatches}/${suite.cases.length}`);
  }
  if (failed > 0 || wasmMismatches > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
