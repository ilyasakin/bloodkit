export * from './types.js';
export { BINARY_HEADER_SIZE, BINARY_FLAG_STDOUT_TRUNCATED, BINARY_FLAG_STDERR_TRUNCATED, BINARY_FLAG_ERROR, UTF8_FAST_THRESHOLD, encodeUtf8Fast, decodeUtf8Fast, decodeRawExecResponse, decodeRawExecResponseAt, decodeBatchRawExecResponse, decodeBatchRawExecResponseAt, writeRawExecRequestBytes, writeRawExecRequestBytesAt, writeBatchRawExecRequestBytesAt, } from './binary.js';
export { BloodkitWasm, WasmBloodkitSession } from './wasm.js';
export { NativeBloodkitSession, createNativeSession, runOnceNative, defaultBinaryPath, defaultWasmPath, } from './node.js';
export { NativeNapiSession, createNapiSession, defaultNapiAddonPath, isNapiAvailable, loadNapiAddon, } from './napi.js';
import { BloodkitWasm } from './wasm.js';
import { createNativeSession, defaultWasmPath, runOnceNative } from './node.js';
import { createNapiSession } from './napi.js';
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
 * Creates a persistent stateful Bash session using the zero-import Wasm
 * runtime (default, Zero-JSON Binary ABI), the in-process Native N-API addon
 * (`backend: 'napi'`), or the native `--session-ndjson` CLI subprocess
 * (`backend: 'native'`).
 */
export async function createSession(config, options = {}) {
    const backend = options.backend ?? (options.addonPath ? 'napi' : options.binaryPath ? 'native' : 'wasm');
    if (backend === 'napi') {
        return createNapiSession(config, { addonPath: options.addonPath });
    }
    if (backend === 'native') {
        return createNativeSession(config, { binaryPath: options.binaryPath });
    }
    const wasm = await resolveWasm(options);
    return wasm.createSession(config);
}
