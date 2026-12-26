export * from './types.js';
export { BloodkitWasm, WasmBloodkitSession } from './wasm.js';
export { NativeBloodkitSession, createNativeSession, runOnceNative, defaultBinaryPath, defaultWasmPath, } from './node.js';
import { BloodkitWasm } from './wasm.js';
import { createNativeSession, defaultWasmPath, runOnceNative } from './node.js';
const wasmCache = new Map();
async function resolveWasm(options = {}) {
    if (options.wasm)
        return options.wasm;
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
export async function runOnce(request, options = {}) {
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
export async function createSession(config, options = {}) {
    const backend = options.backend ?? (options.binaryPath ? 'native' : 'wasm');
    if (backend === 'native') {
        return createNativeSession(config, { binaryPath: options.binaryPath });
    }
    const wasm = await resolveWasm(options);
    return wasm.createSession(config);
}
