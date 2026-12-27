#define NAPI_VERSION 8
#include <node_api.h>

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "bloodkit.h"

#define INITIAL_IN_CAP  (64u * 1024u)
#define INITIAL_OUT_CAP (256u * 1024u)
#define BINARY_HDR_LEN  24u
#define CHANGE_HDR_LEN  10u
#define FLAG_STDOUT_TRUNC 1u
#define FLAG_STDERR_TRUNC 2u
#define FLAG_ERROR        4u

typedef struct {
    uint8_t *in_buf;
    size_t in_cap;
    uint8_t *out_buf;
    size_t out_cap;
} AddonState;

static _Thread_local int g_blood_thread_entered = 0;

static int ensure_blood_thread(napi_env env) {
    if (!g_blood_thread_entered) {
        if (blood_thread_enter() < 0) {
            napi_throw_error(env, "BLOODKIT_THREAD_INIT", "blood_thread_enter() failed");
            return 0;
        }
        g_blood_thread_entered = 1;
    }
    return 1;
}

static int check_blood_trap(napi_env env, const char *op) {
    int32_t code = blood_last_trap_code();
    if (code != 0) {
        const char *msg = blood_last_trap_msg();
        char buf[512];
        snprintf(buf, sizeof(buf), "bloodkit trap during %s (code=%d): %s",
                 op, (int)code, msg ? msg : "unknown");
        napi_throw_error(env, "BLOODKIT_TRAP", buf);
        return 0;
    }
    return 1;
}

static inline void write_u32_le(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xFFu);
    p[1] = (uint8_t)((v >> 8) & 0xFFu);
    p[2] = (uint8_t)((v >> 16) & 0xFFu);
    p[3] = (uint8_t)((v >> 24) & 0xFFu);
}

static inline uint32_t read_u32_le(const uint8_t *p) {
    return (uint32_t)p[0]
         | ((uint32_t)p[1] << 8)
         | ((uint32_t)p[2] << 16)
         | ((uint32_t)p[3] << 24);
}

static inline int32_t read_i32_le(const uint8_t *p) {
    uint32_t u = read_u32_le(p);
    int32_t s;
    memcpy(&s, &u, sizeof(s));
    return s;
}

static int ensure_buf_cap(napi_env env, uint8_t **buf, size_t *cap, size_t need) {
    if (need <= *cap) return 1;
    size_t next = *cap ? *cap : 4096u;
    while (next < need) {
        if (next > ((size_t)-1) / 2u) {
            next = need;
            break;
        }
        next *= 2u;
    }
    uint8_t *p = (uint8_t *)realloc(*buf, next);
    if (!p) {
        napi_throw_error(env, "BLOODKIT_OOM", "out of memory growing native scratch buffer");
        return 0;
    }
    *buf = p;
    *cap = next;
    return 1;
}

static AddonState *get_state(napi_env env) {
    void *data = NULL;
    if (napi_get_instance_data(env, &data) != napi_ok || !data) {
        napi_throw_error(env, "BLOODKIT_STATE", "bloodkit addon state unavailable");
        return NULL;
    }
    return (AddonState *)data;
}

static int get_handle_arg(napi_env env, napi_value val, uint64_t *out_handle) {
    bool lossless = false;
    napi_valuetype vt;
    if (napi_typeof(env, val, &vt) != napi_ok) {
        napi_throw_type_error(env, "BLOODKIT_BAD_HANDLE", "invalid handle argument");
        return 0;
    }
    if (vt == napi_bigint) {
        if (napi_get_value_bigint_uint64(env, val, out_handle, &lossless) != napi_ok || !lossless) {
            napi_throw_type_error(env, "BLOODKIT_BAD_HANDLE", "handle must be an unsigned 64-bit BigInt");
            return 0;
        }
        return 1;
    }
    if (vt == napi_number) {
        int64_t n = 0;
        if (napi_get_value_int64(env, val, &n) != napi_ok || n < 0) {
            napi_throw_type_error(env, "BLOODKIT_BAD_HANDLE", "handle must be a non-negative integer");
            return 0;
        }
        *out_handle = (uint64_t)n;
        return 1;
    }
    napi_throw_type_error(env, "BLOODKIT_BAD_HANDLE", "handle must be a BigInt");
    return 0;
}

/* Shared helper: encodes request into state->in_buf, invokes bloodkit_session_exec_raw,
   handles overflow with bloodkit_session_read_raw_output, and returns response byte length
   in *out_len (data lives in state->out_buf). Returns 1 on success, 0 if JS exception thrown. */
