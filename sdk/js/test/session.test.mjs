import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BloodkitWasm,
  NativeNapiSession,
  createSession,
  isNapiAvailable,
  runOnce,
} from '../lib/index.js';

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

  // Verify automatic fallback to JSON ABI when bloodkit_session_exec_raw is absent
  const wasmBytes = readFileSync(wasmPath);
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const legacyExports = { ...instance.exports };
  delete legacyExports.bloodkit_session_exec_raw;
  delete legacyExports.bloodkit_session_read_raw_output;
  const legacyWasm = new BloodkitWasm({ exports: legacyExports });
  assert.equal(legacyWasm.supportsBinaryAbi, false);
  const legacySess = legacyWasm.createSession({ cwd: '/work' });
  assert.equal(legacySess.usesBinaryAbi, false);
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
