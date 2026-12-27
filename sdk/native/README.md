# `sdk/native` — In-Process Node N-API Addon for `bloodkit`

Zero-dependency C11 Node N-API addon (`bloodkit_napi.c`) linking directly against `dist/libbloodkit.{dylib,so}` via the generated `dist/bloodkit.h` header.

- **Zero subprocesses, zero pipe syscalls, zero JSON on `exec()`**
- Calls `bloodkit_session_exec_raw` / `bloodkit_session_read_raw_output` directly through persistent reusable C scratch buffers (64 KiB input / 256 KiB output, grown on demand)
- Compiles in `< 0.5s` with `cc -O3` — **no `node-gyp` required**
- Emits the platform binary to `dist/bloodkit_napi.node` (gitignored)

## Build & Test

```sh
# From repo root (builds dist/libbloodkit.{dylib,so} automatically if missing)
./sdk/native/build.sh

# Run standalone N-API + Wasm parity tests (requires sdk/js built)
node --test sdk/native/test.mjs
```

## Usage

```js
import { createNapiSession } from './sdk/native/index.mjs';

const session = createNapiSession({
  cwd: '/work',
  files: { 'hello.txt': 'world\n' },
  env: { APP: 'bloodkit' },
});

try {
  const r1 = session.execSync('cat hello.txt && echo "$APP" > out.txt');
  console.log(r1.exit_code, r1.stdout, r1.cwd, r1.changes);

  const snap = session.snapshotSync();
  console.log(snap.files);
} finally {
  session.closeSync();
}
```

## Exported Low-Level Addon Functions (`dist/bloodkit_napi.node`)

| Function | Signature | Description |
|---|---|---|
| `createSession` | `(configJson: string) => bigint` | Creates a stateful session via `bloodkit_session_create` |
| `execRaw` | `(handle: bigint, script: string, stdin?: string) => SessionExecResult` | Executes via Zero-JSON Binary ABI (`bloodkit_session_exec_raw`) and returns decoded JS object |
| `execRawBytes` | `(handle: bigint, script: string, stdin?: string) => Buffer` | Executes via `bloodkit_session_exec_raw` and returns raw binary wire frame |
| `snapshot` | `(handle: bigint) => string` | Returns session snapshot JSON via `bloodkit_session_snapshot` |
| `reset` | `(handle: bigint) => boolean` | Resets session to initial config via `bloodkit_session_reset` |
| `destroySession` | `(handle: bigint) => boolean` | Frees session via `bloodkit_session_destroy` |