static int invoke_exec_raw(napi_env env, napi_callback_info info, AddonState *st, size_t *out_len) {
    size_t argc = 3;
    napi_value argv[3];
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) {
        napi_throw_type_error(env, "BLOODKIT_ARGS", "expected (handle, script[, stdin])");
        return 0;
    }

    uint64_t handle = 0;
    if (!get_handle_arg(env, argv[0], &handle)) return 0;

    size_t script_len = 0;
    if (napi_get_value_string_utf8(env, argv[1], NULL, 0, &script_len) != napi_ok) {
        napi_throw_type_error(env, "BLOODKIT_ARGS", "script must be a string");
        return 0;
    }

    size_t stdin_len = 0;
    int has_stdin = 0;
    if (argc >= 3) {
        napi_valuetype st_type;
        if (napi_typeof(env, argv[2], &st_type) == napi_ok &&
            st_type != napi_undefined && st_type != napi_null) {
            if (napi_get_value_string_utf8(env, argv[2], NULL, 0, &stdin_len) != napi_ok) {
                napi_throw_type_error(env, "BLOODKIT_ARGS", "stdin must be a string");
                return 0;
            }
            has_stdin = 1;
        }
    }

    if (script_len > UINT32_MAX || stdin_len > UINT32_MAX) {
        napi_throw_range_error(env, "BLOODKIT_ARGS", "script or stdin exceeds 4 GiB wire limit");
        return 0;
    }

    size_t total_in = 8u + script_len + stdin_len;
    if (!ensure_buf_cap(env, &st->in_buf, &st->in_cap, total_in + 1u)) return 0;

    write_u32_le(st->in_buf, (uint32_t)script_len);
    write_u32_le(st->in_buf + 4u, (uint32_t)stdin_len);
    if (script_len > 0) {
        size_t copied = 0;
        if (napi_get_value_string_utf8(
                env, argv[1], (char *)(st->in_buf + 8u), script_len + 1u, &copied) != napi_ok) {
            napi_throw_error(env, "BLOODKIT_ENCODE", "failed to encode script UTF-8");
            return 0;
        }
    }
    if (has_stdin && stdin_len > 0) {
        size_t copied = 0;
        if (napi_get_value_string_utf8(
                env, argv[2], (char *)(st->in_buf + 8u + script_len), stdin_len + 1u, &copied) != napi_ok) {
            napi_throw_error(env, "BLOODKIT_ENCODE", "failed to encode stdin UTF-8");
            return 0;
        }
    }

    int64_t n = bloodkit_session_exec_raw(
        handle, st->in_buf, total_in, st->out_buf, st->out_cap);
    if (!check_blood_trap(env, "bloodkit_session_exec_raw")) return 0;

    if (n < 0) {
        size_t need = (size_t)(-n);
        if (!ensure_buf_cap(env, &st->out_buf, &st->out_cap, need + 1024u)) return 0;
        n = bloodkit_session_read_raw_output(handle, st->out_buf, st->out_cap);
        if (!check_blood_trap(env, "bloodkit_session_read_raw_output")) return 0;
    }
    if (n < 0) {
        napi_throw_error(env, "BLOODKIT_READ_OUT", "bloodkit_session_read_raw_output returned negative");
        return 0;
    }
    *out_len = (size_t)n;
    return 1;
}

