import type { SessionExecResult } from './types.js';
export declare const BINARY_HEADER_SIZE = 24;
export declare const BINARY_FLAG_STDOUT_TRUNCATED = 1;
export declare const BINARY_FLAG_STDERR_TRUNCATED = 2;
export declare const BINARY_FLAG_ERROR = 4;
/**
 * Encodes a binary exec request:
 *   [script_len: u32 LE][stdin_len: u32 LE][script UTF-8 bytes][stdin UTF-8 bytes]
 * into `dst` (at byte offset 0) and returns total bytes written.
 */
export declare function writeRawExecRequestBytes(dst: Uint8Array, scriptBytes: Uint8Array, stdinBytes: Uint8Array): number;
/**
 * Decodes a binary exec response frame produced by `bloodkit_session_exec_raw`:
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
export declare function decodeRawExecResponse(bytes: Uint8Array, dec: TextDecoder, fallbackCwd: string): SessionExecResult;
