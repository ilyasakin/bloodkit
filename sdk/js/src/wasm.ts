import {
  type BloodkitSession,
  type ExecOptions,
  type RunRequest,
  type RunResponse,
  type RunWithStatsResult,
  type SessionConfig,
  type SessionExecResult,
  type SessionSnapshot,
  type WasmMeta,
  toWireRunRequest,
  toWireSessionConfig,
} from './types.js';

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
  bloodkit_session_exec?: (
    handle: bigint,
    reqPtr: number,
    reqLen: number,
    outPtr: number,
    outLen: number,
  ) => bigint | number;
  bloodkit_session_read_output?: (handle: bigint, outPtr: number, outLen: number) => bigint | number;
  bloodkit_session_snapshot?: (handle: bigint, outPtr: number, outLen: number) => bigint | number;
  bloodkit_session_reset?: (handle: bigint) => number;
  bloodkit_session_destroy?: (handle: bigint) => number;
}

interface WireSessionExecResponse {
  ok: boolean;
  error?: string;
  exit_code?: number;
  stdout?: string;
  stderr?: string;
  changes?: RunResponse['changes'];
  cwd?: string;
  stdout_truncated?: boolean;
  stderr_truncated?: boolean;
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

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function isHttpUrl(s: string): boolean {
  return s.startsWith('http://') || s.startsWith('https://') || s.startsWith('blob:') || s.startsWith('data:');
}

function isNodeRuntime(): boolean {
  const g = globalThis as unknown as { process?: { versions?: { node?: string } } };
  return typeof g.process?.versions?.node === 'string';
}

async function loadWasmBytes(source: WasmSource): Promise<{ bytes: Uint8Array; label: string }> {
  if (source instanceof ArrayBuffer) {
    return { bytes: new Uint8Array(source), label: '<ArrayBuffer>' };
  }
  if (ArrayBuffer.isView(source)) {
    return {
      bytes: new Uint8Array(source.buffer, source.byteOffset, source.byteLength),
      label: '<Uint8Array>',
    };
  }
  const label = source instanceof URL ? source.href : source;
  if (isNodeRuntime() && (source instanceof URL ? source.protocol === 'file:' : !isHttpUrl(source))) {
    const fsMod = (await import('node:fs/promises' as string)) as {
      readFile: (path: string | URL) => Promise<Uint8Array>;
    };
    const buf = await fsMod.readFile(source);
    return { bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), label };
  }
  const res = await fetch(source);
  if (!res.ok) {
    throw new Error(`Failed to load bloodkit Wasm from ${label} (HTTP ${res.status})`);
  }
  const ab = await res.arrayBuffer();
  return { bytes: new Uint8Array(ab), label };
}

/**
 * Zero-import WebAssembly runtime for bloodkit (works in both Browsers and Node.js).
 */
export class BloodkitWasm {
  readonly meta: WasmMeta;
  private readonly e: BloodkitWasmExports;
  private readonly enc = new TextEncoder();
  private readonly dec = new TextDecoder();

  constructor(instance: WebAssembly.Instance, meta: Partial<WasmMeta> = {}) {
    this.e = instance.exports as unknown as BloodkitWasmExports;
    if (typeof this.e.__wasm_call_ctors === 'function') {
      this.e.__wasm_call_ctors();
    }
    const importCount = meta.importCount ?? 0;
    this.meta = {
      byteLength: meta.byteLength ?? 0,
      importCount,
      imports: meta.imports ?? [],
      exportCount: meta.exportCount ?? 0,
      exports: meta.exports ?? [],
      zeroImports: importCount === 0,
      loadMs: meta.loadMs ?? 0,
      source: meta.source ?? '<unknown>',
    };
  }

  /**
   * Loads, verifies zero host imports, and instantiates a bloodkit Wasm module.
   */
  static async load(source: WasmSource, options: WasmLoadOptions = {}): Promise<BloodkitWasm> {
    const requireZeroImports = options.requireZeroImports ?? true;
    const t0 = nowMs();
    const { bytes, label } = await loadWasmBytes(source);
    const mod = await WebAssembly.compile(bytes as unknown as BufferSource);
    const imports = WebAssembly.Module.imports(mod);
    const exportsList = WebAssembly.Module.exports(mod);
    if (requireZeroImports && imports.length !== 0) {
      const names = imports.map((im) => `${im.module}.${im.name}`).join(', ');
      throw new Error(`bloodkit Wasm security invariant violated: expected 0 imports, got ${imports.length} (${names})`);
    }
    const instance = await WebAssembly.instantiate(mod, {});
    const t1 = nowMs();
    return new BloodkitWasm(instance, {
      byteLength: bytes.byteLength,
      importCount: imports.length,
      imports: imports.map((im) => `${im.module}.${im.name}`),
      exportCount: exportsList.length,
      exports: exportsList.map((ex) => ex.name),
      loadMs: Math.max(0, t1 - t0),
      source: label,
    });
  }

