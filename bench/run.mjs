#!/usr/bin/env node
/**
 * bloodkit reproducible benchmark suite.
 *
 * Measures:
 *   1. Cold start (bloodkit Native --json-stdio & -c, bloodkit Wasm instantiate+first run,
 *      system bash -c, and optional bashkit if installed in PATH)
 *   2. Warm single-command latency (median & p95 across 100 runs)
 *   3. 100-command AI agent edit loop (find, grep, sed -i, awk, jq, sort | uniq -c, diff -u)
 *   4. Peak RSS (macOS `/usr/bin/time -l` or Linux `/usr/bin/time -v` + Wasm linear memory)
 *   5. Binary footprint (raw, gzip -9, brotli q11 + verified 0 Wasm imports)
 *
 * Usage:
 *   node bench/run.mjs [--cold-runs 20] [--warm-runs 100] [--out bench/results.json]
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = resolve(__dirname, '..');
const nativeBin = join(rootDir, 'dist', 'bloodkit');
const wasmPath = join(rootDir, 'dist', 'bloodkit.wasm');
const defaultOutPath = join(__dirname, 'results.json');

function parseArgs(argv) {
  const opts = {
    coldRuns: 20,
    warmRuns: 100,
    outPath: defaultOutPath,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--cold-runs') opts.coldRuns = Math.max(3, Number(argv[++i]) || 20);
    else if (a.startsWith('--cold-runs=')) opts.coldRuns = Math.max(3, Number(a.split('=')[1]) || 20);
    else if (a === '--warm-runs') opts.warmRuns = Math.max(10, Number(argv[++i]) || 100);
    else if (a.startsWith('--warm-runs=')) opts.warmRuns = Math.max(10, Number(a.split('=')[1]) || 100);
    else if (a === '--out') opts.outPath = resolve(argv[++i]);
    else if (a.startsWith('--out=')) opts.outPath = resolve(a.split('=')[1]);
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  const pick = (p) => {
    const idx = Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1));
    return sorted[idx];
  };
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const median = n % 2 === 1 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  return {
    runs: n,
    minMs: Number(sorted[0].toFixed(3)),
    medianMs: Number(median.toFixed(3)),
    meanMs: Number((sum / n).toFixed(3)),
    p95Ms: Number(pick(95).toFixed(3)),
    maxMs: Number(sorted[n - 1].toFixed(3)),
  };
}

function fmtBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function fmtMs(ms) {
  if (ms < 1) return `${ms.toFixed(3)} ms`;
  if (ms < 10) return `${ms.toFixed(2)} ms`;
  return `${ms.toFixed(1)} ms`;
}

function detectCommand(cmd) {
  const res = spawnSync('which', [cmd], { encoding: 'utf8' });
  if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  return null;
}

function detectSystemInfo() {
  let cpuModel = os.cpus()?.[0]?.model || 'unknown';
  let osLabel = `${os.platform()} ${os.release()} (${os.arch()})`;
  if (os.platform() === 'darwin') {
    try {
      cpuModel = execFileSync('sysctl', ['-n', 'machdep.cpu.brand_string'], { encoding: 'utf8' }).trim();
    } catch {
      // keep default
    }
    try {
      const prod = execFileSync('sw_vers', ['-productName'], { encoding: 'utf8' }).trim();
      const ver = execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim();
      osLabel = `${prod} ${ver} (${os.arch()})`;
    } catch {
      // keep default
    }
  }
  const bashPath = detectCommand('bash') || '/bin/bash';
  let bashVersion = 'unknown';
  try {
    bashVersion = execFileSync(bashPath, ['--version'], { encoding: 'utf8' }).split('\n')[0].trim();
  } catch {
    // ignore
  }
  const bashkitPath = detectCommand('bashkit');
  let bloodVersion = 'unknown';
  try {
    const env = { ...process.env, PATH: `${os.homedir()}/.blood/bin:${process.env.PATH || ''}` };
    bloodVersion = execFileSync('blood', ['--version'], { encoding: 'utf8', env }).trim();
  } catch {
    // ignore
  }
  return {
    date: new Date().toISOString().slice(0, 10),
    timestamp: new Date().toISOString(),
    os: osLabel,
    platform: os.platform(),
    arch: os.arch(),
    cpu: cpuModel,
    cpuCores: os.cpus()?.length || 0,
    memoryGiB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
    nodeVersion: process.version,
    bloodVersion,
    bashPath,
    bashVersion,
    bashkitPath,
  };
}

function makeWasmInstance(wasmBytes) {
  const mod = new WebAssembly.Module(wasmBytes);
  const imports = WebAssembly.Module.imports(mod);
  const exportsList = WebAssembly.Module.exports(mod);
  const instance = new WebAssembly.Instance(mod, {});
  const e = instance.exports;
  if (typeof e.__wasm_call_ctors === 'function') {
    e.__wasm_call_ctors();
  }
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  const runJson = (reqObj) => {
    const reqBytes = enc.encode(JSON.stringify(reqObj));
    const inAllocLen = Math.max(1, reqBytes.length);
    const inPtr = e.blood_alloc(inAllocLen, 16) >>> 0;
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
      if (n < 0) throw new Error(`bloodkit_run_json failed: ${n}`);
      return JSON.parse(dec.decode(new Uint8Array(e.memory.buffer, outPtr, n)));
    } finally {
      e.blood_free(inPtr, inAllocLen);
      e.blood_free(outPtr, outCap);
    }
  };

  return {
    instance,
    imports,
    exportsList,
    runJson,
    linearMemoryBytes: () => e.memory.buffer.byteLength,
  };
}

function runNativeJsonStdio(reqObj) {
  const res = spawnSync(nativeBin, ['--json-stdio'], {
    input: JSON.stringify(reqObj),
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`native --json-stdio failed (${res.status}): ${res.stderr}`);
  }
  return JSON.parse(res.stdout);
}

function supportsSessionNdjson() {
  const probe = spawnSync(nativeBin, ['--session-ndjson'], {
    input: JSON.stringify({ op: 'close' }) + '\n',
    encoding: 'utf8',
    timeout: 3000,
  });
  if (probe.status !== 0) return false;
  try {
    const line = probe.stdout.trim().split('\n')[0];
    const parsed = JSON.parse(line);
    return parsed && parsed.ok === true;
  } catch {
    return false;
  }
}

async function createNdjsonSessionClient() {
  const child = spawn(nativeBin, ['--session-ndjson'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  const pending = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line && pending.length > 0) {
        pending.shift().resolve(JSON.parse(line));
      }
    }
  });
  child.on('error', (err) => {
    while (pending.length) pending.shift().reject(err);
  });

  const send = (obj) =>
    new Promise((resolveFn, rejectFn) => {
      pending.push({ resolve: resolveFn, reject: rejectFn });
      child.stdin.write(JSON.stringify(obj) + '\n');
    });

  const close = async () => {
    try {
      await send({ op: 'close' });
    } catch {
      // ignore
    }
    child.stdin.end();
    await new Promise((r) => child.once('exit', r));
  };

  return { send, close };
}

function measureBinaryFootprint() {
  const cLib = os.platform() === 'darwin' ? 'dist/libbloodkit.dylib' : 'dist/libbloodkit.so';
  const files = ['dist/bloodkit', 'dist/bloodkit.wasm'];
  if (existsSync(join(rootDir, cLib))) files.push(cLib);

  const artifacts = {};
  for (const rel of files) {
    const full = join(rootDir, rel);
    const buf = readFileSync(full);
    const gz = zlib.gzipSync(buf, { level: 9 });
    const br = zlib.brotliCompressSync(buf, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
    });
    artifacts[rel] = {
      rawBytes: buf.length,
      gzipBytes: gz.length,
      brotliBytes: br.length,
      rawHuman: fmtBytes(buf.length),
      gzipHuman: fmtBytes(gz.length),
      brotliHuman: fmtBytes(br.length),
    };
  }

  const wasmBytes = readFileSync(wasmPath);
  const mod = new WebAssembly.Module(wasmBytes);
  const imports = WebAssembly.Module.imports(mod);
  const exportsList = WebAssembly.Module.exports(mod);
  if (imports.length !== 0) {
    throw new Error(`Expected 0 Wasm host imports, found ${imports.length}`);
  }

  return {
    artifacts,
    wasmImports: imports.length,
    wasmExports: exportsList.length,
  };
}

function measureWasmFirstColdCompile(wasmPathStr) {
  // Spawn a fresh Node isolate to measure true uncached Wasm compile + instantiate + first run_json
  const script = `
    const fs = require('node:fs');
    const { performance } = require('node:perf_hooks');
    const bytes = fs.readFileSync(process.argv[1]);
    const t0 = performance.now();
    const mod = new WebAssembly.Module(bytes);
    const t1 = performance.now();
    const inst = new WebAssembly.Instance(mod, {});
    const e = inst.exports;
    if (typeof e.__wasm_call_ctors === 'function') e.__wasm_call_ctors();
    const req = Buffer.from('{"script":"echo ok","stdin":"","cwd":"/work","files":[],"env":[]}');
    const inPtr = e.blood_alloc(req.length, 16) >>> 0;
    const outPtr = e.blood_alloc(65536, 16) >>> 0;
    new Uint8Array(e.memory.buffer, inPtr, req.length).set(req);
    const n = Number(e.bloodkit_run_json(inPtr, req.length, outPtr, 65536));
    const t2 = performance.now();
    if (n <= 0) process.exit(2);
    console.log(JSON.stringify({ compileMs: t1 - t0, totalMs: t2 - t0 }));
  `;
  const res = spawnSync(process.execPath, ['-e', script, wasmPathStr], { encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`wasm cold-isolate probe failed: ${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

function measureColdStart(wasmBytes, sys, coldRuns) {
  const simpleReq = { script: 'echo ok', stdin: '', cwd: '/work', files: [], env: [] };
  const simplePayload = JSON.stringify(simpleReq);

  // Measure true uncached Wasm compile + instantiate + first run_json in fresh Node isolates (5 runs)
  const wasmColdIsolateSamples = [];
  for (let i = 0; i < Math.min(5, coldRuns); i++) {
    wasmColdIsolateSamples.push(measureWasmFirstColdCompile(wasmPath).totalMs);
  }

  // Prime OS page cache & compiled Wasm module once
  spawnSync(nativeBin, ['-c', 'echo ok'], { encoding: 'utf8' });
  spawnSync(sys.bashPath, ['-c', 'echo ok'], { encoding: 'utf8' });
  const compiledMod = new WebAssembly.Module(wasmBytes);
  makeWasmInstance(wasmBytes).runJson(simpleReq);

  const nativeJsonSamples = [];
  for (let i = 0; i < coldRuns; i++) {
    const t0 = performance.now();
    const res = spawnSync(nativeBin, ['--json-stdio'], { input: simplePayload, encoding: 'utf8' });
    const t1 = performance.now();
    if (res.status !== 0) throw new Error(`native --json-stdio failed: ${res.stderr}`);
    nativeJsonSamples.push(t1 - t0);
  }

  const nativeCliSamples = [];
  for (let i = 0; i < coldRuns; i++) {
    const t0 = performance.now();
    const res = spawnSync(nativeBin, ['-c', 'echo ok'], { encoding: 'utf8' });
    const t1 = performance.now();
    if (res.status !== 0) throw new Error(`native -c failed: ${res.stderr}`);
    nativeCliSamples.push(t1 - t0);
  }

  // Fresh isolated Wasm instance (new linear memory) from compiled WebAssembly.Module + first run_json
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const reqBytes = enc.encode(simplePayload);
  const wasmSamples = [];
  for (let i = 0; i < coldRuns; i++) {
    const t0 = performance.now();
    const inst = new WebAssembly.Instance(compiledMod, {});
    const e = inst.exports;
    if (typeof e.__wasm_call_ctors === 'function') e.__wasm_call_ctors();
    const inPtr = e.blood_alloc(reqBytes.length, 16) >>> 0;
    const outCap = 64 * 1024;
    const outPtr = e.blood_alloc(outCap, 16) >>> 0;
    new Uint8Array(e.memory.buffer, inPtr, reqBytes.length).set(reqBytes);
    const n = Number(e.bloodkit_run_json(inPtr, reqBytes.length, outPtr, outCap));
    const out = JSON.parse(dec.decode(new Uint8Array(e.memory.buffer, outPtr, n)));
    e.blood_free(inPtr, reqBytes.length);
    e.blood_free(outPtr, outCap);
    const t1 = performance.now();
    if (out.exit_code !== 0 || out.stdout !== 'ok\n') {
      throw new Error(`wasm fresh-instance failed: ${JSON.stringify(out)}`);
    }
    wasmSamples.push(t1 - t0);
  }

  const bashSamples = [];
  for (let i = 0; i < coldRuns; i++) {
    const t0 = performance.now();
    const res = spawnSync(sys.bashPath, ['-c', 'echo ok'], { encoding: 'utf8' });
    const t1 = performance.now();
    if (res.status !== 0) throw new Error(`bash -c failed: ${res.stderr}`);
    bashSamples.push(t1 - t0);
  }

  let bashkit = null;
  if (sys.bashkitPath) {
    const bkSamples = [];
    for (let i = 0; i < coldRuns; i++) {
      const t0 = performance.now();
      const res = spawnSync(sys.bashkitPath, ['-c', 'echo ok'], { encoding: 'utf8' });
      const t1 = performance.now();
      if (res.status === 0) bkSamples.push(t1 - t0);
    }
    if (bkSamples.length > 0) bashkit = stats(bkSamples);
  }

  return {
    bloodkitWasmColdCompileAndRun: stats(wasmColdIsolateSamples),
    bloodkitWasmInstantiateAndRun: stats(wasmSamples),
    bloodkitNativeJsonStdio: stats(nativeJsonSamples),
    bloodkitNativeCli: stats(nativeCliSamples),
    systemBashCli: stats(bashSamples),
    bashkitCli: bashkit,
  };
}

async function measureWarmLatency(wasmBytes, sys, warmRuns, hasNdjson) {
  const req = { script: 'x=41; echo $((x + 1))', stdin: '', cwd: '/work', files: [], env: [] };
  const payload = JSON.stringify(req);

  // 1. bloodkit Wasm warm in-process
  const wasm = makeWasmInstance(wasmBytes);
  for (let i = 0; i < 5; i++) wasm.runJson(req);
  const wasmSamples = [];
  for (let i = 0; i < warmRuns; i++) {
    const t0 = performance.now();
    const out = wasm.runJson(req);
    const t1 = performance.now();
    if (out.exit_code !== 0 || out.stdout !== '42\n') {
      throw new Error(`wasm warm run failed: ${JSON.stringify(out)}`);
    }
    wasmSamples.push(t1 - t0);
  }

  // 2. bloodkit Native --json-stdio (process-per-call)
  const nativeJsonSamples = [];
  for (let i = 0; i < warmRuns; i++) {
    const t0 = performance.now();
    const res = spawnSync(nativeBin, ['--json-stdio'], { input: payload, encoding: 'utf8' });
    const t1 = performance.now();
    if (res.status !== 0) throw new Error(`native warm failed: ${res.stderr}`);
    nativeJsonSamples.push(t1 - t0);
  }

  // 3. Optional bloodkit Native --session-ndjson (persistent process)
  let nativeNdjson = null;
  if (hasNdjson) {
    const client = await createNdjsonSessionClient();
    await client.send({ op: 'init', cwd: '/work', files: [], env: [] });
    for (let i = 0; i < 5; i++) {
      await client.send({ op: 'exec', script: req.script, stdin: '' });
    }
    const ndjsonSamples = [];
    for (let i = 0; i < warmRuns; i++) {
      const t0 = performance.now();
      const out = await client.send({ op: 'exec', script: req.script, stdin: '' });
      const t1 = performance.now();
      if (out.exit_code !== 0 || out.stdout !== '42\n') {
        throw new Error(`ndjson warm failed: ${JSON.stringify(out)}`);
      }
      ndjsonSamples.push(t1 - t0);
    }
    await client.close();
    nativeNdjson = stats(ndjsonSamples);
  }

  // 4. System bash -c
  const bashSamples = [];
  for (let i = 0; i < warmRuns; i++) {
    const t0 = performance.now();
    const res = spawnSync(sys.bashPath, ['-c', req.script], { encoding: 'utf8' });
    const t1 = performance.now();
    if (res.status !== 0) throw new Error(`bash warm failed: ${res.stderr}`);
    bashSamples.push(t1 - t0);
  }

  return {
    bloodkitWasmInProcess: stats(wasmSamples),
    bloodkitNativeSessionNdjson: nativeNdjson,
    bloodkitNativeJsonStdio: stats(nativeJsonSamples),
    systemBashCli: stats(bashSamples),
  };
}

function buildAgentWorkspace() {
  const appJs = [
    '// bloodkit service v0.5',
    'export const VERSION = "v0.5";',
    'export function route(req) {',
    '  // TODO: add rate limit header',
    '  if (req.path === "/health") return { status: 200, version: VERSION };',
    '  return { status: 404, error: "not_found" };',
    '}',
    '',
  ].join('\n');

  const utilJs = [
    'export function clamp(x, lo, hi) {',
    '  // TODO: validate NaN inputs',
    '  return Math.max(lo, Math.min(hi, x));',
    '}',
    'export function formatTag(name, ver) {',
    '  return `${name}@${ver}`;',
    '}',
    '',
  ].join('\n');

  const workerJs = [
    'import { clamp } from "./util.js";',
    'export function schedule(jobs) {',
    '  // TODO: support priority queues',
    '  return jobs.slice(0, clamp(jobs.length, 1, 64));',
    '}',
    '',
  ].join('\n');

  const configJson = JSON.stringify(
    {
      name: 'bloodkit-demo',
      version: '0.5.0',
      services: [
        { name: 'gateway', port: 8080, replicas: 3 },
        { name: 'sandbox', port: 9000, replicas: 6 },
        { name: 'metrics', port: 9100, replicas: 2 },
      ],
    },
    null,
    2
  ) + '\n';

  const metricsCsv = [
    'service,region,latency_ms,status',
    'gateway,us-east,12.4,ok',
    'sandbox,us-east,3.2,ok',
    'metrics,us-east,8.6,ok',
    'gateway,eu-west,14.1,ok',
    'sandbox,eu-west,3.7,ok',
    'metrics,eu-west,9.0,ok',
    '',
  ].join('\n');

  const appLog = [
    '2026-12-26T01:00:01Z INFO gateway started on :8080',
    '2026-12-26T01:00:02Z WARN sandbox step_limit approaching 80%',
    '2026-12-26T01:00:03Z ERROR gateway upstream timeout id=101',
    '2026-12-26T01:00:04Z INFO metrics scrape ok',
    '2026-12-26T01:00:05Z WARN sandbox read_only path blocked',
    '2026-12-26T01:00:06Z ERROR gateway upstream timeout id=102',
    '2026-12-26T01:00:07Z ERROR sandbox regex_steps exceeded',
    '2026-12-26T01:00:08Z WARN gateway slow response 412ms',
    '',
  ].join('\n');

  return {
    'src/app.js': appJs,
    'src/app.js.orig': appJs,
    'src/util.js': utilJs,
    'src/worker.js': workerJs,
    'config/app.json': configJson,
    'data/metrics.csv': metricsCsv,
    'logs/app.log': appLog,
    'README.md': '# Demo Workspace\nSandboxed service repository.\n',
  };
}

function buildAgentCommands(cycles = 10) {
  const singleCycle = [
    "find src -type f -name '*.js' | sort",
    "grep -rn 'TODO' src/ | sort",
    'jq -r \'.services[] | "\\(.name):\\(.port)"\' config/app.json | sort',
    "awk -F, 'NR>1 {sum+=$3; n++} END {printf \"%.2f\\n\", sum/n}' data/metrics.csv",
    "sed -i 's/v0\\.5/v1.0/g' src/app.js",
    "grep -E 'ERROR|WARN' logs/app.log | awk '{print $2}' | sort | uniq -c | sort -rn",
    'wc -l src/app.js',
    'diff -u src/app.js.orig src/app.js || true',
    'jq \'.version = "1.0.0"\' config/app.json > config/app.next.json',
    "sed -i 's/v1\\.0/v0.5/g' src/app.js",
  ];
  const cmds = [];
  for (let i = 0; i < cycles; i++) {
    cmds.push(...singleCycle);
  }
  return cmds;
}

function applyChangesToMap(filesMap, changes) {
  for (const ch of changes || []) {
    if (ch.deleted) filesMap.delete(ch.path);
    else filesMap.set(ch.path, ch.content);
  }
}

function filesMapToArray(filesMap) {
  return [...filesMap.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, content]) => ({ path, content }));
}

async function measureAgentLoop(wasmBytes, sys, hasNdjson) {
  const workspace = buildAgentWorkspace();
  const commands = buildAgentCommands(10); // 100 commands total

  // 1. bloodkit Wasm (100 commands, persistent in-memory VFS state)
  const wasm = makeWasmInstance(wasmBytes);
  const wasmLinearBefore = wasm.linearMemoryBytes();
  const wasmFiles = new Map(Object.entries(workspace));
  const tWasm0 = performance.now();
  for (const script of commands) {
    const out = wasm.runJson({
      script,
      stdin: '',
      cwd: '/work',
      files: filesMapToArray(wasmFiles),
      env: [],
    });
    if (out.exit_code !== 0) {
      throw new Error(`Wasm agent command failed: ${script}\n${out.stderr}`);
    }
    applyChangesToMap(wasmFiles, out.changes);
  }
  const wasmTotalMs = performance.now() - tWasm0;
  const wasmLinearAfter = wasm.linearMemoryBytes();

  // 2. bloodkit Native --json-stdio (100 commands, process-per-command)
  const nativeFiles = new Map(Object.entries(workspace));
  const tNat0 = performance.now();
  for (const script of commands) {
    const out = runNativeJsonStdio({
      script,
      stdin: '',
      cwd: '/work',
      files: filesMapToArray(nativeFiles),
      env: [],
    });
    if (out.exit_code !== 0) {
      throw new Error(`Native agent command failed: ${script}\n${out.stderr}`);
    }
    applyChangesToMap(nativeFiles, out.changes);
  }
  const nativeJsonTotalMs = performance.now() - tNat0;

  // 3. Optional bloodkit Native --session-ndjson (100 commands, single persistent process)
  let nativeNdjson = null;
  if (hasNdjson) {
    const client = await createNdjsonSessionClient();
    await client.send({
      op: 'init',
      cwd: '/work',
      files: filesMapToArray(new Map(Object.entries(workspace))),
      env: [],
    });
    const tNd0 = performance.now();
    for (const script of commands) {
      const out = await client.send({ op: 'exec', script, stdin: '' });
      if (out.exit_code !== 0) {
        throw new Error(`Native NDJSON agent command failed: ${script}\n${out.stderr}`);
      }
    }
    const ndMs = performance.now() - tNd0;
    await client.close();
    nativeNdjson = {
      commands: commands.length,
      totalMs: Number(ndMs.toFixed(2)),
      opsPerSec: Number((commands.length / (ndMs / 1000)).toFixed(1)),
    };
  }

  // 4. System bash (100 commands on a real temp directory; handle BSD vs GNU sed -i)
  const tmpDir = mkdtempSync(join(os.tmpdir(), 'bloodkit-bench-'));
  let bashTotalMs = 0;
  try {
    for (const [rel, content] of Object.entries(workspace)) {
      const full = join(tmpDir, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    const isDarwin = os.platform() === 'darwin';
    const hasJq = Boolean(detectCommand('jq'));
    const bashCommands = commands.map((cmd) => {
      let c = cmd;
      // macOS BSD sed requires -i '' while GNU sed uses -i
      if (isDarwin && c.startsWith("sed -i '")) {
        c = c.replace("sed -i '", "sed -i '' '");
      }
      if (!hasJq && c.startsWith('jq ')) {
        c = 'cat config/app.json >/dev/null';
      }
      return c;
    });

    const tBash0 = performance.now();
    for (const script of bashCommands) {
      const res = spawnSync(sys.bashPath, ['-c', script], {
        cwd: tmpDir,
        encoding: 'utf8',
      });
      if (res.status !== 0) {
        throw new Error(`System bash agent command failed: ${script}\n${res.stderr}`);
      }
    }
    bashTotalMs = performance.now() - tBash0;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  return {
    commandsCount: commands.length,
    bloodkitWasm: {
      commands: commands.length,
      totalMs: Number(wasmTotalMs.toFixed(2)),
      opsPerSec: Number((commands.length / (wasmTotalMs / 1000)).toFixed(1)),
      wasmLinearMemoryBeforeBytes: wasmLinearBefore,
      wasmLinearMemoryAfterBytes: wasmLinearAfter,
    },
    bloodkitNativeSessionNdjson: nativeNdjson,
    bloodkitNativeJsonStdio: {
      commands: commands.length,
      totalMs: Number(nativeJsonTotalMs.toFixed(2)),
      opsPerSec: Number((commands.length / (nativeJsonTotalMs / 1000)).toFixed(1)),
    },
    systemBash: {
      commands: commands.length,
      totalMs: Number(bashTotalMs.toFixed(2)),
      opsPerSec: Number((commands.length / (bashTotalMs / 1000)).toFixed(1)),
    },
  };
}

function measurePeakRssForCommand(cmd, args, input = undefined) {
  const isDarwin = os.platform() === 'darwin';
  const timeFlag = isDarwin ? '-l' : '-v';
  const res = spawnSync('/usr/bin/time', [timeFlag, cmd, ...args], {
    input,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`/usr/bin/time failed for ${cmd}: ${res.stderr}`);
  }
  const stderr = res.stderr || '';
  if (isDarwin) {
    // macOS `/usr/bin/time -l` prints: "  12345678  maximum resident set size" (bytes)
    const m = stderr.match(/(\d+)\s+maximum resident set size/i);
    if (!m) return null;
    const bytes = Number(m[1]);
    return { bytes, mib: Number((bytes / (1024 * 1024)).toFixed(2)) };
  }
  // Linux `/usr/bin/time -v` prints: "Maximum resident set size (kbytes): 12345"
  const m = stderr.match(/Maximum resident set size \(kbytes\):\s*(\d+)/i);
  if (!m) return null;
  const bytes = Number(m[1]) * 1024;
  return { bytes, mib: Number((bytes / (1024 * 1024)).toFixed(2)) };
}

function measureMemory(wasmBytes, sys, agentLoop) {
  const sampleReq = JSON.stringify({
    script: "grep -rn 'TODO' src/ | sort",
    stdin: '',
    cwd: '/work',
    files: filesMapToArray(new Map(Object.entries(buildAgentWorkspace()))),
    env: [],
  });

  const nativeJsonRss = measurePeakRssForCommand(nativeBin, ['--json-stdio'], sampleReq);
  const nativeCliRss = measurePeakRssForCommand(nativeBin, ['-c', 'seq 1 500 | awk "{s+=\\$1} END {print s}"']);
  const bashCliRss = measurePeakRssForCommand(sys.bashPath, ['-c', 'seq 1 500 | awk "{s+=\\$1} END {print s}"']);

  // Measure fresh Wasm linear memory + Node heap footprint
  const heapBefore = process.memoryUsage();
  const freshWasm = makeWasmInstance(wasmBytes);
  const linearInitBytes = freshWasm.linearMemoryBytes();
  freshWasm.runJson(JSON.parse(sampleReq));
  const linearAfterOneBytes = freshWasm.linearMemoryBytes();
  const heapAfter = process.memoryUsage();

  return {
    bloodkitNativeJsonStdioPeakRss: nativeJsonRss,
    bloodkitNativeCliPeakRss: nativeCliRss,
    systemBashCliPeakRss: bashCliRss,
    bloodkitWasm: {
      linearMemoryInitialBytes: linearInitBytes,
      linearMemoryAfterCommandBytes: linearAfterOneBytes,
      linearMemoryAfter100CmdLoopBytes: agentLoop.bloodkitWasm.wasmLinearMemoryAfterBytes,
      linearMemoryAfter100CmdLoopMiB: Number(
        (agentLoop.bloodkitWasm.wasmLinearMemoryAfterBytes / (1024 * 1024)).toFixed(2)
      ),
      nodeHeapUsedDeltaKiB: Number(((heapAfter.heapUsed - heapBefore.heapUsed) / 1024).toFixed(1)),
      nodeProcessRssMiB: Number((heapAfter.rss / (1024 * 1024)).toFixed(2)),
    },
  };
}

function renderMarkdown(results) {
  const { system, footprint, coldStart, warmLatency, agentLoop, memory } = results;
  const lines = [];
  lines.push('### bloodkit Benchmark Results');
  lines.push('');
  lines.push(
    `_Measured on ${system.date} · ${system.cpu} (${system.cpuCores} cores, ${system.memoryGiB} GiB RAM) · ${system.os} · Node ${system.nodeVersion} · ${system.bloodVersion}_`
  );
  lines.push('');

  lines.push('#### 1. Binary Footprint (Release `--opt z --lto full`)');
  lines.push('');
  lines.push('| Artifact | Raw | Gzip (-9) | Brotli (q11) | Host Imports |');
  lines.push('|---|---:|---:|---:|---:|');
  for (const [name, info] of Object.entries(footprint.artifacts)) {
    const imp = name.endsWith('.wasm') ? `**${footprint.wasmImports}** (${footprint.wasmExports} exports)` : '—';
    lines.push(`| \`${name}\` | ${info.rawHuman} | ${info.gzipHuman} | ${info.brotliHuman} | ${imp} |`);
  }
  lines.push('');

  lines.push('#### 2. Cold Start & Warm Single-Command Latency');
  lines.push('');
  lines.push('| Runtime | Cold Start Median | Cold Start p95 | Warm Median (100 runs) | Warm p95 |');
  lines.push('|---|---:|---:|---:|---:|');
  lines.push(
    `| **bloodkit Wasm** (fresh sandbox instance) | **${fmtMs(coldStart.bloodkitWasmInstantiateAndRun.medianMs)}** | **${fmtMs(coldStart.bloodkitWasmInstantiateAndRun.p95Ms)}** | **${fmtMs(warmLatency.bloodkitWasmInProcess.medianMs)}** | **${fmtMs(warmLatency.bloodkitWasmInProcess.p95Ms)}** |`
  );
  lines.push(
    `| **bloodkit Wasm** (uncached compile + 1st run) | ${fmtMs(coldStart.bloodkitWasmColdCompileAndRun.medianMs)} | ${fmtMs(coldStart.bloodkitWasmColdCompileAndRun.p95Ms)} | — | — |`
  );
  if (warmLatency.bloodkitNativeSessionNdjson) {
    lines.push(
      `| **bloodkit Native** (\`--session-ndjson\`) | ${fmtMs(coldStart.bloodkitNativeJsonStdio.medianMs)} | ${fmtMs(coldStart.bloodkitNativeJsonStdio.p95Ms)} | **${fmtMs(warmLatency.bloodkitNativeSessionNdjson.medianMs)}** | **${fmtMs(warmLatency.bloodkitNativeSessionNdjson.p95Ms)}** |`
    );
  }
  lines.push(
    `| **bloodkit Native** (\`--json-stdio\`) | ${fmtMs(coldStart.bloodkitNativeJsonStdio.medianMs)} | ${fmtMs(coldStart.bloodkitNativeJsonStdio.p95Ms)} | ${fmtMs(warmLatency.bloodkitNativeJsonStdio.medianMs)} | ${fmtMs(warmLatency.bloodkitNativeJsonStdio.p95Ms)} |`
  );
  lines.push(
    `| **bloodkit Native** (\`-c\`) | ${fmtMs(coldStart.bloodkitNativeCli.medianMs)} | ${fmtMs(coldStart.bloodkitNativeCli.p95Ms)} | — | — |`
  );
  lines.push(
    `| System \`bash -c\` | ${fmtMs(coldStart.systemBashCli.medianMs)} | ${fmtMs(coldStart.systemBashCli.p95Ms)} | ${fmtMs(warmLatency.systemBashCli.medianMs)} | ${fmtMs(warmLatency.systemBashCli.p95Ms)} |`
  );
  if (coldStart.bashkitCli) {
    lines.push(
      `| \`bashkit -c\` | ${fmtMs(coldStart.bashkitCli.medianMs)} | ${fmtMs(coldStart.bashkitCli.p95Ms)} | — | — |`
    );
  }
  lines.push('');

  lines.push('#### 3. 100-Command AI Agent Edit Loop (`find`, `grep`, `sed -i`, `awk`, `jq`, `sort|uniq`, `diff -u`)');
  lines.push('');
  lines.push('| Runtime | Total (100 cmds) | Throughput | Speedup vs System `bash` |');
  lines.push('|---|---:|---:|---:|');
  const bashMs = agentLoop.systemBash.totalMs;
  const ratio = (ms) => `${(bashMs / ms).toFixed(2)}×`;
  lines.push(
    `| **bloodkit Wasm** (in-memory VFS) | **${fmtMs(agentLoop.bloodkitWasm.totalMs)}** | **${agentLoop.bloodkitWasm.opsPerSec} ops/s** | **${ratio(agentLoop.bloodkitWasm.totalMs)}** |`
  );
  if (agentLoop.bloodkitNativeSessionNdjson) {
    lines.push(
      `| **bloodkit Native** (\`--session-ndjson\`) | **${fmtMs(agentLoop.bloodkitNativeSessionNdjson.totalMs)}** | **${agentLoop.bloodkitNativeSessionNdjson.opsPerSec} ops/s** | **${ratio(agentLoop.bloodkitNativeSessionNdjson.totalMs)}** |`
    );
  }
  lines.push(
    `| **bloodkit Native** (\`--json-stdio\`, process/cmd) | ${fmtMs(agentLoop.bloodkitNativeJsonStdio.totalMs)} | ${agentLoop.bloodkitNativeJsonStdio.opsPerSec} ops/s | ${ratio(agentLoop.bloodkitNativeJsonStdio.totalMs)} |`
  );
  lines.push(
    `| System \`bash\` (disk temp workspace) | ${fmtMs(agentLoop.systemBash.totalMs)} | ${agentLoop.systemBash.opsPerSec} ops/s | 1.00× |`
  );
  lines.push('');

  lines.push('#### 4. Peak Memory Footprint');
  lines.push('');
  lines.push('| Target | Metric | Value |');
  lines.push('|---|---|---:|');
  if (memory.bloodkitNativeJsonStdioPeakRss) {
    lines.push(`| **bloodkit Native** (\`--json-stdio\`) | Peak RSS | ${memory.bloodkitNativeJsonStdioPeakRss.mib} MiB |`);
  }
  if (memory.bloodkitNativeCliPeakRss) {
    lines.push(`| **bloodkit Native** (\`-c\`) | Peak RSS | ${memory.bloodkitNativeCliPeakRss.mib} MiB |`);
  }
  lines.push(
    `| **bloodkit Wasm** (after 100-cmd loop) | Wasm Linear Memory | ${memory.bloodkitWasm.linearMemoryAfter100CmdLoopMiB} MiB (${memory.bloodkitWasm.linearMemoryAfter100CmdLoopBytes.toLocaleString('en-US')} B) |`
  );
  if (memory.systemBashCliPeakRss) {
    lines.push(`| System \`bash -c\` | Peak RSS | ${memory.systemBashCliPeakRss.mib} MiB |`);
  }
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node bench/run.mjs [--cold-runs 20] [--warm-runs 100] [--out bench/results.json]');
    return;
  }

  if (!existsSync(nativeBin) || !existsSync(wasmPath)) {
    console.error('Missing dist/bloodkit or dist/bloodkit.wasm. Run `./scripts/build.sh --release` first.');
    process.exit(1);
  }

  const sys = detectSystemInfo();
  const wasmBytes = readFileSync(wasmPath);
  const hasNdjson = supportsSessionNdjson();

  const footprint = measureBinaryFootprint();
  const coldStart = measureColdStart(wasmBytes, sys, opts.coldRuns);
  const warmLatency = await measureWarmLatency(wasmBytes, sys, opts.warmRuns, hasNdjson);
  const agentLoop = await measureAgentLoop(wasmBytes, sys, hasNdjson);
  const memory = measureMemory(wasmBytes, sys, agentLoop);

  const results = {
    schemaVersion: 1,
    system: sys,
    config: {
      coldRuns: opts.coldRuns,
      warmRuns: opts.warmRuns,
      ndjsonSessionDetected: hasNdjson,
    },
    footprint,
    coldStart,
    warmLatency,
    agentLoop,
    memory,
  };

  mkdirSync(dirname(opts.outPath), { recursive: true });
  writeFileSync(opts.outPath, JSON.stringify(results, null, 2) + '\n');

  const md = renderMarkdown(results);
  console.log(md);
  console.log(`Wrote JSON benchmark results -> ${opts.outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
