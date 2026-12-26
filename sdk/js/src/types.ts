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
  reset(): Promise<{ cwd: string }>;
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

export function normalizeFiles(files?: FilesInput): FileEntry[] {
  if (!files) return [];
  if (Array.isArray(files)) {
    return files.map((f) => ({ path: f.path, content: f.content }));
  }
  return Object.entries(files)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, content]) => ({ path, content }));
}

export function normalizeEnv(env?: EnvInput): EnvEntry[] {
  if (!env) return [];
  if (Array.isArray(env)) {
    return env.map((e) => ({ key: e.key, value: e.value }));
  }
  return Object.entries(env)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => ({ key, value }));
}

export function toWireRunRequest(req: RunRequest): WireRunRequest {
  const wire: WireRunRequest = {
    script: req.script,
    stdin: req.stdin ?? '',
    cwd: req.cwd ?? '/work',
    files: normalizeFiles(req.files),
    env: normalizeEnv(req.env),
  };
  if (req.limits) wire.limits = req.limits;
  if (req.policy) wire.policy = req.policy;
  return wire;
}

export function toWireSessionConfig(cfg?: SessionConfig): WireSessionConfig {
  const wire: WireSessionConfig = {
    cwd: cfg?.cwd ?? '/work',
    files: normalizeFiles(cfg?.files),
    env: normalizeEnv(cfg?.env),
  };
  if (cfg?.limits) wire.limits = cfg.limits;
  if (cfg?.policy) wire.policy = cfg.policy;
  return wire;
}