static napi_value fn_create_session(napi_env env, napi_callback_info info) {
    if (!ensure_blood_thread(env)) return NULL;
    AddonState *st = get_state(env);
    if (!st) return NULL;

    size_t argc = 1;
    napi_value argv[1];
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok) {
        napi_throw_error(env, "BLOODKIT_ARGS", "failed to read arguments");
        return NULL;
    }

    size_t cfg_len = 0;
    if (argc >= 1) {
        napi_valuetype vt;
        if (napi_typeof(env, argv[0], &vt) == napi_ok &&
            vt != napi_undefined && vt != napi_null) {
            if (napi_get_value_string_utf8(env, argv[0], NULL, 0, &cfg_len) != napi_ok) {
                napi_throw_type_error(env, "BLOODKIT_ARGS", "configJson must be a string");
                return NULL;
            }
            if (!ensure_buf_cap(env, &st->in_buf, &st->in_cap, cfg_len + 1u)) return NULL;
            size_t copied = 0;
            if (napi_get_value_string_utf8(
                    env, argv[0], (char *)st->in_buf, cfg_len + 1u, &copied) != napi_ok) {
                napi_throw_error(env, "BLOODKIT_ENCODE", "failed to encode configJson");
                return NULL;
            }
        }
    }

    static const uint8_t empty_cfg[2] = { '{', '}' };
    const uint8_t *cfg_ptr = cfg_len > 0 ? st->in_buf : empty_cfg;
    size_t actual_len = cfg_len > 0 ? cfg_len : 2u;

    uint64_t handle = bloodkit_session_create(cfg_ptr, actual_len);
    if (!check_blood_trap(env, "bloodkit_session_create")) return NULL;
    if (handle == 0) {
        napi_throw_error(env, "BLOODKIT_CREATE", "bloodkit_session_create failed (invalid config or OOM)");
        return NULL;
    }

    napi_value out;
    if (napi_create_bigint_uint64(env, handle, &out) != napi_ok) return NULL;
    return out;
}

