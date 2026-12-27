#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "bloodkit.h"

static void fail_msg(const char *msg) {
    fprintf(stderr, "FAIL: %s (trap_code=%d, trap_msg=%s)\n",
            msg, blood_last_trap_code(),
            blood_last_trap_msg() ? blood_last_trap_msg() : "none");
    exit(1);
}

static void assert_contains(const char *haystack, const char *needle, const char *label) {
    if (!strstr(haystack, needle)) {
        fprintf(stderr, "FAIL [%s]: expected substring:\n  %s\nin:\n  %s\n",
                label, needle, haystack);
        exit(1);
    }
}

static void assert_not_contains(const char *haystack, const char *needle, const char *label) {
    if (strstr(haystack, needle)) {
        fprintf(stderr, "FAIL [%s]: did not expect substring:\n  %s\nin:\n  %s\n",
                label, needle, haystack);
        exit(1);
    }
}

static void write_u32_le(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xFFu);
    p[1] = (uint8_t)((v >> 8) & 0xFFu);
    p[2] = (uint8_t)((v >> 16) & 0xFFu);
    p[3] = (uint8_t)((v >> 24) & 0xFFu);
}

static uint32_t read_u32_le(const uint8_t *p) {
    return (uint32_t)p[0]
         | ((uint32_t)p[1] << 8)
         | ((uint32_t)p[2] << 16)
         | ((uint32_t)p[3] << 24);
}

static int32_t read_i32_le(const uint8_t *p) {
    uint32_t u = read_u32_le(p);
    int32_t s;
    memcpy(&s, &u, sizeof(s));
    return s;
}

static uint8_t *exec_session_raw(uint64_t handle, const char *script, const char *stdin_str,
                                 size_t initial_cap, size_t *out_len) {
    size_t slen = strlen(script);
    size_t ilen = strlen(stdin_str);
    size_t req_len = 8u + slen + ilen;
    uint8_t *req = (uint8_t *)malloc(req_len);
    if (!req) fail_msg("oom req");
    write_u32_le(req, (uint32_t)slen);
    write_u32_le(req + 4u, (uint32_t)ilen);
    memcpy(req + 8u, script, slen);
    memcpy(req + 8u + slen, stdin_str, ilen);

    size_t cap = initial_cap > 0 ? initial_cap : 4096u;
    uint8_t *buf = (uint8_t *)malloc(cap);
    if (!buf) fail_msg("oom raw buf");

    int64_t n = bloodkit_session_exec_raw(handle, req, req_len, buf, cap);
    free(req);
    if (blood_last_trap_code() != 0) fail_msg("trap during bloodkit_session_exec_raw");

    if (n < 0) {
        size_t need = (size_t)(-n);
        free(buf);
        buf = (uint8_t *)malloc(need);
        if (!buf) fail_msg("oom raw retry");
        n = bloodkit_session_read_raw_output(handle, buf, need);
        if (blood_last_trap_code() != 0) fail_msg("trap during bloodkit_session_read_raw_output");
        if (n < 0) fail_msg("bloodkit_session_read_raw_output returned negative");
    }
    *out_len = (size_t)n;
    return buf;
}

static char *exec_session(uint64_t handle, const char *req_json, size_t initial_cap) {
    size_t cap = initial_cap > 0 ? initial_cap : 4096;
    uint8_t *buf = (uint8_t *)malloc(cap + 1);
    if (!buf) fail_msg("oom");

    int64_t n = bloodkit_session_exec(
        handle, (const uint8_t *)req_json, strlen(req_json), buf, cap);
    if (blood_last_trap_code() != 0) fail_msg("trap during bloodkit_session_exec");

    if (n < 0) {
        size_t need = (size_t)(-n);
        free(buf);
        buf = (uint8_t *)malloc(need + 1);
        if (!buf) fail_msg("oom on retry");
        n = bloodkit_session_read_output(handle, buf, need);
        if (blood_last_trap_code() != 0) fail_msg("trap during bloodkit_session_read_output");
        if (n < 0) fail_msg("bloodkit_session_read_output returned negative");
    }
    buf[n] = '\0';
    return (char *)buf;
}

