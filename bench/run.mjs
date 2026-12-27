#!/usr/bin/env node
/**
 * bloodkit reproducible head-to-head benchmark suite.
 *
 * Compares all available engines on identical hardware & identical workloads:
 *   1. bloodkit Native (In-Process N-API addon if built, --session-ndjson persistent session, --json-stdio, -c)
 *   2. bloodkit Wasm (zero-import WasmBloodkitSession persistent session w/ Binary ABI auto-detect,
 *      stateless bloodkit_run_json, fresh WebAssembly.Instance, uncached cold compile)
 *   3. just-bash (Vercel Labs, real npm package if installed)
 *   4. @everruns/bashkit (Everruns native Rust NAPI-RS package if installed)
 *   5. @everruns/bashkit-wasm (Everruns Rust wasm-bindgen Wasm package if installed)
 *   6. bashkit CLI binary (if installed in PATH / BLOODKIT_BENCH_BASHKIT)
 *   7. System GNU bash baseline
 *
 * Usage:
 *   node bench/run.mjs [--cold-runs 20] [--warm-runs 100] [--profile auto] [--out bench/results.json] [--no-write]
 *
 * Optional competitor install (isolated outside the repo):
 *   mkdir -p /tmp/bloodkit-bench-deps && cd /tmp/bloodkit-bench-deps && npm init -y
 *   npm install just-bash @everruns/bashkit @everruns/bashkit-wasm
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { BloodkitWasm } from '../sdk/js/lib/wasm.js';
import { runWasmtimeAotProbe } from './wasmtime-aot/probe.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = resolve(__dirname, '..');
const nativeBin = join(rootDir, 'dist', 'bloodkit');
const wasmPath = join(rootDir, 'dist', 'bloodkit.wasm');
const cwasmPath = join(rootDir, 'dist', 'bloodkit.cwasm');
const napiAddonPath = join(rootDir, 'dist', 'bloodkit_napi.node');
const sdkNativeEntryPath = join(rootDir, 'sdk', 'native', 'index.mjs');
const defaultOutPath = join(__dirname, 'results.json');

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

function getWasmLinearMemoryBytes(runtime) {
  if (!runtime) return 0;
  if (typeof runtime.linearMemoryBytes === 'function') return runtime.linearMemoryBytes();
  return runtime.e?.memory?.buffer?.byteLength ?? runtime.memory?.buffer?.byteLength ?? 0;
}

function parseArgs(argv) {
  const opts = {
    coldRuns: 20,
    warmRuns: 100,
    outPath: defaultOutPath,
    profile: 'auto',
    noWrite: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--no-write') opts.noWrite = true;
    else if (a === '--cold-runs') opts.coldRuns = Math.max(3, Number(argv[++i]) || 20);
    else if (a.startsWith('--cold-runs=')) opts.coldRuns = Math.max(3, Number(a.split('=')[1]) || 20);
    else if (a === '--warm-runs') opts.warmRuns = Math.max(10, Number(argv[++i]) || 100);
    else if (a.startsWith('--warm-runs=')) opts.warmRuns = Math.max(10, Number(a.split('=')[1]) || 100);
    else if (a === '--profile') opts.profile = String(argv[++i] || 'auto');
    else if (a.startsWith('--profile=')) opts.profile = a.slice('--profile='.length) || 'auto';
    else if (a === '--out') opts.outPath = resolve(argv[++i]);
    else if (a.startsWith('--out=')) opts.outPath = resolve(a.slice('--out='.length));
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

function statsUs(samplesMs) {
  const sorted = samplesMs.map((ms) => ms * 1000).sort((a, b) => a - b);
  const n = sorted.length;
  const pick = (p) => {
    const idx = Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1));
    return sorted[idx];
  };
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const median = n % 2 === 1 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  return {
    runs: n,
    minUs: Number(sorted[0].toFixed(1)),
    medianUs: Number(median.toFixed(1)),
    meanUs: Number((sum / n).toFixed(1)),
    p95Us: Number(pick(95).toFixed(1)),
    maxUs: Number(sorted[n - 1].toFixed(1)),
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

function fmtUs(us) {
  if (us < 100) return `${us.toFixed(1)} µs`;
  return `${Math.round(us).toLocaleString('en-US')} µs`;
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

function detectBinaryCli(envVar, names, versionFn) {
  const candidates = [];
  if (envVar && process.env[envVar]) candidates.push(resolve(process.env[envVar]));
  for (const name of names) {
    candidates.push(join('/tmp/bloodkit-bench-deps/bin', name));
    candidates.push(join(rootDir, 'bench', '.deps', 'bin', name));
    const inPath = detectCommand(name);
    if (inPath) candidates.push(inPath);
  }
  const seen = new Set();
  for (const p of candidates) {
    if (seen.has(p)) continue;
    seen.add(p);
    if (existsSync(p)) {
      const version = versionFn ? versionFn(p) : 'unknown';
      return { path: p, version };
    }
  }
  return null;
}

function detectBashkitCli() {
  return detectBinaryCli('BLOODKIT_BENCH_BASHKIT', ['bashkit'], (p) => {
    const v = spawnSync(p, ['--version'], { encoding: 'utf8', timeout: 5000 });
    return v.status === 0 && v.stdout.trim() ? v.stdout.trim().split('\n')[0] : 'unknown';
  });
}

function detectGbashCli() {
  const mainBin = detectBinaryCli('BLOODKIT_BENCH_GBASH', ['gbash-extras', 'gbash'], (p) => {
    const v = spawnSync(p, ['--version'], { encoding: 'utf8', timeout: 5000 });
    return v.status === 0 && v.stdout.trim() ? v.stdout.trim().split('\n')[0].trim() : 'unknown';
  });
  if (!mainBin) return null;
  const baseBin = detectBinaryCli(null, ['gbash'], () => mainBin.version);
  const hasAwkJq =
    spawnSync(mainBin.path, ['-c', 'type awk >/dev/null 2>&1 && type jq >/dev/null 2>&1'], {
      encoding: 'utf8',
      timeout: 5000,
    }).status === 0;
  return {
    path: mainBin.path,
    basePath: baseBin && baseBin.path !== mainBin.path ? baseBin.path : null,
    version: mainBin.version,
    hasAwkJq,
  };
}

function detectBrushCli() {
  return detectBinaryCli('BLOODKIT_BENCH_BRUSH', ['brush'], (p) => {
    const v = spawnSync(p, ['--version'], { encoding: 'utf8', timeout: 5000 });
    return v.status === 0 && v.stdout.trim() ? v.stdout.trim().split('\n')[0].trim() : 'unknown';
  });
}

function detectGoshCli() {
  return detectBinaryCli('BLOODKIT_BENCH_GOSH', ['gosh'], (p) => {
    const goBin = detectCommand('go');
    if (goBin) {
      const m = spawnSync(goBin, ['version', '-m', p], { encoding: 'utf8', timeout: 5000 });
      if (m.status === 0 && m.stdout) {
        const match = m.stdout.match(/mod\s+mvdan\.cc\/sh\/v3\s+(v[^\s]+)/);
        if (match) return `mvdan/sh ${match[1]}`;
      }
    }
    return 'mvdan/sh';
  });
}

function detectPosixShell(cmd, fallbackPath, versionArgs) {
  const p = detectCommand(cmd) || (existsSync(fallbackPath) ? fallbackPath : null);
  if (!p) return null;
  let version = cmd;
  if (versionArgs) {
    const v = spawnSync(p, versionArgs, { encoding: 'utf8', timeout: 3000 });
    if (v.status === 0 && v.stdout.trim()) version = v.stdout.trim().split('\n')[0].trim();
  }
  return { path: p, version };
}

function detectDockerSandbox() {
  if (process.env.BLOODKIT_BENCH_NO_DOCKER === '1') return null;
  const dockerPath = detectCommand('docker');
  if (!dockerPath) return null;
  const verRes = spawnSync(dockerPath, ['version', '--format', '{{.Server.Version}}'], {
    encoding: 'utf8',
    timeout: 5000,
  });
  if (verRes.status !== 0 || !verRes.stdout.trim()) return null;
  const dockerVersion = verRes.stdout.trim();
  const candidates = [];
  if (process.env.BLOODKIT_BENCH_DOCKER_IMAGE) {
    candidates.push(process.env.BLOODKIT_BENCH_DOCKER_IMAGE);
  }
  candidates.push('bloodkit-gnu-oracle:bookworm', 'debian:bookworm-slim');
  for (const image of candidates) {
    const insp = spawnSync(dockerPath, ['image', 'inspect', '--format', '{{.Size}}', image], {
      encoding: 'utf8',
      timeout: 5000,
    });
    if (insp.status === 0 && insp.stdout.trim()) {
      const imageBytes = Number(insp.stdout.trim()) || 0;
      const probe = spawnSync(
        dockerPath,
        ['run', '--rm', '--entrypoint', 'bash', image, '-c', 'echo ok && type jq >/dev/null 2>&1 && echo has_jq || true'],
        { encoding: 'utf8', timeout: 15000 }
      );
      if (probe.status === 0 && probe.stdout.startsWith('ok\n')) {
        return {
          path: dockerPath,
          dockerVersion,
          image,
          imageBytes,
          imageHuman: fmtBytes(imageBytes),
          hasJq: probe.stdout.includes('has_jq'),
        };
      }
    }
  }
  return null;
}

function detectSystemInfo(profile) {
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
  const gbashCli = detectGbashCli();
  const brushCli = detectBrushCli();
  const goshCli = detectGoshCli();
  const dashCli = detectPosixShell('dash', '/bin/dash', null);
  const zshCli = detectPosixShell('zsh', '/bin/zsh', ['--version']);
  const dockerSandbox = detectDockerSandbox();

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
    buildProfile: profile,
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
      gbash: gbashCli,
      brush: brushCli,
      gosh: goshCli,
      dash: dashCli,
      zsh: zshCli,
      docker: dockerSandbox,
    },
  };
}

/**
 * Decodes a 24-byte LE binary exec response frame from bloodkit_session_exec_raw
 * when calling the raw N-API addon directly without the JS wrapper.
 */
function decodeRawBinaryFrame(buf, fallbackCwd = '/work') {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const dec = new TextDecoder();
  const exitCode = dv.getInt32(0, true);
  const flags = dv.getUint32(4, true);
  const stdoutLen = dv.getUint32(8, true);
  const stderrLen = dv.getUint32(12, true);
  const cwdLen = dv.getUint32(16, true);
  const changesCount = dv.getUint32(20, true);
  let off = 24;
  const stdout = dec.decode(u8.subarray(off, off + stdoutLen));
  off += stdoutLen;
  const stderr = dec.decode(u8.subarray(off, off + stderrLen));
  off += stderrLen;
  const cwd = cwdLen > 0 ? dec.decode(u8.subarray(off, off + cwdLen)) : fallbackCwd;
  off += cwdLen;
  const changes = [];
  for (let i = 0; i < changesCount; i++) {
    const pathLen = dv.getUint32(off, true);
    off += 4;
    const deleted = u8[off] !== 0;
    const encoding = u8[off + 1];
    off += 2;
    const contentLen = dv.getUint32(off, true);
    off += 4;
    const path = dec.decode(u8.subarray(off, off + pathLen));
    off += pathLen;
    const content = dec.decode(u8.subarray(off, off + contentLen));
    off += contentLen;
    changes.push({ path, deleted, encoding, content });
  }
  return {
    exit_code: exitCode,
    stdout,
    stderr,
    cwd,
    changes,
    stdout_truncated: Boolean(flags & 1),
    stderr_truncated: Boolean(flags & 2),
  };
}

function normalizeExecResult(res) {
  if (!res) throw new Error('Empty execution result');
  return {
    exit_code: res.exit_code ?? res.exitCode ?? 0,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    cwd: res.cwd ?? '/work',
    changes: res.changes ?? [],
  };
}

/**
 * Auto-detects bloodkit's in-process Native N-API addon (`dist/bloodkit_napi.node`
 * and/or `sdk/native/index.mjs`) and exposes a uniform synchronous session factory.
 */
