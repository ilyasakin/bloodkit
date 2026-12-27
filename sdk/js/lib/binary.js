export const BINARY_HEADER_SIZE = 24;
export const BINARY_FLAG_STDOUT_TRUNCATED = 1;
export const BINARY_FLAG_STDERR_TRUNCATED = 2;
export const BINARY_FLAG_ERROR = 4;
export const UTF8_FAST_THRESHOLD = 512;
const CHANGE_HEADER_SIZE = 10;
/**
 * Fast-path UTF-8 encoder directly into `u8` at `offset` (up to `maxLen` bytes).
 *
 * For strings with `length <= 512` that fit within `maxLen`, writes ASCII bytes
 * directly via `charCodeAt` without crossing the C++ TextEncoder boundary.
 * Immediately falls back to `enc.encodeInto` if any code unit >= 0x80 is seen
 * or if length exceeds `UTF8_FAST_THRESHOLD` / `maxLen`.
 */
export function encodeUtf8Fast(str, u8, offset, maxLen, enc) {
    const len = str.length;
    if (len === 0)
        return 0;
    if (len <= UTF8_FAST_THRESHOLD && len <= maxLen) {
        for (let i = 0; i < len; i++) {
            const c = str.charCodeAt(i);
            if (c >= 0x80) {
                return enc.encodeInto(str, u8.subarray(offset, offset + maxLen)).written;
            }
            u8[offset + i] = c;
        }
        return len;
    }
    return enc.encodeInto(str, u8.subarray(offset, offset + maxLen)).written;
}
/**
 * Fast-path UTF-8 decoder directly from `u8[offset .. offset + len)`.
 *
 * For `len === 0`, returns `""`. For `len <= 512`, scans and decodes pure ASCII
 * (`byte < 0x80`) via unrolled `String.fromCharCode` chunks without crossing the
 * C++ TextDecoder boundary. If ANY byte >= 0x80 is encountered (or `len > 512`),
 * falls back immediately to `dec.decode(u8.subarray(offset, offset + len))`.
 */
