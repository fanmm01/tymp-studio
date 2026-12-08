/* ============================================================================
 * tymp_wasm_api.c —— Pure ISO C99 WebAssembly / Embedded Library C Bridge
 *
 * Exposes all 5 Tymp Studio C99 tools inside a single zero-exec WASM module:
 *   - tymp_wasm_parse_ast          (zero-temp-file MEMFS/buffer JSON AST)
 *   - tymp_wasm_list_instruments   (instrument catalog JSON)
 *   - tymp_wasm_export_musicxml    (MusicXML 4.0 + optional expanded .tymp)
 *   - tymp_wasm_export_svp         (Decision D5 pure C99 SV2 v196 .svp)
 *   - tymp_wasm_import_musicxml    (MusicXML -> .tymp w/ mid-score |7/8)
 *   - tymp_wasm_run_tool           (add-group / remeter / add-accomp / add-harmony)
 *   - tymp_wasm_new_score          (newfileMaker template generator)
 *   - tymp_wasm_last_error         (structured error string on NULL return)
 *   - tymp_wasm_free               (frees returned heap buffer)
 * ==========================================================================*/
#include "tympImpl.h"
#include "tymp2svp.h"
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#define TYMP_EXPORT EMSCRIPTEN_KEEPALIVE
#else
#define TYMP_EXPORT
#endif

static char g_wasm_err[512] = {0};

static void set_err(const char *msg) {
    if (!msg) { g_wasm_err[0] = '\0'; return; }
    snprintf(g_wasm_err, sizeof(g_wasm_err), "%s", msg);
}

static char *read_file_all(const char *path, int *out_len) {
    FILE *fp = fopen(path, "rb");
    if (!fp) return NULL;
    if (fseek(fp, 0, SEEK_END) != 0) { fclose(fp); return NULL; }
    long sz = ftell(fp);
    if (sz < 0) { fclose(fp); return NULL; }
    if (fseek(fp, 0, SEEK_SET) != 0) { fclose(fp); return NULL; }
    char *buf = (char *)malloc((size_t)sz + 1);
    if (!buf) { fclose(fp); return NULL; }
    size_t got = (sz > 0) ? fread(buf, 1, (size_t)sz, fp) : 0;
    fclose(fp);
    buf[got] = '\0';
    if (out_len) *out_len = (int)got;
    return buf;
}

static int write_file_all(const char *path, const char *data, int len) {
    FILE *fp = fopen(path, "wb");
    if (!fp) return -1;
    if (len > 0 && data) {
        size_t w = fwrite(data, 1, (size_t)len, fp);
        if ((int)w != len) { fclose(fp); return -1; }
    }
    fclose(fp);
    return 0;
}

/* Tiny JSON field extractors (avoids any external JSON parser dependency in C99). */
static const char *find_json_key(const char *json, const char *key) {
    if (!json || !key) return NULL;
    char pat[96];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(json, pat);
    if (!p) return NULL;
    p += strlen(pat);
    while (*p && isspace((unsigned char)*p)) p++;
    if (*p != ':') return NULL;
    p++;
    while (*p && isspace((unsigned char)*p)) p++;
    return p;
}

static int json_get_int(const char *json, const char *key, int defval) {
    const char *p = find_json_key(json, key);
    if (!p) return defval;
    if (*p == '-' || isdigit((unsigned char)*p)) return atoi(p);
    return defval;
}

static uint64_t json_get_u64(const char *json, const char *key, uint64_t defval) {
    const char *p = find_json_key(json, key);
    if (!p) return defval;
    if (isdigit((unsigned char)*p)) return strtoull(p, NULL, 10);
    return defval;
}

static int json_get_bool(const char *json, const char *key, int defval) {
    const char *p = find_json_key(json, key);
    if (!p) return defval;
    if (!strncmp(p, "true", 4)) return 1;
    if (!strncmp(p, "false", 5)) return 0;
    if (isdigit((unsigned char)*p)) return atoi(p) != 0;
    return defval;
}

