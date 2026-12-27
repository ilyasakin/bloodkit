import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BloodkitWasm,
  NativeNapiSession,
  UTF8_FAST_THRESHOLD,
  createSession,
  decodeBatchRawExecResponse,
  decodeUtf8Fast,
  encodeUtf8Fast,
  isNapiAvailable,
  runOnce,
} from '../lib/index.js';
import { BloodkitWasm as WebBloodkitWasm } from '../../../web/bloodkit.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..', '..');
const wasmPath = resolve(repoRoot, 'dist', 'bloodkit.wasm');
const nativeBin = resolve(repoRoot, 'dist', 'bloodkit');

test('1. Wasm one-shot runOnce + zero-import verification', async () => {
  const wasmBytes = readFileSync(wasmPath);
  const compiled = await WebAssembly.compile(wasmBytes);
  assert.equal(
    WebAssembly.Module.imports(compiled).length,
    0,
    'bloodkit.wasm must have strictly 0 Wasm host imports',
  );

  const wasm = await BloodkitWasm.load(wasmPath);
  assert.equal(wasm.meta.zeroImports, true);
  assert.equal(wasm.meta.importCount, 0);

  const res = await runOnce(
    {
      script: 'echo "hello $NAME" && sed "s/foo/bar/" input.txt > out.txt && cat out.txt',
      files: { 'input.txt': 'foo 123\n' },
      env: { NAME: 'bloodkit' },
    },
    { wasm },
  );

  assert.equal(res.exit_code, 0);
  assert.equal(res.stdout, 'hello bloodkit\nbar 123\n');
  assert.equal(res.stderr, '');
  assert.deepEqual(res.changes, [
    { path: 'out.txt', deleted: false, content: 'bar 123\n' },
  ]);
});

test('2. Wasm persistent BloodkitSession lifecycle (cd, export, files, per-call ChangeSet, snapshot, reset, close)', async () => {
  const wasm = await BloodkitWasm.load(wasmPath);
  const session = await createSession(
    {
      cwd: '/work',
      files: { 'seed.txt': 'initial\n', 'keep.txt': 'stay\n' },
      env: { PROJECT: 'v1' },
    },
    { backend: 'wasm', wasm },
  );

  try {
    // Turn 1: create directory, cd, export var, define function + array, write file
    const r1 = await session.exec(
      'mkdir -p app && cd app && export GREET="hello $PROJECT" && tag() { echo "[$1]"; } && items=(alpha beta gamma) && echo one > a.txt',
    );
    assert.equal(r1.exit_code, 0);
    assert.equal(r1.cwd, '/work/app');
    assert.deepEqual(r1.changes, [
      { path: 'app/a.txt', deleted: false, content: 'one\n' },
    ]);

    // Turn 2: state persists; per-call ChangeSet ONLY includes changes from Turn 2
    const r2 = await session.exec(
      'pwd && echo "$GREET" && tag ok && echo "${items[1]}" && cat a.txt && echo two > b.txt && rm ../seed.txt',
    );
    assert.equal(r2.exit_code, 0);
    assert.equal(r2.stdout, '/work/app\nhello v1\n[ok]\nbeta\none\n');
    assert.deepEqual(r2.changes, [
      { path: 'app/b.txt', deleted: false, content: 'two\n' },
      { path: 'seed.txt', deleted: true, content: '' },
    ]);

    // Turn 3: large output (> 256 KB) exercises bloodkit_session_read_output without re-executing!
    const r3 = await session.exec(
      'echo tick >> counter.txt && seq 1 40000',
    );
    assert.equal(r3.exit_code, 0);
    assert.ok(r3.stdout.length > 200_000);
    assert.deepEqual(r3.changes, [
      { path: 'app/counter.txt', deleted: false, content: 'tick\n' },
    ]);
    const checkCount = await session.exec('wc -l < counter.txt');
    assert.equal(checkCount.stdout.trim(), '1', 'script must execute strictly once even when output buffer grows');

    // Snapshot: all current files, exported env, and cumulative diff from session start
    const snap = await session.snapshot();
    assert.equal(snap.cwd, '/work/app');
    assert.deepEqual(
      snap.files.map((f) => f.path),
      ['app/a.txt', 'app/b.txt', 'app/counter.txt', 'keep.txt'],
    );
    assert.ok(snap.env.some((e) => e.key === 'GREET' && e.value === 'hello v1'));
    assert.deepEqual(
      snap.cumulative_changes.map((c) => ({ path: c.path, deleted: c.deleted })),
      [
        { path: 'app/a.txt', deleted: false },
        { path: 'app/b.txt', deleted: false },
        { path: 'app/counter.txt', deleted: false },
        { path: 'seed.txt', deleted: true },
      ],
    );

    // Reset restores initial SessionConfig
    const resetRes = await session.reset();
    assert.equal(resetRes.cwd, '/work');
    const rAfterReset = await session.exec('pwd && cat seed.txt && echo "[$GREET]"');
    assert.equal(rAfterReset.exit_code, 0);
    assert.equal(rAfterReset.cwd, '/work');
    assert.equal(rAfterReset.stdout, '/work\ninitial\n[]\n');
    assert.deepEqual(rAfterReset.changes, []);
  } finally {
    await session.close();
  }

  // Subsequent calls on closed session reject cleanly
  await assert.rejects(() => session.exec('echo nope'), /closed/i);
  // Closing twice is idempotent
  await session.close();
});

