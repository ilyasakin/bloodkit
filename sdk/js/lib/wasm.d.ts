import { type BloodkitSession, type ExecOptions, type RunRequest, type RunResponse, type RunWithStatsResult, type SessionConfig, type SessionExecResult, type SessionSnapshot, type WasmMeta } from './types.js';
export type WasmSource = string | URL | ArrayBuffer | ArrayBufferView;
export interface WasmLoadOptions {
    /**
     * When true (default), throws if the compiled Wasm module declares any host imports.
     */
    requireZeroImports?: boolean;
}
interface BloodkitWasmExports {
    memory: WebAssembly.Memory;
    __wasm_call_ctors?: () => void;
    blood_alloc: (len: number, align: number) => number;
    blood_free: (ptr: number, len: number) => void;
    bloodkit_run_json: (inPtr: number, inLen: number, outPtr: number, outLen: number) => bigint | number;
    bloodkit_session_create?: (cfgPtr: number, cfgLen: number) => bigint;
    bloodkit_session_exec?: (handle: bigint, reqPtr: number, reqLen: number, outPtr: number, outLen: number) => bigint | number;
    bloodkit_session_read_output?: (handle: bigint, outPtr: number, outLen: number) => bigint | number;
    bloodkit_session_exec_raw?: (handle: bigint, inPtr: number, inLen: number, outPtr: number, outLen: number) => bigint | number;
    bloodkit_session_read_raw_output?: (handle: bigint, outPtr: number, outLen: number) => bigint | number;
    bloodkit_session_snapshot?: (handle: bigint, outPtr: number, outLen: number) => bigint | number;
    bloodkit_session_reset?: (handle: bigint) => number;
    bloodkit_session_destroy?: (handle: bigint) => number;
}
/**
 * Zero-import WebAssembly runtime for bloodkit (works in both Browsers and Node.js).
 */
export declare class BloodkitWasm {
    readonly meta: WasmMeta;
    private readonly e;
    private readonly enc;
    private readonly dec;
    constructor(instance: WebAssembly.Instance, meta?: Partial<WasmMeta>);
    /**
     * Loads, verifies zero host imports, and instantiates a bloodkit Wasm module.
     */
    static load(source: WasmSource, options?: WasmLoadOptions): Promise<BloodkitWasm>;
    /**
     * Returns true if the loaded Wasm module exports the Zero-JSON Binary ABI.
     */
    get supportsBinaryAbi(): boolean;
    /**
     * Executes a stateless one-shot RunRequest synchronously against the Wasm module.
     */
    run(request: RunRequest): RunResponse;
    /**
     * Executes a stateless one-shot RunRequest and returns timing + byte-size telemetry.
     */
    runWithStats(request: RunRequest): RunWithStatsResult;
    /**
     * Creates a stateful persistent Bash session backed by this zero-import Wasm instance.
     */
    createSession(config?: SessionConfig): WasmBloodkitSession;
}
/**
 * Persistent stateful session backed by a zero-import bloodkit Wasm module.
 *
 * Uses persistent reusable Wasm scratch buffers (allocated once per session and
 * freed on `close()`) and defaults to the Zero-JSON Binary ABI (`bloodkit_session_exec_raw`)
 * when exported by the Wasm module, with automatic fallback to `bloodkit_session_exec`.
 */
export declare class WasmBloodkitSession implements BloodkitSession {
    private readonly e;
    private readonly enc;
    private readonly dec;
    readonly backend: "wasm";
    readonly usesBinaryAbi: boolean;
    private handle;
    private readonly initialCwd;
    private closed;
    private inCap;
    private inPtr;
    private outCap;
    private outPtr;
    constructor(e: BloodkitWasmExports, enc: TextEncoder, dec: TextDecoder, handle: bigint, initialCwd: string);
    private assertOpen;
    private ensureInCap;
    private ensureOutCap;
    private readBufferedJsonOutput;
    private execBinarySync;
    private execJsonFallbackSync;
    execSync(script: string, options?: ExecOptions): SessionExecResult;
    exec(script: string, options?: ExecOptions): Promise<SessionExecResult>;
    snapshotSync(): SessionSnapshot;
    snapshot(): Promise<SessionSnapshot>;
    resetSync(): {
        cwd: string;
    };
    reset(): Promise<{
        cwd: string;
    }>;
    closeSync(): void;
    close(): Promise<void>;
}
export {};
