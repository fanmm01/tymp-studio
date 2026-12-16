/* ============================================================================
 * tymp2svp.c —— 纯 ISO C99 Synthesizer V Studio 2 (.svp v196) 导出核心引擎
 *
 * 七阶段确定性管线:
 *   Stage 1: 声部筛选、按 (col, seq) 稳定排序与同刻和弦单音抽取
 *   Stage 2: 溢出安全 64 位精确 blicks 换算 (含差分组累计边界) 与 <Tie> 合并
 *   Stage 3: 单音轨零重叠守卫 (Zero-Overlap Guard)
 *   Stage 4: UTF-8 中/英文标点剥离与休止后孤立 "-" -> "啊" 保护
 *   Stage 5: TimeAxis (meter/tempo + 1拍 rit./accel. 插值 / 可选 --ref-mid)
 *   Stage 6: 可选 --auto-expr 9 轨 cubic 参数曲线 (breathiness >= 0 护栏)
 *   Stage 7: 流式 UTF-8 JSON 写出 (version: 196, 无尾随 NUL) 或 Bridge 精简载荷
 * ==========================================================================*/
#include "tymp2svp.h"
#include <ctype.h>
#include <inttypes.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

/* ------------------------ 精确整数运算与 UUID ------------------------ */

static uint64_t u64_gcd(uint64_t a, uint64_t b) {
    while (b != 0) {
        uint64_t t = a % b;
        a = b;
        b = t;
    }
    return a ? a : 1;
}

int64_t svp_mul_div_i64(int64_t num, int64_t mul, int64_t den) {
    if (den == 0 || num == 0 || mul == 0) return 0;
    int neg = 0;
    uint64_t un = (num < 0) ? (neg ^= 1, (uint64_t)(-(num + 1)) + 1ULL) : (uint64_t)num;
    uint64_t um = (mul < 0) ? (neg ^= 1, (uint64_t)(-(mul + 1)) + 1ULL) : (uint64_t)mul;
    uint64_t ud = (den < 0) ? (neg ^= 1, (uint64_t)(-(den + 1)) + 1ULL) : (uint64_t)den;

    uint64_t g1 = u64_gcd(um, ud);
    um /= g1; ud /= g1;
    uint64_t g2 = u64_gcd(un, ud);
    un /= g2; ud /= g2;

    uint64_t q_n = un / ud, r_n = un % ud;
    uint64_t q_m = um / ud, r_m = um % ud;
    /* (q_n*ud + r_n) * (q_m*ud + r_m) / ud */
    uint64_t res = q_n * q_m * ud + q_n * r_m + q_m * r_n + (r_n * r_m) / ud;
    return neg ? -(int64_t)res : (int64_t)res;
}

typedef struct { uint64_t state; } SvpRng;

static uint64_t rng_next(SvpRng *r) {
    uint64_t x = r->state;
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    r->state = x;
    return x * 2685821657736338717ULL;
}

static void rng_uuid(SvpRng *r, char out[37]) {
    uint8_t b[16];
    uint64_t a = rng_next(r), c = rng_next(r);
    for (int i = 0; i < 8; i++) {
        b[i]     = (uint8_t)((a >> (i * 8)) & 0xFFU);
        b[i + 8] = (uint8_t)((c >> (i * 8)) & 0xFFU);
    }
    b[6] = (uint8_t)((b[6] & 0x0FU) | 0x40U); /* UUID v4 */
    b[8] = (uint8_t)((b[8] & 0x3FU) | 0x80U); /* RFC 4122 */
    snprintf(out, 37,
             "%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x",
             b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
             b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]);
}

/* ------------------------ UTF-8 歌词标点清洗 ------------------------ */

static int is_strip_punct_cp(unsigned cp) {
    /* 保留 SV2 合法续音 '-' (0x2D) 与音节衔接 '+' (0x2B) 与撇号 '\'' */
    if (cp < 0x80) {
        return cp == ',' || cp == '.' || cp == '!' || cp == '?' ||
               cp == ';' || cp == ':' || cp == '"' || cp == '(' ||
               cp == ')' || cp == '[' || cp == ']' || cp == '{' ||
               cp == '}' || cp == '/' || cp == '\\' || cp == '~';
    }
    switch (cp) {
        case 0x3001: /* 、 */
        case 0x3002: /* 。 */
        case 0x300A: /* 《 */
        case 0x300B: /* 》 */
        case 0x3008: /* 〈 */
        case 0x3009: /* 〉 */
        case 0x300C: /* 「 */
        case 0x300D: /* 」 */
        case 0x300E: /* 『 */
        case 0x300F: /* 』 */
        case 0x3010: /* 【 */
        case 0x3011: /* 】 */
        case 0x3014: /* 〔 */
        case 0x3015: /* 〕 */
        case 0x3000: /* 全角空格 */
        case 0x00A0: /* NBSP */
        case 0x2013: /* – */
        case 0x2014: /* — */
        case 0x2015: /* ― */
        case 0x2018: /* ‘ */
        case 0x2019: /* ’ */
        case 0x201C: /* “ */
        case 0x201D: /* ” */
        case 0x2022: /* • */
        case 0x2026: /* … */
        case 0x22EF: /* ⋯ */
        case 0x203B: /* ※ */
        case 0x00B7: /* · */
        case 0x3016: /* 〖 */
        case 0x3017: /* 〗 */
        case 0x301C: /* 〜 */
        case 0x30FB: /* ・ */
        case 0xFF01: /* ！ */
        case 0xFF02: /* ＂ */
        case 0xFF07: /* ＇ */
        case 0xFF08: /* （ */
        case 0xFF09: /* ） */
        case 0xFF0C: /* ， */
        case 0xFF0D: /* － */
        case 0xFF0E: /* ． */
        case 0xFF0F: /* ／ */
        case 0xFF1A: /* ： */
        case 0xFF1B: /* ； */
        case 0xFF1F: /* ？ */
        case 0xFF3B: /* ［ */
        case 0xFF3D: /* ］ */
        case 0xFF5B: /* ｛ */
        case 0xFF5D: /* ｝ */
        case 0xFF5E: /* ～ */
            return 1;
        default:
            return 0;
    }
}

void svp_clean_lyric_utf8(const char *src, char *dst, size_t dst_sz) {
    if (!dst || dst_sz == 0) return;
    dst[0] = '\0';
    if (!src) return;
    /* 独立全角连字符 － 统一视为延音符 "-"（与 C99 / TS 分词对齐） */
    if ((unsigned char)src[0] == 0xEF && (unsigned char)src[1] == 0xBC &&
        (unsigned char)src[2] == 0x8D && src[3] == '\0') {
        if (dst_sz >= 2) { dst[0] = '-'; dst[1] = '\0'; }
        return;
    }
    size_t slen = strlen(src), i = 0, o = 0;
    while (i < slen && o + 4 < dst_sz) {
        int ul = utf8_len_of(src + i);
        if (i + (size_t)ul > slen) ul = 1;
        unsigned cp = (ul == 1) ? (unsigned char)src[i]
                                : decode_utf8((const unsigned char *)(src + i), ul);
        if (cp == ' ' || cp == '\t' || cp == '\r' || cp == '\n' || is_strip_punct_cp(cp)) {
            i += (size_t)ul;
            continue;
        }
        memcpy(dst + o, src + i, (size_t)ul);
        o += (size_t)ul;
        i += (size_t)ul;
    }
    dst[o] = '\0';
}

/* ------------------------ 纯 C SMF Meta 0x51 读取器 ------------------------ */

static uint32_t read_be32(const uint8_t *p) {
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) |
           ((uint32_t)p[2] << 8)  | (uint32_t)p[3];
}

static uint16_t read_be16(const uint8_t *p) {
    return (uint16_t)(((uint16_t)p[0] << 8) | (uint16_t)p[1]);
}

static int read_vlq(const uint8_t *buf, size_t end, size_t *pos, uint32_t *out) {
    uint32_t v = 0;
    for (int k = 0; k < 4; k++) {
        if (*pos >= end) return 0;
        uint8_t b = buf[(*pos)++];
        v = (v << 7) | (uint32_t)(b & 0x7FU);
        if (!(b & 0x80U)) { *out = v; return 1; }
    }
    return 0;
}

static int cmp_tempo(const void *a, const void *b) {
    const SvpTempo *ta = (const SvpTempo *)a;
    const SvpTempo *tb = (const SvpTempo *)b;
    if (ta->position < tb->position) return -1;
    if (ta->position > tb->position) return 1;
    return 0;
}

typedef struct {
    SvpTempo t;
    int      seq;
} SvpTempoRanked;

