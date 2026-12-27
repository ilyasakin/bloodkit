import type { SessionExecResult } from './types.js';
export declare const BINARY_HEADER_SIZE = 24;
export declare const BINARY_FLAG_STDOUT_TRUNCATED = 1;
export declare const BINARY_FLAG_STDERR_TRUNCATED = 2;
export declare const BINARY_FLAG_ERROR = 4;
export declare const UTF8_FAST_THRESHOLD = 512;
/**
 * Fast-path UTF-8 encoder directly into `u8` at `offset` (up to `maxLen` bytes).
 *
 * For strings with `length <= 512` that fit within `maxLen`, writes ASCII bytes
 * directly via `charCodeAt` without crossing the C++ TextEncoder boundary.
 * Immediately falls back to `enc.encodeInto` if any code unit >= 0x80 is seen
 * or if length exceeds `UTF8_FAST_THRESHOLD` / `maxLen`.
 */
export declare function encodeUtf8Fast(str: string, u8: Uint8Array, offset: number, maxLen: number, enc: TextEncoder): number;
/**
 * Fast-path UTF-8 decoder directly from `u8[offset .. offset + len)`.
 *
 * For `len === 0`, returns `""`. For `len <= 512`, scans and decodes pure ASCII
 * (`byte < 0x80`) via unrolled `String.fromCharCode` chunks without crossing the
 * C++ TextDecoder boundary. If ANY byte >= 0x80 is encountered (or `len > 512`),
 * falls back immediately to `dec.decode(u8.subarray(offset, offset + len))`.
 */
export declare function decodeUtf8Fast(u8: Uint8Array, offset: number, len: number, dec: TextDecoder): string;
/**
 * Encodes a binary exec request directly into cached `(u8, dv)` views at `offset`:
 *   [script_len: u32 LE][stdin_len: u32 LE][script UTF-8 bytes][stdin UTF-8 bytes]
 * and returns total bytes written. Zero TypedArray / DataView allocations.
 */
export declare function writeRawExecRequestBytesAt(u8: Uint8Array, dv: DataView, offset: number, scriptBytes: Uint8Array, stdinBytes: Uint8Array): number;
/**
 * Encodes a binary exec request:
 *   [script_len: u32 LE][stdin_len: u32 LE][script UTF-8 bytes][stdin UTF-8 bytes]
 * into `dst` (at byte offset 0) and returns total bytes written.
 */
export declare function writeRawExecRequestBytes(dst: Uint8Array, scriptBytes: Uint8Array, stdinBytes: Uint8Array): number;
/**
 * Encodes a batch binary exec request directly into cached `(u8, dv)` views at `offset`:
 *   [count: u32 LE]([script_len: u32 LE][stdin_len: u32 LE][script UTF-8][stdin UTF-8])*
 * and returns total bytes written.
 */
export declare function writeBatchRawExecRequestBytesAt(u8: Uint8Array, dv: DataView, offset: number, entries: ReadonlyArray<{
    scriptBytes: Uint8Array;
    stdinBytes: Uint8Array;
}>): number;
/**
 * Zero-allocation decoder for a single binary exec response frame located at
 * `[offset, offset + len)` in cached `(u8, dv)` views.
 *
 * Frame layout:
 *   Header (24 bytes, LE):
 *     [0..4]   exit_code:     i32 LE
 *     [4..8]   flags:         u32 LE (bit0=stdout_truncated, bit1=stderr_truncated, bit2=error)
 *     [8..12]  stdout_len:    u32 LE
 *     [12..16] stderr_len:    u32 LE
 *     [16..20] cwd_len:       u32 LE
 *     [20..24] changes_count: u32 LE
 *   Body:
 *     [stdout bytes][stderr bytes][cwd bytes]
 *     followed by changes_count entries:
 *       [path_len: u32 LE][deleted: u8][encoding: u8][content_len: u32 LE][path bytes][content bytes]
 */
export declare function decodeRawExecResponseAt(u8: Uint8Array, dv: DataView, offset: number, len: number, dec: TextDecoder, fallbackCwd: string): SessionExecResult;
/**
 * Decodes a binary exec response frame produced by `bloodkit_session_exec_raw`.
 */
export declare function decodeRawExecResponse(bytes: Uint8Array, dec: TextDecoder, fallbackCwd: string): SessionExecResult;
/**
 * Zero-allocation decoder for a batch binary exec response produced by
 * `bloodkit_session_exec_batch_raw32` / `bloodkit_session_exec_batch_raw`:
 *   [count: u32 LE] followed by `count` concatenated 24-byte-header response frames.
 */
export declare function decodeBatchRawExecResponseAt(u8: Uint8Array, dv: DataView, offset: number, len: number, dec: TextDecoder, fallbackCwd: string): SessionExecResult[];
/**
 * Decodes a batch binary exec response from a standalone `Uint8Array`.
 */
export declare function decodeBatchRawExecResponse(bytes: Uint8Array, dec: TextDecoder, fallbackCwd: string): SessionExecResult[];
