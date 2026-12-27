#!/usr/bin/env node
/**
 * Standalone zero-dependency Wasmtime AOT (.cwasm) benchmark probe for bloodkit.
 *
 * Uses the installed `wasmtime` CLI (e.g. Wasmtime 52.0.0) to measure:
 *   1. Ahead-of-time compilation (`wasmtime compile -O opt-level=2`) time & `.cwasm` artifact size
 *   2. Cold AOT module mmap + instantiation + invocation (`wasmtime run --allow-precompiled --invoke`)
 *   3. Cold JIT baseline (`wasmtime run --invoke`) for direct JIT -> AOT cold-start speedup
 *   4. Standalone Peak RSS of precompiled `.cwasm` execution via `/usr/bin/time`
 *
 * Because bloodkit.wasm has 0 host imports (not even WASI), any Wasmtime host can
 * deserialize the `.cwasm` artifact once and instantiate isolated sandboxes in-process
 * with zero compilation latency. When only the `wasmtime` CLI binary is installed
 * (without `libwasmtime` C headers/shared library), this probe measures authentic AOT
 * compile time, artifact footprint, and CLI cold-invoke latency without requiring
 * external Rust crates or C libraries.
 *
 * Usage:
 *   node bench/wasmtime-aot/probe.mjs [--wasm dist/bloodkit.wasm] [--cwasm dist/bloodkit.cwasm] [--runs 10] [--compile-runs 3]
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = resolve(__dirname, '..', '..');

function fmtBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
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

export function detectWasmtimeCli() {
  const res = spawnSync('which', ['wasmtime'], { encoding: 'utf8' });
  if (res.status !== 0 || !res.stdout.trim()) return null;
  const binPath = res.stdout.trim();
  const verRes = spawnSync(binPath, ['--version'], { encoding: 'utf8', timeout: 5000 });
  const version = verRes.status === 0 && verRes.stdout.trim() ? verRes.stdout.trim().split('\n')[0] : 'unknown';
  return { path: binPath, version };
}

function measurePeakRss(cmd, args) {
  const isDarwin = os.platform() === 'darwin';
  const timeFlag = isDarwin ? '-l' : '-v';
  const res = spawnSync('/usr/bin/time', [timeFlag, cmd, ...args], {
    encoding: 'utf8',
    timeout: 30000,
  });
  if (res.status !== 0) return null;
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

function pickInvokeTarget(wasmPath) {
  const mod = new WebAssembly.Module(readFileSync(wasmPath));
  const imports = WebAssembly.Module.imports(mod);
  if (imports.length !== 0) {
    throw new Error(`Expected 0 Wasm host imports, found ${imports.length}`);
  }
  const exportNames = new Set(WebAssembly.Module.exports(mod).map((e) => e.name));
  // Prefer zero-arg void export (__wasm_call_ctors) to avoid CLI arg warning noise;
  // fall back to blood_alloc(64, 16) if absent.
  if (exportNames.has('__wasm_call_ctors')) {
    return { fn: '__wasm_call_ctors', args: [] };
  }
  if (exportNames.has('blood_alloc')) {
    return { fn: 'blood_alloc', args: ['64', '16'] };
  }
  throw new Error('No suitable export (__wasm_call_ctors or blood_alloc) found in bloodkit.wasm');
}

export function runWasmtimeAotProbe(options = {}) {
  const wt = detectWasmtimeCli();
  if (!wt) return null;

  const wasmPath = resolve(options.wasmPath || join(rootDir, 'dist', 'bloodkit.wasm'));
  if (!existsSync(wasmPath)) {
    throw new Error(`Missing Wasm module at ${wasmPath}`);
  }
  const existingCwasmPath = options.cwasmPath ? resolve(options.cwasmPath) : join(rootDir, 'dist', 'bloodkit.cwasm');
  const compileRuns = Math.max(1, Number(options.compileRuns) || 3);
  const invokeRuns = Math.max(3, Number(options.invokeRuns) || 10);
  const jitRuns = Math.max(2, Math.min(3, invokeRuns));

  const target = pickInvokeTarget(wasmPath);
  const tmpDir = mkdtempSync(join(os.tmpdir(), 'bloodkit-wasmtime-aot-'));
  const tmpCwasm = join(tmpDir, 'bloodkit.cwasm');

  try {
    // 1. Measure AOT compile time (`wasmtime compile -O opt-level=2`)
    const compileSamples = [];
    for (let i = 0; i < compileRuns; i++) {
      const t0 = performance.now();
      const res = spawnSync(wt.path, ['compile', '-O', 'opt-level=2', wasmPath, '-o', tmpCwasm], {
        encoding: 'utf8',
        timeout: 60000,
      });
      const t1 = performance.now();
      if (res.status !== 0) {
        throw new Error(`wasmtime compile failed (${res.status}): ${res.stderr}`);
      }
      compileSamples.push(t1 - t0);
    }

    const cwasmPathForRun = existsSync(existingCwasmPath) ? existingCwasmPath : tmpCwasm;
    const cwasmBytes = readFileSync(tmpCwasm);
    const cwasmGz = zlib.gzipSync(cwasmBytes, { level: 9 });
    const cwasmBr = zlib.brotliCompressSync(cwasmBytes, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 },
    });
    const wasmSize = statSync(wasmPath).size;

    // 2. Prime page cache + measure cold AOT CLI invoke (`wasmtime run --allow-precompiled --invoke`)
    const aotArgs = ['run', '-C', 'cache=n', '--allow-precompiled', '--invoke', target.fn, cwasmPathForRun, ...target.args];
    const primeAot = spawnSync(wt.path, aotArgs, { encoding: 'utf8', timeout: 30000 });
    if (primeAot.status !== 0) {
      throw new Error(`wasmtime AOT run failed (${primeAot.status}): ${primeAot.stderr}`);
    }
    const aotInvokeSamples = [];
    for (let i = 0; i < invokeRuns; i++) {
      const t0 = performance.now();
      const res = spawnSync(wt.path, aotArgs, { encoding: 'utf8', timeout: 30000 });
      const t1 = performance.now();
      if (res.status !== 0) {
        throw new Error(`wasmtime AOT invoke failed (${res.status}): ${res.stderr}`);
      }
      aotInvokeSamples.push(t1 - t0);
    }

    // 3. Measure uncached cold JIT CLI invoke (`wasmtime run -C cache=n --invoke`) for direct JIT vs AOT comparison
    const jitArgs = ['run', '-C', 'cache=n', '--invoke', target.fn, wasmPath, ...target.args];
    const jitInvokeSamples = [];
    for (let i = 0; i < jitRuns; i++) {
      const t0 = performance.now();
      const res = spawnSync(wt.path, jitArgs, { encoding: 'utf8', timeout: 60000 });
      const t1 = performance.now();
      if (res.status !== 0) {
        throw new Error(`wasmtime JIT invoke failed (${res.status}): ${res.stderr}`);
      }
      jitInvokeSamples.push(t1 - t0);
    }

    // 4. Standalone Peak RSS of precompiled AOT run
    const aotPeakRss = measurePeakRss(wt.path, aotArgs);
    const compileStats = stats(compileSamples);
    const aotInvokeStats = stats(aotInvokeSamples);
    const jitInvokeStats = stats(jitInvokeSamples);

    return {
      mode: 'cli-aot-probe',
      wasmtimeVersion: wt.version,
      wasmtimePath: wt.path,
      optLevel: 'opt-level=2',
      invokeExport: target.fn,
      wasmRawBytes: wasmSize,
      cwasmArtifact: {
        rawBytes: cwasmBytes.length,
        gzipBytes: cwasmGz.length,
        brotliBytes: cwasmBr.length,
        brotliQuality: 9,
        rawHuman: fmtBytes(cwasmBytes.length),
        gzipHuman: fmtBytes(cwasmGz.length),
        brotliHuman: fmtBytes(cwasmBr.length),
        expansionRatio: Number((cwasmBytes.length / wasmSize).toFixed(2)),
      },
      compileMs: compileStats,
      aotColdInvokeMs: aotInvokeStats,
      jitColdInvokeMs: jitInvokeStats,
      aotVsJitColdSpeedup: Number((jitInvokeStats.medianMs / aotInvokeStats.medianMs).toFixed(2)),
      aotPeakRss,
      note: 'CLI-only probe (one OS process per invoke); in-process Wasmtime embedders deserialize .cwasm once via Module::deserialize_file with 0 host imports.',
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--wasm') opts.wasmPath = argv[++i];
    else if (a === '--cwasm') opts.cwasmPath = argv[++i];
    else if (a === '--runs') opts.invokeRuns = Number(argv[++i]);
    else if (a === '--compile-runs') opts.compileRuns = Number(argv[++i]);
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === __filename;
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node bench/wasmtime-aot/probe.mjs [--wasm dist/bloodkit.wasm] [--cwasm dist/bloodkit.cwasm] [--runs 10] [--compile-runs 3]');
    process.exit(0);
  }
  const result = runWasmtimeAotProbe(opts);
  if (!result) {
    console.error('wasmtime CLI not found on PATH.');
    process.exit(1);
  }
  console.log(JSON.stringify(result, null, 2));
}
