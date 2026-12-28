import {
  type BatchCommandInput,
  type BloodkitSession,
  type ExecOptions,
  type RunRequest,
  type RunResponse,
  type SessionConfig,
  type SessionExecResult,
  type SessionSnapshot,
  toWireRunRequest,
  toWireSessionConfig,
} from './types.js';

export interface NativeBackendOptions {
  /**
   * Path to the native `bloodkit` CLI binary. Defaults to `<repo>/dist/bloodkit`.
   */
  binaryPath?: string;
}

interface ChildProcessLike {
  stdin: {
    write: (chunk: string, cb?: (err?: Error | null) => void) => boolean;
    end: () => void;
  };
  stdout: {
    setEncoding: (enc: string) => void;
    on: (event: string, listener: (chunk: string) => void) => void;
  };
  stderr: {
    setEncoding: (enc: string) => void;
    on: (event: string, listener: (chunk: string) => void) => void;
  };
  on: (event: string, listener: (...args: unknown[]) => void) => void;
  kill: (signal?: string) => boolean;
}

interface ChildProcessModule {
  spawn: (
    command: string,
    args: string[],
    options?: { stdio?: ['pipe', 'pipe', 'pipe'] },
  ) => ChildProcessLike;
}

interface PendingRpc {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

async function loadChildProcess(): Promise<ChildProcessModule> {
  return (await import('node:child_process' as string)) as ChildProcessModule;
}

export async function defaultBinaryPath(): Promise<string> {
  const pathMod = (await import('node:path' as string)) as {
    dirname: (p: string) => string;
    resolve: (...p: string[]) => string;
  };
  const urlMod = (await import('node:url' as string)) as {
    fileURLToPath: (u: string | URL) => string;
  };
  const here = pathMod.dirname(urlMod.fileURLToPath(import.meta.url));
  // sdk/js/lib/node.js -> ../../../dist/bloodkit
  return pathMod.resolve(here, '..', '..', '..', 'dist', 'bloodkit');
}

export async function defaultWasmPath(): Promise<string> {
  const pathMod = (await import('node:path' as string)) as {
    dirname: (p: string) => string;
    resolve: (...p: string[]) => string;
  };
  const urlMod = (await import('node:url' as string)) as {
    fileURLToPath: (u: string | URL) => string;
  };
  const fsMod = (await import('node:fs' as string)) as {
    existsSync: (p: string) => boolean;
  };
  const here = pathMod.dirname(urlMod.fileURLToPath(import.meta.url));
  const candidates = [
    // Bundled npm package root (bloodkit-wasm/bloodkit.wasm)
    pathMod.resolve(here, '..', 'bloodkit.wasm'),
    // In-repo build outputs (sdk/js/lib/node.js -> ../../../dist|web/bloodkit.wasm)
    pathMod.resolve(here, '..', '..', '..', 'dist', 'bloodkit.wasm'),
    pathMod.resolve(here, '..', '..', '..', 'web', 'bloodkit.wasm'),
  ];
  for (const c of candidates) {
    if (fsMod.existsSync(c)) return c;
  }
  return candidates[0];
}

/**
 * Executes a stateless one-shot RunRequest via the native `bloodkit --json-stdio` binary.
 */
export async function runOnceNative(
  request: RunRequest,
  options: NativeBackendOptions = {},
): Promise<RunResponse> {
  const cp = await loadChildProcess();
  const bin = options.binaryPath ?? (await defaultBinaryPath());
  const payload = JSON.stringify(toWireRunRequest(request));

  return new Promise<RunResponse>((resolve, reject) => {
    const child = cp.spawn(bin, ['--json-stdio'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      reject(err instanceof Error ? err : new Error(String(err)));
    });
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`bloodkit --json-stdio exited with code ${String(code)}: ${stderr.trim()}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as RunResponse);
      } catch (err) {
        reject(new Error(`bloodkit --json-stdio invalid JSON output: ${String(err)}`));
      }
    });
    child.stdin.write(payload);
    child.stdin.end();
  });
}

/**
 * Persistent stateful session backed by a native `bloodkit --session-ndjson` subprocess.
 */
export class NativeBloodkitSession implements BloodkitSession {
  readonly backend = 'native' as const;
  private readonly child: ChildProcessLike;
  private readonly pending: PendingRpc[] = [];
  private readonly exitPromise: Promise<void>;
  private buffer = '';
  private stderrBuf = '';
  private closed = false;
  private exited = false;

  private constructor(child: ChildProcessLike) {
    this.child = child;
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');

    this.child.stderr.on('data', (chunk) => {
      this.stderrBuf += chunk;
    });

    this.child.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      let idx = this.buffer.indexOf('\n');
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, '');
        this.buffer = this.buffer.slice(idx + 1);
        if (line.length > 0) {
          const next = this.pending.shift();
          if (next) {
            try {
              next.resolve(JSON.parse(line) as Record<string, unknown>);
            } catch (err) {
              next.reject(new Error(`bloodkit --session-ndjson invalid JSON line: ${String(err)}`));
            }
          }
        }
        idx = this.buffer.indexOf('\n');
      }
    });

    this.exitPromise = new Promise<void>((resolve) => {
      this.child.on('error', (err) => {
        this.exited = true;
        const wrapped = err instanceof Error ? err : new Error(String(err));
        this.rejectAll(wrapped);
        resolve();
      });
      this.child.on('close', (code) => {
        this.exited = true;
        if (this.pending.length > 0) {
          const msg = `bloodkit --session-ndjson exited unexpectedly (code=${String(code)}): ${this.stderrBuf.trim()}`;
          this.rejectAll(new Error(msg));
        }
        resolve();
      });
    });
  }

  static async create(
    config?: SessionConfig,
    options: NativeBackendOptions = {},
  ): Promise<NativeBloodkitSession> {
    const cp = await loadChildProcess();
    const bin = options.binaryPath ?? (await defaultBinaryPath());
    const child = cp.spawn(bin, ['--session-ndjson'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const session = new NativeBloodkitSession(child);
    const wire = toWireSessionConfig(config);
    const reply = await session.send({
      op: 'init',
      cwd: wire.cwd,
      files: wire.files,
      env: wire.env,
    });
    if (!reply.ok) {
      await session.close();
      throw new Error(String(reply.error ?? 'bloodkit session init failed'));
    }
    return session;
  }

  private rejectAll(err: Error): void {
    while (this.pending.length > 0) {
      const p = this.pending.shift();
      p?.reject(err);
    }
  }

  private send(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.closed || this.exited) {
      return Promise.reject(new Error('bloodkit session is closed'));
    }
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      this.pending.push({ resolve, reject });
      this.child.stdin.write(JSON.stringify(payload) + '\n', (err) => {
        if (err) {
          const idx = this.pending.findIndex((p) => p.reject === reject);
          if (idx !== -1) this.pending.splice(idx, 1);
          reject(err);
        }
      });
    });
  }

  async exec(script: string, options: ExecOptions = {}): Promise<SessionExecResult> {
    const reply = await this.send({
      op: 'exec',
      script,
      stdin: options.stdin ?? '',
    });
    if (!reply.ok) {
      throw new Error(String(reply.error ?? 'bloodkit session exec failed'));
    }
    return {
      exit_code: Number(reply.exit_code ?? 0),
      stdout: String(reply.stdout ?? ''),
      stderr: String(reply.stderr ?? ''),
      changes: (reply.changes as SessionExecResult['changes']) ?? [],
      cwd: String(reply.cwd ?? '/work'),
      stdout_truncated: Boolean(reply.stdout_truncated),
      stderr_truncated: Boolean(reply.stderr_truncated),
    };
  }

  async execBatch(commands: ReadonlyArray<BatchCommandInput>): Promise<SessionExecResult[]> {
    if (this.closed || this.exited) {
      throw new Error('bloodkit session is closed');
    }
    const results = new Array<SessionExecResult>(commands.length);
    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      results[i] =
        typeof cmd === 'string'
          ? await this.exec(cmd)
          : await this.exec(cmd.script, cmd.stdin !== undefined ? { stdin: cmd.stdin } : undefined);
    }
    return results;
  }

  async snapshot(): Promise<SessionSnapshot> {
    const reply = await this.send({ op: 'snapshot' });
    if (!reply.ok) {
      throw new Error(String(reply.error ?? 'bloodkit session snapshot failed'));
    }
    return {
      cwd: String(reply.cwd ?? '/work'),
      files: (reply.files as SessionSnapshot['files']) ?? [],
      env: (reply.env as SessionSnapshot['env']) ?? [],
      cumulative_changes:
        (reply.cumulative_changes as SessionSnapshot['cumulative_changes']) ??
        (reply.changes as SessionSnapshot['cumulative_changes']) ??
        [],
    };
  }

  async reset(): Promise<{ cwd: string }> {
    const reply = await this.send({ op: 'reset' });
    if (!reply.ok) {
      throw new Error(String(reply.error ?? 'bloodkit session reset failed'));
    }
    return { cwd: String(reply.cwd ?? '/work') };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    if (!this.exited) {
      try {
        await this.send({ op: 'close' });
      } catch {
        this.child.kill('SIGTERM');
      }
      this.child.stdin.end();
    }
    this.closed = true;
    await this.exitPromise;
  }
}

export async function createNativeSession(
  config?: SessionConfig,
  options?: NativeBackendOptions,
): Promise<NativeBloodkitSession> {
  return NativeBloodkitSession.create(config, options);
}

export {
  NativeNapiSession,
  createNapiSession,
  defaultNapiAddonPath,
  isNapiAvailable,
  loadNapiAddon,
  type BloodkitNapiAddon,
  type NativeNapiOptions,
} from './napi.js';