static int cmp_tempo_ranked(const void *a, const void *b) {
    const SvpTempoRanked *ta = (const SvpTempoRanked *)a;
    const SvpTempoRanked *tb = (const SvpTempoRanked *)b;
    if (ta->t.position < tb->t.position) return -1;
    if (ta->t.position > tb->t.position) return 1;
    return ta->seq - tb->seq;
}

typedef struct {
    int64_t pos;
    int     is_seg; /* 1=TimeSeg tempo point, 0=DirEv */
    double  seg_bpm;
    DirEv   ev;
    int     seq;
} SvpTempoEvent;

static int cmp_tempo_event(const void *a, const void *b) {
    const SvpTempoEvent *ea = (const SvpTempoEvent *)a;
    const SvpTempoEvent *eb = (const SvpTempoEvent *)b;
    if (ea->pos < eb->pos) return -1;
    if (ea->pos > eb->pos) return 1;
    if (ea->is_seg != eb->is_seg) return eb->is_seg - ea->is_seg; /* TimeSeg before DirEv at same pos */
    return ea->seq - eb->seq;
}

static double svp_safe_bpm(double bpm) {
    if (!isfinite(bpm) || !(bpm > 0.0)) return 120.0;
    if (bpm < 1.0) return 1.0;
    if (bpm > 10000.0) return 10000.0;
    return bpm;
}

int svp_load_midi_tempo_map(const char *mid_path, SvpTempo **out_tempos, int *out_n) {
    if (!mid_path || !out_tempos || !out_n) return -1;
    *out_tempos = NULL; *out_n = 0;
    FILE *fp = fopen(mid_path, "rb");
    if (!fp) return -1;
    fseek(fp, 0, SEEK_END);
    long fsz = ftell(fp);
    fseek(fp, 0, SEEK_SET);
    if (fsz < 14 || fsz > 64L * 1024L * 1024L) { fclose(fp); return -1; }
    uint8_t *buf = (uint8_t *)malloc((size_t)fsz);
    if (!buf) { fclose(fp); return -1; }
    size_t nr = fread(buf, 1, (size_t)fsz, fp);
    fclose(fp);
    if (nr < 14 || memcmp(buf, "MThd", 4) != 0) { free(buf); return -1; }
    uint32_t hlen = read_be32(buf + 4);
    if (8 + hlen > nr || hlen < 6) { free(buf); return -1; }
    uint16_t ntrks = read_be16(buf + 10);
    uint16_t div   = read_be16(buf + 12);
    if (div == 0 || (div & 0x8000U)) { free(buf); return -1; } /* 不支持 SMPTE */

    SvpTempo *arr = NULL; int n = 0, cap = 0;
    size_t pos = 8 + hlen;
    for (uint16_t t = 0; t < ntrks && pos + 8 <= nr; t++) {
        uint32_t tlen = read_be32(buf + pos + 4);
        int is_mtrk = (memcmp(buf + pos, "MTrk", 4) == 0);
        size_t tstart = pos + 8;
        size_t tend = tstart + tlen;
        if (tend > nr) tend = nr;
        pos = tend;
        if (!is_mtrk) continue;

        size_t p = tstart;
        int64_t tick = 0;
        uint8_t running = 0;
        while (p < tend) {
            uint32_t delta = 0;
            if (!read_vlq(buf, tend, &p, &delta)) break;
            tick += (int64_t)delta;
            if (p >= tend) break;
            uint8_t st = buf[p];
            if (st < 0x80U) {
                st = running;
            } else {
                p++;
                if (st < 0xF0U) running = st;
            }
            if (st == 0xFFU) {
                if (p >= tend) break;
                uint8_t mtype = buf[p++];
                uint32_t mlen = 0;
                if (!read_vlq(buf, tend, &p, &mlen)) break;
                if (p + mlen > tend) break;
                if (mtype == 0x51U && mlen == 3) {
                    uint32_t uspq = ((uint32_t)buf[p] << 16) |
                                    ((uint32_t)buf[p + 1] << 8) | (uint32_t)buf[p + 2];
                    if (uspq > 0) {
                        if (n >= cap) {
                            cap = cap ? cap * 2 : 32;
                            arr = (SvpTempo *)realloc(arr, (size_t)cap * sizeof(SvpTempo));
                        }
                        arr[n].position = svp_mul_div_i64(tick, SV_QUARTER_BLICKS, (int64_t)div);
                        arr[n].bpm = 60000000.0 / (double)uspq;
                        n++;
                    }
                }
                p += mlen;
            } else if (st == 0xF0U || st == 0xF7U) {
                uint32_t slen = 0;
                if (!read_vlq(buf, tend, &p, &slen)) break;
                p += slen;
            } else {
                uint8_t hi = (uint8_t)(st & 0xF0U);
                int skip = (hi == 0xC0U || hi == 0xD0U) ? 1 : 2;
                p += (size_t)skip;
            }
        }
    }
    free(buf);
    if (n == 0) { free(arr); return -1; }
    qsort(arr, (size_t)n, sizeof(SvpTempo), cmp_tempo);
    /* 同位置去重(保留后者) */
    int w = 0;
    for (int i = 0; i < n; i++) {
        if (w > 0 && arr[w - 1].position == arr[i].position) arr[w - 1] = arr[i];
        else arr[w++] = arr[i];
    }
    if (arr[0].position > 0) {
        arr = (SvpTempo *)realloc(arr, (size_t)(w + 1) * sizeof(SvpTempo));
        memmove(arr + 1, arr, (size_t)w * sizeof(SvpTempo));
        arr[0].position = 0;
        arr[0].bpm = arr[1].bpm;
        w++;
    }
    *out_tempos = arr;
    *out_n = w;
    return 0;
}

/* ------------------------ 自动化曲线操作 ------------------------ */

static void curve_add(SvpCurve *c, int64_t blick, double val) {
    if (blick < 0) blick = 0;
    if (c->n >= c->cap) {
        c->cap = c->cap ? c->cap * 2 : 64;
        c->pts = (SvpPoint *)realloc(c->pts, (size_t)c->cap * sizeof(SvpPoint));
    }
    c->pts[c->n].blick = blick;
    c->pts[c->n].value = val;
    c->n++;
}

static void curve_strip_range(SvpCurve *c, int64_t lo, int64_t hi) {
    int w = 0;
    for (int i = 0; i < c->n; i++) {
        if (c->pts[i].blick >= lo && c->pts[i].blick <= hi) continue;
        c->pts[w++] = c->pts[i];
    }
    c->n = w;
}

static int cmp_pt(const void *a, const void *b) {
    const SvpPoint *pa = (const SvpPoint *)a;
    const SvpPoint *pb = (const SvpPoint *)b;
    if (pa->blick < pb->blick) return -1;
    if (pa->blick > pb->blick) return 1;
    return 0;
}

static void curve_finalize(SvpCurve *c, int non_negative) {
    if (c->n <= 0) return;
    qsort(c->pts, (size_t)c->n, sizeof(SvpPoint), cmp_pt);
    int w = 0;
    for (int i = 0; i < c->n; i++) {
        double v = c->pts[i].value;
        if (non_negative && v < 0.0) v = 0.0; /* 严禁负 breathiness 窒息中文送气辅音 */
        if (w > 0 && c->pts[w - 1].blick == c->pts[i].blick) {
            c->pts[w - 1].value = v;
        } else {
            c->pts[w].blick = c->pts[i].blick;
            c->pts[w].value = v;
            w++;
        }
    }
    c->n = w;
}

static double curve_sample(const SvpCurve *c, int64_t blick, double def_val) {
    if (c->n == 0) return def_val;
    if (blick <= c->pts[0].blick) return c->pts[0].value;
    if (blick >= c->pts[c->n - 1].blick) return c->pts[c->n - 1].value;
    for (int i = 1; i < c->n; i++) {
        if (c->pts[i].blick >= blick) {
            int64_t d = c->pts[i].blick - c->pts[i - 1].blick;
            if (d <= 0) return c->pts[i].value;
            double t = (double)(blick - c->pts[i - 1].blick) / (double)d;
            return c->pts[i - 1].value + t * (c->pts[i].value - c->pts[i - 1].value);
        }
    }
    return def_val;
}

/* ------------------------ Stage 1-4: 声部转 SvpNote[] ------------------------ */

typedef struct {
    const Note *nt;
    int         orig_idx;
} NoteRef;