test('3. Native CLI --session-ndjson persistent BloodkitSession', async () => {
  const session = await createSession(
    {
      cwd: '/work',
      files: { 'notes.txt': 'line1\nline2\n' },
      env: { MODE: 'native' },
    },
    { backend: 'native', binaryPath: nativeBin },
  );

  try {
    const r1 = await session.exec('export COUNT=2 && mkdir sub && cd sub && echo "$MODE:$COUNT" > out.txt');
    assert.equal(r1.exit_code, 0);
    assert.equal(r1.cwd, '/work/sub');
    assert.deepEqual(r1.changes, [
      { path: 'sub/out.txt', deleted: false, content: 'native:2\n' },
    ]);

    const r2 = await session.exec('cat out.txt && wc -l < ../notes.txt', { stdin: 'ignored' });
    assert.equal(r2.exit_code, 0);
    assert.equal(r2.stdout, 'native:2\n2\n');
    assert.deepEqual(r2.changes, []);

    const r3 = await session.exec('cat', { stdin: 'piped-stdin\n' });
    assert.equal(r3.exit_code, 0);
    assert.equal(r3.stdout, 'piped-stdin\n');

    const snap = await session.snapshot();
    assert.equal(snap.cwd, '/work/sub');
    assert.equal(snap.files.length, 2);
    assert.equal(snap.cumulative_changes.length, 1);

    await session.reset();
    const r4 = await session.exec('pwd && echo "[$COUNT]"');
    assert.equal(r4.stdout, '/work\n[]\n');
  } finally {
    await session.close();
  }
});

test('4. Byte-identical parity between Native NDJSON session and Wasm session across multi-command workflow', async () => {
  const initialConfig = {
    cwd: '/work',
    files: {
      'src/app.txt': 'alpha=1\nbeta=2\ngamma=3\n',
      'data.json': '{"users":[{"name":"ada","role":"admin"},{"name":"lin","role":"dev"}]}\n',
      'obsolete.txt': 'delete me\n',
    },
    env: { ENV_TAG: 'parity-v1' },
  };

  const steps = [
    { script: 'mkdir -p build && cd build && export BUILD_ID=42 && pwd' },
    { script: 'grep -n "beta" ../src/app.txt | sed "s/beta=2/beta=20/" > patched.txt && cat patched.txt' },
    { script: 'jq -r ".users[].name" ../data.json | sort > names.txt && cat names.txt' },
    { script: 'fmt_row() { echo "$ENV_TAG:$BUILD_ID:$1"; }; for n in $(cat names.txt); do fmt_row "$n"; done > report.txt && rm ../obsolete.txt' },
    { script: 'cat report.txt && wc -l report.txt', stdin: '' },
    { script: 'awk -F: "{print $3}"', stdin: 'x:y:z\n1:2:3\n' },
    { script: 'nonexistent_cmd_xyz; echo "rc=$?"' },
  ];

  const wasm = await BloodkitWasm.load(wasmPath);
  const wasmSess = await createSession(initialConfig, { backend: 'wasm', wasm });
  const nativeSess = await createSession(initialConfig, { backend: 'native', binaryPath: nativeBin });

  try {
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const wRes = await wasmSess.exec(step.script, { stdin: step.stdin });
      const nRes = await nativeSess.exec(step.script, { stdin: step.stdin });
      assert.equal(
        JSON.stringify(wRes),
        JSON.stringify(nRes),
        `Step ${i + 1} (${step.script}) differed between Wasm and Native NDJSON`,
      );
    }

    const wSnap = await wasmSess.snapshot();
    const nSnap = await nativeSess.snapshot();
    assert.equal(
      JSON.stringify(wSnap),
      JSON.stringify(nSnap),
      'Session snapshot differed between Wasm and Native NDJSON',
    );

    const wReset = await wasmSess.reset();
    const nReset = await nativeSess.reset();
    assert.equal(JSON.stringify(wReset), JSON.stringify(nReset));

    const wAfter = await wasmSess.exec('pwd && ls && echo "[$BUILD_ID]"');
    const nAfter = await nativeSess.exec('pwd && ls && echo "[$BUILD_ID]"');
    assert.equal(
      JSON.stringify(wAfter),
      JSON.stringify(nAfter),
      'Post-reset exec differed between Wasm and Native NDJSON',
    );
  } finally {
    await wasmSess.close();
    await nativeSess.close();
  }
});

