import { type BatchCommandInput, type BloodkitSession, type ExecOptions, type SessionConfig, type SessionExecResult, type SessionSnapshot } from './types.js';
export interface NativeNapiOptions {
    /**
     * Path to the compiled Node N-API addon (`bloodkit_napi.node`).
     * Defaults to `<repo>/dist/bloodkit_napi.node`.
     */
    addonPath?: string;
}
export interface BloodkitNapiAddon {
    createSession(configJson: string): bigint;
    execRaw(handle: bigint, script: string, stdin?: string): SessionExecResult;
    execRawBytes(handle: bigint, script: string, stdin?: string): Uint8Array;
    snapshot(handle: bigint): string;
    reset(handle: bigint): boolean;
    destroySession(handle: bigint): boolean;
}
export declare function defaultNapiAddonPath(): Promise<string>;
export declare function isNapiAvailable(options?: NativeNapiOptions): Promise<boolean>;
export declare function loadNapiAddon(options?: NativeNapiOptions): Promise<BloodkitNapiAddon>;
/**
 * In-process persistent stateful session backed by the compiled C11 Node N-API
 * addon (`dist/bloodkit_napi.node`) linked directly to `libbloodkit`.
 *
 * Zero subprocesses, zero pipe syscalls, and zero JSON on `exec()`.
 */
export declare class NativeNapiSession implements BloodkitSession {
    private readonly addon;
    readonly backend: "napi";
    private handle;
    private readonly initialCwd;
    private closed;
    constructor(addon: BloodkitNapiAddon, handle: bigint, initialCwd: string);
    static create(config?: SessionConfig, options?: NativeNapiOptions): Promise<NativeNapiSession>;
    private assertOpen;
    execSync(script: string, options?: ExecOptions): SessionExecResult;
    exec(script: string, options?: ExecOptions): Promise<SessionExecResult>;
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
export declare function createNapiSession(config?: SessionConfig, options?: NativeNapiOptions): Promise<NativeNapiSession>;