static int cmp_noteref(const void *a, const void *b) {
    const NoteRef *ra = (const NoteRef *)a;
    const NoteRef *rb = (const NoteRef *)b;
    if (ra->nt->col != rb->nt->col) return ra->nt->col - rb->nt->col;
    if (ra->nt->grp_id != 0 && ra->nt->grp_id == rb->nt->grp_id)
        return ra->nt->grp_ord - rb->nt->grp_ord;
    if (ra->nt->seq != rb->nt->seq) return ra->nt->seq - rb->nt->seq;
    return ra->orig_idx - rb->orig_idx;
}

static int step_to_midi(char step, int alter, int oct) {
    static const int semis[7] = { 0, 2, 4, 5, 7, 9, 11 };
    int si = step_to_index(step ? step : 'C');
    int m = (oct + 1) * 12 + semis[si] + alter;
    if (m < 0) m = 0;
    if (m > 127) m = 127;
    return m;
}

static int build_voice_notes(const Voice *v, const SvpExportOpts *opts, SvpRng *rng,
                             SvpNote **out_notes, int *out_n) {
    *out_notes = NULL; *out_n = 0;
    if (!v || v->n <= 0) return 0;

    NoteRef *refs = (NoteRef *)malloc((size_t)v->n * sizeof(NoteRef));
    if (!refs) return -1;
    for (int i = 0; i < v->n; i++) { refs[i].nt = &v->notes[i]; refs[i].orig_idx = i; }
    qsort(refs, (size_t)v->n, sizeof(NoteRef), cmp_noteref);

    int arr_cap = v->n * 2 + 16;
    SvpNote *arr = (SvpNote *)malloc((size_t)arr_cap * sizeof(SvpNote));
    const Note **gsrc_arr = (const Note **)calloc((size_t)arr_cap, sizeof(const Note *));
    if (!arr || !gsrc_arr) { free(arr); free(gsrc_arr); free(refs); return -1; }
    int nn = 0;

    int cur_gid = 0;
    int64_t grp_base_blick = 0;
    int64_t grp_acc_num = 0;
    int64_t grp_den = 1;
    int64_t grp_prev_end = 0;

    int i = 0;
    while (i < v->n) {
        const Note *nt = refs[i].nt;

        /* 收集同列同序的柱式和弦音，单音声部按 top/bottom 取其一 */
        int j = i + 1;
        const Note *pick = nt;
        int pick_midi = nt->is_rest ? -1 : step_to_midi(nt->step, nt->alter, nt->octave);
        while (j < v->n && refs[j].nt->is_chord && refs[j].nt->col == nt->col) {
            const Note *cn = refs[j].nt;
            if (!cn->is_rest) {
                int cm = step_to_midi(cn->step, cn->alter, cn->octave);
                if (pick_midi < 0 ||
                    (opts->chord_pick_bottom ? (cm < pick_midi) : (cm > pick_midi))) {
                    pick = cn;
                    pick_midi = cm;
                }
            }
            j++;
        }

        /* 精确 blicks 计算 (对同 grp_id 连音/细分差分组执行累计边界差分) */
        int64_t onset = 0, dur = 0;
        int dnum = nt->dur_num > 0 ? nt->dur_num : (nt->dur_tick > 0 ? nt->dur_tick : nt->dur * 15);
        int dden = nt->dur_den > 0 ? nt->dur_den : 1;
        if (nt->grp_id > 0 && dden > 0) {
            if (nt->grp_id != cur_gid) {
                cur_gid = nt->grp_id;
                grp_base_blick = (int64_t)nt->col * SV_COL16_BLICKS;
                grp_acc_num = 0;
                grp_den = dden;
                grp_prev_end = grp_base_blick;
            }
            if (dden == grp_den) {
                grp_acc_num += dnum;
                int64_t new_end = grp_base_blick + svp_mul_div_i64(grp_acc_num, SV_TICK60_BLICKS, grp_den);
                onset = grp_prev_end;
                dur = new_end - grp_prev_end;
                grp_prev_end = new_end;
            } else {
                grp_base_blick = grp_prev_end;
                grp_den = dden;
                grp_acc_num = dnum;
                int64_t new_end = grp_base_blick + svp_mul_div_i64(grp_acc_num, SV_TICK60_BLICKS, grp_den);
                onset = grp_prev_end;
                dur = new_end - grp_prev_end;
                grp_prev_end = new_end;
            }
        } else {
            cur_gid = 0;
            onset = (int64_t)nt->col * SV_COL16_BLICKS;
            if (nt->dur_num > 0 && nt->dur_den > 0)
                dur = svp_mul_div_i64(nt->dur_num, SV_TICK60_BLICKS, nt->dur_den);
            else if (nt->dur_tick > 0)
                dur = (int64_t)nt->dur_tick * SV_TICK60_BLICKS;
            else
                dur = (int64_t)(nt->dur > 0 ? nt->dur : 1) * SV_COL16_BLICKS;
        }

        if (!pick->is_rest && pick_midi >= 0 && dur > 0) {
            SvpNote sn;
            memset(&sn, 0, sizeof(sn));
            sn.onset = onset;
            sn.duration = dur;
            sn.pitch = pick_midi;
            sn.tie_start = nt->tie_start || pick->tie_start;
            sn.tie_stop  = nt->tie_stop  || pick->tie_stop;
            sn.seq = nt->seq;
            sn.src_col = nt->col;

            const char *raw_lyr = nt->lyric ? nt->lyric : pick->lyric;
            const char *raw_ruby = nt->lyric_ruby ? nt->lyric_ruby : pick->lyric_ruby;
            if (nt->tie_lyric || pick->tie_lyric) {
                strcpy(sn.lyrics, "-");
                sn.is_extend = 1;
            } else if (raw_lyr && raw_lyr[0]) {
                svp_clean_lyric_utf8(raw_lyr, sn.lyrics, sizeof(sn.lyrics));
                if (!strcmp(sn.lyrics, "-")) sn.is_extend = 1;
            }
            if (raw_ruby && raw_ruby[0]) {
                strncpy(sn.ruby, raw_ruby, sizeof(sn.ruby) - 1);
                sn.ruby[sizeof(sn.ruby) - 1] = '\0';
                if (!strncmp(raw_ruby, "p:", 2) && raw_ruby[2]) {
                    strncpy(sn.phonemes, raw_ruby + 2, sizeof(sn.phonemes) - 1);
                    sn.phonemes[sizeof(sn.phonemes) - 1] = '\0';
                }
            }

            /* 记录关联倚音源，待 Stage 2b <Tie> 合并完成后再展开(避免后倚音落于延音中点) */
            const Note *gsrc = (nt->n_graces > 0 && nt->grace_kind != TYMP_GRACE_NONE) ? nt :
                               ((pick->n_graces > 0 && pick->grace_kind != TYMP_GRACE_NONE) ? pick : NULL);
            if (nn + 2 >= arr_cap) {
                arr_cap = (nn + 16) * 2;
                arr = (SvpNote *)realloc(arr, (size_t)arr_cap * sizeof(SvpNote));
                gsrc_arr = (const Note **)realloc(gsrc_arr, (size_t)arr_cap * sizeof(const Note *));
                if (!arr || !gsrc_arr) { free(arr); free(gsrc_arr); free(refs); return -1; }
            }
            gsrc_arr[nn] = gsrc;
            arr[nn++] = sn;
        }
        i = j;
    }
    free(refs);

    /* Stage 2b: 先合并跨小节/同音高 <Tie> 延音 */
    int m = 0;
    for (int k = 0; k < nn; k++) {
        if (m > 0) {
            SvpNote *prev = &arr[m - 1];
            int64_t gap = arr[k].onset - (prev->onset + prev->duration);
            if (prev->pitch == arr[k].pitch && gap >= -1000LL && gap <= 1000LL &&
                (prev->tie_start || arr[k].tie_stop)) {
                prev->duration = (arr[k].onset + arr[k].duration) - prev->onset;
                prev->tie_start = arr[k].tie_start;
                if (gsrc_arr[k] && gsrc_arr[k]->n_graces > 0 &&
                    (gsrc_arr[k]->grace_kind == TYMP_GRACE_AFTER || !gsrc_arr[m - 1])) {
                    gsrc_arr[m - 1] = gsrc_arr[k];
                }
                continue;
            }
        }
        gsrc_arr[m] = gsrc_arr[k];
        arr[m++] = arr[k];
    }

    /* Stage 2c: 在合并后的完整时值上展开前倚音 / 后倚音 */
    int exp_cap = m * 2 + 16;
    SvpNote *exp_arr = (SvpNote *)malloc((size_t)exp_cap * sizeof(SvpNote));
    if (!exp_arr) { free(gsrc_arr); free(arr); return -1; }
    int em = 0;
    for (int k = 0; k < m; k++) {
        SvpNote sn = arr[k];
        const Note *gsrc = gsrc_arr[k];
        int ng = (gsrc && gsrc->n_graces > 0 && gsrc->grace_kind != TYMP_GRACE_NONE) ? gsrc->n_graces : 0;
        if (em + ng + 2 >= exp_cap) {
            exp_cap = (em + ng + 16) * 2;
            exp_arr = (SvpNote *)realloc(exp_arr, (size_t)exp_cap * sizeof(SvpNote));
            if (!exp_arr) { free(gsrc_arr); free(arr); return -1; }
        }
        if (ng > 0 && sn.duration > SV_COL16_BLICKS / 4) {
            int64_t dur = sn.duration;
            int64_t onset = sn.onset;
            int64_t steal = (gsrc->grace_kind == TYMP_GRACE_APPOGGIATURA)
                            ? (dur / 2)
                            : ((SV_COL16_BLICKS / 2) * (int64_t)ng);
            int64_t max_steal = (gsrc->grace_kind == TYMP_GRACE_APPOGGIATURA)
                                ? (dur / 2)
                                : ((dur * 35) / 100);
            if (steal > max_steal) steal = max_steal;
            int64_t each = steal / (int64_t)ng;
            if (each > 0 && dur - each * (int64_t)ng > 0) {
                int64_t total_g = each * (int64_t)ng;
                if (gsrc->grace_kind == TYMP_GRACE_AFTER) {
                    sn.duration = dur - total_g;
                    exp_arr[em++] = sn;
                    int64_t go = sn.onset + sn.duration;
                    for (int gi2 = 0; gi2 < ng; gi2++) {
                        const GraceNote *gn = &gsrc->graces[gi2];
                        SvpNote gs; memset(&gs, 0, sizeof(gs));
                        gs.onset = go;
                        gs.duration = each;
                        gs.pitch = step_to_midi(gn->step ? gn->step : 'C', gn->alter, gn->octave);
                        strcpy(gs.lyrics, "-");
                        gs.is_extend = 1;
                        gs.seq = sn.seq;
                        gs.src_col = sn.src_col;
                        exp_arr[em++] = gs;
                        go += each;
                    }
                    continue;
                } else {
                    int64_t go = onset;
                    for (int gi2 = 0; gi2 < ng; gi2++) {
                        const GraceNote *gn = &gsrc->graces[gi2];
                        SvpNote gs; memset(&gs, 0, sizeof(gs));
                        gs.onset = go;
                        gs.duration = each;
                        gs.pitch = step_to_midi(gn->step ? gn->step : 'C', gn->alter, gn->octave);
                        if (gi2 == 0) {
                            strncpy(gs.lyrics, sn.lyrics, sizeof(gs.lyrics) - 1);
                            strncpy(gs.phonemes, sn.phonemes, sizeof(gs.phonemes) - 1);
                            strncpy(gs.ruby, sn.ruby, sizeof(gs.ruby) - 1);
                            gs.is_extend = sn.is_extend;
                        } else {
                            strcpy(gs.lyrics, "-");
                            gs.is_extend = 1;
                        }
                        gs.seq = sn.seq;
                        gs.src_col = sn.src_col;
                        exp_arr[em++] = gs;
                        go += each;
                    }
                    sn.onset = onset + total_g;
                    sn.duration = dur - total_g;
                    strcpy(sn.lyrics, "-");
                    sn.phonemes[0] = '\0';
                    sn.ruby[0] = '\0';
                    sn.is_extend = 1;
                    exp_arr[em++] = sn;
                    continue;
                }
            }
        }
        exp_arr[em++] = sn;
    }
    free(gsrc_arr);
    free(arr);
    arr = exp_arr;
    m = em;

    /* Stage 3: 单音轨零重叠守卫 */
    int z = 0;
    for (int k = 0; k < m; k++) {
        if (z > 0) {
            SvpNote *prev = &arr[z - 1];
            if (prev->onset + prev->duration > arr[k].onset) {
                int64_t nd = arr[k].onset - prev->onset;
                if (g_verbose)
                    fprintf(stderr, "tymp2svp: 截断重叠音符 col=%d (%" PRId64 " -> %" PRId64 " blicks)\n",
                            prev->src_col, prev->duration, nd);
                if (nd <= 0) {
                    arr[z - 1] = arr[k];
                    continue;
                }
                prev->duration = nd;
            }
        }
        if (arr[k].duration > 0) arr[z++] = arr[k];
    }

    /* Stage 4: 休止后孤立 "-" 替换 + 缺词兜底 + UUID */
    const char *lang = (opts->language && opts->language[0]) ? opts->language : "mandarin";
    int is_en = (!strcmp(lang, "english"));
    const char *orphan = (opts->orphan_lyric && opts->orphan_lyric[0]) ? opts->orphan_lyric : (is_en ? "la" : "\xE5\x95\x8A");
    const char *empty_l = (opts->empty_lyric && opts->empty_lyric[0]) ? opts->empty_lyric : (is_en ? "la" : "\xE5\x95\x8A");

    int64_t prev_end = -1;
    for (int k = 0; k < z; k++) {
        SvpNote *sn = &arr[k];
        if (!strcmp(sn->lyrics, "-")) {
            if (prev_end < 0 || (sn->onset - prev_end) > SV_ORPHAN_REST_BLICKS) {
                strncpy(sn->lyrics, orphan, sizeof(sn->lyrics) - 1);
                sn->lyrics[sizeof(sn->lyrics) - 1] = '\0';
                sn->is_extend = 0;
            }
        } else if (sn->lyrics[0] == '\0') {
            strncpy(sn->lyrics, empty_l, sizeof(sn->lyrics) - 1);
            sn->lyrics[sizeof(sn->lyrics) - 1] = '\0';
            sn->is_extend = 0;
        }
        rng_uuid(rng, sn->uuid);
        prev_end = sn->onset + sn->duration;
    }

    *out_notes = arr;
    *out_n = z;
    return 0;
}