test('5. Multiple concurrent Wasm sessions are fully isolated + ArrayBuffer load path', async () => {
  const bytes = readFileSync(wasmPath);
  const wasm = await BloodkitWasm.load(bytes);
  assert.equal(wasm.meta.zeroImports, true);

  const sA = wasm.createSession({ env: { WHO: 'A' } });
  const sB = wasm.createSession({ env: { WHO: 'B' } });
  try {
    await sA.exec('echo fromA > file.txt && export SECRET=alpha');
    await sB.exec('echo fromB > file.txt && export SECRET=beta');

    const rA = await sA.exec('echo "$WHO:$SECRET:$(cat file.txt)"');
    const rB = await sB.exec('echo "$WHO:$SECRET:$(cat file.txt)"');
    assert.equal(rA.stdout, 'A:alpha:fromA\n');
    assert.equal(rB.stdout, 'B:beta:fromB\n');
  } finally {
    await sA.close();
    await sB.close();
  }
});

test('6. Wasm Zero-JSON Binary ABI active + persistent scratch growth + JSON fallback compatibility', async () => {
  const wasm = await BloodkitWasm.load(wasmPath);
  assert.equal(wasm.supportsBinaryAbi, true, 'rebuilt bloodkit.wasm must export Zero-JSON Binary ABI');

  const sess = wasm.createSession({
    cwd: '/work',
    limits: { max_output_bytes: 96 },
  });
  assert.equal(sess.usesBinaryAbi, true);
  try {
    // Large input (> 64 KiB) forces persistent inBuf growth cleanly
    const bigStdin = 'line-of-text\n'.repeat(6000);
    assert.ok(bigStdin.length > 65536);
    const rBig = sess.execSync('wc -l', { stdin: bigStdin });
    assert.equal(rBig.exit_code, 0);
    assert.equal(rBig.stdout.trim(), '6000');

    // Truncation flags decoded accurately from binary header
    const rTrunc = sess.execSync('seq 1 100; seq 1 100 >&2');
    assert.equal(rTrunc.exit_code, 0);
    assert.equal(rTrunc.stdout_truncated, true);
    assert.equal(rTrunc.stderr_truncated, true);
    assert.equal(rTrunc.stdout.length, 96);
    assert.equal(rTrunc.stderr.length, 96);
  } finally {
    sess.closeSync();
  }

  // Verify automatic fallback to JSON ABI when binary / u32 / batch exports are absent
  const wasmBytes = readFileSync(wasmPath);
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const legacyExports = { ...instance.exports };
  delete legacyExports.bloodkit_session_exec_raw;
  delete legacyExports.bloodkit_session_read_raw_output;
  delete legacyExports.bloodkit_session_exec_batch_raw;
  delete legacyExports.bloodkit_session_create32;
  delete legacyExports.bloodkit_session_exec32;
  delete legacyExports.bloodkit_session_read_output32;
  delete legacyExports.bloodkit_session_exec_raw32;
  delete legacyExports.bloodkit_session_read_raw_output32;
  delete legacyExports.bloodkit_session_exec_batch_raw32;
  delete legacyExports.bloodkit_session_snapshot32;
  delete legacyExports.bloodkit_session_reset32;
  delete legacyExports.bloodkit_session_destroy32;
  const legacyWasm = new BloodkitWasm({ exports: legacyExports });
  assert.equal(legacyWasm.supportsBinaryAbi, false);
  assert.equal(legacyWasm.usesU32Abi, false);
  assert.equal(legacyWasm.supportsBatchAbi, false);
  const legacySess = legacyWasm.createSession({ cwd: '/work' });
  assert.equal(legacySess.usesBinaryAbi, false);
  assert.equal(legacySess.usesU32Abi, false);
  assert.equal(legacySess.supportsBatchAbi, false);
  try {
    const lr = legacySess.execSync('echo fallback-ok > f.txt && cat f.txt');
    assert.equal(lr.exit_code, 0);
    assert.equal(lr.stdout, 'fallback-ok\n');
    assert.deepEqual(lr.changes, [{ path: 'f.txt', deleted: false, content: 'fallback-ok\n' }]);
  } finally {
    legacySess.closeSync();
  }
});