export function decodeUtf8Fast(u8, offset, len, dec) {
    if (len === 0)
        return '';
    const end = offset + len;
    if (len <= UTF8_FAST_THRESHOLD) {
        let out = '';
        let i = offset;
        while (i + 16 <= end) {
            const a0 = u8[i];
            const a1 = u8[i + 1];
            const a2 = u8[i + 2];
            const a3 = u8[i + 3];
            const a4 = u8[i + 4];
            const a5 = u8[i + 5];
            const a6 = u8[i + 6];
            const a7 = u8[i + 7];
            const b0 = u8[i + 8];
            const b1 = u8[i + 9];
            const b2 = u8[i + 10];
            const b3 = u8[i + 11];
            const b4 = u8[i + 12];
            const b5 = u8[i + 13];
            const b6 = u8[i + 14];
            const b7 = u8[i + 15];
            if ((a0 | a1 | a2 | a3 | a4 | a5 | a6 | a7 | b0 | b1 | b2 | b3 | b4 | b5 | b6 | b7) & 0x80) {
                return dec.decode(u8.subarray(offset, end));
            }
            out += String.fromCharCode(a0, a1, a2, a3, a4, a5, a6, a7, b0, b1, b2, b3, b4, b5, b6, b7);
            i += 16;
        }
        if (i + 8 <= end) {
            const a0 = u8[i];
            const a1 = u8[i + 1];
            const a2 = u8[i + 2];
            const a3 = u8[i + 3];
            const a4 = u8[i + 4];
            const a5 = u8[i + 5];
            const a6 = u8[i + 6];
            const a7 = u8[i + 7];
            if ((a0 | a1 | a2 | a3 | a4 | a5 | a6 | a7) & 0x80) {
                return dec.decode(u8.subarray(offset, end));
            }
            out += String.fromCharCode(a0, a1, a2, a3, a4, a5, a6, a7);
            i += 8;
        }
        const rem = end - i;
        if (rem === 1) {
            const c0 = u8[i];
            if (c0 & 0x80)
                return dec.decode(u8.subarray(offset, end));
            out += String.fromCharCode(c0);
        }
        else if (rem === 2) {
            const c0 = u8[i];
            const c1 = u8[i + 1];
            if ((c0 | c1) & 0x80)
                return dec.decode(u8.subarray(offset, end));
            out += String.fromCharCode(c0, c1);
        }
        else if (rem === 3) {
            const c0 = u8[i];
            const c1 = u8[i + 1];
            const c2 = u8[i + 2];
            if ((c0 | c1 | c2) & 0x80)
                return dec.decode(u8.subarray(offset, end));
            out += String.fromCharCode(c0, c1, c2);
        }
        else if (rem === 4) {
            const c0 = u8[i];
            const c1 = u8[i + 1];
            const c2 = u8[i + 2];
            const c3 = u8[i + 3];
            if ((c0 | c1 | c2 | c3) & 0x80)
                return dec.decode(u8.subarray(offset, end));
            out += String.fromCharCode(c0, c1, c2, c3);
        }
        else if (rem === 5) {
            const c0 = u8[i];
            const c1 = u8[i + 1];
            const c2 = u8[i + 2];
            const c3 = u8[i + 3];
            const c4 = u8[i + 4];
            if ((c0 | c1 | c2 | c3 | c4) & 0x80)
                return dec.decode(u8.subarray(offset, end));
            out += String.fromCharCode(c0, c1, c2, c3, c4);
        }
        else if (rem === 6) {
            const c0 = u8[i];
            const c1 = u8[i + 1];
            const c2 = u8[i + 2];
            const c3 = u8[i + 3];
            const c4 = u8[i + 4];
            const c5 = u8[i + 5];
            if ((c0 | c1 | c2 | c3 | c4 | c5) & 0x80)
                return dec.decode(u8.subarray(offset, end));
            out += String.fromCharCode(c0, c1, c2, c3, c4, c5);
        }
        else if (rem === 7) {
            const c0 = u8[i];
            const c1 = u8[i + 1];
            const c2 = u8[i + 2];
            const c3 = u8[i + 3];
            const c4 = u8[i + 4];
            const c5 = u8[i + 5];
            const c6 = u8[i + 6];
            if ((c0 | c1 | c2 | c3 | c4 | c5 | c6) & 0x80)
                return dec.decode(u8.subarray(offset, end));
            out += String.fromCharCode(c0, c1, c2, c3, c4, c5, c6);
        }
        return out;
    }
    return dec.decode(u8.subarray(offset, end));
}
/**
 * Encodes a binary exec request directly into cached `(u8, dv)` views at `offset`:
 *   [script_len: u32 LE][stdin_len: u32 LE][script UTF-8 bytes][stdin UTF-8 bytes]
 * and returns total bytes written. Zero TypedArray / DataView allocations.
 */
export function writeRawExecRequestBytesAt(u8, dv, offset, scriptBytes, stdinBytes) {
    dv.setUint32(offset, scriptBytes.length, true);
    dv.setUint32(offset + 4, stdinBytes.length, true);
    if (scriptBytes.length > 0) {
        u8.set(scriptBytes, offset + 8);
    }
    if (stdinBytes.length > 0) {
        u8.set(stdinBytes, offset + 8 + scriptBytes.length);
    }
    return 8 + scriptBytes.length + stdinBytes.length;
}
/**
 * Encodes a binary exec request:
 *   [script_len: u32 LE][stdin_len: u32 LE][script UTF-8 bytes][stdin UTF-8 bytes]
 * into `dst` (at byte offset 0) and returns total bytes written.
 */
