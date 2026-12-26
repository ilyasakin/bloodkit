/**
 * Core TypeScript definitions for the bloodkit SDK (Wasm + Native NDJSON).
 */
export interface FileEntry {
    path: string;
    content: string;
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
    maxSteps?: number;
    maxOutputBytes?: number;
    maxFiles?: number;
    maxFileBytes?: number;
    maxDepth?: number;
}
export interface GuardPolicy {
    readOnly?: boolean;
    allowPaths?: string[];
    denyPaths?: string[];
    maxCommandLength?: number;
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
}
export interface RunResponse {
    exit_code: number;
    stdout: string;
    stderr: string;
    changes: ChangeEntry[];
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
}
export interface ExecOptions {
    stdin?: string;
}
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
    readonly backend: 'wasm' | 'native';
    exec(script: string, options?: ExecOptions): Promise<SessionExecResult>;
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
}
export interface WireSessionConfig {
    cwd: string;
    files: FileEntry[];
    env: EnvEntry[];
    limits?: SandboxLimits;
    policy?: GuardPolicy;
}
export declare function normalizeFiles(files?: FilesInput): FileEntry[];
export declare function normalizeEnv(env?: EnvInput): EnvEntry[];
export declare function toWireRunRequest(req: RunRequest): WireRunRequest;
export declare function toWireSessionConfig(cfg?: SessionConfig): WireSessionConfig;