test('7. In-process Native N-API session (backend: "napi") + 3-way parity (Wasm Binary == N-API == Native NDJSON)', async () => {
  const available = await isNapiAvailable();
  assert.equal(available, true, 'expected dist/bloodkit_napi.node (run ./sdk/native/build.sh)');

  const cfg = {
    cwd: '/work',
    files: {
      'hello.txt': 'alpha\nbeta\ngamma\n',
      'drop.txt': 'remove me\n',
    },
    env: { TAG: '3way' },
  };

  const wasm = await BloodkitWasm.load(wasmPath);
  const wasmSess = await createSession(cfg, { backend: 'wasm', wasm });
  const napiSess = await createSession(cfg, { backend: 'napi' });
  const ndjsonSess = await createSession(cfg, { backend: 'native', binaryPath: nativeBin });

  assert.equal(napiSess instanceof NativeNapiSession, true);
  assert.equal(napiSess.backend, 'napi');

  const steps = [
    { script: 'mkdir -p sub && cd sub && export V=42 && grep -n beta ../hello.txt > found.txt && rm ../drop.txt' },
    { script: 'pwd && echo "$TAG:$V" && cat found.txt', stdin: '' },
    { script: 'tr a-z A-Z', stdin: 'turbo-napi\n' },
    { script: 'false; echo rc=$?' },
  ];

  try {
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      const wRes = await wasmSess.exec(s.script, { stdin: s.stdin });
      const pRes = await napiSess.exec(s.script, { stdin: s.stdin });
      const nRes = await ndjsonSess.exec(s.script, { stdin: s.stdin });
      assert.equal(JSON.stringify(pRes), JSON.stringify(wRes), `step ${i + 1}: N-API != Wasm`);
      assert.equal(JSON.stringify(pRes), JSON.stringify(nRes), `step ${i + 1}: N-API != NDJSON`);
    }

    const wSnap = await wasmSess.snapshot();
    const pSnap = await napiSess.snapshot();
    const nSnap = await ndjsonSess.snapshot();
    assert.equal(JSON.stringify(pSnap), JSON.stringify(wSnap), 'snapshot: N-API != Wasm');
    assert.equal(JSON.stringify(pSnap), JSON.stringify(nSnap), 'snapshot: N-API != NDJSON');

    await wasmSess.reset();
    await napiSess.reset();
    await ndjsonSess.reset();

    const wAfter = await wasmSess.exec('pwd && cat drop.txt && echo "[$V]"');
    const pAfter = await napiSess.exec('pwd && cat drop.txt && echo "[$V]"');
    const nAfter = await ndjsonSess.exec('pwd && cat drop.txt && echo "[$V]"');
    assert.equal(JSON.stringify(pAfter), JSON.stringify(wAfter));
    assert.equal(JSON.stringify(pAfter), JSON.stringify(nAfter));
  } finally {
    await wasmSess.close();
    await napiSess.close();
    await ndjsonSess.close();
  }
});