static int json_get_str(const char *json, const char *key, char *out, size_t out_sz) {
    if (!out || out_sz == 0) return 0;
    out[0] = '\0';
    const char *p = find_json_key(json, key);
    if (!p || *p != '"') return 0;
    p++;
    size_t k = 0;
    while (*p && *p != '"' && k + 1 < out_sz) {
        if (*p == '\\' && p[1]) {
            p++;
            switch (*p) {
                case 'n': out[k++] = '\n'; break;
                case 'r': out[k++] = '\r'; break;
                case 't': out[k++] = '\t'; break;
                default:  out[k++] = *p;   break;
            }
            p++;
        } else {
            out[k++] = *p++;
        }
    }
    out[k] = '\0';
    return 1;
}

static int json_get_int_array(const char *json, const char *key, int *out, int max_n) {
    const char *p = find_json_key(json, key);
    if (!p || *p != '[') return 0;
    p++;
    int n = 0;
    while (*p && *p != ']' && n < max_n) {
        if (*p == '-' || isdigit((unsigned char)*p)) {
            out[n++] = atoi(p);
            if (*p == '-') p++;
            while (isdigit((unsigned char)*p)) p++;
        } else {
            p++;
        }
    }
    return n;
}

static int json_parse_str_array(const char *json, char **out, int max_n) {
    if (!json) return 0;
    const char *p = strchr(json, '[');
    if (!p) return 0;
    p++;
    int n = 0;
    while (*p && *p != ']' && n < max_n) {
        while (*p && *p != '"' && *p != ']') p++;
        if (*p != '"') break;
        p++;
        char buf[512];
        size_t k = 0;
        while (*p && *p != '"' && k + 1 < sizeof(buf)) {
            if (*p == '\\' && p[1]) {
                p++;
                buf[k++] = *p++;
            } else {
                buf[k++] = *p++;
            }
        }
        buf[k] = '\0';
        if (*p == '"') p++;
        char *copy = (char *)malloc(k + 1);
        if (!copy) break;
        memcpy(copy, buf, k + 1);
        out[n++] = copy;
    }
    return n;
}

static int wasm_ast_hook(const TympParsedView *view, void *ud) {
    return tymp_emit_json_ast_stream(view, (FILE *)ud);
}

typedef struct {
    const SvpExportOpts *opts;
    FILE                *out;
} WasmSvpCtx;

static int wasm_svp_hook(const TympParsedView *view, void *ud) {
    WasmSvpCtx *sc = (WasmSvpCtx *)ud;
    return tymp_export_svp_view(view, sc->opts, sc->out);
}

TYMP_EXPORT const char *tymp_wasm_last_error(void) {
    return g_wasm_err;
}

TYMP_EXPORT void tymp_wasm_free(void *ptr) {
    free(ptr);
}

TYMP_EXPORT char *tymp_wasm_parse_ast(const char *text, int len, int nolyrics, int *out_len) {
    if (out_len) *out_len = 0;
    set_err(NULL);
    tymp_reset_parser_globals();
    if (!text) { text = ""; len = 0; }
    if (len < 0) len = (int)strlen(text);

    const char *tmp_out = "/tmp/tymp_ast.json";
    FILE *fp = fopen(tmp_out, "wb");
    if (!fp) { set_err("failed to open MEMFS /tmp/tymp_ast.json"); return NULL; }
    int rc = tymp_parse_with_hook(NULL, text, (size_t)len, nolyrics ? 1 : 0, wasm_ast_hook, fp);
    fclose(fp);
    if (rc != 0) {
        remove(tmp_out);
        set_err("tymp_parse_with_hook failed");
        return NULL;
    }
    char *res = read_file_all(tmp_out, out_len);
    remove(tmp_out);
    if (!res) set_err("failed to read AST output buffer");
    return res;
}

TYMP_EXPORT char *tymp_wasm_list_instruments(int *out_len) {
    if (out_len) *out_len = 0;
    set_err(NULL);
    const char *tmp_out = "/tmp/tymp_insts.json";
    FILE *fp = fopen(tmp_out, "wb");
    if (!fp) { set_err("failed to open MEMFS /tmp/tymp_insts.json"); return NULL; }
    tymp_emit_instruments_json(fp);
    fclose(fp);
    char *res = read_file_all(tmp_out, out_len);
    remove(tmp_out);
    if (!res) set_err("failed to read instruments output");
    return res;
}

