import {
  type BatchCommandInput,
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
import {
  decodeBatchRawExecResponseAt,
  decodeRawExecResponseAt,
  decodeUtf8Fast,
  encodeUtf8Fast,
  writeBatchRawExecRequestBytesAt,
  writeRawExecRequestBytesAt,
} from './binary.js';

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
  bloodkit_session_exec?: (
    handle: bigint,
    reqPtr: number,
    reqLen: number,
    outPtr: number,
    outLen: number,
  ) => bigint | number;
  bloodkit_session_read_output?: (handle: bigint, outPtr: number, outLen: number) => bigint | number;
  bloodkit_session_exec_raw?: (
    handle: bigint,
    inPtr: number,
    inLen: number,
    outPtr: number,
    outLen: number,
  ) => bigint | number;
  bloodkit_session_read_raw_output?: (handle: bigint, outPtr: number, outLen: number) => bigint | number;
  bloodkit_session_exec_batch_raw?: (
    handle: bigint,
    inPtr: number,
    inLen: number,
    outPtr: number,
    outLen: number,
  ) => bigint | number;
  bloodkit_session_snapshot?: (handle: bigint, outPtr: number, outLen: number) => bigint | number;
  bloodkit_session_reset?: (handle: bigint) => number;
  bloodkit_session_destroy?: (handle: bigint) => number;
  // Zero-BigInt u32 session ABI (bloodkit v1.2 Wasm Turbo)
  bloodkit_session_create32?: (cfgPtr: number, cfgLen: number) => number;
  bloodkit_session_exec32?: (
    h32: number,
    reqPtr: number,
    reqLen: number,
    outPtr: number,
    outLen: number,
  ) => number;
  bloodkit_session_read_output32?: (h32: number, outPtr: number, outLen: number) => number;
  bloodkit_session_exec_raw32?: (
    h32: number,
    inPtr: number,
    inLen: number,
    outPtr: number,
    outLen: number,
  ) => number;
  bloodkit_session_read_raw_output32?: (h32: number, outPtr: number, outLen: number) => number;
  bloodkit_session_exec_batch_raw32?: (
    h32: number,
    inPtr: number,
    inLen: number,
    outPtr: number,
    outLen: number,
  ) => number;
  bloodkit_session_snapshot32?: (h32: number, outPtr: number, outLen: number) => number;
  bloodkit_session_reset32?: (h32: number) => number;
  bloodkit_session_destroy32?: (h32: number) => number;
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

const DEFAULT_PREWARM_BYTES = 4 * 1024 * 1024;
const DEFAULT_IN_SCRATCH_BYTES = 64 * 1024;
const DEFAULT_OUT_SCRATCH_BYTES = 256 * 1024;
const MAX_DIRECT_BATCH_SCRATCH_BYTES = 1024 * 1024;
const EMPTY_U8 = new Uint8Array(0);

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

function hasU32SessionExports(e: BloodkitWasmExports): boolean {
  return (
    typeof e.bloodkit_session_create32 === 'function' &&
    typeof e.bloodkit_session_exec_raw32 === 'function' &&
    typeof e.bloodkit_session_read_raw_output32 === 'function' &&
    typeof e.bloodkit_session_snapshot32 === 'function' &&
    typeof e.bloodkit_session_read_output32 === 'function' &&
    typeof e.bloodkit_session_reset32 === 'function' &&
    typeof e.bloodkit_session_destroy32 === 'function'
  );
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
  readonly usesU32Abi: boolean;
  readonly supportsBatchAbi: boolean;
  private readonly e: BloodkitWasmExports;
  private readonly enc = new TextEncoder();
  private readonly dec = new TextDecoder();
  private memBuf!: ArrayBuffer;
  private u8!: Uint8Array;

  constructor(instance: WebAssembly.Instance, meta: Partial<WasmMeta> = {}) {
    this.e = instance.exports as unknown as BloodkitWasmExports;
    if (typeof this.e.__wasm_call_ctors === 'function') {
      this.e.__wasm_call_ctors();
    }
    if (typeof this.e.bloodkit_prewarm_mem === 'function') {
      this.e.bloodkit_prewarm_mem(DEFAULT_PREWARM_BYTES);
    }
    this.syncMem();
    this.usesU32Abi = hasU32SessionExports(this.e);
    this.supportsBatchAbi =
      (this.usesU32Abi && typeof this.e.bloodkit_session_exec_batch_raw32 === 'function') ||
      (typeof this.e.bloodkit_session_exec_batch_raw === 'function' &&
        typeof this.e.bloodkit_session_read_raw_output === 'function');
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

  private syncMem(): void {
    const buf = this.e.memory.buffer;
    if (this.memBuf !== buf) {
      this.memBuf = buf;
      this.u8 = new Uint8Array(buf);
    }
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
   * Returns true if the loaded Wasm module exports the Zero-JSON Binary ABI.
   */
  get supportsBinaryAbi(): boolean {
    return (
      this.usesU32Abi ||
      (typeof this.e.bloodkit_session_exec_raw === 'function' &&
        typeof this.e.bloodkit_session_read_raw_output === 'function')
    );
  }

  /**
   * Executes a stateless one-shot RunRequest synchronously against the Wasm module.
   */
  run(request: RunRequest): RunResponse {
    const wire = toWireRunRequest(request);
    const reqBytes = this.enc.encode(JSON.stringify(wire));
    const inAllocLen = Math.max(1, reqBytes.length);
    const inPtr = this.e.blood_alloc(inAllocLen, 16) >>> 0;
    let outCap = DEFAULT_OUT_SCRATCH_BYTES;
    let outPtr = this.e.blood_alloc(outCap, 16) >>> 0;
    try {
      this.syncMem();
      this.u8.set(reqBytes, inPtr);
      let n = Number(this.e.bloodkit_run_json(inPtr, reqBytes.length, outPtr, outCap));
      if (n < 0) {
        this.e.blood_free(outPtr, outCap);
        outCap = -n + 1024;
        outPtr = this.e.blood_alloc(outCap, 16) >>> 0;
        this.syncMem();
        this.u8.set(reqBytes, inPtr);
        n = Number(this.e.bloodkit_run_json(inPtr, reqBytes.length, outPtr, outCap));
      }
      if (n < 0) {
        throw new Error(`bloodkit Wasm output buffer allocation failed (code ${n})`);
      }
      this.syncMem();
      const raw = decodeUtf8Fast(this.u8, outPtr, n, this.dec);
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
    const hasU64 =
      typeof this.e.bloodkit_session_create === 'function' &&
      typeof this.e.bloodkit_session_exec === 'function' &&
      typeof this.e.bloodkit_session_read_output === 'function' &&
      typeof this.e.bloodkit_session_snapshot === 'function' &&
      typeof this.e.bloodkit_session_reset === 'function' &&
      typeof this.e.bloodkit_session_destroy === 'function';
    if (!this.usesU32Abi && !hasU64) {
      throw new Error('Loaded bloodkit.wasm does not export stateful session ABI (rebuild with ./scripts/build.sh)');
    }
    const wire = toWireSessionConfig(config);
    const cfgBytes = this.enc.encode(JSON.stringify(wire));
    const allocLen = Math.max(1, cfgBytes.length);
    const ptr = this.e.blood_alloc(allocLen, 16) >>> 0;
    let handle = 0n;
    let handle32 = 0;
    try {
      this.syncMem();
      this.u8.set(cfgBytes, ptr);
      if (this.usesU32Abi) {
        handle32 = this.e.bloodkit_session_create32!(ptr, cfgBytes.length) >>> 0;
      } else {
        handle = BigInt(this.e.bloodkit_session_create!(ptr, cfgBytes.length));
      }
    } finally {
      this.e.blood_free(ptr, allocLen);
    }
    if (this.usesU32Abi) {
      if (handle32 === 0) {
        throw new Error('bloodkit_session_create32 failed (invalid session config or allocation error)');
      }
      return new WasmBloodkitSession(this.e, this.enc, this.dec, 0n, wire.cwd, handle32);
    }
    if (handle === 0n) {
      throw new Error('bloodkit_session_create failed (invalid session config or allocation error)');
    }
    return new WasmBloodkitSession(this.e, this.enc, this.dec, handle, wire.cwd, 0);
  }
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
export class WasmBloodkitSession implements BloodkitSession {
  readonly backend = 'wasm' as const;
  readonly usesBinaryAbi: boolean;
  readonly usesU32Abi: boolean;
  readonly supportsBatchAbi: boolean;
  private handle: bigint;
  private handle32: number;
  private readonly initialCwd: string;
  private closed = false;
  private inCap = DEFAULT_IN_SCRATCH_BYTES;
  private inPtr: number;
  private outCap = DEFAULT_OUT_SCRATCH_BYTES;
  private outPtr: number;
  private memBuf!: ArrayBuffer;
  private u8!: Uint8Array;
  private dv!: DataView;

  constructor(
    private readonly e: BloodkitWasmExports,
    private readonly enc: TextEncoder,
    private readonly dec: TextDecoder,
    handle: bigint,
    initialCwd: string,
    handle32 = 0,
  ) {
    this.handle = handle;
    this.handle32 = handle32 >>> 0;
    this.initialCwd = initialCwd;
    this.usesU32Abi = this.handle32 !== 0 && hasU32SessionExports(e);
    this.usesBinaryAbi =
      this.usesU32Abi ||
      (typeof e.bloodkit_session_exec_raw === 'function' &&
        typeof e.bloodkit_session_read_raw_output === 'function');
    this.supportsBatchAbi =
      (this.usesU32Abi && typeof e.bloodkit_session_exec_batch_raw32 === 'function') ||
      (!this.usesU32Abi &&
        typeof e.bloodkit_session_exec_batch_raw === 'function' &&
        typeof e.bloodkit_session_read_raw_output === 'function');
    this.inPtr = e.blood_alloc(this.inCap, 16) >>> 0;
    this.outPtr = e.blood_alloc(this.outCap, 16) >>> 0;
    if (this.inPtr === 0 || this.outPtr === 0) {
      if (this.inPtr !== 0) e.blood_free(this.inPtr, this.inCap);
      if (this.outPtr !== 0) e.blood_free(this.outPtr, this.outCap);
      if (this.usesU32Abi) {
        e.bloodkit_session_destroy32!(this.handle32);
      } else if (handle !== 0n) {
        e.bloodkit_session_destroy!(handle);
      }
      throw new Error('bloodkit Wasm scratch buffer allocation failed');
    }
    this.syncMem();
  }

  private syncMem(): void {
    const buf = this.e.memory.buffer;
    if (this.memBuf !== buf) {
      this.memBuf = buf;
      this.u8 = new Uint8Array(buf);
      this.dv = new DataView(buf);
    }
  }

  private assertOpen(): void {
    if (this.closed || (this.usesU32Abi ? this.handle32 === 0 : this.handle === 0n)) {
      throw new Error('bloodkit session is closed');
    }
  }

  private ensureInCap(needed: number): void {
    if (needed <= this.inCap) return;
    const nextCap = Math.max(needed, this.inCap * 2);
    const nextPtr = this.e.blood_alloc(nextCap, 16) >>> 0;
    if (nextPtr === 0) {
      throw new Error(`bloodkit Wasm input scratch growth failed (${nextCap} bytes)`);
    }
    this.e.blood_free(this.inPtr, this.inCap);
    this.inPtr = nextPtr;
    this.inCap = nextCap;
    this.syncMem();
  }

  private ensureOutCap(needed: number): void {
    if (needed <= this.outCap) return;
    const nextCap = Math.max(needed + 1024, this.outCap * 2);
    const nextPtr = this.e.blood_alloc(nextCap, 16) >>> 0;
    if (nextPtr === 0) {
      throw new Error(`bloodkit Wasm output scratch growth failed (${nextCap} bytes)`);
    }
    this.e.blood_free(this.outPtr, this.outCap);
    this.outPtr = nextPtr;
    this.outCap = nextCap;
    this.syncMem();
  }

  private readBufferedJsonOutput(initialResult: number): string {
    let n = initialResult;
    if (n < 0) {
      this.ensureOutCap(-n);
      if (this.usesU32Abi) {
        n = this.e.bloodkit_session_read_output32!(this.handle32, this.outPtr, this.outCap);
      } else {
        n = Number(this.e.bloodkit_session_read_output!(this.handle, this.outPtr, this.outCap));
      }
    }
    if (n < 0) {
      throw new Error(`bloodkit Wasm session output read failed (code ${n})`);
    }
    this.syncMem();
    return decodeUtf8Fast(this.u8, this.outPtr, n, this.dec);
  }

  private execBinarySync(script: string, stdin: string): SessionExecResult {
    const maxWorstBytes = 8 + (script.length + stdin.length) * 3;
    let reqLen: number;
    if (maxWorstBytes <= this.inCap) {
      this.syncMem();
      const base = this.inPtr;
      const scriptLen =
        script.length === 0
          ? 0
          : encodeUtf8Fast(script, this.u8, base + 8, this.inCap - 8, this.enc);
      const stdinLen =
        stdin.length === 0
          ? 0
          : encodeUtf8Fast(
              stdin,
              this.u8,
              base + 8 + scriptLen,
              this.inCap - 8 - scriptLen,
              this.enc,
            );
      this.dv.setUint32(base, scriptLen, true);
      this.dv.setUint32(base + 4, stdinLen, true);
      reqLen = 8 + scriptLen + stdinLen;
    } else {
      const scriptBytes = this.enc.encode(script);
      const stdinBytes = stdin.length === 0 ? EMPTY_U8 : this.enc.encode(stdin);
      const total = 8 + scriptBytes.length + stdinBytes.length;
      this.ensureInCap(total);
      this.syncMem();
      reqLen = writeRawExecRequestBytesAt(this.u8, this.dv, this.inPtr, scriptBytes, stdinBytes);
    }

    let n: number;
    if (this.usesU32Abi) {
      n = this.e.bloodkit_session_exec_raw32!(
        this.handle32,
        this.inPtr,
        reqLen,
        this.outPtr,
        this.outCap,
      );
      if (n < 0) {
        this.ensureOutCap(-n);
        n = this.e.bloodkit_session_read_raw_output32!(
          this.handle32,
          this.outPtr,
          this.outCap,
        );
      }
    } else {
      n = Number(
        this.e.bloodkit_session_exec_raw!(
          this.handle,
          this.inPtr,
          reqLen,
          this.outPtr,
          this.outCap,
        ),
      );
      if (n < 0) {
        this.ensureOutCap(-n);
        n = Number(
          this.e.bloodkit_session_read_raw_output!(
            this.handle,
            this.outPtr,
            this.outCap,
          ),
        );
      }
    }
    if (n < 0) {
      throw new Error(`bloodkit Wasm binary session output read failed (code ${n})`);
    }
    this.syncMem();
    return decodeRawExecResponseAt(this.u8, this.dv, this.outPtr, n, this.dec, this.initialCwd);
  }

  private execJsonFallbackSync(script: string, stdin: string): SessionExecResult {
    const reqBytes = this.enc.encode(JSON.stringify({ script, stdin }));
    this.ensureInCap(Math.max(1, reqBytes.length));
    this.syncMem();
    this.u8.set(reqBytes, this.inPtr);
    const first =
      this.usesU32Abi && typeof this.e.bloodkit_session_exec32 === 'function'
        ? this.e.bloodkit_session_exec32(this.handle32, this.inPtr, reqBytes.length, this.outPtr, this.outCap)
        : Number(
            this.e.bloodkit_session_exec!(this.handle, this.inPtr, reqBytes.length, this.outPtr, this.outCap),
          );
    const raw = this.readBufferedJsonOutput(first);
    const parsed = JSON.parse(raw) as WireSessionExecResponse;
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
  }

  execSync(script: string, options: ExecOptions = {}): SessionExecResult {
    this.assertOpen();
    const stdin = options.stdin ?? '';
    if (this.usesBinaryAbi) {
      return this.execBinarySync(script, stdin);
    }
    return this.execJsonFallbackSync(script, stdin);
  }

  async exec(script: string, options?: ExecOptions): Promise<SessionExecResult> {
    return this.execSync(script, options);
  }

  /**
   * Executes multiple commands sequentially inside this persistent session.
   *
   * When the Wasm module exports `bloodkit_session_exec_batch_raw32` (or
   * `bloodkit_session_exec_batch_raw`), encodes all commands into one binary
   * batch frame and crosses the JS↔Wasm boundary exactly once. Falls back
   * cleanly to looping `execSync()` on older `.wasm` builds.
   */
  execBatchSync(commands: ReadonlyArray<BatchCommandInput>): SessionExecResult[] {
    this.assertOpen();
    const count = commands.length;
    if (count === 0) return [];

    if (!this.supportsBatchAbi) {
      const results = new Array<SessionExecResult>(count);
      for (let i = 0; i < count; i++) {
        const cmd = commands[i];
        results[i] =
          typeof cmd === 'string'
            ? this.execSync(cmd)
            : this.execSync(cmd.script, cmd.stdin !== undefined ? { stdin: cmd.stdin } : undefined);
      }
      return results;
    }

    let maxWorstBytes = 4;
    for (let i = 0; i < count; i++) {
      const cmd = commands[i];
      if (typeof cmd === 'string') {
        maxWorstBytes += 8 + cmd.length * 3;
      } else {
        maxWorstBytes += 8 + (cmd.script.length + (cmd.stdin ? cmd.stdin.length : 0)) * 3;
      }
    }

    let reqLen: number;
    if (maxWorstBytes <= this.inCap || maxWorstBytes <= MAX_DIRECT_BATCH_SCRATCH_BYTES) {
      if (maxWorstBytes > this.inCap) {
        this.ensureInCap(maxWorstBytes);
      }
      this.syncMem();
      const base = this.inPtr;
      const bufEnd = base + this.inCap;
      this.dv.setUint32(base, count, true);
      let pos = base + 4;
      for (let i = 0; i < count; i++) {
        const cmd = commands[i];
        const script = typeof cmd === 'string' ? cmd : cmd.script;
        const stdin = typeof cmd === 'string' ? '' : (cmd.stdin ?? '');
        const scriptLen =
          script.length === 0
            ? 0
            : encodeUtf8Fast(script, this.u8, pos + 8, bufEnd - (pos + 8), this.enc);
        const stdinLen =
          stdin.length === 0
            ? 0
            : encodeUtf8Fast(
                stdin,
                this.u8,
                pos + 8 + scriptLen,
                bufEnd - (pos + 8 + scriptLen),
                this.enc,
              );
        this.dv.setUint32(pos, scriptLen, true);
        this.dv.setUint32(pos + 4, stdinLen, true);
        pos += 8 + scriptLen + stdinLen;
      }
      reqLen = pos - base;
    } else {
      const entries = new Array<{ scriptBytes: Uint8Array; stdinBytes: Uint8Array }>(count);
      let total = 4;
      for (let i = 0; i < count; i++) {
        const cmd = commands[i];
        const script = typeof cmd === 'string' ? cmd : cmd.script;
        const stdin = typeof cmd === 'string' ? '' : (cmd.stdin ?? '');
        const scriptBytes = script.length === 0 ? EMPTY_U8 : this.enc.encode(script);
        const stdinBytes = stdin.length === 0 ? EMPTY_U8 : this.enc.encode(stdin);
        entries[i] = { scriptBytes, stdinBytes };
        total += 8 + scriptBytes.length + stdinBytes.length;
      }
      this.ensureInCap(total);
      this.syncMem();
      reqLen = writeBatchRawExecRequestBytesAt(this.u8, this.dv, this.inPtr, entries);
    }

    let n: number;
    if (this.usesU32Abi) {
      n = this.e.bloodkit_session_exec_batch_raw32!(
        this.handle32,
        this.inPtr,
        reqLen,
        this.outPtr,
        this.outCap,
      );
      if (n < 0) {
        this.ensureOutCap(-n);
        n = this.e.bloodkit_session_read_raw_output32!(
          this.handle32,
          this.outPtr,
          this.outCap,
        );
      }
    } else {
      n = Number(
        this.e.bloodkit_session_exec_batch_raw!(
          this.handle,
          this.inPtr,
          reqLen,
          this.outPtr,
          this.outCap,
        ),
      );
      if (n < 0) {
        this.ensureOutCap(-n);
        n = Number(
          this.e.bloodkit_session_read_raw_output!(
            this.handle,
            this.outPtr,
            this.outCap,
          ),
        );
      }
    }
    if (n < 0) {
      throw new Error(`bloodkit Wasm binary batch output read failed (code ${n})`);
    }
    this.syncMem();
    return decodeBatchRawExecResponseAt(this.u8, this.dv, this.outPtr, n, this.dec, this.initialCwd);
  }

  async execBatch(commands: ReadonlyArray<BatchCommandInput>): Promise<SessionExecResult[]> {
    return this.execBatchSync(commands);
  }

  snapshotSync(): SessionSnapshot {
    this.assertOpen();
    const first = this.usesU32Abi
      ? this.e.bloodkit_session_snapshot32!(this.handle32, this.outPtr, this.outCap)
      : Number(this.e.bloodkit_session_snapshot!(this.handle, this.outPtr, this.outCap));
    const raw = this.readBufferedJsonOutput(first);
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
    const ok = this.usesU32Abi
      ? this.e.bloodkit_session_reset32!(this.handle32)
      : this.e.bloodkit_session_reset!(this.handle);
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
    const h32 = this.handle32;
    this.handle = 0n;
    this.handle32 = 0;
    if (this.inPtr !== 0) {
      this.e.blood_free(this.inPtr, this.inCap);
      this.inPtr = 0;
    }
    if (this.outPtr !== 0) {
      this.e.blood_free(this.outPtr, this.outCap);
      this.outPtr = 0;
    }
    if (this.usesU32Abi) {
      if (h32 !== 0) {
        this.e.bloodkit_session_destroy32!(h32);
      }
    } else if (h !== 0n) {
      this.e.bloodkit_session_destroy!(h);
    }
  }

  async close(): Promise<void> {
    this.closeSync();
  }
}
