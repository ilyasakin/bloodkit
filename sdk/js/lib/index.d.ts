export * from './types.js';
export { BloodkitWasm, WasmBloodkitSession, type WasmLoadOptions, type WasmSource } from './wasm.js';
export { NativeBloodkitSession, createNativeSession, runOnceNative, defaultBinaryPath, defaultWasmPath, type NativeBackendOptions, } from './node.js';
import type { BloodkitSession, RunRequest, RunResponse, SessionConfig } from './types.js';
import { BloodkitWasm, type WasmSource } from './wasm.js';
export interface BackendOptions {
    backend?: 'wasm' | 'native';
    /** Pre-loaded BloodkitWasm instance (avoids reloading Wasm bytes). */
    wasm?: BloodkitWasm;
    /** Path, URL, ArrayBuffer, or Uint8Array for bloodkit.wasm. */
    wasmSource?: WasmSource;
    /** Path to the native bloodkit CLI binary when backend === 'native'. */
    binaryPath?: string;
}
/**
 * Executes a one-shot sandboxed Bash command using either the zero-import Wasm
 * runtime (default) or the native CLI binary.
 */
export declare function runOnce(request: RunRequest, options?: BackendOptions): Promise<RunResponse>;
/**
 * Creates a persistent stateful Bash session using either the zero-import Wasm
 * runtime (default) or the native `--session-ndjson` CLI subprocess.
 */
export declare function createSession(config?: SessionConfig, options?: BackendOptions): Promise<BloodkitSession>;
