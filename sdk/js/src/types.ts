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

export type BatchCommandInput = string | { script: string; stdin?: string };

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

export function normalizeFiles(files?: FilesInput): FileEntry[] {
  if (!files) return [];
  if (Array.isArray(files)) {
    return files.map((f) =>
      f.encoding ? { path: f.path, content: f.content, encoding: f.encoding } : { path: f.path, content: f.content },
    );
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
  if (req.virtual_epoch !== undefined) wire.virtual_epoch = req.virtual_epoch;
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
  if (cfg?.virtual_epoch !== undefined) wire.virtual_epoch = cfg.virtual_epoch;
  return wire;
}