/* ------------------------ Stage 5: TimeAxis ------------------------ */

static void build_time_axis(const TympParsedView *view, const SvpExportOpts *opts,
                            int64_t max_blick,
                            SvpMeter **out_m, int *out_nm,
                            SvpTempo **out_t, int *out_nt) {
    int wk = opts->work_idx;
    SvpMeter *ms = (SvpMeter *)calloc((size_t)(view->nsegs + 2), sizeof(SvpMeter));
    int nm = 0;
    for (int s = 0; s < view->nsegs; s++) {
        const TimeSeg *ts = &view->segs[s];
        if (ts->work != wk) continue;
        int idx = ts->measure_base >= 0 ? ts->measure_base : 0;
        int num = ts->beats > 0 ? ts->beats : 4;
        int den = ts->beat_type > 0 ? ts->beat_type : 4;
        if (nm > 0 && ms[nm - 1].index == idx) {
            ms[nm - 1].numerator = num; ms[nm - 1].denominator = den;
        } else if (nm == 0 || ms[nm - 1].numerator != num || ms[nm - 1].denominator != den) {
            ms[nm].index = idx; ms[nm].numerator = num; ms[nm].denominator = den; nm++;
        }
    }
    if (nm == 0) {
        ms[0].index = 0; ms[0].numerator = 4; ms[0].denominator = 4; nm = 1;
    } else if (ms[0].index > 0) {
        memmove(ms + 1, ms, (size_t)nm * sizeof(SvpMeter));
        ms[0].index = 0; ms[0].numerator = ms[1].numerator; ms[0].denominator = ms[1].denominator;
        nm++;
    }
    *out_m = ms; *out_nm = nm;

    /* 若提供 MuseScore 4 参考 MIDI，直接导入精确 tempo map */
    if (opts->ref_mid_path && opts->ref_mid_path[0]) {
        if (svp_load_midi_tempo_map(opts->ref_mid_path, out_t, out_nt) == 0)
            return;
        if (g_verbose)
            fprintf(stderr, "tymp2svp: 警告 — 无法读取参考 MIDI %s, 回退到 .tymp 速度表\n",
                    opts->ref_mid_path);
    }

    int cap = 64, nt = 0;
    SvpTempoRanked *tr_arr = (SvpTempoRanked *)malloc((size_t)cap * sizeof(SvpTempoRanked));
    int ev_cap = view->nsegs + view->ndirs + 4;
    SvpTempoEvent *evs = (SvpTempoEvent *)malloc((size_t)ev_cap * sizeof(SvpTempoEvent));
    int nevs = 0;
    double base_bpm = 120.0;
    int first_seg = 1;
    for (int s = 0; s < view->nsegs; s++) {
        const TimeSeg *ts = &view->segs[s];
        if (ts->work != wk) continue;
        double bpm = (ts->tempo > 0 && isfinite(ts->tempo)) ? svp_safe_bpm(ts->tempo) : base_bpm;
        if (first_seg) { base_bpm = bpm; }
        if (ts->tempo_valid || first_seg) {
            SvpTempoEvent e; memset(&e, 0, sizeof(e));
            e.pos = (int64_t)ts->start_col * SV_COL16_BLICKS;
            e.is_seg = 1;
            e.seg_bpm = bpm;
            e.seq = nevs;
            evs[nevs++] = e;
            first_seg = 0;
        }
    }
    for (int i = 0; i < view->ndirs; i++) {
        if (view->dirs[i].work != wk) continue;
        SvpTempoEvent e; memset(&e, 0, sizeof(e));
        e.pos = (int64_t)view->dirs[i].col * SV_COL16_BLICKS;
        e.is_seg = 0;
        e.ev = view->dirs[i];
        e.seq = nevs;
        evs[nevs++] = e;
    }
    if (nevs > 1) qsort(evs, (size_t)nevs, sizeof(SvpTempoEvent), cmp_tempo_event);

    /* 按统一时间轴顺序处理 TimeSeg 速度变化 + 组中 |vbN/|vbrN/|vs + rit./rall./accel./A tempo 渐变 */
    int ramp_dir = 0; /* -1=rit/rall, +1=accel */
    int64_t ramp_start = 0;
    double cur_bpm = base_bpm;
    for (int i = 0; i < nevs; i++) {
        const SvpTempoEvent *ev = &evs[i];
        int64_t pos = ev->pos;
        if (ev->is_seg) {
            double seg_bpm = svp_safe_bpm(ev->seg_bpm);
            if (ramp_dir != 0 && pos > ramp_start) {
                /* 仅当目标速度与渐变速方向一致时线性过渡至 seg_bpm；否则按默认系数渐变后于终止处跳变(rule §2.3) */
                double ramp_dst = ((ramp_dir < 0 && seg_bpm < cur_bpm) || (ramp_dir > 0 && seg_bpm > cur_bpm))
                                  ? seg_bpm
                                  : ((ramp_dir < 0) ? cur_bpm * 0.78 : cur_bpm * 1.18);
                int steps = (int)((pos - ramp_start) / SV_QUARTER_BLICKS);
                if (steps > 64) steps = 64;
                for (int k = 1; k < steps; k++) {
                    double frac = (double)k / (double)steps;
                    if (nt >= cap) { cap *= 2; tr_arr = (SvpTempoRanked *)realloc(tr_arr, (size_t)cap * sizeof(SvpTempoRanked)); }
                    tr_arr[nt].t.position = ramp_start + (int64_t)k * SV_QUARTER_BLICKS;
                    tr_arr[nt].t.bpm = svp_safe_bpm(cur_bpm + frac * (ramp_dst - cur_bpm));
                    tr_arr[nt].seq = nt;
                    nt++;
                }
                ramp_dir = 0;
            }
            if (nt >= cap) { cap *= 2; tr_arr = (SvpTempoRanked *)realloc(tr_arr, (size_t)cap * sizeof(SvpTempoRanked)); }
            tr_arr[nt].t.position = pos;
            tr_arr[nt].t.bpm = seg_bpm;
            tr_arr[nt].seq = nt;
            nt++;
            cur_bpm = seg_bpm;
            continue;
        }
        const DirEv *de = &ev->ev;
        if (de->kind == 5) {
            /* 延长号 |。 / |vt: 该拍降速至 cur_bpm / 1.65，下一拍(钳位至下一事件前)恢复 */
            int64_t ferm_end = pos + SV_QUARTER_BLICKS;
            if (i + 1 < nevs && evs[i + 1].pos > pos && evs[i + 1].pos < ferm_end) {
                ferm_end = evs[i + 1].pos;
            }
            if (nt + 2 >= cap) { cap = (nt + 8) * 2; tr_arr = (SvpTempoRanked *)realloc(tr_arr, (size_t)cap * sizeof(SvpTempoRanked)); }
            tr_arr[nt].t.position = pos;
            tr_arr[nt].t.bpm = svp_safe_bpm(cur_bpm / 1.65);
            tr_arr[nt].seq = nt;
            nt++;
            tr_arr[nt].t.position = ferm_end;
            tr_arr[nt].t.bpm = svp_safe_bpm(cur_bpm);
            tr_arr[nt].seq = nt;
            nt++;
            continue;
        }
        if (de->kind == 1 && de->tempo > 0) {
            double dst_bpm = svp_safe_bpm(de->tempo);
            if (ramp_dir != 0 && pos > ramp_start) {
                double ramp_dst = ((ramp_dir < 0 && dst_bpm < cur_bpm) || (ramp_dir > 0 && dst_bpm > cur_bpm))
                                  ? dst_bpm
                                  : ((ramp_dir < 0) ? cur_bpm * 0.78 : cur_bpm * 1.18);
                int steps = (int)((pos - ramp_start) / SV_QUARTER_BLICKS);
                if (steps > 64) steps = 64;
                for (int k = 1; k < steps; k++) {
                    double frac = (double)k / (double)steps;
                    if (nt >= cap) { cap *= 2; tr_arr = (SvpTempoRanked *)realloc(tr_arr, (size_t)cap * sizeof(SvpTempoRanked)); }
                    tr_arr[nt].t.position = ramp_start + (int64_t)k * SV_QUARTER_BLICKS;
                    tr_arr[nt].t.bpm = svp_safe_bpm(cur_bpm + frac * (ramp_dst - cur_bpm));
                    tr_arr[nt].seq = nt;
                    nt++;
                }
                ramp_dir = 0;
            }
            if (nt >= cap) { cap *= 2; tr_arr = (SvpTempoRanked *)realloc(tr_arr, (size_t)cap * sizeof(SvpTempoRanked)); }
            tr_arr[nt].t.position = pos;
            tr_arr[nt].t.bpm = dst_bpm;
            tr_arr[nt].seq = nt;
            nt++;
            cur_bpm = dst_bpm;
        } else if (de->kind == 2) {
            if (!strcmp(de->text, "rit.") || !strcmp(de->text, "rall.")) {
                ramp_dir = -1; ramp_start = pos;
            } else if (!strcmp(de->text, "accel.")) {
                ramp_dir = +1; ramp_start = pos;
            } else if (!strcmp(de->text, "A tempo") || !strncmp(de->text, "a tempo", 7)) {
                double end_bpm = (ramp_dir < 0) ? cur_bpm * 0.78 : (ramp_dir > 0 ? cur_bpm * 1.18 : cur_bpm);
                if (ramp_dir != 0 && pos > ramp_start) {
                    int steps = (int)((pos - ramp_start) / SV_QUARTER_BLICKS);
                    if (steps > 64) steps = 64;
                    for (int k = 1; k < steps; k++) {
                        double frac = (double)k / (double)steps;
                        if (nt >= cap) { cap *= 2; tr_arr = (SvpTempoRanked *)realloc(tr_arr, (size_t)cap * sizeof(SvpTempoRanked)); }
                        tr_arr[nt].t.position = ramp_start + (int64_t)k * SV_QUARTER_BLICKS;
                        tr_arr[nt].t.bpm = svp_safe_bpm(cur_bpm + frac * (end_bpm - cur_bpm));
                        tr_arr[nt].seq = nt;
                        nt++;
                    }
                    ramp_dir = 0;
                }
                double ret_bpm = svp_safe_bpm((de->tempo > 0) ? de->tempo : end_bpm);
                if (nt >= cap) { cap *= 2; tr_arr = (SvpTempoRanked *)realloc(tr_arr, (size_t)cap * sizeof(SvpTempoRanked)); }
                tr_arr[nt].t.position = pos;
                tr_arr[nt].t.bpm = ret_bpm;
                tr_arr[nt].seq = nt;
                nt++;
                cur_bpm = ret_bpm;
            }
        }
    }
    free(evs);
    if (ramp_dir != 0 && max_blick > ramp_start) {
        int64_t end_p = ramp_start + 8LL * SV_QUARTER_BLICKS;
        if (end_p > max_blick) end_p = max_blick;
        double target = (ramp_dir < 0) ? cur_bpm * 0.76 : cur_bpm * 1.18;
        int steps = (int)((end_p - ramp_start) / SV_QUARTER_BLICKS);
        if (steps > 32) steps = 32;
        for (int k = 1; k <= steps; k++) {
            double frac = (double)k / (double)(steps > 0 ? steps : 1);
            if (nt >= cap) { cap *= 2; tr_arr = (SvpTempoRanked *)realloc(tr_arr, (size_t)cap * sizeof(SvpTempoRanked)); }
            tr_arr[nt].t.position = ramp_start + (int64_t)k * SV_QUARTER_BLICKS;
            tr_arr[nt].t.bpm = svp_safe_bpm(cur_bpm + frac * (target - cur_bpm));
            tr_arr[nt].seq = nt;
            nt++;
        }
    }
    SvpTempo *ts_arr = NULL;
    if (nt == 0) {
        ts_arr = (SvpTempo *)malloc(sizeof(SvpTempo));
        ts_arr[0].position = 0; ts_arr[0].bpm = 120.0; nt = 1;
    } else {
        qsort(tr_arr, (size_t)nt, sizeof(SvpTempoRanked), cmp_tempo_ranked);
        ts_arr = (SvpTempo *)malloc((size_t)(nt + 1) * sizeof(SvpTempo));
        int w = 0;
        for (int i = 0; i < nt; i++) {
            if (w > 0 && ts_arr[w - 1].position == tr_arr[i].t.position) ts_arr[w - 1] = tr_arr[i].t;
            else ts_arr[w++] = tr_arr[i].t;
        }
        nt = w;
        if (ts_arr[0].position > 0) {
            memmove(ts_arr + 1, ts_arr, (size_t)nt * sizeof(SvpTempo));
            ts_arr[0].position = 0; ts_arr[0].bpm = ts_arr[1].bpm; nt++;
        }
    }
    free(tr_arr);
    *out_t = ts_arr; *out_nt = nt;
}