test('8. encodeUtf8Fast / decodeUtf8Fast exact parity with TextEncoder / TextDecoder', () => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  const cases = [
    '',
    'a',
    '/work',
    'echo "hello world" && ls -la',
    'x'.repeat(15),
    'x'.repeat(16),
    'x'.repeat(17),
    'x'.repeat(31),
    'x'.repeat(63),
    'x'.repeat(UTF8_FAST_THRESHOLD - 1),
    'x'.repeat(UTF8_FAST_THRESHOLD),
    'x'.repeat(UTF8_FAST_THRESHOLD + 1),
    'long-ascii-line-0123456789\n'.repeat(40),
    'İstanbul şğüöçıİ ŞĞÜÖÇI',
    'echo "İstanbul şğüöçıİ" > türkçe.txt',
    '日本語テスト・漢字とひらがな',
    '🚀🔥🧪👨‍👩‍👧‍👦🎉',
    'ascii-prefix-' + 'ş' + '-ascii-suffix',
    'a'.repeat(500) + 'İ',
    'a'.repeat(511) + '🚀',
    'base64:SGVsbG8gV29ybGQhCg==\n\t\r\x00\x7f',
    'İ' + 'a'.repeat(40),
  ];

  const scratch = new Uint8Array(4096);
  const offset = 37;

  for (const input of cases) {
    const expectedBytes = enc.encode(input);
    scratch.fill(0xaa);
    const written = encodeUtf8Fast(input, scratch, offset, scratch.length - offset, enc);
    assert.equal(written, expectedBytes.length, `encode length mismatch for ${JSON.stringify(input.slice(0, 32))}`);
    assert.deepEqual(
      scratch.subarray(offset, offset + written),
      expectedBytes,
      `encode bytes mismatch for ${JSON.stringify(input.slice(0, 32))}`,
    );

    const decoded = decodeUtf8Fast(scratch, offset, written, dec);
    const expectedDecoded = dec.decode(expectedBytes);
    assert.equal(decoded, expectedDecoded, `decode mismatch for ${JSON.stringify(input.slice(0, 32))}`);
    assert.equal(decoded, input, `round-trip mismatch for ${JSON.stringify(input.slice(0, 32))}`);
  }

  // Also test maxLen truncation parity with TextEncoder.encodeInto
  const truncStr = 'abcdefghij';
  const refBuf = new Uint8Array(16).fill(0xff);
  const fastBuf = new Uint8Array(16).fill(0xff);
  const refRes = enc.encodeInto(truncStr, refBuf.subarray(4, 9));
  const fastWritten = encodeUtf8Fast(truncStr, fastBuf, 4, 5, enc);
  assert.equal(fastWritten, refRes.written);
  assert.deepEqual(fastBuf, refBuf);

  // Test invalid high-byte UTF-8 sequence fallback parity with TextDecoder
  const rawInvalid = new Uint8Array([0x61, 0xff, 0xfe, 0x62]);
  assert.equal(decodeUtf8Fast(rawInvalid, 0, rawInvalid.length, dec), dec.decode(rawInvalid));
});