TYMP_EXPORT char *tymp_wasm_export_musicxml(const char *text, int len, int nolyrics, int dump_expanded, int work_idx, int *out_len) {
    if (out_len) *out_len = 0;
    set_err(NULL);
    tymp_reset_parser_globals();
    tymp_set_nodump(dump_expanded ? 0 : 1);
    if (!text || len < 0) { set_err("invalid input text"); return NULL; }

    const char *in_p = "/tmp/tymp_exp_in.tymp";
    const char *out_p = "/tmp/tymp_exp_out.musicxml";
    if (write_file_all(in_p, text, len) != 0) {
        set_err("failed to stage input .tymp in MEMFS");
        return NULL;
    }
    int rc = tymp2musicxml(in_p, out_p, nolyrics ? 1 : 0);
    remove(in_p);
    if (rc != 0) {
        remove(out_p);
        set_err("tymp2musicxml conversion failed");
        return NULL;
    }

    char target[128];
    if (dump_expanded) {
        snprintf(target, sizeof(target), "/tmp/opt/tymp_exp_in.expanded.tymp");
    } else if (work_idx > 0) {
        snprintf(target, sizeof(target), "/tmp/tymp_exp_out-%d.musicxml", work_idx + 1);
    } else {
        snprintf(target, sizeof(target), "%s", out_p);
    }
    char *res = read_file_all(target, out_len);
    if (!res && work_idx > 0) {
        res = read_file_all(out_p, out_len);
    }
    /* Clean up primary and any multi-work side files */
    remove(out_p);
    remove("/tmp/opt/tymp_exp_in.expanded.tymp");
    for (int w = 2; w <= 32; w++) {
        char wp[128];
        snprintf(wp, sizeof(wp), "/tmp/tymp_exp_out-%d.musicxml", w);
        if (remove(wp) != 0 && w > work_idx + 2) break;
    }
    if (!res) set_err("exported MusicXML file missing or empty");
    return res;
}

TYMP_EXPORT char *tymp_wasm_export_svp(const char *text, int len, const char *opts_json, int *out_len) {
    if (out_len) *out_len = 0;
    set_err(NULL);
    tymp_reset_parser_globals();
    if (!text) { text = ""; len = 0; }
    if (len < 0) len = (int)strlen(text);

    SvpExportOpts opts;
    memset(&opts, 0, sizeof(opts));
    opts.vocals_only = 1;
    opts.language = "mandarin";

    char lang_buf[32] = "mandarin";
    char orphan_buf[64] = {0};
    char empty_buf[64] = {0};
    int tids[128];
    int ntids = 0;

    if (opts_json && opts_json[0]) {
        opts.work_idx = json_get_int(opts_json, "workIdx", 0);
        opts.vocals_only = json_get_bool(opts_json, "vocalsOnly", 1);
        opts.auto_expr = json_get_bool(opts_json, "autoExpr", 0);
        opts.chord_pick_bottom = json_get_bool(opts_json, "chordPickBottom", 0);
        opts.emit_payload_only = json_get_bool(opts_json, "emitPayloadOnly", 0);
        opts.uuid_seed = json_get_u64(opts_json, "uuidSeed", 0);
        if (json_get_str(opts_json, "language", lang_buf, sizeof(lang_buf)) && lang_buf[0]) {
            opts.language = lang_buf;
        }
        if (json_get_str(opts_json, "orphanLyric", orphan_buf, sizeof(orphan_buf)) && orphan_buf[0]) {
            opts.orphan_lyric = orphan_buf;
        }
        if (json_get_str(opts_json, "emptyLyric", empty_buf, sizeof(empty_buf)) && empty_buf[0]) {
            opts.empty_lyric = empty_buf;
        }
        ntids = json_get_int_array(opts_json, "trackIndices", tids, 128);
        if (ntids > 0) {
            opts.track_indices = tids;
            opts.n_track_indices = ntids;
        }
    }

    const char *tmp_out = "/tmp/tymp_out.svp";
    FILE *fp = fopen(tmp_out, "wb");
    if (!fp) { set_err("failed to open MEMFS /tmp/tymp_out.svp"); return NULL; }
    WasmSvpCtx sc;
    sc.opts = &opts;
    sc.out = fp;
    int rc = tymp_parse_with_hook(NULL, text, (size_t)len, 0, wasm_svp_hook, &sc);
    fclose(fp);
    if (rc != 0) {
        remove(tmp_out);
        set_err("tymp_export_svp_view failed");
        return NULL;
    }
    char *res = read_file_all(tmp_out, out_len);
    remove(tmp_out);
    if (!res) set_err("failed to read .svp output buffer");
    return res;
}

