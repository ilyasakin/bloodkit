export const BINARY_HEADER_SIZE = 24;
export const BINARY_FLAG_STDOUT_TRUNCATED = 1;
export const BINARY_FLAG_STDERR_TRUNCATED = 2;
export const BINARY_FLAG_ERROR = 4;
const CHANGE_HEADER_SIZE = 10;
/**
 * Encodes a binary exec request:
 *   [script_len: u32 LE][stdin_len: u32 LE][script UTF-8 bytes][stdin UTF-8 bytes]
 * into `dst` (at byte offset 0) and returns total bytes written.
 */
export function writeRawExecRequestBytes(dst, scriptBytes, stdinBytes) {
    const total = 8 + scriptBytes.length + stdinBytes.length;
    const dv = new DataView(dst.buffer, dst.byteOffset, total);
    dv.setUint32(0, scriptBytes.length, true);
    dv.setUint32(4, stdinBytes.length, true);
    if (scriptBytes.length > 0) {
        dst.set(scriptBytes, 8);
    }
    if (stdinBytes.length > 0) {
        dst.set(stdinBytes, 8 + scriptBytes.length);
    }
    return total;
}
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
export function decodeRawExecResponse(bytes, dec, fallbackCwd) {
    const len = bytes.byteLength;
    if (len < BINARY_HEADER_SIZE) {
        throw new Error(`bloodkit binary response truncated (${len} < ${BINARY_HEADER_SIZE} bytes)`);
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, len);
    const exit_code = dv.getInt32(0, true);
    const flags = dv.getUint32(4, true);
    const stdoutLen = dv.getUint32(8, true);
    const stderrLen = dv.getUint32(12, true);
    const cwdLen = dv.getUint32(16, true);
    const changesCount = dv.getUint32(20, true);
    let pos = BINARY_HEADER_SIZE;
    if (pos + stdoutLen + stderrLen + cwdLen > len) {
        throw new Error('bloodkit binary response body truncated');
    }
    const stdout = stdoutLen === 0 ? '' : dec.decode(bytes.subarray(pos, pos + stdoutLen));
    pos += stdoutLen;
    const stderr = stderrLen === 0 ? '' : dec.decode(bytes.subarray(pos, pos + stderrLen));
    pos += stderrLen;
    const cwd = cwdLen === 0 ? fallbackCwd : dec.decode(bytes.subarray(pos, pos + cwdLen));
    pos += cwdLen;
    if ((flags & BINARY_FLAG_ERROR) !== 0) {
        throw new Error(stderr.trim() || 'bloodkit session exec failed');
    }
    const changes = changesCount === 0 ? [] : new Array(changesCount);
    for (let i = 0; i < changesCount; i++) {
        if (pos + CHANGE_HEADER_SIZE > len) {
            throw new Error('bloodkit binary response change header truncated');
        }
        const pathLen = dv.getUint32(pos, true);
        const deleted = bytes[pos + 4] !== 0;
        const encoding = bytes[pos + 5];
        const contentLen = dv.getUint32(pos + 6, true);
        pos += CHANGE_HEADER_SIZE;
        if (pos + pathLen + contentLen > len) {
            throw new Error('bloodkit binary response change payload truncated');
        }
        const path = pathLen === 0 ? '' : dec.decode(bytes.subarray(pos, pos + pathLen));
        pos += pathLen;
        let content = '';
        if (!deleted && contentLen > 0) {
            const rawContent = dec.decode(bytes.subarray(pos, pos + contentLen));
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
