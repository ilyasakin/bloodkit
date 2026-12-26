#!/usr/bin/env node
/**
 * bloodkit reproducible head-to-head benchmark suite.
 *
 * Compares all available engines on identical hardware & identical workloads:
 *   1. bloodkit Native (--session-ndjson persistent session, --json-stdio, -c)
 *   2. bloodkit Wasm (zero-import WasmBloodkitSession persistent session,
 *      stateless bloodkit_run_json, fresh WebAssembly.Instance, uncached cold compile)
 *   3. just-bash (Vercel Labs, real npm package if installed)
 *   4. @everruns/bashkit (Everruns native Rust NAPI-RS package if installed)
 *   5. @everruns/bashkit-wasm (Everruns Rust wasm-bindgen Wasm package if installed)
 *   6. bashkit CLI binary (if installed in PATH / BLOODKIT_BENCH_BASHKIT)
 *   7. System GNU bash baseline
 *
 * Usage:
 *   node bench/run.mjs [--cold-runs 20] [--warm-runs 100] [--out bench/results.json]
 *
 * Optional competitor install (isolated outside the repo):
 *   mkdir -p /tmp/bloodkit-bench-deps && cd /tmp/bloodkit-bench-deps && npm init -y
 *   npm install just-bash @everruns/bashkit @everruns/bashkit-wasm
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { BloodkitWasm } from '../sdk/js/lib/wasm.js';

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

function dirSizeBytes(dirPath) {
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) {
        try {
          total += statSync(full).size;
        } catch {
          // ignore
        }
      }
    }
  }
  return total;
}

function compressMetrics(filePath, brotliQuality = null) {
  const buf = readFileSync(filePath);
  const gz = zlib.gzipSync(buf, { level: 9 });
  const q = brotliQuality ?? (buf.length > 4 * 1024 * 1024 ? 9 : 11);
  const br = zlib.brotliCompressSync(buf, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: q },
  });
  return {
    rawBytes: buf.length,
    gzipBytes: gz.length,
    brotliBytes: br.length,
    brotliQuality: q,
    rawHuman: fmtBytes(buf.length),
    gzipHuman: fmtBytes(gz.length),
    brotliHuman: fmtBytes(br.length),
  };
}

function detectCommand(cmd) {
  const res = spawnSync('which', [cmd], { encoding: 'utf8' });
  if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  return null;
}

function detectNpmPackage(envVar, relPkgPath) {
  const candidates = [];
  if (process.env[envVar]) candidates.push(resolve(process.env[envVar]));
  candidates.push(join('/tmp/bloodkit-bench-deps/node_modules', relPkgPath));
  candidates.push(join(rootDir, 'bench', '.deps', 'node_modules', relPkgPath));
  for (const dir of candidates) {
    const pkgJsonPath = join(dir, 'package.json');
    if (existsSync(pkgJsonPath)) {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
      return {
        dir,
        name: pkg.name,
        version: pkg.version,
        license: pkg.license || 'unknown',
        pkg,
      };
    }
  }
  return null;
}

function detectBashkitCli() {
  const candidates = [];
  if (process.env.BLOODKIT_BENCH_BASHKIT) candidates.push(resolve(process.env.BLOODKIT_BENCH_BASHKIT));
  candidates.push('/tmp/bloodkit-bench-deps/bin/bashkit');
  candidates.push(join(rootDir, 'bench', '.deps', 'bin', 'bashkit'));
  const inPath = detectCommand('bashkit');
  if (inPath) candidates.push(inPath);
  for (const p of candidates) {
    if (existsSync(p)) {
      let version = 'unknown';
      const v = spawnSync(p, ['--version'], { encoding: 'utf8', timeout: 5000 });
      if (v.status === 0 && v.stdout.trim()) version = v.stdout.trim().split('\n')[0];
      return { path: p, version };
    }
  }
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
  let bloodVersion = 'unknown';
  try {
    const env = { ...process.env, PATH: `${os.homedir()}/.blood/bin:${process.env.PATH || ''}` };
    bloodVersion = execFileSync('blood', ['--version'], { encoding: 'utf8', env }).trim();
  } catch {
    // ignore
  }
  let bloodkitVersion = '1.0.0';
  try {
    const corePkg = readFileSync(join(rootDir, 'core', 'package.blood'), 'utf8');
    const m = corePkg.match(/version:\s*"([^"]+)"/);
    if (m) bloodkitVersion = m[1];
  } catch {
    // keep default
  }

  const justBashPkg = detectNpmPackage('BLOODKIT_BENCH_JUST_BASH', 'just-bash');
  const bashkitNapiPkg = detectNpmPackage('BLOODKIT_BENCH_BASHKIT_NAPI', '@everruns/bashkit');
  const bashkitWasmPkg = detectNpmPackage('BLOODKIT_BENCH_BASHKIT_WASM', '@everruns/bashkit-wasm');
  const bashkitCli = detectBashkitCli();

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
    bloodkitVersion,
    bashPath,
    bashVersion,
    competitors: {
      justBash: justBashPkg
        ? { version: justBashPkg.version, license: justBashPkg.license, path: justBashPkg.dir }
        : null,
      bashkitNapi: bashkitNapiPkg
        ? { version: bashkitNapiPkg.version, license: bashkitNapiPkg.license, path: bashkitNapiPkg.dir }
        : null,
      bashkitWasm: bashkitWasmPkg
        ? { version: bashkitWasmPkg.version, license: bashkitWasmPkg.license, path: bashkitWasmPkg.dir }
        : null,
      bashkitCli: bashkitCli ? { version: bashkitCli.version, path: bashkitCli.path } : null,
    },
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

function measureBinaryFootprint(sys) {
  const cLib = os.platform() === 'darwin' ? 'dist/libbloodkit.dylib' : 'dist/libbloodkit.so';
  const files = ['dist/bloodkit', 'dist/bloodkit.wasm'];
  if (existsSync(join(rootDir, cLib))) files.push(cLib);

  const artifacts = {};
  for (const rel of files) {
    artifacts[rel] = compressMetrics(join(rootDir, rel), 11);
  }

  const wasmBytes = readFileSync(wasmPath);
  const mod = new WebAssembly.Module(wasmBytes);
  const imports = WebAssembly.Module.imports(mod);
  const exportsList = WebAssembly.Module.exports(mod);
  if (imports.length !== 0) {
    throw new Error(`Expected 0 Wasm host imports, found ${imports.length}`);
  }

  const competitors = {};

  if (sys.competitors.justBash) {
    const dir = sys.competitors.justBash.path;
    const browserBundle = join(dir, 'dist', 'bundle', 'browser.js');
    const nodeBundle = join(dir, 'dist', 'bundle', 'index.js');
    const pkgBytes = dirSizeBytes(dir);
    competitors.justBash = {
      version: sys.competitors.justBash.version,
      browserBundle: existsSync(browserBundle) ? compressMetrics(browserBundle, 11) : null,
      nodeBundle: existsSync(nodeBundle) ? compressMetrics(nodeBundle, 11) : null,
      packageDiskBytes: pkgBytes,
      packageDiskHuman: fmtBytes(pkgBytes),
    };
  }

  if (sys.competitors.bashkitWasm) {
    const dir = sys.competitors.bashkitWasm.path;
    const bkWasmFile = join(dir, 'bashkit_wasm_bg.wasm');
    const bkJsFile = join(dir, 'bashkit_wasm.js');
    const bkMod = new WebAssembly.Module(readFileSync(bkWasmFile));
    const bkImports = WebAssembly.Module.imports(bkMod);
    const bkExports = WebAssembly.Module.exports(bkMod);
    const pkgBytes = dirSizeBytes(dir);
    competitors.bashkitWasm = {
      version: sys.competitors.bashkitWasm.version,
      wasmBinary: compressMetrics(bkWasmFile, 9),
      jsGlue: existsSync(bkJsFile) ? compressMetrics(bkJsFile, 11) : null,
      wasmImports: bkImports.length,
      wasmExports: bkExports.length,
      packageDiskBytes: pkgBytes,
      packageDiskHuman: fmtBytes(pkgBytes),
    };
  }

  if (sys.competitors.bashkitNapi) {
    const dir = sys.competitors.bashkitNapi.path;
    const platformNodeMap = {
      'darwin-arm64': 'bashkit.darwin-arm64.node',
      'darwin-x64': 'bashkit.darwin-x64.node',
      'linux-arm64': 'bashkit.linux-arm64-gnu.node',
      'linux-x64': 'bashkit.linux-x64-gnu.node',
      'win32-x64': 'bashkit.win32-x64-msvc.node',
    };
    const addonName = platformNodeMap[`${os.platform()}-${os.arch()}`];
    const addonPath = addonName ? join(dir, addonName) : null;
    const addonBytes = addonPath && existsSync(addonPath) ? statSync(addonPath).size : null;
    const pkgBytes = dirSizeBytes(dir);
    competitors.bashkitNapi = {
      version: sys.competitors.bashkitNapi.version,
      platformAddonName: addonName || null,
      platformAddonBytes: addonBytes,
      platformAddonHuman: addonBytes ? fmtBytes(addonBytes) : null,
      packageDiskBytes: pkgBytes,
      packageDiskHuman: fmtBytes(pkgBytes),
    };
  }

  if (sys.competitors.bashkitCli) {
    const cliPath = sys.competitors.bashkitCli.path;
    const cliBytes = statSync(cliPath).size;
    competitors.bashkitCli = {
      version: sys.competitors.bashkitCli.version,
      rawBytes: cliBytes,
      rawHuman: fmtBytes(cliBytes),
    };
  }

  return {
    artifacts,
    wasmImports: imports.length,
    wasmExports: exportsList.length,
    competitors,
  };
}

function runIsolatedNodeProbe(code, args = []) {
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', code, ...args], {
    encoding: 'utf8',
    timeout: 30000,
  });
  if (res.status !== 0) {
    throw new Error(`Node isolate probe failed (${res.status}): ${res.stderr}`);
  }
  return JSON.parse(res.stdout.trim());
}

function measureWasmFirstColdCompile(wasmPathStr) {
  const script = `
    import fs from 'node:fs';
    import { performance } from 'node:perf_hooks';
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
  return runIsolatedNodeProbe(script, [wasmPathStr]);
}

function measureJustBashColdIsolate(pkgDir) {
  const entryUrl = pathToFileURL(join(pkgDir, 'dist', 'bundle', 'index.js')).href;
  const script = `
    import { performance } from 'node:perf_hooks';
    const t0 = performance.now();
    const { Bash } = await import(process.argv[1]);
    const t1 = performance.now();
    const bash = new Bash({ cwd: '/work' });
    const res = await bash.exec('echo ok');
    const t2 = performance.now();
    if (res.exitCode !== 0 || res.stdout !== 'ok\\n') process.exit(2);
    console.log(JSON.stringify({ importMs: t1 - t0, totalMs: t2 - t0 }));
  `;
  return runIsolatedNodeProbe(script, [entryUrl]);
}

function measureBashkitNapiColdIsolate(pkgDir) {
  const entryUrl = pathToFileURL(join(pkgDir, 'wrapper.js')).href;
  const script = `
    import { performance } from 'node:perf_hooks';
    const t0 = performance.now();
    const { Bash } = await import(process.argv[1]);
    const t1 = performance.now();
    const bash = new Bash({ cwd: '/work' });
    const res = bash.executeSync('echo ok');
    const t2 = performance.now();
    if (res.exitCode !== 0 || res.stdout !== 'ok\\n') process.exit(2);
    console.log(JSON.stringify({ importMs: t1 - t0, totalMs: t2 - t0 }));
  `;
  return runIsolatedNodeProbe(script, [entryUrl]);
}

function measureBashkitWasmColdIsolate(pkgDir) {
  const entryUrl = pathToFileURL(join(pkgDir, 'index.js')).href;
  const wasmFile = join(pkgDir, 'bashkit_wasm_bg.wasm');
  const script = `
    import fs from 'node:fs';
    import { performance } from 'node:perf_hooks';
    const bytes = fs.readFileSync(process.argv[2]);
    const t0 = performance.now();
    const { initBashkit, Bash } = await import(process.argv[1]);
    await initBashkit(bytes);
    const t1 = performance.now();
    const bash = new Bash({ cwd: '/work' });
    const res = bash.executeSync('echo ok');
    const t2 = performance.now();
    if (res.exitCode !== 0 || res.stdout !== 'ok\\n') process.exit(2);
    console.log(JSON.stringify({ initMs: t1 - t0, totalMs: t2 - t0 }));
  `;
  return runIsolatedNodeProbe(script, [entryUrl, wasmFile]);
}

async function loadCompetitors(sys) {
  const loaded = {
    justBash: null,
    bashkitNapi: null,
    bashkitWasm: null,
  };

  if (sys.competitors.justBash) {
    const entryUrl = pathToFileURL(join(sys.competitors.justBash.path, 'dist', 'bundle', 'index.js')).href;
    const mod = await import(entryUrl);
    loaded.justBash = {
      version: sys.competitors.justBash.version,
      dir: sys.competitors.justBash.path,
      Bash: mod.Bash,
    };
  }

  if (sys.competitors.bashkitNapi) {
    const entryUrl = pathToFileURL(join(sys.competitors.bashkitNapi.path, 'wrapper.js')).href;
    const mod = await import(entryUrl);
    loaded.bashkitNapi = {
      version: sys.competitors.bashkitNapi.version,
      dir: sys.competitors.bashkitNapi.path,
      Bash: mod.Bash,
    };
  }

  if (sys.competitors.bashkitWasm) {
    const dir = sys.competitors.bashkitWasm.path;
    const entryUrl = pathToFileURL(join(dir, 'index.js')).href;
    const wasmFile = join(dir, 'bashkit_wasm_bg.wasm');
    const mod = await import(entryUrl);
    await mod.initBashkit(readFileSync(wasmFile));
    loaded.bashkitWasm = {
      version: sys.competitors.bashkitWasm.version,
      dir,
      Bash: mod.Bash,
    };
  }

  return loaded;
}

async function measureColdStart(wasmBytes, sys, loaded, coldRuns) {
  const simpleReq = { script: 'echo ok', stdin: '', cwd: '/work', files: [], env: [] };
  const simplePayload = JSON.stringify(simpleReq);
  const isolateRuns = Math.min(5, coldRuns);

  // Uncached cold compile / import + 1st run in fresh Node isolates
  const wasmColdIsolateSamples = [];
  for (let i = 0; i < isolateRuns; i++) {
    wasmColdIsolateSamples.push(measureWasmFirstColdCompile(wasmPath).totalMs);
  }

  let justBashColdImportAndRun = null;
  let justBashFreshInstance = null;
  if (loaded.justBash) {
    const coldSamples = [];
    for (let i = 0; i < isolateRuns; i++) {
      coldSamples.push(measureJustBashColdIsolate(loaded.justBash.dir).totalMs);
    }
    justBashColdImportAndRun = stats(coldSamples);

    // Warm up once, then measure fresh `new Bash()` + 1st `exec`
    await new loaded.justBash.Bash({ cwd: '/work' }).exec('echo ok');
    const freshSamples = [];
    for (let i = 0; i < coldRuns; i++) {
      const t0 = performance.now();
      const b = new loaded.justBash.Bash({ cwd: '/work' });
      const res = await b.exec('echo ok');
      const t1 = performance.now();
      if (res.exitCode !== 0 || res.stdout !== 'ok\n') {
        throw new Error(`just-bash fresh-instance failed: ${JSON.stringify(res)}`);
      }
      freshSamples.push(t1 - t0);
    }
    justBashFreshInstance = stats(freshSamples);
  }

  let bashkitNapiColdImportAndRun = null;
  let bashkitNapiFreshInstance = null;
  if (loaded.bashkitNapi) {
    const coldSamples = [];
    for (let i = 0; i < isolateRuns; i++) {
      coldSamples.push(measureBashkitNapiColdIsolate(loaded.bashkitNapi.dir).totalMs);
    }
    bashkitNapiColdImportAndRun = stats(coldSamples);

    new loaded.bashkitNapi.Bash({ cwd: '/work' }).executeSync('echo ok');
    const freshSamples = [];
    for (let i = 0; i < coldRuns; i++) {
      const t0 = performance.now();
      const b = new loaded.bashkitNapi.Bash({ cwd: '/work' });
      const res = b.executeSync('echo ok');
      const t1 = performance.now();
      if (res.exitCode !== 0 || res.stdout !== 'ok\n') {
        throw new Error(`@everruns/bashkit fresh-instance failed: ${JSON.stringify(res)}`);
      }
      freshSamples.push(t1 - t0);
    }
    bashkitNapiFreshInstance = stats(freshSamples);
  }

  let bashkitWasmColdInitAndRun = null;
  let bashkitWasmFreshInstance = null;
  if (loaded.bashkitWasm) {
    const coldSamples = [];
    for (let i = 0; i < isolateRuns; i++) {
      coldSamples.push(measureBashkitWasmColdIsolate(loaded.bashkitWasm.dir).totalMs);
    }
    bashkitWasmColdInitAndRun = stats(coldSamples);

    new loaded.bashkitWasm.Bash({ cwd: '/work' }).executeSync('echo ok');
    const freshSamples = [];
    for (let i = 0; i < coldRuns; i++) {
      const t0 = performance.now();
      const b = new loaded.bashkitWasm.Bash({ cwd: '/work' });
      const res = b.executeSync('echo ok');
      const t1 = performance.now();
      if (res.exitCode !== 0 || res.stdout !== 'ok\n') {
        throw new Error(`@everruns/bashkit-wasm fresh-instance failed: ${JSON.stringify(res)}`);
      }
      freshSamples.push(t1 - t0);
    }
    bashkitWasmFreshInstance = stats(freshSamples);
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

  let bashkitCli = null;
  if (sys.competitors.bashkitCli) {
    const bkSamples = [];
    for (let i = 0; i < coldRuns; i++) {
      const t0 = performance.now();
      const res = spawnSync(sys.competitors.bashkitCli.path, ['-c', 'echo ok'], { encoding: 'utf8' });
      const t1 = performance.now();
      if (res.status !== 0) throw new Error(`bashkit -c failed: ${res.stderr}`);
      bkSamples.push(t1 - t0);
    }
    bashkitCli = stats(bkSamples);
  }

  return {
    bloodkitWasmColdCompileAndRun: stats(wasmColdIsolateSamples),
    bloodkitWasmInstantiateAndRun: stats(wasmSamples),
    bloodkitNativeJsonStdio: stats(nativeJsonSamples),
    bloodkitNativeCli: stats(nativeCliSamples),
    justBashColdImportAndRun,
    justBashFreshInstance,
    bashkitNapiColdImportAndRun,
    bashkitNapiFreshInstance,
    bashkitWasmColdInitAndRun,
    bashkitWasmFreshInstance,
    bashkitCli,
    systemBashCli: stats(bashSamples),
  };
}

async function measureWarmLatency(wasmBytes, sys, loaded, warmRuns, hasNdjson) {
  const req = { script: 'x=41; echo $((x + 1))', stdin: '', cwd: '/work', files: [], env: [] };
  const payload = JSON.stringify(req);

  // 1. bloodkit Wasm Session (persistent stateful WasmBloodkitSession)
  const bkWasmRuntime = await BloodkitWasm.load(wasmPath);
  const bkWasmSess = bkWasmRuntime.createSession({ cwd: '/work', files: [], env: [] });
  for (let i = 0; i < 5; i++) bkWasmSess.execSync(req.script);
  const wasmSessionSamples = [];
  for (let i = 0; i < warmRuns; i++) {
    const t0 = performance.now();
    const out = bkWasmSess.execSync(req.script);
    const t1 = performance.now();
    if (out.exit_code !== 0 || out.stdout !== '42\n') {
      throw new Error(`wasm session warm run failed: ${JSON.stringify(out)}`);
    }
    wasmSessionSamples.push(t1 - t0);
  }
  bkWasmSess.closeSync();

  // 2. bloodkit Wasm stateless one-shot in-process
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

  // 3. bloodkit Native --session-ndjson (persistent process)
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

  // 4. bloodkit Native --json-stdio (process-per-call)
  const nativeJsonSamples = [];
  for (let i = 0; i < warmRuns; i++) {
    const t0 = performance.now();
    const res = spawnSync(nativeBin, ['--json-stdio'], { input: payload, encoding: 'utf8' });
    const t1 = performance.now();
    if (res.status !== 0) throw new Error(`native warm failed: ${res.stderr}`);
    nativeJsonSamples.push(t1 - t0);
  }

  // 5. just-bash (warm in-process)
  let justBashWarm = null;
  if (loaded.justBash) {
    const jb = new loaded.justBash.Bash({ cwd: '/work' });
    for (let i = 0; i < 5; i++) await jb.exec(req.script);
    const samples = [];
    for (let i = 0; i < warmRuns; i++) {
      const t0 = performance.now();
      const out = await jb.exec(req.script);
      const t1 = performance.now();
      if (out.exitCode !== 0 || out.stdout !== '42\n') {
        throw new Error(`just-bash warm failed: ${JSON.stringify(out)}`);
      }
      samples.push(t1 - t0);
    }
    justBashWarm = stats(samples);
  }

  // 6. @everruns/bashkit native NAPI-RS (warm in-process)
  let bashkitNapiWarm = null;
  if (loaded.bashkitNapi) {
    const bk = new loaded.bashkitNapi.Bash({ cwd: '/work' });
    for (let i = 0; i < 5; i++) bk.executeSync(req.script);
    const samples = [];
    for (let i = 0; i < warmRuns; i++) {
      const t0 = performance.now();
      const out = bk.executeSync(req.script);
      const t1 = performance.now();
      if (out.exitCode !== 0 || out.stdout !== '42\n') {
        throw new Error(`@everruns/bashkit warm failed: ${JSON.stringify(out)}`);
      }
      samples.push(t1 - t0);
    }
    bashkitNapiWarm = stats(samples);
  }

  // 7. @everruns/bashkit-wasm (warm in-process)
  let bashkitWasmWarm = null;
  if (loaded.bashkitWasm) {
    const bkw = new loaded.bashkitWasm.Bash({ cwd: '/work' });
    for (let i = 0; i < 5; i++) bkw.executeSync(req.script);
    const samples = [];
    for (let i = 0; i < warmRuns; i++) {
      const t0 = performance.now();
      const out = bkw.executeSync(req.script);
      const t1 = performance.now();
      if (out.exitCode !== 0 || out.stdout !== '42\n') {
        throw new Error(`@everruns/bashkit-wasm warm failed: ${JSON.stringify(out)}`);
      }
      samples.push(t1 - t0);
    }
    bashkitWasmWarm = stats(samples);
  }

  // 8. System bash -c
  const bashSamples = [];
  for (let i = 0; i < warmRuns; i++) {
    const t0 = performance.now();
    const res = spawnSync(sys.bashPath, ['-c', req.script], { encoding: 'utf8' });
    const t1 = performance.now();
    if (res.status !== 0) throw new Error(`bash warm failed: ${res.stderr}`);
    bashSamples.push(t1 - t0);
  }

  return {
    bloodkitWasmSession: stats(wasmSessionSamples),
    bloodkitWasmInProcess: stats(wasmSamples),
    bloodkitNativeSessionNdjson: nativeNdjson,
    bloodkitNativeJsonStdio: stats(nativeJsonSamples),
    justBashInProcess: justBashWarm,
    bashkitNapiInProcess: bashkitNapiWarm,
    bashkitWasmInProcess: bashkitWasmWarm,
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

  const configJson =
    JSON.stringify(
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

function assertAgentOutput(engine, stepIdx, stdout) {
  const mod = stepIdx % 10;
  if (mod === 0 && stdout !== 'src/app.js\nsrc/util.js\nsrc/worker.js\n') {
    throw new Error(`${engine} step 0 output mismatch: ${JSON.stringify(stdout)}`);
  }
  if (mod === 2 && stdout !== 'gateway:8080\nmetrics:9100\nsandbox:9000\n') {
    throw new Error(`${engine} step 2 output mismatch: ${JSON.stringify(stdout)}`);
  }
  if (mod === 3 && stdout !== '8.50\n') {
    throw new Error(`${engine} step 3 output mismatch: ${JSON.stringify(stdout)}`);
  }
  if (mod === 6 && stdout.trim() !== '7 src/app.js') {
    throw new Error(`${engine} step 6 output mismatch: ${JSON.stringify(stdout)}`);
  }
  if (mod === 7 && (!stdout.includes('-export const VERSION = "v0.5";') || !stdout.includes('+export const VERSION = "v1.0";'))) {
    throw new Error(`${engine} step 7 diff mismatch: ${JSON.stringify(stdout)}`);
  }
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

function workspaceToAbsoluteMap(workspace, rootPrefix = '/work') {
  const out = {};
  for (const [rel, content] of Object.entries(workspace)) {
    out[`${rootPrefix}/${rel}`] = content;
  }
  return out;
}

async function measureAgentLoop(wasmBytes, sys, loaded, hasNdjson) {
  const workspace = buildAgentWorkspace();
  const commands = buildAgentCommands(10); // 100 commands total
  const absWorkspace = workspaceToAbsoluteMap(workspace, '/work');
  const fileArray = filesMapToArray(new Map(Object.entries(workspace)));

  // 1. bloodkit Wasm Persistent Session (WasmBloodkitSession — apples-to-apples with just-bash & bashkit)
  const bkWasmRuntime = await BloodkitWasm.load(wasmPath);
  const wasmSessionMemBefore = bkWasmRuntime.e.memory.buffer.byteLength;
  const bkWasmSess = bkWasmRuntime.createSession({ cwd: '/work', files: fileArray, env: [] });
  const tWasmSess0 = performance.now();
  for (let i = 0; i < commands.length; i++) {
    const out = bkWasmSess.execSync(commands[i]);
    if (out.exit_code !== 0) {
      throw new Error(`Wasm session agent command failed: ${commands[i]}\n${out.stderr}`);
    }
    assertAgentOutput('bloodkit-wasm-session', i, out.stdout);
  }
  const wasmSessTotalMs = performance.now() - tWasmSess0;
  const wasmSessionMemAfter = bkWasmRuntime.e.memory.buffer.byteLength;
  bkWasmSess.closeSync();

  // 2. bloodkit Wasm Stateless One-Shot (re-hydrates VFS per call)
  const wasm = makeWasmInstance(wasmBytes);
  const wasmLinearBefore = wasm.linearMemoryBytes();
  const wasmFiles = new Map(Object.entries(workspace));
  const tWasm0 = performance.now();
  for (let i = 0; i < commands.length; i++) {
    const script = commands[i];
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
    assertAgentOutput('bloodkit-wasm-stateless', i, out.stdout);
    applyChangesToMap(wasmFiles, out.changes);
  }
  const wasmTotalMs = performance.now() - tWasm0;
  const wasmLinearAfter = wasm.linearMemoryBytes();

  // 3. bloodkit Native --session-ndjson (single persistent process)
  let nativeNdjson = null;
  if (hasNdjson) {
    const client = await createNdjsonSessionClient();
    await client.send({ op: 'init', cwd: '/work', files: fileArray, env: [] });
    const tNd0 = performance.now();
    for (let i = 0; i < commands.length; i++) {
      const out = await client.send({ op: 'exec', script: commands[i], stdin: '' });
      if (out.exit_code !== 0) {
        throw new Error(`Native NDJSON agent command failed: ${commands[i]}\n${out.stderr}`);
      }
      assertAgentOutput('bloodkit-native-session', i, out.stdout);
    }
    const ndMs = performance.now() - tNd0;
    await client.close();
    nativeNdjson = {
      commands: commands.length,
      totalMs: Number(ndMs.toFixed(2)),
      opsPerSec: Number((commands.length / (ndMs / 1000)).toFixed(1)),
    };
  }

  // 4. bloodkit Native --json-stdio (process-per-command)
  const nativeFiles = new Map(Object.entries(workspace));
  const tNat0 = performance.now();
  for (let i = 0; i < commands.length; i++) {
    const script = commands[i];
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
    assertAgentOutput('bloodkit-native-json', i, out.stdout);
    applyChangesToMap(nativeFiles, out.changes);
  }
  const nativeJsonTotalMs = performance.now() - tNat0;

  // 5. just-bash (real npm package, persistent VFS)
  let justBash = null;
  if (loaded.justBash) {
    const jb = new loaded.justBash.Bash({ cwd: '/work', files: absWorkspace });
    const t0 = performance.now();
    for (let i = 0; i < commands.length; i++) {
      const out = await jb.exec(commands[i]);
      if (out.exitCode !== 0) {
        throw new Error(`just-bash agent command failed: ${commands[i]}\n${out.stderr}`);
      }
      assertAgentOutput('just-bash', i, out.stdout);
    }
    const ms = performance.now() - t0;
    justBash = {
      version: loaded.justBash.version,
      commands: commands.length,
      totalMs: Number(ms.toFixed(2)),
      opsPerSec: Number((commands.length / (ms / 1000)).toFixed(1)),
    };
  }

  // 6. @everruns/bashkit native Rust NAPI-RS (persistent VFS & shell state)
  let bashkitNapi = null;
  if (loaded.bashkitNapi) {
    const bk = new loaded.bashkitNapi.Bash({ cwd: '/work', files: absWorkspace });
    const t0 = performance.now();
    for (let i = 0; i < commands.length; i++) {
      const out = bk.executeSync(commands[i]);
      if (out.exitCode !== 0) {
        throw new Error(`@everruns/bashkit agent command failed: ${commands[i]}\n${out.stderr}`);
      }
      assertAgentOutput('bashkit-napi', i, out.stdout);
    }
    const ms = performance.now() - t0;
    bashkitNapi = {
      version: loaded.bashkitNapi.version,
      commands: commands.length,
      totalMs: Number(ms.toFixed(2)),
      opsPerSec: Number((commands.length / (ms / 1000)).toFixed(1)),
    };
  }

  // 7. @everruns/bashkit-wasm (Rust wasm-bindgen; uses executeSync where sync, async execute where needed)
  let bashkitWasm = null;
  if (loaded.bashkitWasm) {
    const bkw = new loaded.bashkitWasm.Bash({ cwd: '/work', files: absWorkspace });
    let asyncFallbacks = 0;
    const t0 = performance.now();
    for (let i = 0; i < commands.length; i++) {
      let out;
      try {
        out = bkw.executeSync(commands[i]);
      } catch {
        asyncFallbacks++;
        out = await bkw.execute(commands[i]);
      }
      if (out.exitCode !== 0) {
        throw new Error(`@everruns/bashkit-wasm agent command failed: ${commands[i]}\n${out.stderr}`);
      }
      assertAgentOutput('bashkit-wasm', i, out.stdout);
    }
    const ms = performance.now() - t0;
    bashkitWasm = {
      version: loaded.bashkitWasm.version,
      commands: commands.length,
      asyncFallbacks,
      totalMs: Number(ms.toFixed(2)),
      opsPerSec: Number((commands.length / (ms / 1000)).toFixed(1)),
    };
  }

  // 8. System bash (100 commands on a real temp directory; handle BSD vs GNU sed -i)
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
      if (isDarwin && c.startsWith("sed -i '")) {
        c = c.replace("sed -i '", "sed -i '' '");
      }
      if (!hasJq && c.startsWith('jq ')) {
        c = 'cat config/app.json >/dev/null';
      }
      return c;
    });

    const tBash0 = performance.now();
    for (let i = 0; i < bashCommands.length; i++) {
      const res = spawnSync(sys.bashPath, ['-c', bashCommands[i]], {
        cwd: tmpDir,
        encoding: 'utf8',
      });
      if (res.status !== 0) {
        throw new Error(`System bash agent command failed: ${bashCommands[i]}\n${res.stderr}`);
      }
      if (hasJq || i % 10 !== 2) {
        assertAgentOutput('system-bash', i, res.stdout);
      }
    }
    bashTotalMs = performance.now() - tBash0;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  return {
    commandsCount: commands.length,
    bloodkitNativeSessionNdjson: nativeNdjson,
    bloodkitWasmSession: {
      commands: commands.length,
      totalMs: Number(wasmSessTotalMs.toFixed(2)),
      opsPerSec: Number((commands.length / (wasmSessTotalMs / 1000)).toFixed(1)),
      wasmLinearMemoryBeforeBytes: wasmSessionMemBefore,
      wasmLinearMemoryAfterBytes: wasmSessionMemAfter,
    },
    bloodkitWasmStateless: {
      commands: commands.length,
      totalMs: Number(wasmTotalMs.toFixed(2)),
      opsPerSec: Number((commands.length / (wasmTotalMs / 1000)).toFixed(1)),
      wasmLinearMemoryBeforeBytes: wasmLinearBefore,
      wasmLinearMemoryAfterBytes: wasmLinearAfter,
    },
    bloodkitNativeJsonStdio: {
      commands: commands.length,
      totalMs: Number(nativeJsonTotalMs.toFixed(2)),
      opsPerSec: Number((commands.length / (nativeJsonTotalMs / 1000)).toFixed(1)),
    },
    justBash,
    bashkitNapi,
    bashkitWasm,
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
    const m = stderr.match(/(\d+)\s+maximum resident set size/i);
    if (!m) return null;
    const bytes = Number(m[1]);
    return { bytes, mib: Number((bytes / (1024 * 1024)).toFixed(2)) };
  }
  const m = stderr.match(/Maximum resident set size \(kbytes\):\s*(\d+)/i);
  if (!m) return null;
  const bytes = Number(m[1]) * 1024;
  return { bytes, mib: Number((bytes / (1024 * 1024)).toFixed(2)) };
}

function measureMemory(wasmBytes, sys, loaded, agentLoop) {
  const workspace = buildAgentWorkspace();
  const sampleReq = JSON.stringify({
    script: "grep -rn 'TODO' src/ | sort",
    stdin: '',
    cwd: '/work',
    files: filesMapToArray(new Map(Object.entries(workspace))),
    env: [],
  });

  const nativeJsonRss = measurePeakRssForCommand(nativeBin, ['--json-stdio'], sampleReq);
  const nativeCliRss = measurePeakRssForCommand(nativeBin, ['-c', 'seq 1 500 | awk "{s+=\\$1} END {print s}"']);
  const bashCliRss = measurePeakRssForCommand(sys.bashPath, ['-c', 'seq 1 500 | awk "{s+=\\$1} END {print s}"']);
  const nodeBaselineRss = measurePeakRssForCommand(process.execPath, ['-e', '']);

  // Fresh Node isolate Peak RSS for each in-Node runtime running the same grep workload
  const bloodkitWasmNodeRss = measurePeakRssForCommand(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
        import { BloodkitWasm } from ${JSON.stringify(pathToFileURL(join(rootDir, 'sdk/js/lib/wasm.js')).href)};
        const wasm = await BloodkitWasm.load(${JSON.stringify(wasmPath)});
        const req = JSON.parse(process.argv[1]);
        const s = wasm.createSession({ cwd: req.cwd, files: req.files, env: [] });
        const out = s.execSync(req.script);
        s.closeSync();
        if (out.exit_code !== 0) process.exit(2);
      `,
      sampleReq,
    ]
  );

  let justBashNodeRss = null;
  if (loaded.justBash) {
    const entryUrl = pathToFileURL(join(loaded.justBash.dir, 'dist', 'bundle', 'index.js')).href;
    const filesJson = JSON.stringify(workspaceToAbsoluteMap(workspace, '/work'));
    justBashNodeRss = measurePeakRssForCommand(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
          const { Bash } = await import(${JSON.stringify(entryUrl)});
          const b = new Bash({ cwd: '/work', files: JSON.parse(process.argv[1]) });
          const out = await b.exec("grep -rn 'TODO' src/ | sort");
          if (out.exitCode !== 0) process.exit(2);
        `,
        filesJson,
      ]
    );
  }

  let bashkitNapiNodeRss = null;
  if (loaded.bashkitNapi) {
    const entryUrl = pathToFileURL(join(loaded.bashkitNapi.dir, 'wrapper.js')).href;
    const filesJson = JSON.stringify(workspaceToAbsoluteMap(workspace, '/work'));
    bashkitNapiNodeRss = measurePeakRssForCommand(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
          const { Bash } = await import(${JSON.stringify(entryUrl)});
          const b = new Bash({ cwd: '/work', files: JSON.parse(process.argv[1]) });
          const out = b.executeSync("grep -rn 'TODO' src/ | sort");
          if (out.exitCode !== 0) process.exit(2);
        `,
        filesJson,
      ]
    );
  }

  let bashkitWasmNodeRss = null;
  if (loaded.bashkitWasm) {
    const entryUrl = pathToFileURL(join(loaded.bashkitWasm.dir, 'index.js')).href;
    const wasmFile = join(loaded.bashkitWasm.dir, 'bashkit_wasm_bg.wasm');
    const filesJson = JSON.stringify(workspaceToAbsoluteMap(workspace, '/work'));
    bashkitWasmNodeRss = measurePeakRssForCommand(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
          import fs from 'node:fs';
          const { initBashkit, Bash } = await import(${JSON.stringify(entryUrl)});
          await initBashkit(fs.readFileSync(${JSON.stringify(wasmFile)}));
          const b = new Bash({ cwd: '/work', files: JSON.parse(process.argv[1]) });
          const out = b.executeSync("grep -rn 'TODO' src/ | sort");
          if (out.exitCode !== 0) process.exit(2);
        `,
        filesJson,
      ]
    );
  }

  let bashkitCliRss = null;
  if (sys.competitors.bashkitCli) {
    bashkitCliRss = measurePeakRssForCommand(sys.competitors.bashkitCli.path, [
      '-c',
      'seq 1 500 | awk "{s+=\\$1} END {print s}"',
    ]);
  }

  // Measure fresh Wasm linear memory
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
    bashkitCliPeakRss: bashkitCliRss,
    nodeBaselinePeakRss: nodeBaselineRss,
    bloodkitWasmNodePeakRss: bloodkitWasmNodeRss,
    justBashNodePeakRss: justBashNodeRss,
    bashkitNapiNodePeakRss: bashkitNapiNodeRss,
    bashkitWasmNodePeakRss: bashkitWasmNodeRss,
    bloodkitWasm: {
      linearMemoryInitialBytes: linearInitBytes,
      linearMemoryAfterCommandBytes: linearAfterOneBytes,
      linearMemoryAfter100CmdSessionBytes: agentLoop.bloodkitWasmSession.wasmLinearMemoryAfterBytes,
      linearMemoryAfter100CmdSessionMiB: Number(
        (agentLoop.bloodkitWasmSession.wasmLinearMemoryAfterBytes / (1024 * 1024)).toFixed(2)
      ),
      linearMemoryAfter100CmdStatelessBytes: agentLoop.bloodkitWasmStateless.wasmLinearMemoryAfterBytes,
      linearMemoryAfter100CmdStatelessMiB: Number(
        (agentLoop.bloodkitWasmStateless.wasmLinearMemoryAfterBytes / (1024 * 1024)).toFixed(2)
      ),
      nodeHeapUsedDeltaKiB: Number(((heapAfter.heapUsed - heapBefore.heapUsed) / 1024).toFixed(1)),
      nodeProcessRssMiB: Number((heapAfter.rss / (1024 * 1024)).toFixed(2)),
    },
  };
}

function renderMarkdown(results) {
  const { system, footprint, coldStart, warmLatency, agentLoop, memory } = results;
  const lines = [];
  lines.push('### bloodkit Head-to-Head Benchmark Results');
  lines.push('');
  const verTags = [
    `bloodkit v${system.bloodkitVersion}`,
    system.competitors.justBash ? `just-bash@${system.competitors.justBash.version}` : null,
    system.competitors.bashkitNapi ? `@everruns/bashkit@${system.competitors.bashkitNapi.version}` : null,
    system.competitors.bashkitWasm ? `@everruns/bashkit-wasm@${system.competitors.bashkitWasm.version}` : null,
    system.competitors.bashkitCli ? `bashkit-cli (${system.competitors.bashkitCli.version})` : null,
    system.bashVersion.split('(')[0].trim(),
  ].filter(Boolean);
  lines.push(
    `_Measured on ${system.date} · ${system.cpu} (${system.cpuCores} cores, ${system.memoryGiB} GiB RAM) · ${system.os} · Node ${system.nodeVersion} · ${system.bloodVersion}_`
  );
  lines.push(`_Engines: ${verTags.join(' · ')}_`);
  lines.push('');

  lines.push('#### 1. Artifact & Bundle Footprint');
  lines.push('');
  lines.push('| Artifact / Runtime | Raw | Gzip (-9) | Brotli | Wasm Host Imports |');
  lines.push('|---|---:|---:|---:|---:|');
  for (const [name, info] of Object.entries(footprint.artifacts)) {
    const imp = name.endsWith('.wasm') ? `**${footprint.wasmImports}** (${footprint.wasmExports} exports)` : '—';
    lines.push(`| **bloodkit** \`${name}\` | ${info.rawHuman} | ${info.gzipHuman} | ${info.brotliHuman} | ${imp} |`);
  }
  if (footprint.competitors.justBash?.browserBundle) {
    const jb = footprint.competitors.justBash;
    lines.push(
      `| \`just-bash@${jb.version}\` browser bundle (\`pkg: ${jb.packageDiskHuman}\`) | ${jb.browserBundle.rawHuman} | ${jb.browserBundle.gzipHuman} | ${jb.browserBundle.brotliHuman} | JS runtime (no Wasm) |`
    );
  }
  if (footprint.competitors.bashkitWasm) {
    const bw = footprint.competitors.bashkitWasm;
    lines.push(
      `| \`@everruns/bashkit-wasm@${bw.version}\` \`.wasm\` (\`pkg: ${bw.packageDiskHuman}\`) | ${bw.wasmBinary.rawHuman} | ${bw.wasmBinary.gzipHuman} | ${bw.wasmBinary.brotliHuman} | ${bw.wasmImports} (${bw.wasmExports} exports, JS-only) |`
    );
  }
  if (footprint.competitors.bashkitNapi?.platformAddonHuman) {
    const bn = footprint.competitors.bashkitNapi;
    lines.push(
      `| \`@everruns/bashkit@${bn.version}\` \`${bn.platformAddonName}\` (\`pkg: ${bn.packageDiskHuman}\`) | ${bn.platformAddonHuman} | — | — | Native NAPI-RS addon |`
    );
  }
  if (footprint.competitors.bashkitCli) {
    lines.push(
      `| \`bashkit\` CLI (${footprint.competitors.bashkitCli.version}) | ${footprint.competitors.bashkitCli.rawHuman} | — | — | Native CLI |`
    );
  }
  lines.push('');

  lines.push('#### 2. Cold Start & Warm Single-Command Latency');
  lines.push('');
  lines.push('| Engine | Fresh Sandbox / Spawn Median | Cold Load + 1st Run (Fresh Isolate) | Warm Median (100 runs) | Warm p95 |');
  lines.push('|---|---:|---:|---:|---:|');
  if (warmLatency.bloodkitNativeSessionNdjson) {
    lines.push(
      `| **bloodkit Native** (\`--session-ndjson\`) | ${fmtMs(coldStart.bloodkitNativeJsonStdio.medianMs)} | ${fmtMs(coldStart.bloodkitNativeJsonStdio.medianMs)} | **${fmtMs(warmLatency.bloodkitNativeSessionNdjson.medianMs)}** | **${fmtMs(warmLatency.bloodkitNativeSessionNdjson.p95Ms)}** |`
    );
  }
  lines.push(
    `| **bloodkit Wasm** (\`WasmBloodkitSession\`, 0 imports) | **${fmtMs(coldStart.bloodkitWasmInstantiateAndRun.medianMs)}** | **${fmtMs(coldStart.bloodkitWasmColdCompileAndRun.medianMs)}** | **${fmtMs(warmLatency.bloodkitWasmSession.medianMs)}** | **${fmtMs(warmLatency.bloodkitWasmSession.p95Ms)}** |`
  );
  lines.push(
    `| **bloodkit Wasm** (stateless \`run_json\`) | **${fmtMs(coldStart.bloodkitWasmInstantiateAndRun.medianMs)}** | **${fmtMs(coldStart.bloodkitWasmColdCompileAndRun.medianMs)}** | ${fmtMs(warmLatency.bloodkitWasmInProcess.medianMs)} | ${fmtMs(warmLatency.bloodkitWasmInProcess.p95Ms)} |`
  );
  lines.push(
    `| **bloodkit Native** (\`--json-stdio\`, process/cmd) | ${fmtMs(coldStart.bloodkitNativeJsonStdio.medianMs)} | ${fmtMs(coldStart.bloodkitNativeJsonStdio.medianMs)} | ${fmtMs(warmLatency.bloodkitNativeJsonStdio.medianMs)} | ${fmtMs(warmLatency.bloodkitNativeJsonStdio.p95Ms)} |`
  );
  if (coldStart.bashkitNapiFreshInstance && warmLatency.bashkitNapiInProcess) {
    lines.push(
      `| \`@everruns/bashkit\` (Native Rust NAPI-RS) | ${fmtMs(coldStart.bashkitNapiFreshInstance.medianMs)} | ${fmtMs(coldStart.bashkitNapiColdImportAndRun.medianMs)} | ${fmtMs(warmLatency.bashkitNapiInProcess.medianMs)} | ${fmtMs(warmLatency.bashkitNapiInProcess.p95Ms)} |`
    );
  }
  if (coldStart.bashkitWasmFreshInstance && warmLatency.bashkitWasmInProcess) {
    lines.push(
      `| \`@everruns/bashkit-wasm\` (Rust Wasm) | ${fmtMs(coldStart.bashkitWasmFreshInstance.medianMs)} | ${fmtMs(coldStart.bashkitWasmColdInitAndRun.medianMs)} | ${fmtMs(warmLatency.bashkitWasmInProcess.medianMs)} | ${fmtMs(warmLatency.bashkitWasmInProcess.p95Ms)} |`
    );
  }
  if (coldStart.justBashFreshInstance && warmLatency.justBashInProcess) {
    lines.push(
      `| \`just-bash\` (TypeScript / Node) | ${fmtMs(coldStart.justBashFreshInstance.medianMs)} | ${fmtMs(coldStart.justBashColdImportAndRun.medianMs)} | ${fmtMs(warmLatency.justBashInProcess.medianMs)} | ${fmtMs(warmLatency.justBashInProcess.p95Ms)} |`
    );
  }
  if (coldStart.bashkitCli) {
    lines.push(
      `| \`bashkit -c\` (Native CLI) | ${fmtMs(coldStart.bashkitCli.medianMs)} | ${fmtMs(coldStart.bashkitCli.medianMs)} | — | — |`
    );
  }
  lines.push(
    `| System \`GNU bash -c\` | ${fmtMs(coldStart.systemBashCli.medianMs)} | ${fmtMs(coldStart.systemBashCli.medianMs)} | ${fmtMs(warmLatency.systemBashCli.medianMs)} | ${fmtMs(warmLatency.systemBashCli.p95Ms)} |`
  );
  lines.push('');

  lines.push('#### 3. 100-Command AI Agent Edit Loop (`find`, `grep`, `sed -i`, `awk`, `jq`, `sort|uniq`, `diff -u`)');
  lines.push('');
  lines.push('| Engine | Total (100 cmds) | Throughput | Speedup vs System `bash` |');
  lines.push('|---|---:|---:|---:|');
  const bashMs = agentLoop.systemBash.totalMs;
  const ratio = (ms) => `${(bashMs / ms).toFixed(2)}×`;
  if (agentLoop.bloodkitNativeSessionNdjson) {
    lines.push(
      `| **bloodkit Native** (\`--session-ndjson\`) | **${fmtMs(agentLoop.bloodkitNativeSessionNdjson.totalMs)}** | **${agentLoop.bloodkitNativeSessionNdjson.opsPerSec} ops/s** | **${ratio(agentLoop.bloodkitNativeSessionNdjson.totalMs)}** |`
    );
  }
  lines.push(
    `| **bloodkit Wasm** (\`WasmBloodkitSession\`, 0 imports) | **${fmtMs(agentLoop.bloodkitWasmSession.totalMs)}** | **${agentLoop.bloodkitWasmSession.opsPerSec} ops/s** | **${ratio(agentLoop.bloodkitWasmSession.totalMs)}** |`
  );
  lines.push(
    `| **bloodkit Wasm** (stateless \`run_json\`) | ${fmtMs(agentLoop.bloodkitWasmStateless.totalMs)} | ${agentLoop.bloodkitWasmStateless.opsPerSec} ops/s | ${ratio(agentLoop.bloodkitWasmStateless.totalMs)} |`
  );
  if (agentLoop.bashkitNapi) {
    lines.push(
      `| \`@everruns/bashkit\` (Native Rust NAPI-RS) | ${fmtMs(agentLoop.bashkitNapi.totalMs)} | ${agentLoop.bashkitNapi.opsPerSec} ops/s | ${ratio(agentLoop.bashkitNapi.totalMs)} |`
    );
  }
  if (agentLoop.bashkitWasm) {
    lines.push(
      `| \`@everruns/bashkit-wasm\` (Rust Wasm) | ${fmtMs(agentLoop.bashkitWasm.totalMs)} | ${agentLoop.bashkitWasm.opsPerSec} ops/s | ${ratio(agentLoop.bashkitWasm.totalMs)} |`
    );
  }
  if (agentLoop.justBash) {
    lines.push(
      `| \`just-bash\` (TypeScript / Node) | ${fmtMs(agentLoop.justBash.totalMs)} | ${agentLoop.justBash.opsPerSec} ops/s | ${ratio(agentLoop.justBash.totalMs)} |`
    );
  }
  lines.push(
    `| **bloodkit Native** (\`--json-stdio\`, process/cmd) | ${fmtMs(agentLoop.bloodkitNativeJsonStdio.totalMs)} | ${agentLoop.bloodkitNativeJsonStdio.opsPerSec} ops/s | ${ratio(agentLoop.bloodkitNativeJsonStdio.totalMs)} |`
  );
  lines.push(
    `| System \`GNU bash\` (disk temp workspace) | ${fmtMs(agentLoop.systemBash.totalMs)} | ${agentLoop.systemBash.opsPerSec} ops/s | 1.00× |`
  );
  lines.push('');

  lines.push('#### 4. Peak Memory Footprint');
  lines.push('');
  lines.push('| Target | Metric | Value |');
  lines.push('|---|---|---:|');
  if (memory.bloodkitNativeJsonStdioPeakRss) {
    lines.push(`| **bloodkit Native** (\`--json-stdio\`, standalone) | Peak RSS | **${memory.bloodkitNativeJsonStdioPeakRss.mib} MiB** |`);
  }
  if (memory.bloodkitNativeCliPeakRss) {
    lines.push(`| **bloodkit Native** (\`-c\`, standalone) | Peak RSS | **${memory.bloodkitNativeCliPeakRss.mib} MiB** |`);
  }
  lines.push(
    `| **bloodkit Wasm** (after 100-cmd session loop) | Wasm Linear Memory | **${memory.bloodkitWasm.linearMemoryAfter100CmdSessionMiB} MiB** (${memory.bloodkitWasm.linearMemoryAfter100CmdSessionBytes.toLocaleString('en-US')} B) |`
  );
  if (memory.systemBashCliPeakRss) {
    lines.push(`| System \`GNU bash -c\` (standalone) | Peak RSS | ${memory.systemBashCliPeakRss.mib} MiB |`);
  }
  if (memory.bashkitCliPeakRss) {
    lines.push(`| \`bashkit -c\` (standalone) | Peak RSS | ${memory.bashkitCliPeakRss.mib} MiB |`);
  }
  if (memory.nodeBaselinePeakRss) {
    lines.push(`| Node.js ${system.nodeVersion} empty process (baseline) | Peak RSS | ${memory.nodeBaselinePeakRss.mib} MiB |`);
  }
  if (memory.bloodkitWasmNodePeakRss) {
    lines.push(`| **bloodkit Wasm** inside Node.js (fresh isolate) | Peak RSS | ${memory.bloodkitWasmNodePeakRss.mib} MiB |`);
  }
  if (memory.bashkitNapiNodePeakRss) {
    lines.push(`| \`@everruns/bashkit\` inside Node.js (fresh isolate) | Peak RSS | ${memory.bashkitNapiNodePeakRss.mib} MiB |`);
  }
  if (memory.bashkitWasmNodePeakRss) {
    lines.push(`| \`@everruns/bashkit-wasm\` inside Node.js (fresh isolate) | Peak RSS | ${memory.bashkitWasmNodePeakRss.mib} MiB |`);
  }
  if (memory.justBashNodePeakRss) {
    lines.push(`| \`just-bash\` inside Node.js (fresh isolate) | Peak RSS | ${memory.justBashNodePeakRss.mib} MiB |`);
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
  const missing = [];
  if (!sys.competitors.justBash) missing.push('just-bash');
  if (!sys.competitors.bashkitNapi) missing.push('@everruns/bashkit');
  if (!sys.competitors.bashkitWasm) missing.push('@everruns/bashkit-wasm');
  if (missing.length > 0) {
    console.error(
      `[bench] Optional competitor packages not installed (${missing.join(', ')}) — skipping them.\n` +
        `[bench] To run full head-to-head comparison:\n` +
        `        mkdir -p /tmp/bloodkit-bench-deps && cd /tmp/bloodkit-bench-deps && npm init -y && npm install ${missing.join(' ')}\n`
    );
  }

  const wasmBytes = readFileSync(wasmPath);
  const hasNdjson = supportsSessionNdjson();
  const loaded = await loadCompetitors(sys);

  const footprint = measureBinaryFootprint(sys);
  const coldStart = await measureColdStart(wasmBytes, sys, loaded, opts.coldRuns);
  const warmLatency = await measureWarmLatency(wasmBytes, sys, loaded, opts.warmRuns, hasNdjson);
  const agentLoop = await measureAgentLoop(wasmBytes, sys, loaded, hasNdjson);
  const memory = measureMemory(wasmBytes, sys, loaded, agentLoop);

  const results = {
    schemaVersion: 2,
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
