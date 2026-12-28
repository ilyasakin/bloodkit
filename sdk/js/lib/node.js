import { toWireRunRequest, toWireSessionConfig, } from './types.js';
async function loadChildProcess() {
    return (await import('node:child_process'));
}
export async function defaultBinaryPath() {
    const pathMod = (await import('node:path'));
    const urlMod = (await import('node:url'));
    const here = pathMod.dirname(urlMod.fileURLToPath(import.meta.url));
    // sdk/js/lib/node.js -> ../../../dist/bloodkit
    return pathMod.resolve(here, '..', '..', '..', 'dist', 'bloodkit');
}
export async function defaultWasmPath() {
    const pathMod = (await import('node:path'));
    const urlMod = (await import('node:url'));
    const fsMod = (await import('node:fs'));
    const here = pathMod.dirname(urlMod.fileURLToPath(import.meta.url));
    const candidates = [
        // Bundled npm package root (bloodkit-wasm/bloodkit.wasm)
        pathMod.resolve(here, '..', 'bloodkit.wasm'),
        // In-repo build outputs (sdk/js/lib/node.js -> ../../../dist|web/bloodkit.wasm)
        pathMod.resolve(here, '..', '..', '..', 'dist', 'bloodkit.wasm'),
        pathMod.resolve(here, '..', '..', '..', 'web', 'bloodkit.wasm'),
    ];
    for (const c of candidates) {
        if (fsMod.existsSync(c))
            return c;
    }
    return candidates[0];
}
/**
 * Executes a stateless one-shot RunRequest via the native `bloodkit --json-stdio` binary.
 */
export async function runOnceNative(request, options = {}) {
    const cp = await loadChildProcess();
    const bin = options.binaryPath ?? (await defaultBinaryPath());
    const payload = JSON.stringify(toWireRunRequest(request));
    return new Promise((resolve, reject) => {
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
                resolve(JSON.parse(stdout));
            }
            catch (err) {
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
export class NativeBloodkitSession {
    backend = 'native';
    child;
    pending = [];
    exitPromise;
    buffer = '';
    stderrBuf = '';
    closed = false;
    exited = false;
    constructor(child) {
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
                            next.resolve(JSON.parse(line));
                        }
                        catch (err) {
                            next.reject(new Error(`bloodkit --session-ndjson invalid JSON line: ${String(err)}`));
                        }
                    }
                }
                idx = this.buffer.indexOf('\n');
            }
        });
        this.exitPromise = new Promise((resolve) => {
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
    static async create(config, options = {}) {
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
    rejectAll(err) {
        while (this.pending.length > 0) {
            const p = this.pending.shift();
            p?.reject(err);
        }
    }
    send(payload) {
        if (this.closed || this.exited) {
            return Promise.reject(new Error('bloodkit session is closed'));
        }
        return new Promise((resolve, reject) => {
            this.pending.push({ resolve, reject });
            this.child.stdin.write(JSON.stringify(payload) + '\n', (err) => {
                if (err) {
                    const idx = this.pending.findIndex((p) => p.reject === reject);
                    if (idx !== -1)
                        this.pending.splice(idx, 1);
                    reject(err);
                }
            });
        });
    }
    async exec(script, options = {}) {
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
            changes: reply.changes ?? [],
            cwd: String(reply.cwd ?? '/work'),
            stdout_truncated: Boolean(reply.stdout_truncated),
            stderr_truncated: Boolean(reply.stderr_truncated),
        };
    }
    async execBatch(commands) {
        if (this.closed || this.exited) {
            throw new Error('bloodkit session is closed');
        }
        const results = new Array(commands.length);
        for (let i = 0; i < commands.length; i++) {
            const cmd = commands[i];
            results[i] =
                typeof cmd === 'string'
                    ? await this.exec(cmd)
                    : await this.exec(cmd.script, cmd.stdin !== undefined ? { stdin: cmd.stdin } : undefined);
        }
        return results;
    }
    async snapshot() {
        const reply = await this.send({ op: 'snapshot' });
        if (!reply.ok) {
            throw new Error(String(reply.error ?? 'bloodkit session snapshot failed'));
        }
        return {
            cwd: String(reply.cwd ?? '/work'),
            files: reply.files ?? [],
            env: reply.env ?? [],
            cumulative_changes: reply.cumulative_changes ??
                reply.changes ??
                [],
        };
    }
    async reset() {
        const reply = await this.send({ op: 'reset' });
        if (!reply.ok) {
            throw new Error(String(reply.error ?? 'bloodkit session reset failed'));
        }
        return { cwd: String(reply.cwd ?? '/work') };
    }
    async close() {
        if (this.closed)
            return;
        if (!this.exited) {
            try {
                await this.send({ op: 'close' });
            }
            catch {
                this.child.kill('SIGTERM');
            }
            this.child.stdin.end();
        }
        this.closed = true;
        await this.exitPromise;
    }
}
export async function createNativeSession(config, options) {
    return NativeBloodkitSession.create(config, options);
}
export { NativeNapiSession, createNapiSession, defaultNapiAddonPath, isNapiAvailable, loadNapiAddon, } from './napi.js';
