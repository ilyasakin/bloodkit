# Security Policy

## Scope & Architecture

`bloodkit` compiles its virtual Bash interpreter, in-memory copy-on-write VFS, regex engine, built-in utilities, and WebAssembly/C ABI layer (`core/` and `wasm/`) in pure Blood with:

- **`caps: []` (Zero Capabilities):** Compile-time verified zero host syscalls in `core/` and `wasm/`. The interpreter and VFS have no host filesystem, network, process, clock, or environment capabilities.
- **Zero `unsafe`:** No `unsafe` blocks and no `std.Unsafe` usage anywhere in `core/` or `wasm/`.
- **Zero-Import WebAssembly:** `bloodkit.wasm` compiles with `WebAssembly.Module.imports(mod).length === 0` — it cannot reach browser DOM, `fetch`, `fs`, or any host API.
- **Deterministic Execution:** Shell maps use `std.SecureMap` for HashDoS resistance and virtual timestamps (`date`) run against a deterministic virtual epoch so identical inputs produce byte-for-byte identical Native and Wasm results with no host metadata leaks.
- **Configurable Resource Limits & GuardFS Policy:** `SandboxLimits` enforces per-request caps on execution steps, loop iterations, call depth, linear-time regex steps, stdout/stderr bytes, and VFS size/file count. `GuardPolicy` enforces read-only paths/prefixes and command allow/deny lists prior to dispatch.

> **Pre-alpha notice:** Blood (`blood-lang.org`) is an early pre-alpha compiler whose ownership checker and toolchain are still evolving. Do not rely on a pre-alpha compiler alone as a sole security boundary in high-risk production environments; review upstream [Blood security notes](https://github.com/anomalyco/blood/blob/dev/.github/SECURITY.md).

## Reporting a Vulnerability

If you discover a sandbox escape, denial-of-service bypass of resource limits, parser panic, or other security issue:

1. **Preferred:** Open a private report via GitHub Security Advisories on [`ilyasakin/bloodkit`](https://github.com/ilyasakin/bloodkit/security/advisories/new).
2. **Email:** Send details and a minimal reproduction script to `me@ilyasakin.dev`.