static napi_value fn_exec_raw(napi_env env, napi_callback_info info) {
    if (!ensure_blood_thread(env)) return NULL;
    AddonState *st = get_state(env);
    if (!st) return NULL;

    size_t len = 0;
    if (!invoke_exec_raw(env, info, st, &len)) return NULL;

    if (len < BINARY_HDR_LEN) {
        napi_throw_error(env, "BLOODKIT_WIRE", "binary exec response truncated (< 24 bytes)");
        return NULL;
    }

    const uint8_t *buf = st->out_buf;
    int32_t exit_code = read_i32_le(buf + 0u);
    uint32_t flags = read_u32_le(buf + 4u);
    uint32_t stdout_len = read_u32_le(buf + 8u);
    uint32_t stderr_len = read_u32_le(buf + 12u);
    uint32_t cwd_len = read_u32_le(buf + 16u);
    uint32_t changes_count = read_u32_le(buf + 20u);

    size_t pos = BINARY_HDR_LEN;
    if ((size_t)stdout_len > len - pos) goto truncated;
    const char *stdout_ptr = (const char *)(buf + pos);
    pos += (size_t)stdout_len;

    if ((size_t)stderr_len > len - pos) goto truncated;
    const char *stderr_ptr = (const char *)(buf + pos);
    pos += (size_t)stderr_len;

    if ((size_t)cwd_len > len - pos) goto truncated;
    const char *cwd_ptr = (const char *)(buf + pos);
    pos += (size_t)cwd_len;

    if ((flags & FLAG_ERROR) != 0u) {
        size_t msg_len = (size_t)stderr_len;
        while (msg_len > 0 && (stderr_ptr[msg_len - 1] == '\n' || stderr_ptr[msg_len - 1] == '\r')) {
            msg_len--;
        }
        char err_buf[512];
        size_t copy_len = msg_len < sizeof(err_buf) - 1u ? msg_len : sizeof(err_buf) - 1u;
        if (copy_len > 0) {
            memcpy(err_buf, stderr_ptr, copy_len);
            err_buf[copy_len] = '\0';
            napi_throw_error(env, "BLOODKIT_EXEC", err_buf);
        } else {
            napi_throw_error(env, "BLOODKIT_EXEC", "bloodkit session exec failed");
        }
        return NULL;
    }

    napi_value obj, v_exit, v_stdout, v_stderr, v_cwd, v_changes, v_out_trunc, v_err_trunc;
    if (napi_create_object(env, &obj) != napi_ok) return NULL;
    if (napi_create_int32(env, exit_code, &v_exit) != napi_ok) return NULL;
    if (napi_create_string_utf8(env, stdout_ptr, (size_t)stdout_len, &v_stdout) != napi_ok) return NULL;
    if (napi_create_string_utf8(env, stderr_ptr, (size_t)stderr_len, &v_stderr) != napi_ok) return NULL;
    if (napi_create_string_utf8(env, cwd_ptr, (size_t)cwd_len, &v_cwd) != napi_ok) return NULL;
    if (napi_get_boolean(env, (flags & FLAG_STDOUT_TRUNC) != 0u, &v_out_trunc) != napi_ok) return NULL;
    if (napi_get_boolean(env, (flags & FLAG_STDERR_TRUNC) != 0u, &v_err_trunc) != napi_ok) return NULL;
    if (napi_create_array_with_length(env, (size_t)changes_count, &v_changes) != napi_ok) return NULL;

    for (uint32_t i = 0; i < changes_count; i++) {
        if (CHANGE_HDR_LEN > len - pos) goto truncated;
        uint32_t path_len = read_u32_le(buf + pos);
        uint8_t deleted = buf[pos + 4u];
        uint8_t encoding = buf[pos + 5u];
        uint32_t content_len = read_u32_le(buf + pos + 6u);
        pos += CHANGE_HDR_LEN;

        if ((size_t)path_len > len - pos) goto truncated;
        const char *path_ptr = (const char *)(buf + pos);
        pos += (size_t)path_len;

        if ((size_t)content_len > len - pos) goto truncated;
        const char *content_ptr = (const char *)(buf + pos);
        pos += (size_t)content_len;

        napi_value ch, v_path, v_del, v_content;
        if (napi_create_object(env, &ch) != napi_ok) return NULL;
        if (napi_create_string_utf8(env, path_ptr, (size_t)path_len, &v_path) != napi_ok) return NULL;
        if (napi_get_boolean(env, deleted != 0u, &v_del) != napi_ok) return NULL;

        if (deleted != 0u || content_len == 0u) {
            if (napi_create_string_utf8(env, "", 0u, &v_content) != napi_ok) return NULL;
        } else if (encoding == 1u || encoding == 2u) {
            const char *prefix = (encoding == 1u) ? "base64:" : "hex:";
            size_t pref_len = (encoding == 1u) ? 7u : 4u;
            size_t full_len = pref_len + (size_t)content_len;
            char *tmp = (char *)malloc(full_len);
            if (!tmp) {
                napi_throw_error(env, "BLOODKIT_OOM", "out of memory decoding prefixed change");
                return NULL;
            }
            memcpy(tmp, prefix, pref_len);
            memcpy(tmp + pref_len, content_ptr, (size_t)content_len);
            napi_status s = napi_create_string_utf8(env, tmp, full_len, &v_content);
            free(tmp);
            if (s != napi_ok) return NULL;
        } else {
            if (napi_create_string_utf8(env, content_ptr, (size_t)content_len, &v_content) != napi_ok) {
                return NULL;
            }
        }

        if (napi_set_named_property(env, ch, "path", v_path) != napi_ok) return NULL;
        if (napi_set_named_property(env, ch, "deleted", v_del) != napi_ok) return NULL;
        if (napi_set_named_property(env, ch, "content", v_content) != napi_ok) return NULL;
        if (napi_set_element(env, v_changes, i, ch) != napi_ok) return NULL;
    }

    if (napi_set_named_property(env, obj, "exit_code", v_exit) != napi_ok) return NULL;
    if (napi_set_named_property(env, obj, "stdout", v_stdout) != napi_ok) return NULL;
    if (napi_set_named_property(env, obj, "stderr", v_stderr) != napi_ok) return NULL;
    if (napi_set_named_property(env, obj, "changes", v_changes) != napi_ok) return NULL;
    if (napi_set_named_property(env, obj, "cwd", v_cwd) != napi_ok) return NULL;
    if (napi_set_named_property(env, obj, "stdout_truncated", v_out_trunc) != napi_ok) return NULL;
    if (napi_set_named_property(env, obj, "stderr_truncated", v_err_trunc) != napi_ok) return NULL;
    return obj;

truncated:
    napi_throw_error(env, "BLOODKIT_WIRE", "binary exec response payload truncated");
    return NULL;
}

static napi_value fn_exec_raw_bytes(napi_env env, napi_callback_info info) {
    if (!ensure_blood_thread(env)) return NULL;
    AddonState *st = get_state(env);
    if (!st) return NULL;

    size_t len = 0;
    if (!invoke_exec_raw(env, info, st, &len)) return NULL;

    napi_value buf;
    if (napi_create_buffer_copy(env, len, st->out_buf, NULL, &buf) != napi_ok) return NULL;
    return buf;
}

