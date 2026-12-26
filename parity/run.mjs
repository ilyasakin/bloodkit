#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
export const rootDir = resolve(__dirname, '..');
export const casesDir = join(__dirname, 'cases');
export const goldenPath = join(__dirname, 'golden', 'gnu-bookworm.json');
export const nativeBin = join(rootDir, 'dist', 'bloodkit');
export const wasmPath = join(rootDir, 'dist', 'bloodkit.wasm');
export const dockerDir = join(__dirname, 'docker');
export const dockerImage = 'bloodkit-gnu-oracle:bookworm';

function computeOracleHash() {
  const hash = createHash('sha256');
  for (const name of ['Dockerfile', 'oracle.py']) {
    const p = join(dockerDir, name);
    hash.update(name + '\n');
    hash.update(readFileSync(p));
  }
  return hash.digest('hex').slice(0, 16);
}

export function ensureOracleImage({ forceRebuild = false } = {}) {
  const expectedHash = computeOracleHash();
  if (!forceRebuild) {
    const inspect = spawnSync(
      'docker',
      ['image', 'inspect', '--format', '{{index .Config.Labels "bloodkit.oracle.hash"}}', dockerImage],
      { encoding: 'utf8' },
    );
    if (inspect.status === 0 && inspect.stdout.trim() === expectedHash) {
      return;
    }
  }
  console.log(`Building Docker oracle image ${dockerImage} (hash=${expectedHash})...`);
  execFileSync(
    'docker',
    ['build', '--label', `bloodkit.oracle.hash=${expectedHash}`, '-t', dockerImage, dockerDir],
    { stdio: 'inherit' },
  );
}

export function runDockerOracle(cases, { sharedFiles = {}, forceRebuild = false, batchSize = 0 } = {}) {
  ensureOracleImage({ forceRebuild });
  if (batchSize > 0 && cases.length > batchSize) {
    let oracle = 'gnu-bookworm';
    let versions = {};
    const results = [];
    for (let i = 0; i < cases.length; i += batchSize) {
      const chunk = cases.slice(i, i + batchSize);
      const batchRes = runDockerOracle(chunk, { sharedFiles, forceRebuild: false, batchSize: 0 });
      oracle = batchRes.oracle || oracle;
      versions = batchRes.versions || versions;
      results.push(...batchRes.results);
    }
    return { oracle, versions, results };
  }
  const payload = {
    files: sharedFiles,
    cases: cases.map((c) => ({
      name: c.name,
      suite: c.suite,
      category: c.category,
      script: c.script,
      stdin: c.stdin || '',
      env: c.env || {},
      files: c.files || {},
    })),
  };
  const out = execFileSync('docker', ['run', '--rm', '-i', dockerImage], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(out);
}

export function runDockerOracleAsync(cases, { sharedFiles = {} } = {}) {
  const payload = JSON.stringify({
    files: sharedFiles,
    cases: cases.map((c) => ({
      name: c.name,
      suite: c.suite,
      category: c.category,
      script: c.script,
      stdin: c.stdin || '',
      env: c.env || {},
      files: c.files || {},
    })),
  });
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('docker', ['run', '--rm', '-i', dockerImage], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      if (code !== 0) {
        const errText = Buffer.concat(stderrChunks).toString('utf8');
        rejectPromise(new Error(`docker oracle exited with code ${code}: ${errText}`));
        return;
      }
      try {
        resolvePromise(JSON.parse(Buffer.concat(stdoutChunks).toString('utf8')));
      } catch (err) {
        rejectPromise(new Error(`failed to parse docker oracle JSON: ${err.message}`));
      }
    });
    child.stdin.end(payload, 'utf8');
  });
}