async function loadBloodkitNativeNapi() {
  const hasAddon = existsSync(napiAddonPath);
  const hasWrapper = existsSync(sdkNativeEntryPath);
  if (!hasAddon && !hasWrapper) return null;

  let createSessionFn = null;
  let sourceLabel = null;

  if (hasWrapper) {
    try {
      const mod = await import(pathToFileURL(sdkNativeEntryPath).href);
      const factory =
        (typeof mod.createNapiSession === 'function' && mod.createNapiSession) ||
        (typeof mod.createNativeSession === 'function' && mod.createNativeSession) ||
        (typeof mod.createSession === 'function' && mod.createSession) ||
        (typeof mod.default?.createNapiSession === 'function' && mod.default.createNapiSession) ||
        (typeof mod.default?.createNativeSession === 'function' && mod.default.createNativeSession) ||
        (typeof mod.default?.createSession === 'function' && mod.default.createSession) ||
        null;
      const Cls =
        mod.NativeNapiSession ||
        mod.NativeBloodkitSession ||
        mod.BloodkitNativeSession ||
        mod.NativeSession ||
        (typeof mod.default === 'function' ? mod.default : null);

      if (factory) {
        sourceLabel = 'sdk/native/index.mjs';
        createSessionFn = (cfg) => {
          const s = factory(cfg);
          return {
            execSync(script, opts = {}) {
              const r = typeof s.execSync === 'function' ? s.execSync(script, opts) : s.exec(script, opts);
              if (r && typeof r.then === 'function') {
                throw new Error('Expected synchronous N-API execSync');
              }
              return normalizeExecResult(r);
            },
            closeSync() {
              if (typeof s.closeSync === 'function') s.closeSync();
              else if (typeof s.close === 'function') s.close();
              else if (typeof s.destroy === 'function') s.destroy();
            },
          };
        };
      } else if (Cls) {
        sourceLabel = 'sdk/native/index.mjs';
        createSessionFn = (cfg) => {
          const s = typeof Cls.create === 'function' ? Cls.create(cfg) : new Cls(cfg);
          return {
            execSync(script, opts = {}) {
              const r = typeof s.execSync === 'function' ? s.execSync(script, opts) : s.exec(script, opts);
              if (r && typeof r.then === 'function') {
                throw new Error('Expected synchronous N-API execSync');
              }
              return normalizeExecResult(r);
            },
            closeSync() {
              if (typeof s.closeSync === 'function') s.closeSync();
              else if (typeof s.close === 'function') s.close();
              else if (typeof s.destroy === 'function') s.destroy();
            },
          };
        };
      }
    } catch (err) {
      console.error(`[bench] Warning: failed to load sdk/native/index.mjs (${err.message}); trying raw addon.`);
    }
  }

  if (!createSessionFn && hasAddon) {
    try {
      const req = createRequire(import.meta.url);
      const addon = req(napiAddonPath);
      if (typeof addon.createSession === 'function' && typeof addon.execRaw === 'function') {
        sourceLabel = 'dist/bloodkit_napi.node';
        createSessionFn = (cfg) => {
          const wireCfg = {
            cwd: cfg.cwd || '/work',
            files: cfg.files || [],
            env: cfg.env || [],
          };
          const handle = addon.createSession(JSON.stringify(wireCfg));
          let closed = false;
          return {
            execSync(script, opts = {}) {
              const raw = addon.execRaw(handle, script, opts.stdin ?? '');
              if (raw instanceof Uint8Array || Buffer.isBuffer(raw)) {
                return decodeRawBinaryFrame(raw, wireCfg.cwd);
              }
              return normalizeExecResult(raw);
            },
            closeSync() {
              if (closed) return;
              closed = true;
              if (typeof addon.destroySession === 'function') addon.destroySession(handle);
            },
          };
        };
      }
    } catch (err) {
      console.error(`[bench] Warning: failed to load dist/bloodkit_napi.node (${err.message}).`);
    }
  }

  if (!createSessionFn) return null;

  // Smoke-verify the N-API session before benchmarking
  try {
    const probe = createSessionFn({ cwd: '/work', files: [], env: [] });
    const out = probe.execSync('echo ok');
    probe.closeSync();
    if (out.exit_code !== 0 || out.stdout !== 'ok\n') {
      console.error(`[bench] Warning: bloodkit N-API smoke check failed: ${JSON.stringify(out)}`);
      return null;
    }
  } catch (err) {
    console.error(`[bench] Warning: bloodkit N-API smoke check threw: ${err.message}`);
    return null;
  }

  return {
    source: sourceLabel,
    addonPath: hasAddon ? napiAddonPath : null,
    wrapperPath: hasWrapper ? sdkNativeEntryPath : null,
    createSession: createSessionFn,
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

async function createGbashServerClient(gbashPath, extraArgs = []) {
  const sockPath = join(os.tmpdir(), `bloodkit-gbash-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.sock`);
  try {
    rmSync(sockPath, { force: true });
  } catch {
    // ignore
  }
  const child = spawn(gbashPath, ['--server', '--socket', sockPath, ...extraArgs], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderrBuf = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => {
    stderrBuf += d;
  });

  // Wait for Unix socket to appear
  let socket = null;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (existsSync(sockPath)) {
      try {
        socket = await new Promise((resolveFn, rejectFn) => {
          const s = net.createConnection(sockPath);
          s.once('connect', () => resolveFn(s));
          s.once('error', rejectFn);
        });
        break;
      } catch {
        // retry
      }
    }
    await sleepMs(20);
  }
  if (!socket) {
    child.kill('SIGKILL');
    throw new Error(`gbash --server failed to listen on ${sockPath}: ${stderrBuf}`);
  }

  let nextId = 1;
  let buf = '';
  const pending = new Map();
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`gbash RPC error: ${msg.error.message}`));
        else entry.resolve(msg.result);
      }
    }
  });
  socket.on('error', (err) => {
    for (const entry of pending.values()) entry.reject(err);
    pending.clear();
  });

  const rpc = (method, params = {}) =>
    new Promise((resolveFn, rejectFn) => {
      const id = nextId++;
      pending.set(id, { resolve: resolveFn, reject: rejectFn });
      socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  const close = async () => {
    try {
      socket.end();
    } catch {
      // ignore
    }
    child.kill('SIGTERM');
    await new Promise((r) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        r();
      }, 1000);
      child.once('exit', () => {
        clearTimeout(timer);
        r();
      });
    });
    try {
      rmSync(sockPath, { force: true });
    } catch {
      // ignore
    }
  };

  return { rpc, close };
}