export function writeRawExecRequestBytes(dst, scriptBytes, stdinBytes) {
    const total = 8 + scriptBytes.length + stdinBytes.length;
    const dv = new DataView(dst.buffer, dst.byteOffset, total);
    return writeRawExecRequestBytesAt(dst, dv, 0, scriptBytes, stdinBytes);
}
/**
 * Encodes a batch binary exec request directly into cached `(u8, dv)` views at `offset`:
 *   [count: u32 LE]([script_len: u32 LE][stdin_len: u32 LE][script UTF-8][stdin UTF-8])*
 * and returns total bytes written.
 */
export function writeBatchRawExecRequestBytesAt(u8, dv, offset, entries) {
    dv.setUint32(offset, entries.length, true);
    let pos = offset + 4;
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        pos += writeRawExecRequestBytesAt(u8, dv, pos, entry.scriptBytes, entry.stdinBytes);
    }
    return pos - offset;
}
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
export function decodeRawExecResponseAt(u8, dv, offset, len, dec, fallbackCwd) {
    const end = offset + len;
    if (len < BINARY_HEADER_SIZE) {
        throw new Error(`bloodkit binary response truncated (${len} < ${BINARY_HEADER_SIZE} bytes)`);
    }
    const exit_code = dv.getInt32(offset, true);
    const flags = dv.getUint32(offset + 4, true);
    const stdoutLen = dv.getUint32(offset + 8, true);
    const stderrLen = dv.getUint32(offset + 12, true);
    const cwdLen = dv.getUint32(offset + 16, true);
    const changesCount = dv.getUint32(offset + 20, true);
    let pos = offset + BINARY_HEADER_SIZE;
    if (pos + stdoutLen + stderrLen + cwdLen > end) {
        throw new Error('bloodkit binary response body truncated');
    }
    const stdout = stdoutLen === 0 ? '' : decodeUtf8Fast(u8, pos, stdoutLen, dec);
    pos += stdoutLen;
    const stderr = stderrLen === 0 ? '' : decodeUtf8Fast(u8, pos, stderrLen, dec);
    pos += stderrLen;
    const cwd = cwdLen === 0 ? fallbackCwd : decodeUtf8Fast(u8, pos, cwdLen, dec);
    pos += cwdLen;
    if ((flags & BINARY_FLAG_ERROR) !== 0) {
        throw new Error(stderr.trim() || 'bloodkit session exec failed');
    }
    const changes = changesCount === 0 ? [] : new Array(changesCount);
    for (let i = 0; i < changesCount; i++) {
        if (pos + CHANGE_HEADER_SIZE > end) {
            throw new Error('bloodkit binary response change header truncated');
        }
        const pathLen = dv.getUint32(pos, true);
        const deleted = u8[pos + 4] !== 0;
        const encoding = u8[pos + 5];
        const contentLen = dv.getUint32(pos + 6, true);
        pos += CHANGE_HEADER_SIZE;
        if (pos + pathLen + contentLen > end) {
            throw new Error('bloodkit binary response change payload truncated');
        }
        const path = pathLen === 0 ? '' : decodeUtf8Fast(u8, pos, pathLen, dec);
        pos += pathLen;
        let content = '';
        if (!deleted && contentLen > 0) {
            const rawContent = decodeUtf8Fast(u8, pos, contentLen, dec);
            if (encoding === 1) {
                content = `base64:${rawContent}`;
            }
            else if (encoding === 2) {
                content = `hex:${rawContent}`;
            }
            else {
                content = rawContent;
            }
        }
        pos += contentLen;
        changes[i] = { path, deleted, content };
    }
    return {
        exit_code,
        stdout,
        stderr,
        changes,
        cwd,
        stdout_truncated: (flags & BINARY_FLAG_STDOUT_TRUNCATED) !== 0,
        stderr_truncated: (flags & BINARY_FLAG_STDERR_TRUNCATED) !== 0,
    };
}
/**
 * Decodes a binary exec response frame produced by `bloodkit_session_exec_raw`.
 */
export function decodeRawExecResponse(bytes, dec, fallbackCwd) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return decodeRawExecResponseAt(bytes, dv, 0, bytes.byteLength, dec, fallbackCwd);
}
/**
 * Zero-allocation decoder for a batch binary exec response produced by
 * `bloodkit_session_exec_batch_raw32` / `bloodkit_session_exec_batch_raw`:
 *   [count: u32 LE] followed by `count` concatenated 24-byte-header response frames.
 */
