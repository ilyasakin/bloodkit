import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  NativeNapiSession,
  createNapiSession,
  defaultAddonPath,
  isNapiAvailable,
  loadNativeAddon,
} from './index.mjs';
import { BloodkitWasm, decodeRawExecResponse } from '../js/lib/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');
const wasmPath = resolve(repoRoot, 'dist', 'bloodkit.wasm');

test('1. Native N-API addon loads and exports all 6 in-process ABI functions', () => {
  assert.equal(isNapiAvailable(), true, `expected ${defaultAddonPath()} to exist (run ./sdk/native/build.sh)`);
  const addon = loadNativeAddon();
  assert.equal(typeof addon.createSession, 'function');
  assert.equal(typeof addon.execRaw, 'function');
  assert.equal(typeof addon.execRawBytes, 'function');
  assert.equal(typeof addon.snapshot, 'function');
  assert.equal(typeof addon.reset, 'function');
  assert.equal(typeof addon.destroySession, 'function');
});

test('2. NativeNapiSession multi-command lifecycle, overflow (>256 KiB) exactly-once, truncation, snapshot, reset, close', async () => {
  const session = createNapiSession({
    cwd: '/work',
    files: { 'seed.txt': 'initial\n', 'keep.txt': 'stay\n' },
    env: { PROJECT: 'turbo' },
  });
  assert.equal(session instanceof NativeNapiSession, true);
  assert.equal(session.backend, 'napi');

  try {
    const r1 = session.execSync(
      'mkdir -p app && cd app && export GREET="hello $PROJECT" && tag() { echo "[$1]"; } && items=(alpha beta gamma) && echo one > a.txt',
    );
    assert.equal(r1.exit_code, 0);
    assert.equal(r1.cwd, '/work/app');
    assert.equal(r1.stdout, '');
    assert.equal(r1.stderr, '');
    assert.equal(r1.stdout_truncated, false);
    assert.equal(r1.stderr_truncated, false);
    assert.deepEqual(r1.changes, [{ path: 'app/a.txt', deleted: false, content: 'one\n' }]);

    const r2 = await session.exec(
      'pwd && echo "$GREET" && tag ok && echo "${items[1]}" && cat a.txt && echo two > b.txt && rm ../seed.txt',
    );
    assert.equal(r2.exit_code, 0);
    assert.equal(r2.stdout, '/work/app\nhello turbo\n[ok]\nbeta\none\n');
    assert.deepEqual(r2.changes, [
      { path: 'app/b.txt', deleted: false, content: 'two\n' },
      { path: 'seed.txt', deleted: true, content: '' },
    ]);

    // Large output (> 256 KiB) exercises bloodkit_session_read_raw_output with strictly once execution
    const r3 = session.execSync('echo tick >> counter.txt && seq 1 50000');
    assert.equal(r3.exit_code, 0);
    assert.ok(r3.stdout.length > 262_144, `expected >256 KiB stdout, got ${r3.stdout.length}`);
    assert.deepEqual(r3.changes, [{ path: 'app/counter.txt', deleted: false, content: 'tick\n' }]);

    const checkOnce = session.execSync('wc -l < counter.txt');
    assert.equal(checkOnce.stdout.trim(), '1', 'script must run strictly once on scratch buffer growth');

    // Verify execRawBytes matches decodeRawExecResponse
    const rawBuf = session.execRawBytesSync('cat', { stdin: 'raw-bytes-check\n' });
    const decoded = decodeRawExecResponse(rawBuf, new TextDecoder(), '/work');
    assert.equal(decoded.exit_code, 0);
    assert.equal(decoded.stdout, 'raw-bytes-check\n');
    assert.equal(decoded.cwd, '/work/app');

    // Snapshot
    const snap = await session.snapshot();
    assert.equal(snap.cwd, '/work/app');
    assert.deepEqual(
      snap.files.map((f) => f.path),
      ['app/a.txt', 'app/b.txt', 'app/counter.txt', 'keep.txt'],
    );
    assert.ok(snap.env.some((e) => e.key === 'GREET' && e.value === 'hello turbo'));

    // Reset
    const resetRes = await session.reset();
    assert.equal(resetRes.cwd, '/work');
    const r4 = session.execSync('pwd && cat seed.txt && echo "[$GREET]"');
    assert.equal(r4.stdout, '/work\ninitial\n[]\n');
    assert.deepEqual(r4.changes, []);
  } finally {
    await session.close();
  }

  assert.throws(() => session.execSync('echo nope'), /closed/i);
  await session.close(); // idempotent
});