static char *snapshot_session(uint64_t handle) {
    size_t cap = 4096;
    uint8_t *buf = (uint8_t *)malloc(cap + 1);
    if (!buf) fail_msg("oom");

    int64_t n = bloodkit_session_snapshot(handle, buf, cap);
    if (blood_last_trap_code() != 0) fail_msg("trap during bloodkit_session_snapshot");

    if (n < 0) {
        size_t need = (size_t)(-n);
        free(buf);
        buf = (uint8_t *)malloc(need + 1);
        if (!buf) fail_msg("oom on snapshot retry");
        n = bloodkit_session_read_output(handle, buf, need);
        if (blood_last_trap_code() != 0) fail_msg("trap during snapshot read_output");
        if (n < 0) fail_msg("snapshot read_output returned negative");
    }
    buf[n] = '\0';
    return (char *)buf;
}

int main(void) {
    if (blood_thread_enter() < 0) {
        fail_msg("blood_thread_enter failed");
    }

    /* 1. One-shot bloodkit_run_json */
    {
        const char *req = "{\"script\":\"echo hello from C\"}";
        uint8_t out[4096];
        int64_t n = bloodkit_run_json((const uint8_t *)req, strlen(req), out, sizeof(out) - 1);
        if (blood_last_trap_code() != 0) fail_msg("trap in bloodkit_run_json");
        if (n <= 0) fail_msg("bloodkit_run_json returned <= 0");
        out[n] = '\0';
        assert_contains((const char *)out, "\"exit_code\":0", "oneshot exit_code");
        assert_contains((const char *)out, "\"stdout\":\"hello from C\\n\"", "oneshot stdout");
        printf("[pass] one-shot bloodkit_run_json (%lld bytes)\n", (long long)n);
    }

    /* 2. Persistent session create -> exec 1 -> exec 2 -> tiny-buf read_output -> snapshot -> reset -> destroy */
    const char *cfg =
        "{\"cwd\":\"/work\","
        "\"files\":[{\"path\":\"seed.txt\",\"content\":\"seed\\n\"}],"
        "\"env\":[{\"key\":\"APP\",\"value\":\"bloodkit\"}]}";
    uint64_t handle = bloodkit_session_create((const uint8_t *)cfg, strlen(cfg));
    if (blood_last_trap_code() != 0 || handle == 0) {
        fail_msg("bloodkit_session_create failed");
    }
    printf("[pass] bloodkit_session_create (handle=%llu)\n", (unsigned long long)handle);

    /* exec 1: mkdir, cd, export var, create file */
    char *r1 = exec_session(
        handle,
        "{\"script\":\"mkdir -p sub && cd sub && export GREET=\\\"hi $APP\\\" && echo first > a.txt\"}",
        4096);
    assert_contains(r1, "\"ok\":true", "exec1 ok");
    assert_contains(r1, "\"exit_code\":0", "exec1 exit_code");
    assert_contains(r1, "\"cwd\":\"/work/sub\"", "exec1 cwd");
    assert_contains(r1, "\"path\":\"sub/a.txt\"", "exec1 changes path");
    assert_contains(r1, "\"content\":\"first\\n\"", "exec1 changes content");
    free(r1);
    printf("[pass] session exec #1 (state + file created)\n");

    /* exec 2: verify persisted cwd, env, file, and per-call ChangeSet diff */
    char *r2 = exec_session(
        handle,
        "{\"script\":\"pwd && echo \\\"$GREET\\\" && cat a.txt && cat ../seed.txt && echo second > b.txt\"}",
        4096);
    assert_contains(r2, "\"ok\":true", "exec2 ok");
    assert_contains(r2, "\"exit_code\":0", "exec2 exit_code");
    assert_contains(r2, "\"stdout\":\"/work/sub\\nhi bloodkit\\nfirst\\nseed\\n\"", "exec2 stdout");
    assert_contains(r2, "\"path\":\"sub/b.txt\"", "exec2 changes has b.txt");
    assert_not_contains(r2, "\"path\":\"sub/a.txt\"", "exec2 per-call changes excludes a.txt");
    free(r2);
    printf("[pass] session exec #2 (persisted env/cwd/files + per-call ChangeSet)\n");

    /* exec 3: force small output buffer to verify exactly-once execution via read_output */
    char *r3 = exec_session(
        handle,
        "{\"script\":\"echo third >> b.txt && cat b.txt\"}",
        16);
    assert_contains(r3, "\"ok\":true", "exec3 ok");
    assert_contains(r3, "\"stdout\":\"second\\nthird\\n\"", "exec3 exactly-once append");
    free(r3);
    printf("[pass] session exec #3 (small buffer + bloodkit_session_read_output exactly-once)\n");

    /* snapshot: verify cumulative changes and current files */
    char *snap = snapshot_session(handle);
    assert_contains(snap, "\"ok\":true", "snapshot ok");
    assert_contains(snap, "\"cwd\":\"/work/sub\"", "snapshot cwd");
    assert_contains(snap, "\"path\":\"sub/a.txt\"", "snapshot has a.txt");
    assert_contains(snap, "\"path\":\"sub/b.txt\"", "snapshot has b.txt");
    assert_contains(snap, "\"key\":\"GREET\"", "snapshot has exported GREET");
    free(snap);
    printf("[pass] bloodkit_session_snapshot\n");

    /* reset: verify initial state is restored */
    if (bloodkit_session_reset(handle) != 1 || blood_last_trap_code() != 0) {
        fail_msg("bloodkit_session_reset failed");
    }
    char *r4 = exec_session(
        handle,
        "{\"script\":\"pwd && cat seed.txt && echo \\\"[$GREET]\\\"\"}",
        4096);
    assert_contains(r4, "\"cwd\":\"/work\"", "reset cwd");
    assert_contains(r4, "\"stdout\":\"/work\\nseed\\n[]\\n\"", "reset restored state");
    free(r4);
    printf("[pass] bloodkit_session_reset\n");

    /* destroy: first returns 1, double-destroy returns 0, stale handle returns ok:false safely */
    if (bloodkit_session_destroy(handle) != 1) fail_msg("first destroy expected 1");
    if (bloodkit_session_destroy(handle) != 0) fail_msg("second destroy expected 0");
    char *r5 = exec_session(handle, "{\"script\":\"echo stale\"}", 4096);
    assert_contains(r5, "\"ok\":false", "destroyed handle returns ok:false");
    free(r5);
    printf("[pass] bloodkit_session_destroy (safe stale-handle rejection)\n");

    /* 9. Zero-JSON Binary Wire ABI: bloodkit_session_exec_raw + bloodkit_session_read_raw_output */
    {
        const char *bin_cfg =
            "{\"cwd\":\"/work\",\"files\":[{\"path\":\"old.txt\",\"content\":\"bye\\n\"}]}";
        uint64_t bh = bloodkit_session_create((const uint8_t *)bin_cfg, strlen(bin_cfg));
        if (blood_last_trap_code() != 0 || bh == 0) fail_msg("binary session create failed");

        /* Normal buffer: mkdir, cd, stdin->stdout, create file, delete file */
        size_t blen = 0;
        uint8_t *raw = exec_session_raw(
            bh,
            "mkdir -p bin && cd bin && cat && echo ok > out.txt && rm ../old.txt",
            "from-raw-stdin\n",
            4096,
            &blen);
        if (blen < 24u) fail_msg("binary response < 24 bytes");
        int32_t exit_code = read_i32_le(raw + 0u);
        uint32_t flags = read_u32_le(raw + 4u);
        uint32_t stdout_len = read_u32_le(raw + 8u);
        uint32_t stderr_len = read_u32_le(raw + 12u);
        uint32_t cwd_len = read_u32_le(raw + 16u);
        uint32_t changes_count = read_u32_le(raw + 20u);

        if (exit_code != 0) fail_msg("binary exec exit_code != 0");
        if (flags != 0u) fail_msg("binary exec flags != 0");
        if (changes_count != 2u) fail_msg("binary exec expected 2 changes");

        size_t pos = 24u;
        if (stdout_len != strlen("from-raw-stdin\n") ||
            memcmp(raw + pos, "from-raw-stdin\n", stdout_len) != 0) {
            fail_msg("binary exec stdout mismatch");
        }
        pos += stdout_len;
        if (stderr_len != 0u) fail_msg("binary exec expected empty stderr");
        pos += stderr_len;
        if (cwd_len != strlen("/work/bin") ||
            memcmp(raw + pos, "/work/bin", cwd_len) != 0) {
            fail_msg("binary exec cwd mismatch");
        }
        pos += cwd_len;

        /* Change 0: bin/out.txt created */
        uint32_t c0_plen = read_u32_le(raw + pos);
        uint8_t c0_del = raw[pos + 4u];
        uint8_t c0_enc = raw[pos + 5u];
        uint32_t c0_clen = read_u32_le(raw + pos + 6u);
        pos += 10u;
        if (c0_del != 0u || c0_enc != 0u || c0_plen != 11u ||
            memcmp(raw + pos, "bin/out.txt", 11u) != 0) {
            fail_msg("binary exec change 0 path/flags mismatch");
        }
        pos += c0_plen;
        if (c0_clen != 3u || memcmp(raw + pos, "ok\n", 3u) != 0) {
            fail_msg("binary exec change 0 content mismatch");
        }
        pos += c0_clen;

        /* Change 1: old.txt deleted */
        uint32_t c1_plen = read_u32_le(raw + pos);
        uint8_t c1_del = raw[pos + 4u];
        uint32_t c1_clen = read_u32_le(raw + pos + 6u);
        pos += 10u;
        if (c1_del != 1u || c1_clen != 0u || c1_plen != 7u ||
            memcmp(raw + pos, "old.txt", 7u) != 0) {
            fail_msg("binary exec change 1 delete mismatch");
        }
        pos += c1_plen + c1_clen;
        if (pos != blen) fail_msg("binary exec trailing bytes mismatch");
        free(raw);

        /* Tiny buffer (12 bytes) exercises bloodkit_session_read_raw_output strictly once */
        size_t blen2 = 0;
        uint8_t *raw2 = exec_session_raw(
            bh,
            "echo tick >> out.txt && cat out.txt",
            "",
            12,
            &blen2);
        if (blen2 < 24u || read_i32_le(raw2) != 0) fail_msg("binary tiny-buf exec failed");
        uint32_t out2_len = read_u32_le(raw2 + 8u);
        if (out2_len != strlen("ok\ntick\n") ||
            memcmp(raw2 + 24u, "ok\ntick\n", out2_len) != 0) {
            fail_msg("binary tiny-buf exactly-once mismatch");
        }
        free(raw2);

        /* Stale handle returns error flag bit 2 */
        if (bloodkit_session_destroy(bh) != 1) fail_msg("binary session destroy failed");
        size_t blen3 = 0;
        uint8_t *raw3 = exec_session_raw(bh, "echo stale", "", 256, &blen3);
        if (blen3 < 24u || (read_u32_le(raw3 + 4u) & 4u) == 0u) {
            fail_msg("binary stale handle did not set error flag bit 2");
        }
        free(raw3);
        printf("[pass] #9 Zero-JSON Binary ABI (bloodkit_session_exec_raw + read_raw_output + stale handle)\n");
    }

    blood_thread_leave();
    printf("ALL C ABI SMOKE TESTS PASSED\n");
    return 0;
}
