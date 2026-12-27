import {
  type BatchCommandInput,
  type BloodkitSession,
  type ExecOptions,
  type SessionConfig,
  type SessionExecResult,
  type SessionSnapshot,
  toWireSessionConfig,
} from './types.js';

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

interface WireSessionSnapshotResponse {
  ok: boolean;
  error?: string;
  cwd?: string;
  files?: SessionSnapshot['files'];
  env?: SessionSnapshot['env'];
  changes?: SessionSnapshot['cumulative_changes'];
  cumulative_changes?: SessionSnapshot['cumulative_changes'];
}

const addonCache = new Map<string, BloodkitNapiAddon>();

export async function defaultNapiAddonPath(): Promise<string> {
  const pathMod = (await import('node:path' as string)) as {
    dirname: (p: string) => string;
    resolve: (...p: string[]) => string;
  };
  const urlMod = (await import('node:url' as string)) as {
    fileURLToPath: (u: string | URL) => string;
  };
  const here = pathMod.dirname(urlMod.fileURLToPath(import.meta.url));
  // sdk/js/lib/napi.js -> ../../../dist/bloodkit_napi.node
  return pathMod.resolve(here, '..', '..', '..', 'dist', 'bloodkit_napi.node');
}

export async function isNapiAvailable(options: NativeNapiOptions = {}): Promise<boolean> {
  try {
    const fsMod = (await import('node:fs' as string)) as {
      existsSync: (p: string) => boolean;
    };
    const p = options.addonPath ?? (await defaultNapiAddonPath());
    return fsMod.existsSync(p);
  } catch {
    return false;
  }
}

export async function loadNapiAddon(options: NativeNapiOptions = {}): Promise<BloodkitNapiAddon> {
  const addonPath = options.addonPath ?? (await defaultNapiAddonPath());
  const cached = addonCache.get(addonPath);
  if (cached) return cached;
  const modMod = (await import('node:module' as string)) as {
    createRequire: (url: string) => (id: string) => unknown;
  };
  const req = modMod.createRequire(import.meta.url);
  const loaded = req(addonPath) as BloodkitNapiAddon;
  if (
    typeof loaded?.createSession !== 'function' ||
    typeof loaded?.execRaw !== 'function' ||
    typeof loaded?.snapshot !== 'function' ||
    typeof loaded?.reset !== 'function' ||
    typeof loaded?.destroySession !== 'function'
  ) {
    throw new Error(`Invalid bloodkit N-API addon at ${addonPath}`);
  }
  addonCache.set(addonPath, loaded);
  return loaded;
}

/**
 * In-process persistent stateful session backed by the compiled C11 Node N-API
 * addon (`dist/bloodkit_napi.node`) linked directly to `libbloodkit`.
 *
 * Zero subprocesses, zero pipe syscalls, and zero JSON on `exec()`.
 */
export class NativeNapiSession implements BloodkitSession {
  readonly backend = 'napi' as const;
  private handle: bigint;
  private readonly initialCwd: string;
  private closed = false;

  constructor(
    private readonly addon: BloodkitNapiAddon,
    handle: bigint,
    initialCwd: string,
  ) {
    this.handle = handle;
    this.initialCwd = initialCwd;
  }

  static async create(
    config?: SessionConfig,
    options: NativeNapiOptions = {},
  ): Promise<NativeNapiSession> {
    const addon = await loadNapiAddon(options);
    const wire = toWireSessionConfig(config);
    const handle = addon.createSession(JSON.stringify(wire));
    if (handle === 0n) {
      throw new Error('bloodkit N-API createSession failed');
    }
    return new NativeNapiSession(addon, handle, wire.cwd);
  }

  private assertOpen(): void {
    if (this.closed || this.handle === 0n) {
      throw new Error('bloodkit session is closed');
    }
  }

  execSync(script: string, options: ExecOptions = {}): SessionExecResult {
    this.assertOpen();
    return this.addon.execRaw(this.handle, script, options.stdin ?? '');
  }

  async exec(script: string, options?: ExecOptions): Promise<SessionExecResult> {
    return this.execSync(script, options);
  }

  execBatchSync(commands: ReadonlyArray<BatchCommandInput>): SessionExecResult[] {
    this.assertOpen();
    const results = new Array<SessionExecResult>(commands.length);
    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      results[i] =
        typeof cmd === 'string'
          ? this.addon.execRaw(this.handle, cmd, '')
          : this.addon.execRaw(this.handle, cmd.script, cmd.stdin ?? '');
    }
    return results;
  }

  async execBatch(commands: ReadonlyArray<BatchCommandInput>): Promise<SessionExecResult[]> {
    return this.execBatchSync(commands);
  }

  snapshotSync(): SessionSnapshot {
    this.assertOpen();
    const raw = this.addon.snapshot(this.handle);
    const parsed = JSON.parse(raw) as WireSessionSnapshotResponse;
    if (!parsed.ok) {
      throw new Error(parsed.error ?? 'bloodkit session snapshot failed');
    }
    return {
      cwd: parsed.cwd ?? this.initialCwd,
      files: parsed.files ?? [],
      env: parsed.env ?? [],
      cumulative_changes: parsed.cumulative_changes ?? parsed.changes ?? [],
    };
  }

  async snapshot(): Promise<SessionSnapshot> {
    return this.snapshotSync();
  }

  resetSync(): { cwd: string } {
    this.assertOpen();
    if (!this.addon.reset(this.handle)) {
      throw new Error('bloodkit session reset failed (invalid handle)');
    }
    return { cwd: this.initialCwd };
  }

  async reset(): Promise<{ cwd: string }> {
    return this.resetSync();
  }

  closeSync(): void {
    if (this.closed) return;
    this.closed = true;
    const h = this.handle;
    this.handle = 0n;
    if (h !== 0n) {
      this.addon.destroySession(h);
    }
  }

  async close(): Promise<void> {
    this.closeSync();
  }
}

export async function createNapiSession(
  config?: SessionConfig,
  options?: NativeNapiOptions,
): Promise<NativeNapiSession> {
  return NativeNapiSession.create(config, options);
}
