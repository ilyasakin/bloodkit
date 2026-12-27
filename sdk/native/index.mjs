import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const addonCache = new Map();

export function defaultAddonPath() {
  return resolve(__dirname, '..', '..', 'dist', 'bloodkit_napi.node');
}

export function isNapiAvailable(addonPath = defaultAddonPath()) {
  return existsSync(addonPath);
}

export function loadNativeAddon(addonPath = defaultAddonPath()) {
  const cached = addonCache.get(addonPath);
  if (cached) return cached;
  const req = createRequire(import.meta.url);
  const addon = req(addonPath);
  addonCache.set(addonPath, addon);
  return addon;
}

function normalizeFiles(files) {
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

function normalizeEnv(env) {
  if (!env) return [];
  if (Array.isArray(env)) {
    return env.map((e) => ({ key: e.key, value: e.value }));
  }
  return Object.entries(env)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => ({ key, value }));
}

function toWireSessionConfig(cfg) {
  const wire = {
    cwd: cfg?.cwd ?? '/work',
    files: normalizeFiles(cfg?.files),
    env: normalizeEnv(cfg?.env),
  };
  if (cfg?.limits) wire.limits = cfg.limits;
  if (cfg?.policy) wire.policy = cfg.policy;
  if (cfg?.virtual_epoch !== undefined) wire.virtual_epoch = cfg.virtual_epoch;
  return wire;
}

/**
 * High-level persistent stateful session backed by the in-process C11 N-API addon
 * (`dist/bloodkit_napi.node`) linked directly to `libbloodkit`.
 */
export class NativeNapiSession {
  constructor(addon, handle, initialCwd) {
    this.backend = 'napi';
    this._addon = addon;
    this._handle = handle;
    this._initialCwd = initialCwd;
    this._closed = false;
  }

  static create(config, options = {}) {
    const addon = loadNativeAddon(options.addonPath);
    const wire = toWireSessionConfig(config);
    const handle = addon.createSession(JSON.stringify(wire));
    if (handle === 0n) {
      throw new Error('bloodkit N-API createSession failed');
    }
    return new NativeNapiSession(addon, handle, wire.cwd);
  }

  _assertOpen() {
    if (this._closed || this._handle === 0n) {
      throw new Error('bloodkit session is closed');
    }
  }

  execSync(script, options = {}) {
    this._assertOpen();
    return this._addon.execRaw(this._handle, script, options.stdin ?? '');
  }

  async exec(script, options) {
    return this.execSync(script, options);
  }

  execRawBytesSync(script, options = {}) {
    this._assertOpen();
    return this._addon.execRawBytes(this._handle, script, options.stdin ?? '');
  }

  snapshotSync() {
    this._assertOpen();
    const raw = this._addon.snapshot(this._handle);
    const parsed = JSON.parse(raw);
    if (!parsed.ok) {
      throw new Error(parsed.error ?? 'bloodkit session snapshot failed');
    }
    return {
      cwd: parsed.cwd ?? this._initialCwd,
      files: parsed.files ?? [],
      env: parsed.env ?? [],
      cumulative_changes: parsed.cumulative_changes ?? parsed.changes ?? [],
    };
  }

  async snapshot() {
    return this.snapshotSync();
  }

  resetSync() {
    this._assertOpen();
    if (!this._addon.reset(this._handle)) {
      throw new Error('bloodkit session reset failed (invalid handle)');
    }
    return { cwd: this._initialCwd };
  }

  async reset() {
    return this.resetSync();
  }

  closeSync() {
    if (this._closed) return;
    this._closed = true;
    const h = this._handle;
    this._handle = 0n;
    if (h !== 0n) {
      this._addon.destroySession(h);
    }
  }

  async close() {
    this.closeSync();
  }
}

export function createNapiSession(config, options = {}) {
  return NativeNapiSession.create(config, options);
}

export { createNapiSession as createSession };
