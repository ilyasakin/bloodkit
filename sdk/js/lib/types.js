/**
 * Core TypeScript definitions for the bloodkit SDK (Wasm + Native NDJSON).
 */
export function normalizeFiles(files) {
    if (!files)
        return [];
    if (Array.isArray(files)) {
        return files.map((f) => f.encoding ? { path: f.path, content: f.content, encoding: f.encoding } : { path: f.path, content: f.content });
    }
    return Object.entries(files)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([path, content]) => ({ path, content }));
}
export function normalizeEnv(env) {
    if (!env)
        return [];
    if (Array.isArray(env)) {
        return env.map((e) => ({ key: e.key, value: e.value }));
    }
    return Object.entries(env)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, value]) => ({ key, value }));
}
export function toWireRunRequest(req) {
    const wire = {
        script: req.script,
        stdin: req.stdin ?? '',
        cwd: req.cwd ?? '/work',
        files: normalizeFiles(req.files),
        env: normalizeEnv(req.env),
    };
    if (req.limits)
        wire.limits = req.limits;
    if (req.policy)
        wire.policy = req.policy;
    if (req.virtual_epoch !== undefined)
        wire.virtual_epoch = req.virtual_epoch;
    return wire;
}
export function toWireSessionConfig(cfg) {
    const wire = {
        cwd: cfg?.cwd ?? '/work',
        files: normalizeFiles(cfg?.files),
        env: normalizeEnv(cfg?.env),
    };
    if (cfg?.limits)
        wire.limits = cfg.limits;
    if (cfg?.policy)
        wire.policy = cfg.policy;
    if (cfg?.virtual_epoch !== undefined)
        wire.virtual_epoch = cfg.virtual_epoch;
    return wire;
}