  /**
   * Executes a stateless one-shot RunRequest synchronously against the Wasm module.
   */
  run(request: RunRequest): RunResponse {
    const wire = toWireRunRequest(request);
    const reqBytes = this.enc.encode(JSON.stringify(wire));
    const inAllocLen = Math.max(1, reqBytes.length);
    const inPtr = this.e.blood_alloc(inAllocLen, 16) >>> 0;
    let outCap = 256 * 1024;
    let outPtr = this.e.blood_alloc(outCap, 16) >>> 0;
    try {
      new Uint8Array(this.e.memory.buffer, inPtr, reqBytes.length).set(reqBytes);
      let n = Number(this.e.bloodkit_run_json(inPtr, reqBytes.length, outPtr, outCap));
      if (n < 0) {
        this.e.blood_free(outPtr, outCap);
        outCap = -n + 1024;
        outPtr = this.e.blood_alloc(outCap, 16) >>> 0;
        new Uint8Array(this.e.memory.buffer, inPtr, reqBytes.length).set(reqBytes);
        n = Number(this.e.bloodkit_run_json(inPtr, reqBytes.length, outPtr, outCap));
      }
      if (n < 0) {
        throw new Error(`bloodkit Wasm output buffer allocation failed (code ${n})`);
      }
      const raw = this.dec.decode(new Uint8Array(this.e.memory.buffer, outPtr, n));
      return JSON.parse(raw) as RunResponse;
    } finally {
      this.e.blood_free(inPtr, inAllocLen);
      this.e.blood_free(outPtr, outCap);
    }
  }

  /**
   * Executes a stateless one-shot RunRequest and returns timing + byte-size telemetry.
   */
  runWithStats(request: RunRequest): RunWithStatsResult {
    const wire = toWireRunRequest(request);
    const reqJson = JSON.stringify(wire);
    const t0 = nowMs();
    const response = this.run(request);
    const t1 = nowMs();
    const resJson = JSON.stringify(response);
    return {
      response,
      durationMs: Math.max(0, t1 - t0),
      requestBytes: this.enc.encode(reqJson).length,
      responseBytes: this.enc.encode(resJson).length,
    };
  }

  /**
   * Creates a stateful persistent Bash session backed by this zero-import Wasm instance.
   */
  createSession(config?: SessionConfig): WasmBloodkitSession {
    if (
      typeof this.e.bloodkit_session_create !== 'function' ||
      typeof this.e.bloodkit_session_exec !== 'function' ||
      typeof this.e.bloodkit_session_read_output !== 'function' ||
      typeof this.e.bloodkit_session_snapshot !== 'function' ||
      typeof this.e.bloodkit_session_reset !== 'function' ||
      typeof this.e.bloodkit_session_destroy !== 'function'
    ) {
      throw new Error('Loaded bloodkit.wasm does not export stateful session ABI (rebuild with ./scripts/build.sh)');
    }
    const wire = toWireSessionConfig(config);
    const cfgBytes = this.enc.encode(JSON.stringify(wire));
    const allocLen = Math.max(1, cfgBytes.length);
    const ptr = this.e.blood_alloc(allocLen, 16) >>> 0;
    let handle = 0n;
    try {
      new Uint8Array(this.e.memory.buffer, ptr, cfgBytes.length).set(cfgBytes);
      handle = BigInt(this.e.bloodkit_session_create(ptr, cfgBytes.length));
    } finally {
      this.e.blood_free(ptr, allocLen);
    }
    if (handle === 0n) {
      throw new Error('bloodkit_session_create failed (invalid session config or allocation error)');
    }
    return new WasmBloodkitSession(this.e, this.enc, this.dec, handle, wire.cwd);
  }
}

/**
 * Persistent stateful session backed by a zero-import bloodkit Wasm module.
 */
