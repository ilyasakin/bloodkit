import { type BatchCommandInput, type BloodkitSession, type ExecOptions, type RunRequest, type RunResponse, type RunWithStatsResult, type SessionConfig, type SessionExecResult, type SessionSnapshot, type WasmMeta } from './types.js';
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
    bloodkit_prewarm_mem?: (bytes: number) => number;
    bloodkit_run_json: (inPtr: number, inLen: number, outPtr: number, outLen: number) => bigint | number;
    bloodkit_session_create?: (cfgPtr: number, cfgLen: number) => bigint;
    bloodkit_session_exec?: (handle: bigint, reqPtr: number, reqLen: number, outPtr: number, outLen: number) => bigint | number;
    bloodkit_session_read_output?: (handle: bigint, outPtr: number, outLen: number) => bigint | number;
    bloodkit_session_exec_raw?: (handle: bigint, inPtr: number, inLen: number, outPtr: number, outLen: number) => bigint | number;
    bloodkit_session_read_raw_output?: (handle: bigint, outPtr: number, outLen: number) => bigint | number;
    bloodkit_session_exec_batch_raw?: (handle: bigint, inPtr: number, inLen: number, outPtr: number, outLen: number) => bigint | number;
    bloodkit_session_snapshot?: (handle: bigint, outPtr: number, outLen: number) => bigint | number;
    bloodkit_session_reset?: (handle: bigint) => number;
    bloodkit_session_destroy?: (handle: bigint) => number;
    bloodkit_session_create32?: (cfgPtr: number, cfgLen: number) => number;
    bloodkit_session_exec32?: (h32: number, reqPtr: number, reqLen: number, outPtr: number, outLen: number) => number;
    bloodkit_session_read_output32?: (h32: number, outPtr: number, outLen: number) => number;
    bloodkit_session_exec_raw32?: (h32: number, inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
    bloodkit_session_read_raw_output32?: (h32: number, outPtr: number, outLen: number) => number;
    bloodkit_session_exec_batch_raw32?: (h32: number, inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
    bloodkit_session_snapshot32?: (h32: number, outPtr: number, outLen: number) => number;
    bloodkit_session_reset32?: (h32: number) => number;
    bloodkit_session_destroy32?: (h32: number) => number;
}
/**
 * Zero-import WebAssembly runtime for bloodkit (works in both Browsers and Node.js).
 */
export declare class BloodkitWasm {
    readonly meta: WasmMeta;
    readonly usesU32Abi: boolean;
    readonly supportsBatchAbi: boolean;
    private readonly e;
    private readonly enc;
    private readonly dec;
    private memBuf;
    private u8;
    constructor(instance: WebAssembly.Instance, meta?: Partial<WasmMeta>);
    private syncMem;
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
 * Uses cached `Uint8Array`/`DataView` linear-memory views (zero per-call view
 * allocations, safe across `memory.grow`), persistent reusable Wasm scratch buffers,
 * ASCII fast-path UTF-8 marshaling, and auto-selects the zero-BigInt `u32` Binary ABI
 * (`bloodkit_session_exec_raw32` + `bloodkit_session_exec_batch_raw32`) when exported,
 * with automatic fallback to `u64` Binary ABI or JSON ABI on older `.wasm` builds.
 */
export declare class WasmBloodkitSession implements BloodkitSession {
    private readonly e;
    private readonly enc;
    private readonly dec;
    readonly backend: "wasm";
    readonly usesBinaryAbi: boolean;
    readonly usesU32Abi: boolean;
    readonly supportsBatchAbi: boolean;
    private handle;
    private handle32;
    private readonly initialCwd;
    private closed;
    private inCap;
    private inPtr;
    private outCap;
    private outPtr;
    private memBuf;
    private u8;
    private dv;
    constructor(e: BloodkitWasmExports, enc: TextEncoder, dec: TextDecoder, handle: bigint, initialCwd: string, handle32?: number);
    private syncMem;
    private assertOpen;
    private ensureInCap;
    private ensureOutCap;
    private readBufferedJsonOutput;
    private execBinarySync;
    private execJsonFallbackSync;
    execSync(script: string, options?: ExecOptions): SessionExecResult;
    exec(script: string, options?: ExecOptions): Promise<SessionExecResult>;
    /**
     * Executes multiple commands sequentially inside this persistent session.
     *
     * When the Wasm module exports `bloodkit_session_exec_batch_raw32` (or
     * `bloodkit_session_exec_batch_raw`), encodes all commands into one binary
     * batch frame and crosses the JS↔Wasm boundary exactly once. Falls back
     * cleanly to looping `execSync()` on older `.wasm` builds.
     */
    execBatchSync(commands: ReadonlyArray<BatchCommandInput>): SessionExecResult[];
    execBatch(commands: ReadonlyArray<BatchCommandInput>): Promise<SessionExecResult[]>;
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