export function loadSuites() {
  const entries = readdirSync(casesDir)
    .filter((f) => f.endsWith('.json'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const globalFiles = {};
  const rawSuites = [];

  for (const file of entries) {
    const fullPath = join(casesDir, file);
    const data = JSON.parse(readFileSync(fullPath, 'utf8'));
    if (file.startsWith('_') || !Array.isArray(data.cases)) {
      Object.assign(globalFiles, data.files || {});
      continue;
    }
    const suiteName = data.suite || basename(file, '.json');
    rawSuites.push({
      name: suiteName,
      file,
      files: data.files || {},
      cases: data.cases,
    });
  }

  const seenNames = new Set();
  const suites = [];
  const allCases = [];

  for (const s of rawSuites) {
    const suiteCases = [];
    for (const c of s.cases) {
      if (!c.name || typeof c.script !== 'string') {
        throw new Error(`Invalid case in ${s.file}: missing name or script`);
      }
      if (seenNames.has(c.name)) {
        throw new Error(`Duplicate case name "${c.name}" (in ${s.file})`);
      }
      seenNames.add(c.name);

      const mergedFiles = { ...globalFiles, ...s.files, ...(c.files || {}) };
      for (const [k, v] of Object.entries(mergedFiles)) {
        if (v === null) delete mergedFiles[k];
      }

      const normalized = {
        name: c.name,
        suite: s.name,
        category: c.category || s.name,
        script: c.script,
        stdin: c.stdin || '',
        env: c.env || {},
        files: mergedFiles,
      };
      suiteCases.push(normalized);
      allCases.push(normalized);
    }
    suites.push({ name: s.name, file: s.file, count: suiteCases.length, cases: suiteCases });
  }

  return { suites, cases: allCases, globalFiles };
}

export function makeRequest(c) {
  const files = Object.entries(c.files || {})
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, content]) => ({ path, content }));
  const env = Object.entries(c.env || {})
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => ({ key, value }));
  return {
    script: c.script,
    stdin: c.stdin || '',
    cwd: '/work',
    files,
    env,
  };
}