/* ------------------------ Stage 6: 声学自动化曲线 ------------------------ */

static double dyn_level_to_db(int lvl) {
    /* s1=pppp .. s5=mp (0dB) .. s10=ffff */
    static const double kDb[11] = {
        0.0, -9.0, -7.2, -5.2, -3.0, -0.8, +0.8, +2.4, +3.8, +5.0, +6.0
    };
    if (lvl < 1) lvl = 5;
    if (lvl > 10) lvl = 10;
    return kDb[lvl];
}

static void build_auto_expr(const TympParsedView *view, const Voice *v,
                            const SvpNote *notes, int nn, int work_idx,
                            SvpCurve *loud, SvpCurve *tens, SvpCurve *breath, SvpCurve *pitch_d) {
    /* 1) 宏观力度 s1..s10 (在拍头前 290 ticks 完成过渡，保护辅音喷气) */
    for (int i = 0; i < view->ndirs; i++) {
        const DirEv *de = &view->dirs[i];
        if (de->work != work_idx) continue;
        if (de->scope == 1 && v->is_accomp) continue;
        if (de->scope == 2 && de->part_row != v->row_no) continue;
        if (de->kind == 3 && de->level >= 1 && de->level <= 10) {
            int64_t pos = (int64_t)de->col * SV_COL16_BLICKS - SV_DYN_LEAD_BLICKS;
            if (pos < 0) pos = 0;
            curve_add(loud, pos, dyn_level_to_db(de->level));
        }
    }
    curve_finalize(loud, 0);

    /* 2) 句首辅音起音抬升平台 (休止 >= 240 ticks; 剥离 [t_pre, t_back] 旧点防 V 形凹陷) */
    int64_t prev_end = -SV_PHRASE_REST_BLICKS - 1;
    for (int k = 0; k < nn; k++) {
        const SvpNote *sn = &notes[k];
        if (sn->onset - prev_end >= SV_PHRASE_REST_BLICKS && !sn->is_extend) {
            int64_t t_pre  = sn->onset - SV_PRE_ONSET_BLICKS;
            int64_t t_lead = t_pre - 60LL * SV_MIDI480_BLICKS;
            int64_t t_hold = sn->onset + SV_POST_ONSET_BLICKS;
            int64_t t_back = t_hold + 90LL * SV_MIDI480_BLICKS;
            if (t_hold > sn->onset + sn->duration) t_hold = sn->onset + sn->duration;
            if (t_back > sn->onset + sn->duration) t_back = sn->onset + sn->duration;
            if (t_pre < 0) t_pre = 0;
            if (t_lead < 0) t_lead = 0;

            double base_l = curve_sample(loud, sn->onset, 0.0);
            curve_strip_range(loud, t_pre, t_back);
            if (t_lead < t_pre) curve_add(loud, t_lead, base_l);
            curve_add(loud, t_pre,  base_l + 2.5);
            curve_add(loud, t_hold, base_l + 2.5);
            if (t_back > t_hold) curve_add(loud, t_back, base_l);

            curve_strip_range(tens, t_pre, t_back);
            if (t_lead < t_pre) curve_add(tens, t_lead, 0.0);
            curve_add(tens, t_pre,  0.12);
            curve_add(tens, t_hold, 0.12);
            if (t_back > t_hold) curve_add(tens, t_back, 0.0);

            curve_strip_range(breath, t_pre, t_back);
            if (t_lead < t_pre) curve_add(breath, t_lead, 0.0);
            curve_add(breath, t_pre,  0.06);
            curve_add(breath, t_hold, 0.06);
            if (t_back > t_hold) curve_add(breath, t_back, 0.0);
        }
        /* 3) 仅在真正元音延音 '-' 上生成余弦 S 形 pitchDelta 滑音 (单位: cents) */
        if (k > 0 && sn->is_extend && sn->onset == notes[k - 1].onset + notes[k - 1].duration) {
            int dp = sn->pitch - notes[k - 1].pitch;
            if (dp != 0 && dp >= -12 && dp <= 12) {
                int64_t glide = sn->duration / 3;
                int64_t max_g = 180LL * SV_MIDI480_BLICKS;
                if (glide > max_g) glide = max_g;
                if (glide >= 30LL * SV_MIDI480_BLICKS) {
                    int nstep = 6;
                    for (int s = 0; s <= nstep; s++) {
                        double t = (double)s / (double)nstep;
                        double w = 0.5 * (1.0 + cos(M_PI * t)); /* 1 -> 0 */
                        double cents = -(double)dp * 100.0 * w;
                        curve_add(pitch_d, sn->onset + (glide * s) / nstep, cents);
                    }
                }
            }
        }
        prev_end = sn->onset + sn->duration;
    }
    curve_finalize(loud, 0);
    curve_finalize(tens, 0);
    curve_finalize(breath, 1); /* 强制 breathiness >= 0.0 */
    curve_finalize(pitch_d, 0);
}

