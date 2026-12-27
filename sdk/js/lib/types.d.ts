/**
 * Core TypeScript definitions for the bloodkit SDK (Wasm + Native NDJSON).
 */
export interface FileEntry {
    path: string;
    content: string;
    encoding?: 'utf8' | 'base64' | 'hex';
}
export interface EnvEntry {
    key: string;
    value: string;
}
export interface ChangeEntry {
    path: string;
    deleted: boolean;
    content: string;
}
export interface SandboxLimits {
    max_steps?: number;
    max_output_bytes?: number;
    max_vfs_bytes?: number;
    max_file_size?: number;
    max_file_count?: number;
    max_call_depth?: number;
    max_regex_steps?: number;
    max_loop_iters?: number;
}
export interface DenyHint {
    command: string;
    hint: string;
}
export interface GuardPolicy {
    read_only_paths?: string[];
    read_only_prefixes?: string[];
    allow_commands?: string[];
    deny_commands?: string[];
    deny_hints?: DenyHint[];
    default_deny_hint?: string;
}
export type FilesInput = FileEntry[] | Record<string, string>;
export type EnvInput = EnvEntry[] | Record<string, string>;
export interface RunRequest {
    script: string;
    stdin?: string;
    cwd?: string;
    files?: FilesInput;
    env?: EnvInput;
    limits?: SandboxLimits;
    policy?: GuardPolicy;
    virtual_epoch?: number;
}
export interface RunResponse {
    exit_code: number;
    stdout: string;
    stderr: string;
    changes: ChangeEntry[];
    stdout_truncated?: boolean;
    stderr_truncated?: boolean;
}
export interface RunWithStatsResult {
    response: RunResponse;
    durationMs: number;
    requestBytes: number;
    responseBytes: number;
}
export interface SessionConfig {
    cwd?: string;
    files?: FilesInput;
    env?: EnvInput;
    limits?: SandboxLimits;
    policy?: GuardPolicy;
    virtual_epoch?: number;
}
export interface ExecOptions {
    stdin?: string;
}
export type BatchCommandInput = string | {
    script: string;
    stdin?: string;
};
export interface SessionExecResult extends RunResponse {
    cwd: string;
}
export interface SessionSnapshot {
    cwd: string;
    files: FileEntry[];
    env: EnvEntry[];
    cumulative_changes: ChangeEntry[];
}
export interface WasmMeta {
    byteLength: number;
    importCount: number;
    imports: string[];
    exportCount: number;
    exports: string[];
    zeroImports: boolean;
    loadMs: number;
    source: string;
}
export interface BloodkitSession {
    readonly backend: 'wasm' | 'native' | 'napi';
    exec(script: string, options?: ExecOptions): Promise<SessionExecResult>;
    execBatch(commands: ReadonlyArray<BatchCommandInput>): Promise<SessionExecResult[]>;
    snapshot(): Promise<SessionSnapshot>;
    reset(): Promise<{
        cwd: string;
    }>;
    close(): Promise<void>;
}
export interface WireRunRequest {
    script: string;
    stdin: string;
    cwd: string;
    files: FileEntry[];
    env: EnvEntry[];
    limits?: SandboxLimits;
    policy?: GuardPolicy;
    virtual_epoch?: number;
}
export interface WireSessionConfig {
    cwd: string;
    files: FileEntry[];
    env: EnvEntry[];
    limits?: SandboxLimits;
    policy?: GuardPolicy;
    virtual_epoch?: number;
}
export declare function normalizeFiles(files?: FilesInput): FileEntry[];
export declare function normalizeEnv(env?: EnvInput): EnvEntry[];
export declare function toWireRunRequest(req: RunRequest): WireRunRequest;
export declare function toWireSessionConfig(cfg?: SessionConfig): WireSessionConfig;
