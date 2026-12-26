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

    blood_thread_leave();
    printf("ALL C ABI SMOKE TESTS PASSED\n");
    return 0;
}