test('9. execBatchSync / execBatch parity + zero-BigInt u32 & native batch ABI path', async () => {
  const cfg = {
    cwd: '/work',
    files: {
      'seed.txt': 'alpha\nbeta\ngamma\n',
      'tr.txt': 'İstanbul şğüöçıİ\n',
    },
    env: { TAG: 'batch-v1.2' },
  };

  const commands = [
    'mkdir -p sub && cd sub && export STEP=1 && pwd',
    'grep -n beta ../seed.txt > hit.txt && cat hit.txt',
    { script: 'tr a-z A-Z', stdin: 'piped-batch\n' },
    'cat ../tr.txt && echo "🚀 $TAG:$STEP"',
    'echo done > last.txt && rm ../seed.txt',
  ];

  const wasm = await BloodkitWasm.load(wasmPath);
  const singleSess = wasm.createSession(cfg);
  const batchSess = wasm.createSession(cfg);
  const napiSess = await createSession(cfg, { backend: 'napi' });
  const nativeSess = await createSession(cfg, { backend: 'native', binaryPath: nativeBin });

  try {
    const singleResults = commands.map((c) =>
      typeof c === 'string' ? singleSess.execSync(c) : singleSess.execSync(c.script, { stdin: c.stdin }),
    );
    const wasmBatchSync = batchSess.execBatchSync(commands);
    const napiBatch = await napiSess.execBatch(commands);
    const nativeBatch = await nativeSess.execBatch(commands);

    assert.equal(JSON.stringify(wasmBatchSync), JSON.stringify(singleResults), 'Wasm execBatchSync != execSync');
    assert.equal(JSON.stringify(napiBatch), JSON.stringify(singleResults), 'N-API execBatch != execSync');
    assert.equal(JSON.stringify(nativeBatch), JSON.stringify(singleResults), 'Native execBatch != execSync');

    // Empty batch returns []
    assert.deepEqual(batchSess.execBatchSync([]), []);
    assert.deepEqual(await batchSess.execBatch([]), []);

    // Async execBatch matches reset single-step execution
    await singleSess.reset();
    await batchSess.reset();
    const wasmBatchAsync = await batchSess.execBatch(commands);
    assert.equal(JSON.stringify(wasmBatchAsync), JSON.stringify(singleResults));

    // Verify UTF-8 round-trip through Wasm binary ABI with Turkish + emoji
    assert.equal(wasmBatchSync[3].stdout, 'İstanbul şğüöçıİ\n🚀 batch-v1.2:1\n');
  } finally {
    singleSess.closeSync();
    batchSess.closeSync();
    await napiSess.close();
    await nativeSess.close();
  }

  // Synthetic u32 + batch ABI test: wraps real bloodkit.wasm exports with the v1.2 u32 + batch
  // ABI contract to verify zero-BigInt u32 dispatch, bloodkit_prewarm_mem, batch wire encoding,
  // overflow recovery via bloodkit_session_read_raw_output32, snapshot32, reset32, and destroy32.
  const wasmBytes = readFileSync(wasmPath);
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const rawExp = instance.exports;
  const h32ToH64 = new Map();
  let nextH32 = 1;
  let prewarmCalledWith = 0;
  let u32ExecCalls = 0;
  let u32BatchCalls = 0;
  let u32ReadOverflowCalls = 0;
  const pendingRaw32 = new Map();

  const u32Exports = {
    memory: rawExp.memory,
    __wasm_call_ctors: rawExp.__wasm_call_ctors,
    blood_alloc: rawExp.blood_alloc,
    blood_free: rawExp.blood_free,
    bloodkit_run_json: rawExp.bloodkit_run_json,
    bloodkit_prewarm_mem: (bytes) => {
      prewarmCalledWith = bytes >>> 0;
      return prewarmCalledWith;
    },
    bloodkit_session_create32: (ptr, len) => {
      const h64 = BigInt(rawExp.bloodkit_session_create(ptr, len));
      if (h64 === 0n) return 0;
      const id = nextH32++;
      h32ToH64.set(id, h64);
      return id;
    },
    bloodkit_session_exec32: (h32, reqPtr, reqLen, outPtr, outCap) => {
      assert.equal(typeof h32, 'number');
      return Number(rawExp.bloodkit_session_exec(h32ToH64.get(h32), reqPtr, reqLen, outPtr, outCap));
    },
    bloodkit_session_read_output32: (h32, outPtr, outCap) => {
      assert.equal(typeof h32, 'number');
      return Number(rawExp.bloodkit_session_read_output(h32ToH64.get(h32), outPtr, outCap));
    },
    bloodkit_session_exec_raw32: (h32, inPtr, inLen, outPtr, outCap) => {
      assert.equal(typeof h32, 'number');
      u32ExecCalls++;
      return Number(rawExp.bloodkit_session_exec_raw(h32ToH64.get(h32), inPtr, inLen, outPtr, outCap));
    },
    bloodkit_session_read_raw_output32: (h32, outPtr, outCap) => {
      assert.equal(typeof h32, 'number');
      u32ReadOverflowCalls++;
      const staged = pendingRaw32.get(h32);
      if (staged) {
        if (staged.length > outCap) return -staged.length;
        new Uint8Array(rawExp.memory.buffer, outPtr, staged.length).set(staged);
        pendingRaw32.delete(h32);
        return staged.length;
      }
      return Number(rawExp.bloodkit_session_read_raw_output(h32ToH64.get(h32), outPtr, outCap));
    },
    bloodkit_session_exec_batch_raw32: (h32, inPtr, inLen, outPtr, outCap) => {
      assert.equal(typeof h32, 'number');
      u32BatchCalls++;
      const h64 = h32ToH64.get(h32);
      const inCopy = new Uint8Array(rawExp.memory.buffer, inPtr, inLen).slice();
      const inDv = new DataView(inCopy.buffer);
      const count = inDv.getUint32(0, true);
      let pos = 4;
      const frames = [];
      let totalBytes = 4;

      const tmpInCap = Math.max(4096, inLen);
      const tmpInPtr = rawExp.blood_alloc(tmpInCap, 16) >>> 0;
      let tmpOutCap = 64 * 1024;
      let tmpOutPtr = rawExp.blood_alloc(tmpOutCap, 16) >>> 0;
      try {
        for (let i = 0; i < count; i++) {
          const sLen = inDv.getUint32(pos, true);
          const iLen = inDv.getUint32(pos + 4, true);
          const itemLen = 8 + sLen + iLen;
          new Uint8Array(rawExp.memory.buffer, tmpInPtr, itemLen).set(inCopy.subarray(pos, pos + itemLen));
          pos += itemLen;
          let n = Number(rawExp.bloodkit_session_exec_raw(h64, tmpInPtr, itemLen, tmpOutPtr, tmpOutCap));
          if (n < 0) {
            rawExp.blood_free(tmpOutPtr, tmpOutCap);
            tmpOutCap = -n + 1024;
            tmpOutPtr = rawExp.blood_alloc(tmpOutCap, 16) >>> 0;
            n = Number(rawExp.bloodkit_session_read_raw_output(h64, tmpOutPtr, tmpOutCap));
          }
          const frame = new Uint8Array(rawExp.memory.buffer, tmpOutPtr, n).slice();
          frames.push(frame);
          totalBytes += frame.length;
        }
      } finally {
        rawExp.blood_free(tmpInPtr, tmpInCap);
        rawExp.blood_free(tmpOutPtr, tmpOutCap);
      }

      const combined = new Uint8Array(totalBytes);
      new DataView(combined.buffer).setUint32(0, count, true);
      let w = 4;
      for (const f of frames) {
        combined.set(f, w);
        w += f.length;
      }

      // Force overflow recovery test when combined > outCap
      if (combined.length > outCap) {
        pendingRaw32.set(h32, combined);
        return -combined.length;
      }
      new Uint8Array(rawExp.memory.buffer, outPtr, combined.length).set(combined);
      return combined.length;
    },
    bloodkit_session_snapshot32: (h32, outPtr, outCap) => {
      assert.equal(typeof h32, 'number');
      return Number(rawExp.bloodkit_session_snapshot(h32ToH64.get(h32), outPtr, outCap));
    },
    bloodkit_session_reset32: (h32) => {
      assert.equal(typeof h32, 'number');
      return rawExp.bloodkit_session_reset(h32ToH64.get(h32));
    },
    bloodkit_session_destroy32: (h32) => {
      assert.equal(typeof h32, 'number');
      const h64 = h32ToH64.get(h32);
      h32ToH64.delete(h32);
      pendingRaw32.delete(h32);
      return rawExp.bloodkit_session_destroy(h64);
    },
  };

  const u32Wasm = new BloodkitWasm({ exports: u32Exports });
  assert.equal(prewarmCalledWith, 4 * 1024 * 1024, 'BloodkitWasm must prewarm 4 MiB once');
  assert.equal(u32Wasm.usesU32Abi, true);
  assert.equal(u32Wasm.supportsBatchAbi, true);
  assert.equal(u32Wasm.supportsBinaryAbi, true);

  const u32Sess = u32Wasm.createSession(cfg);
  assert.equal(u32Sess.usesU32Abi, true);
  assert.equal(u32Sess.supportsBatchAbi, true);
  try {
    // Single u32 exec
    const r0 = u32Sess.execSync('echo "u32-ok"');
    assert.equal(r0.stdout, 'u32-ok\n');
    assert.equal(u32ExecCalls, 1);

    // Single-call batch execution
    const batchRes = u32Sess.execBatchSync(commands);
    assert.equal(u32BatchCalls, 1, 'execBatchSync must make exactly 1 Wasm batch call');
    assert.equal(batchRes[0].cwd, '/work/sub');
    assert.equal(batchRes[2].stdout, 'PIPED-BATCH\n');
    assert.equal(batchRes[3].stdout, 'İstanbul şğüöçıİ\n🚀 batch-v1.2:1\n');

    // Batch overflow (> 256 KiB) triggers bloodkit_session_read_raw_output32
    const overflowRes = u32Sess.execBatchSync(['seq 1 60000', 'echo after-overflow']);
    assert.equal(u32BatchCalls, 2);
    assert.ok(u32ReadOverflowCalls >= 1, 'batch overflow must drain via bloodkit_session_read_raw_output32');
    assert.ok(overflowRes[0].stdout.length > 300_000);
    assert.equal(overflowRes[1].stdout, 'after-overflow\n');

    // snapshot32 & reset32 work with zero BigInt
    const snap = u32Sess.snapshotSync();
    assert.equal(snap.cwd, '/work/sub');
    const resetRes = u32Sess.resetSync();
    assert.equal(resetRes.cwd, '/work');
  } finally {
    u32Sess.closeSync();
  }
  assert.equal(h32ToH64.size, 0, 'closeSync must destroy u32 handle');

  // Verify decodeBatchRawExecResponse standalone helper on an empty 4-byte batch
  const emptyBatchBytes = new Uint8Array([0, 0, 0, 0]);
  assert.deepEqual(decodeBatchRawExecResponse(emptyBatchBytes, new TextDecoder(), '/work'), []);
});

