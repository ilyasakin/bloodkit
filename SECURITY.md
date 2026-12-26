# Security Policy

## Scope & Sandbox Guarantees

`bloodkit` compiles its virtual Bash interpreter, in-memory VFS, and WebAssembly build (`core/` and `wasm/`) in pure Blood with `caps: []` (compile-time proven zero host filesystem, network, clock, or process syscalls) and zero `unsafe` blocks. Execution budgets (steps, memory, file count, output size, recursion depth) are enforced in `core/`.

> **Pre-alpha notice:** Blood (`blood-lang.org`) is an early pre-alpha compiler whose ownership checker and toolchain are still evolving. Do not rely on a pre-alpha compiler alone as a sole security boundary in high-risk production environments; review upstream [Blood security notes](https://github.com/anomalyco/blood/blob/dev/.github/SECURITY.md).

## Reporting a Vulnerability

If you discover a sandbox escape, denial-of-service bypass of execution limits, parser panic, or other security issue:

1. **Preferred:** Open a private report via GitHub Security Advisories on [`ilyasakin/bloodkit`](https://github.com/ilyasakin/bloodkit/security/advisories/new).
2. **Email:** Send details and a minimal reproduction script to `ashnwor@gmail.com`.

Please avoid opening public issues for unpatched security vulnerabilities. We aim to acknowledge reports within 72 hours.