TYMP_EXPORT char *tymp_wasm_import_musicxml(const char *xml, int len, const char *parts, int *out_len) {
    if (out_len) *out_len = 0;
    set_err(NULL);
    tymp_reset_parser_globals();
    if (!xml || len <= 0) { set_err("empty MusicXML input"); return NULL; }

    const char *in_p = "/tmp/tymp_imp.musicxml";
    const char *out_p = "/tmp/tymp_imp.tymp";
    if (write_file_all(in_p, xml, len) != 0) {
        set_err("failed to stage MusicXML in MEMFS");
        return NULL;
    }
    int rc = tymp_musicxml_to_tymp_file(in_p, out_p, (parts && parts[0]) ? parts : NULL, 0);
    remove(in_p);
    if (rc != 0) {
        remove(out_p);
        set_err("musicxml2tymp failed (invalid XML or no convertible parts)");
        return NULL;
    }
    char *res = read_file_all(out_p, out_len);
    remove(out_p);
    if (!res) set_err("failed to read imported .tymp output");
    return res;
}

TYMP_EXPORT char *tymp_wasm_run_tool(const char *text, int len, const char *subcmd, const char *args_json, int *out_len) {
    if (out_len) *out_len = 0;
    set_err(NULL);
    if (!text || !subcmd || !subcmd[0]) { set_err("missing tool subcmd or content"); return NULL; }
    if (len < 0) len = (int)strlen(text);

    const char *in_p = "/tmp/tymp_tool_in.tymp";
    const char *out_p = "/tmp/tymp_tool_out.tymp";
    if (write_file_all(in_p, text, len) != 0) {
        set_err("failed to stage input file for tympTools");
        return NULL;
    }

    char *extra[48];
    int nextra = json_parse_str_array(args_json, extra, 48);
    char *argv[64];
    int argc = 0;
    argv[argc++] = (char *)"tympTools";
    argv[argc++] = (char *)subcmd;
    argv[argc++] = (char *)in_p;
    for (int i = 0; i < nextra && argc < 60; i++) argv[argc++] = extra[i];
    argv[argc++] = (char *)"-o";
    argv[argc++] = (char *)out_p;
    argv[argc] = NULL;

    int rc = tymp_tool_run(argc, argv);
    for (int i = 0; i < nextra; i++) free(extra[i]);
    remove(in_p);
    if (rc != 0) {
        remove(out_p);
        set_err("tympTools subcommand failed");
        return NULL;
    }
    char *res = read_file_all(out_p, out_len);
    remove(out_p);
    if (!res) set_err("failed to read tympTools output");
    return res;
}

TYMP_EXPORT char *tymp_wasm_new_score(const char *title, const char *author, const char *keyroot,
                                      int num, int den, double speed,
                                      int numofHarm, int numofAcco, int numofLines, int accuracy,
                                      int *out_len) {
    if (out_len) *out_len = 0;
    set_err(NULL);
    const char *out_p = "/tmp/tymp_new.tymp";
    int rc = tymp_newfile_generate(out_p, title, author, keyroot, num, den, speed, numofHarm, numofAcco, numofLines, accuracy);
    if (rc != 0) {
        remove(out_p);
        set_err("newfileMaker generation failed");
        return NULL;
    }
    char *res = read_file_all(out_p, out_len);
    remove(out_p);
    if (!res) set_err("failed to read generated .tymp template");
    return res;
}