test('10. Cached Uint8Array / DataView remain valid across memory.grow and large buffer growth', async () => {
  const wasmBytes = readFileSync(wasmPath);
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const wasm = new BloodkitWasm(instance);
  const sess = wasm.createSession({ cwd: '/work' });

  try {
    const r1 = sess.execSync('echo before-grow');
    assert.equal(r1.stdout, 'before-grow\n');

    // Explicitly grow linear memory to detach the previous ArrayBuffer
    const bufBefore = instance.exports.memory.buffer;
    instance.exports.memory.grow(4);
    const bufAfter = instance.exports.memory.buffer;
    assert.notEqual(bufAfter, bufBefore, 'memory.grow must produce a new ArrayBuffer');

    // Session and BloodkitWasm must transparently re-sync cached views and keep working
    const r2 = sess.execSync('echo after-explicit-grow > g.txt && cat g.txt');
    assert.equal(r2.exit_code, 0);
    assert.equal(r2.stdout, 'after-explicit-grow\n');
    assert.deepEqual(r2.changes, [{ path: 'g.txt', deleted: false, content: 'after-explicit-grow\n' }]);

    // Large output growth (> 512 KiB) forces both outCap growth and memory.grow
    const rBig = sess.execSync('seq 1 90000');
    assert.equal(rBig.exit_code, 0);
    assert.ok(rBig.stdout.length > 500_000);

    // One-shot BloodkitWasm.run also stays valid after memory.grow
    const runRes = wasm.run({ script: 'echo run-after-grow' });
    assert.equal(runRes.exit_code, 0);
    assert.equal(runRes.stdout, 'run-after-grow\n');
  } finally {
    sess.closeSync();
  }
});