/* ------------------------ Stage 7: JSON 写出 ------------------------ */

static void write_curve_json(FILE *out, const char *name, const SvpCurve *c, int comma) {
    if (comma) fputc(',', out);
    fprintf(out, "\"%s\":{\"mode\":\"cubic\",\"points\":[", name);
    for (int i = 0; i < c->n; i++) {
        if (i) fputc(',', out);
        fprintf(out, "%" PRId64 ",%.4f", c->pts[i].blick, c->pts[i].value);
    }
    fputs("]}", out);
}

static void key_from_fifths(int fifths, int is_minor, char out_root[4]) {
    static const char *kMaj[15] = {
        "Cb","Gb","Db","Ab","Eb","Bb","F","C","G","D","A","E","B","F#","C#"
    };
    static const char *kMin[15] = {
        "Ab","Eb","Bb","F","C","G","D","A","E","B","F#","C#","G#","D#","A#"
    };
    int idx = fifths + 7;
    if (idx < 0) idx = 0;
    if (idx > 14) idx = 14;
    strcpy(out_root, is_minor ? kMin[idx] : kMaj[idx]);
}

static const char *phoneset_for_lang(const char *lang) {
    if (!lang) return "xsampa";
    if (!strcmp(lang, "english"))  return "arpabet";
    if (!strcmp(lang, "japanese")) return "romaji";
    return "xsampa"; /* mandarin / cantonese */
}

static int voice_selected(int idx, const Voice *v, const SvpExportOpts *opts) {
    if (v->work_idx != opts->work_idx) return 0;
    if (v->kind != INS_PITCHED) return 0;
    if (opts->track_indices && opts->n_track_indices > 0) {
        for (int i = 0; i < opts->n_track_indices; i++)
            if (opts->track_indices[i] == idx) return 1;
        return 0;
    }
    if (opts->vocals_only) return (v->is_melody || v->is_harmony || !v->is_accomp);
    return 1;
}