static napi_value fn_snapshot(napi_env env, napi_callback_info info) {
    if (!ensure_blood_thread(env)) return NULL;
    AddonState *st = get_state(env);
    if (!st) return NULL;

    size_t argc = 1;
    napi_value argv[1];
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        napi_throw_type_error(env, "BLOODKIT_ARGS", "expected (handle)");
        return NULL;
    }
    uint64_t handle = 0;
    if (!get_handle_arg(env, argv[0], &handle)) return NULL;

    int64_t n = bloodkit_session_snapshot(handle, st->out_buf, st->out_cap);
    if (!check_blood_trap(env, "bloodkit_session_snapshot")) return NULL;

    if (n < 0) {
        size_t need = (size_t)(-n);
        if (!ensure_buf_cap(env, &st->out_buf, &st->out_cap, need + 1024u)) return NULL;
        n = bloodkit_session_read_output(handle, st->out_buf, st->out_cap);
        if (!check_blood_trap(env, "bloodkit_session_read_output")) return NULL;
    }
    if (n < 0) {
        napi_throw_error(env, "BLOODKIT_SNAPSHOT", "bloodkit_session_read_output returned negative");
        return NULL;
    }

    napi_value out;
    if (napi_create_string_utf8(env, (const char *)st->out_buf, (size_t)n, &out) != napi_ok) return NULL;
    return out;
}

static napi_value fn_reset(napi_env env, napi_callback_info info) {
    if (!ensure_blood_thread(env)) return NULL;

    size_t argc = 1;
    napi_value argv[1];
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        napi_throw_type_error(env, "BLOODKIT_ARGS", "expected (handle)");
        return NULL;
    }
    uint64_t handle = 0;
    if (!get_handle_arg(env, argv[0], &handle)) return NULL;

    int32_t ok = bloodkit_session_reset(handle);
    if (!check_blood_trap(env, "bloodkit_session_reset")) return NULL;

    napi_value out;
    if (napi_get_boolean(env, ok == 1, &out) != napi_ok) return NULL;
    return out;
}

static napi_value fn_destroy_session(napi_env env, napi_callback_info info) {
    if (!ensure_blood_thread(env)) return NULL;

    size_t argc = 1;
    napi_value argv[1];
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        napi_throw_type_error(env, "BLOODKIT_ARGS", "expected (handle)");
        return NULL;
    }
    uint64_t handle = 0;
    if (!get_handle_arg(env, argv[0], &handle)) return NULL;

    int32_t ok = bloodkit_session_destroy(handle);
    if (!check_blood_trap(env, "bloodkit_session_destroy")) return NULL;

    napi_value out;
    if (napi_get_boolean(env, ok == 1, &out) != napi_ok) return NULL;
    return out;
}

static void addon_finalize(napi_env env, void *data, void *hint) {
    (void)env;
    (void)hint;
    AddonState *st = (AddonState *)data;
    if (st) {
        free(st->in_buf);
        free(st->out_buf);
        free(st);
    }
}

static napi_value init_addon(napi_env env, napi_value exports) {
    if (!ensure_blood_thread(env)) return NULL;

    AddonState *st = (AddonState *)calloc(1, sizeof(AddonState));
    if (!st) {
        napi_throw_error(env, "BLOODKIT_OOM", "out of memory allocating addon state");
        return NULL;
    }
    st->in_buf = (uint8_t *)malloc(INITIAL_IN_CAP);
    st->out_buf = (uint8_t *)malloc(INITIAL_OUT_CAP);
    if (!st->in_buf || !st->out_buf) {
        free(st->in_buf);
        free(st->out_buf);
        free(st);
        napi_throw_error(env, "BLOODKIT_OOM", "out of memory allocating scratch buffers");
        return NULL;
    }
    st->in_cap = INITIAL_IN_CAP;
    st->out_cap = INITIAL_OUT_CAP;

    if (napi_set_instance_data(env, st, addon_finalize, NULL) != napi_ok) {
        addon_finalize(env, st, NULL);
        napi_throw_error(env, "BLOODKIT_INIT", "napi_set_instance_data failed");
        return NULL;
    }

    napi_property_descriptor props[] = {
        { "createSession",  NULL, fn_create_session,  NULL, NULL, NULL, napi_default, NULL },
        { "execRaw",        NULL, fn_exec_raw,        NULL, NULL, NULL, napi_default, NULL },
        { "execRawBytes",   NULL, fn_exec_raw_bytes,  NULL, NULL, NULL, napi_default, NULL },
        { "snapshot",       NULL, fn_snapshot,        NULL, NULL, NULL, napi_default, NULL },
        { "reset",          NULL, fn_reset,           NULL, NULL, NULL, napi_default, NULL },
        { "destroySession", NULL, fn_destroy_session, NULL, NULL, NULL, napi_default, NULL },
    };

    if (napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props) != napi_ok) {
        return NULL;
    }
    return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init_addon)
