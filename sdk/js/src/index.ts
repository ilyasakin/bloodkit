export * from './types.js';
export { BloodkitWasm, WasmBloodkitSession, type WasmLoadOptions, type WasmSource } from './wasm.js';
export {
  NativeBloodkitSession,
  createNativeSession,
  runOnceNative,
  defaultBinaryPath,
  defaultWasmPath,
  type NativeBackendOptions,
} from './node.js';

import type { BloodkitSession, RunRequest, RunResponse, SessionConfig } from './types.js';
import { BloodkitWasm, type WasmSource } from './wasm.js';
import { createNativeSession, defaultWasmPath, runOnceNative } from './node.js';

export interface BackendOptions {
  backend?: 'wasm' | 'native';
  /** Pre-loaded BloodkitWasm instance (avoids reloading Wasm bytes). */
  wasm?: BloodkitWasm;
  /** Path, URL, ArrayBuffer, or Uint8Array for bloodkit.wasm. */
  wasmSource?: WasmSource;
  /** Path to the native bloodkit CLI binary when backend === 'native'. */
  binaryPath?: string;
}

const wasmCache = new Map<string, Promise<BloodkitWasm>>();

async function resolveWasm(options: BackendOptions = {}): Promise<BloodkitWasm> {
  if (options.wasm) return options.wasm;
  const source = options.wasmSource ?? (await defaultWasmPath());
  if (typeof source === 'string') {
    let cached = wasmCache.get(source);
    if (!cached) {
      cached = BloodkitWasm.load(source);
      wasmCache.set(source, cached);
    }
    return cached;
  }
  return BloodkitWasm.load(source);
}

/**
 * Executes a one-shot sandboxed Bash command using either the zero-import Wasm
 * runtime (default) or the native CLI binary.
 */
export async function runOnce(
  request: RunRequest,
  options: BackendOptions = {},
): Promise<RunResponse> {
  const backend = options.backend ?? (options.binaryPath ? 'native' : 'wasm');
  if (backend === 'native') {
    return runOnceNative(request, { binaryPath: options.binaryPath });
  }
  const wasm = await resolveWasm(options);
  return wasm.run(request);
}

/**
 * Creates a persistent stateful Bash session using either the zero-import Wasm
 * runtime (default) or the native `--session-ndjson` CLI subprocess.
 */
export async function createSession(
  config?: SessionConfig,
  options: BackendOptions = {},
): Promise<BloodkitSession> {
  const backend = options.backend ?? (options.binaryPath ? 'native' : 'wasm');
  if (backend === 'native') {
    return createNativeSession(config, { binaryPath: options.binaryPath });
  }
  const wasm = await resolveWasm(options);
  return wasm.createSession(config);
}