function measureBinaryFootprint(sys) {
  const cLib = os.platform() === 'darwin' ? 'dist/libbloodkit.dylib' : 'dist/libbloodkit.so';
  const files = ['dist/bloodkit', 'dist/bloodkit.wasm'];
  if (existsSync(cwasmPath)) files.push('dist/bloodkit.cwasm');
  if (existsSync(join(rootDir, cLib))) files.push(cLib);
  if (existsSync(napiAddonPath)) files.push('dist/bloodkit_napi.node');

  const artifacts = {};
  for (const rel of files) {
    artifacts[rel] = compressMetrics(join(rootDir, rel), rel.endsWith('.cwasm') ? 9 : 11);
  }

  const wasmBytes = readFileSync(wasmPath);
  const mod = new WebAssembly.Module(wasmBytes);
  const imports = WebAssembly.Module.imports(mod);
  const exportsList = WebAssembly.Module.exports(mod);
  if (imports.length !== 0) {
    throw new Error(`Expected 0 Wasm host imports, found ${imports.length}`);
  }
  const exportNames = new Set(exportsList.map((ex) => ex.name));
  const wasmBinaryAbi = exportNames.has('bloodkit_session_exec_raw');
  const wasmU32Abi =
    exportNames.has('bloodkit_session_create32') &&
    exportNames.has('bloodkit_session_exec_raw32') &&
    exportNames.has('bloodkit_session_read_raw_output32');
  const wasmBatchAbi =
    exportNames.has('bloodkit_session_exec_batch_raw32') ||
    exportNames.has('bloodkit_session_exec_batch_raw');
  const wasmPrewarmMem = exportNames.has('bloodkit_prewarm_mem');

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

  if (sys.competitors.gbash) {
    const cliBytes = statSync(sys.competitors.gbash.path).size;
    const baseBytes = sys.competitors.gbash.basePath ? statSync(sys.competitors.gbash.basePath).size : null;
    competitors.gbash = {
      version: sys.competitors.gbash.version,
      rawBytes: cliBytes,
      rawHuman: fmtBytes(cliBytes),
      baseRawBytes: baseBytes,
      baseRawHuman: baseBytes ? fmtBytes(baseBytes) : null,
      hasAwkJq: sys.competitors.gbash.hasAwkJq,
    };
  }

  if (sys.competitors.brush) {
    const cliBytes = statSync(sys.competitors.brush.path).size;
    competitors.brush = {
      version: sys.competitors.brush.version,
      rawBytes: cliBytes,
      rawHuman: fmtBytes(cliBytes),
    };
  }

  if (sys.competitors.gosh) {
    const cliBytes = statSync(sys.competitors.gosh.path).size;
    competitors.gosh = {
      version: sys.competitors.gosh.version,
      rawBytes: cliBytes,
      rawHuman: fmtBytes(cliBytes),
    };
  }

  if (sys.competitors.docker) {
    competitors.docker = {
      dockerVersion: sys.competitors.docker.dockerVersion,
      image: sys.competitors.docker.image,
      imageBytes: sys.competitors.docker.imageBytes,
      imageHuman: sys.competitors.docker.imageHuman,
    };
  }

  return {
    artifacts,
    wasmImports: imports.length,
    wasmExports: exportsList.length,
    wasmBinaryAbi,
    wasmU32Abi,
    wasmBatchAbi,
    wasmPrewarmMem,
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

function measureBloodkitNapiColdIsolate(napiInfo) {
  const script = `
    import { createRequire } from 'node:module';
    import { performance } from 'node:perf_hooks';
    import { pathToFileURL } from 'node:url';
    const wrapperPath = process.argv[1];
    const addonPath = process.argv[2];
    const t0 = performance.now();
    let ok = false;
    if (wrapperPath) {
      const mod = await import(pathToFileURL(wrapperPath).href);
      const factory = mod.createNapiSession || mod.createNativeSession || mod.createSession || mod.default?.createNapiSession || mod.default?.createNativeSession || mod.default?.createSession;
      const Cls = mod.NativeNapiSession || mod.NativeBloodkitSession || mod.BloodkitNativeSession || mod.NativeSession || (typeof mod.default === 'function' ? mod.default : null);
      const s = factory ? factory({ cwd: '/work', files: [], env: [] }) : (Cls.create ? Cls.create({ cwd: '/work', files: [], env: [] }) : new Cls({ cwd: '/work', files: [], env: [] }));
      const t1 = performance.now();
      const res = typeof s.execSync === 'function' ? s.execSync('echo ok') : s.exec('echo ok');
      const t2 = performance.now();
      if (typeof s.closeSync === 'function') s.closeSync();
      else if (typeof s.close === 'function') s.close();
      else if (typeof s.destroy === 'function') s.destroy();
      const code = res.exit_code ?? res.exitCode;
      if (code === 0 && res.stdout === 'ok\\n') {
        ok = true;
        console.log(JSON.stringify({ importMs: t1 - t0, totalMs: t2 - t0 }));
      }
    }
    if (!ok && addonPath) {
      const req = createRequire(import.meta.url);
      const addon = req(addonPath);
      const h = addon.createSession(JSON.stringify({ cwd: '/work', files: [], env: [] }));
      const t1 = performance.now();
      const raw = addon.execRaw(h, 'echo ok', '');
      const t2 = performance.now();
      if (typeof addon.destroySession === 'function') addon.destroySession(h);
      if (raw instanceof Uint8Array || Buffer.isBuffer(raw)) {
        const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        if (dv.getInt32(0, true) !== 0) process.exit(2);
      } else if ((raw.exit_code ?? raw.exitCode) !== 0 || raw.stdout !== 'ok\\n') {
        process.exit(2);
      }
      console.log(JSON.stringify({ importMs: t1 - t0, totalMs: t2 - t0 }));
      ok = true;
    }
    if (!ok) process.exit(2);
  `;
  return runIsolatedNodeProbe(script, [napiInfo.wrapperPath || '', napiInfo.addonPath || '']);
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

async function measureColdStart(wasmBytes, sys, loaded, nativeNapi, coldRuns) {
  const simpleReq = { script: 'echo ok', stdin: '', cwd: '/work', files: [], env: [] };
  const simplePayload = JSON.stringify(simpleReq);
  const isolateRuns = Math.min(5, coldRuns);

  // Uncached cold compile / import + 1st run in fresh Node isolates
  const wasmColdIsolateSamples = [];
  for (let i = 0; i < isolateRuns; i++) {
    wasmColdIsolateSamples.push(measureWasmFirstColdCompile(wasmPath).totalMs);
  }

  // bloodkit Native In-Process N-API cold isolate + fresh session
  let bloodkitNativeNapiColdImportAndRun = null;
  let bloodkitNativeNapiFreshSession = null;
  if (nativeNapi) {
    const coldSamples = [];
    for (let i = 0; i < isolateRuns; i++) {
      coldSamples.push(measureBloodkitNapiColdIsolate(nativeNapi).totalMs);
    }
    bloodkitNativeNapiColdImportAndRun = stats(coldSamples);

    const warmProbe = nativeNapi.createSession({ cwd: '/work', files: [], env: [] });
    warmProbe.execSync('echo ok');
    warmProbe.closeSync();

    const freshSamples = [];
    for (let i = 0; i < coldRuns; i++) {
      const t0 = performance.now();
      const s = nativeNapi.createSession({ cwd: '/work', files: [], env: [] });
      const res = s.execSync('echo ok');
      s.closeSync();
      const t1 = performance.now();
      if (res.exit_code !== 0 || res.stdout !== 'ok\n') {
        throw new Error(`bloodkit N-API fresh-session failed: ${JSON.stringify(res)}`);
      }
      freshSamples.push(t1 - t0);
    }
    bloodkitNativeNapiFreshSession = stats(freshSamples);
  }

  let justBashColdImportAndRun = null;
  let justBashFreshInstance = null;
  if (loaded.justBash) {
    const coldSamples = [];
    for (let i = 0; i < isolateRuns; i++) {
      coldSamples.push(measureJustBashColdIsolate(loaded.justBash.dir).totalMs);
    }
    justBashColdImportAndRun = stats(coldSamples);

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

  let gbashCli = null;
  let gbashServerFreshSession = null;
  if (sys.competitors.gbash) {
    spawnSync(sys.competitors.gbash.path, ['-c', 'echo ok'], { encoding: 'utf8' });
    const gbSamples = [];
    for (let i = 0; i < coldRuns; i++) {
      const t0 = performance.now();
      const res = spawnSync(sys.competitors.gbash.path, ['-c', 'echo ok'], { encoding: 'utf8' });
      const t1 = performance.now();
      if (res.status !== 0 || res.stdout !== 'ok\n') throw new Error(`gbash -c failed: ${res.stderr}`);
      gbSamples.push(t1 - t0);
    }
    gbashCli = stats(gbSamples);

    const gClient = await createGbashServerClient(sys.competitors.gbash.path);
    try {
      const w = await gClient.rpc('session.create', {});
      await gClient.rpc('session.exec', { session_id: w.session.session_id, script: 'echo ok' });
      const sessSamples = [];
      for (let i = 0; i < coldRuns; i++) {
        const t0 = performance.now();
        const created = await gClient.rpc('session.create', {});
        const out = await gClient.rpc('session.exec', { session_id: created.session.session_id, script: 'echo ok' });
        const t1 = performance.now();
        if (out.exit_code !== 0 || out.stdout !== 'ok\n') throw new Error(`gbash server fresh-session failed`);
        sessSamples.push(t1 - t0);
      }
      gbashServerFreshSession = stats(sessSamples);
    } finally {
      await gClient.close();
    }
  }

  let brushCli = null;
  if (sys.competitors.brush) {
    spawnSync(sys.competitors.brush.path, ['-c', 'echo ok'], { encoding: 'utf8' });
    const samples = [];
    for (let i = 0; i < coldRuns; i++) {
      const t0 = performance.now();
      const res = spawnSync(sys.competitors.brush.path, ['-c', 'echo ok'], { encoding: 'utf8' });
      const t1 = performance.now();
      if (res.status !== 0 || res.stdout !== 'ok\n') throw new Error(`brush -c failed: ${res.stderr}`);
      samples.push(t1 - t0);
    }
    brushCli = stats(samples);
  }

  let goshCli = null;
  if (sys.competitors.gosh) {
    spawnSync(sys.competitors.gosh.path, ['-c', 'echo ok'], { encoding: 'utf8' });
    const samples = [];
    for (let i = 0; i < coldRuns; i++) {
      const t0 = performance.now();
      const res = spawnSync(sys.competitors.gosh.path, ['-c', 'echo ok'], { encoding: 'utf8' });
      const t1 = performance.now();
      if (res.status !== 0 || res.stdout !== 'ok\n') throw new Error(`gosh -c failed: ${res.stderr}`);
      samples.push(t1 - t0);
    }
    goshCli = stats(samples);
  }

  let dashCli = null;
  if (sys.competitors.dash) {
    spawnSync(sys.competitors.dash.path, ['-c', 'echo ok'], { encoding: 'utf8' });
    const samples = [];
    for (let i = 0; i < coldRuns; i++) {
      const t0 = performance.now();
      const res = spawnSync(sys.competitors.dash.path, ['-c', 'echo ok'], { encoding: 'utf8' });
      const t1 = performance.now();
      if (res.status !== 0 || res.stdout !== 'ok\n') throw new Error(`dash -c failed: ${res.stderr}`);
      samples.push(t1 - t0);
    }
    dashCli = stats(samples);
  }

  let zshCli = null;
  if (sys.competitors.zsh) {
    spawnSync(sys.competitors.zsh.path, ['-c', 'echo ok'], { encoding: 'utf8' });
    const samples = [];
    for (let i = 0; i < coldRuns; i++) {
      const t0 = performance.now();
      const res = spawnSync(sys.competitors.zsh.path, ['-c', 'echo ok'], { encoding: 'utf8' });
      const t1 = performance.now();
      if (res.status !== 0 || res.stdout !== 'ok\n') throw new Error(`zsh -c failed: ${res.stderr}`);
      samples.push(t1 - t0);
    }
    zshCli = stats(samples);
  }

  let dockerColdContainer = null;
  let dockerExecPersistent = null;
  if (sys.competitors.docker) {
    const dk = sys.competitors.docker;
    const dkRuns = Math.min(5, coldRuns);
    const coldSamples = [];
    for (let i = 0; i < dkRuns; i++) {
      const t0 = performance.now();
      const res = spawnSync(dk.path, ['run', '--rm', '--entrypoint', 'bash', dk.image, '-c', 'echo ok'], {
        encoding: 'utf8',
        timeout: 30000,
      });
      const t1 = performance.now();
      if (res.status !== 0 || res.stdout !== 'ok\n') {
        throw new Error(`docker cold run failed: ${res.stderr}`);
      }
      coldSamples.push(t1 - t0);
    }
    dockerColdContainer = stats(coldSamples);

    const startCid = spawnSync(dk.path, ['run', '-d', '--rm', '--entrypoint', 'sleep', dk.image, '120'], {
      encoding: 'utf8',
      timeout: 30000,
    });
    if (startCid.status === 0 && startCid.stdout.trim()) {
      const cid = startCid.stdout.trim();
      try {
        // Warm once
        spawnSync(dk.path, ['exec', cid, 'bash', '-c', 'echo ok'], { encoding: 'utf8', timeout: 15000 });
        const execSamples = [];
        const execRuns = Math.min(10, coldRuns);
        for (let i = 0; i < execRuns; i++) {
          const t0 = performance.now();
          const res = spawnSync(dk.path, ['exec', cid, 'bash', '-c', 'echo ok'], {
            encoding: 'utf8',
            timeout: 15000,
          });
          const t1 = performance.now();
          if (res.status !== 0 || res.stdout !== 'ok\n') {
            throw new Error(`docker exec failed: ${res.stderr}`);
          }
          execSamples.push(t1 - t0);
        }
        dockerExecPersistent = stats(execSamples);
      } finally {
        spawnSync(dk.path, ['rm', '-f', cid], { encoding: 'utf8', timeout: 15000 });
        await sleepMs(300);
      }
    }
  }

  return {
    bloodkitNativeNapiColdImportAndRun,
    bloodkitNativeNapiFreshSession,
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
    gbashCli,
    gbashServerFreshSession,
    brushCli,
    goshCli,
    dashCli,
    zshCli,
    dockerColdContainer,
    dockerExecPersistent,
    systemBashCli: stats(bashSamples),
  };
}

async function measureWarmLatency(wasmBytes, sys, loaded, nativeNapi, warmRuns, hasNdjson) {
  const req = { script: 'x=41; echo $((x + 1))', stdin: '', cwd: '/work', files: [], env: [] };
  const payload = JSON.stringify(req);

  // 0. bloodkit Native In-Process N-API
  let bloodkitNativeNapi = null;
  if (nativeNapi) {
    const sess = nativeNapi.createSession({ cwd: '/work', files: [], env: [] });
    for (let i = 0; i < 5; i++) sess.execSync(req.script);
    const samples = [];
    for (let i = 0; i < warmRuns; i++) {
      const t0 = performance.now();
      const out = sess.execSync(req.script);
      const t1 = performance.now();
      if (out.exit_code !== 0 || out.stdout !== '42\n') {
        throw new Error(`bloodkit N-API warm run failed: ${JSON.stringify(out)}`);
      }
      samples.push(t1 - t0);
    }
    sess.closeSync();
    bloodkitNativeNapi = stats(samples);
  }

  // 1. bloodkit Wasm Session (Cold Liftoff / light 5-run warmup baseline)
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

  // 1b. bloodkit Wasm Session (V8 TurboFan Pre-Warmed: 500 warmup ops + 60ms tier-up settle)
  const bkWasmWarmThrowaway = bkWasmRuntime.createSession({ cwd: '/work', files: [], env: [] });
  for (let i = 0; i < 500; i++) bkWasmWarmThrowaway.execSync(req.script);
  bkWasmWarmThrowaway.closeSync();
  await sleepMs(60);
  const bkWasmWarmSess = bkWasmRuntime.createSession({ cwd: '/work', files: [], env: [] });
  for (let i = 0; i < 50; i++) bkWasmWarmSess.execSync(req.script);
  const wasmSessionWarmSamples = [];
  for (let i = 0; i < warmRuns; i++) {
    const t0 = performance.now();
    const out = bkWasmWarmSess.execSync(req.script);
    const t1 = performance.now();
    if (out.exit_code !== 0 || out.stdout !== '42\n') {
      throw new Error(`wasm session TurboFan warm run failed: ${JSON.stringify(out)}`);
    }
    wasmSessionWarmSamples.push(t1 - t0);
  }
  bkWasmWarmSess.closeSync();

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

  // 7. @everruns/bashkit-wasm (warm in-process: 5-run baseline + apples-to-apples TurboFan pre-warmed)
  let bashkitWasmWarm = null;
  let bashkitWasmTurboFan = null;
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

    // Apples-to-apples V8 TurboFan pre-warm (500 warmup ops + 60ms settle + fresh instance)
    const bkwWarmup = new loaded.bashkitWasm.Bash({ cwd: '/work' });
    for (let i = 0; i < 500; i++) bkwWarmup.executeSync(req.script);
    await sleepMs(60);
    const bkwHot = new loaded.bashkitWasm.Bash({ cwd: '/work' });
    for (let i = 0; i < 50; i++) bkwHot.executeSync(req.script);
    const hotSamples = [];
    for (let i = 0; i < warmRuns; i++) {
      const t0 = performance.now();
      const out = bkwHot.executeSync(req.script);
      const t1 = performance.now();
      if (out.exitCode !== 0 || out.stdout !== '42\n') {
        throw new Error(`@everruns/bashkit-wasm TurboFan warm failed: ${JSON.stringify(out)}`);
      }
      hotSamples.push(t1 - t0);
    }
    bashkitWasmTurboFan = stats(hotSamples);
  }

  // 8. System bash -c & optional CLI/container warm latency
  const bashSamples = [];
  for (let i = 0; i < warmRuns; i++) {
    const t0 = performance.now();
    const res = spawnSync(sys.bashPath, ['-c', req.script], { encoding: 'utf8' });
    const t1 = performance.now();
    if (res.status !== 0) throw new Error(`bash warm failed: ${res.stderr}`);
    bashSamples.push(t1 - t0);
  }

  let gbashServerSession = null;
  if (sys.competitors.gbash) {
    const gClient = await createGbashServerClient(sys.competitors.gbash.path);
    try {
      const created = await gClient.rpc('session.create', {});
      const sid = created.session.session_id;
      for (let i = 0; i < 5; i++) {
        await gClient.rpc('session.exec', { session_id: sid, script: req.script });
      }
      const samples = [];
      for (let i = 0; i < warmRuns; i++) {
        const t0 = performance.now();
        const out = await gClient.rpc('session.exec', { session_id: sid, script: req.script });
        const t1 = performance.now();
        if (out.exit_code !== 0 || out.stdout !== '42\n') {
          throw new Error(`gbash server warm failed: ${JSON.stringify(out)}`);
        }
        samples.push(t1 - t0);
      }
      gbashServerSession = stats(samples);
    } finally {
      await gClient.close();
    }
  }

  const measureCliWarm = (binPath, label, runsCount = warmRuns) => {
    const samples = [];
    for (let i = 0; i < runsCount; i++) {
      const t0 = performance.now();
      const res = spawnSync(binPath, ['-c', req.script], { encoding: 'utf8' });
      const t1 = performance.now();
      if (res.status !== 0 || res.stdout !== '42\n') {
        throw new Error(`${label} warm failed: ${res.stderr}`);
      }
      samples.push(t1 - t0);
    }
    return stats(samples);
  };

  const bashkitCli = sys.competitors.bashkitCli
    ? measureCliWarm(sys.competitors.bashkitCli.path, 'bashkit', Math.min(30, warmRuns))
    : null;
  const brushCli = sys.competitors.brush
    ? measureCliWarm(sys.competitors.brush.path, 'brush', warmRuns)
    : null;
  const goshCli = sys.competitors.gosh
    ? measureCliWarm(sys.competitors.gosh.path, 'gosh', warmRuns)
    : null;
  const dashCli = sys.competitors.dash
    ? measureCliWarm(sys.competitors.dash.path, 'dash', warmRuns)
    : null;
  const zshCli = sys.competitors.zsh
    ? measureCliWarm(sys.competitors.zsh.path, 'zsh', warmRuns)
    : null;

  let dockerExecPersistent = null;
  if (sys.competitors.docker) {
    const dk = sys.competitors.docker;
    const startCid = spawnSync(dk.path, ['run', '-d', '--rm', '--entrypoint', 'sleep', dk.image, '120'], {
      encoding: 'utf8',
      timeout: 30000,
    });
    if (startCid.status === 0 && startCid.stdout.trim()) {
      const cid = startCid.stdout.trim();
      try {
        spawnSync(dk.path, ['exec', cid, 'bash', '-c', req.script], { encoding: 'utf8', timeout: 15000 });
        const samples = [];
        const dkWarmRuns = Math.min(20, warmRuns);
        for (let i = 0; i < dkWarmRuns; i++) {
          const t0 = performance.now();
          const res = spawnSync(dk.path, ['exec', cid, 'bash', '-c', req.script], {
            encoding: 'utf8',
            timeout: 15000,
          });
          const t1 = performance.now();
          if (res.status !== 0 || res.stdout !== '42\n') {
            throw new Error(`docker exec warm failed: ${res.stderr}`);
          }
          samples.push(t1 - t0);
        }
        dockerExecPersistent = stats(samples);
      } finally {
        spawnSync(dk.path, ['rm', '-f', cid], { encoding: 'utf8', timeout: 15000 });
        await sleepMs(300);
      }
    }
  }

  return {
    bloodkitNativeNapi,
    bloodkitWasmSession: stats(wasmSessionSamples),
    bloodkitWasmSessionWarm: stats(wasmSessionWarmSamples),
    bloodkitWasmInProcess: stats(wasmSamples),
    bloodkitNativeSessionNdjson: nativeNdjson,
    bloodkitNativeJsonStdio: stats(nativeJsonSamples),
    justBashInProcess: justBashWarm,
    bashkitNapiInProcess: bashkitNapiWarm,
    bashkitWasmInProcess: bashkitWasmWarm,
    bashkitWasmInProcessWarm: bashkitWasmTurboFan,
    gbashServerSession,
    bashkitCli,
    brushCli,
    goshCli,
    dashCli,
    zshCli,
    dockerExecPersistent,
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

async function measureAgentLoop(wasmBytes, sys, loaded, nativeNapi, hasNdjson, footprint) {
  const workspace = buildAgentWorkspace();
  const commands = buildAgentCommands(10); // 100 commands total
  const absWorkspace = workspaceToAbsoluteMap(workspace, '/work');
  const fileArray = filesMapToArray(new Map(Object.entries(workspace)));

  // 0. bloodkit Native In-Process N-API (median of 5 fresh-session passes to eliminate OS scheduling jitter)
  let bloodkitNativeNapi = null;
  if (nativeNapi) {
    // 1 warmup pass
    {
      const ws = nativeNapi.createSession({ cwd: '/work', files: fileArray, env: [] });
      for (let i = 0; i < commands.length; i++) ws.execSync(commands[i]);
      ws.closeSync();
    }
    const passSamples = [];
    for (let pass = 0; pass < 5; pass++) {
      const sess = nativeNapi.createSession({ cwd: '/work', files: fileArray, env: [] });
      const t0 = performance.now();
      for (let i = 0; i < commands.length; i++) {
        const out = sess.execSync(commands[i]);
        if (out.exit_code !== 0) {
          throw new Error(`bloodkit N-API agent command failed: ${commands[i]}\n${out.stderr}`);
        }
        assertAgentOutput('bloodkit-native-napi', i, out.stdout);
      }
      passSamples.push(performance.now() - t0);
      sess.closeSync();
    }
    const ms = stats(passSamples).medianMs;
    bloodkitNativeNapi = {
      commands: commands.length,
      passes: passSamples.length,
      totalMs: Number(ms.toFixed(2)),
      opsPerSec: Number((commands.length / (ms / 1000)).toFixed(1)),
    };
  }

  // 1a. bloodkit Wasm Persistent Session — Cold Liftoff (fresh module load, zero warmup)
  const bkWasmRuntime = await BloodkitWasm.load(wasmPath);
  const wasmSessionMemBefore = getWasmLinearMemoryBytes(bkWasmRuntime);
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
  const wasmSessionMemAfter = getWasmLinearMemoryBytes(bkWasmRuntime);
  bkWasmSess.closeSync();

  // 1b. bloodkit Wasm Persistent Session — V8 TurboFan Pre-Warmed (3 total warmup passes + 60ms tier-up settle)
  for (let pass = 0; pass < 2; pass++) {
    const warmupSess = bkWasmRuntime.createSession({ cwd: '/work', files: fileArray, env: [] });
    for (let i = 0; i < commands.length; i++) {
      const out = warmupSess.execSync(commands[i]);
      if (out.exit_code !== 0) {
        throw new Error(`Wasm warmup pass ${pass} failed: ${commands[i]}\n${out.stderr}`);
      }
    }
    warmupSess.closeSync();
  }
  await sleepMs(100);
  const wasmWarmMemBefore = getWasmLinearMemoryBytes(bkWasmRuntime);
  const wasmWarmSamples = [];
  let hasExecBatchSync = false;
  let hasNativeBatchAbi = false;
  for (let pass = 0; pass < 5; pass++) {
    const bkWasmWarmSess = bkWasmRuntime.createSession({ cwd: '/work', files: fileArray, env: [] });
    const tWasmWarm0 = performance.now();
    for (let i = 0; i < commands.length; i++) {
      const out = bkWasmWarmSess.execSync(commands[i]);
      if (out.exit_code !== 0) {
        throw new Error(`Wasm TurboFan warm agent command failed: ${commands[i]}\n${out.stderr}`);
      }
      assertAgentOutput('bloodkit-wasm-session-warm', i, out.stdout);
    }
    wasmWarmSamples.push(performance.now() - tWasmWarm0);
    hasExecBatchSync = typeof bkWasmWarmSess.execBatchSync === 'function';
    hasNativeBatchAbi = Boolean(
      bkWasmRuntime.supportsBatchAbi || bkWasmWarmSess.supportsBatchAbi || footprint.wasmBatchAbi
    );
    bkWasmWarmSess.closeSync();
  }
  const wasmWarmTotalMs = stats(wasmWarmSamples).medianMs;
  const wasmWarmMemAfter = getWasmLinearMemoryBytes(bkWasmRuntime);

  // 1c. bloodkit Wasm Batch (`execBatchSync`, 1 Wasm boundary crossing when native Batch ABI is exported)
  let bloodkitWasmBatch = null;
  if (hasExecBatchSync) {
    // Warm up the batch codepath itself so V8 TurboFan compiles execBatchSync & batch Wasm export
    for (let pass = 0; pass < 2; pass++) {
      const batchWarmup = bkWasmRuntime.createSession({ cwd: '/work', files: fileArray, env: [] });
      const warmOuts = batchWarmup.execBatchSync(commands);
      batchWarmup.closeSync();
      if (!Array.isArray(warmOuts) || warmOuts.length !== commands.length) {
        throw new Error(`bloodkit Wasm batch warmup returned ${warmOuts?.length} results, expected ${commands.length}`);
      }
    }
    await sleepMs(50);
    const wasmBatchMemBefore = getWasmLinearMemoryBytes(bkWasmRuntime);
    const batchPassSamples = [];
    for (let pass = 0; pass < 5; pass++) {
      const batchSess = bkWasmRuntime.createSession({ cwd: '/work', files: fileArray, env: [] });
      const tBatch0 = performance.now();
      const batchOuts = batchSess.execBatchSync(commands);
      batchPassSamples.push(performance.now() - tBatch0);
      batchSess.closeSync();
      if (!Array.isArray(batchOuts) || batchOuts.length !== commands.length) {
        throw new Error(`bloodkit Wasm batch returned ${batchOuts?.length} results, expected ${commands.length}`);
      }
      for (let i = 0; i < commands.length; i++) {
        const out = batchOuts[i];
        if (out.exit_code !== 0) {
          throw new Error(`Wasm batch agent command ${i} failed: ${commands[i]}\n${out.stderr}`);
        }
        assertAgentOutput('bloodkit-wasm-batch', i, out.stdout);
      }
    }
    const wasmBatchTotalMs = stats(batchPassSamples).medianMs;
    const wasmBatchMemAfter = getWasmLinearMemoryBytes(bkWasmRuntime);
    bloodkitWasmBatch = {
      commands: commands.length,
      passes: batchPassSamples.length,
      boundaryCrossings: hasNativeBatchAbi ? 1 : commands.length,
      nativeBatchAbi: hasNativeBatchAbi,
      totalMs: Number(wasmBatchTotalMs.toFixed(2)),
      opsPerSec: Number((commands.length / (wasmBatchTotalMs / 1000)).toFixed(1)),
      wasmLinearMemoryBeforeBytes: wasmBatchMemBefore,
      wasmLinearMemoryAfterBytes: wasmBatchMemAfter,
    };
  }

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

  // 3. bloodkit Native --session-ndjson (single persistent process, median of 3 passes)
  let nativeNdjson = null;
  if (hasNdjson) {
    const ndSamples = [];
    for (let pass = 0; pass < 3; pass++) {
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
      ndSamples.push(performance.now() - tNd0);
      await client.close();
    }
    const ndMs = stats(ndSamples).medianMs;
    nativeNdjson = {
      commands: commands.length,
      passes: ndSamples.length,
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

  // 6. @everruns/bashkit native Rust NAPI-RS (persistent VFS & shell state, median of 3 passes)
  let bashkitNapi = null;
  if (loaded.bashkitNapi) {
    const bkSamples = [];
    for (let pass = 0; pass < 3; pass++) {
      const bk = new loaded.bashkitNapi.Bash({ cwd: '/work', files: absWorkspace });
      const t0 = performance.now();
      for (let i = 0; i < commands.length; i++) {
        const out = bk.executeSync(commands[i]);
        if (out.exitCode !== 0) {
          throw new Error(`@everruns/bashkit agent command failed: ${commands[i]}\n${out.stderr}`);
        }
        assertAgentOutput('bashkit-napi', i, out.stdout);
      }
      bkSamples.push(performance.now() - t0);
    }
    const ms = stats(bkSamples).medianMs;
    bashkitNapi = {
      version: loaded.bashkitNapi.version,
      commands: commands.length,
      passes: bkSamples.length,
      totalMs: Number(ms.toFixed(2)),
      opsPerSec: Number((commands.length / (ms / 1000)).toFixed(1)),
    };
  }

  // 7. @everruns/bashkit-wasm (Rust wasm-bindgen: initial Cold Liftoff + apples-to-apples V8 TurboFan pre-warmed)
  let bashkitWasm = null;
  let bashkitWasmWarm = null;
  if (loaded.bashkitWasm) {
    const runBashkitWasmPass = async (engineTag) => {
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
        assertAgentOutput(engineTag, i, out.stdout);
      }
      return { ms: performance.now() - t0, asyncFallbacks };
    };

    const coldRes = await runBashkitWasmPass('bashkit-wasm');
    bashkitWasm = {
      version: loaded.bashkitWasm.version,
      commands: commands.length,
      asyncFallbacks: coldRes.asyncFallbacks,
      totalMs: Number(coldRes.ms.toFixed(2)),
      opsPerSec: Number((commands.length / (coldRes.ms / 1000)).toFixed(1)),
    };

    // Apples-to-apples V8 TurboFan warmup (2 more passes = 3 total passes + 100ms settle + median of 3 passes)
    for (let pass = 0; pass < 2; pass++) {
      await runBashkitWasmPass('bashkit-wasm-warmup');
    }
    await sleepMs(100);
    const bkwWarmSamples = [];
    let warmAsyncFallbacks = 0;
    for (let pass = 0; pass < 3; pass++) {
      const r = await runBashkitWasmPass('bashkit-wasm-warm');
      bkwWarmSamples.push(r.ms);
      warmAsyncFallbacks = r.asyncFallbacks;
    }
    const warmMs = stats(bkwWarmSamples).medianMs;
    bashkitWasmWarm = {
      version: loaded.bashkitWasm.version,
      commands: commands.length,
      warmupPasses: 3,
      passes: bkwWarmSamples.length,
      asyncFallbacks: warmAsyncFallbacks,
      totalMs: Number(warmMs.toFixed(2)),
      opsPerSec: Number((commands.length / (warmMs / 1000)).toFixed(1)),
      liftoffToTurboFanSpeedup: Number((coldRes.ms / warmMs).toFixed(2)),
    };
  }

  // 8. System bash + optional OS/CLI/Go/Rust/Docker shells on identical 100-cmd workload
  const isDarwin = os.platform() === 'darwin';
  const hasJq = Boolean(detectCommand('jq'));
  const hostCommands = commands.map((cmd) => {
    let c = cmd;
    if (isDarwin && c.startsWith("sed -i '")) {
      c = c.replace("sed -i '", "sed -i '' '");
    }
    if (!hasJq && c.startsWith('jq ')) {
      c = 'cat config/app.json >/dev/null';
    }
    return c;
  });

  const runHostShellAgentLoop = (binPath, label) => {
    const dir = mkdtempSync(join(os.tmpdir(), `bloodkit-bench-${label}-`));
    try {
      for (const [rel, content] of Object.entries(workspace)) {
        const full = join(dir, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
      }
      const t0 = performance.now();
      for (let i = 0; i < hostCommands.length; i++) {
        const res = spawnSync(binPath, ['-c', hostCommands[i]], {
          cwd: dir,
          encoding: 'utf8',
        });
        if (res.status !== 0) {
          throw new Error(`${label} agent command failed: ${hostCommands[i]}\n${res.stderr}`);
        }
        if (hasJq || i % 10 !== 2) {
          assertAgentOutput(label, i, res.stdout);
        }
      }
      const ms = performance.now() - t0;
      return {
        commands: commands.length,
        totalMs: Number(ms.toFixed(2)),
        opsPerSec: Number((commands.length / (ms / 1000)).toFixed(1)),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const systemBashRes = runHostShellAgentLoop(sys.bashPath, 'system-bash');
  const dashCliRes = sys.competitors.dash ? runHostShellAgentLoop(sys.competitors.dash.path, 'dash') : null;
  const zshCliRes = sys.competitors.zsh ? runHostShellAgentLoop(sys.competitors.zsh.path, 'zsh') : null;
  const brushCliRes = sys.competitors.brush
    ? { version: sys.competitors.brush.version, ...runHostShellAgentLoop(sys.competitors.brush.path, 'brush') }
    : null;
  const goshCliRes = sys.competitors.gosh
    ? { version: sys.competitors.gosh.version, ...runHostShellAgentLoop(sys.competitors.gosh.path, 'gosh') }
    : null;

  // 9. gbash persistent JSON-RPC server (ewhauser/gbash, Go sandbox built on mvdan/sh)
  let gbashServerRes = null;
  if (sys.competitors.gbash && sys.competitors.gbash.hasAwkJq) {
    const dir = mkdtempSync(join(os.tmpdir(), 'bloodkit-bench-gbash-'));
    try {
      for (const [rel, content] of Object.entries(workspace)) {
        const full = join(dir, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
      }
      const gClient = await createGbashServerClient(sys.competitors.gbash.path, ['--readwrite-root', dir]);
      try {
        const created = await gClient.rpc('session.create', {});
        const sid = created.session.session_id;
        // Set cwd to / inside gbash sandbox
        const t0 = performance.now();
        for (let i = 0; i < commands.length; i++) {
          const out = await gClient.rpc('session.exec', {
            session_id: sid,
            work_dir: '/',
            script: commands[i],
          });
          if (out.exit_code !== 0) {
            throw new Error(`gbash server agent command failed: ${commands[i]}\n${out.stderr}`);
          }
          assertAgentOutput('gbash-server', i, out.stdout);
        }
        const ms = performance.now() - t0;
        gbashServerRes = {
          version: sys.competitors.gbash.version,
          commands: commands.length,
          totalMs: Number(ms.toFixed(2)),
          opsPerSec: Number((commands.length / (ms / 1000)).toFixed(1)),
        };
      } finally {
        await gClient.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 10. Docker persistent container (`docker exec -w /work <cid> bash -c ...`)
  let dockerExecRes = null;
  if (sys.competitors.docker && sys.competitors.docker.hasJq) {
    const dk = sys.competitors.docker;
    const dir = mkdtempSync(join(os.tmpdir(), 'bloodkit-bench-docker-'));
    let cid = null;
    try {
      for (const [rel, content] of Object.entries(workspace)) {
        const full = join(dir, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
      }
      const startCid = spawnSync(dk.path, ['run', '-d', '--rm', '--entrypoint', 'sleep', dk.image, '300'], {
        encoding: 'utf8',
        timeout: 30000,
      });
      if (startCid.status !== 0 || !startCid.stdout.trim()) {
        throw new Error(`docker start container failed: ${startCid.stderr}`);
      }
      cid = startCid.stdout.trim();
      const cpRes = spawnSync(dk.path, ['cp', `${dir}/.`, `${cid}:/work`], { encoding: 'utf8', timeout: 30000 });
      if (cpRes.status !== 0) {
        // Ensure /work exists first
        spawnSync(dk.path, ['exec', cid, 'mkdir', '-p', '/work'], { encoding: 'utf8', timeout: 15000 });
        const cpRes2 = spawnSync(dk.path, ['cp', `${dir}/.`, `${cid}:/work`], { encoding: 'utf8', timeout: 30000 });
        if (cpRes2.status !== 0) throw new Error(`docker cp workspace failed: ${cpRes2.stderr}`);
      }
      const t0 = performance.now();
      for (let i = 0; i < commands.length; i++) {
        const res = spawnSync(dk.path, ['exec', '-w', '/work', cid, 'bash', '-c', commands[i]], {
          encoding: 'utf8',
          timeout: 15000,
        });
        if (res.status !== 0) {
          throw new Error(`docker exec agent command ${i} failed: ${commands[i]}\n${res.stderr}`);
        }
        assertAgentOutput('docker-exec', i, res.stdout);
      }
      const ms = performance.now() - t0;
      dockerExecRes = {
        image: dk.image,
        dockerVersion: dk.dockerVersion,
        commands: commands.length,
        totalMs: Number(ms.toFixed(2)),
        opsPerSec: Number((commands.length / (ms / 1000)).toFixed(1)),
      };
    } finally {
      if (cid) spawnSync(dk.path, ['rm', '-f', cid], { encoding: 'utf8', timeout: 15000 });
      rmSync(dir, { recursive: true, force: true });
      await sleepMs(300);
    }
  }

  return {
    commandsCount: commands.length,
    bloodkitNativeNapi,
    bloodkitNativeSessionNdjson: nativeNdjson,
    bloodkitWasmSession: {
      commands: commands.length,
      totalMs: Number(wasmSessTotalMs.toFixed(2)),
      opsPerSec: Number((commands.length / (wasmSessTotalMs / 1000)).toFixed(1)),
      wasmLinearMemoryBeforeBytes: wasmSessionMemBefore,
      wasmLinearMemoryAfterBytes: wasmSessionMemAfter,
    },
    bloodkitWasmSessionWarm: {
      commands: commands.length,
      warmupPasses: 3,
      totalMs: Number(wasmWarmTotalMs.toFixed(2)),
      opsPerSec: Number((commands.length / (wasmWarmTotalMs / 1000)).toFixed(1)),
      liftoffToTurboFanSpeedup: Number((wasmSessTotalMs / wasmWarmTotalMs).toFixed(2)),
      wasmLinearMemoryBeforeBytes: wasmWarmMemBefore,
      wasmLinearMemoryAfterBytes: wasmWarmMemAfter,
    },
    bloodkitWasmBatch,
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
    bashkitWasmWarm,
    gbashServer: gbashServerRes,
    dashCli: dashCliRes,
    zshCli: zshCliRes,
    brushCli: brushCliRes,
    goshCli: goshCliRes,
    dockerExec: dockerExecRes,
    systemBash: systemBashRes,
  };
}

/**
 * Benchmark 5: Large-VFS Scaling (500 files across 10 dirs, ~2 KiB each ≈ 1 MiB virtual repo).
 */
function buildLargeVfsWorkspace() {
  const dirs = 10;
  const filesPerDir = 50;
  const workspace = {};

  const makeJsFile = (pkgName, fileName, isFirstInDir, isEditTarget) => {
    const lines = [
      `// ${pkgName}/${fileName} — synthetic benchmark module`,
      isEditTarget
        ? 'export const MODULE_TAG = "MARKER_V1";'
        : `export const MODULE_TAG = "${pkgName}_${fileName}";`,
      isFirstInDir
        ? `// TODO_PERF: optimize hot path in ${pkgName}/${fileName}`
        : `// module status: stable (${pkgName}/${fileName})`,
    ];
    for (let i = 0; i < 28; i++) {
      lines.push(
        `export function handler_${String(i).padStart(2, '0')}(req) { return { pkg: "${pkgName}", idx: ${i}, ok: req !== null }; }`
      );
    }
    return lines.join('\n') + '\n';
  };

  const makeJsonFile = (pkgName, fileName) => {
    const endpoints = [];
    for (let i = 0; i < 18; i++) {
      endpoints.push({
        name: `${pkgName}-ep-${String(i).padStart(2, '0')}`,
        path: `/api/${pkgName}/v1/resource-${i}`,
        timeoutMs: 250 + i * 10,
        retries: (i % 3) + 1,
      });
    }
    return JSON.stringify({ package: pkgName, file: fileName, version: '1.1.0', endpoints }, null, 2) + '\n';
  };

  const makeLogFile = (pkgName, fileName) => {
    const lines = [];
    for (let i = 0; i < 28; i++) {
      const level = i % 9 === 0 ? 'ERROR' : i % 4 === 0 ? 'WARN' : 'INFO';
      const sec = String(i % 60).padStart(2, '0');
      lines.push(
        `2026-12-27T01:00:${sec}Z ${level} ${pkgName}/${fileName} request_id=${pkgName}-${i} latency_ms=${(3.1 + i * 0.4).toFixed(1)} status=200`
      );
    }
    return lines.join('\n') + '\n';
  };

  for (let d = 0; d < dirs; d++) {
    const pkgName = `pkg${String(d).padStart(2, '0')}`;
    for (let f = 0; f < filesPerDir; f++) {
      const idx = String(f).padStart(2, '0');
      if (d === 3 && f === 49) {
        // Exact original copy of pkg03/mod00.js so diff -u works cleanly within exact 500 files
        workspace[`${pkgName}/mod00.js.orig`] = makeJsFile('pkg03', 'mod00.js', true, true);
        continue;
      }
      if (f === 49 || f % 3 === 0) {
        const name = `mod${idx}.js`;
        workspace[`${pkgName}/${name}`] = makeJsFile(pkgName, name, f === 0, d === 3 && f === 0);
      } else if (f % 3 === 1) {
        const name = `cfg${idx}.json`;
        workspace[`${pkgName}/${name}`] = makeJsonFile(pkgName, name);
      } else {
        const name = `app${idx}.log`;
        workspace[`${pkgName}/${name}`] = makeLogFile(pkgName, name);
      }
    }
  }

  let totalBytes = 0;
  for (const content of Object.values(workspace)) {
    totalBytes += Buffer.byteLength(content, 'utf8');
  }
  const targetLineCount = workspace['pkg03/mod00.js'].split('\n').length - 1;

  return {
    workspace,
    fileCount: Object.keys(workspace).length,
    dirCount: dirs,
    totalBytes,
    totalHuman: fmtBytes(totalBytes),
    targetLineCount,
  };
}

function buildLargeVfsCommands(cycles = 5) {
  const singleCycle = [
    { cmd: 'echo ready', kind: 'readOnly', subtype: 'echo' },
    { cmd: 'ls pkg03', kind: 'readOnly', subtype: 'ls' },
    { cmd: "find pkg05 -type f -name '*.js' | sort", kind: 'readOnly', subtype: 'find' },
    { cmd: "grep -rn 'TODO_PERF' pkg00 pkg01 pkg02 | sort", kind: 'readOnly', subtype: 'grep' },
    { cmd: 'wc -l pkg03/mod00.js', kind: 'readOnly', subtype: 'wc' },
    { cmd: "sed -i 's/MARKER_V1/MARKER_V2/g' pkg03/mod00.js", kind: 'edit', subtype: 'sed' },
    { cmd: 'diff -u pkg03/mod00.js.orig pkg03/mod00.js || true', kind: 'readOnly', subtype: 'diff' },
    { cmd: "grep -rn 'MARKER_V2' pkg03 | sort", kind: 'readOnly', subtype: 'grep' },
    { cmd: 'x=41; echo $((x + 1))', kind: 'readOnly', subtype: 'echo' },
    { cmd: "sed -i 's/MARKER_V2/MARKER_V1/g' pkg03/mod00.js", kind: 'edit', subtype: 'sed' },
  ];
  const cmds = [];
  for (let i = 0; i < cycles; i++) {
    cmds.push(...singleCycle);
  }
  return cmds;
}

function assertLargeVfsOutput(engine, stepIdx, stdout, targetLineCount) {
  const mod = stepIdx % 10;
  if (mod === 0 && stdout !== 'ready\n') {
    throw new Error(`${engine} largeVfs step 0 mismatch: ${JSON.stringify(stdout)}`);
  }
  if (mod === 1) {
    const lines = stdout.trim().split('\n').filter(Boolean);
    if (lines.length !== 50 || !lines.includes('mod00.js') || !lines.includes('mod00.js.orig')) {
      throw new Error(`${engine} largeVfs step 1 (ls pkg03) mismatch: got ${lines.length} entries`);
    }
  }
  if (mod === 2) {
    const lines = stdout.trim().split('\n').filter(Boolean);
    if (lines.length !== 18 || lines[0] !== 'pkg05/mod00.js' || lines[17] !== 'pkg05/mod49.js') {
      throw new Error(`${engine} largeVfs step 2 (find pkg05) mismatch: got ${lines.length} entries (${lines[0]}..${lines[lines.length - 1]})`);
    }
  }
  if (mod === 3) {
    const lines = stdout.trim().split('\n').filter(Boolean);
    if (lines.length !== 3 || !lines[0].includes('pkg00/mod00.js:3:') || !lines[2].includes('pkg02/mod00.js:3:')) {
      throw new Error(`${engine} largeVfs step 3 (grep TODO_PERF) mismatch: ${JSON.stringify(stdout)}`);
    }
  }
  if (mod === 4 && stdout.trim() !== `${targetLineCount} pkg03/mod00.js`) {
    throw new Error(`${engine} largeVfs step 4 (wc -l) mismatch: ${JSON.stringify(stdout)}`);
  }
  if (mod === 6 && (!stdout.includes('-export const MODULE_TAG = "MARKER_V1";') || !stdout.includes('+export const MODULE_TAG = "MARKER_V2";'))) {
    throw new Error(`${engine} largeVfs step 6 (diff -u) mismatch: ${JSON.stringify(stdout)}`);
  }
  if (mod === 7) {
    const lines = stdout.trim().split('\n').filter(Boolean);
    if (lines.length !== 1 || !lines[0].includes('pkg03/mod00.js:2:')) {
      throw new Error(`${engine} largeVfs step 7 (grep MARKER_V2) mismatch: ${JSON.stringify(stdout)}`);
    }
  }
  if (mod === 8 && stdout !== '42\n') {
    throw new Error(`${engine} largeVfs step 8 (echo math) mismatch: ${JSON.stringify(stdout)}`);
  }
}

function summarizeLargeVfsRun(seedMs, totalMs, commands, sampleMsByCmd, extra = {}) {
  const readOnlySamples = [];
  const echoOnlySamples = [];
  const editSamples = [];
  for (let i = 0; i < commands.length; i++) {
    const dt = sampleMsByCmd[i];
    if (commands[i].kind === 'edit') {
      editSamples.push(dt);
    } else {
      readOnlySamples.push(dt);
      if (commands[i].subtype === 'echo') echoOnlySamples.push(dt);
    }
  }
  const readOnly = statsUs(readOnlySamples);
  const echoOnly = statsUs(echoOnlySamples);
  const singleFileEdit = statsUs(editSamples);
  return {
    commands: commands.length,
    seedMs: Number(seedMs.toFixed(2)),
    totalMs: Number(totalMs.toFixed(2)),
    opsPerSec: Number((commands.length / (totalMs / 1000)).toFixed(1)),
    readOnlyMedianUs: readOnly.medianUs,
    readOnlyP95Us: readOnly.p95Us,
    echoOnlyMedianUs: echoOnly.medianUs,
    singleFileEditMedianUs: singleFileEdit.medianUs,
    singleFileEditP95Us: singleFileEdit.p95Us,
    ...extra,
  };
}

async function measureLargeVfs(sys, loaded, nativeNapi, hasNdjson, footprint) {
  const spec = buildLargeVfsWorkspace();
  const commands = buildLargeVfsCommands(5); // 50 commands total
  const commandStrings = commands.map((c) => c.cmd);
  const absWorkspace = workspaceToAbsoluteMap(spec.workspace, '/work');
  const fileArray = filesMapToArray(new Map(Object.entries(spec.workspace)));

  // 1. bloodkit Native In-Process N-API (median of 3 passes)
  let bloodkitNativeNapi = null;
  if (nativeNapi) {
    const passes = [];
    for (let pass = 0; pass < 3; pass++) {
      const tSeed0 = performance.now();
      const sess = nativeNapi.createSession({ cwd: '/work', files: fileArray, env: [] });
      const seedMs = performance.now() - tSeed0;
      const perCmd = [];
      const t0 = performance.now();
      for (let i = 0; i < commands.length; i++) {
        const c0 = performance.now();
        const out = sess.execSync(commands[i].cmd);
        perCmd.push(performance.now() - c0);
        if (out.exit_code !== 0) {
          throw new Error(`bloodkit N-API largeVfs failed on '${commands[i].cmd}': ${out.stderr}`);
        }
        assertLargeVfsOutput('bloodkit-native-napi', i, out.stdout, spec.targetLineCount);
      }
      const totalMs = performance.now() - t0;
      sess.closeSync();
      passes.push(summarizeLargeVfsRun(seedMs, totalMs, commands, perCmd));
    }
    passes.sort((a, b) => a.totalMs - b.totalMs);
    bloodkitNativeNapi = passes[1];
  }

  // 2. bloodkit Native --session-ndjson
  let bloodkitNativeSessionNdjson = null;
  if (hasNdjson) {
    const client = await createNdjsonSessionClient();
    const tSeed0 = performance.now();
    await client.send({ op: 'init', cwd: '/work', files: fileArray, env: [] });
    const seedMs = performance.now() - tSeed0;
    const perCmd = [];
    const t0 = performance.now();
    for (let i = 0; i < commands.length; i++) {
      const c0 = performance.now();
      const out = await client.send({ op: 'exec', script: commands[i].cmd, stdin: '' });
      perCmd.push(performance.now() - c0);
      if (out.exit_code !== 0) {
        throw new Error(`bloodkit NDJSON largeVfs failed on '${commands[i].cmd}': ${out.stderr}`);
      }
      assertLargeVfsOutput('bloodkit-native-ndjson', i, out.stdout, spec.targetLineCount);
    }
    const totalMs = performance.now() - t0;
    await client.close();
    bloodkitNativeSessionNdjson = summarizeLargeVfsRun(seedMs, totalMs, commands, perCmd);
  }

  // 3a. bloodkit Wasm Persistent Session — Cold Liftoff (fresh module load)
  const bkWasmRuntime = await BloodkitWasm.load(wasmPath);
  const tWasmSeed0 = performance.now();
  const bkWasmSess = bkWasmRuntime.createSession({ cwd: '/work', files: fileArray, env: [] });
  const wasmSeedMs = performance.now() - tWasmSeed0;
  const wasmPerCmd = [];
  const tWasm0 = performance.now();
  for (let i = 0; i < commands.length; i++) {
    const c0 = performance.now();
    const out = bkWasmSess.execSync(commands[i].cmd);
    wasmPerCmd.push(performance.now() - c0);
    if (out.exit_code !== 0) {
      throw new Error(`bloodkit Wasm session largeVfs failed on '${commands[i].cmd}': ${out.stderr}`);
    }
    assertLargeVfsOutput('bloodkit-wasm-session', i, out.stdout, spec.targetLineCount);
  }
  const wasmTotalMs = performance.now() - tWasm0;
  const wasmLinearAfterBytes = getWasmLinearMemoryBytes(bkWasmRuntime);
  const hasLargeVfsBatch = typeof bkWasmSess.execBatchSync === 'function';
  const hasNativeBatchAbi = Boolean(
    bkWasmRuntime.supportsBatchAbi || bkWasmSess.supportsBatchAbi || footprint.wasmBatchAbi
  );
  bkWasmSess.closeSync();
  const bloodkitWasmSession = summarizeLargeVfsRun(wasmSeedMs, wasmTotalMs, commands, wasmPerCmd, {
    wasmLinearMemoryAfterBytes: wasmLinearAfterBytes,
  });

  // 3b. bloodkit Wasm Persistent Session — V8 TurboFan Pre-Warmed (3 total warmup passes + 60ms settle)
  for (let pass = 0; pass < 2; pass++) {
    const warmupSess = bkWasmRuntime.createSession({ cwd: '/work', files: fileArray, env: [] });
    for (let i = 0; i < commands.length; i++) {
      const out = warmupSess.execSync(commands[i].cmd);
      if (out.exit_code !== 0) {
        throw new Error(`bloodkit Wasm largeVfs warmup pass ${pass} failed on '${commands[i].cmd}': ${out.stderr}`);
      }
    }
    warmupSess.closeSync();
  }
  await sleepMs(100);
  const wasmWarmPasses = [];
  for (let pass = 0; pass < 3; pass++) {
    const tWasmWarmSeed0 = performance.now();
    const bkWasmWarmSess = bkWasmRuntime.createSession({ cwd: '/work', files: fileArray, env: [] });
    const wasmWarmSeedMs = performance.now() - tWasmWarmSeed0;
    const wasmWarmPerCmd = [];
    const tWasmWarm0 = performance.now();
    for (let i = 0; i < commands.length; i++) {
      const c0 = performance.now();
      const out = bkWasmWarmSess.execSync(commands[i].cmd);
      wasmWarmPerCmd.push(performance.now() - c0);
      if (out.exit_code !== 0) {
        throw new Error(`bloodkit Wasm TurboFan largeVfs failed on '${commands[i].cmd}': ${out.stderr}`);
      }
      assertLargeVfsOutput('bloodkit-wasm-session-warm', i, out.stdout, spec.targetLineCount);
    }
    const wasmWarmTotalMs = performance.now() - tWasmWarm0;
    const wasmWarmLinearAfterBytes = getWasmLinearMemoryBytes(bkWasmRuntime);
    bkWasmWarmSess.closeSync();
    wasmWarmPasses.push(
      summarizeLargeVfsRun(wasmWarmSeedMs, wasmWarmTotalMs, commands, wasmWarmPerCmd, {
        warmupPasses: 3,
        liftoffToTurboFanSpeedup: Number((wasmTotalMs / wasmWarmTotalMs).toFixed(2)),
        wasmLinearMemoryAfterBytes: wasmWarmLinearAfterBytes,
      })
    );
  }
  wasmWarmPasses.sort((a, b) => a.totalMs - b.totalMs);
  const bloodkitWasmSessionWarm = wasmWarmPasses[1];

  // 3c. bloodkit Wasm Batch (`execBatchSync`, 1 Wasm boundary crossing for all 50 commands, median of 3 passes)
  let bloodkitWasmBatch = null;
  if (hasLargeVfsBatch) {
    for (let pass = 0; pass < 2; pass++) {
      const batchWarmup = bkWasmRuntime.createSession({ cwd: '/work', files: fileArray, env: [] });
      const warmOuts = batchWarmup.execBatchSync(commandStrings);
      batchWarmup.closeSync();
      if (!Array.isArray(warmOuts) || warmOuts.length !== commands.length) {
        throw new Error(`bloodkit Wasm largeVfs batch warmup returned ${warmOuts?.length} results`);
      }
    }
    await sleepMs(50);
    const batchPasses = [];
    for (let pass = 0; pass < 3; pass++) {
      const tBatchSeed0 = performance.now();
      const batchSess = bkWasmRuntime.createSession({ cwd: '/work', files: fileArray, env: [] });
      const batchSeedMs = performance.now() - tBatchSeed0;
      const tBatch0 = performance.now();
      const batchOuts = batchSess.execBatchSync(commandStrings);
      const batchTotalMs = performance.now() - tBatch0;
      const batchLinearAfterBytes = getWasmLinearMemoryBytes(bkWasmRuntime);
      batchSess.closeSync();
      if (!Array.isArray(batchOuts) || batchOuts.length !== commands.length) {
        throw new Error(`bloodkit Wasm largeVfs batch returned ${batchOuts?.length} results, expected ${commands.length}`);
      }
      for (let i = 0; i < commands.length; i++) {
        const out = batchOuts[i];
        if (out.exit_code !== 0) {
          throw new Error(`bloodkit Wasm largeVfs batch cmd ${i} failed on '${commands[i].cmd}': ${out.stderr}`);
        }
        assertLargeVfsOutput('bloodkit-wasm-batch', i, out.stdout, spec.targetLineCount);
      }
      batchPasses.push({
        commands: commands.length,
        boundaryCrossings: hasNativeBatchAbi ? 1 : commands.length,
        nativeBatchAbi: hasNativeBatchAbi,
        seedMs: Number(batchSeedMs.toFixed(2)),
        totalMs: Number(batchTotalMs.toFixed(2)),
        opsPerSec: Number((commands.length / (batchTotalMs / 1000)).toFixed(1)),
        wasmLinearMemoryAfterBytes: batchLinearAfterBytes,
      });
    }
    batchPasses.sort((a, b) => a.totalMs - b.totalMs);
    bloodkitWasmBatch = batchPasses[1];
  }

  // 4. @everruns/bashkit (Native Rust NAPI-RS)
  let bashkitNapi = null;
  if (loaded.bashkitNapi) {
    const tSeed0 = performance.now();
    const bk = new loaded.bashkitNapi.Bash({ cwd: '/work', files: absWorkspace });
    const seedMs = performance.now() - tSeed0;
    const perCmd = [];
    const t0 = performance.now();
    for (let i = 0; i < commands.length; i++) {
      const c0 = performance.now();
      const out = bk.executeSync(commands[i].cmd);
      perCmd.push(performance.now() - c0);
      if (out.exitCode !== 0) {
        throw new Error(`@everruns/bashkit largeVfs failed on '${commands[i].cmd}': ${out.stderr}`);
      }
      assertLargeVfsOutput('bashkit-napi', i, out.stdout, spec.targetLineCount);
    }
    const totalMs = performance.now() - t0;
    bashkitNapi = summarizeLargeVfsRun(seedMs, totalMs, commands, perCmd, {
      version: loaded.bashkitNapi.version,
    });
  }

  // 5. @everruns/bashkit-wasm (Rust Wasm: initial + apples-to-apples V8 TurboFan pre-warmed)
  let bashkitWasm = null;
  let bashkitWasmWarm = null;
  if (loaded.bashkitWasm) {
    const runBashkitWasmLargeVfsPass = async (engineTag) => {
      const tSeed0 = performance.now();
      const bkw = new loaded.bashkitWasm.Bash({ cwd: '/work', files: absWorkspace });
      const seedMs = performance.now() - tSeed0;
      let asyncFallbacks = 0;
      const perCmd = [];
      const t0 = performance.now();
      for (let i = 0; i < commands.length; i++) {
        const c0 = performance.now();
        let out;
        try {
          out = bkw.executeSync(commands[i].cmd);
        } catch {
          asyncFallbacks++;
          out = await bkw.execute(commands[i].cmd);
        }
        perCmd.push(performance.now() - c0);
        if (out.exitCode !== 0) {
          throw new Error(`@everruns/bashkit-wasm largeVfs failed on '${commands[i].cmd}': ${out.stderr}`);
        }
        assertLargeVfsOutput(engineTag, i, out.stdout, spec.targetLineCount);
      }
      const totalMs = performance.now() - t0;
      return { seedMs, totalMs, perCmd, asyncFallbacks };
    };

    const coldRes = await runBashkitWasmLargeVfsPass('bashkit-wasm');
    bashkitWasm = summarizeLargeVfsRun(coldRes.seedMs, coldRes.totalMs, commands, coldRes.perCmd, {
      version: loaded.bashkitWasm.version,
      asyncFallbacks: coldRes.asyncFallbacks,
    });

    // Apples-to-apples V8 TurboFan warmup (2 more passes = 3 total passes + 60ms settle + fresh instance)
    for (let pass = 0; pass < 2; pass++) {
      await runBashkitWasmLargeVfsPass('bashkit-wasm-warmup');
    }
    await sleepMs(60);
    const warmRes = await runBashkitWasmLargeVfsPass('bashkit-wasm-warm');
    bashkitWasmWarm = summarizeLargeVfsRun(warmRes.seedMs, warmRes.totalMs, commands, warmRes.perCmd, {
      version: loaded.bashkitWasm.version,
      warmupPasses: 3,
      asyncFallbacks: warmRes.asyncFallbacks,
      liftoffToTurboFanSpeedup: Number((coldRes.totalMs / warmRes.totalMs).toFixed(2)),
    });
  }

  // 6. just-bash (TypeScript / Node)
  let justBash = null;
  if (loaded.justBash) {
    const tSeed0 = performance.now();
    const jb = new loaded.justBash.Bash({ cwd: '/work', files: absWorkspace });
    const seedMs = performance.now() - tSeed0;
    const perCmd = [];
    const t0 = performance.now();
    for (let i = 0; i < commands.length; i++) {
      const c0 = performance.now();
      const out = await jb.exec(commands[i].cmd);
      perCmd.push(performance.now() - c0);
      if (out.exitCode !== 0) {
        throw new Error(`just-bash largeVfs failed on '${commands[i].cmd}': ${out.stderr}`);
      }
      assertLargeVfsOutput('just-bash', i, out.stdout, spec.targetLineCount);
    }
    const totalMs = performance.now() - t0;
    justBash = summarizeLargeVfsRun(seedMs, totalMs, commands, perCmd, {
      version: loaded.justBash.version,
    });
  }

  // 7. gbash persistent JSON-RPC server (ewhauser/gbash, Go sandbox built on mvdan/sh, in-memory overlay)
  let gbashServer = null;
  if (sys.competitors.gbash) {
    const dir = mkdtempSync(join(os.tmpdir(), 'bloodkit-bench-gbash-lvfs-'));
    try {
      for (const [rel, content] of Object.entries(spec.workspace)) {
        const full = join(dir, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
      }
      const gClient = await createGbashServerClient(sys.competitors.gbash.path, ['--root', dir]);
      try {
        const tSeed0 = performance.now();
        const created = await gClient.rpc('session.create', {});
        const sid = created.session.session_id;
        const seedMs = performance.now() - tSeed0;
        const perCmd = [];
        const t0 = performance.now();
        for (let i = 0; i < commands.length; i++) {
          const c0 = performance.now();
          const out = await gClient.rpc('session.exec', {
            session_id: sid,
            work_dir: '/home/agent/project',
            script: commands[i].cmd,
          });
          perCmd.push(performance.now() - c0);
          if (out.exit_code !== 0) {
            throw new Error(`gbash server largeVfs failed on '${commands[i].cmd}': ${out.stderr}`);
          }
          assertLargeVfsOutput('gbash-server', i, out.stdout, spec.targetLineCount);
        }
        const totalMs = performance.now() - t0;
        gbashServer = summarizeLargeVfsRun(seedMs, totalMs, commands, perCmd, {
          version: sys.competitors.gbash.version,
        });
      } finally {
        await gClient.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  return {
    fileCount: spec.fileCount,
    dirCount: spec.dirCount,
    totalBytes: spec.totalBytes,
    totalHuman: spec.totalHuman,
    commandsCount: commands.length,
    bloodkitNativeNapi,
    bloodkitNativeSessionNdjson,
    bloodkitWasmSession,
    bloodkitWasmSessionWarm,
    bloodkitWasmBatch,
    bashkitNapi,
    bashkitWasm,
    bashkitWasmWarm,
    justBash,
    gbashServer,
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

function measureMemory(wasmBytes, sys, loaded, nativeNapi, agentLoop) {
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

  // Fresh Node isolate Peak RSS for bloodkit Native N-API
  let bloodkitNativeNapiNodeRss = null;
  if (nativeNapi) {
    bloodkitNativeNapiNodeRss = measurePeakRssForCommand(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
          import { createRequire } from 'node:module';
          import { pathToFileURL } from 'node:url';
          const req = JSON.parse(process.argv[1]);
          const wrapperPath = process.argv[2];
          const addonPath = process.argv[3];
          let done = false;
          if (wrapperPath) {
            const mod = await import(pathToFileURL(wrapperPath).href);
            const factory = mod.createNapiSession || mod.createNativeSession || mod.createSession || mod.default?.createNapiSession || mod.default?.createNativeSession || mod.default?.createSession;
            const Cls = mod.NativeNapiSession || mod.NativeBloodkitSession || mod.BloodkitNativeSession || mod.NativeSession || (typeof mod.default === 'function' ? mod.default : null);
            if (factory || Cls) {
              const s = factory ? factory({ cwd: req.cwd, files: req.files, env: [] }) : (Cls.create ? Cls.create({ cwd: req.cwd, files: req.files, env: [] }) : new Cls({ cwd: req.cwd, files: req.files, env: [] }));
              const out = typeof s.execSync === 'function' ? s.execSync(req.script) : s.exec(req.script);
              if (typeof s.closeSync === 'function') s.closeSync();
              else if (typeof s.close === 'function') s.close();
              else if (typeof s.destroy === 'function') s.destroy();
              if ((out.exit_code ?? out.exitCode) !== 0) process.exit(2);
              done = true;
            }
          }
          if (!done && addonPath) {
            const r = createRequire(import.meta.url);
            const addon = r(addonPath);
            const h = addon.createSession(JSON.stringify({ cwd: req.cwd, files: req.files, env: [] }));
            const out = addon.execRaw(h, req.script, '');
            if (typeof addon.destroySession === 'function') addon.destroySession(h);
            if (out instanceof Uint8Array || Buffer.isBuffer(out)) {
              const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
              if (dv.getInt32(0, true) !== 0) process.exit(2);
            } else if ((out.exit_code ?? out.exitCode) !== 0) {
              process.exit(2);
            }
            done = true;
          }
          if (!done) process.exit(2);
        `,
        sampleReq,
        nativeNapi.wrapperPath || '',
        nativeNapi.addonPath || '',
      ]
    );
  }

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

  const gbashCliRss = sys.competitors.gbash
    ? measurePeakRssForCommand(sys.competitors.gbash.path, ['-c', 'x=41; echo $((x + 1))'])
    : null;
  const brushCliRss = sys.competitors.brush
    ? measurePeakRssForCommand(sys.competitors.brush.path, ['-c', 'x=41; echo $((x + 1))'])
    : null;
  const goshCliRss = sys.competitors.gosh
    ? measurePeakRssForCommand(sys.competitors.gosh.path, ['-c', 'x=41; echo $((x + 1))'])
    : null;
  const dashCliRss = sys.competitors.dash
    ? measurePeakRssForCommand(sys.competitors.dash.path, ['-c', 'x=41; echo $((x + 1))'])
    : null;
  const zshCliRss = sys.competitors.zsh
    ? measurePeakRssForCommand(sys.competitors.zsh.path, ['-c', 'x=41; echo $((x + 1))'])
    : null;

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
    gbashCliPeakRss: gbashCliRss,
    brushCliPeakRss: brushCliRss,
    goshCliPeakRss: goshCliRss,
    dashCliPeakRss: dashCliRss,
    zshCliPeakRss: zshCliRss,
    nodeBaselinePeakRss: nodeBaselineRss,
    bloodkitNativeNapiNodePeakRss: bloodkitNativeNapiNodeRss,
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

function computeWasmToNativeRatios(warmLatency, agentLoop, largeVfs) {
  const safeRatio = (wasmVal, nativeVal) => {
    if (!wasmVal || !nativeVal || nativeVal <= 0) return null;
    return Number((wasmVal / nativeVal).toFixed(2));
  };
  return {
    warmSingleCmd: {
      coldLiftoffVsNativeNapi: safeRatio(
        warmLatency.bloodkitWasmSession?.medianMs,
        warmLatency.bloodkitNativeNapi?.medianMs
      ),
      warmTurboFanVsNativeNapi: safeRatio(
        warmLatency.bloodkitWasmSessionWarm?.medianMs,
        warmLatency.bloodkitNativeNapi?.medianMs
      ),
      liftoffToTurboFanSpeedup: safeRatio(
        warmLatency.bloodkitWasmSession?.medianMs,
        warmLatency.bloodkitWasmSessionWarm?.medianMs
      ),
    },
    agentLoop100: {
      coldLiftoffVsNativeNapi: safeRatio(
        agentLoop.bloodkitWasmSession?.totalMs,
        agentLoop.bloodkitNativeNapi?.totalMs
      ),
      warmTurboFanVsNativeNapi: safeRatio(
        agentLoop.bloodkitWasmSessionWarm?.totalMs,
        agentLoop.bloodkitNativeNapi?.totalMs
      ),
      batchVsNativeNapi: safeRatio(
        agentLoop.bloodkitWasmBatch?.totalMs,
        agentLoop.bloodkitNativeNapi?.totalMs
      ),
      liftoffToTurboFanSpeedup: agentLoop.bloodkitWasmSessionWarm?.liftoffToTurboFanSpeedup ?? null,
    },
    largeVfs500: {
      coldLiftoffVsNativeNapi: safeRatio(
        largeVfs.bloodkitWasmSession?.totalMs,
        largeVfs.bloodkitNativeNapi?.totalMs
      ),
      warmTurboFanVsNativeNapi: safeRatio(
        largeVfs.bloodkitWasmSessionWarm?.totalMs,
        largeVfs.bloodkitNativeNapi?.totalMs
      ),
      batchVsNativeNapi: safeRatio(
        largeVfs.bloodkitWasmBatch?.totalMs,
        largeVfs.bloodkitNativeNapi?.totalMs
      ),
      liftoffToTurboFanSpeedup: largeVfs.bloodkitWasmSessionWarm?.liftoffToTurboFanSpeedup ?? null,
    },
  };
}

function renderMarkdown(results) {
  const { system, config, footprint, coldStart, warmLatency, agentLoop, largeVfs, memory, wasmtimeAot, wasmToNativeRatios } = results;
  const wasmAbiTags = [
    config.wasmBinaryAbiDetected ? 'Binary' : 'JSON',
    config.wasmU32AbiDetected ? 'u32' : null,
    config.wasmBatchAbiDetected ? 'Batch' : null,
  ].filter(Boolean).join('+');
  const wasmSessionLabel = `**bloodkit Wasm** (Cold Liftoff, ${wasmAbiTags}, 0 imports)`;
  const wasmSessionWarmLabel = `**bloodkit Wasm** (Warm V8 TurboFan, ${wasmAbiTags}, 0 imports)`;
  const wasmBatchLabel = agentLoop.bloodkitWasmBatch?.nativeBatchAbi
    ? `**bloodkit Wasm** (Warm TurboFan Batch ABI, 1 call, 0 imports)`
    : `**bloodkit Wasm** (Warm TurboFan \`execBatchSync\` fallback, 0 imports)`;

  const lines = [];
  lines.push('### bloodkit Head-to-Head Benchmark Results');
  lines.push('');
  const verTags = [
    `bloodkit v${system.bloodkitVersion}`,
    `profile: ${config.buildProfile}`,
    `Wasm ABIs: ${wasmAbiTags}`,
    config.nativeNapiDetected ? 'Native N-API: active' : null,
    wasmtimeAot ? `Wasmtime AOT: ${wasmtimeAot.wasmtimeVersion.split(' ')[1] || 'active'}` : null,
    system.competitors.justBash ? `just-bash@${system.competitors.justBash.version}` : null,
    system.competitors.bashkitNapi ? `@everruns/bashkit@${system.competitors.bashkitNapi.version}` : null,
    system.competitors.bashkitWasm ? `@everruns/bashkit-wasm@${system.competitors.bashkitWasm.version}` : null,
    system.competitors.bashkitCli ? `bashkit-cli (${system.competitors.bashkitCli.version})` : null,
    system.competitors.gbash ? `${system.competitors.gbash.version}` : null,
    system.competitors.brush ? `${system.competitors.brush.version}` : null,
    system.competitors.gosh ? `${system.competitors.gosh.version}` : null,
    system.competitors.docker ? `Docker ${system.competitors.docker.dockerVersion} (${system.competitors.docker.image})` : null,
    system.competitors.dash ? 'dash' : null,
    system.competitors.zsh ? system.competitors.zsh.version.split('(')[0].trim() : null,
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
    let imp = '—';
    if (name.endsWith('.wasm')) {
      imp = `**${footprint.wasmImports}** (${footprint.wasmExports} exports, ${wasmAbiTags})`;
    } else if (name.endsWith('.cwasm')) {
      imp = 'Wasmtime AOT (Cranelift -O opt-level=2)';
    } else if (name.endsWith('.node')) {
      imp = 'Native N-API addon';
    }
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
  if (footprint.competitors.gbash) {
    const gb = footprint.competitors.gbash;
    const baseNote = gb.baseRawHuman ? ` (base: ${gb.baseRawHuman})` : '';
    lines.push(
      `| \`gbash\` (${gb.version}, Go / \`mvdan/sh\`)${baseNote} | ${gb.rawHuman} | — | — | Native Go CLI / RPC server |`
    );
  }
  if (footprint.competitors.brush) {
    lines.push(
      `| \`brush\` (${footprint.competitors.brush.version}, Rust) | ${footprint.competitors.brush.rawHuman} | — | — | Native Rust shell |`
    );
  }
  if (footprint.competitors.gosh) {
    lines.push(
      `| \`gosh\` (${footprint.competitors.gosh.version}, Go) | ${footprint.competitors.gosh.rawHuman} | — | — | Native Go shell |`
    );
  }
  if (footprint.competitors.docker) {
    const dk = footprint.competitors.docker;
    lines.push(
      `| Docker image \`${dk.image}\` | ${dk.imageHuman} | — | — | Linux OCI container image |`
    );
  }
  lines.push('');

  lines.push('#### 2. Cold Start & Warm Single-Command Latency');
  lines.push('');
  lines.push('| Engine | Fresh Sandbox / Spawn Median | Cold Load + 1st Run (Fresh Isolate) | Warm Median (100 runs) | Warm p95 |');
  lines.push('|---|---:|---:|---:|---:|');
  if (coldStart.bloodkitNativeNapiFreshSession && warmLatency.bloodkitNativeNapi) {
    lines.push(
      `| **bloodkit Native** (In-Process N-API) | **${fmtMs(coldStart.bloodkitNativeNapiFreshSession.medianMs)}** | **${fmtMs(coldStart.bloodkitNativeNapiColdImportAndRun.medianMs)}** | **${fmtMs(warmLatency.bloodkitNativeNapi.medianMs)}** | **${fmtMs(warmLatency.bloodkitNativeNapi.p95Ms)}** |`
    );
  }
  if (warmLatency.bloodkitNativeSessionNdjson) {
    lines.push(
      `| **bloodkit Native** (\`--session-ndjson\`) | ${fmtMs(coldStart.bloodkitNativeJsonStdio.medianMs)} | ${fmtMs(coldStart.bloodkitNativeJsonStdio.medianMs)} | **${fmtMs(warmLatency.bloodkitNativeSessionNdjson.medianMs)}** | **${fmtMs(warmLatency.bloodkitNativeSessionNdjson.p95Ms)}** |`
    );
  }
  if (warmLatency.bloodkitWasmSessionWarm) {
    lines.push(
      `| ${wasmSessionWarmLabel} | **${fmtMs(coldStart.bloodkitWasmInstantiateAndRun.medianMs)}** | **${fmtMs(coldStart.bloodkitWasmColdCompileAndRun.medianMs)}** | **${fmtMs(warmLatency.bloodkitWasmSessionWarm.medianMs)}** | **${fmtMs(warmLatency.bloodkitWasmSessionWarm.p95Ms)}** |`
    );
  }
  lines.push(
    `| ${wasmSessionLabel} | **${fmtMs(coldStart.bloodkitWasmInstantiateAndRun.medianMs)}** | **${fmtMs(coldStart.bloodkitWasmColdCompileAndRun.medianMs)}** | ${fmtMs(warmLatency.bloodkitWasmSession.medianMs)} | ${fmtMs(warmLatency.bloodkitWasmSession.p95Ms)} |`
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
  if (coldStart.bashkitWasmFreshInstance && warmLatency.bashkitWasmInProcessWarm) {
    lines.push(
      `| \`@everruns/bashkit-wasm\` (Warm V8 TurboFan) | ${fmtMs(coldStart.bashkitWasmFreshInstance.medianMs)} | ${fmtMs(coldStart.bashkitWasmColdInitAndRun.medianMs)} | ${fmtMs(warmLatency.bashkitWasmInProcessWarm.medianMs)} | ${fmtMs(warmLatency.bashkitWasmInProcessWarm.p95Ms)} |`
    );
  }
  if (coldStart.bashkitWasmFreshInstance && warmLatency.bashkitWasmInProcess) {
    lines.push(
      `| \`@everruns/bashkit-wasm\` (Cold Liftoff) | ${fmtMs(coldStart.bashkitWasmFreshInstance.medianMs)} | ${fmtMs(coldStart.bashkitWasmColdInitAndRun.medianMs)} | ${fmtMs(warmLatency.bashkitWasmInProcess.medianMs)} | ${fmtMs(warmLatency.bashkitWasmInProcess.p95Ms)} |`
    );
  }
  if (coldStart.justBashFreshInstance && warmLatency.justBashInProcess) {
    lines.push(
      `| \`just-bash\` (TypeScript / Node) | ${fmtMs(coldStart.justBashFreshInstance.medianMs)} | ${fmtMs(coldStart.justBashColdImportAndRun.medianMs)} | ${fmtMs(warmLatency.justBashInProcess.medianMs)} | ${fmtMs(warmLatency.justBashInProcess.p95Ms)} |`
    );
  }
  if (coldStart.bashkitCli) {
    const bkWarm = warmLatency.bashkitCli ? fmtMs(warmLatency.bashkitCli.medianMs) : '—';
    const bkP95 = warmLatency.bashkitCli ? fmtMs(warmLatency.bashkitCli.p95Ms) : '—';
    lines.push(
      `| \`bashkit -c\` (Native CLI) | ${fmtMs(coldStart.bashkitCli.medianMs)} | ${fmtMs(coldStart.bashkitCli.medianMs)} | ${bkWarm} | ${bkP95} |`
    );
  }
  if (coldStart.gbashServerFreshSession && warmLatency.gbashServerSession) {
    lines.push(
      `| \`gbash --server\` (Go JSON-RPC session) | ${fmtMs(coldStart.gbashServerFreshSession.medianMs)} | ${fmtMs(coldStart.gbashCli.medianMs)} | ${fmtMs(warmLatency.gbashServerSession.medianMs)} | ${fmtMs(warmLatency.gbashServerSession.p95Ms)} |`
    );
  }
  if (coldStart.dashCli && warmLatency.dashCli) {
    lines.push(
      `| System \`dash -c\` (POSIX OS shell) | ${fmtMs(coldStart.dashCli.medianMs)} | ${fmtMs(coldStart.dashCli.medianMs)} | ${fmtMs(warmLatency.dashCli.medianMs)} | ${fmtMs(warmLatency.dashCli.p95Ms)} |`
    );
  }
  if (coldStart.zshCli && warmLatency.zshCli) {
    lines.push(
      `| System \`zsh -c\` (macOS default shell) | ${fmtMs(coldStart.zshCli.medianMs)} | ${fmtMs(coldStart.zshCli.medianMs)} | ${fmtMs(warmLatency.zshCli.medianMs)} | ${fmtMs(warmLatency.zshCli.p95Ms)} |`
    );
  }
  if (coldStart.brushCli && warmLatency.brushCli) {
    lines.push(
      `| \`brush -c\` (Rust Bash shell) | ${fmtMs(coldStart.brushCli.medianMs)} | ${fmtMs(coldStart.brushCli.medianMs)} | ${fmtMs(warmLatency.brushCli.medianMs)} | ${fmtMs(warmLatency.brushCli.p95Ms)} |`
    );
  }
  if (coldStart.goshCli && warmLatency.goshCli) {
    lines.push(
      `| \`gosh -c\` (Go \`mvdan/sh\`) | ${fmtMs(coldStart.goshCli.medianMs)} | ${fmtMs(coldStart.goshCli.medianMs)} | ${fmtMs(warmLatency.goshCli.medianMs)} | ${fmtMs(warmLatency.goshCli.p95Ms)} |`
    );
  }
  lines.push(
    `| System \`GNU bash -c\` | ${fmtMs(coldStart.systemBashCli.medianMs)} | ${fmtMs(coldStart.systemBashCli.medianMs)} | ${fmtMs(warmLatency.systemBashCli.medianMs)} | ${fmtMs(warmLatency.systemBashCli.p95Ms)} |`
  );
  if (coldStart.dockerExecPersistent && warmLatency.dockerExecPersistent) {
    lines.push(
      `| Docker persistent (\`docker exec\`) | ${fmtMs(coldStart.dockerExecPersistent.medianMs)} | ${fmtMs(coldStart.dockerColdContainer.medianMs)} | ${fmtMs(warmLatency.dockerExecPersistent.medianMs)} | ${fmtMs(warmLatency.dockerExecPersistent.p95Ms)} |`
    );
  }
  if (coldStart.dockerColdContainer) {
    lines.push(
      `| Docker cold container (\`docker run --rm\`) | ${fmtMs(coldStart.dockerColdContainer.medianMs)} | ${fmtMs(coldStart.dockerColdContainer.medianMs)} | — | — |`
    );
  }
  lines.push('');

  lines.push('#### 3. 100-Command AI Agent Edit Loop (`find`, `grep`, `sed -i`, `awk`, `jq`, `sort|uniq`, `diff -u`)');
  lines.push('');
  lines.push('| Engine | Total (100 cmds) | Throughput | Speedup vs System `bash` | Wasm / Native Ratio |');
  lines.push('|---|---:|---:|---:|---:|');
  const bashMs = agentLoop.systemBash.totalMs;
  const nativeNapiLoopMs = agentLoop.bloodkitNativeNapi?.totalMs ?? null;
  const ratio = (ms) => `${(bashMs / ms).toFixed(2)}×`;
  const vsNative = (ms) => (nativeNapiLoopMs ? `${(ms / nativeNapiLoopMs).toFixed(2)}×` : '—');
  if (agentLoop.bloodkitNativeNapi) {
    lines.push(
      `| **bloodkit Native** (In-Process N-API) | **${fmtMs(agentLoop.bloodkitNativeNapi.totalMs)}** | **${agentLoop.bloodkitNativeNapi.opsPerSec} ops/s** | **${ratio(agentLoop.bloodkitNativeNapi.totalMs)}** | **1.00×** |`
    );
  }
  if (agentLoop.bloodkitWasmBatch) {
    lines.push(
      `| ${wasmBatchLabel} | **${fmtMs(agentLoop.bloodkitWasmBatch.totalMs)}** | **${agentLoop.bloodkitWasmBatch.opsPerSec} ops/s** | **${ratio(agentLoop.bloodkitWasmBatch.totalMs)}** | **${vsNative(agentLoop.bloodkitWasmBatch.totalMs)}** |`
    );
  }
  if (agentLoop.bloodkitWasmSessionWarm) {
    lines.push(
      `| ${wasmSessionWarmLabel} | **${fmtMs(agentLoop.bloodkitWasmSessionWarm.totalMs)}** | **${agentLoop.bloodkitWasmSessionWarm.opsPerSec} ops/s** | **${ratio(agentLoop.bloodkitWasmSessionWarm.totalMs)}** | **${vsNative(agentLoop.bloodkitWasmSessionWarm.totalMs)}** |`
    );
  }
  if (agentLoop.bloodkitNativeSessionNdjson) {
    lines.push(
      `| **bloodkit Native** (\`--session-ndjson\`) | **${fmtMs(agentLoop.bloodkitNativeSessionNdjson.totalMs)}** | **${agentLoop.bloodkitNativeSessionNdjson.opsPerSec} ops/s** | **${ratio(agentLoop.bloodkitNativeSessionNdjson.totalMs)}** | ${vsNative(agentLoop.bloodkitNativeSessionNdjson.totalMs)} |`
    );
  }
  lines.push(
    `| ${wasmSessionLabel} | ${fmtMs(agentLoop.bloodkitWasmSession.totalMs)} | ${agentLoop.bloodkitWasmSession.opsPerSec} ops/s | ${ratio(agentLoop.bloodkitWasmSession.totalMs)} | ${vsNative(agentLoop.bloodkitWasmSession.totalMs)} |`
  );
  lines.push(
    `| **bloodkit Wasm** (stateless \`run_json\`) | ${fmtMs(agentLoop.bloodkitWasmStateless.totalMs)} | ${agentLoop.bloodkitWasmStateless.opsPerSec} ops/s | ${ratio(agentLoop.bloodkitWasmStateless.totalMs)} | ${vsNative(agentLoop.bloodkitWasmStateless.totalMs)} |`
  );
  if (agentLoop.bashkitNapi) {
    lines.push(
      `| \`@everruns/bashkit\` (Native Rust NAPI-RS) | ${fmtMs(agentLoop.bashkitNapi.totalMs)} | ${agentLoop.bashkitNapi.opsPerSec} ops/s | ${ratio(agentLoop.bashkitNapi.totalMs)} | — |`
    );
  }
  if (agentLoop.bashkitWasmWarm) {
    lines.push(
      `| \`@everruns/bashkit-wasm\` (Warm V8 TurboFan) | ${fmtMs(agentLoop.bashkitWasmWarm.totalMs)} | ${agentLoop.bashkitWasmWarm.opsPerSec} ops/s | ${ratio(agentLoop.bashkitWasmWarm.totalMs)} | — |`
    );
  }
  if (agentLoop.bashkitWasm) {
    lines.push(
      `| \`@everruns/bashkit-wasm\` (Cold Liftoff) | ${fmtMs(agentLoop.bashkitWasm.totalMs)} | ${agentLoop.bashkitWasm.opsPerSec} ops/s | ${ratio(agentLoop.bashkitWasm.totalMs)} | — |`
    );
  }
  if (agentLoop.justBash) {
    lines.push(
      `| \`just-bash\` (TypeScript / Node) | ${fmtMs(agentLoop.justBash.totalMs)} | ${agentLoop.justBash.opsPerSec} ops/s | ${ratio(agentLoop.justBash.totalMs)} | — |`
    );
  }
  if (agentLoop.gbashServer) {
    lines.push(
      `| \`gbash --server\` (Go \`mvdan/sh\` JSON-RPC) | ${fmtMs(agentLoop.gbashServer.totalMs)} | ${agentLoop.gbashServer.opsPerSec} ops/s | ${ratio(agentLoop.gbashServer.totalMs)} | — |`
    );
  }
  lines.push(
    `| **bloodkit Native** (\`--json-stdio\`, process/cmd) | ${fmtMs(agentLoop.bloodkitNativeJsonStdio.totalMs)} | ${agentLoop.bloodkitNativeJsonStdio.opsPerSec} ops/s | ${ratio(agentLoop.bloodkitNativeJsonStdio.totalMs)} | — |`
  );
  if (agentLoop.dashCli) {
    lines.push(
      `| System \`dash\` (POSIX OS shell, disk workspace) | ${fmtMs(agentLoop.dashCli.totalMs)} | ${agentLoop.dashCli.opsPerSec} ops/s | ${ratio(agentLoop.dashCli.totalMs)} | — |`
    );
  }
  if (agentLoop.zshCli) {
    lines.push(
      `| System \`zsh\` (macOS default shell, disk workspace) | ${fmtMs(agentLoop.zshCli.totalMs)} | ${agentLoop.zshCli.opsPerSec} ops/s | ${ratio(agentLoop.zshCli.totalMs)} | — |`
    );
  }
  if (agentLoop.brushCli) {
    lines.push(
      `| \`brush\` (Rust Bash shell, disk workspace) | ${fmtMs(agentLoop.brushCli.totalMs)} | ${agentLoop.brushCli.opsPerSec} ops/s | ${ratio(agentLoop.brushCli.totalMs)} | — |`
    );
  }
  if (agentLoop.goshCli) {
    lines.push(
      `| \`gosh\` (Go \`mvdan/sh\`, disk workspace) | ${fmtMs(agentLoop.goshCli.totalMs)} | ${agentLoop.goshCli.opsPerSec} ops/s | ${ratio(agentLoop.goshCli.totalMs)} | — |`
    );
  }
  lines.push(
    `| System \`GNU bash\` (disk temp workspace) | ${fmtMs(agentLoop.systemBash.totalMs)} | ${agentLoop.systemBash.opsPerSec} ops/s | 1.00× | — |`
  );
  if (agentLoop.dockerExec) {
    lines.push(
      `| Docker persistent container (\`docker exec\`) | ${fmtMs(agentLoop.dockerExec.totalMs)} | ${agentLoop.dockerExec.opsPerSec} ops/s | ${ratio(agentLoop.dockerExec.totalMs)} | — |`
    );
  }
  lines.push('');

  lines.push(`#### 4. Large-VFS Scaling (${largeVfs.fileCount} files, ${largeVfs.totalHuman} virtual repo, ${largeVfs.commandsCount} cmds)`);
  lines.push('');
  lines.push('| Engine | Read-Only `echo` Median | Read-Only Mix Median | Single-File `sed -i` Median | Total (50 cmds) | Throughput | Wasm / Native |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|');
  const nativeNapiLargeMs = largeVfs.bloodkitNativeNapi?.totalMs ?? null;
  const vsNativeLarge = (ms) => (nativeNapiLargeMs ? `${(ms / nativeNapiLargeMs).toFixed(2)}×` : '—');
  const pushLargeVfsRow = (label, r, bold = false, showRatio = false) => {
    if (!r) return;
    const b = (s) => (bold ? `**${s}**` : s);
    const echoStr = r.echoOnlyMedianUs != null ? b(fmtUs(r.echoOnlyMedianUs)) : '— (batch)';
    const roStr = r.readOnlyMedianUs != null ? b(fmtUs(r.readOnlyMedianUs)) : '— (batch)';
    const editStr = r.singleFileEditMedianUs != null ? b(fmtUs(r.singleFileEditMedianUs)) : '— (batch)';
    const ratioStr = showRatio ? b(vsNativeLarge(r.totalMs)) : '—';
    lines.push(
      `| ${label} | ${echoStr} | ${roStr} | ${editStr} | ${b(fmtMs(r.totalMs))} | ${b(`${r.opsPerSec} ops/s`)} | ${ratioStr} |`
    );
  };
  pushLargeVfsRow('**bloodkit Native** (In-Process N-API)', largeVfs.bloodkitNativeNapi, true, true);
  pushLargeVfsRow('**bloodkit Native** (`--session-ndjson`)', largeVfs.bloodkitNativeSessionNdjson, true, true);
  if (largeVfs.bloodkitWasmBatch) {
    const lvBatchLabel = largeVfs.bloodkitWasmBatch.nativeBatchAbi
      ? '**bloodkit Wasm** (Warm TurboFan Batch ABI, 1 call)'
      : '**bloodkit Wasm** (Warm TurboFan `execBatchSync` fallback)';
    pushLargeVfsRow(lvBatchLabel, largeVfs.bloodkitWasmBatch, true, true);
  }
  pushLargeVfsRow(wasmSessionWarmLabel, largeVfs.bloodkitWasmSessionWarm, true, true);
  pushLargeVfsRow(wasmSessionLabel, largeVfs.bloodkitWasmSession, false, true);
  pushLargeVfsRow('`@everruns/bashkit` (Native Rust NAPI-RS)', largeVfs.bashkitNapi, false, false);
  pushLargeVfsRow('`@everruns/bashkit-wasm` (Warm V8 TurboFan)', largeVfs.bashkitWasmWarm, false, false);
  pushLargeVfsRow('`@everruns/bashkit-wasm` (Cold Liftoff)', largeVfs.bashkitWasm, false, false);
  pushLargeVfsRow('`just-bash` (TypeScript / Node)', largeVfs.justBash, false, false);
  pushLargeVfsRow('`gbash --server` (Go `mvdan/sh` JSON-RPC)', largeVfs.gbashServer, false, false);
  lines.push('');

  lines.push('#### 5. Peak Memory Footprint');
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
  if (memory.gbashCliPeakRss) {
    lines.push(`| \`gbash -c\` (standalone) | Peak RSS | ${memory.gbashCliPeakRss.mib} MiB |`);
  }
  if (memory.brushCliPeakRss) {
    lines.push(`| \`brush -c\` (standalone) | Peak RSS | ${memory.brushCliPeakRss.mib} MiB |`);
  }
  if (memory.goshCliPeakRss) {
    lines.push(`| \`gosh -c\` (standalone) | Peak RSS | ${memory.goshCliPeakRss.mib} MiB |`);
  }
  if (memory.dashCliPeakRss) {
    lines.push(`| System \`dash -c\` (standalone) | Peak RSS | ${memory.dashCliPeakRss.mib} MiB |`);
  }
  if (memory.zshCliPeakRss) {
    lines.push(`| System \`zsh -c\` (standalone) | Peak RSS | ${memory.zshCliPeakRss.mib} MiB |`);
  }
  if (memory.nodeBaselinePeakRss) {
    lines.push(`| Node.js ${system.nodeVersion} empty process (baseline) | Peak RSS | ${memory.nodeBaselinePeakRss.mib} MiB |`);
  }
  if (memory.bloodkitNativeNapiNodePeakRss) {
    lines.push(`| **bloodkit Native (N-API)** inside Node.js (fresh isolate) | Peak RSS | **${memory.bloodkitNativeNapiNodePeakRss.mib} MiB** |`);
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

  if (wasmToNativeRatios) {
    const fmtR = (r) => (r != null ? `${r.toFixed(2)}×` : '—');
    const fmtRB = (r) => (r != null ? `**${r.toFixed(2)}×**` : '—');
    lines.push('#### 6. Wasm / Native Ratio & Liftoff → TurboFan Tier-Up Summary');
    lines.push('');
    lines.push('| Workload | Cold Liftoff Wasm / Native | Warm TurboFan Wasm / Native | Batch Wasm / Native | Liftoff → TurboFan Speedup |');
    lines.push('|---|---:|---:|---:|---:|');
    lines.push(
      `| Warm Single-Cmd Latency | ${fmtR(wasmToNativeRatios.warmSingleCmd.coldLiftoffVsNativeNapi)} | ${fmtRB(wasmToNativeRatios.warmSingleCmd.warmTurboFanVsNativeNapi)} | — | ${fmtRB(wasmToNativeRatios.warmSingleCmd.liftoffToTurboFanSpeedup)} |`
    );
    lines.push(
      `| 100-Cmd AI Agent Edit Loop | ${fmtR(wasmToNativeRatios.agentLoop100.coldLiftoffVsNativeNapi)} | ${fmtRB(wasmToNativeRatios.agentLoop100.warmTurboFanVsNativeNapi)} | ${fmtRB(wasmToNativeRatios.agentLoop100.batchVsNativeNapi)} | ${fmtRB(wasmToNativeRatios.agentLoop100.liftoffToTurboFanSpeedup)} |`
    );
    lines.push(
      `| 500-File Large-VFS (50 cmds) | ${fmtR(wasmToNativeRatios.largeVfs500.coldLiftoffVsNativeNapi)} | ${fmtRB(wasmToNativeRatios.largeVfs500.warmTurboFanVsNativeNapi)} | ${fmtRB(wasmToNativeRatios.largeVfs500.batchVsNativeNapi)} | ${fmtRB(wasmToNativeRatios.largeVfs500.liftoffToTurboFanSpeedup)} |`
    );
    lines.push('');
  }

  if (wasmtimeAot) {
    lines.push(`#### 7. Wasmtime AOT (\`.cwasm\`) — ${wasmtimeAot.wasmtimeVersion}`);
    lines.push('');
    lines.push('| Metric | Value |');
    lines.push('|---|---:|');
    lines.push(
      `| \`.cwasm\` AOT Artifact (\`-O ${wasmtimeAot.optLevel}\`) | **${wasmtimeAot.cwasmArtifact.rawHuman}** raw / ${wasmtimeAot.cwasmArtifact.gzipHuman} gzip / ${wasmtimeAot.cwasmArtifact.brotliHuman} br (${wasmtimeAot.cwasmArtifact.expansionRatio}× of \`.wasm\`) |`
    );
    lines.push(
      `| \`wasmtime compile -O ${wasmtimeAot.optLevel}\` Median | **${fmtMs(wasmtimeAot.compileMs.medianMs)}** (${wasmtimeAot.compileMs.runs} runs) |`
    );
    lines.push(
      `| Cold AOT CLI Invoke (\`--allow-precompiled --invoke ${wasmtimeAot.invokeExport}\`) | **${fmtMs(wasmtimeAot.aotColdInvokeMs.medianMs)}** median / ${fmtMs(wasmtimeAot.aotColdInvokeMs.p95Ms)} p95 |`
    );
    lines.push(
      `| Uncached Cold JIT CLI Invoke (\`-C cache=n --invoke ${wasmtimeAot.invokeExport}\`) | ${fmtMs(wasmtimeAot.jitColdInvokeMs.medianMs)} median (**${wasmtimeAot.aotVsJitColdSpeedup}×** faster with AOT) |`
    );
    if (wasmtimeAot.aotPeakRss) {
      lines.push(`| Wasmtime AOT Cold Invoke Peak RSS | **${wasmtimeAot.aotPeakRss.mib} MiB** |`);
    }
    lines.push('');
    lines.push(`_${wasmtimeAot.note}_`);
    lines.push('');
  }
  return lines.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      'Usage: node bench/run.mjs [--cold-runs 20] [--warm-runs 100] [--profile auto] [--out bench/results.json] [--no-write]'
    );
    return;
  }

  if (!existsSync(nativeBin) || !existsSync(wasmPath)) {
    console.error('Missing dist/bloodkit or dist/bloodkit.wasm. Run `./scripts/build.sh --speed --emit-c` first.');
    process.exit(1);
  }

  const sys = detectSystemInfo(opts.profile);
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
  const nativeNapi = await loadBloodkitNativeNapi();
  const loaded = await loadCompetitors(sys);

  const footprint = measureBinaryFootprint(sys);
  const coldStart = await measureColdStart(wasmBytes, sys, loaded, nativeNapi, opts.coldRuns);
  const warmLatency = await measureWarmLatency(wasmBytes, sys, loaded, nativeNapi, opts.warmRuns, hasNdjson);
  const agentLoop = await measureAgentLoop(wasmBytes, sys, loaded, nativeNapi, hasNdjson, footprint);
  const largeVfs = await measureLargeVfs(sys, loaded, nativeNapi, hasNdjson, footprint);
  const memory = measureMemory(wasmBytes, sys, loaded, nativeNapi, agentLoop);
  const wasmtimeAot = runWasmtimeAotProbe({
    wasmPath,
    cwasmPath,
    compileRuns: 3,
    invokeRuns: Math.min(10, opts.coldRuns),
  });
  const wasmToNativeRatios = computeWasmToNativeRatios(warmLatency, agentLoop, largeVfs);

  const results = {
    schemaVersion: 4,
    system: sys,
    config: {
      coldRuns: opts.coldRuns,
      warmRuns: opts.warmRuns,
      buildProfile: opts.profile,
      ndjsonSessionDetected: hasNdjson,
      nativeNapiDetected: Boolean(nativeNapi),
      nativeNapiSource: nativeNapi ? nativeNapi.source : null,
      wasmBinaryAbiDetected: footprint.wasmBinaryAbi,
      wasmU32AbiDetected: footprint.wasmU32Abi,
      wasmBatchAbiDetected: footprint.wasmBatchAbi,
      wasmPrewarmMemDetected: footprint.wasmPrewarmMem,
      wasmtimeAotDetected: Boolean(wasmtimeAot),
    },
    footprint,
    coldStart,
    warmLatency,
    agentLoop,
    largeVfs,
    memory,
    wasmToNativeRatios,
    wasmtimeAot,
  };

  if (!opts.noWrite) {
    mkdirSync(dirname(opts.outPath), { recursive: true });
    writeFileSync(opts.outPath, JSON.stringify(results, null, 2) + '\n');
  }

  const md = renderMarkdown(results);
  console.log(md);
  if (opts.noWrite) {
    console.log('Dry-run (--no-write): skipped writing JSON results.');
  } else {
    console.log(`Wrote JSON benchmark results -> ${opts.outPath}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