int tymp_export_svp_view(const TympParsedView *view, const SvpExportOpts *opts_in, FILE *out) {
    if (!view || !view->ctx || !out) return 1;
    SvpExportOpts opts;
    if (opts_in) opts = *opts_in;
    else { memset(&opts, 0, sizeof(opts)); opts.vocals_only = 1; }

    SvpRng rng;
    rng.state = opts.uuid_seed ? opts.uuid_seed : ((uint64_t)time(NULL) ^ 0x9E3779B97F4A7C15ULL);
    if (rng.state == 0) rng.state = 0xD1B54A32D192ED03ULL;

    const Ctx *ctx = view->ctx;
    int *sel = (int *)malloc((size_t)(ctx->nvoices + 1) * sizeof(int));
    int nsel = 0;
    for (int i = 0; i < ctx->nvoices; i++)
        if (voice_selected(i, &ctx->voices[i], &opts)) sel[nsel++] = i;
    /* 若 --vocals-only 未匹配到声部，回退导出该作品首个有音高声部 */
    if (nsel == 0 && opts.vocals_only && !opts.track_indices) {
        for (int i = 0; i < ctx->nvoices; i++) {
            if (ctx->voices[i].work_idx == opts.work_idx && ctx->voices[i].kind == INS_PITCHED) {
                sel[nsel++] = i; break;
            }
        }
    }

    SvpNote **tnotes = (SvpNote **)calloc((size_t)(nsel + 1), sizeof(SvpNote *));
    int      *tn_cnt = (int *)calloc((size_t)(nsel + 1), sizeof(int));
    int64_t max_blick = 0;
    for (int t = 0; t < nsel; t++) {
        build_voice_notes(&ctx->voices[sel[t]], &opts, &rng, &tnotes[t], &tn_cnt[t]);
        if (tn_cnt[t] > 0) {
            int64_t e = tnotes[t][tn_cnt[t] - 1].onset + tnotes[t][tn_cnt[t] - 1].duration;
            if (e > max_blick) max_blick = e;
        }
    }

    SvpMeter *meters = NULL; int nmeters = 0;
    SvpTempo *tempos = NULL; int ntempos = 0;
    build_time_axis(view, &opts, max_blick, &meters, &nmeters, &tempos, &ntempos);

    const char *lang = (opts.language && opts.language[0]) ? opts.language : "mandarin";
    const char *ps   = phoneset_for_lang(lang);
    int fifths = 0, is_minor = 0;
    for (int s = 0; s < view->nsegs; s++) {
        if (view->segs[s].work == opts.work_idx) {
            fifths = view->segs[s].fifths; is_minor = view->segs[s].is_minor; break;
        }
    }
    char scale_root[4] = "C";
    key_from_fifths(fifths, is_minor, scale_root);

    static const char *kColors[6] = {
        "ff7db235", "ff38bdf8", "ffa78bfa", "fffb7185", "fff59e0b", "ff34d399"
    };
    const char *title = (opts.work_idx >= 0 && opts.work_idx < view->nworks &&
                         view->work_titles[opts.work_idx][0])
                        ? view->work_titles[opts.work_idx] : "TympExport";

    if (opts.emit_payload_only) {
        /* 精简载荷 JSON: 供 sv2-realtime-bridge v2.0 直接推送，保证离线/在线 100% 同源 */
        fputs("{\"format\":\"tymp-sv2-payload\",\"version\":1,\"quarterBlicks\":705600000,\"title\":", out);
        tymp_write_json_str(out, title);
        fputs(",\"meters\":[", out);
        for (int i = 0; i < nmeters; i++) {
            if (i) fputc(',', out);
            fprintf(out, "{\"index\":%d,\"numerator\":%d,\"denominator\":%d}",
                    meters[i].index, meters[i].numerator, meters[i].denominator);
        }
        fputs("],\"tempos\":[", out);
        for (int i = 0; i < ntempos; i++) {
            if (i) fputc(',', out);
            fprintf(out, "{\"position\":%" PRId64 ",\"bpm\":%.6f}",
                    tempos[i].position, svp_safe_bpm(tempos[i].bpm));
        }
        fputs("],\"tracks\":[", out);
        int h_ord = 0;
        for (int t = 0; t < nsel; t++) {
            const Voice *v = &ctx->voices[sel[t]];
            if (t) fputc(',', out);
            double gain = v->is_melody ? -1.5 : (h_ord == 0 ? -12.5 : -13.5);
            double pan  = v->is_melody ?  0.0 : ((h_ord % 2 == 0) ? -0.32 : 0.32);
            if (!v->is_melody) h_ord++;
            const char *tname = (v->name_zh && v->name_zh[0]) ? v->name_zh :
                                ((v->name_en && v->name_en[0]) ? v->name_en : (v->id ? v->id : "Vocal"));
            fprintf(out, "{\"voiceIndex\":%d,\"name\":", sel[t]);
            tymp_write_json_str(out, tname);
            fprintf(out, ",\"gainDecibel\":%.2f,\"pan\":%.2f,\"notes\":[", gain, pan);
            for (int k = 0; k < tn_cnt[t]; k++) {
                const SvpNote *sn = &tnotes[t][k];
                if (k) fputc(',', out);
                fprintf(out, "{\"onset\":%" PRId64 ",\"duration\":%" PRId64 ",\"pitch\":%d,\"lyrics\":",
                        sn->onset, sn->duration, sn->pitch);
                tymp_write_json_str(out, sn->lyrics);
                if (sn->phonemes[0]) {
                    fputs(",\"phonemes\":", out);
                    tymp_write_json_str(out, sn->phonemes);
                }
                if (sn->ruby[0]) {
                    fputs(",\"ruby\":", out);
                    tymp_write_json_str(out, sn->ruby);
                }
                fputc('}', out);
            }
            fputs("]}", out);
        }
        fputs("]}\n", out);
    } else {
        /* 完整 SV2 .svp version: 196 UTF-8 JSON (无尾随 NUL 字节) */
        char proj_uuid[37];
        rng_uuid(&rng, proj_uuid);
        fprintf(out, "{\"version\":196,\"uuid\":\"%s\",\"time\":{\"meter\":[", proj_uuid);
        for (int i = 0; i < nmeters; i++) {
            if (i) fputc(',', out);
            fprintf(out, "{\"index\":%d,\"numerator\":%d,\"denominator\":%d}",
                    meters[i].index, meters[i].numerator, meters[i].denominator);
        }
        fputs("],\"tempo\":[", out);
        for (int i = 0; i < ntempos; i++) {
            if (i) fputc(',', out);
            fprintf(out, "{\"position\":%" PRId64 ",\"bpm\":%.6f}",
                    tempos[i].position, svp_safe_bpm(tempos[i].bpm));
        }
        fputs("],\"startTimeSeconds\":0.0},\"library\":[],\"tracks\":[", out);

        int h_ord = 0;
        for (int t = 0; t < nsel; t++) {
            const Voice *v = &ctx->voices[sel[t]];
            if (t) fputc(',', out);
            char grp_uuid[37], ref_uuid[37];
            rng_uuid(&rng, grp_uuid);
            rng_uuid(&rng, ref_uuid);
            double gain = (t == 0 && !v->is_harmony) ? -1.5 : (h_ord == 0 ? -12.5 : -13.5);
            double pan  = (t == 0 && !v->is_harmony) ?  0.0 : ((h_ord % 2 == 0) ? -0.32 : 0.32);
            if (!(t == 0 && !v->is_harmony)) h_ord++;
            const char *tname = (v->name_zh && v->name_zh[0]) ? v->name_zh :
                                ((v->name_en && v->name_en[0]) ? v->name_en : (v->id ? v->id : "Vocal"));

            SvpCurve c_pitch = {0}, c_vib = {0}, c_loud = {0}, c_tens = {0};
            SvpCurve c_breath = {0}, c_voic = {0}, c_gen = {0}, c_tone = {0}, c_mouth = {0};
            if (opts.auto_expr && tn_cnt[t] > 0) {
                build_auto_expr(view, v, tnotes[t], tn_cnt[t], opts.work_idx,
                                &c_loud, &c_tens, &c_breath, &c_pitch);
            }

            fputs("{\"name\":", out);
            tymp_write_json_str(out, tname);
            fprintf(out, ",\"dispColor\":\"%s\",\"dispOrder\":%d,\"renderEnabled\":true,"
                         "\"mixer\":{\"gainDecibel\":%.3f,\"pan\":%.3f,\"mute\":false,\"solo\":false,\"display\":true},"
                         "\"mainGroup\":{\"name\":\"main\",\"uuid\":\"%s\",\"parameters\":{",
                    kColors[t % 6], t, gain, pan, grp_uuid);
            write_curve_json(out, "pitchDelta",   &c_pitch,  0);
            write_curve_json(out, "vibratoEnv",   &c_vib,    1);
            write_curve_json(out, "loudness",     &c_loud,   1);
            write_curve_json(out, "tension",      &c_tens,   1);
            write_curve_json(out, "breathiness",  &c_breath, 1);
            write_curve_json(out, "voicing",      &c_voic,   1);
            write_curve_json(out, "gender",       &c_gen,    1);
            write_curve_json(out, "toneShift",    &c_tone,   1);
            write_curve_json(out, "mouthOpening", &c_mouth,  1);
            fprintf(out, "},\"vocalModes\":{},\"pitchControls\":[],"
                         "\"musicalScale\":{\"type\":\"%s\",\"root\":\"%s\"},\"notes\":[",
                    is_minor ? "Minor" : "Major", scale_root);

            for (int k = 0; k < tn_cnt[t]; k++) {
                const SvpNote *sn = &tnotes[t][k];
                if (k) fputc(',', out);
                fprintf(out, "{\"uuid\":\"%s\",\"musicalType\":\"singing\","
                             "\"onset\":%" PRId64 ",\"duration\":%" PRId64 ",\"lyrics\":",
                        sn->uuid, sn->onset, sn->duration);
                tymp_write_json_str(out, sn->lyrics);
                fputs(",\"phonemes\":", out);
                tymp_write_json_str(out, sn->phonemes);
                fprintf(out, ",\"accent\":\"\",\"pitch\":%d,\"detune\":0,"
                             "\"attributes\":{\"evenSyllableDuration\":true,\"muted\":false},"
                             "\"takes\":{\"activeTakeId\":0,\"takes\":[{\"id\":0,\"seedDuration\":0,"
                             "\"seedPitch\":0,\"seedTimbre\":0,\"liked\":false}]}}",
                        sn->pitch);
            }
            fprintf(out, "]},\"mainRef\":{\"uuid\":\"%s\",\"groupID\":\"%s\","
                         "\"blickAbsoluteBegin\":0,\"blickAbsoluteEnd\":-1,"
                         "\"blickOffset\":0,\"pitchOffset\":0,\"mute\":false,\"isInstrumental\":false,"
                         "\"database\":{\"name\":\"\",\"language\":\"%s\",\"phoneset\":\"%s\","
                         "\"languageOverride\":\"\",\"phonesetOverride\":\"\","
                         "\"backendType\":\"SVR3\",\"version\":\"\"},"
                         "\"dictionary\":\"\","
                         "\"voice\":{\"vocalModeInherited\":true,\"vocalModePreset\":\"\","
                         "\"vocalModeParams\":{},\"choirSeatingSeparation\":0.7},"
                         "\"voicePresetName\":\"\","
                         "\"takes\":{\"activeTakeId\":0,\"takes\":[{\"id\":0,\"liked\":false}]}},"
                         "\"groups\":[]}",
                    ref_uuid, grp_uuid, lang, ps);

            free(c_pitch.pts); free(c_vib.pts); free(c_loud.pts); free(c_tens.pts);
            free(c_breath.pts); free(c_voic.pts); free(c_gen.pts); free(c_tone.pts); free(c_mouth.pts);
        }

        fputs("],\"renderConfig\":{\"destination\":\".\",\"filename\":", out);
        tymp_write_json_str(out, title);
        fputs(",\"numChannels\":1,\"aspirationFormat\":\"noAspiration\","
              "\"bitDepth\":32,\"sampleRate\":44100,\"exportMixDown\":true,"
              "\"exportPitch\":false,\"bypassPan\":false,\"bypassGain\":false,\"bypassEffects\":false},"
              "\"projectMixer\":{\"linkRoomSettings\":true}}", out);
    }

    for (int t = 0; t < nsel; t++) free(tnotes[t]);
    free(tnotes); free(tn_cnt); free(sel);
    free(meters); free(tempos);
    return 0;
}