export function decodeBatchRawExecResponseAt(u8, dv, offset, len, dec, fallbackCwd) {
    const end = offset + len;
    if (len < 4) {
        throw new Error(`bloodkit binary batch response truncated (${len} < 4 bytes)`);
    }
    const count = dv.getUint32(offset, true);
    let pos = offset + 4;
    if (count === 0) {
        return [];
    }
    const results = new Array(count);
    let currentCwd = fallbackCwd;
    for (let idx = 0; idx < count; idx++) {
        if (pos + BINARY_HEADER_SIZE > end) {
            throw new Error(`bloodkit binary batch frame ${idx} header truncated`);
        }
        const exit_code = dv.getInt32(pos, true);
        const flags = dv.getUint32(pos + 4, true);
        const stdoutLen = dv.getUint32(pos + 8, true);
        const stderrLen = dv.getUint32(pos + 12, true);
        const cwdLen = dv.getUint32(pos + 16, true);
        const changesCount = dv.getUint32(pos + 20, true);
        pos += BINARY_HEADER_SIZE;
        if (pos + stdoutLen + stderrLen + cwdLen > end) {
            throw new Error(`bloodkit binary batch frame ${idx} body truncated`);
        }
        const stdout = stdoutLen === 0 ? '' : decodeUtf8Fast(u8, pos, stdoutLen, dec);
        pos += stdoutLen;
        const stderr = stderrLen === 0 ? '' : decodeUtf8Fast(u8, pos, stderrLen, dec);
        pos += stderrLen;
        const cwd = cwdLen === 0 ? currentCwd : decodeUtf8Fast(u8, pos, cwdLen, dec);
        pos += cwdLen;
        currentCwd = cwd;
        if ((flags & BINARY_FLAG_ERROR) !== 0) {
            throw new Error(stderr.trim() || `bloodkit session batch exec failed at command ${idx}`);
        }
        const changes = changesCount === 0 ? [] : new Array(changesCount);
        for (let i = 0; i < changesCount; i++) {
            if (pos + CHANGE_HEADER_SIZE > end) {
                throw new Error(`bloodkit binary batch frame ${idx} change header truncated`);
            }
            const pathLen = dv.getUint32(pos, true);
            const deleted = u8[pos + 4] !== 0;
            const encoding = u8[pos + 5];
            const contentLen = dv.getUint32(pos + 6, true);
            pos += CHANGE_HEADER_SIZE;
            if (pos + pathLen + contentLen > end) {
                throw new Error(`bloodkit binary batch frame ${idx} change payload truncated`);
            }
            const path = pathLen === 0 ? '' : decodeUtf8Fast(u8, pos, pathLen, dec);
            pos += pathLen;
            let content = '';
            if (!deleted && contentLen > 0) {
                const rawContent = decodeUtf8Fast(u8, pos, contentLen, dec);
                if (encoding === 1) {
                    content = `base64:${rawContent}`;
                }
                else if (encoding === 2) {
                    content = `hex:${rawContent}`;
                }
                else {
                    content = rawContent;
                }
            }
            pos += contentLen;
            changes[i] = { path, deleted, content };
        }
        results[idx] = {
            exit_code,
            stdout,
            stderr,
            changes,
            cwd,
            stdout_truncated: (flags & BINARY_FLAG_STDOUT_TRUNCATED) !== 0,
            stderr_truncated: (flags & BINARY_FLAG_STDERR_TRUNCATED) !== 0,
        };
    }
    return results;
}
/**
 * Decodes a batch binary exec response from a standalone `Uint8Array`.
 */
export function decodeBatchRawExecResponse(bytes, dec, fallbackCwd) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return decodeBatchRawExecResponseAt(bytes, dv, 0, bytes.byteLength, dec, fallbackCwd);
}
