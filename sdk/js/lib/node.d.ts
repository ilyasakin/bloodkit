import { type BatchCommandInput, type BloodkitSession, type ExecOptions, type RunRequest, type RunResponse, type SessionConfig, type SessionExecResult, type SessionSnapshot } from './types.js';
export interface NativeBackendOptions {
    /**
     * Path to the native `bloodkit` CLI binary. Defaults to `<repo>/dist/bloodkit`.
     */
    binaryPath?: string;
}
export declare function defaultBinaryPath(): Promise<string>;
export declare function defaultWasmPath(): Promise<string>;
/**
 * Executes a stateless one-shot RunRequest via the native `bloodkit --json-stdio` binary.
 */
export declare function runOnceNative(request: RunRequest, options?: NativeBackendOptions): Promise<RunResponse>;
/**
 * Persistent stateful session backed by a native `bloodkit --session-ndjson` subprocess.
 */
export declare class NativeBloodkitSession implements BloodkitSession {
    readonly backend: "native";
    private readonly child;
    private readonly pending;
    private readonly exitPromise;
    private buffer;
    private stderrBuf;
    private closed;
    private exited;
    private constructor();
    static create(config?: SessionConfig, options?: NativeBackendOptions): Promise<NativeBloodkitSession>;
    private rejectAll;
    private send;
    exec(script: string, options?: ExecOptions): Promise<SessionExecResult>;
    execBatch(commands: ReadonlyArray<BatchCommandInput>): Promise<SessionExecResult[]>;
    snapshot(): Promise<SessionSnapshot>;
    reset(): Promise<{
        cwd: string;
    }>;
    close(): Promise<void>;
}
export declare function createNativeSession(config?: SessionConfig, options?: NativeBackendOptions): Promise<NativeBloodkitSession>;
export { NativeNapiSession, createNapiSession, defaultNapiAddonPath, isNapiAvailable, loadNapiAddon, type BloodkitNapiAddon, type NativeNapiOptions, } from './napi.js';