typedef struct {
    const SvpExportOpts *opts;
    FILE                *out;
} SvpHookCtx;

static int svp_hook_cb(const TympParsedView *view, void *ud) {
    SvpHookCtx *hc = (SvpHookCtx *)ud;
    return tymp_export_svp_view(view, hc->opts, hc->out);
}

int tymp_file_to_svp(const char *in_path, const char *out_path, const SvpExportOpts *opts) {
    if (!in_path || !out_path) return 1;
    FILE *out = (!strcmp(out_path, "-")) ? stdout : fopen(out_path, "wb");
    if (!out) {
        fprintf(stderr, "tymp2svp: 无法写入 %s\n", out_path);
        return 1;
    }
    SvpHookCtx hc;
    hc.opts = opts;
    hc.out = out;
    int rc = tymp_parse_with_hook(in_path, NULL, 0, 0, svp_hook_cb, &hc);
    if (out != stdout) fclose(out);
    return rc;
}

#ifndef TYMP2SVP_NO_MAIN
static void usage(void) {
    fprintf(stderr,
        "tymp2svp —— 纯 C99 Synthesizer V Studio 2 (.svp v196) 导出工具\n"
        "用法: tymp2svp <输入.tymp|-> <输出.svp|-> [选项]\n"
        "  --tracks 0,1,2          指定导出声部下标 (0-based, 逗号分隔)\n"
        "  --vocals-only           仅导出主旋律与和声 (默认开启)\n"
        "  --all-tracks            导出全部有音高声部\n"
        "  --auto-expr             启用 9 轨声学自动化曲线 (breathiness >= 0)\n"
        "  --chord-pick top|bottom 同刻和弦取音策略 (默认 top)\n"
        "  --lang <name>           mandarin | cantonese | english | japanese\n"
        "  --orphan-lyric <str>    休止后孤立 '-' 替换词 (默认 \"啊\")\n"
        "  --empty-lyric <str>     缺词占位词 (默认 \"啊\" / 英文 \"la\")\n"
        "  --ref-mid <file.mid>    导入 MuseScore 4 参考 MIDI 精确速度表\n"
        "  --work <idx>            指定作品索引 (默认 0)\n"
        "  --seed <uint64>         确定性 UUID 种子 (用于回归测试)\n"
        "  --emit-payload-json     输出供 sv2-realtime-bridge 复用的精简 JSON\n"
        "  -v                      输出详细诊断\n");
}

int main(int argc, char **argv) {
    if (argc < 3) { usage(); return 1; }
    SvpExportOpts opts;
    memset(&opts, 0, sizeof(opts));
    opts.vocals_only = 1;
    opts.language = "mandarin";

    int tids[128]; int ntids = 0;
    const char *in_path = NULL, *out_path = NULL;
    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--vocals-only")) opts.vocals_only = 1;
        else if (!strcmp(argv[i], "--all-tracks")) opts.vocals_only = 0;
        else if (!strcmp(argv[i], "--auto-expr")) opts.auto_expr = 1;
        else if (!strcmp(argv[i], "--emit-payload-json")) opts.emit_payload_only = 1;
        else if (!strcmp(argv[i], "-v")) g_verbose = 1;
        else if (!strcmp(argv[i], "--tracks") && i + 1 < argc) {
            const char *p = argv[++i];
            while (*p && ntids < 128) {
                if (isdigit((unsigned char)*p)) {
                    tids[ntids++] = atoi(p);
                    while (isdigit((unsigned char)*p)) p++;
                } else p++;
            }
            opts.track_indices = tids;
            opts.n_track_indices = ntids;
        } else if (!strcmp(argv[i], "--chord-pick") && i + 1 < argc) {
            opts.chord_pick_bottom = (!strcmp(argv[++i], "bottom"));
        } else if (!strcmp(argv[i], "--lang") && i + 1 < argc) {
            opts.language = argv[++i];
        } else if (!strcmp(argv[i], "--orphan-lyric") && i + 1 < argc) {
            opts.orphan_lyric = argv[++i];
        } else if (!strcmp(argv[i], "--empty-lyric") && i + 1 < argc) {
            opts.empty_lyric = argv[++i];
        } else if (!strcmp(argv[i], "--ref-mid") && i + 1 < argc) {
            opts.ref_mid_path = argv[++i];
        } else if (!strcmp(argv[i], "--work") && i + 1 < argc) {
            opts.work_idx = atoi(argv[++i]);
        } else if (!strcmp(argv[i], "--seed") && i + 1 < argc) {
            opts.uuid_seed = strtoull(argv[++i], NULL, 10);
        } else if (!strcmp(argv[i], "-h") || !strcmp(argv[i], "--help")) {
            usage(); return 0;
        } else if (!in_path) {
            in_path = argv[i];
        } else if (!out_path) {
            out_path = argv[i];
        } else {
            fprintf(stderr, "tymp2svp: 未知参数 %s\n", argv[i]);
            return 1;
        }
    }
    if (!in_path || !out_path) { usage(); return 1; }
    return tymp_file_to_svp(in_path, out_path, &opts);
}
#endif /* TYMP2SVP_NO_MAIN */
