# `@bloodkit/sdk`

Zero-dependency TypeScript/ESM SDK for **bloodkit** — a pure-Blood (`caps: []`) sandboxed Bash interpreter and in-memory VFS that runs identically in:

- **Browsers & Node.js via zero-import WebAssembly** (`dist/bloodkit.wasm`, `WebAssembly.Module.imports(mod).length === 0`) — uses cached linear-memory `Uint8Array`/`DataView` views, ASCII fast-path UTF-8 marshaling, persistent reusable Wasm scratch buffers, and auto-detects the zero-BigInt `u32` Binary ABI (`bloodkit_session_exec_raw32`) and single-crossing Batch ABI (`execBatchSync` / `execBatch`), with automatic fallback on older `.wasm` builds
- **Node.js via In-Process Native N-API Addon** (`backend: 'napi'`, `dist/bloodkit_napi.node`) — zero subprocesses, zero pipe syscalls, zero JSON on `exec()`
- **Node.js via Native CLI NDJSON sessions** (`backend: 'native'`, `dist/bloodkit --session-ndjson`)

## Quick Start

### One-Shot Execution

```ts
import { runOnce } from '@bloodkit/sdk';

const res = await runOnce({
  script: 'grep -n foo data.txt | sed "s/foo/bar/" > out.txt && cat out.txt',
  files: { 'data.txt': 'hello foo\nworld\n' },
  env: { APP: 'demo' },
});

console.log(res.exit_code, res.stdout, res.changes);
```

### Persistent Multi-Turn Sessions (Wasm or Native)

Persistent sessions preserve the in-memory VFS, `cwd`, shell/exported variables, functions, arrays, and shell options across `exec()` calls while reporting a **per-call ChangeSet diff** on each turn and a **cumulative diff** via `snapshot()`.

```ts
import { createSession } from '@bloodkit/sdk';

// Use backend: 'wasm' (default, zero host imports) or backend: 'native' (CLI --session-ndjson)
const session = await createSession(
  {
    cwd: '/work',
    files: { 'README.md': '# Hello\n' },
    env: { AGENT: 'v1' },
  },
  { backend: 'wasm' },
);

try {
  const turn1 = await session.exec('mkdir src && cd src && export MODE=prod && echo ok > app.txt');
  // turn1.cwd === '/work/src'
  // turn1.changes === [{ path: 'src/app.txt', deleted: false, content: 'ok\n' }]

  const turn2 = await session.exec('pwd && echo "$MODE" && cat app.txt');
  // turn2.stdout === '/work/src\nprod\nok\n'
  // turn2.changes === [] (only changes made in turn2)

  // Execute multiple commands in a single batch (1 JS↔Wasm call when batch ABI is exported)
  const batch = await session.execBatch([
    'echo step1 >> app.txt',
    { script: 'tr a-z A-Z', stdin: 'hello\n' },
  ]);

  const snap = await session.snapshot();
  // snap.files -> all current VFS files
  // snap.env -> all exported variables
  // snap.cumulative_changes -> diff from initial session state

  await session.reset();
} finally {
  await session.close();
}
```

### Browser Usage (Zero-Import Wasm)

```ts
import { BloodkitWasm } from '@bloodkit/sdk/wasm';

const wasm = await BloodkitWasm.load('/bloodkit.wasm');
console.log('Zero imports verified:', wasm.meta.zeroImports);

const session = wasm.createSession({ cwd: '/work' });
const res = await session.exec('echo "running in browser wasm"');
await session.close();
```

## Build & Test

```sh
# From repo root
./scripts/build.sh
cd sdk/js
npm run build
npm test
```