test('3. Exact byte-for-byte parity between NativeNapiSession and WasmBloodkitSession (Binary ABI)', async () => {
  const initialConfig = {
    cwd: '/work',
    files: {
      'src/app.txt': 'alpha=1\nbeta=2\ngamma=3\n',
      'data.json': '{"users":[{"name":"ada","role":"admin"},{"name":"lin","role":"dev"}]}\n',
      'obsolete.txt': 'delete me\n',
    },
    env: { ENV_TAG: 'napi-parity' },
    limits: { max_output_bytes: 120 },
  };

  const steps = [
    { script: 'mkdir -p build && cd build && export BUILD_ID=99 && pwd' },
    { script: 'grep -n "beta" ../src/app.txt | sed "s/beta=2/beta=20/" > patched.txt && cat patched.txt' },
    { script: 'jq -r ".users[].name" ../data.json | sort > names.txt && cat names.txt' },
    { script: 'fmt_row() { echo "$ENV_TAG:$BUILD_ID:$1"; }; for n in $(cat names.txt); do fmt_row "$n"; done > report.txt && rm ../obsolete.txt' },
    { script: 'cat report.txt && wc -l report.txt', stdin: '' },
    { script: 'awk -F: "{print $3}"', stdin: 'x:y:z\n1:2:3\n' },
    { script: 'seq 1 80' }, // exercises stdout_truncated flag bit 0
    { script: 'nonexistent_cmd_xyz; echo "rc=$?"' },
  ];

  const wasm = await BloodkitWasm.load(wasmPath);
  assert.equal(wasm.supportsBinaryAbi, true);
  const wasmSess = wasm.createSession(initialConfig);
  assert.equal(wasmSess.usesBinaryAbi, true);
  const napiSess = createNapiSession(initialConfig);

  try {
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const wRes = wasmSess.execSync(step.script, { stdin: step.stdin });
      const nRes = napiSess.execSync(step.script, { stdin: step.stdin });
      assert.equal(
        JSON.stringify(nRes),
        JSON.stringify(wRes),
        `Step ${i + 1} (${step.script}) differed between Native N-API and Wasm Binary ABI`,
      );
    }

    assert.equal(
      JSON.stringify(napiSess.snapshotSync()),
      JSON.stringify(wasmSess.snapshotSync()),
      'snapshot differed between Native N-API and Wasm',
    );

    assert.equal(JSON.stringify(napiSess.resetSync()), JSON.stringify(wasmSess.resetSync()));
    assert.equal(
      JSON.stringify(napiSess.execSync('pwd && ls && echo "[$BUILD_ID]"')),
      JSON.stringify(wasmSess.execSync('pwd && ls && echo "[$BUILD_ID]"')),
      'post-reset exec differed between Native N-API and Wasm',
    );
  } finally {
    wasmSess.closeSync();
    napiSess.closeSync();
  }
});

test('4. Native N-API safely rejects stale/invalid handles', () => {
  const addon = loadNativeAddon();
  const h = addon.createSession('{}');
  assert.equal(addon.destroySession(h), true);
  assert.equal(addon.destroySession(h), false);
  assert.throws(() => addon.execRaw(h, 'echo stale', ''), /invalid session handle/i);
});