export function runNative(req) {
  const res = spawnSync(nativeBin, ['--json-stdio'], {
    input: JSON.stringify(req),
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 15000,
  });
  if (res.error) {
    throw new Error(`native runner error: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`native runner failed (status=${res.status}): ${res.stderr}`);
  }
  return JSON.parse(res.stdout);
}

export async function createWasmRunner() {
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

export function normalizeChanges(changes) {
  return [...(changes || [])]
    .map((c) => ({ path: c.path, deleted: Boolean(c.deleted), content: c.deleted ? '' : c.content }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function compareWithOracle(actual, expected) {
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
    diffs.push(
      `stderr presence: got ${gotHasErr} (${JSON.stringify(actual.stderr)}), want ${wantHasErr} (${JSON.stringify(expected.stderr)})`,
    );
  }
  return diffs;
}

function parseCliArgs(argv) {
  const opts = {
    update: false,
    live: false,
    noWasm: false,
    rebuildOracle: false,
    quiet: false,
    help: false,
    suites: [],
    filter: null,
    jsonReport: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--update') opts.update = true;
    else if (arg === '--live') opts.live = true;
    else if (arg === '--no-wasm') opts.noWasm = true;
    else if (arg === '--rebuild-oracle') opts.rebuildOracle = true;
    else if (arg === '--quiet' || arg === '-q') opts.quiet = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--suite') {
      const val = argv[++i];
      if (!val) throw new Error('--suite requires a value');
      opts.suites.push(...val.split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith('--suite=')) {
      opts.suites.push(...arg.slice('--suite='.length).split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg === '--filter') {
      const val = argv[++i];
      if (val === undefined) throw new Error('--filter requires a value');
      opts.filter = val;
    } else if (arg.startsWith('--filter=')) {
      opts.filter = arg.slice('--filter='.length);
    } else if (arg === '--json-report') {
      const val = argv[++i];
      if (!val) throw new Error('--json-report requires a path');
      opts.jsonReport = val;
    } else if (arg.startsWith('--json-report=')) {
      opts.jsonReport = arg.slice('--json-report='.length);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function printUsage() {
  console.log(`Usage: node parity/run.mjs [options]

Options:
  --update              Run Docker GNU bookworm oracle to regenerate parity/golden/gnu-bookworm.json
  --live                Compare directly against Docker GNU bookworm oracle instead of cached golden
  --no-wasm             Skip Wasm execution and Native===Wasm verification
  --suite <name>        Run only matching suite(s) (comma-separated or repeated)
  --filter <substr>     Run only cases matching substring (suite, category, or case name)
  --json-report <path>  Write structured JSON parity report to <path>
  --rebuild-oracle      Force rebuild of Docker image ${dockerImage}
  --quiet, -q           Suppress per-case failure details (print summary tables only)
  --help, -h            Show this help message`);
}

function formatPct(pass, total) {
  if (total === 0) return '  0.0%';
  return `${((pass / total) * 100).toFixed(1).padStart(5)}%`;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  const { suites, cases: allCases } = loadSuites();
  const knownSuiteNames = new Set(suites.map((s) => s.name));

  if (opts.update) {
    if (opts.suites.length > 0 || opts.filter) {
      console.error('Refusing partial --update with --suite or --filter; run without filters to keep golden complete.');
      process.exit(1);
    }
    const oracleData = runDockerOracle(allCases, { forceRebuild: opts.rebuildOracle });
    const timeouts = oracleData.results.filter((r) => (r.stderr || '').includes('[oracle timeout]'));
    if (timeouts.length > 0) {
      console.error(`Oracle timed out on ${timeouts.length} case(s):`);
      for (const t of timeouts) console.error(`  - ${t.name}`);
      process.exit(1);
    }
    mkdirSync(dirname(goldenPath), { recursive: true });
    writeFileSync(goldenPath, JSON.stringify(oracleData, null, 2) + '\n');
    console.log(`Updated ${goldenPath} with ${oracleData.results.length} GNU bookworm cases across ${suites.length} suites:`);
    for (const s of suites) {
      console.log(`  - ${s.name.padEnd(14)} ${s.count} cases (${s.file})`);
    }
    return;
  }

  for (const s of opts.suites) {
    if (!knownSuiteNames.has(s)) {
      console.error(`Unknown suite "${s}". Available suites: ${[...knownSuiteNames].join(', ')}`);
      process.exit(1);
    }
  }

  let selectedCases = allCases;
  if (opts.suites.length > 0) {
    const allowed = new Set(opts.suites);
    selectedCases = selectedCases.filter((c) => allowed.has(c.suite));
  }
  if (opts.filter) {
    const needle = opts.filter.toLowerCase();
    selectedCases = selectedCases.filter(
      (c) =>
        c.name.toLowerCase().includes(needle) ||
        c.suite.toLowerCase().includes(needle) ||
        c.category.toLowerCase().includes(needle),
    );
  }

  if (selectedCases.length === 0) {
    console.error('No parity cases matched the requested --suite / --filter.');
    process.exit(1);
  }

  if (!existsSync(nativeBin)) {
    console.error(`Missing ${nativeBin}; run ./scripts/build.sh first.`);
    process.exit(1);
  }
  if (!opts.noWasm && !existsSync(wasmPath)) {
    console.error(`Missing ${wasmPath}; run ./scripts/build.sh first.`);
    process.exit(1);
  }

  const golden = opts.live
    ? runDockerOracle(selectedCases, { forceRebuild: opts.rebuildOracle })
    : JSON.parse(readFileSync(goldenPath, 'utf8'));
  const expectedByName = new Map(golden.results.map((r) => [r.name, r]));
  const runWasm = opts.noWasm ? null : await createWasmRunner();

  let passed = 0;
  let failed = 0;
  let wasmChecked = 0;
  let wasmMatched = 0;
  const bySuite = new Map();
  const byCategory = new Map();
  const caseReports = [];

  for (const c of selectedCases) {
    const suiteStat = bySuite.get(c.suite) || { pass: 0, total: 0, wasmMatch: 0, wasmTotal: 0 };
    const catStat = byCategory.get(c.category) || { pass: 0, total: 0, wasmMatch: 0, wasmTotal: 0 };
    suiteStat.total++;
    catStat.total++;

    const expected = expectedByName.get(c.name);
    const diffs = [];
    let wasmEqual = null;

    if (!expected) {
      diffs.push('missing golden entry — run `node parity/run.mjs --update`');
    } else {
      const req = makeRequest(c);
      let nativeRes = null;
      try {
        nativeRes = runNative(req);
        diffs.push(...compareWithOracle(nativeRes, expected));
      } catch (err) {
        diffs.push(`native crash: ${err.message}`);
      }

      if (runWasm) {
        wasmChecked++;
        suiteStat.wasmTotal++;
        catStat.wasmTotal++;
        try {
          const wasmRes = runWasm(req);
          if (nativeRes && JSON.stringify(wasmRes) === JSON.stringify(nativeRes)) {
            wasmEqual = true;
            wasmMatched++;
            suiteStat.wasmMatch++;
            catStat.wasmMatch++;
          } else {
            wasmEqual = false;
            diffs.push(
              `native !== wasm:\n  native: ${JSON.stringify(nativeRes)}\n  wasm:   ${JSON.stringify(wasmRes)}`,
            );
          }
        } catch (err) {
          wasmEqual = false;
          diffs.push(`wasm crash: ${err.message}`);
        }
      }
    }

    const ok = diffs.length === 0;
    if (ok) {
      passed++;
      suiteStat.pass++;
      catStat.pass++;
    } else {
      failed++;
      if (!opts.quiet) {
        console.error(`FAIL [${c.suite}/${c.category}] ${c.name}\n  script: ${c.script}\n  ${diffs.join('\n  ')}`);
      }
    }

    bySuite.set(c.suite, suiteStat);
    byCategory.set(c.category, catStat);
    caseReports.push({
      name: c.name,
      suite: c.suite,
      category: c.category,
      passed: ok,
      wasmEqual,
      diffs,
    });
  }

  console.log('\n=== bloodkit GNU Bookworm Differential Parity ===');
  console.log('\nBy Suite:');
  console.log('  SUITE           GNU PARITY           NATIVE == WASM');
  console.log('  --------------  -------------------  -------------------');
  for (const [suiteName, st] of bySuite.entries()) {
    const gnuCol = `${String(st.pass).padStart(3)}/${String(st.total).padEnd(3)} (${formatPct(st.pass, st.total)})`;
    const wasmCol = opts.noWasm
      ? 'skipped'
      : `${String(st.wasmMatch).padStart(3)}/${String(st.wasmTotal).padEnd(3)} (${formatPct(st.wasmMatch, st.wasmTotal)})`;
    console.log(`  ${suiteName.padEnd(14)}  ${gnuCol.padEnd(19)}  ${wasmCol}`);
  }

  console.log('\nBy Category:');
  console.log('  CATEGORY        GNU PARITY           NATIVE == WASM');
  console.log('  --------------  -------------------  -------------------');
  for (const [catName, st] of [...byCategory.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const gnuCol = `${String(st.pass).padStart(3)}/${String(st.total).padEnd(3)} (${formatPct(st.pass, st.total)})`;
    const wasmCol = opts.noWasm
      ? 'skipped'
      : `${String(st.wasmMatch).padStart(3)}/${String(st.wasmTotal).padEnd(3)} (${formatPct(st.wasmMatch, st.wasmTotal)})`;
    console.log(`  ${catName.padEnd(14)}  ${gnuCol.padEnd(19)}  ${wasmCol}`);
  }

  console.log('\nSummary:');
  console.log(`  TOTAL           ${passed}/${selectedCases.length} passed (${formatPct(passed, selectedCases.length).trim()}, ${failed} failed)`);
  if (!opts.noWasm) {
    console.log(`  NATIVE == WASM  ${wasmMatched}/${wasmChecked} (${formatPct(wasmMatched, wasmChecked).trim()})`);
  }

  if (opts.jsonReport) {
    const report = {
      oracle: golden.oracle || 'gnu-bookworm',
      versions: golden.versions || {},
      mode: opts.live ? 'live' : 'golden',
      wasmChecked: !opts.noWasm,
      summary: {
        total: selectedCases.length,
        passed,
        failed,
        wasmMatched,
        wasmTotal: wasmChecked,
      },
      suites: [...bySuite.entries()].map(([name, st]) => ({
        name,
        passed: st.pass,
        total: st.total,
        wasmMatched: st.wasmMatch,
        wasmTotal: st.wasmTotal,
      })),
      categories: [...byCategory.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, st]) => ({
          name,
          passed: st.pass,
          total: st.total,
          wasmMatched: st.wasmMatch,
          wasmTotal: st.wasmTotal,
        })),
      cases: caseReports,
    };
    mkdirSync(dirname(resolve(opts.jsonReport)), { recursive: true });
    writeFileSync(opts.jsonReport, JSON.stringify(report, null, 2) + '\n');
    console.log(`Wrote JSON report -> ${opts.jsonReport}`);
  }

  const wasmMismatches = wasmChecked - wasmMatched;
  if (failed > 0 || wasmMismatches > 0) {
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