test('11. web/bloodkit.js syntax, relative ./bloodkit.wasm path, prewarm, and cached views across memory.grow', async () => {
  const webSource = readFileSync(resolve(repoRoot, 'web', 'bloodkit.js'), 'utf8');
  assert.match(webSource, /'\.\/bloodkit\.wasm'/, 'web/bloodkit.js must preserve relative ./bloodkit.wasm path');

  const wasmBytes = readFileSync(wasmPath);
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  let prewarmBytes = 0;
  const wrappedExports = {
    ...instance.exports,
    bloodkit_prewarm_mem: (n) => {
      prewarmBytes = n >>> 0;
      return prewarmBytes;
    },
  };

  const webWasm = new WebBloodkitWasm({ exports: wrappedExports });
  assert.equal(webWasm.meta.wasmUrl, './bloodkit.wasm');
  assert.equal(prewarmBytes, 4 * 1024 * 1024);

  const r1 = webWasm.run({ script: 'echo "web-ok"', cwd: '/work', files: [], env: [] });
  assert.equal(r1.exit_code, 0);
  assert.equal(r1.stdout, 'web-ok\n');

  // Force memory.grow and ensure cached views re-sync cleanly
  instance.exports.memory.grow(2);
  const r2 = webWasm.run({ script: 'echo "web-after-grow"', cwd: '/work', files: [], env: [] });
  assert.equal(r2.exit_code, 0);
  assert.equal(r2.stdout, 'web-after-grow\n');
});
