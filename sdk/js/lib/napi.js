import { toWireSessionConfig, } from './types.js';
const addonCache = new Map();
export async function defaultNapiAddonPath() {
    const pathMod = (await import('node:path'));
    const urlMod = (await import('node:url'));
    const here = pathMod.dirname(urlMod.fileURLToPath(import.meta.url));
    // sdk/js/lib/napi.js -> ../../../dist/bloodkit_napi.node
    return pathMod.resolve(here, '..', '..', '..', 'dist', 'bloodkit_napi.node');
}
export async function isNapiAvailable(options = {}) {
    try {
        const fsMod = (await import('node:fs'));
        const p = options.addonPath ?? (await defaultNapiAddonPath());
        return fsMod.existsSync(p);
    }
    catch {
        return false;
    }
}
export async function loadNapiAddon(options = {}) {
    const addonPath = options.addonPath ?? (await defaultNapiAddonPath());
    const cached = addonCache.get(addonPath);
    if (cached)
        return cached;
    const modMod = (await import('node:module'));
    const req = modMod.createRequire(import.meta.url);
    const loaded = req(addonPath);
    if (typeof loaded?.createSession !== 'function' ||
        typeof loaded?.execRaw !== 'function' ||
        typeof loaded?.snapshot !== 'function' ||
        typeof loaded?.reset !== 'function' ||
        typeof loaded?.destroySession !== 'function') {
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
export class NativeNapiSession {
    addon;
    backend = 'napi';
    handle;
    initialCwd;
    closed = false;
    constructor(addon, handle, initialCwd) {
        this.addon = addon;
        this.handle = handle;
        this.initialCwd = initialCwd;
    }
    static async create(config, options = {}) {
        const addon = await loadNapiAddon(options);
        const wire = toWireSessionConfig(config);
        const handle = addon.createSession(JSON.stringify(wire));
        if (handle === 0n) {
            throw new Error('bloodkit N-API createSession failed');
        }
        return new NativeNapiSession(addon, handle, wire.cwd);
    }
    assertOpen() {
        if (this.closed || this.handle === 0n) {
            throw new Error('bloodkit session is closed');
        }
    }
    execSync(script, options = {}) {
        this.assertOpen();
        return this.addon.execRaw(this.handle, script, options.stdin ?? '');
    }
    async exec(script, options) {
        return this.execSync(script, options);
    }
    execBatchSync(commands) {
        this.assertOpen();
        const results = new Array(commands.length);
        for (let i = 0; i < commands.length; i++) {
            const cmd = commands[i];
            results[i] =
                typeof cmd === 'string'
                    ? this.addon.execRaw(this.handle, cmd, '')
                    : this.addon.execRaw(this.handle, cmd.script, cmd.stdin ?? '');
        }
        return results;
    }
    async execBatch(commands) {
        return this.execBatchSync(commands);
    }
    snapshotSync() {
        this.assertOpen();
        const raw = this.addon.snapshot(this.handle);
        const parsed = JSON.parse(raw);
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
    async snapshot() {
        return this.snapshotSync();
    }
    resetSync() {
        this.assertOpen();
        if (!this.addon.reset(this.handle)) {
            throw new Error('bloodkit session reset failed (invalid handle)');
        }
        return { cwd: this.initialCwd };
    }
    async reset() {
        return this.resetSync();
    }
    closeSync() {
        if (this.closed)
            return;
        this.closed = true;
        const h = this.handle;
        this.handle = 0n;
        if (h !== 0n) {
            this.addon.destroySession(h);
        }
    }
    async close() {
        this.closeSync();
    }
}
export async function createNapiSession(config, options) {
    return NativeNapiSession.create(config, options);
}