export class WasmBloodkitSession implements BloodkitSession {
  readonly backend = 'wasm' as const;
  private handle: bigint;
  private readonly initialCwd: string;
  private closed = false;

  constructor(
    private readonly e: BloodkitWasmExports,
    private readonly enc: TextEncoder,
    private readonly dec: TextDecoder,
    handle: bigint,
    initialCwd: string,
  ) {
    this.handle = handle;
    this.initialCwd = initialCwd;
  }

  private assertOpen(): void {
    if (this.closed || this.handle === 0n) {
      throw new Error('bloodkit session is closed');
    }
  }

  private readBufferedOutput(initialResult: number, outPtr: number, outCap: number): { raw: string; ptr: number; cap: number } {
    let ptr = outPtr;
    let cap = outCap;
    let n = initialResult;
    if (n < 0) {
      this.e.blood_free(ptr, cap);
      cap = -n + 1024;
      ptr = this.e.blood_alloc(cap, 16) >>> 0;
      n = Number(this.e.bloodkit_session_read_output!(this.handle, ptr, cap));
    }
    if (n < 0) {
      throw new Error(`bloodkit Wasm session output read failed (code ${n})`);
    }
    const raw = this.dec.decode(new Uint8Array(this.e.memory.buffer, ptr, n));
    return { raw, ptr, cap };
  }

  execSync(script: string, options: ExecOptions = {}): SessionExecResult {
    this.assertOpen();
    const reqBytes = this.enc.encode(JSON.stringify({ script, stdin: options.stdin ?? '' }));
    const inAllocLen = Math.max(1, reqBytes.length);
    const inPtr = this.e.blood_alloc(inAllocLen, 16) >>> 0;
    let outCap = 256 * 1024;
    let outPtr = this.e.blood_alloc(outCap, 16) >>> 0;
    try {
      new Uint8Array(this.e.memory.buffer, inPtr, reqBytes.length).set(reqBytes);
      const first = Number(this.e.bloodkit_session_exec!(this.handle, inPtr, reqBytes.length, outPtr, outCap));
      const res = this.readBufferedOutput(first, outPtr, outCap);
      outPtr = res.ptr;
      outCap = res.cap;
      const parsed = JSON.parse(res.raw) as WireSessionExecResponse;
      if (!parsed.ok) {
        throw new Error(parsed.error ?? 'bloodkit session exec failed');
      }
      return {
        exit_code: parsed.exit_code ?? 0,
        stdout: parsed.stdout ?? '',
        stderr: parsed.stderr ?? '',
        changes: parsed.changes ?? [],
        cwd: parsed.cwd ?? this.initialCwd,
        stdout_truncated: Boolean(parsed.stdout_truncated),
        stderr_truncated: Boolean(parsed.stderr_truncated),
      };
    } finally {
      this.e.blood_free(inPtr, inAllocLen);
      this.e.blood_free(outPtr, outCap);
    }
  }

  async exec(script: string, options?: ExecOptions): Promise<SessionExecResult> {
    return this.execSync(script, options);
  }

  snapshotSync(): SessionSnapshot {
    this.assertOpen();
    let outCap = 256 * 1024;
    let outPtr = this.e.blood_alloc(outCap, 16) >>> 0;
    try {
      const first = Number(this.e.bloodkit_session_snapshot!(this.handle, outPtr, outCap));
      const res = this.readBufferedOutput(first, outPtr, outCap);
      outPtr = res.ptr;
      outCap = res.cap;
      const parsed = JSON.parse(res.raw) as WireSessionSnapshotResponse;
      if (!parsed.ok) {
        throw new Error(parsed.error ?? 'bloodkit session snapshot failed');
      }
      return {
        cwd: parsed.cwd ?? this.initialCwd,
        files: parsed.files ?? [],
        env: parsed.env ?? [],
        cumulative_changes: parsed.cumulative_changes ?? parsed.changes ?? [],
      };
    } finally {
      this.e.blood_free(outPtr, outCap);
    }
  }

  async snapshot(): Promise<SessionSnapshot> {
    return this.snapshotSync();
  }

  resetSync(): { cwd: string } {
    this.assertOpen();
    const ok = this.e.bloodkit_session_reset!(this.handle);
    if (ok !== 1) {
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
      this.e.bloodkit_session_destroy!(h);
    }
  }

  async close(): Promise<void> {
    this.closeSync();
  }
}
