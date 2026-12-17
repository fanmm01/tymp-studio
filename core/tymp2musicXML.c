/* ============================================================================
 * tymp2musicXML.c —— 解析管线 + MusicXML 输出 + main
 * 依据 tymp2musicxml_实现方案.md(§6.2 / §6.3 / §7)
 *
 * 列模型:1 列 = 16 分音符 = 1/4 拍;每小节列数 = 16 × 分子 ÷ 分母。
 * 时值:事件起点列 → 下一事件起点列;标记调用按 R7 循环填充。
 * ==========================================================================*/
#include "tympImpl.h"
#include <ctype.h>
#include <limits.h>
#include <math.h>
#include <stdint.h>
#include <sys/stat.h>
#include <time.h>
#ifdef _WIN32
#include <direct.h>
#include <fcntl.h>
#include <io.h>
#endif

/* 输出路径助手:输入目录下 opt/ + 基本名 + 扩展名(定义见 main 前) */
static int make_opt_path(const char *src, const char *ext, char *out, size_t sz);

/* ========================== 全局输出上下文 ========================== */
static FILE *g_fp;
static int   g_divisions = 60;     /* 每四分音符 tick 数;列 tick = 15(整除 3、5 等分) */
static int g_nodump = 0;     /* 不写出补全副本(.expanded.tymp) */
static int   g_fifths = 0;         /* 当前调号(供 <accidental> 判定) */
static int   g_unpitched_part = 0;  /* 当前 part 为无音高打击 */
static char  g_display_step = 'F';
static int   g_display_octave = 4;
static const char *g_note_instrument = NULL;
static int   g_pending_gliss = 0;          /* MusicXML <glissando type="stop"/> 跨音状态 */
static int   g_up_cnt = 0, g_dn_cnt = 0;   /* 诊断:八度标记计数 */

/* 新建 .musicxml 文件并写入 xmlHead(与 tymp.h 的 xmlHead 一致) */
FILE *initNewMusicXML(char *filename) {
    if (!filename) return NULL;
    size_t len = strlen(filename);
    char *full = (char *)malloc(len + 16);
    if (!full) return NULL;
    if (!(ifStrEndwith(filename, ".musicxml") || ifStrEndwith(filename, ".xml")))
        sprintf(full, "%s.musicxml", filename);
    else strcpy(full, filename);
    FILE *fp = fopen(full, "w");
    free(full);
    if (!fp) return NULL;
    fputs(xmlHead, fp);
    return fp;
}

/* ========================== 小工具 ========================== */
static int is_event_digit(char c) { return c >= '1' && c <= '8'; }
/* `*`、`'`、`.` 均为「作用于前一音」的后缀标记 */
static int is_oct_suffix(char c) { return c == '*' || c == '\'' || c == '.'; }
static int is_acc_suffix(char c) { return c == '+' || c == '-' || c == '~'; }

/* 音型表:列数 → type 名与附点 */
typedef struct { int cols; const char *name; int dot; } DurType;
static const DurType kDurTable[] = {
    {  1, "16th",    0 }, {  2, "eighth",  0 }, {  3, "eighth",  1 },
    {  4, "quarter", 0 }, {  6, "quarter", 1 }, {  8, "half",    0 },
    { 12, "half",    1 }, { 16, "whole",   0 }, { 24, "whole",   1 },
    { 32, "breve",   0 }, {  0, NULL,      0 }
};

/* 排序:按列升序;同列的「和弦首音」排在其续音之前;同列同型按推入顺序(稳定) */
static int note_cmp(const void *a, const void *b) {
    const Note *x = (const Note *)a, *y = (const Note *)b;
    if (x->col != y->col) return x->col - y->col;
    if (x->is_chord != y->is_chord)
        return (x->is_chord ? 1 : 0) - (y->is_chord ? 1 : 0);
    return x->seq - y->seq;
}

static int note_tie_key(const Note *nt) {
    if (nt->is_rest) return -1;
    int s = 0;
    switch (nt->step) {
    case 'C': s = 0; break; case 'D': s = 1; break; case 'E': s = 2; break;
    case 'F': s = 3; break; case 'G': s = 4; break; case 'A': s = 5; break;
    case 'B': s = 6; break; default: return -1;
    }
    return ((nt->octave * 7 + s) * 13) + nt->alter + 128;
}

/* 延音端点校验：每个声部按音高维护一个活动延音状态。
 * 这只清理孤立 stop 和重叠 start，不凭总数相等而删除合法跨小节链。 */
static void normalize_note_ties(Note *notes, int n) {
    int *keys = NULL, *active = NULL, nk = 0, cap = 0;
    for (int i = 0; i < n; i++) {
        Note *nt = &notes[i];
        if (nt->is_rest) { nt->tie_start = nt->tie_stop = 0; continue; }
        int key = note_tie_key(nt);
        if (key < 0) { nt->tie_start = nt->tie_stop = 0; continue; }
        int pos = -1;
        for (int k = 0; k < nk; k++) if (keys[k] == key) { pos = k; break; }
        if (pos < 0) {
            if (nk >= cap) {
                cap = cap ? cap * 2 : 16;
                keys = (int *)realloc(keys, (size_t)cap * sizeof(*keys));
                active = (int *)realloc(active, (size_t)cap * sizeof(*active));
            }
            pos = nk++; keys[pos] = key; active[pos] = 0;
        }
        if (nt->tie_stop && !active[pos]) nt->tie_stop = 0;
        if (nt->tie_start && active[pos]) nt->tie_start = 0;
        if (nt->tie_stop) active[pos] = 0;
        if (nt->tie_start) active[pos] = 1;
    }
    free(keys); free(active);
}

static void dur_to_type(int cols, const char **name, int *dot) {
    for (int i = 0; kDurTable[i].name; i++) {
        if (kDurTable[i].cols == cols) { *name = kDurTable[i].name; *dot = kDurTable[i].dot; return; }
    }
    /* 就近取不超过者 */
    int best = 0;
    for (int i = 0; kDurTable[i].name; i++) if (kDurTable[i].cols <= cols) best = i;
    *name = kDurTable[best].name; *dot = 0;
}

/* 精确音型匹配(含附点);不匹配返回 0 */
static int dur_exact(int cols, const char **name, int *dot) {
    for (int i = 0; kDurTable[i].name; i++)
        if (kDurTable[i].cols == cols) { *name = kDurTable[i].name; *dot = kDurTable[i].dot; return 1; }
    return 0;
}

static int gcd_int(int a, int b) {
    if (a < 0) a = -a;
    if (b < 0) b = -b;
    while (b) { int t = a % b; a = b; b = t; }
    return a;
}

static int64_t gcd_i64(int64_t a, int64_t b) {
    if (a < 0) a = -a;
    if (b < 0) b = -b;
    while (b) { int64_t t = a % b; a = b; b = t; }
    return a;
}

static double clamp_bpm_finite(double v) {
    if (!isfinite(v) || !(v > 0.0)) return 120.0;
    if (v < 1.0) return 1.0;
    if (v > 10000.0) return 10000.0;
    return v;
}

static int advance_utf8_cols(const char *s, int from, int to) {
    int cols = 0;
    for (int p = from; p < to; ) {
        int ul = utf8_len_of(s + p);
        if (ul < 1 || p + ul > to) ul = 1;
        p += ul;
        cols++;
    }
    return cols;
}

/* 精确时值分数(@60 tick 基准) → MusicXML 音型。
 * f = num/(15*den) 以 16 分音符为单位:
 * 1/2^k → 16th/32nd/64th/128th;3/2^(k+1) → 附点;
 * 其余不可约值(自动平分、= 段内 % 子连音) → type_cols 基型 + 时值修正
 * (a 个音在 n 个基型的时值内)。 */
static void fraction_to_type(int num, int den, int type_cols,
                             const char **tname, int *dot,
                             int *tm_a, int *tm_n)
{
    *tm_a = 0; *tm_n = 0; *dot = 0;
    dur_to_type(type_cols > 0 ? type_cols : 1, tname, dot);
    int g = gcd_int(num, 15 * den);
    int num2 = num / g, den2 = 15 * den / g;      /* f = num2/den2 */
    static const char *kNames[4] = { "16th", "32nd", "64th", "128th" };
    for (int k = 0; k <= 3; k++) {
        if (num2 == 1 && den2 == (1 << k)) { *tname = kNames[k]; *dot = 0; return; }
        if (num2 == 3 && den2 == (1 << (k + 1))) { *tname = kNames[k]; *dot = 1; return; }
    }
    /* a/n = type_cols / f(16 分基准) */
    int a = type_cols > 0 ? type_cols * den2 : den2;
    int n2 = num2;
    int g2 = gcd_int(a, n2);
    a /= g2; n2 /= g2;
    if (a > 0 && n2 > 0 && a != n2) { *tm_a = a; *tm_n = n2; }
}

/* TimeSeg 定义已提升至 tympImpl.h 供 JSON-AST 与 tymp2svp 共享 */

/* col 所属段的每小节列宽 */
static int mcols_at(const TimeSeg *segs, int nsegs, int col) {
    if (nsegs <= 0) return 16;
    int r = segs[0].mcols;
    for (int i = 0; i < nsegs; i++)
        if (col >= segs[i].start_col) r = segs[i].mcols;
    return r;
}

/* col 的全局小节号(0 基;按所属拍号网格 bar_origin_col + bar_measure_base) */
static int measure_of(const TimeSeg *segs, int nsegs, int col) {
    if (nsegs <= 0) return col / 16;
    for (int i = 0; i < nsegs; i++) {
        int end = (i + 1 < nsegs) ? segs[i + 1].start_col : 0x7fffffff;
        if (col >= segs[i].start_col && col < end) {
            int orig = segs[i].key_only ? segs[i].bar_origin_col : segs[i].start_col;
            int mbase = segs[i].key_only ? segs[i].bar_measure_base : segs[i].measure_base;
            int rel = col - orig;
            if (rel < 0) rel = 0;
            return mbase + rel / segs[i].mcols;
        }
    }
    const TimeSeg *last = &segs[nsegs - 1];
    int orig = last->key_only ? last->bar_origin_col : last->start_col;
    int mbase = last->key_only ? last->bar_measure_base : last->measure_base;
    int rel = col - orig;
    if (rel < 0) rel = 0;
    int s = mbase + rel / last->mcols;
    return s < 0 ? 0 : s;
}

/* col 到「下一小节边界或下一拍号段起点」的列数(纯中途转调段不切分小节) */
static int avail_cols_at(const TimeSeg *segs, int nsegs, int col) {
    int mc = mcols_at(segs, nsegs, col);
    int start = 0;
    for (int i = 0; i < nsegs; i++) {
        if (col >= segs[i].start_col) {
            start = segs[i].key_only ? segs[i].bar_origin_col : segs[i].start_col;
        }
    }
    int rel = col - start;
    if (rel < 0) rel = 0;
    int r = mc - (rel % mc);
    for (int i = 0; i < nsegs; i++)
        if (!segs[i].key_only && segs[i].start_col > col && segs[i].start_col - col < r)
            r = segs[i].start_col - col;
    return r < 1 ? 1 : r;
}

/* col 在其所属拍号网格内的小节相对列 */
static int off_of(const TimeSeg *segs, int nsegs, int col) {
    int mc = mcols_at(segs, nsegs, col);
    int start = 0;
    for (int i = 0; i < nsegs; i++) {
        if (col >= segs[i].start_col) {
            start = segs[i].key_only ? segs[i].bar_origin_col : segs[i].start_col;
        }
    }
    int rel = col - start;
    if (rel < 0) rel = 0;
    return rel % mc;
}

/* 组内中途换拍事件(|7/8、|3/4、组头裸 7/8 等) */
typedef struct {
    int work;
    int group_idx;
    int col;
    int beats;
    int beat_type;
    int line;
    int seq;
} MeterEv;

static MeterEv *g_meters = NULL;
static int      g_nmeters = 0, g_metercap = 0;
static int      g_cur_group_idx = 0;
static TimeSeg *g_cur_segs = NULL;
static int      g_ncur_segs = 0;

static void meter_push(int work, int group_idx, int col, int beats, int beat_type, int line) {
    if (col < 0 || beats <= 0 || beat_type <= 0) return;
    if (g_nmeters >= g_metercap) {
        g_metercap = g_metercap ? g_metercap * 2 : 32;
        g_meters = (MeterEv *)realloc(g_meters, (size_t)g_metercap * sizeof(MeterEv));
    }
    MeterEv *m = &g_meters[g_nmeters];
    m->work = work;
    m->group_idx = group_idx;
    m->col = col;
    m->beats = beats;
    m->beat_type = beat_type;
    m->line = line;
    m->seq = g_nmeters;
    g_nmeters++;
}

static int meter_ev_cmp(const void *a, const void *b) {
    const MeterEv *x = (const MeterEv *)a;
    const MeterEv *y = (const MeterEv *)b;
    if (x->col != y->col) return x->col - y->col;
    return x->seq - y->seq;
}

/* v1.5 组内中途转调事件(|=bA、|=Ab、|=-A、|=G、|1=Dm 等) */
typedef struct {
    int  work;
    int  group_idx;
    int  col;
    char key_root;
    int  key_alter;
    int  fifths;
    int  is_minor;
    int  chord_follow;
    int  line;
    int  seq;
} KeyEv;

static KeyEv *g_keys = NULL;
static int    g_nkeys = 0, g_keycap = 0;
static KeyEv *g_cur_keys = NULL;
static int    g_ncur_keys = 0;

static void key_push(int work, int group_idx, int col, const GroupState *ks, int line) {
    if (!ks || col < 0) return;
    if (g_nkeys >= g_keycap) {
        g_keycap = g_keycap ? g_keycap * 2 : 32;
        g_keys = (KeyEv *)realloc(g_keys, (size_t)g_keycap * sizeof(KeyEv));
    }
    KeyEv *ke = &g_keys[g_nkeys];
    ke->work = work;
    ke->group_idx = group_idx;
    ke->col = col;
    ke->key_root = ks->key_root ? ks->key_root : 'C';
    ke->key_alter = ks->key_alter;
    ke->fifths = ks->fifths;
    ke->is_minor = ks->is_minor;
    ke->chord_follow = ks->chord_follow;
    ke->line = line;
    ke->seq = g_nkeys;
    g_nkeys++;
}

static int key_ev_cmp(const void *a, const void *b) {
    const KeyEv *x = (const KeyEv *)a;
    const KeyEv *y = (const KeyEv *)b;
    if (x->col != y->col) return x->col - y->col;
    return x->seq - y->seq;
}

/* 按列叠加组内最近生效的 KeyEv, 返回指向 out (若无中途转调则直接返回 base) */
static const GroupState *group_state_at_col(const GroupState *base, int col, GroupState *out) {
    if (!base || g_ncur_keys <= 0 || !g_cur_keys) return base;
    int hit = -1;
    for (int i = 0; i < g_ncur_keys; i++) {
        if (g_cur_keys[i].col <= col) hit = i;
        else break;
    }
    if (hit < 0) return base;
    *out = *base;
    out->key_root = g_cur_keys[hit].key_root;
    out->key_alter = g_cur_keys[hit].key_alter;
    out->fifths = g_cur_keys[hit].fifths;
    out->is_minor = g_cur_keys[hit].is_minor;
    out->chord_follow = g_cur_keys[hit].chord_follow;
    return out;
}

/* 辅助:若 |a 后紧跟空白与 tempo (如 |a tempo / |A tempo), 将其并入同一管道记号 */
static int extend_atempo_token(const char *s, int len, int bar_idx, int tok_end) {
    if (tok_end - bar_idx != 2) return tok_end;
    char c1 = s[bar_idx + 1];
    if (c1 != 'a' && c1 != 'A') return tok_end;
    int p = tok_end;
    while (p < len && (s[p] == ' ' || s[p] == '\t')) p++;
    if (p == tok_end || p + 5 > len) return tok_end;
    if (tolower((unsigned char)s[p]) == 't' && tolower((unsigned char)s[p + 1]) == 'e' &&
        tolower((unsigned char)s[p + 2]) == 'm' && tolower((unsigned char)s[p + 3]) == 'p' &&
        tolower((unsigned char)s[p + 4]) == 'o') {
        int q = p + 5;
        if (q < len && s[q] == '.') q++;
        if (q == len || s[q] == ' ' || s[q] == '\t' || s[q] == '|' || s[q] == '\\' || s[q] == '}')
            return q;
    }
    return tok_end;
}

static int mcols_from_meter(int beats, int beat_type) {
    int bt = beat_type > 0 ? beat_type : 4;
    int mc = (16 * beats) / bt;
    return mc > 0 ? mc : 1;
}

static int accu_from_beat_type(int beat_type) {
    if (beat_type > 0 && 16 % beat_type == 0) {
        int a = 16 / beat_type;
        return a > 0 ? a : 1;
    }
    return 1;
}

static int group_avail_cols(int col, const GroupState *gs) {
    if (g_ncur_segs > 0 && g_cur_segs)
        return avail_cols_at(g_cur_segs, g_ncur_segs, col);
    int mcols = mcols_from_meter(gs->beats > 0 ? gs->beats : 4,
                                 gs->beat_type > 0 ? gs->beat_type : 4);
    int r = mcols - (col >= 0 ? col % mcols : 0);
    return r > 0 ? r : mcols;
}

/* 单个音符最大延续列数: 精确 2 个完整小节(v1.1 规范约束)。
 * 恒定拍号下等于 2*mcols(如 4/4=32 列、3/4=24 列、6/8=24 列);
 * 中途换拍时按两完整小节精确累计(非拍首起音按第 3 小节同比例收束)。 */
static int group_max_note_cols(int col, const GroupState *gs) {
    if (col < 0) col = 0;
    if (g_ncur_segs > 0 && g_cur_segs) {
        int mc0 = mcols_at(g_cur_segs, g_ncur_segs, col);
        int off0 = off_of(g_cur_segs, g_ncur_segs, col);
        int m0_rem = avail_cols_at(g_cur_segs, g_ncur_segs, col);
        int m1_len = avail_cols_at(g_cur_segs, g_ncur_segs, col + m0_rem);
        if (off0 <= 0) {
            int tot = m0_rem + m1_len;
            return tot > 0 ? tot : 1;
        }
        int m2_len = avail_cols_at(g_cur_segs, g_ncur_segs, col + m0_rem + m1_len);
        int tail = mc0 > 0 ? (off0 * m2_len + mc0 / 2) / mc0 : off0;
        if (tail > m2_len) tail = m2_len;
        int tot = m0_rem + m1_len + tail;
        return tot > 0 ? tot : 1;
    }
    int mcols = mcols_from_meter(gs->beats > 0 ? gs->beats : 4,
                                 gs->beat_type > 0 ? gs->beat_type : 4);
    return mcols > 0 ? (2 * mcols) : 32;
}

static int group_beat_type_at(int col, const GroupState *gs) {
    if (g_ncur_segs > 0 && g_cur_segs) {
        int bt = g_cur_segs[0].beat_type;
        for (int i = 0; i < g_ncur_segs; i++)
            if (col >= g_cur_segs[i].start_col) bt = g_cur_segs[i].beat_type;
        if (bt > 0) return bt;
    }
    return gs->beat_type > 0 ? gs->beat_type : 4;
}

/* 精确时值换算:tick@D(K = D/60)。dur_den>1 的音按「组身份 grp_id +
 * 组内序 grp_ord」做累计差分(使用 int64_t 避免大素数等分溢出)。 */
static int note_tick_at(const Note *nt, int K) {
    if (nt->dur_den > 1) {
        int64_t N = nt->dur_num > 0 ? nt->dur_num
                    : (nt->dur_tick > 0 ? nt->dur_tick : (int64_t)nt->dur * 15);
        int64_t q = nt->grp_ord > 0 ? nt->grp_ord : 0;
        int64_t K64 = K > 0 ? K : 1;
        int64_t d = (N * K64 * (q + 1)) / nt->dur_den - (N * K64 * q) / nt->dur_den;
        if (N > 0 && d < 1) d = 1;
        if (d > INT_MAX) d = INT_MAX;
        return (int)d;
    }
    if (nt->dur_tick > 0) {
        int64_t d = (int64_t)nt->dur_tick * (int64_t)(K > 0 ? K : 1);
        return d > INT_MAX ? INT_MAX : (int)d;
    }
    int64_t d = (int64_t)nt->dur * 15 * (int64_t)(K > 0 ? K : 1);
    return d > INT_MAX ? INT_MAX : (int)d;
}

/* 输出用户提供的 XML 文本。谱面中的歌词、标题和方向文字可以含有
 * &, <, > 以及引号；统一在唯一出口转义，避免生成不可解析的 XML。 */
static void write_xml_escaped(FILE *fp, const char *s, int attribute) {
    if (!s) return;
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        switch (*p) {
        case '&': fputs("&amp;", fp); break;
        case '<': fputs("&lt;", fp); break;
        case '>': fputs("&gt;", fp); break;
        case '"': if (attribute) fputs("&quot;", fp); else fputc('"', fp); break;
        case '\'' : if (attribute) fputs("&apos;", fp); else fputc('\'', fp); break;
        default: fputc(*p, fp); break;
        }
    }
}

/* ========================== 行扫描 ========================== */

enum { IT_NOTE, IT_REST, IT_MARK, IT_EQ, IT_SEG_PIPE, IT_SEG_BACK, IT_COPY, IT_IGNORE, IT_HOLD };

/* 是否「音乐事件 kind」(会产生音符/休止/时值) */
static int item_is_music_event(int kind) {
    return kind == IT_HOLD || kind == IT_NOTE || kind == IT_REST || kind == IT_MARK ||
           kind == IT_EQ || kind == IT_COPY;
}

typedef struct {
    int  kind;
    int  col, end;        /* 起止列(乐曲区坐标) */
    int  degree, alter, shift;
    int  mark_idx;
    char mark_arg[16];
    char *text;           /* 段原文(段类) */
    int  seg_subdiv;      /* 段内 text 相对 col 的列偏移(通常为 1) */
    int  ovr_bass[8];     /* H_6 / H_46:逐位存储覆盖低音位置 */
    int  ovr_bass_n;
    char temp_acc[32];    /* x@|3-6-7-4+ / x@|E-A-B-F+ 临时绝对变音 */
    int  no_lyric;        /* 大跨度裸括号 (...) 内音符不附着歌词 */
    int  clear_fixed;     /* 行内 ~ 还原记号: 取消声部固定变音 |@[...] */
} Item;

typedef struct {
    Item *it; int n, cap;
} ItemList;

static void il_push(ItemList *l, Item v) {
    if (l->n >= l->cap) { l->cap = l->cap ? l->cap * 2 : 64;
                          l->it = (Item *)realloc(l->it, l->cap * sizeof(Item)); }
    l->it[l->n++] = v;
}

/* 判断标记名:1~4 字符(不含 A~G,首尾不得为数字,中间允许数字),
 * 支持最长前缀回退(紧排 XY 依次匹配 X 与 Y)与乐器级作用域优先查找。 */
static int match_mark_scoped(const GroupState *gs, const char *s, const char *scope_id,
                             int *len_out, int *idx_out, char *arg_out) {
    if (!is_mark_letter(s[0])) return 0;
    int maxl = 0;
    while (maxl < 4 && (is_mark_letter(s[maxl]) || isdigit((unsigned char)s[maxl]))) maxl++;
    int idx = -1, matched_len = 0;
    for (int try_len = maxl; try_len >= 1; try_len--) {
        if (isdigit((unsigned char)s[try_len - 1])) continue;
        int cand = find_mark_def_scoped(gs, s, try_len, s[try_len] == '(', scope_id);
        if (cand >= 0) { idx = cand; matched_len = try_len; break; }
    }
    if (idx < 0) return 0;
    int used = matched_len;
    char arg[16] = {0};
    if (gs->defs[idx].param && s[matched_len] == '(') {      /* 参数化调用 X(3) */
        int j = matched_len + 1, k = 0;
        while (s[j] && s[j] != ')' && k < 15) arg[k++] = s[j++];
        arg[k] = '\0';
        if (s[j] == ')') used = j + 1;
    }
    *len_out = used; *idx_out = idx;
    if (arg_out) strcpy(arg_out, arg);
    return 1;
}

/* H_6 / H_46:标记调用后跟 _digits → 逐位写入 ovr_bass[],返回位数 */
static int match_mark_chord_override(const char *s, int used, int ovr_bass[8], int *end_out) {
    if (s[used] != '_') return 0;
    int j = used + 1, bn = 0;
    while (isdigit((unsigned char)s[j]) && bn < 8) { ovr_bass[bn++] = s[j] - '0'; j++; }
    if (bn <= 0) return 0;
    *end_out = j;
    return bn;
}

/* x@|3-6-7-4+ / x@|E-A-B-F+:调用处临时绝对变音 */
static int match_mark_temp_acc(const char *s, int used, char out[32], int *end_out) {
    if (s[used] != '@' || s[used + 1] != '|') return 0;
    int j = used + 2, k = 0;
    while (s[j] && s[j] != ' ' && s[j] != '\t' && s[j] != '|' && s[j] != '\\' && k < 31)
        out[k++] = s[j++];
    out[k] = '\0';
    if (k <= 0) return 0;
    *end_out = j;
    return 1;
}

/* 前后是否均为英文字母(ASCII A-Z/a-z):歌词词汇中的符号
 * (如 it's / rock-'n'-roll)不视为机动记号/段起始符 */
static int flanked_by_letters(const char *m, int i, int len) {
    if (i <= 0 || i + 1 >= len) return 0;
    int p = (unsigned char)m[i - 1], q = (unsigned char)m[i + 1];
    return ((p >= 'a' && p <= 'z') || (p >= 'A' && p <= 'Z')) &&
           ((q >= 'a' && q <= 'z') || (q >= 'A' && q <= 'Z'));
}

/* 扫描乐曲区为条目序列(内部字节偏移版本，支持递归括号展开) */
static void scan_items_scoped_bytes(const char *m, int len, const GroupState *gs,
                                    const char *scope_id, ItemList *out) {
    int i = 0;
    while (i < len) {
        char c = m[i];
        if (c == ' ' || c == '\t') { i++; continue; }

        /* ---- 段:| 与 \ ---- */
        if (c == '|') {
            int j = i + 1;
            if (j >= len || m[j] == ' ' || m[j] == '\t' || m[j] == '|') { i++; continue; } /* 空段或闭合竖线 */
            while (j < len && m[j] != ' ' && m[j] != '\t' && m[j] != '|' && m[j] != '\\') j++;
            j = extend_atempo_token(m, len, i, j);
            Item it; memset(&it, 0, sizeof(it));
            it.kind = IT_SEG_PIPE; it.col = i; it.end = j;
            it.text = (char *)malloc((size_t)(j - i) + 1);
            memcpy(it.text, m + i + 1, (size_t)(j - i - 1)); it.text[j - i - 1] = '\0';
            it.seg_subdiv = 1;  /* text 相对 col 跳过 1 字节 '|' */
            il_push(out, it);
            i = j; continue;
        }
        if (c == '\\') {
            if (flanked_by_letters(m, i, len)) { i++; continue; }   /* 歌词词汇 */
            int j = i + 1;
            if (j >= len) { i++; continue; }
            if (m[j] == ' ' || m[j] == '\\') {                   /* \ … \ 单独符号区间 */
                int k = j;
                while (k < len && m[k] != '\\') k++;
                Item it; memset(&it, 0, sizeof(it));
                it.kind = IT_SEG_BACK; it.col = i; it.end = (k < len) ? k + 1 : len;
                it.text = (char *)malloc((size_t)(k - j) + 1);
                memcpy(it.text, m + j, (size_t)(k - j)); it.text[k - j] = '\0';
                it.seg_subdiv = 1;
                il_push(out, it);
                i = (k < len) ? k + 1 : len;
                continue;
            }
            while (j < len && m[j] != ' ' && m[j] != '\\') j++;
            /* 若遇闭合 '\'(如 \.\ 单独符号区间),消费闭合 '\' 避免吞掉后续正文 */
            int has_close = (j < len && m[j] == '\\');
            Item it; memset(&it, 0, sizeof(it));
            it.kind = IT_SEG_BACK; it.col = i; it.end = has_close ? j + 1 : j;
            it.text = (char *)malloc((size_t)(j - i) + 1);
            memcpy(it.text, m + i + 1, (size_t)(j - i - 1)); it.text[j - i - 1] = '\0';
            it.seg_subdiv = 1;
            il_push(out, it);
            i = it.end; continue;
        }

        /* ---- @lN 行复制 / @lN^±M 平行和声 ---- */
        if (c == '@' && i + 1 < len && m[i + 1] == 'l') {
            int j = i + 2, num = 0;
            while (j < len && isdigit((unsigned char)m[j])) { num = num * 10 + (m[j] - '0'); j++; }
            Item it; memset(&it, 0, sizeof(it));
            it.kind = IT_COPY; it.col = i; it.end = j; it.degree = num;
            if (j < len && m[j] == '^') {                       /* 平行和声:^+3 / ^-3 */
                int sgn = 1, v = 0;
                j++;
                if (j < len && m[j] == '+') { sgn = 1; j++; }
                else if (j < len && m[j] == '-') { sgn = -1; j++; }
                while (j < len && isdigit((unsigned char)m[j])) { v = v * 10 + (m[j] - '0'); j++; }
                it.shift = sgn * v;                  /* shift = 方向×度数 */
                it.end = j;
            }
            il_push(out, it);
            i = j; continue;
        }

        /* ---- 事件 ---- */
        Item it; memset(&it, 0, sizeof(it)); it.col = i; it.mark_idx = -1;

        if (is_event_digit(c)) {
            it.kind = IT_NOTE; it.degree = c - '0';
            i++;
            while (i < len && (is_acc_suffix(m[i]) || is_oct_suffix(m[i]))) {
                char s = m[i];
                if (s == '+') it.alter++;
                else if (s == '-') it.alter--;
                else if (s == '~') { it.alter = 0; it.clear_fixed = 1; }
                else if (s == '*' || s == '\'') it.shift++;
                else if (s == '.') it.shift--;          /* '.' = 后缀:降一个八度组(A1) */
                i++;
            }
            it.end = i;
            il_push(out, it); continue;
        }
        if (c == '0') {
            it.kind = IT_REST; i++; it.end = i;
            il_push(out, it); continue;
        }
        if (c == '(') {                                   /* (/) / (n+) / (n.') / 参数重复 / 大跨度裸括号 */
            int close = i + 1;
            while (close < len && m[close] != ')') close++;
            int end = (close < len) ? close + 1 : len;
            int inner_len = close - (i + 1);
            /* (/) 占位符(rule.md §4.1):跳过 */
            if (inner_len == 1 && m[i + 1] == '/') { i = end; continue; }
            /* 检查是否为单音括号:数字 + 仅 + - ~ * ' . 后缀 */
            int is_single = 0, dg = 0, al = 0, sh = 0, cf = 0;
            if (inner_len >= 1 && isdigit((unsigned char)m[i + 1]) && m[i + 1] != '0') {
                is_single = 1; dg = m[i + 1] - '0';
                for (int j = i + 2; j < close; j++) {
                    char s = m[j];
                    if (s == '+') al++;
                    else if (s == '-') al--;
                    else if (s == '~') { al = 0; cf = 1; }
                    else if (s == '*' || s == '\'') sh++;
                    else if (s == '.') sh--;
                    else { is_single = 0; break; }
                }
            }
            /* 仅当前一个条目为「参数化」标记调用时,(5+) 视为同标记再次调用 */
            if (is_single && dg > 0 && out->n > 0 &&
                out->it[out->n - 1].kind == IT_MARK &&
                out->it[out->n - 1].mark_idx >= 0 &&
                gs->defs[out->it[out->n - 1].mark_idx].param != 0) {
                Item it2 = out->it[out->n - 1];
                it2.col = i; it2.end = end; it2.ovr_bass_n = 0; it2.temp_acc[0] = '\0';
                int k2 = 0;
                for (int t = i + 1; t < close && k2 < 15; t++) it2.mark_arg[k2++] = m[t];
                it2.mark_arg[k2] = '\0';
                il_push(out, it2);
                i = end; continue;
            }
            if (is_single && dg > 0) {
                it.kind = IT_NOTE; it.degree = dg; it.alter = al; it.shift = sh; it.clear_fixed = cf; it.end = end;
                il_push(out, it);
                i = end; continue;
            }
            /* 大跨度裸括号 ( ... )(rule.md 附录 B-8):展开内部事件并标记 no_lyric=1,不吞音 */
            if (close < len && inner_len > 0) {
                ItemList sub; memset(&sub, 0, sizeof(sub));
                scan_items_scoped_bytes(m + i + 1, inner_len, gs, scope_id, &sub);
                int has_ev = 0;
                for (int t = 0; t < sub.n; t++)
                    if (item_is_music_event(sub.it[t].kind)) { has_ev = 1; break; }
                if (has_ev) {
                    if (g_verbose)
                        fprintf(stderr, "提示:列%d..%d 裸括号段含 %d 条目,已保留且标记不分配歌词\n",
                                i, end, sub.n);
                    for (int t = 0; t < sub.n; t++) {
                        sub.it[t].col += i + 1;
                        sub.it[t].end += i + 1;
                        sub.it[t].no_lyric = 1;
                        il_push(out, sub.it[t]);
                    }
                } else {
                    for (int t = 0; t < sub.n; t++) free(sub.it[t].text);
                }
                free(sub.it);
            }
            i = end;
            continue;
        }
        if (c == '{') {                                   /* 柱式和弦:{135} / {13-} */
            int j = i + 1;
            while (j < len && m[j] != '}') j++;
            it.kind = IT_NOTE; it.degree = 100;           /* 特殊标:和弦体在 text */
            it.text = (char *)malloc((size_t)(j - i));
            memcpy(it.text, m + i + 1, (size_t)(j - i - 1)); it.text[j - i - 1] = '\0';
            it.end = (j < len) ? j + 1 : len;
            il_push(out, it);
            i = it.end; continue;
        }
        if (c == '[') {                                   /* [123] / [~123] 等分(保留 0/后缀/{..}) */
            int j = i + 1, nt = 0;
            while (j < len && m[j] == '~') { nt++; j++; }
            int bstart = j;
            while (j < len && m[j] != ']') j++;
            int blen = j - bstart;
            /* 统计有效单位数:数字/0/{..} */
            int cnt = 0;
            for (int k = bstart; k < j; ) {
                if (m[k] == '{') {
                    cnt++;
                    while (k < j && m[k] != '}') k++;
                    if (k < j) k++;
                } else if (m[k] == '0' || is_event_digit(m[k])) {
                    cnt++; k++;
                    while (k < j && (is_acc_suffix(m[k]) || is_oct_suffix(m[k]))) k++;
                } else k++;
            }
            if (cnt > 0 && blen > 0) {
                it.kind = IT_NOTE; it.degree = 400;       /* 等分:alter=单位数,shift=~ 数 */
                it.alter = cnt; it.shift = nt;
                it.text = (char *)malloc((size_t)blen + 1);
                memcpy(it.text, m + bstart, (size_t)blen); it.text[blen] = '\0';
                it.end = (j < len) ? j + 1 : len;
                il_push(out, it);
            }
            i = (j < len) ? j + 1 : len;
            continue;
        }
        if (c == '=') {                                   /* = 段 */
            int j = i;
            while (j < len && m[j] == '=') j++;
            it.kind = IT_EQ; it.end = j; it.degree = j - i;    /* degree = 等号个数 */
            il_push(out, it);
            i = j; continue;
        }
        if (c == '%') {                                   /* % / %% 连音组头 */
            int j = i + 1, dbl = 0;
            if (j < len && m[j] == '%') { dbl = 1; j++; }   /* %% = 8 列组 */
            /* 单 % 默认 4 列(三连音);紧跟 5~7 音时按规则原文(A3)扩展为 8 列组 */
            it.kind = IT_NOTE;
            it.degree = dbl ? 201 : 200;
            it.end = dbl ? j : i + 1;
            il_push(out, it);
            i = it.end;
            continue;
        }
        if (c == '\'' || c == '*' || c == '.' || c == '+' || c == '-' || c == '~') {
            if (flanked_by_letters(m, i, len)) { i++; continue; }   /* 歌词词汇 */
            /* 行内孤立符号:作用于相邻事件 */
            it.kind = IT_IGNORE; it.alter = (c == '+') ? 1 : (c == '-') ? -1 : 0;
            it.degree = (int)(unsigned char)c;             /* 保存原字符 */
            it.end = i + 1;
            il_push(out, it);
            i++; continue;
        }
        if (c == '>' && i + 1 < len && isdigit((unsigned char)m[i + 1])) {  /* 谱内音区前缀 >4| */
            int j = i + 1, v = 0;
            while (j < len && isdigit((unsigned char)m[j])) { v = v * 10 + (m[j] - '0'); j++; }
            if (j < len && m[j] == '|') j++;   /* 消费 >4| 尾部竖线,防止 |123 误判为下指机动段 */
            it.kind = IT_IGNORE; it.degree = (int)'>'; it.alter = v; it.end = j;
            il_push(out, it);
            i = j; continue;
        }
        if (c == '_' && !(out->n && out->it[out->n - 1].kind == IT_MARK &&
                          i + 1 < len && isdigit((unsigned char)m[i + 1]))) {
            /* A hold consumes exactly one cell. Never eat following note digits. */
            it.kind = IT_HOLD; it.end = ++i;
            il_push(out, it); continue;
        }
        if (c == '_' && i + 1 < len && isdigit((unsigned char)m[i + 1])) {
            /* 标记调用之后的 _n / _46 = 同标记再次调用 + 根音位置覆盖
             * (X _6 _46 → X X_6 X_46);普通数字行由上面的延音分支处理 */
            int j = i + 1, ob[8], bn = 0;
            while (j < len && isdigit((unsigned char)m[j]) && bn < 8) { ob[bn++] = m[j] - '0'; j++; }
            if (bn > 0 && out->n > 0 && out->it[out->n - 1].kind == IT_MARK) {
                Item it2 = out->it[out->n - 1];
                it2.col = i; it2.end = j;
                memcpy(it2.ovr_bass, ob, (size_t)bn * sizeof(int));
                it2.ovr_bass_n = bn;
                il_push(out, it2);
            }
            i = j; continue;
        }
        if (isalpha((unsigned char)c)) {
            int ml = 0, mi = -1; char arg[16] = {0};
            if (match_mark_scoped(gs, m + i, scope_id, &ml, &mi, arg)) {
                it.kind = IT_MARK; it.mark_idx = mi; strcpy(it.mark_arg, arg);
                it.end = i + ml;
                int e2 = 0;
                int bn = match_mark_chord_override(m + i, ml, it.ovr_bass, &e2);
                if (bn > 0) { it.ovr_bass_n = bn; ml = e2; it.end = i + ml; }
                if (match_mark_temp_acc(m + i, ml, it.temp_acc, &e2)) {
                    ml = e2; it.end = i + ml;
                }
                il_push(out, it);
                i = it.end; continue;
            }
            if (toupper((unsigned char)c) >= 'A' && toupper((unsigned char)c) <= 'G') {
                it.kind = IT_NOTE; it.degree = 300;        /* 绝对音 */
                it.text = (char *)malloc(2); it.text[0] = (char)toupper((unsigned char)c); it.text[1] = 0;
                i++; it.end = i;
                il_push(out, it); continue;
            }
        }
        i++;   /* 未识别字符:跳过 */
    }
}

/* 扫描乐曲区为条目序列(将含非 ASCII 字节行的 col/end 统一映射为 UTF-8 字符列) */
static void scan_items_scoped(const char *m, int len, const GroupState *gs,
                              const char *scope_id, ItemList *out) {
    int start_n = out->n;
    scan_items_scoped_bytes(m, len, gs, scope_id, out);
    int has_non_ascii = 0;
    for (int i = 0; i < len; i++) {
        if ((unsigned char)m[i] >= 0x80) { has_non_ascii = 1; break; }
    }
    if (!has_non_ascii || out->n <= start_n) return;
    int *b2c = (int *)malloc((size_t)(len + 1) * sizeof(int));
    if (!b2c) return;
    int col = 0;
    for (int p = 0; p < len; ) {
        int ul = utf8_len_of(m + p);
        if (ul < 1 || p + ul > len) ul = 1;
        for (int z = 0; z < ul; z++) b2c[p + z] = col;
        p += ul;
        col++;
    }
    b2c[len] = col;
    for (int k = start_n; k < out->n; k++) {
        int c0 = out->it[k].col;
        int e0 = out->it[k].end;
        if (c0 >= 0 && c0 <= len) out->it[k].col = b2c[c0];
        if (e0 >= 0 && e0 <= len) out->it[k].end = b2c[e0];
    }
    free(b2c);
}

static void scan_items(const char *m, int len, const GroupState *gs, ItemList *out) {
    scan_items_scoped(m, len, gs, NULL, out);
}

/* %% 连音的 8 列窗口收集成员:把成员原始位置保留为同组列,输出时由
 * 组首的 8 列 dur 占位;组内每个音的 tick 按 n 等分。 */

static Voice *new_voice(Ctx *ctx) {
    if (ctx->nvoices >= ctx->vcap) {
        ctx->vcap = ctx->vcap ? ctx->vcap * 2 : 16;
        ctx->voices = (Voice *)realloc(ctx->voices, ctx->vcap * sizeof(Voice));
    }
    Voice *v = &ctx->voices[ctx->nvoices++];
    memset(v, 0, sizeof(*v));
    return v;
}

/* = 段单位发射:数字(+后缀) / {..} 柱式 / 0 休止 / A-G 绝对音 / % 子连音 → Note。
 * dcols = 单位的实际列宽(自动平分时 >1;格细分时为 1)。
 * num/den = 精确时值分数(@60 tick 基准;den=1 表示整数)。
 * subdiv = 格细分 k(>0 时单位 = 1 格、num = 每格分数;==0 时单位 = 内容单位)。
 * gid/ord = 精确时值差分组身份与组内序。 */
static void emit_eq_unit(Voice *v, const GroupState *gs, const char *body,
                         int lo, int hi, int col, int tick, int dcols, int tcols,
                         int num, int den, int subdiv, int gid, int ord) {
    char c = body[lo];
    if (dcols < 1) dcols = 1;
    if (tcols < 1) tcols = dcols;
    if (den < 1) den = 1;
    if (c == '%') {
        /* % 子连音:%/%% 组占 4/8 格,组内数字(+后缀)为成员(窗口内逐字符)。
         * 成员时值 = 组 tick 均分(二级差分组),D 放大后仍精确。 */
        int dbl = (lo + 1 <= hi && body[lo + 1] == '%');
        (void)subdiv;
        int digits[8], als[8], syms[8]; int nd = 0;
        for (int k = lo + (dbl ? 2 : 1); k <= hi && nd < 8; ) {
            if (body[k] >= '1' && body[k] <= '8') {
                digits[nd] = body[k] - '0';
                als[nd] = 0;
                int sh = 0;
                k++;
                while (k <= hi && (body[k] == '+' || body[k] == '-' || body[k] == '~' ||
                                   body[k] == '*' || body[k] == '\'' || body[k] == '.')) {
                    if (body[k] == '+') als[nd]++;
                    else if (body[k] == '-') als[nd]--;
                    else if (body[k] == '~') als[nd] = 0;
                    else if (body[k] == '*' || body[k] == '\'') sh++;
                    else if (body[k] == '.') sh--;
                    k++;
                }
                syms[nd] = sh > 0 ? 2 : (sh < 0 ? 1 : 0);
                nd++;
            } else {
                k++;
            }
        }
        if (nd > 0) {
            /* Keep sub-tuplet notes in the parent '=' grid grp_id so all AST/SVP/Audio/SMF/Jianpu
             * consumers advance sequentially from grpPrevEnd instead of resetting back to col*15. */
            int num_eff = num;
            int den_eff = den * nd;
            int dt_base = tick / nd, dt_rem = tick % nd;
            for (int q = 0; q < nd; q++) {
                char st; int alo; int oct;
                octave_lookup(v, gs, digits[q], syms[q], als[q], &st, &alo, &oct);
                Note nt; memset(&nt, 0, sizeof(nt));
                nt.col = col; nt.dur = (q == 0) ? dcols : 1;
                nt.dur_tick = dt_base + (q < dt_rem ? 1 : 0);
                if (nt.dur_tick < 1) nt.dur_tick = 1;
                nt.dur_num = num_eff;
                nt.dur_den = den_eff;
                nt.grp_id = gid; nt.grp_ord = q;
                nt.type_cols = tcols;
                nt.pct = 1;
                nt.source_degree = digits[q];
                nt.src_sym = (char)syms[q]; nt.src_acc = als[q];
                nt.step = st; nt.alter = alo; nt.octave = oct;
                voice_push(v, nt);
                v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
            }
        }
        return;
    }
    if (c == '0') {
        Note nt; memset(&nt, 0, sizeof(nt));
        nt.col = col; nt.dur = dcols; nt.is_rest = 1;
        nt.dur_tick = tick; nt.type_cols = tcols;
        nt.dur_num = num; nt.dur_den = den;
        nt.grp_id = gid; nt.grp_ord = ord;
        voice_push(v, nt);
        return;
    }
    if (c == '{') {
        int first = 1;
        for (int k = lo + 1; k < hi; ) {
            if (isdigit((unsigned char)body[k])) {
                int dg = body[k] - '0'; k++;
                int al = 0;
                while (k < hi && (body[k] == '+' || body[k] == '-' || body[k] == '~')) {
                    if (body[k] == '+') al++; else if (body[k] == '-') al--; else al = 0;
                    k++;
                }
                char st; int alo; int oct;
                octave_lookup(v, gs, dg, 0, al, &st, &alo, &oct);
                Note nt; memset(&nt, 0, sizeof(nt));
                nt.col = col; nt.dur = dcols; nt.is_chord = !first; first = 0;
                nt.dur_tick = tick; nt.type_cols = tcols;
                nt.dur_num = num; nt.dur_den = den;
                nt.grp_id = gid; nt.grp_ord = ord;
                nt.source_degree = dg;
                nt.src_sym = 0; nt.src_acc = al;
                nt.step = st; nt.alter = alo; nt.octave = oct;
                voice_push(v, nt);
                v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
            } else k++;
        }
        return;
    }
    if (isdigit((unsigned char)c)) {
        int dg = c - '0';
        int al = 0, sh = 0;
        for (int k = lo + 1; k <= hi; k++) {
            char t = body[k];
            if (t == '+') al++;
            else if (t == '-') al--;
            else if (t == '~') al = 0;
            else if (t == '*' || t == '\'') sh++;
            else if (t == '.') sh--;
        }
        int sym = sh > 0 ? 2 : (sh < 0 ? 1 : 0);
        char st; int alo; int oct;
        octave_lookup(v, gs, dg, sym, al, &st, &alo, &oct);
        Note nt; memset(&nt, 0, sizeof(nt));
        nt.col = col; nt.dur = dcols;
        nt.dur_tick = tick; nt.type_cols = tcols;
        nt.dur_num = num; nt.dur_den = den;
        nt.grp_id = gid; nt.grp_ord = ord;
        nt.source_degree = dg;
        nt.src_sym = (char)sym; nt.src_acc = al;
        nt.step = st; nt.alter = alo; nt.octave = oct;
        voice_push(v, nt);
        v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
        return;
    }
    if (isalpha((unsigned char)c)) {
        char st = (char)toupper((unsigned char)c);
        if (st < 'A' || st > 'G') return;
        int oct = v->anchor_oct;
        if (v->has_anchor) resolve_letter_octave(v->anchor_step, v->anchor_oct, st, &oct);
        Note nt; memset(&nt, 0, sizeof(nt));
        nt.col = col; nt.dur = dcols;
        nt.dur_tick = tick; nt.type_cols = tcols;
        nt.dur_num = num; nt.dur_den = den;
        nt.grp_id = gid; nt.grp_ord = ord;
        nt.step = st; nt.alter = 0; nt.octave = oct;
        nt.src_sym = -1;
        voice_push(v, nt);
        v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
    }
}

/* = 段格模型(rule.md 附录 B-10):
 * subdiv>0:k 个下划线 → 每列 2^k 格,内容逐单位一格;
 * 格 g 的 tick = 15 累计差分((15(g+1)>>k) − (15g>>k)),格序总和恰为整段 tick。
 * subdiv==0:自动平分——/ 分隔的段均分总时值,段内单位二次均分。 */
static void emit_eq_cells(Voice *v, const GroupState *gs, const char *body,
                          int col0, int eq_cols, int subdiv) {
    int tpc = g_divisions / 4;
    int len = (int)strlen(body);
    /* 单位切分:数字(+后缀) / {..} / 0 / A-G 字母 / % 子连音 */
    int us[512][2]; int nu = 0;
    for (int i = 0; i < len && nu < 512; ) {
        char c = body[i];
        if (c == ' ' || c == '\t' || c == '_') { i++; continue; }
        if (c == '%') {
            /* % 子连音:把组头与窗口(4/8 格)内的全部成员字符纳入 [lo, hi] */
            int start = i;
            int dbl = (i + 1 < len && body[i + 1] == '%');
            int hw = dbl ? 2 : 1;
            int span_g = dbl ? 8 : 4;
            i += hw;
            int g = span_g - hw;
            while (g > 0 && i < len) {
                if (body[i] == ' ' || body[i] == '\t') { i++; continue; }
                g--; i++;
                while (i < len && (body[i] == '+' || body[i] == '-' || body[i] == '~' ||
                                   body[i] == '*' || body[i] == '\'' || body[i] == '.')) i++;
            }
            us[nu][0] = start; us[nu][1] = i - 1; nu++;
            continue;
        }
        if (c == '{') {
            int j = i + 1;
            while (j < len && body[j] != '}') j++;
            if (j < len) { us[nu][0] = i; us[nu][1] = j; nu++; i = j + 1; }
            else { us[nu][0] = i; us[nu][1] = len - 1; nu++; i = len; }
            continue;
        }
        if (c == '0' || isdigit((unsigned char)c)) {
            /* 每个数字(+其后缀) = 一个单位(包含全部后缀到 us[nu][1]) */
            int start = i;
            i++;
            while (i < len && (body[i] == '+' || body[i] == '-' || body[i] == '~' ||
                               body[i] == '*' || body[i] == '\'' || body[i] == '.')) i++;
            us[nu][0] = start; us[nu][1] = i - 1; nu++;
            continue;
        }
        if (c == '/') {
            /* subdiv>0 时 '/' = 空格延音格(rule.md §4.5) */
            us[nu][0] = i; us[nu][1] = i; nu++; i++;
            continue;
        }
        if (isalpha((unsigned char)c) && toupper((unsigned char)c) >= 'A' &&
            toupper((unsigned char)c) <= 'G') {
            us[nu][0] = i; us[nu][1] = i; nu++; i++;
            continue;
        }
        i++;
    }
    if (nu == 0) {
        Note nt; memset(&nt, 0, sizeof(nt));
        nt.col = col0; nt.dur = eq_cols; nt.is_rest = 1;
        voice_push(v, nt);
        return;
    }
    if (subdiv > 0) {
        int ncell = eq_cols << subdiv;
        int gid = next_grp_id();
        int gpos = 0;
        int eq_start_n = v->n;
        for (int q = 0; q < nu; q++) {
            if (gpos >= ncell) {
                if (g_verbose)
                    fprintf(stderr, "警告:列%d 段内容超过 %d 格,尾部丢弃\n",
                            col0, ncell);
                break;
            }
            if (body[us[q][0]] == '/') {
                int tick = ((tpc * (gpos + 1)) >> subdiv) - ((tpc * gpos) >> subdiv);
                if (v->n > eq_start_n) {
                    int lc = v->notes[v->n - 1].col;
                    int end_col = col0 + ((gpos + 1 + (1 << subdiv) - 1) >> subdiv);
                    for (int t = v->n - 1; t >= eq_start_n; t--) {
                        if (v->notes[t].col != lc) break;
                        v->notes[t].dur_tick += tick;
                        v->notes[t].dur_num += tpc;
                        v->notes[t].grp_ord = 0;
                        if (end_col - v->notes[t].col > v->notes[t].dur)
                            v->notes[t].dur = end_col - v->notes[t].col;
                        if (!v->notes[t].is_chord) break;
                    }
                } else {
                    Note nt; memset(&nt, 0, sizeof(nt));
                    nt.col = col0 + (gpos >> subdiv); nt.dur = 1; nt.is_rest = 1;
                    nt.dur_tick = tick; nt.type_cols = 1;
                    nt.dur_num = tpc; nt.dur_den = 1 << subdiv;
                    nt.grp_id = gid; nt.grp_ord = gpos;
                    voice_push(v, nt);
                }
                gpos++;
                continue;
            }
            int is_pct = (body[us[q][0]] == '%');
            int cspan = 1;
            if (is_pct) {
                int dbl = (us[q][0] + 1 <= us[q][1] && body[us[q][0] + 1] == '%');
                cspan = dbl ? 8 : 4;
                if (gpos + cspan > ncell) cspan = ncell - gpos;
            }
            int tick = ((tpc * (gpos + cspan)) >> subdiv) - ((tpc * gpos) >> subdiv);
            int col = col0 + (gpos >> subdiv);
            int dcols = is_pct ? ((cspan + (1 << subdiv) - 1) >> subdiv) : 1;
            int num_arg = is_pct ? (cspan * tpc) : tpc;
            emit_eq_unit(v, gs, body, us[q][0], us[q][1], col, tick, dcols, 1,
                         num_arg, 1 << subdiv, subdiv, gid, gpos);
            gpos += cspan;
        }
        return;
    }
    /* 自动平分:按 / 切段,段均分总时值,段内单位二次均分 */
    int nsegs = 1;
    for (int i = 0; body[i]; i++) if (body[i] == '/') nsegs++;
    int per = eq_cols * tpc / nsegs, rem = eq_cols * tpc % nsegs;
    int s0 = 0, si = 0, seg_col = col0;
    int gid = next_grp_id(), ord_acc = 0;
    while (si < nsegs) {
        int i = s0;
        while (body[i] && body[i] != '/') i++;
        int seg_tick = per + (si < rem ? 1 : 0);
        int u2[128][2]; int n2 = 0;
        for (int k = s0; k < i && n2 < 128; ) {
            char c2 = body[k];
            if (c2 == ' ' || c2 == '\t' || c2 == '_') { k++; continue; }
            if (c2 == '{') {
                int j = k + 1;
                while (j < i && body[j] != '}') j++;
                if (j < i) { u2[n2][0] = k; u2[n2][1] = j; n2++; k = j + 1; }
                else { u2[n2][0] = k; u2[n2][1] = i - 1; n2++; k = i; }
                continue;
            }
            if (c2 == '0' || isdigit((unsigned char)c2)) {
                /* 每个数字(+其后缀) = 一个单位(包含全部后缀到 u2[n2][1]) */
                int start = k;
                k++;
                while (k < i && (body[k] == '+' || body[k] == '-' || body[k] == '~' ||
                                 body[k] == '*' || body[k] == '\'' || body[k] == '.')) k++;
                u2[n2][0] = start; u2[n2][1] = k - 1; n2++;
                continue;
            }
            if (isalpha((unsigned char)c2) && toupper((unsigned char)c2) >= 'A' &&
                toupper((unsigned char)c2) <= 'G') {
                u2[n2][0] = k; u2[n2][1] = k; n2++; k++;
                continue;
            }
            k++;
        }
        int per2 = seg_tick / (n2 ? n2 : 1), rem2 = seg_tick % (n2 ? n2 : 1);
        int seg_wid = ((eq_cols * (si + 1)) / nsegs) - ((eq_cols * si) / nsegs);
        /* 同一等分段内所有音共享统一基型 tcols,避免整列舍入导致同组音型参差(如 16th/16th/eighth) */
        int tcols_seg = 1;
        if (n2 > 0) {
            double beat_each = (double)eq_cols / (4.0 * nsegs * n2);
            int T = 16;
            for (int cand = 16; cand >= 1; cand /= 2) {
                if (4.0 / cand >= beat_each - 1e-9) { T = cand; break; }
            }
            tcols_seg = 16 / T;
        }
        for (int q = 0; q < n2; q++) {
            int t2 = per2 + (q < rem2 ? 1 : 0);
            int c2col = seg_col + (seg_wid * q) / n2;   /* 单位起点列 */
            int c2wid = ((seg_wid * (q + 1)) / n2) - ((seg_wid * q) / n2);  /* 单位列宽 */
            /* 精确分数:单位时值 = 段总 tick / (段数 × 段内单位数) */
            emit_eq_unit(v, gs, body, u2[q][0], u2[q][1], c2col, t2, c2wid, tcols_seg,
                         eq_cols * tpc, nsegs * (n2 ? n2 : 1), 0, gid, ord_acc++);
        }
        seg_col += seg_wid;
        s0 = i + 1; si++;
    }
}

/* 辅助:精确计算连音 time-modification(actual-notes / normal-notes),
 * 避免使用整除截断后的 dt/per_tick 导致 7 连音变成 30:17 / 15:8 */
static void calc_exact_tm(int total_cols, int n_notes, int type_cols,
                          int *tm_a_out, int *tm_n_out) {
    if (total_cols <= 0 || n_notes <= 0 || type_cols <= 0) {
        *tm_a_out = 0; *tm_n_out = 0; return;
    }
    int a = type_cols * n_notes;
    int b = total_cols;
    int g = gcd_int(a, b);
    a /= g; b /= g;
    if (a == b) { *tm_a_out = 0; *tm_n_out = 0; }
    else { *tm_a_out = a; *tm_n_out = b; }
}

/* 参数化标记代入:r 类标记的实参用 \x01...\x02 包裹,使其按绝对唱名消解(rule_0_3.txt:215) */
static char *subst_mark_param(const MarkDef *d, const char *arg) {
    if (!d->param || !arg || !arg[0]) return dup_str(d->content);
    size_t alen = strlen(arg);
    int wrap = d->chord_relative ? 1 : 0;
    size_t need = 1;
    for (const char *p = d->content; *p; p++)
        need += (*p == d->param) ? (alen + (wrap ? 2 : 0)) : 1;
    char *sub = (char *)malloc(need);
    size_t k = 0;
    for (const char *p = d->content; *p; p++) {
        if (*p == d->param) {
            if (wrap) sub[k++] = '\x01';
            memcpy(sub + k, arg, alen); k += alen;
            if (wrap) sub[k++] = '\x02';
        } else {
            sub[k++] = *p;
        }
    }
    sub[k] = '\0';
    return sub;
}

/* Explicit holds use a separate, lyric-free tied fragment. Grouped fragments
 * receive their exact rational duration in the same pass as pitched members. */
static void push_hold(Voice *v, const GroupState *gs, int col, int src, int span, int grouped) {
    int k = v->n - 1;
    int valid = k >= 0 && !v->notes[k].is_rest;
    if (valid) {
        int prev_end_col;
        if (v->notes[k].grp_id != 0) {
            int pgid = v->notes[k].grp_id;
            prev_end_col = v->notes[k].col + v->notes[k].dur;
            for (int j = k - 1; j >= 0 && v->notes[j].grp_id == pgid; j--) {
                int ec = v->notes[j].col + v->notes[j].dur;
                if (ec > prev_end_col) prev_end_col = ec;
            }
        } else {
            prev_end_col = v->notes[k].col + v->notes[k].dur;
        }
        int internal_grouped = (grouped && v->notes[k].col == col);
        if (!internal_grouped && prev_end_col != col) valid = 0;
    }
    if (valid) {
        int chord_lo = k;
        int prev_col = v->notes[k].col;
        int prev_gid = v->notes[k].grp_id;
        while (chord_lo > 0 &&
               v->notes[chord_lo].is_chord &&
               v->notes[chord_lo - 1].col == prev_col &&
               v->notes[chord_lo - 1].grp_id == prev_gid &&
               !v->notes[chord_lo - 1].is_rest) {
            chord_lo--;
        }
        int start = v->notes[chord_lo].tie_stop && v->notes[chord_lo].hold_limit
                    ? v->notes[chord_lo].hold_limit
                    : prev_col + group_max_note_cols(prev_col, gs);
        if (col >= start) {
            valid = 0;
        } else {
            if (!grouped && span > start - col) span = start - col;
            int cnt = k - chord_lo + 1;
            for (int off = 0; off < cnt; off++) {
                int idx = chord_lo + off;
                v->notes[idx].tie_start = 1;
                Note src_nt = v->notes[idx];
                Note part;
                memset(&part, 0, sizeof(part));
                part.tie_stop = 1;
                part.is_chord = (off > 0);
                part.hold_limit = start;
                part.source_degree = src_nt.source_degree;
                part.step = src_nt.step;
                part.octave = src_nt.octave;
                part.alter = src_nt.alter;
                part.src_sym = src_nt.src_sym;
                part.src_acc = src_nt.src_acc;
                part.src_fixed_alter = src_nt.src_fixed_alter;
                part.extra_oct = src_nt.extra_oct;
                part.no_lyric = 1;
                part.col = col;
                part.dur = span;
                part.src_col_plus1 = src + 1;
                if (off == 0 && src_nt.n_graces > 0 && src_nt.grace_kind == TYMP_GRACE_AFTER) {
                    /* 后倚音迁移到延音链末端片，避免前片 tie_start=1 吞掉后倚音 */
                    part.grace_kind = src_nt.grace_kind;
                    part.n_graces = src_nt.n_graces;
                    for (int gi3 = 0; gi3 < src_nt.n_graces; gi3++) part.graces[gi3] = src_nt.graces[gi3];
                    v->notes[idx].n_graces = 0;
                    v->notes[idx].grace_kind = TYMP_GRACE_NONE;
                }
                voice_push(v, part);
            }
            return;
        }
    }
    Note part;
    memset(&part, 0, sizeof(part));
    part.is_rest = 1;
    if (g_collect_diag) tymp_diag_push(1, g_diag_line, src, "HOLD_NO_SOURCE",
        "延音 _ 没有可延续的前音或已达到两小节上限");
    part.no_lyric = 1;
    part.col = col; part.dur = span; part.src_col_plus1 = src + 1;
    voice_push(v, part);
}

/* 把某行的条目解析为该声部的音符(时值 = 到下一事件列距;标记循环填充) */
static void row_to_voice(Ctx *ctx, const ItemList *items, Voice *v, int start_col, int skip_existing) {
    int pending_oct_base = 0;
    for (int i = 0; i < items->n; i++) {
        const Item *it = &items->it[i];
        GroupState eff_gs;
        const GroupState *gs = group_state_at_col(&ctx->gs, it->col, &eff_gs);
        if (it->kind == IT_SEG_PIPE || it->kind == IT_SEG_BACK || it->kind == IT_COPY) continue;
        if (it->kind == IT_IGNORE) {
            if (it->degree == (int)'>' && it->alter >= 1 && it->alter <= 9) {
                /* 谱内音区前缀 >n:重置本声部音区基准与锚点(下一音按首音语义落在新八度) */
                v->octave_base = it->alter;
                v->anchor_oct = it->alter;
                v->has_anchor = 0;
                pending_oct_base = it->alter;
            } else if (it->degree == (int)'@' && it->text) {
                /* 固定变音段 |@[...] / \@[...]:增量更新声部固定变音 */
                GroupState tg = *gs;
                for (int f2 = 0; f2 < 8; f2++) tg.fixed_alter[f2] = v->fixed_alter[f2];
                parse_fixed_acc(it->text, &tg);
                for (int f2 = 0; f2 < 8; f2++) v->fixed_alter[f2] = tg.fixed_alter[f2];
            }
            continue;
        }

        /* 机动段并入时:同列已有音符则跳过(本行自身事件优先) */
        if (skip_existing && it->kind != IT_IGNORE &&
            it->kind != IT_SEG_PIPE && it->kind != IT_SEG_BACK && it->kind != IT_COPY) {
            int dup = 0;
            for (int q = 0; q < v->n; q++)
                if (v->notes[q].col == it->col) { dup = 1; break; }
            if (dup) continue;
        }

        int has_next = 0;
        int next_col = start_col;                 /* 下一事件列(决定时值) */
        for (int j = i + 1; j < items->n; j++) {
            Item *nx = &items->it[j];
            if (nx->kind == IT_SEG_PIPE || nx->kind == IT_SEG_BACK) continue;
            if (nx->kind == IT_IGNORE) {
                /* 孤立 '-' = 显式终止:截断前一事件的时值(rule.md:310) */
                if (nx->degree == (int)'-') { next_col = nx->col; has_next = 1; break; }
                continue;
            }
            if (nx->kind == IT_COPY) continue;
            /* %% 组的成员事件属于同一组,不应截断组首的 8 单位时值 */
            if (it->kind == IT_NOTE && it->degree == 201) continue;
            next_col = nx->col; has_next = 1; break;
        }
        int span;
        if (!has_next) {
            /* 行尾事件:延续到小节末(含中途换拍边界) */
            span = group_avail_cols(it->col, gs);
        } else {
            span = next_col - it->col;
            if (span <= 0) span = 1;
        }
        int max_note_span = group_max_note_cols(it->col, gs);
        int note_span = span > max_note_span ? max_note_span : span;

        switch (it->kind) {
        case IT_HOLD:
            push_hold(v, gs, it->col, it->col, span, 0);
            break;
        case IT_REST: {
            Note nt; memset(&nt, 0, sizeof(nt));
            nt.col = it->col; nt.dur = span; nt.is_rest = 1;
            voice_push(v, nt);
            break;
        }
        case IT_MARK: {
            const MarkDef *d = &gs->defs[it->mark_idx];
            MarkDef dd = *d;
            dd.content = subst_mark_param(d, it->mark_arg);
            const Chord *ch = NULL;
            for (int c = gs->nchords - 1; c >= 0; c--)
                if (gs->chords[c].col <= it->col) { ch = &gs->chords[c]; break; }
            Chord dummy; memset(&dummy, 0, sizeof(dummy));
            dummy.root = gs->key_root ? gs->key_root : 'C'; dummy.root_alter = gs->key_alter;
            int cdeg[8], clet[7];
            for (int z = 0; z < 8; z++) cdeg[z] = 127;
            for (int z = 0; z < 7; z++) clet[z] = 127;
            const int *pdeg = NULL, *plet = NULL;
            if (it->temp_acc[0]) {
                parse_temp_acc_list(it->temp_acc, cdeg, clet);
                pdeg = cdeg; plet = clet;
            }
            /* 标记调用以本声部音区为基准起算,避免长段落音区累积漂移 */
            v->anchor_oct = v->octave_base; v->has_anchor = 0;
            int b4 = v->n;
            expand_mark_ex(&dd, ch ? ch : &dummy, gs, it->col, span, v, 1,
                           it->ovr_bass_n > 0 ? it->ovr_bass : NULL, it->ovr_bass_n,
                           pdeg, plet);
            for (int q = b4; q < v->n; q++) {
                v->notes[q].origin_kind = 1;
                if (it->no_lyric) v->notes[q].no_lyric = 1;
                if (!v->notes[q].is_rest && v->notes[q].dur_tick == 0) {
                    int mcap = group_max_note_cols(v->notes[q].col, gs);
                    if (v->notes[q].dur > mcap) v->notes[q].dur = mcap;
                }
            }
            free(dd.content);
            pending_oct_base = 0;
            break;
        }
        case IT_EQ: {
            if (it->degree <= 0) break;   /* 「省略中间段」的结束标记:不独立成段 */
            /* = 段:时值 = 等号个数 × 1 列(附录 B-1);替换内容来自同列机动段
             * (find_aux_for_eq 已塞入 it->text)。无配对则记为休止(告警)。 */
            int eq_cols = it->degree > 0 ? it->degree : 1;
            if (it->text && it->text[0] && it->text[0] != '[') {
                int subdiv = 0;
                const char *body = it->text;
                while (*body == '_') { subdiv++; body++; }   /* |__…:格内细分 2^k */
                if (subdiv > 3) {     /* 15 tick/列,2^3=8 格后每格不足 1 tick */
                    if (g_verbose)
                        fprintf(stderr, "警告:列%d 的细分下划线 %d 超过上限,钳到 3\n",
                                it->col, subdiv);
                    subdiv = 3;
                }
                emit_eq_cells(v, gs, body, it->col, eq_cols, subdiv);
            } else if (it->text && it->text[0] == '[') {
                /* |[...] 管道括号等分:内容按 _ 分格,n 格在段内等分 */
                const char *p = strchr(it->text, '[');
                const char *q = strchr(it->text, ']');
                if (p && q && q > p) {
                    int ncell = 1;
                    for (const char *t = p + 1; t < q; t++) if (*t == '_') ncell++;
                    char *body = (char *)malloc(q - p);
                    memcpy(body, p + 1, q - p - 1); body[q - p - 1] = '\0';
                    MarkDef tmp; memset(&tmp, 0, sizeof(tmp));
                    tmp.content = body; tmp.kind = 2;
                    const Chord *ch = NULL;
                    for (int c = gs->nchords - 1; c >= 0; c--)
                        if (gs->chords[c].col <= it->col) { ch = &gs->chords[c]; break; }
                    Chord dummy; memset(&dummy, 0, sizeof(dummy)); dummy.root = 'C';
                    /* 每格时值 = eq_cols/ncell 列(tick 粒度);整除时保持原状
                     * (逐列 15 tick),否则余数分给前 rem 格并给 tm */
                    int per_tick = eq_cols * (g_divisions / 4) / ncell;
                    int rem = eq_cols * (g_divisions / 4) % ncell;
                    int before = v->n;
                    expand_mark(&tmp, ch ? ch : &dummy, gs, it->col, eq_cols, v, 0);
                    if (rem != 0) {
                        int T3 = 16;
                        while (T3 > 1 && 4.0 / T3 < eq_cols / 4.0 / ncell - 1e-9) T3 /= 2;
                        int tcols3 = 16 / T3;
                        int tm_act3 = 0, tm_nrm3 = 0;
                        calc_exact_tm(eq_cols, ncell, tcols3, &tm_act3, &tm_nrm3);
                        int ci = 0;
                        int gid3 = next_grp_id();
                        int last_head = -1;
                        for (int k = before; k < v->n; k++) {
                            if (!v->notes[k].is_chord) {
                                v->notes[k].dur_tick = per_tick + (ci < rem ? 1 : 0);
                                if (v->notes[k].dur_tick < 1) v->notes[k].dur_tick = 1;
                                v->notes[k].dur_num = eq_cols * (g_divisions / 4);
                                v->notes[k].dur_den = ncell;
                                v->notes[k].grp_id = gid3;
                                v->notes[k].grp_ord = ci;
                                v->notes[k].type_cols = tcols3;
                                v->notes[k].tm_actual = tm_act3;
                                v->notes[k].tm_normal = tm_nrm3;
                                if (tm_act3 > 0 && ci == 0) v->notes[k].tuplet_pos |= 1;
                                last_head = k;
                                ci++;
                            }
                        }
                        if (tm_act3 > 0 && last_head >= before) v->notes[last_head].tuplet_pos |= 2;
                    }
                    free(body);
                } else {
                    Note nt; memset(&nt, 0, sizeof(nt));
                    nt.col = it->col; nt.dur = eq_cols; nt.is_rest = 1;
                    voice_push(v, nt);
                }
            } else {
                Note nt; memset(&nt, 0, sizeof(nt));
                nt.col = it->col; nt.dur = eq_cols; nt.is_rest = 1;
                voice_push(v, nt);
            }
            break;
        }
        case IT_NOTE:
        default: {
            if (it->degree == 100) {              /* 柱式和弦 {..} */
                int first = 1;
                for (const char *p = it->text; *p; ) {
                    if (isdigit((unsigned char)*p)) {
                        int dg = *p - '0'; p++;
                        int al = 0, sh = 0, cf = 0;
                        while (*p && (is_acc_suffix(*p) || is_oct_suffix(*p))) {
                            if (*p == '+') al++; else if (*p == '-') al--;
                            else if (*p == '~') { al = 0; cf = 1; }
                            else if (*p == '*' || *p == '\'') sh++; else if (*p == '.') sh--;
                            p++;
                        }
                        int sym = sh > 0 ? 2 : (sh < 0 ? 1 : 0);
                        int extra = (sh > 1) ? (sh - 1) : ((sh < -1) ? (sh + 1) : 0);
                        int fa = cf ? 0 : v->fixed_alter[dg == 8 ? 1 : dg];
                        char st; int alo; int oct;
                        octave_lookup(v, gs, dg, sym, al + fa, &st, &alo, &oct);
                        oct += extra;
                        Note nt; memset(&nt, 0, sizeof(nt));
                        nt.col = it->col; nt.dur = note_span; nt.is_chord = !first; first = 0;
                        nt.source_degree = dg;
                        nt.src_sym = (char)sym; nt.extra_oct = extra; nt.src_acc = al;
                        nt.src_fixed_alter = fa;
                        nt.clear_fixed = cf;
                        nt.src_oct_base = (!nt.is_chord) ? pending_oct_base : 0;
                        nt.no_lyric = it->no_lyric;
                        nt.step = st; nt.alter = alo;
                        nt.octave = oct;
                        voice_push(v, nt);
                        v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
                        pending_oct_base = 0;
                    } else if (isalpha((unsigned char)*p) &&
                               toupper((unsigned char)*p) >= 'A' &&
                               toupper((unsigned char)*p) <= 'G') {
                        /* 柱式内绝对音(补全副本物化的 {ABC} 形式) */
                        char st = (char)toupper((unsigned char)*p); p++;
                        int al = 0, sh = 0;
                        while (*p && (is_acc_suffix(*p) || is_oct_suffix(*p))) {
                            if (*p == '+') al++; else if (*p == '-') al--;
                            else if (*p == '~') al = 0;
                            else if (*p == '*' || *p == '\'') sh++; else if (*p == '.') sh--;
                            p++;
                        }
                        int oct = v->anchor_oct;
                        if (v->has_anchor)
                            resolve_letter_octave(v->anchor_step, v->anchor_oct, st, &oct);
                        oct += sh;
                        Note nt; memset(&nt, 0, sizeof(nt));
                        nt.col = it->col; nt.dur = note_span; nt.is_chord = !first; first = 0;
                        nt.source_degree = 0;
                        nt.src_sym = -1;
                        nt.step = st; nt.alter = al;
                        nt.octave = oct;
                        voice_push(v, nt);
                        v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
                    } else p++;
                }
            } else if (it->degree == 200 || it->degree == 201) {
                /* % / %% 连音组(硬上限规范):
                 * - %% = 8 列硬窗口 [c0, c0+8) (头宽 2, pct=2);
                 * - 单 % 默认 4 列硬窗口 [c0, c0+4) (头宽 1, pct=1, 1 拍三连音);
                 *   仅当严格落在 [c0+1, c0+8) 内的紧邻连续音符达到 5~7 个时,
                 *   扩展为 8 列硬窗口 [c0, c0+8) (2 拍 5/6/7 连音);
                 * - 严禁因行内后缀顺延撑破窗口:从第 9 个位置(col >= c0+8)起
                 *   一律不再属于该连音组,4 格窗口同样在第 5 格(col >= c0+4)截断。 */
                int is_dbl = (it->degree == 201);
                int c0 = it->col;
                int span_t = is_dbl ? 8 : 4;
                if (!is_dbl) {
                    int consec = 0, prev_end = it->end;
                    for (int t = i + 1; t < items->n && consec < 7; t++) {
                        Item *nx = &items->it[t];
                        if (nx->col >= c0 + 8) break;
                        if (nx->col != prev_end) break;
                        int ok = (nx->kind == IT_NOTE && ((nx->degree >= 1 && nx->degree <= 8) ||
                                  nx->degree == 300 || nx->degree == 100)) ||
                                 nx->kind == IT_REST || nx->kind == IT_HOLD;
                        if (!ok) break;
                        consec++;
                        prev_end = (nx->end > nx->col) ? nx->end : (nx->col + 1);
                    }
                    if (consec >= 5 && consec <= 7) span_t = 8;
                }
                int idxs[64]; int nid = 0;
                int j = i + 1;
                int max_members = span_t - (is_dbl ? 2 : 1);
                while (j < items->n && nid < 64 &&
                       items->it[j].col < c0 + span_t) {
                    Item *nx = &items->it[j];
                    if ((nx->kind == IT_NOTE && ((nx->degree >= 1 && nx->degree <= 8) ||
                         nx->degree == 300 || nx->degree == 100)) ||
                        nx->kind == IT_REST || nx->kind == IT_HOLD ||
                        (is_dbl && nx->kind == IT_MARK)) {
                        if (nid >= max_members) break;
                        idxs[nid++] = j;
                    } else if (nx->kind != IT_IGNORE) break;
                    j++;
                }
                int win_end = c0 + span_t;
                if (nid == 0) {
                    if (g_verbose) fprintf(stderr, "警告:列%d 的%s连音组窗口内无成员\n",
                                           c0, is_dbl ? "%%" : "%");
                    break;
                }
                int n2 = nid;
                int gid = next_grp_id();
                int total = span_t * (g_divisions / 4);
                int dt2 = total / n2, rem2 = total % n2;
                int T2 = 16;
                while (T2 > 1 && 4.0 / T2 < span_t / 4.0 / n2 - 1e-9) T2 /= 2;
                int tcols2 = 16 / T2;
                int tm_a2 = 0, tm_n2 = 0;
                calc_exact_tm(span_t, n2, tcols2, &tm_a2, &tm_n2);
                int pct_tag = is_dbl ? 2 : 1;
                int split_rests = 0;
                for (int q = 0; q < nid; q++) {
                    Item *nx = &items->it[idxs[q]];
                    int before2 = v->n;
                    if (nx->kind == IT_HOLD) {
                        push_hold(v, gs, c0, nx->col, 1, 1);
                    } else if (nx->kind == IT_REST) {
                        Note nt; memset(&nt, 0, sizeof(nt));
                        nt.col = c0; nt.dur = 1; nt.is_rest = 1;
                        voice_push(v, nt);
                    } else if (nx->kind == IT_MARK) {
                        const MarkDef *d2 = &gs->defs[nx->mark_idx];
                        MarkDef dd = *d2;
                        dd.content = subst_mark_param(d2, nx->mark_arg);
                        const Chord *ch = NULL;
                        for (int c2 = gs->nchords - 1; c2 >= 0; c2--)
                            if (gs->chords[c2].col <= c0) { ch = &gs->chords[c2]; break; }
                        Chord dummy; memset(&dummy, 0, sizeof(dummy));
                        dummy.root = gs->key_root ? gs->key_root : 'C'; dummy.root_alter = gs->key_alter;
                        expand_mark_ex(&dd, ch ? ch : &dummy, gs, c0, 1, v, 1,
                                       nx->ovr_bass_n > 0 ? nx->ovr_bass : NULL, nx->ovr_bass_n,
                                       NULL, NULL);
                        free(dd.content);
                    } else if (nx->degree == 100 && nx->text) {
                        int first_c = 1;
                        for (const char *p = nx->text; *p; ) {
                            if (isdigit((unsigned char)*p) && *p != '0') {
                                int dg = *p - '0'; p++;
                                int al = 0, sh = 0, cf = 0;
                                while (*p && (is_acc_suffix(*p) || is_oct_suffix(*p))) {
                                    if (*p == '+') al++; else if (*p == '-') al--; else if (*p == '~') { al = 0; cf = 1; }
                                    else if (*p == '*' || *p == '\'') sh++; else if (*p == '.') sh--;
                                    p++;
                                }
                                int sym = sh > 0 ? 2 : (sh < 0 ? 1 : 0);
                                int extra = (sh > 1) ? (sh - 1) : ((sh < -1) ? (sh + 1) : 0);
                                int fa = cf ? 0 : v->fixed_alter[dg == 8 ? 1 : dg];
                                char st; int alo; int oct;
                                octave_lookup(v, gs, dg, sym, al + fa, &st, &alo, &oct);
                                oct += extra;
                                Note nt; memset(&nt, 0, sizeof(nt));
                                nt.col = c0; nt.dur = 1; nt.is_chord = !first_c; first_c = 0;
                                nt.source_degree = dg; nt.src_sym = (char)sym; nt.extra_oct = extra;
                                nt.src_acc = al; nt.src_fixed_alter = fa;
                                nt.clear_fixed = cf;
                                nt.no_lyric = nx->no_lyric;
                                nt.step = st; nt.alter = alo; nt.octave = oct;
                                voice_push(v, nt);
                                v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
                            } else p++;
                        }
                    } else if (nx->degree == 300) {
                        char st = nx->text ? nx->text[0] : 'C';
                        int oct = v->anchor_oct;
                        if (v->has_anchor)
                            resolve_letter_octave(v->anchor_step, v->anchor_oct, st, &oct);
                        Note nt; memset(&nt, 0, sizeof(nt));
                        nt.col = c0; nt.dur = 1;
                        nt.source_degree = 0; nt.src_sym = -1;
                        nt.no_lyric = nx->no_lyric;
                        nt.step = st; nt.alter = nx->alter; nt.octave = oct;
                        voice_push(v, nt);
                        v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
                    } else {
                        int dg = nx->degree;
                        int fa = (!nx->clear_fixed && dg >= 1 && dg <= 7) ? v->fixed_alter[dg] : 0;
                        int sym = nx->shift > 0 ? 2 : (nx->shift < 0 ? 1 : 0);
                        int extra = (nx->shift > 1) ? (nx->shift - 1) : ((nx->shift < -1) ? (nx->shift + 1) : 0);
                        char st; int alo; int oct;
                        octave_lookup(v, gs, dg, sym, nx->alter + fa, &st, &alo, &oct);
                        oct += extra;
                        Note nt; memset(&nt, 0, sizeof(nt));
                        nt.col = c0; nt.dur = 1;
                        nt.source_degree = dg;
                        nt.src_sym = (char)sym; nt.extra_oct = extra;
                        nt.src_acc = nx->alter; nt.src_fixed_alter = fa;
                        nt.clear_fixed = nx->clear_fixed;
                        nt.src_oct_base = (q == 0) ? pending_oct_base : 0;
                        nt.no_lyric = nx->no_lyric;
                        nt.step = st; nt.alter = alo; nt.octave = oct;
                        voice_push(v, nt);
                        v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
                        pending_oct_base = 0;
                    }
                    for (int k2 = before2; k2 < v->n; k2++) {
                        v->notes[k2].dur_tick = dt2 + (q < rem2 ? 1 : 0);
                        if (v->notes[k2].dur_tick < 1) v->notes[k2].dur_tick = 1;
                        v->notes[k2].dur_num = total;
                        v->notes[k2].dur_den = n2;
                        v->notes[k2].grp_id = gid;
                        v->notes[k2].grp_ord = q + split_rests;
                        v->notes[k2].type_cols = tcols2;
                        v->notes[k2].tm_actual = tm_a2;
                        v->notes[k2].tm_normal = tm_n2;
                        v->notes[k2].pct = pct_tag;
                        v->notes[k2].src_col_plus1 = nx->col + 1;
                        if (tm_a2 > 0 && !v->notes[k2].is_chord) {
                            if (q == 0) v->notes[k2].tuplet_pos |= 1;
                            if (q == nid - 1) v->notes[k2].tuplet_pos |= 2;
                        }
                    }
                    /* A held member can straddle the two-bar limit. Split off a rest
                     * in the same rational timebase so subsequent attacks stay put. */
                    if (nx->kind == IT_HOLD && v->n > before2) {
                        Note *h = &v->notes[before2];
                        int left = h->tie_stop ? (h->hold_limit - c0) * (g_divisions / 4) * n2 - q * total : 0;
                        if (h->tie_stop && left < total) {
                            Note rest = *h;
                            rest.is_rest = 1;
                            rest.tie_start = rest.tie_stop = rest.hold_limit = 0;
                            rest.step = rest.source_degree = rest.alter = rest.octave = 0;
                            rest.src_acc = rest.src_fixed_alter = rest.src_sym = rest.extra_oct = 0;
                            if (left <= 0) {
                                if (before2 > 0) v->notes[before2 - 1].tie_start = 0;
                                *h = rest;
                            } else {
                                int ticks = (h->hold_limit - c0) * (g_divisions / 4)
                                          - q * dt2 - (q < rem2 ? q : rem2);
                                h->dur_num = left;
                                h->dur_tick = ticks;
                                h->tuplet_pos &= 1;
                                rest.dur_num -= left;
                                rest.dur_tick -= ticks;
                                rest.tuplet_pos &= 2;
                                rest.grp_ord++;
                                split_rests++;
                                voice_push(v, rest);
                            }
                        }
                    }
                    if (q == 0 && v->n > before2) v->notes[before2].dur = span_t;  /* 组宽推进 cursor */
                }
                /* 连音自动延续:窗口结束后到下一事件列的空白由组末音延长占满 */
                int next_ev = -1;
                for (int z = j; z < items->n; z++) {
                    Item *nx = &items->it[z];
                    if (nx->kind == IT_SEG_PIPE || nx->kind == IT_SEG_BACK) continue;
                    if (nx->kind == IT_IGNORE) {
                        if (nx->degree == (int)'-') { next_ev = nx->col; break; }
                        continue;
                    }
                    if (nx->kind == IT_COPY) continue;
                    next_ev = nx->col; break;
                }
                if (next_ev < 0) {
                    next_ev = c0 + group_avail_cols(c0, gs);
                }
                int ext = next_ev - win_end;
                int max_ext = group_max_note_cols(win_end, gs) - (n2 > 0 ? (span_t / n2) : 0);
                if (max_ext < 1) max_ext = 1;
                if (ext > max_ext) ext = max_ext;
                if (v->n && v->notes[v->n - 1].hold_limit && ext > v->notes[v->n - 1].hold_limit - win_end)
                    ext = v->notes[v->n - 1].hold_limit - win_end;
                if (ext > 0 && v->n > 0 && !v->notes[v->n - 1].is_rest) {
                    Note last = v->notes[v->n - 1];
                    v->notes[v->n - 1].tie_start = 1;
                    Note extn = last;
                    extn.col = win_end;
                    extn.dur = ext;
                    /* 延长片为整列时值,dur_tick 置 0 以便 write_note_series 拆分为合法音型 */
                    extn.dur_tick = 0;
                    extn.type_cols = ext;
                    extn.tm_actual = extn.tm_normal = 0;
                    extn.tuplet_pos = 0;
                    extn.dur_num = 0; extn.dur_den = 0;
                    extn.grp_id = 0; extn.grp_ord = 0;
                    extn.pct = 0;
                    extn.src_col_plus1 = -1;
                    extn.tie_start = 0; extn.tie_stop = 1; extn.no_lyric = 1;
                    extn.is_chord = 0;
                    voice_push(v, extn);
                }
                i = (j > i + 1) ? j - 1 : i;
            } else if (it->degree == 400) {       /* [..] 等分(支持 0 休止 / 后缀 / {..} 柱式) */
                int n = it->alter > 0 ? it->alter : 1;
                int beats = 1 + it->shift;
                int bt_cur = group_beat_type_at(it->col, gs);
                int per_beat_cols = (bt_cur > 0 && 16 % bt_cur == 0)
                                    ? 16 / bt_cur : 4;
                int cols = beats * per_beat_cols;
                int per_tick = cols * (g_divisions / 4) / n;
                int rem_t = cols * (g_divisions / 4) % n;
                int T = 16;
                double d = cols / 4.0 / n;
                for (int cand = 16; cand >= 1; cand /= 2) {
                    if (4.0 / cand >= d - 1e-9) { T = cand; break; }
                }
                int tcols = 16 / T;
                int tm_act2 = 0, tm_nrm2 = 0;
                calc_exact_tm(cols, n, tcols, &tm_act2, &tm_nrm2);
                int gid2 = next_grp_id();
                int k = 0;
                const char *btext = it->text ? it->text : "";
                for (const char *p = btext; *p && k < n; ) {
                    int b4 = v->n;
                    int mem_src_col = it->col + 1 + it->shift + (int)(p - btext);
                    if (*p == '{') {
                        p++;
                        int first_c = 1;
                        while (*p && *p != '}') {
                            if (is_event_digit(*p)) {
                                int dg = *p - '0'; p++;
                                int al = 0, sh = 0, cf = 0;
                                while (*p && (is_acc_suffix(*p) || is_oct_suffix(*p))) {
                                    if (*p == '+') al++; else if (*p == '-') al--; else if (*p == '~') { al = 0; cf = 1; }
                                    else if (*p == '*' || *p == '\'') sh++; else if (*p == '.') sh--;
                                    p++;
                                }
                                int sym = sh > 0 ? 2 : (sh < 0 ? 1 : 0);
                                int extra = (sh > 1) ? (sh - 1) : ((sh < -1) ? (sh + 1) : 0);
                                int fa = cf ? 0 : v->fixed_alter[dg == 8 ? 1 : dg];
                                char st; int alo; int oct;
                                octave_lookup(v, gs, dg, sym, al + fa, &st, &alo, &oct);
                                oct += extra;
                                Note nt; memset(&nt, 0, sizeof(nt));
                                nt.col = it->col; nt.dur = cols; nt.is_chord = !first_c; first_c = 0;
                                nt.source_degree = dg; nt.src_sym = (char)sym; nt.extra_oct = extra;
                                nt.src_acc = al; nt.src_fixed_alter = fa;
                                nt.no_lyric = it->no_lyric;
                                nt.step = st; nt.alter = alo; nt.octave = oct;
                                voice_push(v, nt);
                                v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
                            } else p++;
                        }
                        if (*p == '}') p++;
                    } else if (*p == '0') {
                        Note nt; memset(&nt, 0, sizeof(nt));
                        nt.col = it->col; nt.dur = cols; nt.is_rest = 1;
                        voice_push(v, nt);
                        p++;
                    } else if (is_event_digit(*p)) {
                        int dg = *p - '0'; p++;
                        int al = 0, sh = 0, cf = 0;
                        while (*p && (is_acc_suffix(*p) || is_oct_suffix(*p))) {
                            if (*p == '+') al++; else if (*p == '-') al--; else if (*p == '~') { al = 0; cf = 1; }
                            else if (*p == '*' || *p == '\'') sh++; else if (*p == '.') sh--;
                            p++;
                        }
                        int sym = sh > 0 ? 2 : (sh < 0 ? 1 : 0);
                        int extra = (sh > 1) ? (sh - 1) : ((sh < -1) ? (sh + 1) : 0);
                        int fa = cf ? 0 : v->fixed_alter[dg == 8 ? 1 : dg];
                        char st; int alo; int oct;
                        octave_lookup(v, gs, dg, sym, al + fa, &st, &alo, &oct);
                        oct += extra;
                        Note nt; memset(&nt, 0, sizeof(nt));
                        nt.col = it->col; nt.dur = cols;
                        nt.source_degree = dg; nt.src_sym = (char)sym; nt.extra_oct = extra;
                        nt.src_acc = al; nt.src_fixed_alter = fa;
                        nt.clear_fixed = cf;
                        nt.src_oct_base = (k == 0) ? pending_oct_base : 0;
                        nt.no_lyric = it->no_lyric;
                        nt.step = st; nt.alter = alo; nt.octave = oct;
                        voice_push(v, nt);
                        v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
                        pending_oct_base = 0;
                    } else { p++; continue; }
                    for (int z = b4; z < v->n; z++) {
                        v->notes[z].dur_tick = per_tick + (k < rem_t ? 1 : 0);
                        if (v->notes[z].dur_tick < 1) v->notes[z].dur_tick = 1;
                        v->notes[z].dur_num = cols * (g_divisions / 4);
                        v->notes[z].dur_den = n;
                        v->notes[z].grp_id = gid2; v->notes[z].grp_ord = k;
                        v->notes[z].type_cols = tcols;
                        v->notes[z].tm_actual = tm_act2;
                        v->notes[z].tm_normal = tm_nrm2;
                        v->notes[z].src_col_plus1 = mem_src_col + 1;
                        if (tm_act2 > 0 && !v->notes[z].is_chord) {
                            if (k == 0) v->notes[z].tuplet_pos |= 1;
                            if (k == n - 1) v->notes[z].tuplet_pos |= 2;
                        }
                    }
                    k++;
                }
            } else {
                char st; int alo = 0;
                int dg = it->degree;
                Note nt; memset(&nt, 0, sizeof(nt));
                nt.col = it->col; nt.dur = note_span;
                nt.source_degree = dg;
                nt.no_lyric = it->no_lyric;
                int oct;
                if (it->degree == 300) {
                    /* 绝对音:rule.md §4.3 回退(最近、平手取下行) */
                    st = it->text[0];
                    oct = v->anchor_oct;
                    if (v->has_anchor) resolve_letter_octave(v->anchor_step, v->anchor_oct, st, &oct);
                    else oct = v->octave_base;
                    nt.step = st; nt.alter = 0;
                    nt.src_sym = -1;
                } else {
                    /* 音区表驱动:支持同向叠置 extra_oct 与固定变音快照 */
                    int sym = it->shift > 0 ? 2 : (it->shift < 0 ? 1 : 0);
                    int extra = (it->shift > 1) ? (it->shift - 1) : ((it->shift < -1) ? (it->shift + 1) : 0);
                    if (it->shift > 0) g_up_cnt++;
                    else if (it->shift < 0) g_dn_cnt++;
                    int fa = (!it->clear_fixed && dg >= 1 && dg <= 7) ? v->fixed_alter[dg] : 0;
                    octave_lookup(v, gs, dg, sym, it->alter + fa, &st, &alo, &oct);
                    oct += extra;
                    nt.step = st; nt.alter = alo;
                    nt.src_sym = (char)sym; nt.extra_oct = extra;
                    nt.src_acc = it->alter; nt.src_fixed_alter = fa;
                    nt.clear_fixed = it->clear_fixed;
                    nt.src_oct_base = pending_oct_base;
                }
                nt.octave = oct;
                voice_push(v, nt);
                v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
                pending_oct_base = 0;
            }
            break;
        }
        }
    }
}

/* ========================== direction / harmony ========================== */

/* DirEv 定义已提升至 tympImpl.h 供 JSON-AST 与 tymp2svp 共享 */

static DirEv *g_dirs = NULL;
static int    g_ndirs = 0, g_dircap = 0;
static int    g_cur_work_dir = 0;
static int    g_last_dyn_level = 5;   /* 默认力度 5 (mp, rule.md §2.4) */

static void dir_push(DirEv de) {
    if (g_ndirs >= g_dircap) {
        g_dircap = g_dircap ? g_dircap * 2 : 64;
        g_dirs = (DirEv *)realloc(g_dirs, (size_t)g_dircap * sizeof(DirEv));
    }
    g_dirs[g_ndirs++] = de;
}

/* 该列在当前作品是否有延音号(|。 / \。 / |vt / \vt)→ 挂音符 <fermata/> */
static int fermata_at(int col, int work) {
    for (int i = 0; i < g_ndirs; i++)
        if (g_dirs[i].kind == 5 && g_dirs[i].work == work && g_dirs[i].col == col) return 1;
    return 0;
}

/* 返回 1 表示识别为方向/力度/速度/延音记号,0 表示非方向记号 */
static int record_direction_ex(int col, const char *tok, GroupState *gs,
                               int work, int scope, int part_row) {
    if (!tok) return 0;
    GroupState fallback; memset(&fallback, 0, sizeof(fallback)); fallback.tempo = 120;
    GroupState *guse = gs ? gs : &fallback;
    const char *t = tok;
    int has_bar = (*t == '|' || *t == '\\');
    while (*t == '|' || *t == '\\') t++;
    /* 精确 3 字节 UTF-8 中文句号 '。' (U+3002 = E3 80 82) 或 vt → 延音号 */
    if (has_bar && (unsigned char)t[0] == 0xE3 && (unsigned char)t[1] == 0x80 &&
        (unsigned char)t[2] == 0x82) {
        DirEv de; memset(&de, 0, sizeof(de));
        de.col = col; de.kind = 5; de.work = work; de.scope = 0; de.part_row = part_row;
        dir_push(de);
        return 1;
    }
    char w[32]; int n = 0;
    while (t[n] && t[n] != ' ' && t[n] != '\t' && t[n] != '|' && t[n] != '\\' && t[n] != '}' && n < 31) {
        w[n] = t[n]; n++;
    }
    w[n] = '\0';
    if (n == 0) return 0;
    /* v1.5 支持 |a tempo / |A tempo / |atempo / |a_tempo / |a-tempo */
    {
        int is_atempo = 0;
        if (!strcmp(w, "atempo") || !strcmp(w, "atempo.") ||
            !strcmp(w, "Atempo") || !strcmp(w, "Atempo.") ||
            !strcmp(w, "a_tempo") || !strcmp(w, "a-tempo") ||
            !strcmp(w, "A_tempo") || !strcmp(w, "A-tempo")) {
            is_atempo = 1;
        } else if (n == 1 && (w[0] == 'a' || w[0] == 'A')) {
            const char *q = t + n;
            while (*q == ' ' || *q == '\t') q++;
            if (tolower((unsigned char)q[0]) == 't' && tolower((unsigned char)q[1]) == 'e' &&
                tolower((unsigned char)q[2]) == 'm' && tolower((unsigned char)q[3]) == 'p' &&
                tolower((unsigned char)q[4]) == 'o') {
                const char *qe = q + 5;
                if (*qe == '.') qe++;
                if (*qe == '\0' || *qe == ' ' || *qe == '\t' || *qe == '|' || *qe == '\\' || *qe == '}')
                    is_atempo = 1;
            }
        }
        if (is_atempo) {
            DirEv de; memset(&de, 0, sizeof(de));
            de.col = col; de.kind = 2; strcpy(de.text, "A tempo");
            de.tempo = guse->tempo > 0 ? guse->tempo : 120;
            de.tempo_kind = TYMP_DIR_TEMPO_VR;
            de.work = work; de.scope = 0;
            dir_push(de); return 1;
        }
    }
    if (!strcmp(w, "vt") || !strcmp(w, "vt.")) {
        DirEv de; memset(&de, 0, sizeof(de));
        de.col = col; de.kind = 5; de.work = work; de.scope = 0; de.part_row = part_row;
        dir_push(de);
        return 1;
    }
    int dl = parse_dynamic_level(w);
    if (dl > 0) {
        g_last_dyn_level = dl;
        DirEv de; memset(&de, 0, sizeof(de));
        de.col = col; de.kind = 3; de.level = dl;
        de.work = work; de.scope = scope; de.part_row = part_row;
        dir_push(de);
        return 1;
    }
    if (!strcmp(w, "cresc") || !strcmp(w, "cresc.") || !strcmp(w, "si+") ||
        !strcmp(w, "dim")   || !strcmp(w, "dim.")   || !strcmp(w, "si-")) {
        /* 规则:si+ 类比 vi+ 为渐强(crescendo),si- 类比 vi- 为渐弱(diminuendo) */
        const char *wn = (!strcmp(w, "dim") || !strcmp(w, "dim.") || !strcmp(w, "si-"))
                         ? "diminuendo" : "crescendo";
        DirEv de; memset(&de, 0, sizeof(de));
        de.col = col; de.kind = 4; de.work = work; de.scope = scope; de.part_row = part_row;
        strncpy(de.text, wn, 31);
        dir_push(de);
        return 1;
    }
    if (!strcmp(w, "se")) {
        DirEv de; memset(&de, 0, sizeof(de));
        de.col = col; de.kind = 4; de.work = work; de.scope = scope; de.part_row = part_row;
        strcpy(de.text, "stop");
        dir_push(de);
        return 1;
    }
    if (!strcmp(w, "sr") || !strcmp(w, "pr") || !strcmp(w, "sb") || !strcmp(w, "pb")) {
        /* 结束渐强/渐弱并回到原力度(rule.md §2.4) */
        DirEv stop; memset(&stop, 0, sizeof(stop));
        stop.col = col; stop.kind = 4; stop.work = work; stop.scope = scope; stop.part_row = part_row;
        strcpy(stop.text, "stop");
        dir_push(stop);
        DirEv rest; memset(&rest, 0, sizeof(rest));
        rest.col = col; rest.kind = 3; rest.level = g_last_dyn_level > 0 ? g_last_dyn_level : 5;
        rest.work = work; rest.scope = scope; rest.part_row = part_row;
        dir_push(rest);
        return 1;
    }
    if (!strcmp(w, "rit.") || !strcmp(w, "rit")) {
        DirEv de; memset(&de, 0, sizeof(de));
        de.col = col; de.kind = 2; strcpy(de.text, "rit."); de.tempo_kind = TYMP_DIR_TEMPO_RIT; de.work = work; de.scope = 0;
        dir_push(de); return 1;
    }
    if (!strcmp(w, "rall") || !strcmp(w, "rall.")) {
        DirEv de; memset(&de, 0, sizeof(de));
        de.col = col; de.kind = 2; strcpy(de.text, "rall."); de.tempo_kind = TYMP_DIR_TEMPO_RALL; de.work = work; de.scope = 0;
        dir_push(de); return 1;
    }
    if (!strcmp(w, "accel.") || !strcmp(w, "accel")) {
        DirEv de; memset(&de, 0, sizeof(de));
        de.col = col; de.kind = 2; strcpy(de.text, "accel."); de.tempo_kind = TYMP_DIR_TEMPO_ACCEL; de.work = work; de.scope = 0;
        dir_push(de); return 1;
    }
    if (!strcmp(w, "vi-")) {
        DirEv de; memset(&de, 0, sizeof(de));
        de.col = col; de.kind = 2; strcpy(de.text, "rit."); de.tempo_kind = TYMP_DIR_TEMPO_RIT; de.work = work; de.scope = 0;
        dir_push(de); return 1;
    }
    if (!strcmp(w, "vi+")) {
        DirEv de; memset(&de, 0, sizeof(de));
        de.col = col; de.kind = 2; strcpy(de.text, "accel."); de.tempo_kind = TYMP_DIR_TEMPO_ACCEL; de.work = work; de.scope = 0;
        dir_push(de); return 1;
    }
    if (!strcmp(w, "ve") || !strcmp(w, "ve.")) {
        DirEv de; memset(&de, 0, sizeof(de));
        de.col = col; de.kind = 2; strcpy(de.text, "a tempo (new)"); de.tempo_kind = TYMP_DIR_TEMPO_VE; de.work = work; de.scope = 0;
        dir_push(de); return 1;
    }
    if (!strcmp(w, "vr") || !strcmp(w, "vr.") || !strcmp(w, "vb.") || !strcmp(w, "vb")) {
        DirEv de; memset(&de, 0, sizeof(de));
        de.col = col; de.kind = 2; strcpy(de.text, "A tempo");
        de.tempo = guse->tempo > 0 ? guse->tempo : 120;
        de.tempo_kind = TYMP_DIR_TEMPO_VR;
        de.work = work; de.scope = 0;
        dir_push(de); return 1;
    }
    if (!strncmp(w, "vbr", 3) && isdigit((unsigned char)w[3])) {
        char *ep = NULL;
        double b = strtod(w + 3, &ep);
        if (ep != w + 3 && *ep == '\0' && b > 0) {
            DirEv de; memset(&de, 0, sizeof(de));
            de.col = col; de.kind = 1;
            de.tempo = b; de.raw_tempo = b; de.display_tempo = b;
            de.tempo_kind = TYMP_DIR_TEMPO_VBR;
            strncpy(de.text, w, 31);
            de.work = work; de.scope = 0;
            dir_push(de);
            return 1;
        }
    }
    if (!strncmp(w, "vb", 2) && isdigit((unsigned char)w[2])) {
        char *ep = NULL;
        double b = strtod(w + 2, &ep);
        if (ep != w + 2 && *ep == '\0' && b > 0) {
            DirEv de; memset(&de, 0, sizeof(de));
            de.col = col; de.kind = 1;
            de.tempo = b; de.raw_tempo = b; de.display_tempo = b;
            de.tempo_kind = TYMP_DIR_TEMPO_VB;
            strncpy(de.text, w, 31);
            de.work = work; de.scope = 0;
            dir_push(de);
            return 1;
        }
    }
    if (w[0] == 'v' && w[1] == 's' && w[2] != '\0') {
        double ra = 0, rb = 0;
        int rc = parse_tempo_ratio_mark(w, &ra, &rb);
        if (rc == 1) {
            DirEv de; memset(&de, 0, sizeof(de));
            de.col = col; de.kind = 1;
            de.tempo = 0; /* 由统一时间轴演进 Pass 按前一拍规范四分 BPM 计算 */
            de.tempo_kind = TYMP_DIR_TEMPO_VS;
            de.ratio_a = ra; de.ratio_b = rb;
            strncpy(de.text, w, 31);
            de.work = work; de.scope = 0;
            dir_push(de);
            return 1;
        }
        if (rc == -1) {
            if (g_collect_diag) {
                char msg[160];
                snprintf(msg, sizeof(msg), "比例变速记号 |%s 格式非法（应为 |vsA-B 且 A、B 均为正数，如 |vs6-4），已忽略", w);
                tymp_diag_push(1, g_diag_line, col, "TEMPO_RATIO_INVALID", msg);
            }
            return 1;
        }
    }
    return 0;
}

static void record_direction(int col, const char *tok, GroupState *gs) {
    record_direction_ex(col, tok, gs, g_cur_work_dir, 0, -1);
}

/* 扫描行内尖括号渐强/渐弱 (<   <  /  >   >, 避开 >N 音区前缀与歌词引号外文本; 按 UTF-8 字符列记 col) */
static void scan_hairpins(const char *s, int work, int scope, int part_row) {
    if (!s) return;
    int in_cresc = 0, in_dim = 0;
    int col = 0;
    for (int i = 0; s[i]; ) {
        if (s[i] == '<') {
            if (i > 0 && isalnum((unsigned char)s[i - 1])) { i++; col++; continue; }
            if (!in_cresc) {
                DirEv de; memset(&de, 0, sizeof(de));
                de.col = col; de.kind = 4; strcpy(de.text, "crescendo");
                de.work = work; de.scope = scope; de.part_row = part_row;
                dir_push(de);
                in_cresc = 1;
            } else {
                DirEv st; memset(&st, 0, sizeof(st));
                st.col = col; st.kind = 4; strcpy(st.text, "stop");
                st.work = work; st.scope = scope; st.part_row = part_row;
                dir_push(st);
                in_cresc = 0;
                int dl = parse_dynamic_level(s + i + 1);
                DirEv dy; memset(&dy, 0, sizeof(dy));
                dy.col = col; dy.kind = 3;
                dy.level = dl > 0 ? (g_last_dyn_level = dl) : (g_last_dyn_level > 0 ? g_last_dyn_level : 5);
                dy.work = work; dy.scope = scope; dy.part_row = part_row;
                dir_push(dy);
            }
            i++; col++;
        } else if (s[i] == '>') {
            if (isdigit((unsigned char)s[i + 1]) || (i > 0 && isalnum((unsigned char)s[i - 1]))) { i++; col++; continue; }
            if (!in_dim) {
                DirEv de; memset(&de, 0, sizeof(de));
                de.col = col; de.kind = 4; strcpy(de.text, "diminuendo");
                de.work = work; de.scope = scope; de.part_row = part_row;
                dir_push(de);
                in_dim = 1;
            } else {
                DirEv st; memset(&st, 0, sizeof(st));
                st.col = col; st.kind = 4; strcpy(st.text, "stop");
                st.work = work; st.scope = scope; st.part_row = part_row;
                dir_push(st);
                in_dim = 0;
                int dl = parse_dynamic_level(s + i + 1);
                DirEv dy; memset(&dy, 0, sizeof(dy));
                dy.col = col; dy.kind = 3;
                dy.level = dl > 0 ? (g_last_dyn_level = dl) : (g_last_dyn_level > 0 ? g_last_dyn_level : 5);
                dy.work = work; dy.scope = scope; dy.part_row = part_row;
                dir_push(dy);
            }
            i++; col++;
        } else {
            int ul = utf8_len_of(s + i);
            if (ul < 1) ul = 1;
            i += ul;
            col++;
        }
    }
}

/* 校验 {和弦名/把位串} 避免将 {(7/8)} 等误识别为吉他把位定义 */
static int is_valid_voicing_spec(const char *nm, const char *fbuf) {
    if (!nm || !nm[0] || !fbuf || !fbuf[0]) return 0;
    const char *p = nm;
    if (*p == '#' || *p == 'b') p++;
    if (*p < 'A' || *p > 'G') return 0;
    int fl = (int)strlen(fbuf);
    if (fl < 1 || fl > 8) return 0;
    for (int i = 0; i < fl; i++) {
        char c = fbuf[i];
        int ok = (c >= '0' && c <= '9') || (c >= 'A' && c <= 'F') ||
                 (c >= 'a' && c <= 'f') || c == 'x' || c == 'X';
        if (!ok) return 0;
    }
    return 1;
}

/* 扫描整段文本中的特殊表记定义(①~⑥)与和弦把位定义({D/200232}) */
static void scan_defs_in_text(const char *s, int col_base, GroupState *gs, const char *scope_id) {
    if (!s || !gs) return;
    int i = 0, len = (int)strlen(s);
    while (i < len) {
        while (i < len && (s[i] == ' ' || s[i] == '\t')) i++;
        if (i >= len) break;
        if (s[i] == '{') {
            int j = i + 1;
            while (j < len && s[j] != '}' && s[j] != ' ' && s[j] != '\t') j++;
            if (j > i + 1 && j < len && s[j] == '}') {
                char tok[48]; int tn = j - i;
                if (tn > 47) tn = 47;
                memcpy(tok, s + i, (size_t)tn); tok[tn] = '\0';
                const char *slash = strchr(tok, '/');
                if (slash && slash > tok + 1) {
                    char nm[16]; int nl = (int)(slash - tok) - 1;
                    if (nl > 15) nl = 15;
                    memcpy(nm, tok + 1, (size_t)nl); nm[nl] = '\0';
                    const char *fr = slash + 1;
                    int fl = 0;
                    while (fr[fl] && fr[fl] != '}' && fr[fl] != ' ' && fl < 11) fl++;
                    if (fl > 0) {
                        char fbuf[12];
                        memcpy(fbuf, fr, (size_t)fl); fbuf[fl] = '\0';
                        if (is_valid_voicing_spec(nm, fbuf))
                            add_voicing_at(gs, nm, fbuf, col_base + i);
                    }
                }
            }
            i = (j < len) ? j + 1 : len;
            continue;
        }
        MarkDef d; int used = 0;
        if (parse_mark_def(s + i, &used, &d) && used > 0) {
            if (scope_id && scope_id[0]) {
                strncpy(d.scope_id, scope_id, sizeof(d.scope_id) - 1);
                d.scope_id[sizeof(d.scope_id) - 1] = '\0';
            }
            add_mark_def(gs, &d);
            i += used;
            continue;
        }
        while (i < len && s[i] != ' ' && s[i] != '\t') i++;
    }
}

static double round_bpm2(double v) {
    if (!(v > 0.0)) return 120.0;
    if (v > 100000.0) v = 100000.0;
    return (double)((long long)(v * 100.0 + 0.5)) / 100.0;
}

static void write_metronome_direction(FILE *fp, double qbpm, double display_bpm,
                                      int dotted, const char *ratio_text, int off_ticks) {
    double qb = round_bpm2(qbpm > 0 ? qbpm : 120.0);
    double db = round_bpm2(display_bpm > 0 ? display_bpm : qb);
    fprintf(fp, "      <direction>\n        <direction-type>"
                "<metronome><beat-unit>quarter</beat-unit>%s<per-minute>%.6g</per-minute></metronome>"
                "</direction-type>\n",
            dotted ? "<beat-unit-dot/>" : "", db);
    if (ratio_text && ratio_text[0]) {
        fprintf(fp, "        <direction-type><words>");
        write_xml_escaped(fp, ratio_text, 0);
        fprintf(fp, "</words></direction-type>\n");
    }
    if (off_ticks > 0) fprintf(fp, "        <offset>%d</offset>\n", off_ticks);
    fprintf(fp, "        <sound tempo=\"%.6g\"/>\n      </direction>\n", qb);
}

static void write_direction_words(FILE *fp, const TimeSeg *segs, int nsegs,
                                  int m, int work, const Voice *v, int is_first_part) {
    static const char *dyn_names[10] = { "pppp", "ppp", "pp", "p", "mp", "mf", "f", "ff", "fff", "ffff" };
    int tpc = g_divisions / 4;
    for (int i = 0; i < g_ndirs; i++) {
        const DirEv *de = &g_dirs[i];
        if (de->work != work) continue;
        if (measure_of(segs, nsegs, de->col) != m) continue;
        if (de->scope == 1 && v->is_accomp) continue;           /* 组头力度仅对旋律/和声生效 */
        if (de->scope == 2 && de->part_row != v->row_no) continue;
        int off = off_of(segs, nsegs, de->col);
        if (de->kind == 1) {
            if (!is_first_part) continue;
            if (m == 0 && off == 0) continue; /* 首小节首拍已由段首 metronome 输出 */
            write_metronome_direction(fp, de->tempo, de->display_tempo, de->tempo_dotted,
                                      de->tempo_kind == TYMP_DIR_TEMPO_VS ? de->text : NULL,
                                      off * tpc);
        } else if (de->kind == 2) {
            fprintf(fp, "      <direction>\n        <direction-type><words>");
            write_xml_escaped(fp, de->text, 0);
            fprintf(fp, "</words></direction-type>\n");
            if (off > 0) fprintf(fp, "        <offset>%d</offset>\n", off * tpc);
            if (de->tempo > 0)
                fprintf(fp, "        <sound tempo=\"%.6g\"/>\n", round_bpm2(de->tempo));
            fprintf(fp, "      </direction>\n");
        } else if (de->kind == 3 && de->level >= 1 && de->level <= 10) {
            fprintf(fp, "      <direction>\n        <direction-type><dynamics><%s/></dynamics></direction-type>\n",
                    dyn_names[de->level - 1]);
            if (off > 0) fprintf(fp, "        <offset>%d</offset>\n", off * tpc);
            fprintf(fp, "      </direction>\n");
        } else if (de->kind == 4) {
            fprintf(fp, "      <direction>\n        <direction-type><wedge type=\"%s\"/></direction-type>\n",
                    de->text);
            if (off > 0) fprintf(fp, "        <offset>%d</offset>\n", off * tpc);
            fprintf(fp, "      </direction>\n");
        }
    }
}

/* 和弦行 → <harmony>(按时间轴段 measure_of/off_of 归入小节,支持变拍;
 * v1.3: 全和弦品质 + <degree> 延伸/变化音 + /Bass 斜杠低音;
 * 兼容历史规则: maj=增三, min=减三, min7=半减七; dim7/o7=全减七 diminished-seventh) */
static void write_harmonies(FILE *fp, const Chord *cs, int cn,
                            const TimeSeg *segs, int nsegs, int m, int is_first_part) {
    if (!is_first_part || !cs) return;
    int tpc = g_divisions / 4;
    int cursor = 0;
    for (int i = 0; i < cn; i++) {
        const Chord *c = &cs[i];
        if (measure_of(segs, nsegs, c->col) != m) continue;
        if (c->is_none) continue;
        const char *kind = chord_musicxml_kind(c);
        int off = off_of(segs, nsegs, c->col);
        fprintf(fp, "      <harmony>\n");
        if (off > cursor)
            fprintf(fp, "        <offset>%d</offset>\n", (off - cursor) * tpc);
        cursor = off;
        fprintf(fp, "        <root><root-step>%c</root-step>", c->root);
        if (c->root_alter) fprintf(fp, "<root-alter>%d</root-alter>", c->root_alter);
        fprintf(fp, "</root>\n        <kind>%s</kind>\n", kind);
        if ((c->bass_n > 0 || c->has_slash_bass) && c->bass_step >= 'A' && c->bass_step <= 'G') {
            fprintf(fp, "        <bass><bass-step>%c</bass-step>", c->bass_step);
            if (c->bass_alter) fprintf(fp, "<bass-alter>%d</bass-alter>", c->bass_alter);
            fprintf(fp, "</bass>\n");
        }
        chord_write_musicxml_degrees(fp, c);
        fprintf(fp, "      </harmony>\n");
    }
}

/* ========================== XML 输出 ========================== */

static void write_pitch(FILE *fp, const Note *nt) {
    int oct = nt->octave;
    /* 取消硬钳制(用户确认 A4):仅保护科学八度合法范围 0..9 */
    if (oct > 9) oct = 9;
    if (oct < 0) oct = 0;
    fprintf(fp, "        <pitch><step>%c</step>", nt->step);
    if (nt->alter != 0) fprintf(fp, "<alter>%d</alter>", nt->alter);
    fprintf(fp, "<octave>%d</octave></pitch>\n", oct);
}

static void unpitched_display(int key, char *step, int *octave) {
    static const struct { int key; char step; int octave; } map[] = {
        {36,'F',4},{38,'C',5},{40,'B',4},{42,'G',5},{45,'F',5},{46,'A',5},
        {49,'B',4},{50,'A',5},{51,'F',5},{54,'F',5},{56,'G',5},{64,'C',5},
        {70,'B',4},{76,'E',5}
    };
    *step = 'F'; *octave = 4;
    for (size_t i = 0; i < sizeof(map) / sizeof(map[0]); i++)
        if (map[i].key == key) { *step = map[i].step; *octave = map[i].octave; return; }
}

/* 鼓组简谱 1..8 → GM 键位与乐器名(单一事实来源,part-list 与音符共用) */
static const struct { int key; const char *name; } kDrumSet[8] = {
    {36, "Bass Drum"}, {38, "Snare Drum"}, {42, "Closed Hi-Hat"}, {46, "Open Hi-Hat"},
    {45, "Low Tom"}, {50, "High Tom"}, {49, "Crash Cymbal"}, {51, "Ride Cymbal"}
};

static void init_voice_percussion(Voice *v) {
    if (!v) return;
    for (int i = 0; i < 8; i++) v->drum_keys[i] = kDrumSet[i].key;
    int key = v->unpitched > 0 ? v->unpitched : 36;
    unpitched_display(key, &v->display_step, &v->display_octave);
}

static void write_grace_notes_xml(FILE *fp, const Note *nt, int slash) {
    if (!nt || nt->n_graces <= 0 || g_unpitched_part) return;
    const char *gtype = (nt->n_graces > 1) ? "16th" : "eighth";
    for (int i = 0; i < nt->n_graces; i++) {
        const GraceNote *gn = &nt->graces[i];
        int oct = gn->octave;
        if (oct < 0) oct = 0;
        if (oct > 9) oct = 9;
        fprintf(fp, "      <note>\n");
        if (slash) fprintf(fp, "        <grace slash=\"yes\"/>\n");
        else fprintf(fp, "        <grace/>\n");
        fprintf(fp, "        <pitch><step>%c</step>", (gn->step >= 'A' && gn->step <= 'G') ? gn->step : 'C');
        if (gn->alter != 0) fprintf(fp, "<alter>%d</alter>", gn->alter);
        fprintf(fp, "<octave>%d</octave></pitch>\n", oct);
        fprintf(fp, "        <voice>1</voice>\n");
        fprintf(fp, "        <type>%s</type>\n", gtype);
        if (!step_is_diatonic(g_fifths, gn->step, gn->alter)) {
            const char *an = gn->alter >= 2 ? "double-sharp" : (gn->alter == 1 ? "sharp" : (gn->alter == -1 ? "flat" : (gn->alter <= -2 ? "flat-flat" : "natural")));
            fprintf(fp, "        <accidental>%s</accidental>\n", an);
        }
        if (nt->n_graces > 1) {
            if (i == 0) fprintf(fp, "        <beam number=\"1\">begin</beam>\n");
            else if (i == nt->n_graces - 1) fprintf(fp, "        <beam number=\"1\">end</beam>\n");
            else fprintf(fp, "        <beam number=\"1\">continue</beam>\n");
        }
        fprintf(fp, "      </note>\n");
    }
}

static void write_note(FILE *fp, const Note *nt, int dur_ticks, int type_cols,
                       const char *lyric, int tie_start, int tie_stop) {
    const char *tname; int dot;
    int tm_a = nt->tm_actual, tm_n = nt->tm_normal;
    if (nt->dur_den > 1 && nt->tm_actual == 0 && nt->dur_num > 0) {
        /* 非连音精确分数时值(细分格/自动平分):按分数决定音型 */
        fraction_to_type(nt->dur_num, nt->dur_den, type_cols,
                         &tname, &dot, &tm_a, &tm_n);
    } else {
        dur_to_type(type_cols, &tname, &dot);
    }

    /* MusicXML 不允许休止带延音端点；调用方的拆分逻辑仍可传入
     * 原始标记，但在最终输出边界统一清零。 */
    if (nt->is_rest) { tie_start = 0; tie_stop = 0; }

    /* 前倚音(短倚音/长倚音): 仅在主音首个延音片 (!tie_stop) 前输出 */
    if (!nt->is_rest && !tie_stop && nt->n_graces > 0 &&
        (nt->grace_kind == TYMP_GRACE_ACCIACCATURA || nt->grace_kind == TYMP_GRACE_APPOGGIATURA)) {
        write_grace_notes_xml(fp, nt, nt->grace_kind == TYMP_GRACE_ACCIACCATURA);
    }

    fprintf(fp, "      <note>\n");
    if (nt->is_chord) fprintf(fp, "        <chord/>\n");
    if (nt->is_rest) {
        fprintf(fp, "        <rest/>\n");
    } else if (g_unpitched_part) {
        fprintf(fp, "        <unpitched><display-step>%c</display-step><display-octave>%d</display-octave></unpitched>\n",
                g_display_step, g_display_octave);
    } else {
        write_pitch(fp, nt);
    }
    fprintf(fp, "        <duration>%d</duration>\n", dur_ticks);
    if (tie_start) fprintf(fp, "        <tie type=\"start\"/>\n");
    if (tie_stop)  fprintf(fp, "        <tie type=\"stop\"/>\n");
    if (g_note_instrument && !nt->is_rest)
        fprintf(fp, "        <instrument id=\"%s\"/>\n", g_note_instrument);
    fprintf(fp, "        <voice>1</voice>\n");
    fprintf(fp, "        <type>%s</type>\n", tname);
    if (dot) fprintf(fp, "        <dot/>\n");
    if (tm_a > 0) {
        fprintf(fp, "        <time-modification><actual-notes>%d</actual-notes>"
                    "<normal-notes>%d</normal-notes></time-modification>\n",
                tm_a, tm_n);
    }
    if (!nt->is_rest && !g_unpitched_part && !step_is_diatonic(g_fifths, nt->step, nt->alter)) {
        const char *acc_name = "natural";
        if (nt->alter >= 2) acc_name = "double-sharp";
        else if (nt->alter == 1) acc_name = "sharp";
        else if (nt->alter == -1) acc_name = "flat";
        else if (nt->alter <= -2) acc_name = "flat-flat";
        fprintf(fp, "        <accidental>%s</accidental>\n", acc_name);
    }
    int has_ferm = !nt->is_rest && fermata_at(nt->col, g_cur_work_dir);
    int tup_s = (tm_a > 0 && (nt->tuplet_pos & 1)) ? 1 : 0;
    int tup_e = (tm_a > 0 && (nt->tuplet_pos & 2)) ? 1 : 0;
    unsigned int om = (!nt->is_rest && !tie_stop) ? nt->ornament_mask : 0U;
    int has_orn = (om & (TYMP_ORN_TRILL | TYMP_ORN_MORDENT | TYMP_ORN_IMORDENT | TYMP_ORN_TURN | TYMP_ORN_ITURN)) != 0;
    int has_art = (om & (TYMP_ORN_STACCATO | TYMP_ORN_TENUTO | TYMP_ORN_ACCENT | TYMP_ORN_MARCATO)) != 0;
    int has_arp = (om & (TYMP_ORN_ARP_UP | TYMP_ORN_ARP_DOWN)) != 0;
    int has_gliss = (om & TYMP_ORN_GLISS) != 0;
    int stop_gliss = (g_pending_gliss && !nt->is_rest && !nt->is_chord && !tie_stop) ? 1 : 0;
    if (stop_gliss) g_pending_gliss = 0;
    if (has_gliss && !nt->is_chord) g_pending_gliss = 1;
    if (tie_start || tie_stop || has_ferm || tup_s || tup_e || has_orn || has_art || has_arp || has_gliss || stop_gliss) {
        fprintf(fp, "        <notations>\n");
        if (tie_start) fprintf(fp, "          <tied type=\"start\"/>\n");
        if (tie_stop)  fprintf(fp, "          <tied type=\"stop\"/>\n");
        if (tup_s)     fprintf(fp, "          <tuplet type=\"start\" number=\"1\"/>\n");
        if (tup_e)     fprintf(fp, "          <tuplet type=\"stop\" number=\"1\"/>\n");
        if (has_ferm)  fprintf(fp, "          <fermata/>\n");
        if (has_orn) {
            fprintf(fp, "          <ornaments>\n");
            if (om & TYMP_ORN_TRILL) {
                fprintf(fp, "            <trill-mark/>\n");
                if (nt->trill_alter == 1) fprintf(fp, "            <accidental-mark>sharp</accidental-mark>\n");
                else if (nt->trill_alter == -1) fprintf(fp, "            <accidental-mark>flat</accidental-mark>\n");
                else if (nt->trill_alter == 2) fprintf(fp, "            <accidental-mark>natural</accidental-mark>\n");
            }
            if (om & TYMP_ORN_MORDENT)  fprintf(fp, "            <inverted-mordent/>\n");
            if (om & TYMP_ORN_IMORDENT) fprintf(fp, "            <mordent/>\n");
            if (om & TYMP_ORN_TURN)     fprintf(fp, "            <turn/>\n");
            if (om & TYMP_ORN_ITURN)    fprintf(fp, "            <inverted-turn/>\n");
            fprintf(fp, "          </ornaments>\n");
        }
        if (has_art) {
            fprintf(fp, "          <articulations>\n");
            if (om & TYMP_ORN_STACCATO) fprintf(fp, "            <staccato/>\n");
            if (om & TYMP_ORN_TENUTO)   fprintf(fp, "            <tenuto/>\n");
            if (om & TYMP_ORN_ACCENT)   fprintf(fp, "            <accent/>\n");
            if (om & TYMP_ORN_MARCATO)  fprintf(fp, "            <strong-accent/>\n");
            fprintf(fp, "          </articulations>\n");
        }
        if (om & TYMP_ORN_ARP_UP)   fprintf(fp, "          <arpeggiate direction=\"up\"/>\n");
        if (om & TYMP_ORN_ARP_DOWN) fprintf(fp, "          <arpeggiate direction=\"down\"/>\n");
        if (stop_gliss) fprintf(fp, "          <glissando type=\"stop\"/>\n");
        if (has_gliss) fprintf(fp, "          <glissando type=\"start\" line-type=\"wavy\"/>\n");
        fprintf(fp, "        </notations>\n");
    }
    if (!nt->is_rest && lyric && *lyric) {
        fprintf(fp, "        <lyric number=\"1\"><syllabic>single</syllabic><text>");
        write_xml_escaped(fp, lyric, 0);
        fprintf(fp, "</text></lyric>\n");
        if (nt->lyric_ruby && nt->lyric_ruby[0]) {
            fprintf(fp, "        <lyric number=\"2\"><syllabic>single</syllabic><text>");
            write_xml_escaped(fp, nt->lyric_ruby, 0);
            fprintf(fp, "</text></lyric>\n");
        }
    } else if (!nt->is_rest && nt->tie_lyric && !nt->is_chord) {
        fprintf(fp, "        <lyric><extend/></lyric>\n");
    }
    fprintf(fp, "      </note>\n");
}

/* 写一个音:无法用单一音值表达的时值拆为延音线相连的音型系列
 * (如 6/8 的 5 拍 = 10 列 → half 8 + eighth 2);休止拆为连续休止;
 * 连音(tm)/细分 tick 音不拆。tick 按列数比例分配,末片吸收余数。 */
static void write_note_series(FILE *fp, const Note *nt, int dur_ticks, int type_cols,
                              const char *lyric, int tie_start, int tie_stop) {
    const char *tn; int dot;
    if (type_cols <= 0 || nt->tm_actual > 0 || nt->dur_tick > 0 ||
        dur_exact(type_cols, &tn, &dot)) {
        write_note(fp, nt, dur_ticks, type_cols, lyric, tie_start, tie_stop);
        return;
    }
    int rem_c = type_cols, rem_t = dur_ticks, k = 0;
    while (rem_c > 0) {
        int c2 = 0;
        for (int i = 0; kDurTable[i].name; i++)
            if (kDurTable[i].cols <= rem_c) c2 = kDurTable[i].cols;
        if (c2 <= 0) {                       /* 拆不出(不会发生):原样单音 */
            write_note(fp, nt, rem_t, rem_c, lyric, tie_start, tie_stop);
            return;
        }
        int last = (rem_c == c2);
        int t2 = last ? rem_t : c2 * rem_t / rem_c;
        int ts = 0, tstop = 0;
        if (!nt->is_rest) {
            /* 拆分延音:首片起新 start、保留原 stop;末片保留原 start、收新 stop */
            if (k == 0) { ts = 1; tstop = tie_stop; }
            else if (last) { ts = tie_start; tstop = 1; }
            else { ts = 1; tstop = 1; }
        }
        write_note(fp, nt, t2, c2, (k == 0 ? lyric : NULL), ts, tstop);
        rem_c -= c2; rem_t -= t2; k++;
    }
}

/* ================= 补全副本(.expanded.tymp)物化辅助 ================= */

/* 行头并入非空行并写出:全空行跳过;行头占行首(每行同列,列基准一致) */
static void dump_write_row_head(FILE *df, char *buf, int cap, const char *head) {
    int last = cap - 1;
    while (last >= 0 && buf[last] == ' ') last--;
    if (last < 0) return;
    for (int i = 0; head[i]; i++) buf[i] = head[i];
    for (int i = 0; i <= last; i++) fputc(buf[i], df);
    fputc('\n', df);
}

/* 动态记号线集合:在 col 列写 |n| 个记号(每行一个,不足时扩行) */
static void dump_put_marks(char ***rows, int *nr, int *rcap, int cap,
                           int col, int n, char sym) {
    if (n < 0) n = -n;
    if (col < 0 || col >= cap) return;
    for (int i = 0; i < n; i++) {
        if (i >= *nr) {
            if (i >= *rcap) {
                int nc2 = *rcap ? *rcap * 2 : 4;
                *rows = (char **)realloc(*rows, (size_t)nc2 * sizeof(char *));
                for (int t = *rcap; t < nc2; t++) (*rows)[t] = NULL;
                *rcap = nc2;
            }
            char *r = (char *)malloc((size_t)cap + 1);
            for (int t = 0; t < cap; t++) r[t] = ' ';
            r[cap] = 0;
            (*rows)[i] = r;
            *nr = i + 1;
        }
        (*rows)[i][col] = sym;
    }
}

/* 唱名级数与记号选择:模拟二次转换的度锚链(行头基准、无行内记号、
 * 固定变音为 0、clamp C3-G6),使落点 = (step, alter, octave)。
 * 返回级数(1-8),*al = 变音记号数(正 + 负 -),*octm = 八度记号数(正 ' 负 .)。
 * 首音锚点未建立时按行头基准置 octave_base(首音记号无效,八度由行头保证)。 */
static int dump_pick_degree(const Note *nt, Voice *sim, const GroupState *simg,
                            int *al, int *octm)
{
    int cand[9]; int nc = 0;
    if (nt->source_degree >= 1 && nt->source_degree <= 8) cand[nc++] = nt->source_degree;
    int sd = solm_from_step(simg, nt->step);
    int dup = 0;
    for (int t = 0; t < nc; t++) if (cand[t] == sd) dup = 1;
    if (!dup && sd >= 1 && sd <= 7) cand[nc++] = sd;
    for (int d = 1; d <= 8 && nc < 9; d++) {
        int d2 = 0;
        for (int t = 0; t < nc; t++) if (cand[t] == d) d2 = 1;
        if (!d2) cand[nc++] = d;
    }
    /* 步名唯一决定级数(键内 1-7 与字母一一对应) */
    int d = cand[0];
    for (int t = 0; t < nc; t++) {
        Voice tv = *sim;
        char st; int alo, oct;
        octave_lookup(&tv, simg, cand[t], 0, 0, &st, &alo, &oct);
        if (st == nt->step) { d = cand[t]; break; }
    }
    if (!sim->has_anchor)
        sim->octave_base = nt->octave - (d > 7 ? 1 : 0);
    Voice tv = *sim;
    char st; int alo, oct;
    octave_lookup(&tv, simg, d, 0, 0, &st, &alo, &oct);
    int octc = oct;
    *al = nt->alter - alo;
    *octm = nt->octave - octc;
    /* 新解析器语义:记号参与查表且锚点跟随最终音高——
     * 模拟链须按记号(sym)与同向叠置 extra_oct 重查落点并以其推进 */
    if (*octm != 0) {
        int sym2 = *octm > 0 ? 2 : 1;
        int ex2 = (*octm > 1) ? (*octm - 1) : ((*octm < -1) ? (*octm + 1) : 0);
        octave_lookup(&tv, simg, d, sym2, 0, &st, &alo, &oct);
        oct += ex2;
    }
    sim->anchor_step = st;
    sim->anchor_oct = oct;
    sim->has_anchor = 1;
    return d;
}

/* 判断乐器原型(或无原型时的 GM program)是否应使用低音谱号(F4) */
static int voice_uses_bass_clef(const Voice *v) {
    if (!v) return 0;
    const char *pid = v->proto_id;
    if (pid && pid[0]) {
        return !strcmp(pid, "Vc") || !strcmp(pid, "Cb") || !strcmp(pid, "BN") ||
               !strcmp(pid, "CBN") || !strcmp(pid, "TRB") || !strcmp(pid, "BTRB") ||
               !strcmp(pid, "TUBA") || !strcmp(pid, "TIMP") || !strcmp(pid, "BAS") ||
               strstr(pid, "BASS") != NULL;
    }
    int p = v->program;
    return (p >= 33 && p <= 40) || p == 43 || p == 44 || p == 48 ||
           p == 58 || p == 59 || p == 71;
}

/* 判断移调乐器 <transpose> 参数(diatonic / chromatic);非移调返回 0 */
static int proto_transpose(const char *pid, int *diat, int *chrom) {
    if (!pid || !pid[0]) return 0;
    if (!strcmp(pid, "CL") || !strcmp(pid, "TPT") || !strcmp(pid, "TPTM") || !strcmp(pid, "SSAX")) {
        *diat = -1; *chrom = -2; return 1;      /* Bb */
    }
    if (!strcmp(pid, "CLA"))  { *diat = -2; *chrom = -3; return 1; }  /* A */
    if (!strcmp(pid, "HN") || !strcmp(pid, "EH")) { *diat = -4; *chrom = -7; return 1; } /* F */
    if (!strcmp(pid, "ASAX")) { *diat = -5; *chrom = -9; return 1; }  /* Eb */
    if (!strcmp(pid, "TSAX") || !strcmp(pid, "BCL")) { *diat = -8; *chrom = -14; return 1; } /* Bb 8vb */
    if (!strcmp(pid, "BSAX")) { *diat = -12; *chrom = -21; return 1; } /* Eb 8vb */
    return 0;
}

static void write_attributes_voice(FILE *fp, const GroupState *gs, const Voice *v) {
    int kind = v ? v->kind : INS_PITCHED;
    fprintf(fp, "      <attributes>\n");
    fprintf(fp, "        <divisions>%d</divisions>\n", g_divisions);
    fprintf(fp, "        <key><fifths>%d</fifths><mode>%s</mode></key>\n",
            gs->fifths, gs->is_minor ? "minor" : "major");
    fprintf(fp, "        <time><beats>%d</beats><beat-type>%d</beat-type></time>\n",
            gs->beats, gs->beat_type);
    if (kind != INS_PITCHED)
        fprintf(fp, "        <clef><sign>percussion</sign><line>2</line></clef>\n");
    else if (voice_uses_bass_clef(v))
        fprintf(fp, "        <clef><sign>F</sign><line>4</line></clef>\n");
    else
        fprintf(fp, "        <clef><sign>G</sign><line>2</line></clef>\n");
    if (kind == INS_PITCHED && v) {
        int dt = 0, ch = 0;
        if (proto_transpose(v->proto_id, &dt, &ch))
            fprintf(fp, "        <transpose><diatonic>%d</diatonic><chromatic>%d</chromatic></transpose>\n",
                    dt, ch);
    }
    fprintf(fp, "      </attributes>\n");
}

/* ========================== 组级辅助 ========================== */

typedef struct {
    int vidx, group_idx, work;
    int beats, beat_type, fifths, is_minor;
    double tempo;
    int tempo_valid;
} VRec;

/* 把结构 id 清洗为合法 XML NCName(折叠连字符;首字符为数字时加前缀 P;空则回退) */
static void make_ncname(const char *raw, int idx, char *out, int sz) {
    int k = 0;
    for (const char *p = raw; p && *p && k < sz - 1; p++) {
        char c = *p;
        if (isalnum((unsigned char)c) || c == '_') {
            if (k == 0 && isdigit((unsigned char)c) && k < sz - 2) out[k++] = 'P';
            out[k++] = c;
        } else if (k > 0 && out[k - 1] != '-') {
            out[k++] = '-';
        }
    }
    while (k > 0 && out[k - 1] == '-') k--;
    if (k == 0) { snprintf(out, (size_t)sz, "P%d", idx); return; }
    out[k] = '\0';
}

/* 在组内各行的条目中查找与 col 同列的 | 段内容(供 = 段替换) */
/* 在组内查找能服务 target_idx 的方向段。上方 `|` 服务下方，
 * 下方 `\` 服务上方；同一列取离目标最近的一段。 */
static const char *find_aux_for_eq(ItemList *its, int n, int target_idx, int col) {
    const char *best = NULL;
    int best_dist = 1 << 30;
    for (int i = 0; i < n; i++) {
        if (i == target_idx) continue;
        int serves = (i < target_idx) ? 1 : 0;
        for (int k = 0; k < its[i].n; k++) {
            Item *it = &its[i].it[k];
            if (it->col != col || !it->text) continue;
            if ((serves && it->kind != IT_SEG_PIPE) || (!serves && it->kind != IT_SEG_BACK)) continue;
            int dist = i < target_idx ? target_idx - i : i - target_idx;
            if (dist < best_dist) { best = it->text; best_dist = dist; }
        }
    }
    return best;
}

static int row_has_eq_at(const ItemList *its, int col) {
    for (int k = 0; k < its->n; k++)
        if (its->it[k].kind == IT_EQ && its->it[k].col == col) return 1;
    return 0;
}

/* 对一个音符施加机动符号(支持同向叠置 extra_oct,不再在 rechain 中丢失) */
static void apply_aux_note(const GroupState *gs, Note *nt, char sym) {
    if (nt && nt->n_aux_marks < 8 &&
        (sym == '+' || sym == '-' || sym == '~' || sym == '\'' || sym == '*' || sym == '.')) {
        nt->aux_marks[nt->n_aux_marks++] = sym;
    }
    switch (sym) {
        case '+': nt->alter += 1;
                  if (nt->src_sym >= 0) { nt->src_acc += 1; }
                  break;
        case '-': nt->alter -= 1;
                  if (nt->src_sym >= 0) { nt->src_acc -= 1; }
                  break;
        case '~': /* 还原至当前调式自然音(取消临时变音与 |@[...] 固定变音，首音与后续音语义完全一致) */
                  if (nt->src_sym >= 0 && nt->source_degree >= 1 && nt->source_degree <= 8 && gs) {
                      char st; int alo = 0;
                      degree_to_step_oct(gs, nt->source_degree, 0, &st, &alo, NULL);
                      nt->step = st;
                      nt->alter = alo;
                      nt->src_acc = 0;
                      nt->src_fixed_alter = 0;
                      nt->clear_fixed = 1;
                  } else {
                      nt->alter = 0;
                      if (nt->src_sym >= 0) { nt->src_acc = 0; nt->src_fixed_alter = 0; }
                      nt->clear_fixed = 1;
                  }
                  break;
        case '\'':
        case '*': nt->octave += 1;
                  if (nt->src_sym == 0) nt->src_sym = 2;
                  else if (nt->src_sym == 2) nt->extra_oct += 1;
                  else if (nt->src_sym == 1) {
                      if (nt->extra_oct < 0) nt->extra_oct += 1;
                      else nt->src_sym = 0;
                  }
                  break;
        case '.': nt->octave -= 1;
                  if (nt->src_sym == 0) nt->src_sym = 1;
                  else if (nt->src_sym == 1) nt->extra_oct -= 1;
                  else if (nt->src_sym == 2) {
                      if (nt->extra_oct > 0) nt->extra_oct -= 1;
                      else nt->src_sym = 0;
                  }
                  break;
        default: break;
    }
}

static int note_src_col(const Note *nt) {
    if (!nt) return -1;
    if (nt->src_col_plus1 < 0) return -1;
    if (nt->src_col_plus1 > 0) return nt->src_col_plus1 - 1;
    return nt->col;
}

static void sync_tied_extension(Voice *v, int k) {
    if (!v || k < 0 || k + 1 >= v->n) return;
    Note *src = &v->notes[k];
    Note *dst = &v->notes[k + 1];
    if (src->tie_start && dst->tie_stop && dst->src_col_plus1 < 0 &&
        !dst->is_rest && dst->source_degree == src->source_degree) {
        dst->step = src->step;
        dst->alter = src->alter;
        dst->octave = src->octave;
        dst->src_sym = src->src_sym;
        dst->extra_oct = src->extra_oct;
        dst->src_acc = src->src_acc;
        dst->src_fixed_alter = src->src_fixed_alter;
    }
}

/* 依据主音当前音高与生效调号消解倚音簇(不污染声部主音锚点链) */
static void resolve_note_graces(const GroupState *gs, Note *nt) {
    if (!gs || !nt || nt->n_graces <= 0 || nt->is_rest) return;
    Voice tmpv;
    memset(&tmpv, 0, sizeof(tmpv));
    tmpv.octave_base = nt->octave;
    tmpv.anchor_step = nt->step ? nt->step : 'C';
    tmpv.anchor_oct = nt->octave;
    tmpv.has_anchor = 1;
    for (int i = 0; i < nt->n_graces; i++) {
        GraceNote *gn = &nt->graces[i];
        char st = 'C'; int alo = 0, oct = nt->octave;
        if (gn->degree == 300) {
            st = (gn->step >= 'A' && gn->step <= 'G') ? gn->step : 'C';
            alo = gn->is_natural ? 0 : gn->acc_mode;
            resolve_letter_octave(tmpv.anchor_step, tmpv.anchor_oct, st, &oct);
            oct += gn->oct_delta;
        } else {
            int sym = gn->oct_delta > 0 ? 2 : (gn->oct_delta < 0 ? 1 : 0);
            int extra = (gn->oct_delta > 1) ? (gn->oct_delta - 1) : ((gn->oct_delta < -1) ? (gn->oct_delta + 1) : 0);
            int acc = gn->is_natural ? 0 : gn->acc_mode;
            octave_lookup(&tmpv, gs, gn->degree, sym, acc, &st, &alo, &oct);
            if (gn->is_natural) {
                /* 显式 ~ 还原至当前调式自然音 */
                degree_to_step_oct(gs, gn->degree, 0, &st, &alo, NULL);
            }
            oct += extra;
        }
        if (oct < 0) oct = 0;
        if (oct > 9) oct = 9;
        gn->step = st;
        gn->alter = alo;
        gn->octave = oct;
        tmpv.anchor_step = st;
        tmpv.anchor_oct = oct;
    }
}

/* 机动符号施加后:从 from 起重走锚点链,使符号效果进入后续音的解析
 * (修复:①首音前有休止时不抹掉首音机动八度;②使用每音固定变音快照 src_fixed_alter;
 * ③保留同向叠置 extra_oct;④尊重谱内 >N 重置标记 src_oct_base;⑤延音片继承前音音高;⑥重算倚音)。 */
static void rechain_voice(Ctx *ctx, Voice *v, int from) {
    if (!v || from < 0 || from >= v->n) return;
    int a = from - 1;
    while (a >= 0 && v->notes[a].is_rest) a--;
    if (a < 0) {
        int first_nr = 0;
        while (first_nr < v->n && v->notes[first_nr].is_rest) first_nr++;
        if (first_nr < v->n) {
            GroupState eff0;
            const GroupState *gs0 = group_state_at_col(&ctx->gs, v->notes[first_nr].col, &eff0);
            if (v->notes[first_nr].n_graces > 0) resolve_note_graces(gs0, &v->notes[first_nr]);
            v->anchor_step = v->notes[first_nr].step;
            v->anchor_oct = v->notes[first_nr].octave;
            v->has_anchor = 1;
            from = first_nr + 1;
        } else {
            v->has_anchor = 0;
            return;
        }
    } else {
        GroupState effa;
        const GroupState *gsa = group_state_at_col(&ctx->gs, v->notes[a].col, &effa);
        if (v->notes[a].n_graces > 0) resolve_note_graces(gsa, &v->notes[a]);
        v->anchor_step = v->notes[a].step;
        v->anchor_oct = v->notes[a].octave;
        v->has_anchor = 1;
    }
    int saved_base = v->octave_base;
    for (int k = from; k < v->n; k++) {
        Note *nt = &v->notes[k];
        if (nt->is_rest) continue;
        GroupState eff_gs;
        const GroupState *gs = group_state_at_col(&ctx->gs, nt->col, &eff_gs);
        if (nt->tie_stop && (nt->src_col_plus1 < 0 || nt->hold_limit)) {
            int matched = -1, fallback = -1;
            for (int p = k - 1; p >= 0; p--) {
                if (v->notes[p].is_rest) continue;
                if (v->notes[p].col == nt->col && v->notes[p].grp_id == nt->grp_id && v->notes[p].grp_ord == nt->grp_ord) continue;
                if (v->notes[p].tie_start && v->notes[p].source_degree == nt->source_degree) {
                    matched = p;
                    break;
                }
                if (fallback < 0 && !v->notes[p].is_chord) fallback = p;
            }
            int src_p = (matched >= 0) ? matched : fallback;
            if (src_p >= 0) {
                nt->step = v->notes[src_p].step;
                nt->alter = v->notes[src_p].alter;
                nt->octave = v->notes[src_p].octave;
            }
            if (nt->n_graces > 0) resolve_note_graces(gs, nt);
            v->anchor_step = nt->step;
            v->anchor_oct = nt->octave;
            v->has_anchor = 1;
            continue;
        }
        if (nt->src_oct_base > 0) {
            v->octave_base = nt->src_oct_base;
            if (nt->n_graces > 0) resolve_note_graces(gs, nt);
            v->anchor_step = nt->step;
            v->anchor_oct = nt->octave;
            v->has_anchor = 1;
            continue;
        }
        if (nt->src_sym < 0 || nt->source_degree < 1 || nt->source_degree > 8) {
            if (nt->n_graces > 0) resolve_note_graces(gs, nt);
            v->anchor_step = nt->step;
            v->anchor_oct = nt->octave;
            continue;
        }
        int dg = nt->source_degree;
        char st; int alo, oct;
        octave_lookup(v, gs, dg, nt->src_sym, nt->src_acc + nt->src_fixed_alter, &st, &alo, &oct);
        oct += nt->extra_oct;
        if (oct < 0) oct = 0;
        if (oct > 9) oct = 9;
        nt->step = st; nt->alter = alo; nt->octave = oct;
        if (nt->n_graces > 0) resolve_note_graces(gs, nt);
        v->anchor_step = st; v->anchor_oct = oct;
    }
    v->octave_base = saved_base;
}

/* 对一个音符施加机动符号。back=1:后缀语义(作用于 col 之前最近的音,
 * 本行孤立符号 . * ' + - ~ 均为后缀);back=0:机动行语义(优先按 src_col 精确命中,
 * 兼容含行内后缀的连音组与 [...] 等分;无精确命中时再做窗口偏移与下一音回退)。 */
static void apply_aux_symbol(Ctx *ctx, Voice *v, int col, char sym, int back) {
    if (!v) return;
    if (back) {
        for (int k = v->n - 1; k >= 0; k--) {
            if (v->notes[k].is_rest || v->notes[k].is_chord) continue;
            int sc = note_src_col(&v->notes[k]);
            if (sc >= 0 && sc <= col) {
                GroupState eff_gs;
                const GroupState *gs = group_state_at_col(&ctx->gs, v->notes[k].col, &eff_gs);
                apply_aux_note(gs, &v->notes[k], sym);
                sync_tied_extension(v, k);
                rechain_voice(ctx, v, k);
                return;
            }
        }
        return;
    }
    /* Pass 1: 源码列精确命中(普通音、%/%% 连音含后缀成员、[...] 成员均可 100% 精准对应) */
    for (int k = 0; k < v->n; k++) {
        if (v->notes[k].is_rest || v->notes[k].is_chord) continue;
        int sc = note_src_col(&v->notes[k]);
        if (sc == col) {
            GroupState eff_gs;
            const GroupState *gs = group_state_at_col(&ctx->gs, v->notes[k].col, &eff_gs);
            apply_aux_note(gs, &v->notes[k], sym);
            sync_tied_extension(v, k);
            rechain_voice(ctx, v, k);
            return;
        }
    }
    /* Pass 2: 兼容无显式 src_col 的连音组窗口偏移寻址 */
    for (int k = 0; k < v->n; k++) {
        Note *g0 = &v->notes[k];
        if (g0->is_rest || g0->is_chord || g0->dur_tick <= 0 || g0->dur <= 1) continue;
        if (g0->src_col_plus1 > 0) continue;
        if (col < g0->col || col >= g0->col + g0->dur) continue;
        int hw = (g0->pct == 2) ? 2 : 1;
        int idx = col - g0->col - hw, m = k;
        while (m < v->n && v->notes[m].col == g0->col && v->notes[m].dur_tick > 0 && idx > 0) {
            m++; idx--;
        }
        if (m < v->n && v->notes[m].col == g0->col && v->notes[m].dur_tick > 0 && idx == 0) {
            GroupState eff_gs;
            const GroupState *gs = group_state_at_col(&ctx->gs, v->notes[m].col, &eff_gs);
            apply_aux_note(gs, &v->notes[m], sym);
            sync_tied_extension(v, m);
            rechain_voice(ctx, v, m);
            return;
        }
        break;
    }
    /* Pass 3: 常规后音回退 */
    int best = -1;
    for (int k = 0; k < v->n; k++) {
        if (v->notes[k].is_rest || v->notes[k].is_chord) continue;
        int sc = note_src_col(&v->notes[k]);
        if (sc < 0) sc = v->notes[k].col;
        if (sc == col) { best = k; break; }
        if (sc > col && best < 0) best = k;
    }
    if (best < 0) return;
    if (g_verbose)
        fprintf(stderr, "DBG apply %c@%d → note[%d] %c%d\n",
                sym, col, best, v->notes[best].step, v->notes[best].octave);
    {
        GroupState eff_gs;
        const GroupState *gs = group_state_at_col(&ctx->gs, v->notes[best].col, &eff_gs);
        apply_aux_note(gs, &v->notes[best], sym);
    }
    sync_tied_extension(v, best);
    rechain_voice(ctx, v, best);
}

/* 查找装饰音/倚音的目标主音下标(先精确命中 base_col, 再回退最近后续主音) */
static int find_ornament_target_note(const Voice *v, int base_col) {
    if (!v) return -1;
    for (int k = 0; k < v->n; k++) {
        if (v->notes[k].is_rest || v->notes[k].is_chord) continue;
        if (note_src_col(&v->notes[k]) == base_col) return k;
    }
    int best = -1;
    for (int k = 0; k < v->n; k++) {
        if (v->notes[k].is_rest || v->notes[k].is_chord) continue;
        int sc = note_src_col(&v->notes[k]);
        if (sc < 0) sc = v->notes[k].col;
        if (sc >= base_col) { best = k; break; }
    }
    return best;
}

/* 解析装饰音与倚音管道指令(|g3 / |g32 / |ga3 / |gp21 / |tr / |tr+ / |mord / |imord / |turn / |iturn / |arp / |arpv / |gliss / |stac / |ten / |acc / |marc) */
static int parse_and_apply_ornament(Ctx *ctx, Voice *v, const char *text, int base_col) {
    if (!ctx || !v || !text || !text[0]) return 0;
    unsigned int mask = 0;
    int tr_alt = 0;
    int gkind = TYMP_GRACE_NONE;
    const char *gseq = NULL;

    if (!strcmp(text, "tr") || !strcmp(text, "tr.")) { mask = TYMP_ORN_TRILL; }
    else if (!strcmp(text, "tr+") || !strcmp(text, "tr#")) { mask = TYMP_ORN_TRILL; tr_alt = 1; }
    else if (!strcmp(text, "tr-") || !strcmp(text, "trb")) { mask = TYMP_ORN_TRILL; tr_alt = -1; }
    else if (!strcmp(text, "tr~")) { mask = TYMP_ORN_TRILL; tr_alt = 2; }
    else if (!strcmp(text, "mord") || !strcmp(text, "mord.")) { mask = TYMP_ORN_MORDENT; }
    else if (!strcmp(text, "imord") || !strcmp(text, "imord.")) { mask = TYMP_ORN_IMORDENT; }
    else if (!strcmp(text, "turn") || !strcmp(text, "turn.")) { mask = TYMP_ORN_TURN; }
    else if (!strcmp(text, "iturn") || !strcmp(text, "iturn.")) { mask = TYMP_ORN_ITURN; }
    else if (!strcmp(text, "arp") || !strcmp(text, "arp.")) { mask = TYMP_ORN_ARP_UP; }
    else if (!strcmp(text, "arpv") || !strcmp(text, "arp-")) { mask = TYMP_ORN_ARP_DOWN; }
    else if (!strcmp(text, "gliss") || !strcmp(text, "gliss.")) { mask = TYMP_ORN_GLISS; }
    else if (!strcmp(text, "stac") || !strcmp(text, "stac.")) { mask = TYMP_ORN_STACCATO; }
    else if (!strcmp(text, "ten") || !strcmp(text, "ten.")) { mask = TYMP_ORN_TENUTO; }
    else if (!strcmp(text, "acc") || !strcmp(text, "acc.")) { mask = TYMP_ORN_ACCENT; }
    else if (!strcmp(text, "marc") || !strcmp(text, "marc.")) { mask = TYMP_ORN_MARCATO; }
    else if (text[0] == 'g' && text[1] == 'a' && text[2] != '\0' &&
             ((text[2] >= '1' && text[2] <= '8') || (text[2] >= 'A' && text[2] <= 'G'))) {
        gkind = TYMP_GRACE_APPOGGIATURA;
        gseq = text + 2;
    } else if (text[0] == 'g' && text[1] == 'p' && text[2] != '\0' &&
               ((text[2] >= '1' && text[2] <= '8') || (text[2] >= 'A' && text[2] <= 'G'))) {
        gkind = TYMP_GRACE_AFTER;
        gseq = text + 2;
    } else if (text[0] == 'g' && text[1] != '\0' &&
               ((text[1] >= '1' && text[1] <= '8') || (text[1] >= 'A' && text[1] <= 'G'))) {
        gkind = TYMP_GRACE_ACCIACCATURA;
        gseq = text + 1;
    } else {
        return 0;
    }

    int tgt = find_ornament_target_note(v, base_col);
    if (tgt < 0) return 1; /* 合法装饰音指令但同列无主音, 吞掉避免误生幽灵音 */
    Note *nt = &v->notes[tgt];
    if (mask) {
        nt->ornament_mask |= mask;
        if (mask & TYMP_ORN_TRILL) nt->trill_alter = tr_alt;
        if (mask & (TYMP_ORN_ARP_UP | TYMP_ORN_ARP_DOWN)) {
            unsigned int arp_bits = mask & (TYMP_ORN_ARP_UP | TYMP_ORN_ARP_DOWN);
            for (int c2 = tgt + 1; c2 < v->n && v->notes[c2].is_chord && v->notes[c2].col == nt->col; c2++) {
                v->notes[c2].ornament_mask |= arp_bits;
            }
        }
        return 1;
    }
    if (gkind != TYMP_GRACE_NONE && gseq) {
        GraceNote parsed[8];
        int np = 0;
        const char *p = gseq;
        while (*p && np < 8) {
            if (*p >= '1' && *p <= '8') {
                GraceNote gn; memset(&gn, 0, sizeof(gn));
                gn.degree = *p - '0';
                p++;
                while (*p) {
                    if (*p == '+' || *p == '#') { gn.is_natural = 0; if (gn.acc_mode < 2) gn.acc_mode++; p++; }
                    else if (*p == '-' || *p == 'b') { gn.is_natural = 0; if (gn.acc_mode > -2) gn.acc_mode--; p++; }
                    else if (*p == '~') { gn.is_natural = 1; gn.acc_mode = 0; p++; }
                    else if (*p == '\'' || *p == '*') { gn.oct_delta++; p++; }
                    else if (*p == '.') { gn.oct_delta--; p++; }
                    else break;
                }
                parsed[np++] = gn;
            } else if (*p >= 'A' && *p <= 'G') {
                GraceNote gn; memset(&gn, 0, sizeof(gn));
                gn.degree = 300;
                gn.step = *p;
                p++;
                while (*p) {
                    if (*p == '+' || *p == '#') { gn.is_natural = 0; if (gn.acc_mode < 2) gn.acc_mode++; p++; }
                    else if (*p == '-' || *p == 'b') { gn.is_natural = 0; if (gn.acc_mode > -2) gn.acc_mode--; p++; }
                    else if (*p == '~') { gn.is_natural = 1; gn.acc_mode = 0; p++; }
                    else if (*p == '\'' || *p == '*') { gn.oct_delta++; p++; }
                    else if (*p == '.') { gn.oct_delta--; p++; }
                    else break;
                }
                parsed[np++] = gn;
            } else {
                return 0; /* 非法倚音字符: 交回常规管道段处理 */
            }
        }
        if (np <= 0) return 0;
        /* 若后倚音挂在带 _ 延音链的音符上，顺延挂到延音链末片(确保 MusicXML 输出在尾音后) */
        Note *gtarget = nt;
        if (gkind == TYMP_GRACE_AFTER && nt->tie_start) {
            int cur_i = tgt;
            for (int k2 = tgt + 1; k2 < v->n; k2++) {
                if (v->notes[k2].is_rest || v->notes[k2].is_chord) continue;
                if (v->notes[k2].tie_stop && v->notes[k2].step == nt->step &&
                    v->notes[k2].alter == nt->alter && v->notes[k2].octave == nt->octave) {
                    cur_i = k2;
                    if (!v->notes[k2].tie_start) break;
                } else {
                    break;
                }
            }
            gtarget = &v->notes[cur_i];
        }
        gtarget->grace_kind = gkind;
        gtarget->n_graces = np;
        for (int i = 0; i < np; i++) gtarget->graces[i] = parsed[i];
        GroupState eff_gs;
        const GroupState *gs = group_state_at_col(&ctx->gs, gtarget->col, &eff_gs);
        resolve_note_graces(gs, gtarget);
        return 1;
    }
    return 0;
}

/* 一行的条目(带列偏移)应用到声部:text 为段内容(跳过开头 | 或 \) */
static void apply_segment(Ctx *ctx, Voice *v, const char *text, int base_col) {
    if (!text || !v) return;
    /* 0) 调号记号已在组预扫描中入队 KeyEv, 此处拦截防止落入 scan_items_scoped 误判为 '=' 或绝对音 A */
    if (tymp_is_keyspec_token(text)) return;
    /* 1) 机动行内的方向/力度/速度/延音记号(|pp / |s5 / |cresc / |。 / |vt / |rit. / |a tempo) */
    {
        char bar_tok[40];
        snprintf(bar_tok, sizeof(bar_tok), "|%.37s", text);
        if (record_direction_ex(base_col, bar_tok, &ctx->gs, g_cur_work_dir, 2, v->row_no))
            return;
    }
    /* 1b) 装饰音与倚音管道指令(|g3 / |g32 / |ga3 / |gp21 / |tr / |mord / |turn / |arp / |gliss / |stac / |ten / |acc / |marc) */
    if (parse_and_apply_ornament(ctx, v, text, base_col))
        return;
    /* 2) |@[...] / \@[...] 固定变音段:增量更新声部状态并同步 src_fixed_alter 快照 */
    if (text[0] == '@') {
        GroupState tmpg = ctx->gs;
        int old_fixed[8];
        for (int f2 = 0; f2 < 8; f2++) {
            old_fixed[f2] = v->fixed_alter[f2];
            tmpg.fixed_alter[f2] = v->fixed_alter[f2];
        }
        parse_fixed_acc(text, &tmpg);
        for (int k = 0; k < v->n; k++) {
            Note *nt = &v->notes[k];
            if (nt->is_rest || nt->col < base_col || nt->clear_fixed) continue;
            GroupState eff_gs;
            const GroupState *egs = group_state_at_col(&tmpg, nt->col, &eff_gs);
            int deg = solm_from_step(egs, nt->step);
            if (deg >= 1 && deg <= 7) {
                int delta = tmpg.fixed_alter[deg] - old_fixed[deg];
                nt->alter += delta;
                nt->src_fixed_alter = tmpg.fixed_alter[deg];
            }
        }
        for (int f2 = 0; f2 < 8; f2++) v->fixed_alter[f2] = tmpg.fixed_alter[f2];
        if (g_verbose) fprintf(stderr, "  固定变音段(列%d)→ 声部固定变音已更新\n", base_col);
        return;
    }
    /* 3) |>4| / \>4| 机动行音区前缀:重置 base_col 及之后音符的音区并重链 */
    if (text[0] == '>' && isdigit((unsigned char)text[1])) {
        int new_oct = atoi(text + 1);
        if (new_oct >= 1 && new_oct <= 9) {
            for (int k = 0; k < v->n; k++) {
                if (v->notes[k].is_rest || v->notes[k].col < base_col) continue;
                int hint = (v->notes[k].source_degree > 7) ? 1 : 0;
                v->notes[k].octave = new_oct + hint;
                v->notes[k].src_oct_base = new_oct;
                rechain_voice(ctx, v, k);
                break;
            }
            const char *rest = text + 1;
            while (isdigit((unsigned char)*rest)) rest++;
            if (*rest == '|') rest++;
            if (!*rest) return;
        }
    }
    char *tmp = dup_str(text);
    for (char *p = tmp; *p; p++) if (*p == '/') *p = ' ';    /* 机动行空格替代 */
    ItemList its; memset(&its, 0, sizeof(its));
    scan_items_scoped(tmp, (int)strlen(tmp), &ctx->gs, v->id, &its);
    /* text 从 m+base_col+1 拷贝(跳过了 | / \),列坐标补 +1 对齐原谱列 */
    int content_base = base_col + 1;
    for (int k = 0; k < its.n; k++) {
        Item *it = &its.it[k];
        it->col += content_base;
        if (it->end > 0) it->end += content_base;
        if (it->kind == IT_IGNORE) {
            if (it->degree == (int)'>' && it->alter >= 1 && it->alter <= 9) {
                for (int q = 0; q < v->n; q++) {
                    if (v->notes[q].is_rest || v->notes[q].col < it->col) continue;
                    v->notes[q].octave = it->alter + (v->notes[q].source_degree > 7 ? 1 : 0);
                    v->notes[q].src_oct_base = it->alter;
                    rechain_voice(ctx, v, q);
                    break;
                }
            } else {
                int target_col = it->col;
                /* 单独符号段(如 |- 或 \-\)写在目标音正上/正下方时,首列为 base_col,
                 * 若 base_col 恰有音符而 content_base 无精确音符,优先对齐 base_col */
                if (its.n == 1 && it->col == content_base) {
                    int has_at_base = 0, has_at_content = 0;
                    for (int q = 0; q < v->n; q++) {
                        if (v->notes[q].is_rest || v->notes[q].is_chord) continue;
                        int sc = note_src_col(&v->notes[q]);
                        if (sc == base_col) has_at_base = 1;
                        if (sc == content_base) has_at_content = 1;
                    }
                    if (has_at_base && !has_at_content) target_col = base_col;
                }
                apply_aux_symbol(ctx, v, target_col, (char)it->degree, 0);
            }
        }
    }
    row_to_voice(ctx, &its, v, content_base, 1);
    for (int k = 0; k < its.n; k++) free(its.it[k].text);
    free(its.it);
    free(tmp);
}

/* 辅助:判断是否为合法的平行和声度数 |M| = 7n + {3,4,5,6,8} (n>=0) */
static int is_valid_parallel_M(int M) {
    int a = M > 0 ? M : -M;
    if (a < 3) return 0;
    int r = (a - 1) % 7 + 1;
    if (r == 3 || r == 4 || r == 5 || r == 6) return 1;
    if (r == 1 && a >= 8) return 1; /* 8, 15, 22 ... */
    return 0;
}

/* 辅助:判断一行是否为源行相邻调整行(不复制歌词/和弦/结构行) */
static int row_is_plain_aux_copy(const Row *r, const GroupState *gs) {
    if (!r || !r->head || !r->music) return 0;
    if (strstr(r->head, "#timestamp") || strstr(r->head, "chords") ||
        strstr(r->head, "liric") || strstr(r->head, "lyric")) return 0;
    const char *hp = r->head;
    while (*hp == ' ' || *hp == '\t') hp++;
    if (*hp == '{' || *hp == '}') return 0;
    if (find_lyric_ctl(r->music)) return 0;
    ItemList tmp; memset(&tmp, 0, sizeof(tmp));
    scan_items(r->music, (int)strlen(r->music), gs, &tmp);
    int has_ev = 0;
    for (int i = 0; i < tmp.n; i++)
        if (item_is_music_event(tmp.it[i].kind)) { has_ev = 1; break; }
    for (int i = 0; i < tmp.n; i++) free(tmp.it[i].text);
    free(tmp.it);
    return !has_ev;
}

/* @lN 行复制 / @lN^±M 平行和声:
 * - 复制范围 [from_col, end_col):遇本行下一个显式事件或 '-' 即终止(rule.md §4.6/附录 B-2)
 * - 同时复制源行相邻调整行(不复制歌词,rule_0_3 v0.3.1 #1)
 * - M != 0:就地转换为平行和声单音轨(用户确认 A5);和弦内音走 chord_parallel_tone(a 条),
 *   非和弦内音按调号+固定变音平移 |M|-1 级(b 条),保留连音时值字段。 */
static void apply_line_copy(Ctx *ctx, Row *rows, int nlines, int src,
                            int from_col, int end_col, Voice *v, int M) {
    if (src < 1 || src > nlines) {
        if (g_verbose)
            fprintf(stderr, "警告:@l%d 行号越界(文档共 %d 行),已忽略\n", src, nlines);
        return;
    }
    if (M != 0 && !is_valid_parallel_M(M) && g_verbose) {
        fprintf(stderr, "警告:@l%d^%d 度数不在 7n+{3,4,5,6,8} 规范集合内\n", src, M);
    }
    Row *r = &rows[src - 1];
    ItemList its; memset(&its, 0, sizeof(its));
    scan_items(r->music, (int)strlen(r->music), &ctx->gs, &its);

    /* 收集源行上方/下方紧邻调整行,用于 = 段配对与机动符号复制 */
    int up_rows[8], nup = 0, dn_rows[8], ndn = 0;
    for (int u = src - 2; u >= 0 && nup < 8; u--) {
        const char *hp = rows[u].head;
        while (*hp == ' ' || *hp == '\t') hp++;
        if (*hp == '{' || *hp == '}' || strstr(rows[u].head, "#timestamp")) break;
        if (!row_is_plain_aux_copy(&rows[u], &ctx->gs)) break;
        up_rows[nup++] = u;
    }
    for (int d = src; d < nlines && ndn < 8; d++) {
        const char *hp = rows[d].head;
        while (*hp == ' ' || *hp == '\t') hp++;
        if (*hp == '{' || *hp == '}' || strstr(rows[d].head, "#timestamp")) break;
        if (!row_is_plain_aux_copy(&rows[d], &ctx->gs)) break;
        dn_rows[ndn++] = d;
    }
    /* 判断源行下方附加行是否受歌词/时间戳/和弦/组尾边界隔离(满足时裸单符号亦属源行下附加行) */
    int dn_bare_below = 1;
    if (ndn > 0) {
        int after_d = src + ndn;
        if (after_d < nlines) {
            const Row *ar = &rows[after_d];
            const char *ah = ar->head ? ar->head : "";
            while (*ah == ' ' || *ah == '\t') ah++;
            int is_bar = (*ah == '{' || *ah == '}' ||
                          ar->role == ROW_LYRIC || ar->role == ROW_CHORD || ar->role == ROW_TIMESTAMP ||
                          strstr(ar->head ? ar->head : "", "#timestamp") != NULL ||
                          strstr(ar->head ? ar->head : "", "chords") != NULL ||
                          strstr(ar->head ? ar->head : "", "liric") != NULL ||
                          strstr(ar->head ? ar->head : "", "lyric") != NULL);
            if (!is_bar) dn_bare_below = 0;
        }
    }
    ItemList up_its[8], dn_its[8];
    memset(up_its, 0, sizeof(up_its));
    memset(dn_its, 0, sizeof(dn_its));
    for (int u = 0; u < nup; u++)
        scan_items(rows[up_rows[u]].music, (int)strlen(rows[up_rows[u]].music), &ctx->gs, &up_its[u]);
    for (int d = 0; d < ndn; d++)
        scan_items(rows[dn_rows[d]].music, (int)strlen(rows[dn_rows[d]].music), &ctx->gs, &dn_its[d]);

    /* 裁剪到 [from_col, end_col) 范围 */
    int keep = 0;
    for (int q = 0; q < its.n; q++) {
        if (its.it[q].col < from_col || its.it[q].col >= end_col) {
            free(its.it[q].text);
            continue;
        }
        its.it[keep++] = its.it[q];
    }
    its.n = keep;

    /* 源行 = 段配对(从源行上下调整行查找同列 | / \) */
    for (int q = 0; q < its.n; q++) {
        if (its.it[q].kind != IT_EQ || its.it[q].degree <= 0) continue;
        int col_q = its.it[q].col;
        const char *pc = NULL;
        for (int u = 0; u < nup && !pc; u++)
            for (int t = 0; t < up_its[u].n; t++)
                if (up_its[u].it[t].kind == IT_SEG_PIPE && up_its[u].it[t].col == col_q && up_its[u].it[t].text)
                    { pc = up_its[u].it[t].text; break; }
        for (int d = 0; d < ndn && !pc; d++)
            for (int t = 0; t < dn_its[d].n; t++)
                if (dn_its[d].it[t].kind == IT_SEG_BACK && dn_its[d].it[t].col == col_q && dn_its[d].it[t].text)
                    { pc = dn_its[d].it[t].text; break; }
        if (pc) its.it[q].text = dup_str(pc);
    }

    /* 在独立临时 Voice sub 中展开复制区间与源行调整行,
     * 防止本行后续显式音符(col >= end_col)干扰 rechain_voice / apply_aux_symbol */
    Voice sub = *v;
    sub.notes = NULL; sub.n = 0; sub.cap = 0; sub.emit_floor = 0;
    int best_prev = -1, best_col = -1;
    for (int q = 0; q < v->n; q++) {
        if (!v->notes[q].is_rest && v->notes[q].col < from_col && v->notes[q].col >= best_col) {
            best_prev = q; best_col = v->notes[q].col;
        }
    }
    if (best_prev >= 0) {
        sub.anchor_step = v->notes[best_prev].step;
        sub.anchor_oct = v->notes[best_prev].octave;
        sub.has_anchor = 1;
    } else {
        sub.has_anchor = 0;
        sub.anchor_oct = v->octave_base;
    }

    row_to_voice(ctx, &its, &sub, from_col, 1);

    /* 截断跨越 end_col 的最后一个复制音符时值,避免侵入本行后续显式事件 */
    if (end_col < INT_MAX) {
        for (int q = 0; q < sub.n; q++) {
            if (sub.notes[q].col < end_col && sub.notes[q].col + sub.notes[q].dur > end_col &&
                sub.notes[q].dur_tick == 0) {
                sub.notes[q].dur = end_col - sub.notes[q].col;
            }
        }
    }

    /* 复制源行调整行的孤立符号与非 = 配对段到 sub */
    for (int u = nup - 1; u >= 0; u--) {
        for (int t = 0; t < up_its[u].n; t++) {
            Item *ai = &up_its[u].it[t];
            if (ai->col < from_col || ai->col >= end_col) continue;
            if (ai->kind == IT_SEG_PIPE && ai->text && !row_has_eq_at(&its, ai->col))
                apply_segment(ctx, &sub, ai->text, ai->col);
            else if (ai->kind == IT_IGNORE)
                apply_aux_symbol(ctx, &sub, ai->col, (char)ai->degree, 0);
        }
    }
    for (int d = 0; d < ndn; d++) {
        for (int t = 0; t < dn_its[d].n; t++) {
            Item *ai = &dn_its[d].it[t];
            if (ai->col < from_col || ai->col >= end_col) continue;
            if (ai->kind == IT_SEG_BACK && ai->text && !row_has_eq_at(&its, ai->col))
                apply_segment(ctx, &sub, ai->text, ai->col);
            else if (dn_bare_below && ai->kind == IT_IGNORE && ai->degree != (int)'>')
                apply_aux_symbol(ctx, &sub, ai->col, (char)ai->degree, 0);
        }
    }
    /* 源行自身孤立符号(不含显式终止 '-') */
    for (int q = 0; q < its.n; q++) {
        if (its.it[q].kind == IT_IGNORE && its.it[q].degree != (int)'-' &&
            its.it[q].degree != (int)'>' && its.it[q].degree != (int)'@')
            apply_aux_symbol(ctx, &sub, its.it[q].col, (char)its.it[q].degree, 1);
    }

    /* 链式 @lN 不动点:复制内容中的 @lN 递归展开(深度限制防环) */
    static int copy_depth = 0;
    if (copy_depth < 16) {
        for (int q = 0; q < its.n; q++) {
            if (its.it[q].kind != IT_COPY) continue;
            int sub_end = end_col;
            for (int z = q + 1; z < its.n; z++) {
                if (item_is_music_event(its.it[z].kind) ||
                    (its.it[z].kind == IT_IGNORE && its.it[z].degree == (int)'-')) {
                    sub_end = its.it[z].col; break;
                }
            }
            copy_depth++;
            apply_line_copy(ctx, rows, nlines, its.it[q].degree,
                            its.it[q].col, sub_end, &sub, its.it[q].shift);
            copy_depth--;
        }
    } else if (g_verbose) {
        fprintf(stderr, "警告:@lN 复制链过深(>16),截断\n");
    }

    if (M != 0) {
        /* 就地转换为平行和声单音轨(用户确认 A5;不叠加源音) */
        static const char snames[7] = { 'C', 'D', 'E', 'F', 'G', 'A', 'B' };
        int steps = M > 0 ? (M - 1) : -((-M) - 1);
        for (int q = 0; q < sub.n; q++) {
            Note *nt = &sub.notes[q];
            if (nt->is_rest) continue;
            GroupState eff_gs;
            const GroupState *egs = group_state_at_col(&ctx->gs, nt->col, &eff_gs);
            const Chord *ch = NULL;
            for (int c = ctx->gs.nchords - 1; c >= 0; c--)
                if (ctx->gs.chords[c].col <= nt->col) { ch = &ctx->gs.chords[c]; break; }
            char pst; int pal, poct;
            if (ch && !ch->is_none &&
                chord_parallel_tone(ch, egs, sub.fixed_alter,
                                    nt->step, nt->alter, nt->octave, M,
                                    &pst, &pal, &poct)) {
                nt->step = pst; nt->alter = pal; nt->octave = poct;
            } else {
                int si = step_to_index(nt->step);
                int total_i = si + steps;
                int o8 = (total_i >= 0) ? (total_i / 7) : -(((-total_i) + 6) / 7);
                int idx = total_i - o8 * 7;
                int tsolm = solm_from_step(egs, snames[idx]);
                char st2 = snames[idx]; int al2 = 0;
                degree_to_step(egs, tsolm,
                               (tsolm >= 1 && tsolm <= 7) ? sub.fixed_alter[tsolm] : 0,
                               &st2, &al2);
                nt->step = st2; nt->alter = al2; nt->octave += o8;
            }
            if (nt->octave < 0) nt->octave = 0;
            if (nt->octave > 9) nt->octave = 9;
            nt->src_sym = -1;                 /* 平行和声不再参与后续重链 */
            if (nt->source_degree >= 1 && nt->source_degree <= 8)
                nt->source_degree = ((nt->source_degree - 1 + steps) % 7 + 7) % 7 + 1;
            else
                nt->source_degree = 0;
        }
    }
    for (int q = 0; q < sub.n; q++) {
        sub.notes[q].origin_kind = (M != 0) ? 3 : 2;
        voice_push(v, sub.notes[q]);
    }
    free(sub.notes);

    for (int u = 0; u < nup; u++) {
        for (int t = 0; t < up_its[u].n; t++) free(up_its[u].it[t].text);
        free(up_its[u].it);
    }
    for (int d = 0; d < ndn; d++) {
        for (int t = 0; t < dn_its[d].n; t++) free(dn_its[d].it[t].text);
        free(dn_its[d].it);
    }
    for (int q = 0; q < its.n; q++) free(its.it[q].text);
    free(its.it);
}

/* v1.5 全栈统一歌词空白与标点分类(与 frontend/src/editor/lyricTokenizer.ts 100% 等价) */
static int is_lyric_ws_cp(unsigned cp) {
    return cp == ' ' || cp == '\t' || cp == '\r' || cp == '\n' ||
           cp == 0x3000 /* 全角空格 */ || cp == 0x00A0 /* NBSP */;
}

static int is_lyric_open_punct_cp(unsigned cp) {
    if (cp < 0x80) return cp == '(' || cp == '[' || cp == '{' || cp == '"';
    switch (cp) {
        case 0x300A: /* 《 */ case 0x3008: /* 〈 */ case 0x300C: /* 「 */
        case 0x300E: /* 『 */ case 0x3010: /* 【 */ case 0x3014: /* 〔 */
        case 0x3016: /* 〖 */
        case 0xFF3B: /* ［ */ case 0xFF5B: /* ｛ */ case 0xFF08: /* （ */
        case 0x2018: /* ‘ */ case 0x201C: /* “ */
            return 1;
        default:
            return 0;
    }
}

static int is_lyric_close_punct_cp(unsigned cp) {
    if (cp < 0x80) {
        return cp == ',' || cp == '.' || cp == '!' || cp == '?' ||
               cp == ';' || cp == ':' || cp == ')' || cp == ']' ||
               cp == '}' || cp == '/' || cp == '\\' || cp == '~';
    }
    switch (cp) {
        case 0x3001: /* 、 */ case 0x3002: /* 。 */ case 0xFF0C: /* ， */
        case 0xFF01: /* ！ */ case 0xFF1F: /* ？ */ case 0xFF1B: /* ； */
        case 0xFF1A: /* ： */ case 0x201D: /* ” */ case 0x2019: /* ’ */
        case 0xFF09: /* ） */ case 0x300B: /* 》 */ case 0x3009: /* 〉 */
        case 0x300D: /* 」 */ case 0x300F: /* 』 */ case 0x3011: /* 】 */
        case 0x3015: /* 〕 */ case 0x3017: /* 〗 */ case 0xFF3D: /* ］ */ case 0xFF5D: /* ｝ */
        case 0x2026: /* … */ case 0x22EF: /* ⋯ */ case 0x2014: /* — */
        case 0x2015: /* ― */ case 0x2013: /* – */ case 0xFF5E: /* ～ */
        case 0x301C: /* 〜 */ case 0x00B7: /* · */ case 0x2022: /* • */
        case 0x30FB: /* ・ */ case 0xFF0E: /* ． */ case 0xFF0F: /* ／ */
        case 0xFF02: /* ＂ */ case 0xFF07: /* ＇ */ case 0x203B: /* ※ */
            return 1;
        default:
            return 0;
    }
}

static int is_lyric_any_punct_cp(unsigned cp) {
    return is_lyric_open_punct_cp(cp) || is_lyric_close_punct_cp(cp);
}

static unsigned peek_cp(const char *p, int *out_len) {
    if (!p || !*p) { if (out_len) *out_len = 0; return 0; }
    int ul = utf8_len_of(p);
    if (ul < 1) ul = 1;
    if (out_len) *out_len = ul;
    return (ul == 1) ? (unsigned char)p[0] : decode_utf8((const unsigned char *)p, ul);
}

/* 检查 *p 是否为孤立的纯标点段(直到空白/EOL 全由非音节标点组成, 永不应独立占格) */
static const char *skip_isolated_punct_run(const char *p, const char **out_end) {
    const char *q = p;
    int any = 0;
    while (*q) {
        int ul = 0;
        unsigned cp = peek_cp(q, &ul);
        if (is_lyric_ws_cp(cp)) break;
        if (!is_lyric_any_punct_cp(cp)) return NULL;
        any = 1;
        q += ul;
    }
    if (!any) return NULL;
    if (out_end) *out_end = q;
    return p;
}

/* 提取一行中全部 *l"..." / *l|"..." / *l\"..." 的歌词正文(多段以空格拼接)。
 * 未闭合引号按 rule.md §5 / 附录 B-11 截断至引号后第一个空格并告警。
 * below=1 表示歌词服务下方数字行,默认服务上方行。 */
static char *extract_lyric_text(const char *music, int *below) {
    if (below) *below = 0;
    if (!music) return NULL;
    const char *p = music;
    while (*p == ' ' || *p == '\t') p++;
    if (*p == '*' && p[1] != 'l' && isalpha((unsigned char)p[1])) {
        const char *q = p + 2;
        while (isalnum((unsigned char)*q)) q++;
        if (*q == '|') music = q + 1;
    }
    const char *cur = find_lyric_ctl(music);
    if (!cur) return NULL;
    size_t cap = strlen(music) + 16, used = 0;
    char *out = (char *)malloc(cap);
    if (!out) return NULL;
    int first = 1;
    while (cur) {
        cur += 2;
        if (*cur == '|') cur++;
        else if (*cur == '\\') { if (first && below) *below = 1; cur++; }
        while (*cur == ' ' || *cur == '\t') cur++;
        int has_quote = (*cur == '"');
        if (has_quote) cur++;
        const char *q = has_quote ? strchr(cur, '"') : NULL;
        if (!q) {
            if (has_quote) {
                /* rule.md 附录 B-11:引号未闭合取至引号后第一个空格并告警 */
                q = cur;
                while (*q && *q != ' ' && *q != '\t') q++;
                fprintf(stderr, "警告:歌词引号未闭合,按首个空格截断\n");
            } else {
                q = cur + strlen(cur);
            }
        }
        size_t n = (size_t)(q - cur);
        if (used + n + 2 > cap) {
            cap = (used + n + 2) * 2;
            out = (char *)realloc(out, cap);
            if (!out) return NULL;
        }
        if (!first && n > 0 && used > 0 && out[used - 1] != ' ') out[used++] = ' ';
        memcpy(out + used, cur, n);
        used += n;
        first = 0;
        const char *after = (*q == '"') ? (q + 1) : q;
        cur = *after ? find_lyric_ctl(after) : NULL;
    }
    out[used] = '\0';
    return out;
}

/* 从歌词正文中取下一个句元(v1.5 统一标点 + 读音注释 字[ruby]):
 * - 空白(含全角空格 U+3000 / NBSP)永不占格;
 * - 孤立标点(含空格后逗号/叹号/破折号/省略号/括号)永不单独占格;
 * - 开标点前附下一字, 闭标点后附前一字;
 * - 紧随音节无空格的 [ruby] 解析为读音注释, 不占格;
 * - '-' 或全角 '－' 返回 is_hold=1(延音线)。 */
static const char *next_lyric_token(const char *p, char *out, int outsz,
                                    char *ruby_out, int rubysz, int *is_hold) {
    if (is_hold) *is_hold = 0;
    if (out && outsz > 0) out[0] = '\0';
    if (ruby_out && rubysz > 0) ruby_out[0] = '\0';
    if (!p || !out || outsz <= 1) return p;

    char lead_buf[64];
    int lead_n = 0;
    for (;;) {
        while (*p) {
            int ul = 0;
            unsigned cp = peek_cp(p, &ul);
            if (!is_lyric_ws_cp(cp)) break;
            p += ul;
        }
        if (!*p) return p;
        /* 若当前非空白段纯由标点构成(如行首或空格后的 "，" / "!" / "——"), 直接跳过绝不占格 */
        const char *pe = NULL;
        if (skip_isolated_punct_run(p, &pe)) {
            p = pe;
            continue;
        }
        /* 吸收紧贴音节前导的开标点(如 「、《、(、" 等) */
        int ul = 0;
        unsigned cp = peek_cp(p, &ul);
        if (is_lyric_open_punct_cp(cp)) {
            if (lead_n + ul < (int)sizeof(lead_buf) - 1) {
                memcpy(lead_buf + lead_n, p, (size_t)ul);
                lead_n += ul;
            }
            p += ul;
            continue;
        }
        /* 丢弃行首意外紧贴音节的孤立闭标点或孤立单引号(如 ",你好" / "' bar")避免占格 */
        if (is_lyric_close_punct_cp(cp) || cp == '\'') {
            p += ul;
            continue;
        }
        break;
    }

    int ul0 = 0;
    unsigned cp0 = peek_cp(p, &ul0);
    if (cp0 == '-' || cp0 == 0xFF0D /* 全角 － */) {
        /* 延音线(仅当独立或后随空白/标点/CJK/另一 '-') */
        const char *nxt = p + ul0;
        int nl = 0;
        unsigned ncp = peek_cp(nxt, &nl);
        if (!*nxt || is_lyric_ws_cp(ncp) || is_lyric_any_punct_cp(ncp) ||
            ncp == '-' || ncp == 0xFF0D || ncp >= 0x80) {
            if (is_hold) *is_hold = 1;
            return nxt;
        }
    }

    int n = 0;
    if (lead_n > 0) {
        int cp_len = lead_n < outsz - 1 ? lead_n : outsz - 1;
        memcpy(out, lead_buf, (size_t)cp_len);
        n = cp_len;
    }

    /* 读取核心音节: 单个非 ASCII 字符(汉字/假名/韩文等) 或 连续 ASCII 词(遇到 UTF-8/空白/标点/[ 停止) */
    if (cp0 >= 0x80) {
        if (n + ul0 < outsz) {
            memcpy(out + n, p, (size_t)ul0);
            n += ul0;
        }
        p += ul0;
    } else {
        while (*p) {
            int ul = 0;
            unsigned cp = peek_cp(p, &ul);
            if (cp >= 0x80 || is_lyric_ws_cp(cp) || cp == '[') break;
            if (is_lyric_any_punct_cp(cp)) break;
            /* 尾随 '-' 仅在后接 ASCII 字母/数字时作为词内连字符(否则留作下一格延音线) */
            if (cp == '-' && !isalnum((unsigned char)p[1])) break;
            /* 尾随单引号不纳入词尾，仅保留词内缩略如 don't */
            if (cp == '\'' && !isalnum((unsigned char)p[1])) break;
            if (n + ul < outsz) {
                memcpy(out + n, p, (size_t)ul);
                n += ul;
            }
            p += ul;
        }
    }

    /* 紧跟音节(零空白)的 [读音] 注释: 提取至 ruby_out, 不计入显示歌词也不占格 */
    int got_ruby = 0;
    if (*p == '[') {
        const char *rb = p + 1;
        const char *close = NULL;
        while (*rb && *rb != '\r' && *rb != '\n') {
            if (*rb == '[') break; /* 嵌套 [ 放弃 */
            if (*rb == ']') { close = rb; break; }
            rb++;
        }
        if (close && close > p + 1 && (close - (p + 1)) <= 64) {
            if (ruby_out && rubysz > 1) {
                int rlen = (int)(close - (p + 1));
                if (rlen >= rubysz) rlen = rubysz - 1;
                memcpy(ruby_out, p + 1, (size_t)rlen);
                ruby_out[rlen] = '\0';
            }
            got_ruby = 1;
            p = close + 1;
            /* 吸收 [读音] 之后残余的闭标点(如 〖海，[yue:hoi2]〗) */
            while (*p) {
                int ul = 0;
                unsigned cp = peek_cp(p, &ul);
                if (!is_lyric_close_punct_cp(cp) && cp != '\'') break;
                if (n + ul < outsz) {
                    memcpy(out + n, p, (size_t)ul);
                    n += ul;
                }
                p += ul;
            }
        }
    }

    /* 吸收紧随其后的尾标点(含中英文闭标点/句中标点, 不含下一字的开标点) */
    while (*p) {
        int ul = 0;
        unsigned cp = peek_cp(p, &ul);
        if (!is_lyric_close_punct_cp(cp) && cp != '\'') break;
        if (n + ul < outsz) {
            memcpy(out + n, p, (size_t)ul);
            n += ul;
        }
        p += ul;
    }

    /* 兼容 海，[yue:hoi2] 写法(标点之后紧跟 [读音]) */
    if (!got_ruby && *p == '[') {
        const char *rb = p + 1;
        const char *close = NULL;
        while (*rb && *rb != '\r' && *rb != '\n') {
            if (*rb == '[') break;
            if (*rb == ']') { close = rb; break; }
            rb++;
        }
        if (close && close > p + 1 && (close - (p + 1)) <= 64) {
            if (ruby_out && rubysz > 1) {
                int rlen = (int)(close - (p + 1));
                if (rlen >= rubysz) rlen = rubysz - 1;
                memcpy(ruby_out, p + 1, (size_t)rlen);
                ruby_out[rlen] = '\0';
            }
            p = close + 1;
            /* 吸收 [读音] 之后残余的闭标点(如 〖海，[yue:hoi2]〗) */
            while (*p) {
                int ul = 0;
                unsigned cp = peek_cp(p, &ul);
                if (!is_lyric_close_punct_cp(cp) && cp != '\'') break;
                if (n + ul < outsz) {
                    memcpy(out + n, p, (size_t)ul);
                    n += ul;
                }
                p += ul;
            }
        }
    }

    /* 若空白后紧跟纯标点孤立段(如 "你 ， 好" / "你 ! 好" / "你 —— 好"), 合并附着到当前音节避免占格 */
    for (;;) {
        const char *q = p;
        while (*q) {
            int ul = 0;
            unsigned cp = peek_cp(q, &ul);
            if (!is_lyric_ws_cp(cp)) break;
            q += ul;
        }
        const char *pe = NULL;
        if (!*q || !skip_isolated_punct_run(q, &pe)) break;
        /* 若该孤立标点全由开标点组成且后面仍有音节, 留给下一个音节作前导 */
        int all_open = 1;
        for (const char *t = q; t < pe; ) {
            int ul = 0;
            unsigned cp = peek_cp(t, &ul);
            if (!is_lyric_open_punct_cp(cp)) { all_open = 0; break; }
            t += ul;
        }
        if (all_open) {
            const char *after = pe;
            while (*after) {
                int ul = 0;
                unsigned cp = peek_cp(after, &ul);
                if (!is_lyric_ws_cp(cp)) break;
                after += ul;
            }
            if (*after) break;
        }
        for (const char *t = q; t < pe; ) {
            int ul = 0;
            peek_cp(t, &ul);
            if (n + ul < outsz) {
                memcpy(out + n, t, (size_t)ul);
                n += ul;
            }
            t += ul;
        }
        p = pe;
    }

    out[n] = '\0';
    return p;
}

/* 严格和弦 token 判定:委托 tympUtils.c 的权威品质表 + _转位 + /Bass 斜杠低音解析 */
static int is_strict_chord_token(const char *s, int *is_real_chord) {
    return is_valid_chord_token(s, is_real_chord);
}

static int row_looks_like_chords(const char *music) {
    int real = 0;
    const char *p = music;
    while (p && *p) {
        while (*p == ' ' || *p == '\t') p++;
        if (!*p) break;
        const char *q = p;
        while (*q && *q != ' ' && *q != '\t') {
            /* 允许音节后紧跟含空格的 [p:h ai] 读音注释(最多 64 字节, 不跨嵌套 '[') */
            if (*q == '[' && q > p) {
                const char *rb = q + 1;
                const char *close = NULL;
                while (*rb && *rb != '\r' && *rb != '\n' && (rb - (q + 1)) <= 64) {
                    if (*rb == '[') break;
                    if (*rb == ']') { close = rb; break; }
                    rb++;
                }
                if (close && close > q + 1) {
                    q = close + 1;
                    continue;
                }
            }
            q++;
        }
        size_t n = (size_t)(q - p);
        if (n > 0 && p[0] != '|' && p[0] != '\\') {
            char tok[64]; if (n >= sizeof(tok)) return 0;
            memcpy(tok, p, n); tok[n] = '\0';
            int rc = 0;
            if (!is_strict_chord_token(tok, &rc)) return 0;
            if (rc) real++;
        }
        p = q;
    }
    return real > 0;
}

/* 按内容识别无 *l 且无 lyrics 注释头部的裸按列歌词行(rule.md §1.4 / §5) */
static int row_looks_like_bare_lyrics(const char *music, const GroupState *gs) {
    if (!music) return 0;
    const char *p = music;
    while (*p == ' ' || *p == '\t') p++;
    if (!*p) return 0;
    /* 规则:第一个歌词行不能以数字开启 */
    if (isdigit((unsigned char)*p)) return 0;
    if (row_looks_like_chords(music)) return 0;
    int has_cjk = 0, has_word = 0, has_music_sym = 0;
    while (*p) {
        while (*p == ' ' || *p == '\t') p++;
        if (!*p) break;
        if (*p == '|' || *p == '\\') {
            while (*p && *p != ' ' && *p != '\t') p++;
            continue;
        }
        const char *q = p;
        while (*q && *q != ' ' && *q != '\t') {
            /* 允许音节后紧跟含空格的 [p:h ai] 读音注释(最多 64 字节, 不跨嵌套 '[') */
            if (*q == '[' && q > p) {
                const char *rb = q + 1;
                const char *close = NULL;
                while (*rb && *rb != '\r' && *rb != '\n' && (rb - (q + 1)) <= 64) {
                    if (*rb == '[') break;
                    if (*rb == ']') { close = rb; break; }
                    rb++;
                }
                if (close && close > q + 1) {
                    q = close + 1;
                    continue;
                }
            }
            q++;
        }
        /* 跳过标记定义 token(如 x～{一三五}) */
        MarkDef md; int used = 0;
        if (parse_mark_def(p, &used, &md) && used > 0) {
            free(md.content);
            p = q; continue;
        }
        int all_alpha = 1, alen = 0;
        for (const char *t = p; t < q; ) {
            int ul = utf8_len_of(t);
            if (ul >= 3) {
                if (col_is_cjk(t)) has_cjk = 1;
                all_alpha = 0;
                t += ul; continue;
            }
            char c = *t;
            /* 允许音节后紧跟 [ruby] 读音注释(如 长[cháng] / read[red]) 不误判为音乐符号 */
            if (c == '[' && t > p) {
                const char *rb = t + 1;
                while (rb < q && *rb != ']' && *rb != '[') rb++;
                if (rb < q && *rb == ']' && rb > t + 1) {
                    t = rb + 1;
                    continue;
                }
            }
            if (c >= '0' && c <= '8') has_music_sym = 1;
            if (c == '=' || c == '%' || c == '{' || c == '[' || c == '@') has_music_sym = 1;
            if (isalpha((unsigned char)c)) alen++;
            else if (c != '\'' && c != '-' && c != ',' && c != '.' && c != '!' && c != '?' &&
                     c != ';' && c != ':' && c != '(' && c != ')' && c != '"')
                all_alpha = 0;
            t++;
        }
        if (all_alpha && alen >= 2) {
            int ml = 0, mi = -1;
            if (!match_mark_scoped(gs, p, NULL, &ml, &mi, NULL) || ml < (int)(q - p))
                has_word = 1;
        }
        p = q;
    }
    if (has_cjk && !has_music_sym) return 1;
    if (has_word && !has_music_sym) return 1;
    return 0;
}

/* 判断显式 lyrics 注释头部行正文是否包含真实歌词文本或纯 '-' 延音占位:
 * 只要出现任意中文/全角字符、英文单词、或非空正文仅由 '-' 延音组成即返回 1，
 * 避免正文添加 '-' / '\'' / '.' 等字符后误落入 scan_items_scoped 被判为纯机动行而整行清空！
 * 同时保留历史文件把 lyrics 头部行借作纯机动行(仅含 . ' * 如 FINALE.txt:L8)的兼容。 */
static int lyric_row_has_text(const char *music, const GroupState *gs) {
    if (!music) return 0;
    const char *p = music;
    int saw_non_pipe = 0;
    int all_dashes = 1;
    while (*p) {
        while (*p == ' ' || *p == '\t') p++;
        if (!*p) break;
        if (*p == '|' || *p == '\\') {
            while (*p && *p != ' ' && *p != '\t') p++;
            continue;
        }
        const char *q = p;
        while (*q && *q != ' ' && *q != '\t') {
            /* 允许音节后紧跟含空格的 [p:h ai] 读音注释(最多 64 字节, 不跨嵌套 '[') */
            if (*q == '[' && q > p) {
                const char *rb = q + 1;
                const char *close = NULL;
                while (*rb && *rb != '\r' && *rb != '\n' && (rb - (q + 1)) <= 64) {
                    if (*rb == '[') break;
                    if (*rb == ']') { close = rb; break; }
                    rb++;
                }
                if (close && close > q + 1) {
                    q = close + 1;
                    continue;
                }
            }
            q++;
        }
        MarkDef md; int used = 0;
        if (parse_mark_def(p, &used, &md) && used > 0) {
            free(md.content);
            p = q; continue;
        }
        saw_non_pipe = 1;
        int all_alpha = 1, alen = 0;
        for (const char *t = p; t < q; ) {
            int ul = utf8_len_of(t);
            if (ul >= 3) {
                /* 任意 UTF-8 三字节及以上字符(汉字、全角标点如 「…—！？ 等)必为歌词文本 */
                return 1;
            }
            char c = *t;
            if (c != '-') all_dashes = 0;
            if (isalpha((unsigned char)c)) alen++;
            else if (c != '\'' && c != '-' && c != ',' && c != '.' && c != '!' && c != '?')
                all_alpha = 0;
            t++;
        }
        if (all_alpha && alen >= 2) {
            int ml = 0, mi = -1;
            if (!match_mark_scoped(gs, p, NULL, &ml, &mi, NULL) || ml < (int)(q - p))
                return 1;
        }
        p = q;
    }
    return (saw_non_pipe && all_dashes) ? 1 : 0;
}

/* 扫描歌词行或任意文本中的 |力度/|方向 与 <  < / >  > 记号(按 UTF-8 字符列记 col) */
static void scan_row_directions(const char *s, GroupState *gs, int work, int scope, int part_row) {
    if (!s) return;
    int len = (int)strlen(s);
    int i = 0, col = 0;
    while (i < len) {
        while (i < len && (s[i] == ' ' || s[i] == '\t')) { i++; col++; }
        if (i >= len) break;
        if (s[i] == '|' || s[i] == '\\') {
            int j = i + 1;
            while (j < len && s[j] != ' ' && s[j] != '\t' && s[j] != '|' && s[j] != '\\') j++;
            if (s[i] == '|') j = extend_atempo_token(s, len, i, j);
            record_direction_ex(col, s + i, gs, work, scope, part_row);
            col += advance_utf8_cols(s, i, j);
            i = j;
            continue;
        }
        int ul = utf8_len_of(s + i);
        if (ul < 1 || i + ul > len) ul = 1;
        i += ul;
        col++;
    }
    scan_hairpins(s, work, scope, part_row);
}

static void report_frac_meter_diag(int line, int col, int mn, int md) {
    if (g_collect_diag) {
        char msg[192];
        snprintf(msg, sizeof(msg),
                 "拍号 %d/%d 每小节为 %.1f 列，当前 1/16 网格仅支持整数列拍号（如偶数分子 /32 或改用 /16），已忽略并保持原拍号",
                 mn, md, (16.0 * (double)mn) / (double)(md > 0 ? md : 1));
        tymp_diag_push(2, line, col, "METER_UNSUPPORTED_FRAC", msg);
    }
}

static void parse_chords_row(const char *music, int len, GroupState *gs) {
    int i = 0, col = 0;
    int meter_anchor = -1, meter_prev_end = -1;
    GroupState cur_gs = *gs;
    while (i < len) {
        if (music[i] == ' ' || music[i] == '\t') {
            meter_anchor = -1; meter_prev_end = -1;
            while (i < len && (music[i] == ' ' || music[i] == '\t')) { i++; col++; }
            continue;
        }
        if (i >= len) break;
        int j = i;
        if (music[i] == '|' || music[i] == '\\') {
            j = i + 1;
            while (j < len && music[j] != ' ' && music[j] != '\t' && music[j] != '|' && music[j] != '\\') j++;
            if (music[i] == '|') j = extend_atempo_token(music, len, i, j);
            if (j == i + 1) { meter_anchor = -1; meter_prev_end = -1; col += advance_utf8_cols(music, i, j); i = j; continue; } /* 孤立 | 或双 || */
        } else {
            meter_anchor = -1; meter_prev_end = -1;
            while (j < len && music[j] != ' ' && music[j] != '\t' && music[j] != '|' && music[j] != '\\') j++;
        }
        int tok_col = col;
        int tok_end_col = col + advance_utf8_cols(music, i, j);
        char buf[64]; int n = j - i; if (n > 63) n = 63;
        memcpy(buf, music + i, n); buf[n] = '\0';
        if (buf[0] == '|' || buf[0] == '\\') {   /* 方向标记、|7/8 中途换拍或 |=K 中途转调 */
            int mn = 0, md = 0;
            if (buf[0] == '|' && parse_timesig_strict(buf + 1, &mn, &md)) {
                meter_push(g_cur_work_dir, g_cur_group_idx, tok_col, mn, md, g_diag_line);
                meter_anchor = tok_col; meter_prev_end = tok_end_col;
            } else if (buf[0] == '|' && parse_timesig_is_frac(buf + 1, &mn, &md)) {
                report_frac_meter_diag(g_diag_line, tok_col, mn, md);
                meter_anchor = -1; meter_prev_end = -1;
            } else if (tymp_is_keyspec_token(buf)) {
                GroupState ktmp = cur_gs;
                parse_keyspec(buf, &ktmp);
                cur_gs.key_root = ktmp.key_root;
                cur_gs.key_alter = ktmp.key_alter;
                cur_gs.fifths = ktmp.fifths;
                cur_gs.is_minor = ktmp.is_minor;
                cur_gs.chord_follow = ktmp.chord_follow;
                key_push(g_cur_work_dir, g_cur_group_idx, tok_col, &ktmp, g_diag_line);
                meter_anchor = -1; meter_prev_end = -1;
            } else {
                int eff_col = tok_col;
                if (tok_col == meter_prev_end && meter_anchor >= 0 && buf[1] == 'v' && buf[2] == 's') {
                    eff_col = meter_anchor;
                }
                meter_anchor = -1; meter_prev_end = -1;
                record_direction(eff_col, buf, gs);
            }
            i = j;
            col = tok_end_col;
            continue;
        }
        /* 叠加来自组头/组尾已登记的 KeyEv */
        GroupState eff_ch_gs;
        const GroupState *cgs = &cur_gs;
        {
            int best_seq = -1, best_idx = -1;
            for (int ki = 0; ki < g_nkeys; ki++) {
                if (g_keys[ki].work == g_cur_work_dir && g_keys[ki].group_idx == g_cur_group_idx &&
                    g_keys[ki].col <= tok_col) {
                    if (best_idx < 0 || g_keys[ki].col > g_keys[best_idx].col ||
                        (g_keys[ki].col == g_keys[best_idx].col && g_keys[ki].seq > best_seq)) {
                        best_idx = ki; best_seq = g_keys[ki].seq;
                    }
                }
            }
            if (best_idx >= 0) {
                eff_ch_gs = cur_gs;
                eff_ch_gs.key_root = g_keys[best_idx].key_root;
                eff_ch_gs.key_alter = g_keys[best_idx].key_alter;
                eff_ch_gs.fifths = g_keys[best_idx].fifths;
                eff_ch_gs.is_minor = g_keys[best_idx].is_minor;
                eff_ch_gs.chord_follow = g_keys[best_idx].chord_follow;
                cgs = &eff_ch_gs;
            }
        }
        Chord c; parse_chord_token(buf, tok_col, &c);
        c.group_idx = -1;
        if (!c.is_none) {
            int ri = 0;
            for (int k = 0; k < 7; k++)
                if ("CDEFGAB"[k] == toupper((unsigned char)c.root)) ri = k;
            /* 方法 1(|=K 视同简谱):和弦行跟随谱面一道转调——和弦字母即调内
             * 级数名,按目标调号逐级映射(|=C 恒等;后缀 ~ 时 chord_follow=0) */
            if (cgs->chord_follow) {
                char st; int al;
                degree_to_step_oct(cgs, ri + 1, c.root_alter, &st, &al, NULL);
                c.root = st; c.root_alter = al;
            }
            if (c.has_slash_bass) {
                if (cgs->chord_follow) {
                    int sri = 0;
                    for (int k = 0; k < 7; k++)
                        if ("CDEFGAB"[k] == toupper((unsigned char)c.slash_root)) sri = k;
                    char sst; int sal;
                    degree_to_step_oct(cgs, sri + 1, c.slash_alter, &sst, &sal, NULL);
                    c.bass_step = sst; c.bass_alter = sal;
                } else {
                    c.bass_step = c.slash_root;
                    c.bass_alter = c.slash_alter;
                }
            } else if (c.bass_n > 0) {  /* 根音位置标注按 §7.7 消解为低音(解析时固化) */
                chord_bass_resolve(&c, cgs, &c.bass_step, &c.bass_alter);
            }
        }
        if (gs->nchords >= gs->chordcap) {
            gs->chordcap = gs->chordcap ? gs->chordcap * 2 : 16;
            gs->chords = (Chord *)realloc(gs->chords, gs->chordcap * sizeof(Chord));
        }
        gs->chords[gs->nchords++] = c;
        i = j;
        col = tok_end_col;
    }
}

/* 组头行:解析 { ... } 内(head)的拍号/调号/速度/力度/定音/定义 + 乐曲区(music)的方向/定义/把位
 * 组头力度作用域 = scope 1(仅旋律/和声,rule.md §2.4);速度与延音自动为 scope 0(全局)。
 * out_head_tempo_explicit: 仅当 { ... || 组头内显式写有 |vbN 时置 1。 */
static void parse_group_head_row(const char *head, const char *music, GroupState *gs, int work,
                                 int *out_head_tempo_explicit) {
    if (out_head_tempo_explicit) *out_head_tempo_explicit = 0;
    gs->head_tempo_kind = TYMP_DIR_TEMPO_NONE;
    gs->head_raw_tempo = 0;
    gs->head_ratio_a = 0;
    gs->head_ratio_b = 0;
    const char *p = head;
    while (*p == ' ' || *p == '\t') p++;
    if (*p == '{') p++;
    while (*p) {
        while (*p == ' ' || *p == '\t') p++;
        if (!*p || *p == '}') break;
        if (*p == '|') {
            if (p[1] == '|') break;
            if (p[1] == '=' || (p[1] == '1' && p[2] == '=') || p[1] == '@' || p[1] == '-') {
                parse_keyspec(p, gs);
            } else if (isdigit((unsigned char)p[1])) {
                int fn = 0, fd = 0;
                if (parse_timesig_is_frac(p + 1, &fn, &fd)) {
                    report_frac_meter_diag(g_diag_line, 0, fn, fd);
                } else {
                    parse_timesig(p + 1, gs);
                }
            } else if (parse_tempo_mark(p, gs) > 0) {
                if (out_head_tempo_explicit) *out_head_tempo_explicit = 1;
            } else {
                double ra = 0, rb = 0;
                int rrc = parse_tempo_ratio_mark(p, &ra, &rb);
                if (rrc == 1) {
                    gs->head_tempo_kind = TYMP_DIR_TEMPO_VS;
                    gs->head_raw_tempo = 0;
                    gs->head_ratio_a = ra;
                    gs->head_ratio_b = rb;
                    gs->tempo_valid = 1;
                    if (out_head_tempo_explicit) *out_head_tempo_explicit = 1;
                } else if (rrc == -1) {
                    if (g_collect_diag) {
                        tymp_diag_push(1, g_diag_line, 0, "TEMPO_RATIO_INVALID",
                                       "组头比例变速记号格式非法（应为 |vsA-B 且 A、B 均为正数，如 |vs6-4），已忽略");
                    }
                } else {
                    /* 组头 || 之前的力度/变速/延音记号不再丢弃(力度 scope=1 仅旋律/和声) */
                    record_direction_ex(0, p, gs, work, 1, -1);
                }
            }
            p++;
            while (*p && *p != ' ' && *p != '\t' && *p != '}' && *p != '|' && *p != '\\') p++;
        } else if (!strncmp(p, "&gt", 3)) {
            parse_tuning(p, gs);
            const char *rb = strchr(p, '}');
            if (rb) p = rb + 1;
            else while (*p && *p != ' ') p++;
        } else if (*p == '{') {
            const char *rb = strchr(p + 1, '}');
            if (rb) {
                char tmp[64]; size_t tn = (size_t)(rb - p + 1);
                if (tn < sizeof(tmp)) {
                    memcpy(tmp, p, tn); tmp[tn] = '\0';
                    scan_defs_in_text(tmp, 0, gs, NULL);
                }
                p = rb + 1;
            } else p++;
        } else {
            MarkDef md; int used = 0;
            if (parse_mark_def(p, &used, &md) && used > 0) {
                add_mark_def(gs, &md);
                p += used;
            } else {
                while (*p && *p != ' ' && *p != '\t' && *p != '}') p++;
            }
        }
    }
    /* 乐曲区(|| 之后):方向记号(力度 scope=1)+ 标记定义 + 按列把位定义 + 尖括号渐强渐弱 */
    if (music) {
        int i = 0, col = 0, len = (int)strlen(music);
        int meter_anchor = -1, meter_prev_end = -1;
        while (i < len) {
            if (music[i] == ' ' || music[i] == '\t') {
                meter_anchor = -1; meter_prev_end = -1;
                while (i < len && (music[i] == ' ' || music[i] == '\t')) { i++; col++; }
                continue;
            }
            if (i >= len) break;
            if (music[i] == '|') {
                if (i + 1 >= len || music[i + 1] == ' ' || music[i + 1] == '\t' || music[i + 1] == '|') {
                    meter_anchor = -1; meter_prev_end = -1;
                    i++; col++;
                    continue;
                }
                int j = i + 1;
                while (j < len && music[j] != ' ' && music[j] != '\t' && music[j] != '|' && music[j] != '\\') j++;
                j = extend_atempo_token(music, len, i, j);
                int tok_col = col;
                int tok_end_col = col + advance_utf8_cols(music, i, j);
                int mn = 0, md = 0;
                if (parse_timesig_strict(music + i + 1, &mn, &md)) {
                    meter_push(work, g_cur_group_idx, tok_col, mn, md, g_diag_line);
                    meter_anchor = tok_col; meter_prev_end = tok_end_col;
                } else if (parse_timesig_is_frac(music + i + 1, &mn, &md)) {
                    report_frac_meter_diag(g_diag_line, tok_col, mn, md);
                    meter_anchor = -1; meter_prev_end = -1;
                } else if (tymp_is_keyspec_token(music + i)) {
                    int eff_col = (tok_col == meter_prev_end && meter_anchor >= 0) ? meter_anchor : tok_col;
                    GroupState ktmp = *gs;
                    parse_keyspec(music + i, &ktmp);
                    key_push(work, g_cur_group_idx, eff_col, &ktmp, g_diag_line);
                    if (tok_col == meter_prev_end && meter_anchor >= 0) {
                        meter_prev_end = tok_end_col; /* 允许 |4/4|=bA|vs6-4 三连锚定 */
                    } else {
                        meter_anchor = tok_col; meter_prev_end = tok_end_col;
                    }
                } else {
                    int eff_col = tok_col;
                    /* 紧跟换拍/转调无空格连写的 |vsA-B (如 |4/4|vs6-4) 锚定至同列拍号处同步生效 */
                    if (tok_col == meter_prev_end && meter_anchor >= 0 &&
                        i + 2 < len && music[i + 1] == 'v' && music[i + 2] == 's') {
                        eff_col = meter_anchor;
                    }
                    meter_anchor = -1; meter_prev_end = -1;
                    record_direction_ex(eff_col, music + i, gs, work, 1, -1);
                }
                i = j; col = tok_end_col;
                continue;
            }
            meter_anchor = -1; meter_prev_end = -1;
            if (isdigit((unsigned char)music[i])) {
                /* rule.txt §1.1a: 组头行拍号允许省略 '|' (如 4/4|vs6-4 也锚定至拍号列) */
                int mn = 0, md = 0;
                if (parse_timesig_strict(music + i, &mn, &md)) {
                    int j = i;
                    while (j < len && music[j] != ' ' && music[j] != '\t' && music[j] != '|' && music[j] != '\\') j++;
                    int tok_col = col;
                    int tok_end_col = col + advance_utf8_cols(music, i, j);
                    meter_push(work, g_cur_group_idx, tok_col, mn, md, g_diag_line);
                    meter_anchor = tok_col; meter_prev_end = tok_end_col;
                    i = j; col = tok_end_col;
                    continue;
                } else if (parse_timesig_is_frac(music + i, &mn, &md)) {
                    int j = i;
                    while (j < len && music[j] != ' ' && music[j] != '\t' && music[j] != '|' && music[j] != '\\') j++;
                    report_frac_meter_diag(g_diag_line, col, mn, md);
                    col += advance_utf8_cols(music, i, j);
                    i = j;
                    continue;
                }
            }
            if (music[i] == '{') {
                int j = i + 1;
                while (j < len && music[j] != '}' && music[j] != ' ') j++;
                char tok[48]; int tn = j - i;
                if (tn > 47) tn = 47;
                memcpy(tok, music + i, (size_t)tn); tok[tn] = '\0';
                const char *slash = strchr(tok, '/');
                if (slash && slash > tok + 1) {
                    char nm[16]; int nl = (int)(slash - tok) - 1;
                    if (nl > 15) nl = 15;
                    memcpy(nm, tok + 1, (size_t)nl); nm[nl] = '\0';
                    const char *fr = slash + 1;
                    int fl = 0;
                    while (fr[fl] && fr[fl] != '}' && fr[fl] != ' ' && fl < 11) fl++;
                    char fbuf[12];
                    memcpy(fbuf, fr, (size_t)fl); fbuf[fl] = '\0';
                    if (is_valid_voicing_spec(nm, fbuf))
                        add_voicing_at(gs, nm, fbuf, col);
                }
                int k = i;
                while (k < len && music[k] != ' ' && music[k] != '\t') k++;
                col += advance_utf8_cols(music, i, k);
                i = k;
                continue;
            }
            MarkDef d; int used = 0;
            if (parse_mark_def(music + i, &used, &d) && used > 0) {
                add_mark_def(gs, &d);
                col += advance_utf8_cols(music, i, i + used);
                i += used;
            } else {
                int j = i + 1;
                while (j < len && music[j] != ' ' && music[j] != '\t' && music[j] != '|' && music[j] != '\\') j++;
                col += advance_utf8_cols(music, i, j);
                i = j;
            }
        }
        scan_hairpins(music, work, 1, -1);
    }
}

/* 组末 } 行元数据:在 parse_group_head_row 之后调用以获得正确组速度;
 * 力度作用域 = scope 0(全局生效,rule.md §2.4),统一处理换拍与紧连 |vsA-B 锚定。 */
static void parse_group_tail_row(const Row *tail, GroupState *gs, int work) {
    if (!tail) return;
    if (tail->head) {
        const char *p = strchr(tail->head, '}');
        if (p) {
            p++;
            scan_defs_in_text(p, 0, gs, NULL);
            while (*p) {
                while (*p == ' ' || *p == '\t') p++;
                if (!*p || (p[0] == '|' && p[1] == '|')) break;
                if (*p == '|') {
                    record_direction_ex(0, p, gs, work, 0, -1);
                    p++;
                    while (*p && *p != ' ' && *p != '\t' && *p != '|' && *p != '\\') p++;
                } else {
                    p++;
                    while (*p && *p != ' ' && *p != '\t' && *p != '|' && *p != '\\') p++;
                }
            }
        }
    }
    if (tail->music && tail->music[0]) {
        scan_defs_in_text(tail->music, 0, gs, NULL);
        const char *tm = tail->music;
        int tlen = (int)strlen(tm), ti = 0, tcol = 0;
        int meter_anchor = -1, meter_prev_end = -1;
        while (ti < tlen) {
            if (tm[ti] == ' ' || tm[ti] == '\t') {
                meter_anchor = -1; meter_prev_end = -1;
                while (ti < tlen && (tm[ti] == ' ' || tm[ti] == '\t')) { ti++; tcol++; }
                continue;
            }
            if (ti >= tlen) break;
            if (tm[ti] == '|' || tm[ti] == '\\') {
                int j = ti + 1;
                while (j < tlen && tm[j] != ' ' && tm[j] != '\t' && tm[j] != '|' && tm[j] != '\\') j++;
                if (tm[ti] == '|') j = extend_atempo_token(tm, tlen, ti, j);
                int tok_col = tcol;
                int tok_end_col = tcol + advance_utf8_cols(tm, ti, j);
                if (j == ti + 1) {
                    meter_anchor = -1; meter_prev_end = -1;
                    ti = j; tcol = tok_end_col;
                    continue;
                }
                int mn = 0, md = 0;
                if (tm[ti] == '|' && parse_timesig_strict(tm + ti + 1, &mn, &md)) {
                    meter_push(work, g_cur_group_idx, tok_col, mn, md, tail->lineno);
                    meter_anchor = tok_col; meter_prev_end = tok_end_col;
                } else if (tm[ti] == '|' && parse_timesig_is_frac(tm + ti + 1, &mn, &md)) {
                    report_frac_meter_diag(tail->lineno, tok_col, mn, md);
                    meter_anchor = -1; meter_prev_end = -1;
                } else if (tymp_is_keyspec_token(tm + ti)) {
                    int eff_col = (tok_col == meter_prev_end && meter_anchor >= 0) ? meter_anchor : tok_col;
                    GroupState ktmp = *gs;
                    parse_keyspec(tm + ti, &ktmp);
                    key_push(work, g_cur_group_idx, eff_col, &ktmp, tail->lineno);
                    meter_anchor = eff_col; meter_prev_end = tok_end_col;
                } else {
                    int eff_col = tok_col;
                    if (tok_col == meter_prev_end && meter_anchor >= 0 &&
                        ti + 2 < tlen && tm[ti + 1] == 'v' && tm[ti + 2] == 's') {
                        eff_col = meter_anchor;
                    }
                    meter_anchor = -1; meter_prev_end = -1;
                    record_direction_ex(eff_col, tm + ti, gs, work, 0, -1);
                }
                ti = j; tcol = tok_end_col;
                continue;
            }
            meter_anchor = -1; meter_prev_end = -1;
            int j = ti + 1;
            while (j < tlen && tm[j] != ' ' && tm[j] != '\t' && tm[j] != '|' && tm[j] != '\\') j++;
            tcol += advance_utf8_cols(tm, ti, j);
            ti = j;
        }
        scan_hairpins(tail->music, work, 0, -1);
    }
}

/* 忽略块注释后从行头提取初始音区(>N 或 *N);未找到返回 0 */
static int parse_head_octave(const char *head) {
    if (!head) return 0;
    const char *p = head;
    int star_oct = 0;
    while (*p) {
        if (p[0] == '/' && p[1] == '*') {
            const char *ce = strstr(p + 2, "*/");
            if (ce) { p = ce + 2; continue; }
            break;
        }
        if (*p == '>' && isdigit((unsigned char)p[1])) {
            int v = atoi(p + 1);
            if (v >= 1 && v <= 9) return v;
        }
        if (*p == '*' && isdigit((unsigned char)p[1]) && p[2] != ':' && star_oct == 0) {
            int v = atoi(p + 1);
            if (v >= 1 && v <= 9) star_oct = v;
        }
        p++;
    }
    return star_oct;
}

static int ci_strstr(const char *hay, const char *needle) {
    if (!hay || !needle || !*needle) return 0;
    size_t nl = strlen(needle);
    for (const char *p = hay; *p; p++) {
        size_t i = 0;
        while (i < nl && p[i] && tolower((unsigned char)p[i]) == tolower((unsigned char)needle[i])) i++;
        if (i == nl) return 1;
    }
    return 0;
}

/* 乐器原型查找:① base_id 精确/最长前缀匹配(避免 CLA→CL, TPTM→TPT, ESD→SD);
 * ② 英文 base_name 忽略大小写匹配;③ 中文 chinese 子串匹配(rule.md §3.1/§3.5)。 */
static const InstrumentPrototype *lookup_instrument_proto(const char *iid, const char *iname) {
    const InstrumentPrototype *best = NULL;
    size_t best_len = 0;
    if (iid && iid[0]) {
        /* 精确匹配 */
        for (int i = 0; i < NUM_OF_INSTRUMENT_PROTS; i++) {
            const InstrumentPrototype *pr = &InstrumentPrototypeList[i];
            if (pr->base_id && !strcmp(iid, pr->base_id)) return pr;
        }
        /* 最长 base_id 前缀/子串匹配 */
        for (int i = 0; i < NUM_OF_INSTRUMENT_PROTS; i++) {
            const InstrumentPrototype *pr = &InstrumentPrototypeList[i];
            if (!pr->base_id) continue;
            size_t bl = strlen(pr->base_id);
            if (bl > best_len && strstr(iid, pr->base_id)) {
                /* 前缀后若紧跟大写字母易为另一原型(如 CL vs CLA),优先最长匹配已化解 */
                best = pr; best_len = bl;
            }
        }
        if (best) return best;
    }
    /* 按英文名 / 中文名匹配 */
    const char *cands[2] = { iname, iid };
    for (int ci = 0; ci < 2; ci++) {
        const char *s = cands[ci];
        if (!s || !s[0]) continue;
        for (int i = 0; i < NUM_OF_INSTRUMENT_PROTS; i++) {
            const InstrumentPrototype *pr = &InstrumentPrototypeList[i];
            if (pr->base_name && ci_strstr(s, pr->base_name)) return pr;
            if (pr->chinese && strstr(s, pr->chinese)) return pr;
        }
    }
    return NULL;
}

/* 从行头提取乐器。兼容完整/短式括号头、`*#N:ID<Name$P`、`*:ID<Name$P`、
 * `*ID<Name$P` 以及谱内简写 `*Vln|`；未匹配时由调用方决定旋律/钢琴默认值。 */
static void parse_instrument_head(const char *head, const char *music, char *id, int idsz,
                                  char *name, int namesz, int *program) {
    id[0] = name[0] = '\0';
    if (program) *program = 0;
    const char *p = head;
    while (*p == ' ' || *p == '\t') p++;
    if (*p == '(') {
        p++;
        if (!strncmp(p, "Accomponiment", 13)) {
            p += 13;
            if (*p == '#') p++;
            while (isdigit((unsigned char)*p)) p++;
            if (*p == ':') p++;
            const char *lt = strchr(p, '<');
            const char *semi = strchr(p, ';');
            if (lt && (!semi || lt < semi)) {
                int k = 0;
                while (p < lt && k < idsz - 1) id[k++] = *p++;
                id[k] = '\0';
                const char *e = semi ? semi : lt + strlen(lt);
                p = lt + 1; k = 0;
                while (p < e && *p != '$' && k < namesz - 1) name[k++] = *p++;
                name[k] = '\0';
            } else if (lt) {
                /* 旧式 (…#N;ID<Name;:semi 在 < 前,name 终点应从 lt+1 后查找 ';' */
                int k = 0;
                while (p < lt && k < idsz - 1) id[k++] = *p++;
                id[k] = '\0';
                const char *semi2 = strchr(lt + 1, ';');
                const char *e2 = semi2 ? semi2 : lt + strlen(lt);
                p = lt + 1; k = 0;
                while (p < e2 && *p != '$' && k < namesz - 1) name[k++] = *p++;
                name[k] = '\0';
            } else {
                int k = 0;
                while (*p && *p != ';' && k < idsz - 1) id[k++] = *p++;
                id[k] = '\0';
            }
        } else if (*p == '-') {
            p++;
            int k = 0;
            while (*p && *p != '-' && k < idsz - 1) id[k++] = *p++;
            id[k] = '\0';
        }
    }

    /* 行内乐器 `*Vln|` 或省略 #N 的 `*Inst#1<Name$P` / `*1<Name$P`:提取 id/name/program */
    if (!id[0]) {
        const char *hp = head;
        while (*hp == ' ' || *hp == '\t') hp++;
        int is_ltag = (hp[1] == 'l' && (hp[2] == '\0' || hp[2] == ' ' || hp[2] == '\t' || hp[2] == '|' || hp[2] == '"'));
        if (*hp == '*' && isalnum((unsigned char)hp[1]) && !is_ltag) {
            const char *probe = hp + 1;
            while (*probe && *probe != '<' && *probe != '$' && *probe != '|' && *probe != ' ' && *probe != '\t')
                probe++;
            /* 纯数字开头(*4|| 为旧式八度前缀)仅当后接 < 或 $ 时视为乐器头 */
            if (isalpha((unsigned char)hp[1]) || *probe == '<' || *probe == '$') {
                p = hp + 1;
                int k = 0;
                while (p < probe && k < idsz - 1) id[k++] = *p++;
                id[k] = '\0';
                if (*p == '<') {
                    p++; k = 0;
                    while (*p && *p != '$' && *p != '|' && *p != ';' && *p != '>' && k < namesz - 1)
                        name[k++] = *p++;
                    while (k > 0 && (name[k - 1] == ' ' || name[k - 1] == '\t')) k--;
                    name[k] = '\0';
                }
                if (*p == '$' && program) *program = atoi(p + 1);
            }
        }
    }

    const char *simple = strstr(head, "*#");
    if (!simple) simple = strstr(head, "*:");
    if (simple && !id[0]) {
        p = simple + 2;                              /* 跳过 * 与 #/: */
        if (p[-1] == '#') { while (isdigit((unsigned char)*p)) p++; if (*p == ':') p++; }
        while (*p == ' ' || *p == '\t') p++;         /* *: 与 id 之间允许空格 */
        int k = 0;
        while (*p && *p != '<' && *p != '$' && *p != ' ' && *p != '|' && k < idsz - 1)
            id[k++] = *p++;
        id[k] = '\0';
        if (*p == '<') {
            p++; k = 0;
            while (*p && *p != '$' && *p != ' ' && *p != '|' && k < namesz - 1)
                name[k++] = *p++;
            name[k] = '\0';
        }
        if (*p == '$' && program) *program = atoi(p + 1);
    }

    if (!id[0] && music) {
        const char *mp = music;
        while (*mp == ' ' || *mp == '\t') mp++;
        if (*mp == '*' && isalpha((unsigned char)mp[1]) && mp[1] != 'l') {
            p = mp + 1;
            int k = 0;
            while (isalnum((unsigned char)*p) && k < idsz - 1) id[k++] = *p++;
            id[k] = '\0';
        }
    }
}

/* GM MIDI 通道分配:无音高/鼓组固定走第 10 通道,有音高乐器跳过第 10 通道(1..9,11..16) */
static int next_pitched_midi_channel(int *chan_idx) {
    static const int kPitchedCh[15] = { 1,2,3,4,5,6,7,8,9,11,12,13,14,15,16 };
    int ch = kPitchedCh[(*chan_idx) % 15];
    (*chan_idx)++;
    return ch;
}

static void set_note_perc_state(const Voice *v, const char *pid, const Note *nt) {
    g_note_instrument = NULL;
    g_display_step = v->display_step ? v->display_step : 'F';
    g_display_octave = v->display_octave > 0 ? v->display_octave : 4;
    if (g_unpitched_part && v->kind == INS_DRUMKIT && nt->source_degree >= 1 && nt->source_degree <= 8) {
        int drum_key = v->drum_keys[nt->source_degree - 1];
        unpitched_display(drum_key, &g_display_step, &g_display_octave);
        static char inst_id[128];
        snprintf(inst_id, sizeof(inst_id), "%s-I%d", pid, nt->source_degree);
        g_note_instrument = inst_id;
    } else if (g_unpitched_part && v->kind == INS_DRUMKIT && !nt->is_rest && g_verbose) {
        fprintf(stderr, "警告:鼓组音符度数越界(%d),按 I1 低音鼓输出\n", nt->source_degree);
    }
}

/* 同步拆分同刻柱式和弦(root + cn 个 <chord/> 续音):
 * 对 5/7/10/14 列等非单一音型时值,逐片依次写出 root 片 + 所有续音片,
 * 避免 root 拆成两片后所有 <chord/> 续音全挂到最后一片 root 上。 */
static void write_chord_group_series(FILE *fp, const Voice *v, const char *pid,
                                     const Note *grp, int count, int dur_ticks,
                                     int type_cols, int nolyrics, int K) {
    if (count <= 0) return;
    const Note *root = &grp[0];
    const char *tn; int dot;
    if (count == 1 || type_cols <= 0 || root->tm_actual > 0 || root->dur_tick > 0 ||
        dur_exact(type_cols, &tn, &dot)) {
        set_note_perc_state(v, pid, root);
        write_note_series(fp, root, dur_ticks, type_cols,
                          (!nolyrics ? root->lyric : NULL), root->tie_start, root->tie_stop);
        for (int c = 1; c < count; c++) {
            const Note *cn = &grp[c];
            int dt2 = note_tick_at(cn, K);
            int tc2 = cn->type_cols > 0 ? cn->type_cols : cn->dur;
            set_note_perc_state(v, pid, cn);
            write_note_series(fp, cn, dt2, tc2,
                              (!nolyrics ? cn->lyric : NULL), cn->tie_start, cn->tie_stop);
        }
        if (!root->is_rest && !root->tie_start && root->n_graces > 0 && root->grace_kind == TYMP_GRACE_AFTER) {
            write_grace_notes_xml(fp, root, 0);
        }
        return;
    }
    int rem_c = type_cols, rem_t = dur_ticks, piece = 0;
    while (rem_c > 0) {
        int c2 = 0;
        for (int i = 0; kDurTable[i].name; i++)
            if (kDurTable[i].cols <= rem_c) c2 = kDurTable[i].cols;
        if (c2 <= 0) c2 = rem_c;
        int last = (rem_c == c2);
        int t2 = last ? rem_t : c2 * rem_t / rem_c;
        for (int ci = 0; ci < count; ci++) {
            const Note *nn = &grp[ci];
            int ts = 0, tstop = 0;
            if (!nn->is_rest) {
                if (piece == 0) { ts = last ? nn->tie_start : 1; tstop = nn->tie_stop; }
                else if (last)  { ts = nn->tie_start; tstop = 1; }
                else            { ts = 1; tstop = 1; }
            }
            set_note_perc_state(v, pid, nn);
            write_note(fp, nn, t2, c2, (piece == 0 && !nolyrics ? nn->lyric : NULL), ts, tstop);
        }
        if (last && !root->is_rest && !root->tie_start && root->n_graces > 0 && root->grace_kind == TYMP_GRACE_AFTER) {
            write_grace_notes_xml(fp, root, 0);
        }
        rem_c -= c2; rem_t -= t2; piece++;
    }
}

/* 辅助:将暂存的顶层 % 连音组写入补全副本数字行并清空 */
static void flush_pend_pct(char *line, int cap, int hoff,
                           char ***symrows, int *nsymr, int *symcap,
                           char ***octrows, int *noctr, int *octcap,
                           int *pend_gid, int pend_span, int pend_hw, int pend_col,
                           const int pend_digits[8], const int pend_al[8],
                           const int pend_om[8], int *pend_nd) {
    if (!*pend_gid || *pend_nd <= 0 || pend_col < 0 || pend_col >= cap) {
        *pend_gid = 0; *pend_nd = 0; return;
    }
    line[hoff + pend_col] = '%';
    if (pend_hw == 2 && hoff + pend_col + 1 < cap)
        line[hoff + pend_col + 1] = '%';
    for (int u2 = 0; u2 < *pend_nd; u2++) {
        int mp = hoff + pend_col + pend_hw + u2;
        if (mp >= cap) break;
        line[mp] = (char)('0' + pend_digits[u2]);
        dump_put_marks(symrows, nsymr, symcap, cap, mp, pend_al[u2], pend_al[u2] > 0 ? '+' : '-');
        dump_put_marks(octrows, noctr, octcap, cap, mp, pend_om[u2], pend_om[u2] > 0 ? '\'' : '.');
    }
    (void)pend_span;
    *pend_gid = 0; *pend_nd = 0;
}

/* 和声行 [ ] # 处理(rule_0_3.txt:18):
 * 独立 '#' 表示从此列起与主旋律同音,直到下一个 '#' / '[' / ']' 或本行显式事件;
 * ']' 表示和声消失(休止)直到下一个 '[' 或显式事件。 */
static void apply_harmony_hash_bracket(const char *music, const ItemList *its,
                                       const Voice *mel, Voice *harm, const GroupState *gs) {
    if (!music || !harm) return;
    int len = (int)strlen(music);
    for (int i = 0; i < len; i++) {
        char c = music[i];
        if (c == '#' && !(i + 1 < len && music[i + 1] >= 'A' && music[i + 1] <= 'G') && mel) {
            int end_c = INT_MAX;
            for (int j = i + 1; j < len; j++) {
                if (music[j] == '#' || music[j] == '[' || music[j] == ']') { end_c = j; break; }
            }
            for (int k = 0; k < its->n; k++) {
                if (its->it[k].col > i && item_is_music_event(its->it[k].kind) && its->it[k].col < end_c) {
                    end_c = its->it[k].col; break;
                }
            }
            for (int q = 0; q < mel->n; q++) {
                const Note *mn = &mel->notes[q];
                if (mn->col < i || mn->col >= end_c) continue;
                int dup = 0;
                for (int t = 0; t < harm->n; t++)
                    if (harm->notes[t].col == mn->col && !harm->notes[t].is_chord) { dup = 1; break; }
                if (dup) continue;
                Note nt = *mn;
                nt.lyric = NULL; nt.tie_lyric = 0;
                if (end_c < INT_MAX && nt.dur_tick == 0 && nt.col + nt.dur > end_c)
                    nt.dur = end_c - nt.col;
                voice_push(harm, nt);
            }
        } else if (c == ']') {
            /* 若该 ']' 属于 [123] 等分括号则跳过 */
            int in_br = 0;
            for (int k = 0; k < its->n; k++)
                if (its->it[k].degree == 400 && i >= its->it[k].col && i < its->it[k].end) { in_br = 1; break; }
            if (in_br) continue;
            /* 截断此前跨越 i 的和声音符并插入休止 */
            for (int t = 0; t < harm->n; t++) {
                if (!harm->notes[t].is_rest && harm->notes[t].col < i &&
                    harm->notes[t].dur_tick == 0 && harm->notes[t].col + harm->notes[t].dur > i)
                    harm->notes[t].dur = i - harm->notes[t].col;
            }
            int next_c = -1;
            for (int k = 0; k < its->n; k++)
                if (its->it[k].col > i && item_is_music_event(its->it[k].kind)) { next_c = its->it[k].col; break; }
            int rdur = (next_c > i) ? (next_c - i) : group_avail_cols(i, gs);
            if (rdur > 0) {
                Note rnt; memset(&rnt, 0, sizeof(rnt));
                rnt.col = i; rnt.dur = rdur; rnt.is_rest = 1;
                voice_push(harm, rnt);
            }
        }
    }
}

static int cmp_int_asc(const void *a, const void *b) {
    int ia = *(const int *)a, ib = *(const int *)b;
    return (ia > ib) - (ia < ib);
}

/* 统一时间轴速度演进 (v1.4):
 * - |vbX: 恒为四分音符 BPM (quarterBpm = X, mode = QUARTER)
 * - |vbrX: 3/8 倍数拍 (3/8, 6/8, 9/8, 12/8...) 为附点四分 BPM (quarterBpm = X*1.5, display = X, dotted = 1)，
 *          其余拍号为四分音符 BPM (quarterBpm = X, display = X, dotted = 0)，mode = RELATIVE
 * - 纯换拍段(无 |vb/|vbr/|vs): 仅在 mode == RELATIVE 且跨 3/8 倍数拍边界时沿用原数字按新拍号重解释并置 tempo_valid = 1；
 *          在 |vb 模式或同侧换拍下物理速度保持不变 (100% 兼容既有乐谱)
 * - |vsA-B: 固定按四分音符时值比换算 (quarterBpm = prev_quarterBpm * B / A)，同列抑制纯换拍重解释 */
static void resolve_timeline_tempos(TimeSeg *segs, int nsegs, DirEv *dirs, int ndirs, int nworks) {
    for (int wk = 0; wk < nworks; wk++) {
        int colcap = 32, ncols = 0;
        int *cols = (int *)malloc((size_t)colcap * sizeof(int));
        int first_seg_idx = -1;
        for (int s = 0; s < nsegs; s++) {
            if (segs[s].work != wk) continue;
            if (first_seg_idx < 0) first_seg_idx = s;
            if (ncols >= colcap) { colcap *= 2; cols = (int *)realloc(cols, (size_t)colcap * sizeof(int)); }
            cols[ncols++] = segs[s].start_col;
        }
        for (int d = 0; d < ndirs; d++) {
            if (dirs[d].work != wk) continue;
            if (dirs[d].kind == 1 || (dirs[d].kind == 2 && dirs[d].tempo_kind != TYMP_DIR_TEMPO_NONE)) {
                if (ncols >= colcap) { colcap *= 2; cols = (int *)realloc(cols, (size_t)colcap * sizeof(int)); }
                cols[ncols++] = dirs[d].col;
            }
        }
        if (ncols == 0) { free(cols); continue; }
        qsort(cols, (size_t)ncols, sizeof(int), cmp_int_asc);
        int uniq = 0;
        for (int i = 0; i < ncols; i++) {
            if (uniq == 0 || cols[i] != cols[uniq - 1]) cols[uniq++] = cols[i];
        }

        int cur_beats = (first_seg_idx >= 0 && segs[first_seg_idx].beats > 0) ? segs[first_seg_idx].beats : 4;
        int cur_bt = (first_seg_idx >= 0 && segs[first_seg_idx].beat_type > 0) ? segs[first_seg_idx].beat_type : 4;
        int cur_mode = TYMP_TEMPO_MODE_QUARTER;
        int cur_dotted = 0;
        double cur_display = 120.0;
        double cur_qbpm = 120.0;
        double pre_ramp_qbpm = 120.0;
        double pre_ramp_display = 120.0;
        int pre_ramp_dotted = 0;
        int active_ramp_kind = TYMP_DIR_TEMPO_NONE;

        for (int ci = 0; ci < uniq; ci++) {
            int c = cols[ci];
            int seg_last = -1;
            int is_first_seg_col = 0;
            for (int s = 0; s < nsegs; s++) {
                if (segs[s].work == wk && segs[s].start_col == c) {
                    seg_last = s;
                    if (s == first_seg_idx) is_first_seg_col = 1;
                }
            }
            if (seg_last >= 0) {
                cur_beats = segs[seg_last].beats > 0 ? segs[seg_last].beats : cur_beats;
                cur_bt = segs[seg_last].beat_type > 0 ? segs[seg_last].beat_type : cur_bt;
            }
            int new_dotted_meter = tymp_is_compound_3_8(cur_beats, cur_bt);

            int has_seg_explicit = (seg_last >= 0 && segs[seg_last].head_tempo_kind != TYMP_DIR_TEMPO_NONE);
            int has_dir_explicit = 0;
            for (int d = 0; d < ndirs; d++) {
                if (dirs[d].work == wk && dirs[d].col == c && dirs[d].kind == 1) {
                    has_dir_explicit = 1;
                    break;
                }
            }

            if (has_seg_explicit || has_dir_explicit) {
                active_ramp_kind = TYMP_DIR_TEMPO_NONE;
                if (has_seg_explicit) {
                    TimeSeg *ts = &segs[seg_last];
                    if (ts->head_tempo_kind == TYMP_DIR_TEMPO_VB && ts->raw_tempo > 0) {
                        cur_mode = TYMP_TEMPO_MODE_QUARTER;
                        cur_dotted = 0;
                        cur_display = ts->raw_tempo;
                        cur_qbpm = cur_display;
                    } else if (ts->head_tempo_kind == TYMP_DIR_TEMPO_VBR && ts->raw_tempo > 0) {
                        cur_mode = TYMP_TEMPO_MODE_RELATIVE;
                        cur_dotted = new_dotted_meter;
                        cur_display = ts->raw_tempo;
                        cur_qbpm = cur_dotted ? (cur_display * 1.5) : cur_display;
                    } else if (ts->head_tempo_kind == TYMP_DIR_TEMPO_VS && ts->ratio_a > 0 && ts->ratio_b > 0) {
                        cur_qbpm = clamp_bpm_finite(cur_qbpm * (ts->ratio_b / ts->ratio_a));
                        cur_dotted = (cur_mode == TYMP_TEMPO_MODE_RELATIVE && new_dotted_meter) ? 1 : 0;
                        cur_display = clamp_bpm_finite(cur_dotted ? (cur_qbpm / 1.5) : cur_qbpm);
                    }
                    ts->tempo_valid = 1;
                }
                for (int d = 0; d < ndirs; d++) {
                    DirEv *de = &dirs[d];
                    if (de->work != wk || de->col != c || de->kind != 1) continue;
                    if (de->tempo_kind == TYMP_DIR_TEMPO_VB && de->raw_tempo > 0) {
                        cur_mode = TYMP_TEMPO_MODE_QUARTER;
                        cur_dotted = 0;
                        cur_display = clamp_bpm_finite(de->raw_tempo);
                        cur_qbpm = cur_display;
                    } else if (de->tempo_kind == TYMP_DIR_TEMPO_VBR && de->raw_tempo > 0) {
                        cur_mode = TYMP_TEMPO_MODE_RELATIVE;
                        cur_dotted = new_dotted_meter;
                        cur_display = clamp_bpm_finite(de->raw_tempo);
                        cur_qbpm = clamp_bpm_finite(cur_dotted ? (cur_display * 1.5) : cur_display);
                    } else if (de->tempo_kind == TYMP_DIR_TEMPO_VS && de->ratio_a > 0 && de->ratio_b > 0) {
                        cur_qbpm = clamp_bpm_finite(cur_qbpm * (de->ratio_b / de->ratio_a));
                        cur_dotted = (cur_mode == TYMP_TEMPO_MODE_RELATIVE && new_dotted_meter) ? 1 : 0;
                        cur_display = clamp_bpm_finite(cur_dotted ? (cur_qbpm / 1.5) : cur_qbpm);
                    } else if (de->tempo > 0) {
                        cur_mode = TYMP_TEMPO_MODE_QUARTER;
                        cur_dotted = 0;
                        cur_display = clamp_bpm_finite(de->tempo);
                        cur_qbpm = cur_display;
                    }
                    de->tempo = cur_qbpm;
                    de->display_tempo = cur_display;
                    de->tempo_dotted = cur_dotted;
                }
                pre_ramp_qbpm = cur_qbpm;
                pre_ramp_display = cur_display;
                pre_ramp_dotted = cur_dotted;
            } else if (seg_last >= 0 && !is_first_seg_col) {
                /* 纯换拍段: 仅 |vbr 模式下跨 3/8 倍数拍边界时沿用原数值按新拍单位解释 */
                if (cur_mode == TYMP_TEMPO_MODE_RELATIVE && new_dotted_meter != cur_dotted) {
                    cur_dotted = new_dotted_meter;
                    cur_qbpm = cur_dotted ? (cur_display * 1.5) : cur_display;
                    segs[seg_last].tempo_valid = 1;
                    if (active_ramp_kind == TYMP_DIR_TEMPO_NONE) {
                        pre_ramp_qbpm = cur_qbpm;
                        pre_ramp_display = cur_display;
                        pre_ramp_dotted = cur_dotted;
                    }
                }
            }

            /* 演进渐变速与恢复记号(|rit / |rall / |accel / |ve / |vr / |a tempo) */
            for (int d = 0; d < ndirs; d++) {
                DirEv *de = &dirs[d];
                if (de->work != wk || de->col != c || de->kind != 2) continue;
                if (de->tempo_kind == TYMP_DIR_TEMPO_RIT ||
                    de->tempo_kind == TYMP_DIR_TEMPO_RALL ||
                    de->tempo_kind == TYMP_DIR_TEMPO_ACCEL) {
                    if (active_ramp_kind == TYMP_DIR_TEMPO_NONE) {
                        pre_ramp_qbpm = cur_qbpm;
                        pre_ramp_display = cur_display;
                        pre_ramp_dotted = cur_dotted;
                    }
                    active_ramp_kind = de->tempo_kind;
                } else if (de->tempo_kind == TYMP_DIR_TEMPO_VE) {
                    double factor = 1.0;
                    if (active_ramp_kind == TYMP_DIR_TEMPO_RIT) factor = 0.78;
                    else if (active_ramp_kind == TYMP_DIR_TEMPO_RALL) factor = 0.76;
                    else if (active_ramp_kind == TYMP_DIR_TEMPO_ACCEL) factor = 1.18;
                    cur_qbpm = clamp_bpm_finite(cur_qbpm * factor);
                    cur_display = clamp_bpm_finite(cur_dotted ? (cur_qbpm / 1.5) : cur_qbpm);
                    de->tempo = cur_qbpm;
                    de->display_tempo = cur_display;
                    de->tempo_dotted = cur_dotted;
                    active_ramp_kind = TYMP_DIR_TEMPO_NONE;
                    /* 保留 pre_ramp_qbpm 不被 |ve 覆盖，确保后续 |a tempo / |vr 正确恢复原速 */
                } else if (de->tempo_kind == TYMP_DIR_TEMPO_VR) {
                    cur_qbpm = pre_ramp_qbpm;
                    cur_display = pre_ramp_display;
                    cur_dotted = pre_ramp_dotted;
                    active_ramp_kind = TYMP_DIR_TEMPO_NONE;
                    de->tempo = cur_qbpm;
                    de->display_tempo = cur_display;
                    de->tempo_dotted = cur_dotted;
                }
            }
            /* 回写同列所有 TimeSeg 的规范四分 BPM 与展示拍单位 */
            for (int s = 0; s < nsegs; s++) {
                if (segs[s].work == wk && segs[s].start_col == c) {
                    segs[s].tempo = cur_qbpm;
                    segs[s].display_tempo = cur_display;
                    segs[s].tempo_dotted = cur_dotted;
                    segs[s].tempo_mode = cur_mode;
                }
            }
        }
        free(cols);
    }
}

static void reset_group_state_for_work(GroupState *gs) {
    for (int i = 0; i < gs->ndefs; i++) free(gs->defs[i].content);
    free(gs->defs);
    gs->defs = NULL; gs->ndefs = gs->defcap = 0;
    gs->beats = 4; gs->beat_type = 4; gs->accu = 4;
    gs->key_root = 'C'; gs->key_alter = 0; gs->fifths = 0; gs->is_minor = 0;
    gs->chord_follow = 1;
    gs->tempo = 120; gs->tempo_valid = 0;
    gs->tempo_mode = TYMP_TEMPO_MODE_QUARTER;
    gs->head_tempo_kind = TYMP_DIR_TEMPO_NONE;
    gs->head_raw_tempo = 0; gs->head_ratio_a = 0; gs->head_ratio_b = 0;
    gs->tuning_valid = 0;
    gs->nvoic = 0;
    memset(gs->fixed_alter, 0, sizeof(gs->fixed_alter));
}

/* 拼合无注释行正文(用于组外标题行提取: 因 find_metadata_end 对 A-G / 0-8 / 非 ASCII
 * 首字符返回 0, 标题内容可能落在 row->music 而非 row->head)。返回堆分配字符串, 调用方 free。 */
static char *row_full_text(const Row *r) {
    const char *h = (r && r->head) ? r->head : "";
    const char *m = (r && r->music) ? r->music : "";
    size_t hl = strlen(h), ml = strlen(m);
    char *buf = (char *)malloc(hl + ml + 1);
    if (!buf) return NULL;
    memcpy(buf, h, hl);
    memcpy(buf + hl, m, ml);
    buf[hl + ml] = '\0';
    return buf;
}

static int tymp_run_internal(const char *src, const char *mem_text, size_t mem_len,
                             const char *dst, int nolyrics,
                             TympParseHook hook, void *userdata) {
    clock_t t_start = clock();
    tymp_diag_clear();
    g_diag_line = 0;
    g_collect_diag = (hook != NULL);

    int nlines = 0, *linenos = NULL;
    char **lines = mem_text
        ? read_lines_from_mem(mem_text, mem_len, &nlines, &linenos)
        : read_all_lines(src, &nlines, &linenos);
    if (!lines || (!hook && nlines < 3)) {
        if (!hook) fprintf(stderr, "无法读取文件: %s\n", src ? src : "(mem)");
        if (lines) { for (int i = 0; i < nlines; i++) free(lines[i]); free(lines); }
        free(linenos);
        g_collect_diag = 0;
        return 1;
    }

    Ctx ctx; memset(&ctx, 0, sizeof(ctx));
    ctx.gs.beats = 4; ctx.gs.beat_type = 4; ctx.gs.accu = 4;
    ctx.gs.key_root = 'C'; ctx.gs.fifths = 0; ctx.gs.tempo = 120; ctx.gs.chord_follow = 1;
    ctx.opt_nolyrics = nolyrics;
    ctx.opt_verbose = g_verbose;

    /* 收集行(v1.5 支持 // 与跨行块注释, 保留 lyrics 块注释兼容与精确列对齐) */
    int max_bar_w = -1;
    int in_block_comment = 0;
    Row *rows = (Row *)calloc((size_t)(nlines > 0 ? nlines : 1), sizeof(Row));
    for (int i = 0; i < nlines; i++) {
        strip_trailing_spaces(lines[i]);
        rows[i].lineno = i + 1;
        rows[i].voice_idx = -1;
        rows[i].owner_voice_idx = -1;
        rows[i].group_idx = -1;
        const char *eff_line = lines[i];
        char *masked_buf = NULL;
        if (in_block_comment) {
            const char *ce = strstr(eff_line, "*/");
            if (!ce) {
                rows[i].role = ROW_COMMENT;
                rows[i].head = dup_str(eff_line);
                rows[i].music = dup_str("");
                rows[i].head_len = 0;
                continue;
            }
            /* 用等量空格替换跨行块注释闭合前缀, 保留 1-based 行号与后序列对齐 */
            in_block_comment = 0;
            size_t slen = strlen(eff_line);
            size_t end_idx = (size_t)(ce + 2 - eff_line);
            masked_buf = (char *)malloc(slen + 1);
            size_t o = 0;
            for (size_t k = 0; k < end_idx; ) {
                int ul = utf8_len_of(eff_line + k);
                if (ul < 1 || k + (size_t)ul > end_idx) ul = 1;
                masked_buf[o++] = ' ';
                k += (size_t)ul;
            }
            memcpy(masked_buf + o, eff_line + end_idx, slen - end_idx + 1);
            const char *rem = masked_buf + o;
            while (*rem == ' ' || *rem == '\t') rem++;
            if (!*rem || tymp_is_comment_only_line(rem)) {
                int inq = 0;
                for (const char *q = rem; *q; q++) {
                    if (*q == '"') { inq = !inq; continue; }
                    if (!inq && q[0] == '/' && q[1] == '/') break;
                    if (!inq && q[0] == '/' && q[1] == '*') {
                        const char *ce2 = strstr(q + 2, "*/");
                        if (!ce2) { in_block_comment = 1; break; }
                        q = ce2 + 1;
                    }
                }
                free(masked_buf);
                rows[i].role = ROW_COMMENT;
                rows[i].head = dup_str(eff_line);
                rows[i].music = dup_str("");
                rows[i].head_len = 0;
                continue;
            }
            eff_line = masked_buf;
        }
        {
            int inq = 0;
            for (const char *q = eff_line; *q; q++) {
                if (*q == '"') { inq = !inq; continue; }
                if (!inq && q[0] == '/' && q[1] == '/') break;
                if (!inq && q[0] == '/' && q[1] == '*') {
                    const char *ce2 = strstr(q + 2, "*/");
                    if (!ce2) { in_block_comment = 1; break; }
                    q = ce2 + 1;
                }
            }
        }
        if (tymp_is_comment_only_line(eff_line)) {
            rows[i].role = ROW_COMMENT;
            rows[i].head = dup_str(lines[i]);
            rows[i].music = dup_str("");
            rows[i].head_len = 0;
            free(masked_buf);
            continue;
        }
        int me = find_metadata_end(eff_line);
        int has_bar = (me >= 2 && eff_line[me - 2] == '|' && eff_line[me - 1] == '|');
        if (has_bar) {
            int bw = me - 2;
            if (bw > max_bar_w) max_bar_w = bw;
        }
        rows[i].role = eff_line[0] ? ROW_META : ROW_BLANK;
        if (me < 0) {
            rows[i].head = tymp_strip_comments_preserve_cols(eff_line, 1);
            rows[i].music = dup_str("");
            rows[i].head_len = (int)strlen(rows[i].head);
        } else {
            char *raw_h = (char *)malloc((size_t)me + 1);
            memcpy(raw_h, eff_line, (size_t)me); raw_h[me] = '\0';
            rows[i].head = tymp_strip_comments_preserve_cols(raw_h, 1);
            free(raw_h);
            rows[i].music = tymp_strip_comments_preserve_cols(eff_line + me, 0);
            rows[i].head_len = has_bar ? (me - 2) : me;
        }
        free(masked_buf);
    }
    /* ---- 标题 / 作者: 取首个组 '{' 之前的首个非注释、非空头行 ---- */
    char title[256] = {0}, author[256] = {0};
    for (int i = 0; i < nlines; i++) {
        if (rows[i].role == ROW_COMMENT || rows[i].role == ROW_BLANK) continue;
        char *full = row_full_text(&rows[i]);
        const char *h0 = full ? full : "";
        while (*h0 == ' ' || *h0 == '\t') h0++;
        if (!*h0) { free(full); continue; }
        if (*h0 == '{' || !strncmp(h0, "instruments:", 12) || strstr(h0, "#timestamp")) {
            free(full);
            break;
        }
        const char *by = strstr(h0, " by ");
        if (by) {
            int n = (int)(by - h0); if (n > 255) n = 255;
            memcpy(title, h0, (size_t)n); title[n] = '\0';
            strncpy(author, by + 4, 255); author[255] = '\0';
            strip_trailing_spaces(title);
            strip_trailing_spaces(author);
        } else {
            strncpy(title, h0, 255); title[255] = '\0';
            strip_trailing_spaces(title);
        }
        free(full);
        break;
    }
    int doc_head_width = (max_bar_w >= 0) ? max_bar_w : 64;

    FILE *fp = NULL;
    if (!hook) {
        fp = initNewMusicXML((char *)dst);
        if (!fp) {
            fprintf(stderr, "无法写出: %s\n", dst);
            for (int i = 0; i < nlines; i++) { free(rows[i].head); free(rows[i].music); free(lines[i]); }
            free(rows); free(lines); free(linenos);
            g_collect_diag = 0;
            return 1;
        }
    }
    g_fp = fp;

    /* ---- 组织结构:每组 = 组头行 + 若干内容行 + 组尾行(延迟解析以取得组速度) ---- */
    typedef struct {
        Row  *head; Row *tail;
        Row **body;
        int  *body_accomp; /* 1 = 位于组内 #timestamp: 之后的伴奏区(rule.md §1.4) */
        int   nbody; int bcap; int idx; int work;
        int   accomp_split_line;
    } Group;
    int gcap = 16;
    Group *groups = (Group *)calloc((size_t)gcap, sizeof(Group));
    int ngroups = 0;
    int cg_idx = -1;
    int in_accomp_zone = 0;
    int cur_work = 0;
    /* 动态作品元信息数组(解除原 8 个作品硬上限) */
    int work_cap = 16, work_titles_n = 1;
    char (*work_titles)[256] = (char (*)[256])calloc((size_t)work_cap, 256);
    char (*work_authors)[256] = (char (*)[256])calloc((size_t)work_cap, 256);
    strncpy(work_titles[0], title, 255);
    strncpy(work_authors[0], author, 255);
    g_ndirs = 0; g_last_dyn_level = 5; g_cur_work_dir = 0;
    g_nmeters = 0; g_cur_group_idx = 0;
    g_nkeys = 0;
    free(g_cur_keys); g_cur_keys = NULL; g_ncur_keys = 0;
    free(g_cur_segs); g_cur_segs = NULL; g_ncur_segs = 0;
    for (int i = 0; i < nlines; i++) {
        Row *r = &rows[i];
        if (r->role == ROW_COMMENT) {
            if (cg_idx >= 0) r->group_idx = groups[cg_idx].idx;
            continue;
        }
        const char *h = r->head;
        if (strstr(h, "#timestamp") || strstr(r->music, "#timestamp")) {
            r->role = ROW_TIMESTAMP;
            if (cg_idx >= 0) {
                Group *cg = &groups[cg_idx];
                r->group_idx = cg->idx;
                if (!in_accomp_zone) cg->accomp_split_line = r->lineno;
                in_accomp_zone = 1;
            }
            continue;
        }
        /* 新作品标题行:仅在组外且已出现至少一个乐谱组(ngroups > 0)后检测 " by ", 避免文件前导注释分裂出空作品 0 */
        if (cg_idx < 0 && ngroups > 0 && r->lineno > 2 && lines[i][0] != ' ' && lines[i][0] != '\t') {
            char *full = row_full_text(r);
            const char *f0 = full ? full : "";
            while (*f0 == ' ' || *f0 == '\t') f0++;
            if (*f0 && *f0 != '{' && *f0 != '}' && strncmp(f0, "instruments:", 12) != 0 && strstr(f0, " by ")) {
                cur_work++;
                if (cur_work >= work_cap) {
                    int oldc = work_cap; work_cap *= 2;
                    work_titles = (char (*)[256])realloc(work_titles, (size_t)work_cap * 256);
                    work_authors = (char (*)[256])realloc(work_authors, (size_t)work_cap * 256);
                    memset(work_titles + oldc, 0, (size_t)(work_cap - oldc) * 256);
                    memset(work_authors + oldc, 0, (size_t)(work_cap - oldc) * 256);
                }
                const char *by2 = strstr(f0, " by ");
                int n = by2 ? (int)(by2 - f0) : (int)strlen(f0);
                if (n > 255) n = 255;
                memcpy(work_titles[cur_work], f0, (size_t)n); work_titles[cur_work][n] = '\0';
                strncpy(work_authors[cur_work], by2 ? by2 + 4 : "", 255);
                work_authors[cur_work][255] = '\0';
                strip_trailing_spaces(work_titles[cur_work]);
                strip_trailing_spaces(work_authors[cur_work]);
                if (cur_work + 1 > work_titles_n) work_titles_n = cur_work + 1;
                free(full);
                continue;
            }
            free(full);
        }
        if (!strncmp(h, "instruments:", 12)) continue;
        int ghead = 0, gtail = 0;
        for (const char *p = h; *p; p++) {
            if (*p == ' ' || *p == '\t') continue;
            if (*p == '{') ghead = 1;
            if (*p == '}') gtail = 1;
            break;
        }
        if (ghead) {
            if (ngroups >= gcap) {
                int oldc = gcap;
                int newc = gcap * 2;
                Group *ng = (Group *)realloc(groups, (size_t)newc * sizeof(Group));
                if (!ng) continue;
                groups = ng;
                memset(groups + oldc, 0, (size_t)(newc - oldc) * sizeof(Group));
                gcap = newc;
            }
            cg_idx = ngroups;
            Group *cg = &groups[cg_idx];
            memset(cg, 0, sizeof(*cg));
            cg->head = r; cg->idx = ngroups; cg->work = cur_work;
            r->role = ROW_GROUP_HEAD; r->group_idx = ngroups;
            ngroups++;
            in_accomp_zone = 0;
            continue;
        }
        if (gtail) {
            if (cg_idx >= 0) {
                groups[cg_idx].tail = r;
                r->group_idx = groups[cg_idx].idx;
            }
            r->role = ROW_GROUP_TAIL;
            cg_idx = -1;
            in_accomp_zone = 0;
            continue;
        }
        if (cg_idx >= 0) {
            Group *cg = &groups[cg_idx];
            if (cg->nbody >= cg->bcap) {
                int new_bcap = cg->bcap ? cg->bcap * 2 : 32;
                Row **nb_arr = (Row **)realloc(cg->body, (size_t)new_bcap * sizeof(Row *));
                if (!nb_arr) continue;
                cg->body = nb_arr;
                int *na_arr = (int *)realloc(cg->body_accomp, (size_t)new_bcap * sizeof(int));
                if (!na_arr) continue;
                cg->body_accomp = na_arr;
                cg->bcap = new_bcap;
            }
            r->group_idx = cg->idx;
            cg->body[cg->nbody] = r;
            cg->body_accomp[cg->nbody] = in_accomp_zone;
            cg->nbody++;
        }
    }

    int nworks = work_titles_n > 0 ? work_titles_n : 1;
    VRec *vrecs = NULL; int nvrec = 0, vreccap = 0;
    int melody_seen = 0, harm_no = 0, pno_no = 0;

    /* ---- 逐组处理 ---- */
    int *work_ch_start = (int *)calloc((size_t)nworks, sizeof(int));
    int *work_ch_end   = (int *)calloc((size_t)nworks, sizeof(int));
    TimeSeg *segs = NULL; int nsegs = 0, segcap = 0;
    int cur_wch = -1;
    GroupState gs_first = ctx.gs; int has_gs_first = 0;   /* 预初始化避免无组时 UB */
    /* 同作品内乐器 ID → 首组全名/原型缓存(供续组短式 (-ID- 继承) */
    typedef struct { char id[64]; char name_en[128]; char name_zh[128]; char proto_id[16]; int program; int kind; int unpitched; } InstCache;
    InstCache icache[256]; int nicache = 0;
    MarkDef *all_marks = NULL; int n_all_marks = 0, cap_all_marks = 0;
    for (int gi = 0; gi < ngroups; gi++) {
        Group *g = &groups[gi];
        if (!g->head) continue;
        if (g->work != cur_wch) {
            if (cur_wch >= 0 && cur_wch < nworks) work_ch_end[cur_wch] = ctx.gs.nchords;
            if (cur_wch >= 0) {
                /* 保留上一作品的标记快照供 AST 展示（不跨作品串台） */
                if (hook && ctx.gs.ndefs > 0) {
                    if (n_all_marks + ctx.gs.ndefs > cap_all_marks) {
                        cap_all_marks = (n_all_marks + ctx.gs.ndefs) * 2;
                        all_marks = (MarkDef *)realloc(all_marks, (size_t)cap_all_marks * sizeof(MarkDef));
                    }
                    for (int mi = 0; mi < ctx.gs.ndefs; mi++) {
                        all_marks[n_all_marks] = ctx.gs.defs[mi];
                        all_marks[n_all_marks].content = ctx.gs.defs[mi].content ? dup_str(ctx.gs.defs[mi].content) : NULL;
                        n_all_marks++;
                    }
                }
                /* 切换作品时隔离重置组状态与声部计数(不跨作品串台) */
                reset_group_state_for_work(&ctx.gs);
                melody_seen = 0; harm_no = 0; pno_no = 0; nicache = 0;
                g_last_dyn_level = 5;
            }
            cur_wch = g->work;
            g_cur_work_dir = g->work;
            work_ch_start[cur_wch] = ctx.gs.nchords;
        }
        g_cur_work_dir = g->work;
        g_cur_group_idx = gi;
        g_diag_line = g->head->lineno;
        int head_tempo_explicit = 0;
        parse_group_head_row(g->head->head, g->head->music, &ctx.gs, g->work, &head_tempo_explicit);
        if (!has_gs_first) { gs_first = ctx.gs; has_gs_first = 1; }

        int nb = g->nbody;
        /* 组头之后先扫描组尾 } 行中的标记/把位定义与全局方向记号(已取得正确组速度) */
        if (g->tail) { g_diag_line = g->tail->lineno; parse_group_tail_row(g->tail, &ctx.gs, g->work); }
        if (nb == 0) continue;

        /* 预扫描本组各行行头的乐器级特殊表记定义(scope_id = 乐器 id)与把位定义 */
        char (*row_scope)[64] = (char (*)[64])calloc((size_t)nb, 64);
        for (int i = 0; i < nb; i++) {
            Row *r = g->body[i];
            g_diag_line = r->lineno;
            char tid[64] = {0}, tnm[128] = {0}; int tpr = 0;
            parse_instrument_head(r->head, r->music, tid, sizeof(tid), tnm, sizeof(tnm), &tpr);
            if (tid[0]) {
                make_ncname(tid, i + 1, row_scope[i], 64);
                scan_defs_in_text(r->head, 0, &ctx.gs, row_scope[i]);
            } else {
                scan_defs_in_text(r->head, 0, &ctx.gs, NULL);
            }
        }

        ItemList *its = (ItemList *)calloc((size_t)nb, sizeof(ItemList));
        int *isnum = (int *)calloc((size_t)nb, sizeof(int));
        int *vof = (int *)calloc((size_t)nb, sizeof(int));   /* 声部索引(realloc 安全) */
        for (int i = 0; i < nb; i++) vof[i] = -1;

        int lyric_rows[512]; int lyric_below[512]; char *lyric_texts[512];
        int nlyric = 0;
        int chord_rows[64]; int nchord_rows = 0;
        for (int i = 0; i < nb; i++) {
            Row *r = g->body[i];
            const char *h = r->head;
            int lbelow = 0;
            char *ltext = extract_lyric_text(r->music, &lbelow);
            int head_says_lyric = (strstr(h, "liric") != NULL || strstr(h, "lyric") != NULL);
            int is_bare_lyr = (!ltext && !head_says_lyric &&
                               !strstr(h, "chords") && row_looks_like_bare_lyrics(r->music, &ctx.gs));
            int has_lyr_text = (!ltext && head_says_lyric && lyric_row_has_text(r->music, &ctx.gs));
            if (ltext || head_says_lyric || is_bare_lyr) {
                g_diag_line = r->lineno;
                r->role = ROW_LYRIC;
                /* 无论旋律区还是伴奏区,歌词行内的力度/方向记号均正常读取(rule_0_3.txt:20/143) */
                scan_row_directions(r->music, &ctx.gs, g->work, 0, -1);
                int is_aux_only = 0;
                if (!ltext && !is_bare_lyr && !has_lyr_text) {
                    scan_items_scoped(r->music, (int)strlen(r->music), &ctx.gs,
                                      row_scope[i][0] ? row_scope[i] : NULL, &its[i]);
                    int he = 0;
                    for (int k = 0; k < its[i].n; k++)
                        if (item_is_music_event(its[i].it[k].kind)) { he = 1; break; }
                    is_aux_only = (its[i].n > 0 && !he);
                }
                /* 伴奏区内的歌词行不作为歌词附着(rule_0_3.txt:20),仅提取力度 */
                if (!g->body_accomp[i] && (ltext || is_bare_lyr || has_lyr_text || !is_aux_only)) {
                    if (nlyric < 512) {
                        lyric_rows[nlyric] = i;
                        lyric_below[nlyric] = lbelow;
                        lyric_texts[nlyric] = ltext;
                        nlyric++;
                    } else if (ltext) free(ltext);
                } else if (ltext) {
                    free(ltext);
                }
                continue;
            }
            if (strstr(h, "chords") || row_looks_like_chords(r->music)) {
                g_diag_line = r->lineno;
                r->role = ROW_CHORD;
                if (nchord_rows < 64) chord_rows[nchord_rows++] = i;
                continue;
            }
            g_diag_line = r->lineno;
            /* 机动行内若含特殊表记/和弦把位定义(rule.md §6.1),先登记再扫描 */
            if (r->music && (strstr(r->music, "&") || strstr(r->music, "~{") || strstr(r->music, "/"))) {
                /* 仅当不含典型数字行 = 时尝试登记定义,parse_mark_def 本身严格校验 */
                scan_defs_in_text(r->music, 0, &ctx.gs, row_scope[i][0] ? row_scope[i] : NULL);
            }
            scan_items_scoped(r->music, (int)strlen(r->music), &ctx.gs,
                              row_scope[i][0] ? row_scope[i] : NULL, &its[i]);
        }

        /* 行角色:含事件者为数字行(段/单独符号 不算事件) */
        for (int i = 0; i < nb; i++) {
            int he = 0;
            for (int k = 0; k < its[i].n; k++) {
                if (item_is_music_event(its[i].it[k].kind)) { he = 1; break; }
            }
            isnum[i] = he;
        }

        /* 机动行宽松兼容 |7/8 换拍与 |=K 中途转调 */
        for (int a = 0; a < nb; a++) {
            int ar = g->body[a]->role;
            if (ar == ROW_CHORD || ar == ROW_LYRIC || ar == ROW_TIMESTAMP) continue;
            /* 数字行或机动行中的 |=K 均登记为组内 KeyEv(避免被误解析为 '=' 或幽灵音符 A) */
            for (int k = 0; k < its[a].n; k++) {
                Item *it = &its[a].it[k];
                if ((it->kind == IT_SEG_PIPE || it->kind == IT_SEG_BACK) && it->text &&
                    tymp_is_keyspec_token(it->text)) {
                    GroupState ktmp = ctx.gs;
                    parse_keyspec(it->text, &ktmp);
                    key_push(g->work, gi, it->col, &ktmp, g->body[a]->lineno);
                    it->kind = IT_IGNORE;
                    it->degree = 0;
                }
            }
            if (isnum[a]) continue;
            int below = -1;
            for (int j = a + 1; j < nb; j++) {
                if (isnum[j] && g->body_accomp[j] == g->body_accomp[a]) { below = j; break; }
                if (g->body[j]->role == ROW_CHORD || g->body[j]->role == ROW_TIMESTAMP) break;
            }
            for (int k = 0; k < its[a].n; k++) {
                Item *it = &its[a].it[k];
                if (it->kind != IT_SEG_PIPE || !it->text) continue;
                int mn = 0, md = 0;
                int is_ok = parse_timesig_strict(it->text, &mn, &md);
                int is_fr = !is_ok && parse_timesig_is_frac(it->text, &mn, &md);
                if (!is_ok && !is_fr) continue;
                int has_eq = 0;
                if (below >= 0) {
                    for (int q = 0; q < its[below].n; q++) {
                        const Item *bi = &its[below].it[q];
                        if (bi->kind == IT_EQ && bi->col < it->end && bi->end > it->col) {
                            has_eq = 1; break;
                        }
                    }
                }
                if (!has_eq) {
                    if (is_ok) {
                        meter_push(g->work, gi, it->col, mn, md, g->body[a]->lineno);
                        /* 紧邻换拍无空格连写的 |vsA-B (如 |4/4|vs6-4) 锚定至拍号列 */
                        if (k + 1 < its[a].n) {
                            Item *nx = &its[a].it[k + 1];
                            if (nx->kind == IT_SEG_PIPE && nx->text &&
                                nx->text[0] == 'v' && nx->text[1] == 's' &&
                                nx->col == it->end) {
                                nx->col = it->col;
                            }
                        }
                    } else {
                        report_frac_meter_diag(g->body[a]->lineno, it->col, mn, md);
                    }
                    it->kind = IT_IGNORE;
                    it->degree = 0;
                }
            }
        }

        /* 延后解析和弦行: 此时本组所有机动行/数字行的 |=K 均已写入 g_keys, 确保和弦随中途转调同步移调 */
        for (int cr = 0; cr < nchord_rows; cr++) {
            Row *r = g->body[chord_rows[cr]];
            g_diag_line = r->lineno;
            int row_ch_start = ctx.gs.nchords;
            parse_chords_row(r->music, (int)strlen(r->music), &ctx.gs);
            for (int ci = row_ch_start; ci < ctx.gs.nchords; ci++) {
                ctx.gs.chords[ci].group_idx = gi;
                ctx.gs.chords[ci].src_line = r->lineno;
            }
        }

        /* 为本组构建排序后的中途转调表 g_cur_keys(供 row_to_voice / rechain_voice / apply_aux_symbol 实时消解音高) */
        free(g_cur_keys); g_cur_keys = NULL; g_ncur_keys = 0;
        {
            int gk_cnt = 0;
            for (int ki = 0; ki < g_nkeys; ki++)
                if (g_keys[ki].work == g->work && g_keys[ki].group_idx == gi) gk_cnt++;
            if (gk_cnt > 0) {
                g_cur_keys = (KeyEv *)malloc((size_t)gk_cnt * sizeof(KeyEv));
                int kk = 0;
                for (int ki = 0; ki < g_nkeys; ki++)
                    if (g_keys[ki].work == g->work && g_keys[ki].group_idx == gi)
                        g_cur_keys[kk++] = g_keys[ki];
                qsort(g_cur_keys, (size_t)gk_cnt, sizeof(KeyEv), key_ev_cmp);
                g_ncur_keys = gk_cnt;
            }
        }

        /* 为本组构建临时时间轴段预览(供 row_to_voice 行尾延伸与 [..] 等分精确对齐 |7/8) */
        free(g_cur_segs); g_cur_segs = NULL; g_ncur_segs = 0;
        {
            int gm_cnt = 0;
            for (int mi = 0; mi < g_nmeters; mi++)
                if (g_meters[mi].work == g->work && g_meters[mi].group_idx == gi) gm_cnt++;
            if (gm_cnt > 0) {
                MeterEv *gm = (MeterEv *)malloc((size_t)gm_cnt * sizeof(MeterEv));
                int gk = 0;
                for (int mi = 0; mi < g_nmeters; mi++)
                    if (g_meters[mi].work == g->work && g_meters[mi].group_idx == gi)
                        gm[gk++] = g_meters[mi];
                qsort(gm, (size_t)gm_cnt, sizeof(MeterEv), meter_ev_cmp);
                g_cur_segs = (TimeSeg *)calloc((size_t)(gm_cnt + 1), sizeof(TimeSeg));
                int base_b = ctx.gs.beats > 0 ? ctx.gs.beats : 4;
                int base_bt = ctx.gs.beat_type > 0 ? ctx.gs.beat_type : 4;
                g_cur_segs[0].start_col = 0;
                g_cur_segs[0].beats = base_b;
                g_cur_segs[0].beat_type = base_bt;
                g_cur_segs[0].mcols = mcols_from_meter(base_b, base_bt);
                g_cur_segs[0].accu = accu_from_beat_type(base_bt);
                g_ncur_segs = 1;
                for (int mi = 0; mi < gm_cnt; mi++) {
                    TimeSeg *last = &g_cur_segs[g_ncur_segs - 1];
                    int mc = mcols_from_meter(gm[mi].beats, gm[mi].beat_type);
                    int ac = accu_from_beat_type(gm[mi].beat_type);
                    if (gm[mi].col == last->start_col) {
                        last->beats = gm[mi].beats; last->beat_type = gm[mi].beat_type;
                        last->mcols = mc; last->accu = ac;
                    } else if (gm[mi].beats != last->beats || gm[mi].beat_type != last->beat_type) {
                        TimeSeg *nx = &g_cur_segs[g_ncur_segs++];
                        nx->start_col = gm[mi].col;
                        nx->beats = gm[mi].beats; nx->beat_type = gm[mi].beat_type;
                        nx->mcols = mc; nx->accu = ac;
                    }
                }
                free(gm);
            }
        }

        /* | 段 → 同列 = 段的替换内容;「省略中间段的长等号段」(附录 B-1) */
        for (int i = 0; i < nb; i++) {
            if (!isnum[i]) continue;
            for (int k = 0; k < its[i].n; k++) {
                if (its[i].it[k].kind != IT_EQ || its[i].it[k].degree <= 0) continue;
                int k2 = k + 1;
                while (k2 < its[i].n &&
                       (its[i].it[k2].kind == IT_IGNORE ||
                        its[i].it[k2].kind == IT_SEG_PIPE ||
                        its[i].it[k2].kind == IT_SEG_BACK)) k2++;
                if (k2 < its[i].n && its[i].it[k2].kind == IT_EQ &&
                    its[i].it[k2].degree > 0 &&
                    !find_aux_for_eq(its, nb, i, its[i].it[k2].col)) {
                    int span_eq = its[i].it[k2].end - its[i].it[k].col;
                    if (span_eq > its[i].it[k].degree) {
                        its[i].it[k].degree = span_eq;
                        its[i].it[k2].degree = 0;
                    }
                }
                const char *pc = find_aux_for_eq(its, nb, i, its[i].it[k].col);
                if (pc) its[i].it[k].text = dup_str(pc);
                else if (g_verbose)
                    fprintf(stderr, "警告:数字行%d列%d的 = 没有配对机动段\n",
                            i, its[i].it[k].col);
            }
        }

        /* 数字行 → 声部 */
        int group_melody_vidx = -1;
        int group_melody_oct = 4;
        for (int i = 0; i < nb; i++) {
            if (!isnum[i]) continue;
            Row *r = g->body[i];
            const char *h = r->head;
            int is_acc_row = g->body_accomp[i];
            char iid[64] = {0}, iname[128] = {0};
            int iprogram = 0;
            parse_instrument_head(h, r->music, iid, sizeof(iid), iname, sizeof(iname), &iprogram);

            /* 双行行头兼容(rule.md §3.5):若本行无全名且下一非数字行 head 仅含纯乐器名 */
            if (iid[0] && !iname[0] && i + 1 < nb && !isnum[i + 1] && g->body[i + 1]->music[0] == '\0') {
                const char *nh = g->body[i + 1]->head;
                while (*nh == ' ' || *nh == '\t') nh++;
                if (*nh && *nh != '(' && *nh != '[' && *nh != '/' && *nh != '*' && *nh != '|') {
                    size_t nl = strlen(nh);
                    while (nl > 0 && (nh[nl - 1] == '|' || nh[nl - 1] == ' ' || nh[nl - 1] == '\t')) nl--;
                    if (nl > 0 && nl < sizeof(iname)) {
                        memcpy(iname, nh, nl); iname[nl] = '\0';
                    }
                }
            }

            if (g_verbose) {
                fprintf(stderr, "L%-4d 条目=%d:", r->lineno, its[i].n);
                for (int q = 0; q < its[i].n && q < 12; q++)
                    fprintf(stderr, " %d@%d", its[i].it[q].kind, its[i].it[q].col);
                fprintf(stderr, "\n");
            }

            Voice *v = new_voice(&ctx);
            v->row_no = r->lineno;
            v->is_accomp = is_acc_row;
            if (iid[0]) {
                char cid[64];
                make_ncname(iid, ctx.nvoices, cid, sizeof(cid));
                v->id = dup_str(cid);
                v->name_en = dup_str(iname[0] ? iname : iid);
                v->program = iprogram > 0 ? iprogram : 1; v->kind = INS_PITCHED;
                /* 先查续组缓存(短式 (-ID- 继承首组全名与原型) */
                int cached = 0;
                if (!iname[0]) {
                    for (int ci = 0; ci < nicache; ci++) {
                        if (!strcmp(icache[ci].id, cid)) {
                            free(v->name_en); v->name_en = dup_str(icache[ci].name_en);
                            if (icache[ci].name_zh[0]) v->name_zh = dup_str(icache[ci].name_zh);
                            strncpy(v->proto_id, icache[ci].proto_id, sizeof(v->proto_id) - 1);
                            v->kind = icache[ci].kind; v->unpitched = icache[ci].unpitched;
                            if (iprogram <= 0) v->program = icache[ci].program;
                            cached = 1; break;
                        }
                    }
                }
                if (!cached) {
                    const InstrumentPrototype *pr = lookup_instrument_proto(iid, iname);
                    if (pr) {
                        v->kind = pr->kind;
                        v->unpitched = pr->unpitched;
                        strncpy(v->proto_id, pr->base_id ? pr->base_id : "", sizeof(v->proto_id) - 1);
                        if (pr->chinese) v->name_zh = dup_str(pr->chinese);
                        if (iprogram <= 0) v->program = pr->gm_program > 0 ? pr->gm_program : 1;
                        if (!iname[0] && pr->base_name) { free(v->name_en); v->name_en = dup_str(pr->base_name); }
                    }
                    if (nicache < 256) {
                        InstCache *ic = &icache[nicache++];
                        memset(ic, 0, sizeof(*ic));
                        strncpy(ic->id, cid, sizeof(ic->id) - 1);
                        strncpy(ic->name_en, v->name_en ? v->name_en : cid, sizeof(ic->name_en) - 1);
                        if (v->name_zh) strncpy(ic->name_zh, v->name_zh, sizeof(ic->name_zh) - 1);
                        strncpy(ic->proto_id, v->proto_id, sizeof(ic->proto_id) - 1);
                        ic->program = v->program; ic->kind = v->kind; ic->unpitched = v->unpitched;
                    }
                }
                v->is_accomp = 1;
            } else if (is_acc_row) {
                /* 伴奏区无行头声部默认视为钢琴(rule.md §3.5 / §9.1) */
                char cid[32];
                snprintf(cid, sizeof(cid), "PNO-%d", ++pno_no);
                v->id = dup_str(cid);
                v->name_en = dup_str("Piano");
                v->program = 1; v->kind = INS_PITCHED;
                strcpy(v->proto_id, "PNO");
            } else if (melody_seen == 0) {
                v->name_en = dup_str("Melody"); v->id = dup_str("P0");
                v->is_melody = 1; melody_seen = 1;
            } else {
                char nm[32], cid[32];
                const char *mp2 = r->music;
                while (*mp2 == ' ' || *mp2 == '\t') mp2++;
                if (*mp2 == '*' && isalpha((unsigned char)mp2[1])) {
                    snprintf(cid, sizeof(cid), "PNO-%d", ++pno_no);
                    snprintf(nm, sizeof(nm), "Piano");
                    v->program = 1; v->kind = INS_PITCHED;
                    v->is_accomp = 1;
                } else {
                    snprintf(nm, sizeof(nm), "Harmony %d", ++harm_no);
                    snprintf(cid, sizeof(cid), "H%d", harm_no);
                    v->is_harmony = 1;
                }
                v->name_en = dup_str(nm); v->id = dup_str(cid);
            }
            /* 行头初始音区(忽略块注释);和声行无标注时继承主旋律音区(rule.md §3.2) */
            int hoct = parse_head_octave(h);
            int is_bracket_harm = (strchr(h, '[') != NULL) || v->is_harmony;
            v->octave_base = (hoct > 0) ? hoct : (is_bracket_harm && group_melody_vidx >= 0 ? group_melody_oct : 4);
            if (group_melody_vidx < 0 && !v->is_accomp) {
                group_melody_vidx = ctx.nvoices - 1;
                group_melody_oct = v->octave_base;
            }
            init_voice_percussion(v);
            v->anchor_oct = v->octave_base;
            for (int f2 = 0; f2 < 8; f2++) v->fixed_alter[f2] = ctx.gs.fixed_alter[f2];
            v->src_line = r->lineno;
            v->group_idx = gi;
            v->work_idx = g->work;
            vof[i] = ctx.nvoices - 1;
            r->role = ROW_NUMERIC;
            r->voice_idx = vof[i];
            g_diag_line = r->lineno;

            /* 行头初始力度(rule.md §3.3, scope=2 仅本声部行) */
            for (const char *hp = h; *hp; ) {
                if (hp[0] == '/' && hp[1] == '*') {
                    const char *ce = strstr(hp + 2, "*/");
                    if (ce) { hp = ce + 2; continue; }
                    break;
                }
                if (*hp == '|' && hp[1] != '|') {
                    record_direction_ex(0, hp, &ctx.gs, g->work, 2, v->row_no);
                    hp++;
                    while (*hp && *hp != ' ' && *hp != '\t' && *hp != '|' && *hp != '\\') hp++;
                } else hp++;
            }

            row_to_voice(&ctx, &its[i], v, 0, 0);

            /* 和声行 [ ] # 语义(rule_0_3.txt:18) */
            if (is_bracket_harm && (strchr(r->music, '#') || strchr(r->music, ']'))) {
                const Voice *melv = (group_melody_vidx >= 0 && group_melody_vidx != vof[i])
                                    ? &ctx.voices[group_melody_vidx] : NULL;
                apply_harmony_hash_bracket(r->music, &its[i], melv, v, &ctx.gs);
            }

            /* @lN 行复制 / @lN^±M 平行和声(遇本行下一显式事件或 '-' 终止) */
            for (int k = 0; k < its[i].n; k++) {
                if (its[i].it[k].kind != IT_COPY) continue;
                int end_copy_col = INT_MAX;
                for (int z = k + 1; z < its[i].n; z++) {
                    if (item_is_music_event(its[i].it[z].kind) ||
                        (its[i].it[z].kind == IT_IGNORE && its[i].it[z].degree == (int)'-')) {
                        end_copy_col = its[i].it[z].col;
                        break;
                    }
                }
                apply_line_copy(&ctx, rows, nlines, its[i].it[k].degree,
                                its[i].it[k].col, end_copy_col, v, its[i].it[k].shift);
            }
            for (int q = 0; q < v->n; q++)
                if (v->notes[q].src_line <= 0) v->notes[q].src_line = v->src_line;

            if (nvrec >= vreccap) {
                vreccap = vreccap ? vreccap * 2 : 32;
                vrecs = (VRec *)realloc(vrecs, (size_t)vreccap * sizeof(VRec));
            }
            vrecs[nvrec].vidx = ctx.nvoices - 1;
            vrecs[nvrec].group_idx = gi;
            vrecs[nvrec].work = g->work;
            vrecs[nvrec].beats = ctx.gs.beats;
            vrecs[nvrec].beat_type = ctx.gs.beat_type;
            vrecs[nvrec].fifths = ctx.gs.fifths;
            vrecs[nvrec].is_minor = ctx.gs.is_minor;
            vrecs[nvrec].tempo = ctx.gs.tempo;
            vrecs[nvrec].tempo_valid = ctx.gs.tempo_valid;
            nvrec++;
        }

        /* 机动行绑定:\ 段 → 上方最近数字行(| 段 → 下方最近数字行);均跳过已配对 = 段;
         * 专属下附加行(上方紧邻数字行,下方在遇歌词/时间戳/和弦/组尾前无另一数字行)允许裸单符号指向正上方。 */
        for (int a = 0; a < nb; a++) {
            int above_blk = -1, below_blk = -1, above_back = -1;
            int ar = g->body[a]->role;
            for (int j = a - 1; j >= 0; j--) {
                if (g->body_accomp[j] != g->body_accomp[a]) break;
                int jr = g->body[j]->role;
                if (jr == ROW_CHORD || jr == ROW_TIMESTAMP) break;
                if (above_back < 0 && isnum[j] && vof[j] >= 0) above_back = j;
                if (jr == ROW_LYRIC) break;
                if (above_blk < 0 && isnum[j] && vof[j] >= 0) { above_blk = j; break; }
            }
            for (int j = a + 1; j < nb; j++) {
                if (g->body_accomp[j] != g->body_accomp[a]) break;
                int jr = g->body[j]->role;
                if (jr == ROW_CHORD || jr == ROW_LYRIC || jr == ROW_TIMESTAMP) break;
                if (isnum[j] && vof[j] >= 0) { below_blk = j; break; }
            }
            int is_bare_below = (!isnum[a] && above_blk >= 0 && below_blk < 0 &&
                                 ar != ROW_LYRIC && ar != ROW_CHORD && ar != ROW_TIMESTAMP);
            if (!isnum[a]) {
                int hp_tgt = is_bare_below ? above_blk : below_blk;
                if (hp_tgt >= 0)
                    scan_hairpins(g->body[a]->music, g->work, 2, ctx.voices[vof[hp_tgt]].row_no);
            }
            for (int k = 0; k < its[a].n; k++) {
                Item *it = &its[a].it[k];
                if ((it->kind == IT_SEG_BACK || it->kind == IT_SEG_PIPE) && it->text && it->text[0] == '@') {
                    int tgt = (it->kind == IT_SEG_BACK) ? above_back : below_blk;
                    if (tgt >= 0) apply_segment(&ctx, &ctx.voices[vof[tgt]], it->text, it->col);
                    continue;
                }
                if (it->kind == IT_SEG_BACK) {
                    /* 修复:检查 !row_has_eq_at(&its[above_back], it->col) 防止替换 = 后重复注入 */
                    if (above_back >= 0 && it->text && !row_has_eq_at(&its[above_back], it->col)) {
                        if (g_verbose)
                            fprintf(stderr, "  段: L%d 的 \\段(列%d)→ 应用至 L%d: [%.40s]\n",
                                    g->body[a]->lineno, it->col, g->body[above_back]->lineno, it->text);
                        apply_segment(&ctx, &ctx.voices[vof[above_back]], it->text, it->col);
                    }
                    continue;
                }
                if (it->kind == IT_SEG_PIPE) {
                    if (below_blk >= 0 && it->text && !row_has_eq_at(&its[below_blk], it->col)) {
                        apply_segment(&ctx, &ctx.voices[vof[below_blk]], it->text, it->col);
                    } else if (below_blk < 0 && it->text && it->text[0]) {
                        /* 无下方声部时的全局/声部方向记号(如在裸下附加行或末轨直接书写 |vbN / |vbrN / |vsA-B / |rit. / |sN) */
                        char bar_tok[40];
                        snprintf(bar_tok, sizeof(bar_tok), "|%.37s", it->text);
                        int dir_row = (above_blk >= 0 && vof[above_blk] >= 0) ? ctx.voices[vof[above_blk]].row_no
                                    : (isnum[a] && vof[a] >= 0 ? ctx.voices[vof[a]].row_no : -1);
                        record_direction_ex(it->col, bar_tok, &ctx.gs, g->work, dir_row >= 0 ? 2 : 0, dir_row);
                    }
                } else if (it->kind == IT_IGNORE) {
                    /* 数字行自身孤立 '-' 是显式终止记号,不得再作为降号施加给前一音 */
                    if (isnum[a] && it->degree == (int)'-') continue;
                    if (it->degree == (int)'>') continue;
                    int tgt = isnum[a] ? a : (is_bare_below ? above_blk : below_blk);
                    if (g_verbose)
                        fprintf(stderr, "DBG 孤立符号 %c@%d 行%d(tgt=%d isnum=%d bare_below=%d)\n",
                                (char)it->degree, it->col, a, tgt, isnum[a], is_bare_below);
                    if (tgt >= 0 && vof[tgt] >= 0)
                        apply_aux_symbol(&ctx, &ctx.voices[vof[tgt]], it->col, (char)it->degree, isnum[a]);
                }
            }
        }

        /* Bare modifiers and fixed accidentals are resolved after scanning.
         * Propagate the final pitch through the entire chain, including tuplets. */
        for (int a = 0; a < nb; a++) {
            if (!isnum[a] || vof[a] < 0) continue;
            Voice *tv = &ctx.voices[vof[a]];
            for (int k = 1; k < tv->n; k++) {
                Note *nt = &tv->notes[k];
                if (!nt->tie_stop || (!nt->hold_limit && nt->src_col_plus1 >= 0)) continue;
                int matched = -1, fallback = -1;
                for (int p = k - 1; p >= 0; p--) {
                    Note *cand = &tv->notes[p];
                    if (cand->is_rest) continue;
                    if (cand->col == nt->col && cand->grp_id == nt->grp_id && cand->grp_ord == nt->grp_ord) continue;
                    if (!cand->tie_start) {
                        if (fallback < 0 && !cand->is_chord) break;
                        continue;
                    }
                    if (nt->source_degree > 0 && cand->source_degree == nt->source_degree) {
                        matched = p;
                        break;
                    }
                    if (fallback < 0 && !cand->is_chord) fallback = p;
                }
                int src_p = (matched >= 0) ? matched : fallback;
                if (src_p >= 0) {
                    nt->step = tv->notes[src_p].step;
                    nt->alter = tv->notes[src_p].alter;
                    nt->octave = tv->notes[src_p].octave;
                }
            }
        }

        /* 歌词附着(逐字句一一对应;跳过大跨度裸括号 no_lyric 音符) */
        if (!nolyrics) {
            for (int li = 0; li < nlyric; li++) {
                int lr = lyric_rows[li];
                int target = -1;
                if (lyric_below[li]) {
                    for (int j = lr + 1; j < nb; j++) if (isnum[j] && vof[j] >= 0) { target = j; break; }
                } else {
                    for (int j = lr - 1; j >= 0; j--) if (isnum[j] && vof[j] >= 0) { target = j; break; }
                    if (target < 0)
                        for (int j = lr + 1; j < nb; j++) if (isnum[j] && vof[j] >= 0) { target = j; break; }
                }
                if (target < 0) continue;
                Voice *tv = &ctx.voices[vof[target]];
                g->body[lr]->owner_voice_idx = vof[target];
                if (!tv->is_accomp && tv->n_lyric_lines < 16)
                    tv->lyric_lines[tv->n_lyric_lines++] = g->body[lr]->lineno;
                if (tv->is_accomp) continue;   /* 伴奏声部不附着歌词(rule_0_3.txt:20) */
                /* 检测 @lN 等导致的非单调列顺序,发出只读诊断提示 */
                if (g_collect_diag) {
                    int prev_c = -1;
                    for (int k2 = 0; k2 < tv->n; k2++) {
                        if (tv->notes[k2].is_rest || tv->notes[k2].is_chord) continue;
                        if (tv->notes[k2].col < prev_c) {
                            tymp_diag_push(1, tv->src_line, tv->notes[k2].col, "LYRIC_NOTE_ORDER",
                                           "该声部音符因 @lN 展开呈非单调列序,歌词顺序可能与视觉列序不同");
                            break;
                        }
                        prev_c = tv->notes[k2].col;
                    }
                }
                const char *txt = lyric_texts[li] ? lyric_texts[li] : g->body[lr]->music;
                char token[128], ruby[80]; int hold = 0;
                for (int k = 0; k < tv->n; k++) {
                    Note *nt = &tv->notes[k];
                    if (nt->is_rest || nt->is_chord || nt->no_lyric) continue;
                    const char *next = next_lyric_token(txt, token, sizeof(token), ruby, sizeof(ruby), &hold);
                    if (!*token && !hold && next == txt) break;
                    if (hold) {
                        nt->tie_lyric = 1;
                        txt = next;
                        continue;
                    }
                    if (!*token) break;
                    free(nt->lyric);
                    nt->lyric = dup_str(token);
                    free(nt->lyric_ruby);
                    nt->lyric_ruby = ruby[0] ? dup_str(ruby) : NULL;
                    txt = next;
                }
            }
            /* 和声歌词拍内沿用主旋律(rule_0_3.txt:18 / rule.md §5):
             * 若和声声部某音无独立歌词,沿用主旋律同列/同拍歌词与读音注释 */
            if (group_melody_vidx >= 0) {
                const Voice *mel = &ctx.voices[group_melody_vidx];
                int pbc = ctx.gs.accu > 0 ? ctx.gs.accu : 4;
                for (int i = 0; i < nb; i++) {
                    if (!isnum[i] || vof[i] < 0 || vof[i] == group_melody_vidx) continue;
                    Voice *hv = &ctx.voices[vof[i]];
                    if (!hv->is_harmony) continue;
                    int has_any_mel_lyr = 0;
                    for (int q = 0; q < mel->n; q++) if (mel->notes[q].lyric) { has_any_mel_lyr = 1; break; }
                    if (!has_any_mel_lyr) continue;
                    for (int k = 0; k < hv->n; k++) {
                        Note *hn = &hv->notes[k];
                        if (hn->is_rest || hn->is_chord || hn->no_lyric || hn->lyric || hn->tie_lyric) continue;
                        int hbeat = hn->col / pbc;
                        for (int q = 0; q < mel->n; q++) {
                            if (mel->notes[q].lyric && mel->notes[q].col / pbc == hbeat) {
                                hn->lyric = dup_str(mel->notes[q].lyric);
                                if (mel->notes[q].lyric_ruby && !hn->lyric_ruby)
                                    hn->lyric_ruby = dup_str(mel->notes[q].lyric_ruby);
                                break;
                            }
                        }
                    }
                }
            }
        }

        /* 记录每个声部紧邻的上下机动行号与 |/\ 段落列区间(供 IDE 智能多附加行与 AUX-INS 避让) */
        for (int i = 0; i < nb; i++) {
            Row *rr = g->body[i];
            if (rr->role != ROW_NUMERIC && rr->role != ROW_CHORD && rr->role != ROW_LYRIC &&
                rr->role != ROW_TIMESTAMP) {
                int has_pipe_seg = 0, has_back_seg = 0, has_aux_sym = 0;
                for (int k = 0; k < its[i].n; k++) {
                    Item *it = &its[i].it[k];
                    if (it->kind == IT_SEG_PIPE || it->kind == IT_SEG_BACK) {
                        if (it->kind == IT_SEG_PIPE) has_pipe_seg = 1;
                        else has_back_seg = 1;
                        if (rr->n_pipe_spans < 64) {
                            int se = (it->end > it->col) ? it->end : (it->col + (it->text ? (int)strlen(it->text) + 1 : 1));
                            rr->pipe_spans[rr->n_pipe_spans][0] = it->col;
                            rr->pipe_spans[rr->n_pipe_spans][1] = se;
                            rr->n_pipe_spans++;
                        }
                    } else if (it->kind == IT_IGNORE) has_aux_sym = 1;
                }
                rr->role = (has_pipe_seg || has_back_seg || has_aux_sym) ? ROW_AUX : ROW_BLANK;
                int below_num = -1, above_num = -1;
                for (int j = i + 1; j < nb; j++) {
                    if (g->body_accomp[j] != g->body_accomp[i]) break;
                    int jr = g->body[j]->role;
                    if (jr == ROW_CHORD || jr == ROW_LYRIC || jr == ROW_TIMESTAMP) break;
                    if (isnum[j] && vof[j] >= 0) { below_num = j; break; }
                }
                for (int j = i - 1; j >= 0; j--) {
                    if (g->body_accomp[j] != g->body_accomp[i]) break;
                    int jr = g->body[j]->role;
                    if (jr == ROW_CHORD || jr == ROW_LYRIC || jr == ROW_TIMESTAMP) break;
                    if (isnum[j] && vof[j] >= 0) { above_num = j; break; }
                }
                if ((below_num < 0 && above_num >= 0 && !has_pipe_seg) ||
                    (has_back_seg && !has_pipe_seg && !has_aux_sym && above_num >= 0)) {
                    rr->owner_voice_idx = vof[above_num];
                } else if (below_num >= 0) {
                    rr->owner_voice_idx = vof[below_num];
                }
            }
            if (!isnum[i] || vof[i] < 0) continue;
            Voice *vv = &ctx.voices[vof[i]];
            for (int u = i - 1; u >= 0 && vv->n_aux_above < 32; u--) {
                int ur = g->body[u]->role;
                if (isnum[u] || ur == ROW_CHORD || ur == ROW_LYRIC || ur == ROW_TIMESTAMP) break;
                if (g->body_accomp[u] != g->body_accomp[i]) break;
                int u_back = 0, u_pipe = 0, u_sym = 0;
                for (int k = 0; k < its[u].n; k++) {
                    if (its[u].it[k].kind == IT_SEG_BACK) u_back = 1;
                    else if (its[u].it[k].kind == IT_SEG_PIPE) u_pipe = 1;
                    else if (its[u].it[k].kind == IT_IGNORE) u_sym = 1;
                }
                if (u_back && !u_pipe && !u_sym) break;
                vv->aux_above[vv->n_aux_above++] = g->body[u]->lineno;
            }
            int d_end = i + 1;
            int hit_next_num = 0;
            for (; d_end < nb; d_end++) {
                int dr = g->body[d_end]->role;
                if (g->body_accomp[d_end] != g->body_accomp[i]) break;
                if (isnum[d_end]) { hit_next_num = 1; break; }
                if (dr == ROW_CHORD || dr == ROW_LYRIC || dr == ROW_TIMESTAMP) break;
            }
            for (int d = i + 1; d < d_end && vv->n_aux_below < 32; d++) {
                int has_pipe = 0, has_back = 0;
                for (int k = 0; k < its[d].n; k++) {
                    if (its[d].it[k].kind == IT_SEG_PIPE) has_pipe = 1;
                    else if (its[d].it[k].kind == IT_SEG_BACK) has_back = 1;
                }
                if (!hit_next_num) {
                    if (has_pipe) break;
                    vv->aux_below[vv->n_aux_below++] = g->body[d]->lineno;
                } else {
                    if (!has_back) break;
                    vv->aux_below[vv->n_aux_below++] = g->body[d]->lineno;
                }
            }
        }

        for (int i = 0; i < nlyric; i++) free(lyric_texts[i]);
        free(row_scope);

        for (int i = 0; i < nb; i++) {
            for (int k = 0; k < its[i].n; k++) free(its[i].it[k].text);
            free(its[i].it);
        }
        free(its); free(isnum); free(vof);
        free(g_cur_segs); g_cur_segs = NULL; g_ncur_segs = 0;
        free(g_cur_keys); g_cur_keys = NULL; g_ncur_keys = 0;

        /* 时间轴段记录(按作品独立判断首段、跨组变化与组内中途 |7/8 换拍及 |=K 转调,动态扩容) */
        int seg_start = INT_MAX;
        for (int s2 = 0; s2 < nvrec; s2++)
            if (vrecs[s2].group_idx == gi) {
                Voice *sv = &ctx.voices[vrecs[s2].vidx];
                if (sv->n > 0 && sv->notes[0].col < seg_start) seg_start = sv->notes[0].col;
            }
        int gm_cnt = 0;
        for (int mi = 0; mi < g_nmeters; mi++)
            if (g_meters[mi].work == g->work && g_meters[mi].group_idx == gi) gm_cnt++;
        int gk_cnt = 0;
        for (int ki = 0; ki < g_nkeys; ki++)
            if (g_keys[ki].work == g->work && g_keys[ki].group_idx == gi) gk_cnt++;
        int prev_same_work = (nsegs > 0 && segs[nsegs - 1].work == g->work);
        int base_diff = (!prev_same_work ||
            ctx.gs.beats != segs[nsegs - 1].beats ||
            ctx.gs.beat_type != segs[nsegs - 1].beat_type ||
            ctx.gs.fifths != segs[nsegs - 1].fifths ||
            ctx.gs.is_minor != segs[nsegs - 1].is_minor ||
            head_tempo_explicit);
        /* 空续组(seg_start == INT_MAX)无论是否带组头元数据变化，均不得压入 start_col=0 的段覆盖前序组 */
        if (base_diff && (!prev_same_work || seg_start != INT_MAX)) {
            if (nsegs >= segcap) {
                segcap = segcap ? segcap * 2 : 64;
                segs = (TimeSeg *)realloc(segs, (size_t)segcap * sizeof(TimeSeg));
            }
            TimeSeg *ts = &segs[nsegs++];
            memset(ts, 0, sizeof(*ts));
            /* 作品首段强制锚定 start_col=0，防止弱起前导空格令全曲小节线偏移 */
            if (!prev_same_work) {
                ts->start_col = 0;
            } else {
                int sc = (seg_start == INT_MAX) ? segs[nsegs - 2].start_col : seg_start;
                if (sc < segs[nsegs - 2].start_col) sc = segs[nsegs - 2].start_col;
                ts->start_col = sc;
            }
            ts->beats = ctx.gs.beats > 0 ? ctx.gs.beats : 4;
            ts->beat_type = ctx.gs.beat_type > 0 ? ctx.gs.beat_type : 4;
            ts->mcols = mcols_from_meter(ts->beats, ts->beat_type);
            ts->fifths = ctx.gs.fifths; ts->is_minor = ctx.gs.is_minor;
            ts->key_root = ctx.gs.key_root ? ctx.gs.key_root : 'C';
            ts->key_alter = ctx.gs.key_alter;
            ts->chord_follow = ctx.gs.chord_follow;
            ts->tempo = ctx.gs.tempo;
            ts->raw_tempo = ctx.gs.head_raw_tempo;
            ts->display_tempo = ctx.gs.tempo;
            ts->tempo_mode = ctx.gs.tempo_mode;
            ts->head_tempo_kind = ctx.gs.head_tempo_kind;
            ts->ratio_a = ctx.gs.head_ratio_a;
            ts->ratio_b = ctx.gs.head_ratio_b;
            ts->tempo_valid = (!prev_same_work) ? ctx.gs.tempo_valid : head_tempo_explicit;
            ts->seg_group = gi;
            ts->work = g->work;
            ts->accu = accu_from_beat_type(ts->beat_type);
            ts->measure_base = 0;
            ts->bar_origin_col = ts->start_col;
            ts->bar_measure_base = 0;
            ts->key_only = 0;
        }
        if ((gm_cnt > 0 || gk_cnt > 0) && nsegs > 0 && segs[nsegs - 1].work == g->work) {
            MeterEv *gm = gm_cnt > 0 ? (MeterEv *)malloc((size_t)gm_cnt * sizeof(MeterEv)) : NULL;
            KeyEv   *gk = gk_cnt > 0 ? (KeyEv *)malloc((size_t)gk_cnt * sizeof(KeyEv)) : NULL;
            int mpos = 0, kpos = 0;
            for (int mi = 0; mi < g_nmeters; mi++)
                if (g_meters[mi].work == g->work && g_meters[mi].group_idx == gi)
                    gm[mpos++] = g_meters[mi];
            for (int ki = 0; ki < g_nkeys; ki++)
                if (g_keys[ki].work == g->work && g_keys[ki].group_idx == gi)
                    gk[kpos++] = g_keys[ki];
            if (gm_cnt > 1) qsort(gm, (size_t)gm_cnt, sizeof(MeterEv), meter_ev_cmp);
            if (gk_cnt > 1) qsort(gk, (size_t)gk_cnt, sizeof(KeyEv), key_ev_cmp);

            int *ev_cols = (int *)malloc((size_t)(gm_cnt + gk_cnt) * sizeof(int));
            int nev = 0;
            for (int mi = 0; mi < gm_cnt; mi++) ev_cols[nev++] = gm[mi].col;
            for (int ki = 0; ki < gk_cnt; ki++) ev_cols[nev++] = gk[ki].col;
            qsort(ev_cols, (size_t)nev, sizeof(int), cmp_int_asc);
            int uev = 0;
            for (int ei = 0; ei < nev; ei++)
                if (uev == 0 || ev_cols[ei] != ev_cols[uev - 1]) ev_cols[uev++] = ev_cols[ei];

            for (int ei = 0; ei < uev; ei++) {
                int ec = ev_cols[ei];
                const MeterEv *mev = NULL;
                for (int mi = 0; mi < gm_cnt; mi++) if (gm[mi].col == ec) mev = &gm[mi];
                const KeyEv *kev = NULL;
                for (int ki = 0; ki < gk_cnt; ki++) if (gk[ki].col == ec) kev = &gk[ki];

                TimeSeg *prev = &segs[nsegs - 1];
                int nb_m = mev ? mev->beats : prev->beats;
                int nd_m = mev ? mev->beat_type : prev->beat_type;
                int nf_k = kev ? kev->fifths : prev->fifths;
                int nm_k = kev ? kev->is_minor : prev->is_minor;
                char nkr = kev ? kev->key_root : (prev->key_root ? prev->key_root : 'C');
                int  nka = kev ? kev->key_alter : prev->key_alter;
                int  ncf = kev ? kev->chord_follow : prev->chord_follow;

                if (mev && g_collect_diag && (16 * nb_m) % nd_m != 0) {
                    char msg[160];
                    snprintf(msg, sizeof(msg), "|%d/%d 每小节列数非整数(16*%d/%d)，已按 %d 列取整",
                             nb_m, nd_m, nb_m, nd_m, mcols_from_meter(nb_m, nd_m));
                    tymp_diag_push(1, mev->line, mev->col, "METER_FRAC_COLS", msg);
                }
                int mc = mcols_from_meter(nb_m, nd_m);
                int ac = accu_from_beat_type(nd_m);
                int changed = (nb_m != prev->beats || nd_m != prev->beat_type ||
                               nf_k != prev->fifths || nm_k != prev->is_minor ||
                               nkr != prev->key_root || nka != prev->key_alter);
                if (ec <= prev->start_col) {
                    prev->beats = nb_m; prev->beat_type = nd_m;
                    prev->mcols = mc; prev->accu = ac;
                    prev->fifths = nf_k; prev->is_minor = nm_k;
                    prev->key_root = nkr; prev->key_alter = nka; prev->chord_follow = ncf;
                } else if (changed) {
                    int meter_changed = (mev != NULL || nb_m != prev->beats || nd_m != prev->beat_type || mc != prev->mcols);
                    int bar_orig = prev->key_only ? prev->bar_origin_col : prev->start_col;
                    int rel = ec - bar_orig;
                    if (mev && g_collect_diag && prev->mcols > 0 && (rel % prev->mcols) != 0) {
                        char msg[180];
                        snprintf(msg, sizeof(msg), "|%d/%d 未落在上一拍号(%d/%d)小节线上(偏移 +%d 列)，前一小节将截断补休止",
                                 nb_m, nd_m, prev->beats, prev->beat_type, rel % prev->mcols);
                        tymp_diag_push(1, mev->line, mev->col, "METER_OFF_BARLINE", msg);
                    }
                    TimeSeg snapshot = *prev;
                    if (nsegs >= segcap) {
                        segcap = segcap ? segcap * 2 : 64;
                        segs = (TimeSeg *)realloc(segs, (size_t)segcap * sizeof(TimeSeg));
                    }
                    TimeSeg *ts = &segs[nsegs++];
                    memset(ts, 0, sizeof(*ts));
                    ts->start_col = ec;
                    ts->mcols = mc;
                    ts->beats = nb_m;
                    ts->beat_type = nd_m;
                    ts->fifths = nf_k;
                    ts->is_minor = nm_k;
                    ts->key_root = nkr;
                    ts->key_alter = nka;
                    ts->chord_follow = ncf;
                    ts->tempo = snapshot.tempo;
                    ts->display_tempo = snapshot.display_tempo;
                    ts->tempo_dotted = snapshot.tempo_dotted;
                    ts->tempo_mode = snapshot.tempo_mode;
                    ts->head_tempo_kind = TYMP_DIR_TEMPO_NONE;
                    ts->tempo_valid = 0;
                    ts->seg_group = gi;
                    ts->work = g->work;
                    ts->accu = ac;
                    ts->measure_base = 0;
                    ts->key_only = meter_changed ? 0 : 1;
                    ts->bar_origin_col = ts->key_only ? bar_orig : ec;
                    ts->bar_measure_base = 0;
                }
            }
            /* 将组尾最终拍号与调号延续到后续续组 */
            ctx.gs.beats = segs[nsegs - 1].beats;
            ctx.gs.beat_type = segs[nsegs - 1].beat_type;
            ctx.gs.accu = segs[nsegs - 1].accu;
            ctx.gs.fifths = segs[nsegs - 1].fifths;
            ctx.gs.is_minor = segs[nsegs - 1].is_minor;
            if (segs[nsegs - 1].key_root) ctx.gs.key_root = segs[nsegs - 1].key_root;
            ctx.gs.key_alter = segs[nsegs - 1].key_alter;
            ctx.gs.chord_follow = segs[nsegs - 1].chord_follow;
            free(ev_cols);
            free(gm);
            free(gk);
        }
    }
    if (cur_wch >= 0 && cur_wch < nworks) work_ch_end[cur_wch] = ctx.gs.nchords;

    /* 按作品分别累计时间轴段 measure_base(纯中途转调 key_only 沿用当前小节网格，不拆小节/不插假休止) */
    for (int s2 = 0; s2 < nsegs; s2++) {
        if (s2 == 0 || segs[s2].work != segs[s2 - 1].work) {
            segs[s2].measure_base = 0;
            segs[s2].bar_origin_col = segs[s2].start_col;
            segs[s2].bar_measure_base = 0;
            segs[s2].key_only = 0;
            continue;
        }
        int prev_orig = segs[s2 - 1].bar_origin_col;
        int prev_mbase = segs[s2 - 1].bar_measure_base;
        int prev_mc = segs[s2 - 1].mcols > 0 ? segs[s2 - 1].mcols : 16;
        int len = segs[s2].start_col - prev_orig;
        if (len < 0) len = 0;
        if (segs[s2].key_only) {
            segs[s2].bar_origin_col = prev_orig;
            segs[s2].bar_measure_base = prev_mbase;
            segs[s2].measure_base = prev_mbase + len / prev_mc;
        } else {
            segs[s2].measure_base = prev_mbase + (len + prev_mc - 1) / prev_mc;
            segs[s2].bar_origin_col = segs[s2].start_col;
            segs[s2].bar_measure_base = segs[s2].measure_base;
        }
    }

    /* 统一时间轴速度演进: 解析 |vb / |vbr (3/8 倍数拍附点四分) / |vsA-B (比例变速) / |vbr 纯换拍重解释 */
    resolve_timeline_tempos(segs, nsegs, g_dirs, g_ndirs, nworks);

    if (hook) {
        TympGroupInfo *ginfo = (TympGroupInfo *)calloc((size_t)(ngroups > 0 ? ngroups : 1), sizeof(TympGroupInfo));
        for (int gi = 0; gi < ngroups; gi++) {
            ginfo[gi].index = gi;
            ginfo[gi].work = groups[gi].work;
            ginfo[gi].head_line = groups[gi].head ? groups[gi].head->lineno : 0;
            ginfo[gi].tail_line = groups[gi].tail ? groups[gi].tail->lineno : 0;
            ginfo[gi].accomp_split_line = groups[gi].accomp_split_line;
        }
        for (int gi = 0; gi < ngroups; gi++) {
            free(groups[gi].body);
            free(groups[gi].body_accomp);
        }
        free(groups);
        TympParsedView view;
        memset(&view, 0, sizeof(view));
        view.ctx = &ctx;
        view.rows = rows;
        view.nlines = nlines;
        view.head_width = doc_head_width;
        view.groups = ginfo;
        view.ngroups = ngroups;
        view.segs = segs;
        view.nsegs = nsegs;
        view.dirs = g_dirs;
        view.ndirs = g_ndirs;
        view.work_titles = (const char (*)[256])work_titles;
        view.work_authors = (const char (*)[256])work_authors;
        view.nworks = nworks;
        if (ctx.gs.ndefs > 0) {
            if (n_all_marks + ctx.gs.ndefs > cap_all_marks) {
                cap_all_marks = (n_all_marks + ctx.gs.ndefs) * 2;
                all_marks = (MarkDef *)realloc(all_marks, (size_t)cap_all_marks * sizeof(MarkDef));
            }
            for (int mi = 0; mi < ctx.gs.ndefs; mi++) {
                all_marks[n_all_marks] = ctx.gs.defs[mi];
                all_marks[n_all_marks].content = ctx.gs.defs[mi].content ? dup_str(ctx.gs.defs[mi].content) : NULL;
                n_all_marks++;
            }
        }
        view.work_ch_start = work_ch_start;
        view.work_ch_end = work_ch_end;
        view.all_marks = all_marks;
        view.n_all_marks = n_all_marks;
        view.parse_ms = (double)(clock() - t_start) * 1000.0 / (double)CLOCKS_PER_SEC;
        int hrc = hook(&view, userdata);
        for (int mi = 0; mi < n_all_marks; mi++) free(all_marks[mi].content);
        free(all_marks);
        free(ginfo);
        free(segs); free(work_ch_start); free(work_ch_end);
        free(work_titles); free(work_authors); free(vrecs);
        free(g_dirs); g_dirs = NULL; g_ndirs = g_dircap = 0;
        free(g_meters); g_meters = NULL; g_nmeters = g_metercap = 0;
        free(g_keys); g_keys = NULL; g_nkeys = g_keycap = 0;
        free(g_cur_keys); g_cur_keys = NULL; g_ncur_keys = 0;
        free(g_cur_segs); g_cur_segs = NULL; g_ncur_segs = 0;
        for (int i = 0; i < nlines; i++) { free(rows[i].head); free(rows[i].music); }
        free(rows);
        for (int i = 0; i < ctx.nvoices; i++) {
            free(ctx.voices[i].xml_id); free(ctx.voices[i].id);
            free(ctx.voices[i].name_en); free(ctx.voices[i].name_zh);
            for (int q = 0; q < ctx.voices[i].n; q++) {
                free(ctx.voices[i].notes[q].lyric);
                free(ctx.voices[i].notes[q].lyric_ruby);
            }
            free(ctx.voices[i].notes);
        }
        free(ctx.voices);
        for (int i = 0; i < ctx.gs.ndefs; i++) free(ctx.gs.defs[i].content);
        free(ctx.gs.defs); free(ctx.gs.chords);
        free(linenos);
        for (int i = 0; i < nlines; i++) free(lines[i]);
        free(lines);
        g_collect_diag = 0;
        return hrc;
    }
    for (int gi = 0; gi < ngroups; gi++) {
        free(groups[gi].body);
        free(groups[gi].body_accomp);
    }
    free(groups);

    /* ---- 输出(按作品分组;每作品一个 .musicxml) ---- */
    Score sc; memset(&sc, 0, sizeof(sc));
    sc.work_title = title; sc.composer = author;
    sc.parts = NULL; sc.nparts = nvrec;

    int measure_cols;
    if (nvrec > 0)
        measure_cols = 16 * vrecs[0].beats / (vrecs[0].beat_type ? vrecs[0].beat_type : 4);
    else
        measure_cols = 16 * ctx.gs.beats / (ctx.gs.beat_type ? ctx.gs.beat_type : 4);
    if (measure_cols <= 0) measure_cols = 16;
    g_fifths = ctx.gs.fifths;

    /* 补全副本(默认写出;-nodump 关闭) */
    if (!g_nodump) {
        char dname[1024];
        if (make_opt_path(src, ".expanded.tymp", dname, sizeof(dname)) != 0) {
            dname[0] = '\0';
        }
        FILE *df = dname[0] ? fopen(dname, "w") : NULL;
        if (df) {
            fprintf(df, "%s by %s\n", title, author);
            fprintf(df, "instruments: PNO\n");
            const char *kacc = gs_first.key_alter > 0 ? "#" : (gs_first.key_alter < 0 ? "b" : "");
            const char *kmin = gs_first.is_minor ? "m" : "";
            const char *knof = gs_first.chord_follow ? "" : "~";
            double t_out = gs_first.tempo > 0 ? gs_first.tempo : 120.0;
            if ((double)(int)(t_out + 0.5) == t_out) {
                fprintf(df, "{ |%d/%d |=%s%c%s%s |vb%.0f }||\n",
                        gs_first.beats > 0 ? gs_first.beats : 4,
                        gs_first.beat_type > 0 ? gs_first.beat_type : 4,
                        kacc, gs_first.key_root ? gs_first.key_root : 'C', kmin, knof, t_out);
            } else {
                fprintf(df, "{ |%d/%d |=%s%c%s%s |vb%.3f }||\n",
                        gs_first.beats > 0 ? gs_first.beats : 4,
                        gs_first.beat_type > 0 ? gs_first.beat_type : 4,
                        kacc, gs_first.key_root ? gs_first.key_root : 'C', kmin, knof, t_out);
            }
            for (int i = 0; i < nvrec; i++) {
                Voice *v = &ctx.voices[vrecs[i].vidx];
                int maxc = 0;
                for (int k = 0; k < v->n; k++)
                    if (v->notes[k].col > maxc) maxc = v->notes[k].col;
                /* 行头占每行首 hoff 列(机动行行头不被解析,但音乐起点
                 * 与数字行对齐;与原文「各行 || 同列」约定一致)。
                 * 鼓组/无音高写回原乐器 ID/名/程序号保持身份。 */
                char headbuf[64];
                if (v->kind == INS_DRUMKIT || v->kind == INS_UNPITCHED) {
                    snprintf(headbuf, sizeof(headbuf), "*#1:%s<%s$%d||",
                             v->id ? v->id
                                   : (v->kind == INS_DRUMKIT ? "DRUMS" : "Perc"),
                             v->name_en ? v->name_en : "",
                             v->program > 0 ? v->program : 1);
                } else {
                    headbuf[0] = 0;
                }
                int hoff = (int)strlen(headbuf);
                if (hoff < 4) hoff = 4;
                int cap = maxc + hoff + 128;
                char *line = (char *)malloc((size_t)cap + 1);
                if (!line) continue;
                for (int k = 0; k < cap; k++) line[k] = ' ';
                line[cap] = 0;

                /* 预扫描:格组首列与 = 段内 % 子连音组判定
                 * (%/%% 组成员 pct 标记 → 内容并入母组流) */
                int max_gid = 0;
                for (int k = 0; k < v->n; k++)
                    if (v->notes[k].grp_id > max_gid) max_gid = v->notes[k].grp_id;
                int *grp_first = (int *)malloc(((size_t)max_gid + 1) * sizeof(int));
                int *grp_sub = (int *)calloc((size_t)max_gid + 1, sizeof(int));
                if (!grp_first || !grp_sub) {
                    free(grp_first); free(grp_sub); free(line); continue;
                }
                for (int k2 = 0; k2 <= max_gid; k2++) grp_first[k2] = -1;
                for (int k = 0; k < v->n; k++) {
                    Note *nt2 = &v->notes[k];
                    int g2 = nt2->grp_id;
                    if (g2 <= 0 || g2 > max_gid || nt2->is_chord) continue;
                    if (grp_first[g2] < 0) grp_first[g2] = nt2->col;
                    if (nt2->pct) grp_sub[g2] = 1;   /* %/%% 子连音组 */
                }

                /* 主数字行与记号线集合(变音/八度记号各占一行) */
                char **symrows = NULL; int nsymr = 0, symcap = 0;
                char **octrows = NULL; int noctr = 0, octcap = 0;

                /* 格组机动行(|_ 段 + 内容流) */
                typedef struct {
                    char *buf; int col, gid;
                    int is_pow, k, eq_cols;   /* k = 下划线数;平分 = 原始列数 */
                    int stream, units;        /* 内容流位置与单位数 */
                    int last_den, last_cell_col;  /* 平分 / 分隔检测 */
                } GridRow;
                GridRow *grids = NULL; int ngrid = 0, gridcap = 0;

                /* 柱式续音按位声部行 */
                typedef struct {
                    char *buf;
                    char **symrows; int nsymr, symcap;
                    char **octrows; int noctr, octcap;
                    int *cols, *durs, nn, ncap;   /* 0 钉后处理 */
                    Voice sim;                    /* 独立度锚链 */
                } ToneLine;
                ToneLine *tones = NULL; int ntone = 0, tonecap = 0;

                /* 度锚链模拟(与二次转换解析侧同链:行头基准、无行内记号、
                 * 固定变音 0、clamp C3-G6;记号经机动行补足;
                 * 表头状态 = 首组状态) */
                Voice sim; memset(&sim, 0, sizeof(sim));
                GroupState simg = has_gs_first ? gs_first : ctx.gs;
                memset(simg.fixed_alter, 0, sizeof(simg.fixed_alter));

                /* 组首子连音暂存(若连续出现多个独立顶层 % 组,写入新组前先刷出旧组) */
                int pend_gid = 0, pend_span = 0, pend_hw = 1, pend_col = 0;
                int pend_digits[8], pend_al[8], pend_om[8], pend_nd = 0;

                /* 主数字行条目序(0 钉后处理:下一事件不在时值终点时补休止) */
                int *mcol = NULL, *mdur = NULL; int nm = 0, mcap = 0;

                int prev_col = -1, prev_pos = 0;
                for (int k = 0; k < v->n; k++) {
                    Note *nt = &v->notes[k];
                    int c = nt->col;
                    if (c < 0 || c >= cap) continue;
                    /* 仅跳过合成连音自动延续片(src_col_plus1 < 0 && !hold_limit)，保留显式 '_' 延音 */
                    if (nt->tie_stop && nt->src_col_plus1 < 0 && !nt->hold_limit && k > 0 && v->notes[k - 1].tie_start) continue;
                    /* 柱式位序 = 同列 is_chord 链长 */
                    int pos = (c == prev_col && nt->is_chord) ? prev_pos + 1 : 0;
                    prev_col = c; prev_pos = pos;
                    if (nt->tie_stop && nt->hold_limit > 0 && nt->grp_id == 0) {
                        /* 独立显式 '_' 延音: 写出 '_' 并登记到 mcol/mdur 防止 0 钉 pass 误覆写为 '0' */
                        if (!nt->is_chord && line[hoff + c] == ' ') {
                            line[hoff + c] = '_';
                            if (nm >= mcap) {
                                mcap = mcap ? mcap * 2 : 64;
                                mcol = (int *)realloc(mcol, (size_t)mcap * sizeof(int));
                                mdur = (int *)realloc(mdur, (size_t)mcap * sizeof(int));
                            }
                            mcol[nm] = c;
                            mdur[nm] = (nt->dur_tick == 0 && nt->dur > 0) ? nt->dur : -1;
                            nm++;
                        }
                        continue;
                    }
                    if (v->kind == INS_DRUMKIT || v->kind == INS_UNPITCHED) {
                        /* 无音高声部物化数字(键位由 source_degree 表达) */
                        if (nt->source_degree >= 1 && nt->source_degree <= 8)
                            line[hoff + c] = (char)('0' + nt->source_degree);
                        else line[hoff + c] = nt->step;
                        continue;
                    }
                    if (nt->grp_id != 0 && nt->dur_den > 1 && nt->tm_actual > 0 && !nt->pct) {
                        /* [..] 等分(成员同列):物化为 [数字] 括号形式;
                         * |[...] 管道等分(成员跨列)落入下方连音近似 */
                        int spread = 0;
                        for (int z = k + 1; z < v->n && v->notes[z].grp_id == nt->grp_id; z++)
                            if (v->notes[z].col != c) spread = 1;
                        if (!spread) {
                            if (nt->grp_ord == 0) {
                                if (hoff + c < cap) line[hoff + c] = '[';
                                if (nm >= mcap) {
                                    mcap = mcap ? mcap * 2 : 64;
                                    mcol = (int *)realloc(mcol, (size_t)mcap * sizeof(int));
                                    mdur = (int *)realloc(mdur, (size_t)mcap * sizeof(int));
                                }
                                mcol[nm] = c; mdur[nm] = -1; nm++;
                            }
                            int al = 0, om = 0;
                            int dg = dump_pick_degree(nt, &sim, &simg, &al, &om);
                            if (hoff + c + 1 + nt->grp_ord < cap)
                                line[hoff + c + 1 + nt->grp_ord] = (char)('0' + dg);
                            int last = !(k + 1 < v->n && v->notes[k + 1].grp_id == nt->grp_id);
                            if (last && hoff + c + 2 + nt->grp_ord < cap)
                                line[hoff + c + 2 + nt->grp_ord] = ']';
                            continue;
                        }
                    }
                    if (nt->grp_id != 0 && nt->dur_den > 1 && nt->tm_actual > 0) {
                        /* 连音组:%/%% 头写在组首列(pct==2 写 %%,单 % 5-7 连音保持单 %) */
                        int hw = (nt->pct == 2) ? 2 : 1;
                        if (nt->grp_ord == 0) {
                            line[hoff + c] = '%';
                            if (hw == 2 && hoff + c + 1 < cap) line[hoff + c + 1] = '%';
                            if (nm >= mcap) {
                                mcap = mcap ? mcap * 2 : 64;
                                mcol = (int *)realloc(mcol, (size_t)mcap * sizeof(int));
                                mdur = (int *)realloc(mdur, (size_t)mcap * sizeof(int));
                            }
                            mcol[nm] = c; mdur[nm] = -1; nm++;
                        }
                        int mc_pos = hoff + c + hw + nt->grp_ord;
                        if (mc_pos >= cap) continue;
                        if (nt->tie_stop && nt->hold_limit > 0) {
                            if (!nt->is_chord) line[mc_pos] = '_';
                            continue;
                        }
                        int al = 0, om = 0;
                        int dg = dump_pick_degree(nt, &sim, &simg, &al, &om);
                        if (nt->is_chord) {
                            if (mc_pos - 1 >= hoff) line[mc_pos - 1] = '{';
                            line[mc_pos] = (char)('0' + dg);
                            if (mc_pos + 1 < cap) line[mc_pos + 1] = '}';
                        } else {
                            line[mc_pos] = (char)('0' + dg);
                        }
                        dump_put_marks(&symrows, &nsymr, &symcap, cap, mc_pos, al, al > 0 ? '+' : '-');
                        dump_put_marks(&octrows, &noctr, &octcap, cap, mc_pos, om, om > 0 ? '\'' : '.');
                        continue;
                    }
                    if (nt->grp_id != 0 && nt->dur_den > 1) {
                        /* 细分格/平分 + = 段内 % 子连音 */
                        GridRow *gr = (ngrid > 0) ? &grids[ngrid - 1] : NULL;
                        if (nt->pct) {
                            /* % 子连音:母组流内 %+成员(成员记号不可表达:
                             * 仅首成员八度可经机动行修正,近似) */
                            int span = nt->dur_num / 15;
                            int span_now = gr ? (gr->is_pow
                                ? ((gr->units + (1 << gr->k) - 1) >> gr->k)
                                : gr->eq_cols) : 0;
                            if (gr && c >= gr->col && c < gr->col + span_now) {
                                int hw2 = span == 8 ? 2 : 1;
                                if (gr->stream < cap) gr->buf[gr->stream] = '%';
                                if (span == 8 && gr->stream + 1 < cap)
                                    gr->buf[gr->stream + 1] = '%';
                                int nd2 = 0;
                                while (nd2 < 8 && k + nd2 < v->n &&
                                       v->notes[k + nd2].grp_id == nt->grp_id &&
                                       v->notes[k + nd2].pct) nd2++;
                                for (int u2 = 0; u2 < nd2; u2++) {
                                    Note *mb = &v->notes[k + u2];
                                    int al2 = 0, om2 = 0;
                                    int dg2 = dump_pick_degree(mb, &sim, &simg, &al2, &om2);
                                    int sp2 = gr->stream + hw2 + u2;
                                    if (sp2 < cap) gr->buf[sp2] = (char)('0' + dg2);
                                    if (u2 == 0 && om2 != 0)
                                        dump_put_marks(&octrows, &noctr, &octcap, cap, hoff + c,
                                                       om2, om2 > 0 ? '\'' : '.');
                                }
                                for (int u2 = nd2; u2 < span - 1; u2++) {
                                    int sp2 = gr->stream + hw2 + u2;
                                    if (sp2 < cap) gr->buf[sp2] = '_';  /* 窗口占位 */
                                }
                                gr->stream += span;
                                gr->units++;
                                k += nd2 - 1;
                                continue;
                            }
                            /* 组首/独立:若已有未并入的旧暂存组,先刷出避免覆盖 */
                            if (pend_gid && pend_nd > 0) {
                                flush_pend_pct(line, cap, hoff, &symrows, &nsymr, &symcap,
                                               &octrows, &noctr, &octcap,
                                               &pend_gid, pend_span, pend_hw, pend_col,
                                               pend_digits, pend_al, pend_om, &pend_nd);
                            }
                            pend_gid = nt->grp_id; pend_span = span;
                            pend_hw = (nt->pct == 2) ? 2 : 1; pend_col = c;
                            pend_nd = 0;
                            while (pend_nd < 8 && k + pend_nd < v->n &&
                                   v->notes[k + pend_nd].grp_id == nt->grp_id &&
                                   v->notes[k + pend_nd].pct) {
                                Note *mb = &v->notes[k + pend_nd];
                                int al2 = 0, om2 = 0;
                                pend_digits[pend_nd] = dump_pick_degree(mb, &sim, &simg, &al2, &om2);
                                pend_al[pend_nd] = al2;
                                pend_om[pend_nd] = om2;
                                pend_nd++;
                            }
                            k += pend_nd - 1;
                            continue;
                        }
                        if (nt->grp_ord == 0) {
                            if (ngrid >= gridcap) {
                                gridcap = gridcap ? gridcap * 2 : 8;
                                grids = (GridRow *)realloc(grids, (size_t)gridcap * sizeof(GridRow));
                            }
                            GridRow *gr2 = &grids[ngrid++];
                            memset(gr2, 0, sizeof(*gr2));
                            gr2->buf = (char *)malloc((size_t)cap + 1);
                            for (int a2 = 0; a2 < cap; a2++) gr2->buf[a2] = ' ';
                            gr2->buf[cap] = 0;
                            gr2->col = c; gr2->gid = nt->grp_id;
                            int k2 = 0;
                            while ((1 << k2) < nt->dur_den) k2++;
                            gr2->is_pow = ((1 << k2) == nt->dur_den);
                            gr2->k = k2;
                            gr2->eq_cols = nt->dur_num / 15;
                            gr2->buf[hoff + c] = '|';
                            if (gr2->is_pow)
                                for (int u2 = 0; u2 < k2; u2++) gr2->buf[hoff + c + 1 + u2] = '_';
                            gr2->stream = hoff + c + 1 + (gr2->is_pow ? k2 : 0);
                            if (nm >= mcap) {
                                mcap = mcap ? mcap * 2 : 64;
                                mcol = (int *)realloc(mcol, (size_t)mcap * sizeof(int));
                                mdur = (int *)realloc(mdur, (size_t)mcap * sizeof(int));
                            }
                            mcol[nm] = c; mdur[nm] = -1; nm++;
                            /* 组首子连音:并入流首(组首 % 与母组首列同列) */
                            if (pend_gid && pend_nd > 0 && pend_col == c) {
                                int hw2 = pend_span == 8 ? 2 : 1;
                                if (gr2->stream < cap) gr2->buf[gr2->stream] = '%';
                                if (pend_span == 8 && gr2->stream + 1 < cap)
                                    gr2->buf[gr2->stream + 1] = '%';
                                for (int u2 = 0; u2 < pend_nd; u2++)
                                    if (gr2->stream + hw2 + u2 < cap)
                                        gr2->buf[gr2->stream + hw2 + u2] = (char)('0' + pend_digits[u2]);
                                gr2->stream += pend_span;
                                gr2->units++;
                                pend_gid = 0; pend_nd = 0;
                            }
                        }
                        GridRow *gr2 = (ngrid > 0) ? &grids[ngrid - 1] : NULL;
                        if (!gr2) continue;
                        /* 平分:段边界(/ 分隔;den 变化或列跳跃 >1) */
                        if (!gr2->is_pow && gr2->last_den != 0 &&
                            (nt->dur_den != gr2->last_den ||
                             c > gr2->last_cell_col + 1) &&
                            gr2->stream < cap) {
                            gr2->buf[gr2->stream++] = '/';
                        }
                        if (nt->is_rest) {
                            if (gr2->stream < cap) gr2->buf[gr2->stream] = '0';
                            gr2->stream++;
                            gr2->units++;
                            gr2->last_den = nt->dur_den;
                            gr2->last_cell_col = c;
                            continue;
                        }
                        int al = 0, om = 0;
                        int dg = dump_pick_degree(nt, &sim, &simg, &al, &om);
                        /* 同列多格:仅首格写记号(同列命中首格,近似) */
                        int first_cell = !gr2->is_pow ||
                            ((nt->grp_ord & ((1 << gr2->k) - 1)) == 0);
                        int next_is_ch = (k + 1 < v->n &&
                                          v->notes[k + 1].is_chord &&
                                          v->notes[k + 1].col == c &&
                                          v->notes[k + 1].grp_id == nt->grp_id);
                        if (nt->is_chord || next_is_ch) {
                            /* 格内柱式:{..} 内嵌;首成员开 '{',末成员闭 '}',变音按 |al| 写出 +/- */
                            int sp = gr2->stream;
                            int abs_al = al < 0 ? -al : al;
                            if (sp < cap) {
                                if (!nt->is_chord) gr2->buf[sp++] = '{';
                                if (sp < cap) gr2->buf[sp++] = (char)('0' + dg);
                                for (int u2 = 0; u2 < abs_al && sp < cap; u2++)
                                    gr2->buf[sp++] = al > 0 ? '+' : '-';
                                if (!next_is_ch && sp < cap) gr2->buf[sp++] = '}';
                            }
                            gr2->stream = sp;
                            if (first_cell && !nt->is_chord && om != 0)
                                dump_put_marks(&octrows, &noctr, &octcap, cap, hoff + c,
                                               om, om > 0 ? '\'' : '.');
                            if (!next_is_ch) gr2->units++;
                            gr2->last_den = nt->dur_den;
                            gr2->last_cell_col = c;
                            continue;
                        }
                        if (gr2->stream < cap)
                            gr2->buf[gr2->stream] = (char)('0' + dg);
                        gr2->stream++;
                        gr2->units++;
                        if (first_cell) {
                            dump_put_marks(&symrows, &nsymr, &symcap, cap, hoff + c, al, al > 0 ? '+' : '-');
                            dump_put_marks(&octrows, &noctr, &octcap, cap, hoff + c, om, om > 0 ? '\'' : '.');
                        }
                        gr2->last_den = nt->dur_den;
                        gr2->last_cell_col = c;
                        continue;
                    }
                    /* 普通音/柱式:唱名 + 记号机动行;柱式续音 → 按位声部行 */
                    if (nt->is_rest) {
                        line[hoff + c] = '0';
                        if (nm >= mcap) {
                            mcap = mcap ? mcap * 2 : 64;
                            mcol = (int *)realloc(mcol, (size_t)mcap * sizeof(int));
                            mdur = (int *)realloc(mdur, (size_t)mcap * sizeof(int));
                        }
                        mcol[nm] = c; mdur[nm] = -1; nm++;
                        continue;
                    }
                    if (pos > 0) {
                        /* 柱式续音:第 pos 位声部行(每音不再独立成行);
                         * 位行独立度锚链(二次转换各行自成声部) */
                        if (pos > ntone) {
                            int old = ntone;
                            if (ntone >= tonecap) {
                                tonecap = tonecap ? tonecap * 2 : 8;
                                tones = (ToneLine *)realloc(tones, (size_t)tonecap * sizeof(ToneLine));
                                memset(tones + old, 0, (size_t)(tonecap - old) * sizeof(ToneLine));
                            }
                            for (int t = old; t < pos; t++) {
                                ToneLine *tl = &tones[t];
                                tl->buf = (char *)malloc((size_t)cap + 1);
                                for (int a2 = 0; a2 < cap; a2++) tl->buf[a2] = ' ';
                                tl->buf[cap] = 0;
                                ntone++;
                            }
                        }
                        ToneLine *tl = &tones[pos - 1];
                        int al2 = 0, om2 = 0;
                        int dg2 = dump_pick_degree(nt, &tl->sim, &simg, &al2, &om2);
                        tl->buf[hoff + c] = (char)('0' + dg2);
                        dump_put_marks(&tl->symrows, &tl->nsymr, &tl->symcap, cap, hoff + c, al2, al2 > 0 ? '+' : '-');
                        dump_put_marks(&tl->octrows, &tl->noctr, &tl->octcap, cap, hoff + c, om2, om2 > 0 ? '\'' : '.');
                        if (tl->nn >= tl->ncap) {
                            tl->ncap = tl->ncap ? tl->ncap * 2 : 16;
                            tl->cols = (int *)realloc(tl->cols, (size_t)tl->ncap * sizeof(int));
                            tl->durs = (int *)realloc(tl->durs, (size_t)tl->ncap * sizeof(int));
                        }
                        tl->cols[tl->nn] = c;
                        tl->durs[tl->nn] = nt->dur > 0 ? nt->dur : 1;
                        tl->nn++;
                        continue;
                    }
                    {
                        int al = 0, om = 0;
                        int dg = dump_pick_degree(nt, &sim, &simg, &al, &om);
                        if (line[hoff + c] == ' ')   /* 同列多音首写胜出(与解析侧一致) */
                            line[hoff + c] = (char)('0' + dg);
                        dump_put_marks(&symrows, &nsymr, &symcap, cap, hoff + c, al, al > 0 ? '+' : '-');
                        dump_put_marks(&octrows, &noctr, &octcap, cap, hoff + c, om, om > 0 ? '\'' : '.');
                        if (nm >= mcap) {
                            mcap = mcap ? mcap * 2 : 64;
                            mcol = (int *)realloc(mcol, (size_t)mcap * sizeof(int));
                            mdur = (int *)realloc(mdur, (size_t)mcap * sizeof(int));
                        }
                        mcol[nm] = c;
                        mdur[nm] = (nt->dur_tick == 0 && nt->dur > 0) ? nt->dur : -1;
                        nm++;
                    }
                }

                /* 主数字行:0 钉(下一事件不在时值终点处时补休止,
                 * 对应原文数字行上终止时值的 - 记号;小节边界不钉,
                 * 时值到小节末自然截止) */
                int dmcols = 16 * gs_first.beats /
                             (gs_first.beat_type ? gs_first.beat_type : 4);
                if (dmcols <= 0) dmcols = 16;
                for (int q2 = 0; q2 < nm; q2++) {
                    if (mdur[q2] <= 0) continue;
                    int c2 = mcol[q2], d2 = mdur[q2];
                    int next = (q2 + 1 < nm) ? mcol[q2 + 1] : -1;
                    if (next != c2 + d2 && (c2 + d2) % dmcols != 0 &&
                        hoff + c2 + d2 < cap)
                        line[hoff + c2 + d2] = '0';
                }
                /* = 段长度按单位数补写(格组:单位数/2^k 列;平分:原始列数) */
                for (int g2 = 0; g2 < ngrid; g2++) {
                    GridRow *gr = &grids[g2];
                    int ncols = gr->is_pow ? ((gr->units + (1 << gr->k) - 1) >> gr->k)
                                           : gr->eq_cols;
                    for (int u2 = 0; u2 < ncols && hoff + gr->col + u2 < cap; u2++)
                        line[hoff + gr->col + u2] = '=';
                }
                /* 按位声部行:0 钉(下一同位事件不在时值终点处时补休止;
                 * 末音无后继同样钉住,避免时值延伸到小节末;
                 * 小节边界不钉,时值到小节末自然截止) */
                for (int t = 0; t < ntone; t++) {
                    ToneLine *tl = &tones[t];
                    for (int q2 = 0; q2 < tl->nn; q2++) {
                        int c2 = tl->cols[q2], d2 = tl->durs[q2];
                        int next = (q2 + 1 < tl->nn) ? tl->cols[q2 + 1] : -1;
                        if (next != c2 + d2 && (c2 + d2) % dmcols != 0 &&
                            hoff + c2 + d2 < cap)
                            tl->buf[hoff + c2 + d2] = '0';
                    }
                }
                /* 顶层 % 连音组(无母组格):数字行 % 形式 + 成员记号 */
                flush_pend_pct(line, cap, hoff, &symrows, &nsymr, &symcap,
                               &octrows, &noctr, &octcap,
                               &pend_gid, pend_span, pend_hw, pend_col,
                               pend_digits, pend_al, pend_om, &pend_nd);

                /* 写出:每行同列行头(*N||,N = 行首音八度基准)——含机动行,
                 * 行头只对数字行生效,但所有行音乐起点须一致(列对齐) */
                if (v->kind != INS_DRUMKIT && v->kind != INS_UNPITCHED)
                    snprintf(headbuf, sizeof(headbuf), "*%d||",
                             sim.has_anchor ? (int)sim.octave_base : 4);
                for (int r = 0; r < nsymr; r++) dump_write_row_head(df, symrows[r], cap, headbuf);
                for (int r = 0; r < noctr; r++) dump_write_row_head(df, octrows[r], cap, headbuf);
                for (int g2 = 0; g2 < ngrid; g2++) dump_write_row_head(df, grids[g2].buf, cap, headbuf);
                dump_write_row_head(df, line, cap, headbuf);
                for (int t = 0; t < ntone; t++) {
                    ToneLine *tl = &tones[t];
                    char th[64];
                    snprintf(th, sizeof(th), "*%d||",
                             tl->sim.has_anchor ? (int)tl->sim.octave_base : 4);
                    for (int r = 0; r < tl->nsymr; r++) dump_write_row_head(df, tl->symrows[r], cap, th);
                    for (int r = 0; r < tl->noctr; r++) dump_write_row_head(df, tl->octrows[r], cap, th);
                    dump_write_row_head(df, tl->buf, cap, th);
                }
                /* 释放 */
                for (int r = 0; r < nsymr; r++) free(symrows[r]);
                free(symrows);
                for (int r = 0; r < noctr; r++) free(octrows[r]);
                free(octrows);
                for (int g2 = 0; g2 < ngrid; g2++) free(grids[g2].buf);
                free(grids);
                for (int t = 0; t < ntone; t++) {
                    ToneLine *tl = &tones[t];
                    for (int r = 0; r < tl->nsymr; r++) free(tl->symrows[r]);
                    free(tl->symrows);
                    for (int r = 0; r < tl->noctr; r++) free(tl->octrows[r]);
                    free(tl->octrows);
                    free(tl->buf); free(tl->cols); free(tl->durs);
                }
                free(tones);
                free(line);
                free(mcol); free(mdur);
                free(grp_first); free(grp_sub);
            }
            fprintf(df, "}||\n");
            fclose(df);
            if (g_verbose) fprintf(stderr, "补全副本已写出: %s\n", dname);
        }
    }

    /* --- 预展开:按各作品独立时间轴拆分跨小节音符(支持连音跨 2+ 小节) --- */
    Note **obuf = (Note **)calloc(nvrec ? (size_t)nvrec : 1, sizeof(Note *));
    int    *on   = (int *)calloc(nvrec ? (size_t)nvrec : 1, sizeof(int));
    int    *ocap = (int *)calloc(nvrec ? (size_t)nvrec : 1, sizeof(int));
    int    *work_max_m = (int *)calloc((size_t)nworks, sizeof(int));
    TimeSeg *wsegs_tmp = (TimeSeg *)malloc((size_t)(nsegs > 0 ? nsegs : 1) * sizeof(TimeSeg));
    for (int i = 0; i < nvrec; i++) {
        int vw = vrecs[i].work;
        int wnsegs = 0;
        for (int s2 = 0; s2 < nsegs; s2++) if (segs[s2].work == vw) wsegs_tmp[wnsegs++] = segs[s2];
        Voice *v = &ctx.voices[vrecs[i].vidx];
        for (int k = 0; k < v->n; k++) {
            Note *nt = &v->notes[k];
            int col = nt->col, dur = nt->dur > 0 ? nt->dur : 1;
            int avail0 = avail_cols_at(wsegs_tmp, wnsegs, col);
            if (nt->dur_tick > 0 && dur > avail0) {
                /* 同列连音组跨小节(支持跨任意多个小节):按顺序消耗各小节 tick 预算，仅切分真正跨线的单个成员 */
                int gn = 1;
                while (k + gn < v->n && v->notes[k + gn].col == col
                       && v->notes[k + gn].dur_tick > 0) gn++;
                int *slot_lo = (int *)malloc((size_t)gn * sizeof(int));
                int *slot_hi = (int *)malloc((size_t)gn * sizeof(int));
                int *slot_rem = (int *)malloc((size_t)gn * sizeof(int));
                int *slot_started = (int *)calloc((size_t)gn, sizeof(int));
                int nslots = 0, total_ticks = 0;
                for (int q = 0; q < gn; ) {
                    int lo = q, hi = q;
                    while (hi + 1 < gn && v->notes[k + hi + 1].is_chord) hi++;
                    slot_lo[nslots] = lo;
                    slot_hi[nslots] = hi;
                    slot_rem[nslots] = v->notes[k + lo].dur_tick;
                    total_ticks += slot_rem[nslots];
                    nslots++;
                    q = hi + 1;
                }
                int cur_c = col, rem_d = dur, cur_slot = 0, rem_tot = total_ticks;
                while (rem_d > 0 && cur_slot < nslots) {
                    int av = avail_cols_at(wsegs_tmp, wnsegs, cur_c);
                    int dp = rem_d > av ? av : rem_d;
                    int last_p = (dp == rem_d);
                    int budget = last_p ? rem_tot : (dp * 15);
                    if (budget > rem_tot) budget = rem_tot;
                    while (budget > 0 && cur_slot < nslots) {
                        int take = slot_rem[cur_slot] <= budget ? slot_rem[cur_slot] : budget;
                        int finishes_slot = (take == slot_rem[cur_slot]);
                        for (int q = slot_lo[cur_slot]; q <= slot_hi[cur_slot]; q++) {
                            Note *nn = &v->notes[k + q];
                            if (on[i] >= ocap[i]) {
                                ocap[i] = ocap[i] ? ocap[i] * 2 : 128;
                                obuf[i] = (Note *)realloc(obuf[i], (size_t)ocap[i] * sizeof(Note));
                            }
                            Note tt = *nn;
                            tt.col = cur_c; tt.dur = dp;
                            tt.dur_tick = take;
                            tt.dur_num = 0; tt.dur_den = 0;
                            tt.grp_id = 0; tt.grp_ord = 0;
                            tt.tuplet_pos = 0;
                            tt.tie_stop = slot_started[cur_slot] ? 1 : nn->tie_stop;
                            tt.tie_start = finishes_slot ? nn->tie_start : 1;
                            if (tt.is_rest) { tt.tie_start = 0; tt.tie_stop = 0; }
                            obuf[i][on[i]++] = tt;
                        }
                        slot_rem[cur_slot] -= take;
                        rem_tot -= take;
                        budget -= take;
                        if (finishes_slot) {
                            cur_slot++;
                        } else {
                            slot_started[cur_slot] = 1;
                        }
                    }
                    cur_c += dp; rem_d -= dp;
                }
                free(slot_lo); free(slot_hi); free(slot_rem); free(slot_started);
                k += gn - 1;
                continue;
            }
            int first = 1, tick_done = 0;
            while (dur > 0) {
                int avail = avail_cols_at(wsegs_tmp, wnsegs, col);
                int d = dur > avail ? avail : dur;
                if (on[i] >= ocap[i]) {
                    ocap[i] = ocap[i] ? ocap[i] * 2 : 128;
                    obuf[i] = (Note *)realloc(obuf[i], (size_t)ocap[i] * sizeof(Note));
                }
                Note tt = *nt;
                tt.col = col; tt.dur = d;
                if (!first) {
                    tt.dur_num = 0; tt.dur_den = 0;
                    tt.grp_id = 0; tt.grp_ord = 0;
                }
                tt.tie_start = (dur > avail) ? 1 : nt->tie_start;
                tt.tie_stop  = first ? nt->tie_stop : 1;
                if (tt.is_rest) { tt.tie_start = 0; tt.tie_stop = 0; }
                if (nt->dur_tick > 0) {
                    tt.dur_tick = (dur > avail) ? (nt->dur_tick * d) / nt->dur
                                                : nt->dur_tick - tick_done;
                    tick_done += tt.dur_tick;
                }
                obuf[i][on[i]++] = tt;
                col += d; dur -= d; first = 0;
            }
        }
        qsort(obuf[i], (size_t)on[i], sizeof(Note), note_cmp);
        normalize_note_ties(obuf[i], on[i]);
        for (int k = 0; k < on[i]; k++) {
            int m = measure_of(wsegs_tmp, wnsegs, obuf[i][k].col) + 1;
            if (vw >= 0 && vw < nworks && m > work_max_m[vw]) work_max_m[vw] = m;
        }
    }

    for (int w = 0; w < nworks; w++) {
        g_cur_work_dir = w;
        int wnsegs = 0;
        for (int s2 = 0; s2 < nsegs; s2++) if (segs[s2].work == w) wsegs_tmp[wnsegs++] = segs[s2];
        int w_max_measures = work_max_m[w];

        GroupState wgs = ctx.gs;
        int w_mcols = 0;
        for (int i = 0; i < nvrec; i++) {
            if (vrecs[i].work != w) continue;
            wgs.beats = vrecs[i].beats;
            wgs.beat_type = vrecs[i].beat_type;
            wgs.fifths = vrecs[i].fifths;
            wgs.is_minor = vrecs[i].is_minor;
            wgs.tempo = vrecs[i].tempo;
            wgs.tempo_valid = vrecs[i].tempo_valid;
            w_mcols = 16 * wgs.beats / (wgs.beat_type ? wgs.beat_type : 4);
            break;
        }
        if (w_mcols <= 0) w_mcols = measure_cols;
        g_fifths = wgs.fifths;

        const int64_t K_MAX = 360360; /* LCM(1..15); 60*K_MAX = 21,621,600 fits safely without 32-bit overflow */
        int64_t K64 = 1;
        for (int i = 0; i < nvrec; i++) {
            if (vrecs[i].work != w) continue;
            for (int k = 0; k < on[i]; k++) {
                int dn = obuf[i][k].dur_den;
                if (dn > 1) {
                    int64_t k2 = (int64_t)dn / gcd_i64(15, dn);
                    int64_t g = gcd_i64(K64, k2);
                    if (g > 0 && k2 > 0 && K64 / g <= K_MAX / k2) {
                        K64 = (K64 / g) * k2;
                    }
                }
            }
        }
        int K = (int)K64;
        int D = 60 * K;
        int tpc_out = D / 4;
        g_divisions = D;

        FILE *wfp;
        if (w == 0) {
            wfp = fp;
        } else {
            char wname[1024];
            snprintf(wname, sizeof(wname), "%s", dst);
            if (ifStrEndwith(wname, ".musicxml") || ifStrEndwith(wname, ".xml")) {
                char *dot = strrchr(wname, '.');
                if (dot) *dot = '\0';
            }
            int nl = (int)strlen(wname);
            snprintf(wname + nl, sizeof(wname) - (size_t)nl, "-%d.musicxml", w + 1);
            wfp = fopen(wname, "w");
            if (!wfp) continue;
            fputs(xmlHead, wfp);
        }

        const char *wt = (w < work_titles_n) ? work_titles[w] : title;
        const char *wa = (w < work_titles_n) ? work_authors[w] : author;

        fprintf(wfp, "  <work><work-title>"); write_xml_escaped(wfp, wt, 0); fprintf(wfp, "</work-title></work>\n");
        fprintf(wfp, "  <identification><creator type=\"composer\">"); write_xml_escaped(wfp, wa, 0); fprintf(wfp, "</creator></identification>\n");
        fprintf(wfp, "  <part-list>\n");
        int chan = 0;
        char (*used_ids)[64] = (char (*)[64])calloc(2048, 64);
        int nused_ids = 0;
        for (int i = 0; i < nvrec; i++) {
            if (vrecs[i].work != w) continue;
            Voice *v = &ctx.voices[vrecs[i].vidx];
            char pid[64];
            snprintf(pid, sizeof(pid), "%s", v->id ? v->id : "V");
            for (char *q = pid; *q; q++) if (*q == '#' || *q == '.' || *q == '(' || *q == ')') *q = '-';
            if (isdigit((unsigned char)pid[0])) {
                char tmp_id[64]; snprintf(tmp_id, sizeof(tmp_id), "P%.62s", pid);
                strcpy(pid, tmp_id);
            }
            if (used_ids) {   /* ID 独一化:与本作品内已用 id 去重 */
                int dup = 1;
                while (dup) {
                    dup = 0;
                    for (int u2 = 0; u2 < nused_ids; u2++)
                        if (!strcmp(used_ids[u2], pid)) { dup = 1; break; }
                    if (dup) {
                        int pl = (int)strlen(pid);
                        if (pl < 58) snprintf(pid + pl, sizeof(pid) - (size_t)pl, "-%d", nused_ids + 1);
                        else pid[57] = '\0';
                    }
                }
                if (nused_ids < 2048) {
                    strncpy(used_ids[nused_ids], pid, 63);
                    used_ids[nused_ids][63] = '\0';
                    nused_ids++;
                }
            }
            free(v->xml_id);
            v->xml_id = dup_str(pid);
            fprintf(wfp, "    <score-part id=\"%s\">\n", pid);
            fprintf(wfp, "      <part-name>"); write_xml_escaped(wfp, v->name_en ? v->name_en : "Part", 0); fprintf(wfp, "</part-name>\n");
            if (v->kind != INS_DRUMKIT) {
                fprintf(wfp, "      <score-instrument id=\"%s-I1\">\n        <instrument-name>", pid);
                write_xml_escaped(wfp, v->name_en ? v->name_en : "Part", 0);
                fprintf(wfp, "</instrument-name>\n      </score-instrument>\n");
            }
            if (v->kind == INS_UNPITCHED) {
                /* GM 标准:无音高打击乐固定走第 10 通道 */
                fprintf(wfp, "      <midi-instrument id=\"%s-I1\">\n        <midi-channel>10</midi-channel>\n        <midi-unpitched>%d</midi-unpitched>\n      </midi-instrument>\n",
                        pid, v->unpitched > 0 ? v->unpitched : 38);
            } else if (v->kind == INS_DRUMKIT) {
                for (int d = 0; d < 8; d++) {
                    fprintf(wfp, "      <score-instrument id=\"%s-I%d\"><instrument-name>", pid, d + 1);
                    write_xml_escaped(wfp, kDrumSet[d].name, 0);
                    fprintf(wfp, "</instrument-name></score-instrument>\n");
                    fprintf(wfp, "      <midi-instrument id=\"%s-I%d\"><midi-channel>10</midi-channel><midi-unpitched>%d</midi-unpitched></midi-instrument>\n",
                            pid, d + 1, kDrumSet[d].key);
                }
            } else {
                fprintf(wfp, "      <midi-instrument id=\"%s-I1\">\n        <midi-channel>%d</midi-channel>\n        <midi-program>%d</midi-program>\n      </midi-instrument>\n",
                        pid, next_pitched_midi_channel(&chan), v->program > 0 ? v->program : 1);
            }
            fprintf(wfp, "    </score-part>\n");
        }
        free(used_ids);
        fprintf(wfp, "  </part-list>\n");

    int pi = 0;
    for (int i = 0; i < nvrec; i++) {
        if (vrecs[i].work != w) continue;
        int is_first_part = (pi == 0);
        pi++;
        Voice *v = &ctx.voices[vrecs[i].vidx];
        g_unpitched_part = (v->kind != INS_PITCHED);
        g_display_step = v->display_step ? v->display_step : 'F';
        g_display_octave = v->display_octave > 0 ? v->display_octave : 4;
        g_note_instrument = NULL;
        g_pending_gliss = 0;
        char pid[64];
        snprintf(pid, sizeof(pid), "%s", v->xml_id ? v->xml_id : (v->id ? v->id : "V"));
        fprintf(wfp, "  <part id=\"%s\">\n", pid);

        int last_emitted_seg = -1;
        for (int m = 0; m < w_max_measures; m++) {
            fprintf(wfp, "    <measure number=\"%d\">\n", m + 1);
            int seg_idx = -1, cur_seg = -1;
            for (int s2 = 0; s2 < wnsegs; s2++) {
                int s2_off = wsegs_tmp[s2].key_only ? off_of(wsegs_tmp, wnsegs, wsegs_tmp[s2].start_col) : 0;
                if (wsegs_tmp[s2].measure_base < m || (wsegs_tmp[s2].measure_base == m && s2_off == 0)) {
                    cur_seg = s2;
                }
                if (wsegs_tmp[s2].measure_base == m && s2_off == 0) {
                    seg_idx = s2;
                }
            }
            if (cur_seg >= 0) g_fifths = wsegs_tmp[cur_seg].fifths;
            if (seg_idx >= 0) {
                last_emitted_seg = seg_idx;
                GroupState tgs = wgs;
                tgs.beats = wsegs_tmp[seg_idx].beats;
                tgs.beat_type = wsegs_tmp[seg_idx].beat_type;
                tgs.fifths = wsegs_tmp[seg_idx].fifths;
                tgs.is_minor = wsegs_tmp[seg_idx].is_minor;
                tgs.tempo = wsegs_tmp[seg_idx].tempo;
                tgs.tempo_valid = wsegs_tmp[seg_idx].tempo_valid;
                const TimeSeg *pseg = (seg_idx > 0) ? &wsegs_tmp[seg_idx - 1] : NULL;
                if (m == 0 || !pseg) {
                    write_attributes_voice(wfp, &tgs, v);
                } else {
                    int key_chg = (tgs.fifths != pseg->fifths || tgs.is_minor != pseg->is_minor);
                    int time_chg = (tgs.beats != pseg->beats || tgs.beat_type != pseg->beat_type);
                    if (key_chg || time_chg) {
                        fprintf(wfp, "      <attributes>\n");
                        if (key_chg)
                            fprintf(wfp, "        <key><fifths>%d</fifths><mode>%s</mode></key>\n",
                                    tgs.fifths, tgs.is_minor ? "minor" : "major");
                        if (time_chg)
                            fprintf(wfp, "        <time><beats>%d</beats><beat-type>%d</beat-type></time>\n",
                                    tgs.beats, tgs.beat_type);
                        fprintf(wfp, "      </attributes>\n");
                    }
                }
                int has_dir_tempo_at_seg = 0;
                if (m > 0 && tgs.tempo_valid) {
                    int seg_sc = wsegs_tmp[seg_idx].start_col;
                    for (int di = 0; di < g_ndirs; di++) {
                        if (g_dirs[di].work == w && g_dirs[di].kind == 1 &&
                            g_dirs[di].tempo > 0 && g_dirs[di].col == seg_sc) {
                            has_dir_tempo_at_seg = 1;
                            break;
                        }
                    }
                }
                if (m == 0 || (is_first_part && tgs.tempo_valid && !has_dir_tempo_at_seg)) {
                    const TimeSeg *cur_ts = &wsegs_tmp[seg_idx];
                    char ratio_lbl[32] = {0};
                    if (cur_ts->head_tempo_kind == TYMP_DIR_TEMPO_VS && cur_ts->ratio_a > 0 && cur_ts->ratio_b > 0) {
                        snprintf(ratio_lbl, sizeof(ratio_lbl), "vs%.6g-%.6g", cur_ts->ratio_a, cur_ts->ratio_b);
                    } else if (m == 0) {
                        for (int di = 0; di < g_ndirs; di++) {
                            if (g_dirs[di].work == w && g_dirs[di].kind == 1 &&
                                g_dirs[di].col == 0 && g_dirs[di].tempo_kind == TYMP_DIR_TEMPO_VS) {
                                strncpy(ratio_lbl, g_dirs[di].text, sizeof(ratio_lbl) - 1);
                            }
                        }
                    }
                    write_metronome_direction(wfp, cur_ts->tempo, cur_ts->display_tempo,
                                              cur_ts->tempo_dotted, ratio_lbl[0] ? ratio_lbl : NULL, 0);
                }
            }
            write_direction_words(wfp, wsegs_tmp, wnsegs, m, w, v, is_first_part);
            write_harmonies(wfp, ctx.gs.chords + work_ch_start[w], work_ch_end[w] - work_ch_start[w],
                            wsegs_tmp, wnsegs, m, is_first_part);

            int wrote = 0, cursor = 0, last_off = -1, last_col = -1, last_tick = 0;
            for (int k = 0; k < on[i]; k++) {
                Note *nt = &obuf[i][k];
                int nm = measure_of(wsegs_tmp, wnsegs, nt->col);
                if (nm != m) continue;
                int off = off_of(wsegs_tmp, wnsegs, nt->col);
                if (nt->is_chord) {
                    if (off != last_off) continue;
                    int dtick2 = note_tick_at(nt, K);
                    int tcols2 = nt->type_cols > 0 ? nt->type_cols : nt->dur;
                    set_note_perc_state(v, pid, nt);
                    write_note_series(wfp, nt, dtick2, tcols2,
                                      (!nolyrics ? nt->lyric : NULL), nt->tie_start, nt->tie_stop);
                    continue;
                }
                if (off < cursor) {
                    if (nt->dur_tick > 0 && nt->col == last_col && last_tick > 0) {
                        int dtick2 = note_tick_at(nt, K);
                        int tcols2 = nt->type_cols > 0 ? nt->type_cols : nt->dur;
                        set_note_perc_state(v, pid, nt);
                        write_note_series(wfp, nt, dtick2, tcols2,
                                          (!nolyrics ? nt->lyric : NULL), nt->tie_start, nt->tie_stop);
                    }
                    continue;
                }
                int dur = nt->dur;
                int mc_cur = mcols_at(wsegs_tmp, wnsegs, nt->col);
                if (off + dur > mc_cur) dur = mc_cur - off;
                if (dur <= 0) continue;
                if (off > cursor) {
                    Note r2; memset(&r2, 0, sizeof(r2));
                    r2.is_rest = 1;
                    g_note_instrument = NULL;
                    write_note_series(wfp, &r2, (off - cursor) * tpc_out, off - cursor, NULL, 0, 0);
                    wrote = 1;
                }
                /* 若音符越过小节内纯换调点(key_only 且 off > 0), 内联输出 <attributes><key> 而不拆分小节 */
                for (int s2 = last_emitted_seg + 1; s2 < wnsegs; s2++) {
                    if (!wsegs_tmp[s2].key_only) break;
                    if (wsegs_tmp[s2].measure_base != m) break;
                    if (wsegs_tmp[s2].start_col > nt->col) break;
                    int s2_off = off_of(wsegs_tmp, wnsegs, wsegs_tmp[s2].start_col);
                    if (s2_off > 0) {
                        fprintf(wfp, "      <attributes>\n        <key><fifths>%d</fifths><mode>%s</mode></key>\n      </attributes>\n",
                                wsegs_tmp[s2].fifths, wsegs_tmp[s2].is_minor ? "minor" : "major");
                        g_fifths = wsegs_tmp[s2].fifths;
                    }
                    last_emitted_seg = s2;
                }
                /* 收集紧邻同列 <chord/> 续音并同步拆分 */
                int gcnt = 1;
                while (k + gcnt < on[i] && obuf[i][k + gcnt].is_chord &&
                       obuf[i][k + gcnt].col == nt->col) gcnt++;
                int dtick = note_tick_at(nt, K);
                int tcols = nt->type_cols > 0 ? nt->type_cols : dur;
                write_chord_group_series(wfp, v, pid, nt, gcnt, dtick, tcols, nolyrics, K);
                k += gcnt - 1;
                cursor = off + dur;
                last_off = off;
                last_col = nt->col;
                last_tick = nt->dur_tick;
                wrote = 1;
            }
            int mm_cols = w_mcols;
            for (int s2 = 0; s2 < wnsegs; s2++)
                if (wsegs_tmp[s2].measure_base <= m) mm_cols = wsegs_tmp[s2].mcols;
            if (!wrote) {
                const char *tn; int dot;
                if (dur_exact(mm_cols, &tn, &dot)) {
                    fprintf(wfp, "      <note>\n        <rest measure=\"yes\"/>\n        <duration>%d</duration>\n        <voice>1</voice>\n        <type>%s</type>\n",
                            mm_cols * tpc_out, tn);
                    if (dot) fprintf(wfp, "        <dot/>\n");
                    fprintf(wfp, "      </note>\n");
                } else {
                    Note r2; memset(&r2, 0, sizeof(r2));
                    r2.is_rest = 1;
                    g_note_instrument = NULL;
                    write_note_series(wfp, &r2, mm_cols * tpc_out, mm_cols, NULL, 0, 0);
                }
            } else if (cursor < mm_cols) {
                Note r2; memset(&r2, 0, sizeof(r2));
                r2.is_rest = 1;
                g_note_instrument = NULL;
                write_note_series(wfp, &r2, (mm_cols - cursor) * tpc_out, mm_cols - cursor, NULL, 0, 0);
            }
            fprintf(wfp, "    </measure>\n");
        }
        fprintf(wfp, "  </part>\n");
    }

    fprintf(wfp, "</score-partwise>\n");
    if (w > 0) fclose(wfp);
    }
    for (int mi = 0; mi < n_all_marks; mi++) free(all_marks[mi].content);
    free(all_marks);
    free(wsegs_tmp); free(work_max_m); free(segs);
    free(work_ch_start); free(work_ch_end);
    free(work_titles); free(work_authors);
    free(vrecs);
    free(g_dirs); g_dirs = NULL; g_ndirs = g_dircap = 0;
    free(g_meters); g_meters = NULL; g_nmeters = g_metercap = 0;
    free(g_keys); g_keys = NULL; g_nkeys = g_keycap = 0;
    free(g_cur_keys); g_cur_keys = NULL; g_ncur_keys = 0;
    for (int i = 0; i < nvrec; i++) free(obuf[i]);
    free(obuf); free(on); free(ocap);
    fclose(fp);

    for (int i = 0; i < nlines; i++) {
        free(rows[i].head); free(rows[i].music);
    }
    free(rows);
    for (int i = 0; i < ctx.nvoices; i++) {
        free(ctx.voices[i].xml_id);
        free(ctx.voices[i].id);
        free(ctx.voices[i].name_en);
        free(ctx.voices[i].name_zh);
        for (int q = 0; q < ctx.voices[i].n; q++) {
            free(ctx.voices[i].notes[q].lyric);
            free(ctx.voices[i].notes[q].lyric_ruby);
        }
        free(ctx.voices[i].notes);
    }
    free(ctx.voices);
    for (int i = 0; i < ctx.gs.ndefs; i++) free(ctx.gs.defs[i].content);
    free(ctx.gs.defs);
    free(ctx.gs.chords);
    free(linenos);
    for (int i = 0; i < nlines; i++) free(lines[i]);
    free(lines);
    g_collect_diag = 0;
    return 0;
}

int tymp2musicxml(const char *src, const char *dst, int nolyrics) {
    return tymp_run_internal(src, NULL, 0, dst, nolyrics, NULL, NULL);
}

int tymp_parse_with_hook(const char *src_path, const char *mem_text, size_t mem_len,
                         int nolyrics, TympParseHook hook, void *userdata) {
    return tymp_run_internal(src_path, mem_text, mem_len, NULL, nolyrics, hook, userdata);
}

static const char *row_role_name(int role) {
    switch (role) {
        case ROW_GROUP_HEAD: return "group_head";
        case ROW_GROUP_TAIL: return "group_tail";
        case ROW_TIMESTAMP:  return "timestamp";
        case ROW_CHORD:      return "chord";
        case ROW_LYRIC:      return "lyric";
        case ROW_NUMERIC:    return "numeric";
        case ROW_AUX:        return "aux";
        case ROW_BLANK:      return "blank";
        case ROW_COMMENT:    return "comment";
        default:             return "meta";
    }
}

static int note_to_midi_val(char step, int alter, int oct) {
    static const int semis[7] = { 0, 2, 4, 5, 7, 9, 11 };
    int si = step_to_index(step);
    int m = (oct + 1) * 12 + semis[si] + alter;
    if (m < 0) m = 0;
    if (m > 127) m = 127;
    return m;
}

int tymp_emit_json_ast_stream(const TympParsedView *view, FILE *out) {
    if (!view || !out) return 1;
    static const char *kChordKind;
    const Ctx *ctx = view->ctx;
    int *wmax = (int *)calloc((size_t)(view->nworks > 0 ? view->nworks : 1), sizeof(int));
    for (int i = 0; i < ctx->nvoices; i++) {
        const Voice *v = &ctx->voices[i];
        int w = (v->work_idx >= 0 && v->work_idx < view->nworks) ? v->work_idx : 0;
        for (int k = 0; k < v->n; k++) {
            int ec = v->notes[k].col + (v->notes[k].dur > 0 ? v->notes[k].dur : 1);
            if (ec > wmax[w]) wmax[w] = ec;
        }
    }

    fprintf(out, "{\"version\":1,\"parseMs\":%.2f,\"headWidth\":%d,\"works\":[",
            view->parse_ms, view->head_width);
    for (int w = 0; w < view->nworks; w++) {
        if (w) fputc(',', out);
        TimeSeg *ws = (TimeSeg *)malloc((size_t)(view->nsegs > 0 ? view->nsegs : 1) * sizeof(TimeSeg));
        int nws = 0;
        for (int s = 0; s < view->nsegs; s++)
            if (view->segs[s].work == w) ws[nws++] = view->segs[s];
        int max_m = 1;
        if (wmax[w] > 0) {
            max_m = measure_of(ws, nws, wmax[w] - 1) + 1;
        }
        if (nws > 0 && ws[nws - 1].measure_base + 1 > max_m)
            max_m = ws[nws - 1].measure_base + 1;
        free(ws);
        if (max_m < 1) max_m = 1;
        fprintf(out, "{\"index\":%d,\"title\":", w);
        tymp_write_json_str(out, view->work_titles[w]);
        fputs(",\"author\":", out);
        tymp_write_json_str(out, view->work_authors[w]);
        fprintf(out, ",\"maxCol\":%d,\"maxMeasure\":%d}", wmax[w], max_m);
    }
    free(wmax);

    fputs("],\"timeSegs\":[", out);
    for (int s = 0; s < view->nsegs; s++) {
        const TimeSeg *ts = &view->segs[s];
        if (s) fputc(',', out);
        double qbpm_out = clamp_bpm_finite(ts->tempo > 0 ? ts->tempo : 120.0);
        double dbpm_out = clamp_bpm_finite(ts->display_tempo > 0 ? ts->display_tempo : qbpm_out);
        fprintf(out, "{\"work\":%d,\"group\":%d,\"startCol\":%d,\"measureBase\":%d,\"mcols\":%d,"
                     "\"beats\":%d,\"beatType\":%d,\"accu\":%d,\"fifths\":%d,\"isMinor\":%s,"
                     "\"keyRoot\":\"%c\",\"keyAlter\":%d,"
                     "\"tempo\":%.3f,\"displayTempo\":%.3f,\"tempoUnit\":\"%s\",\"tempoMode\":\"%s\",\"tempoValid\":%s}",
                ts->work, ts->seg_group, ts->start_col, ts->measure_base, ts->mcols,
                ts->beats, ts->beat_type, ts->accu > 0 ? ts->accu : 4, ts->fifths,
                ts->is_minor ? "true" : "false",
                (ts->key_root >= 'A' && ts->key_root <= 'G') ? ts->key_root : 'C', ts->key_alter,
                qbpm_out, dbpm_out,
                ts->tempo_dotted ? "dotted-quarter" : "quarter",
                ts->tempo_mode == TYMP_TEMPO_MODE_RELATIVE ? "relative" : "quarter",
                ts->tempo_valid ? "true" : "false");
    }

    fputs("],\"groups\":[", out);
    for (int g = 0; g < view->ngroups; g++) {
        const TympGroupInfo *gi = &view->groups[g];
        if (g) fputc(',', out);
        fprintf(out, "{\"index\":%d,\"work\":%d,\"headLine\":%d,\"tailLine\":%d,\"accompSplitLine\":%d}",
                gi->index, gi->work, gi->head_line, gi->tail_line, gi->accomp_split_line);
    }

    fputs("],\"rows\":[", out);
    for (int i = 0; i < view->nlines; i++) {
        const Row *r = &view->rows[i];
        if (i) fputc(',', out);
        fprintf(out, "{\"line\":%d,\"role\":\"%s\",\"headLen\":%d,\"groupIdx\":%d,\"voiceIdx\":%d,\"ownerVoiceIdx\":%d,\"pipeSpans\":[",
                r->lineno, row_role_name(r->role), r->head_len, r->group_idx, r->voice_idx, r->owner_voice_idx);
        for (int p = 0; p < r->n_pipe_spans; p++) {
            if (p) fputc(',', out);
            fprintf(out, "[%d,%d]", r->pipe_spans[p][0], r->pipe_spans[p][1]);
        }
        fputs("]}", out);
    }

    fputs("],\"voices\":[", out);
    for (int i = 0; i < ctx->nvoices; i++) {
        const Voice *v = &ctx->voices[i];
        if (i) fputc(',', out);
        int tr_d = 0, tr_c = 0;
        proto_transpose(v->proto_id, &tr_d, &tr_c);
        const char *clef = (v->kind != INS_PITCHED) ? "percussion" : (voice_uses_bass_clef(v) ? "F" : "G");
        fprintf(out, "{\"index\":%d,\"id\":", i);
        tymp_write_json_str(out, v->id ? v->id : "");
        fputs(",\"protoId\":", out);
        tymp_write_json_str(out, v->proto_id);
        fputs(",\"nameEn\":", out);
        tymp_write_json_str(out, v->name_en ? v->name_en : "");
        fputs(",\"nameZh\":", out);
        tymp_write_json_str(out, v->name_zh ? v->name_zh : "");
        fprintf(out, ",\"line\":%d,\"groupIdx\":%d,\"workIdx\":%d,\"isMelody\":%s,\"isHarmony\":%s,\"isAccomp\":%s,\"isEmpty\":false,"
                     "\"program\":%d,\"kind\":%d,\"unpitched\":%d,\"clef\":\"%s\",\"transpose\":%d,\"octaveBase\":%d",
                v->src_line, v->group_idx, v->work_idx,
                v->is_melody ? "true" : "false", v->is_harmony ? "true" : "false",
                v->is_accomp ? "true" : "false",
                v->program > 0 ? v->program : 1, v->kind, v->unpitched, clef, tr_c, v->octave_base);
        fputs(",\"auxAboveLines\":[", out);
        for (int a = 0; a < v->n_aux_above; a++) fprintf(out, "%s%d", a ? "," : "", v->aux_above[a]);
        fputs("],\"auxBelowLines\":[", out);
        for (int a = 0; a < v->n_aux_below; a++) fprintf(out, "%s%d", a ? "," : "", v->aux_below[a]);
        fputs("],\"lyricLines\":[", out);
        for (int a = 0; a < v->n_lyric_lines; a++) fprintf(out, "%s%d", a ? "," : "", v->lyric_lines[a]);
        fputs("],\"notes\":[", out);
        int lslot = 0;
        for (int k = 0; k < v->n; k++) {
            const Note *nt = &v->notes[k];
            if (k) fputc(',', out);
            int cur_slot = (!nt->is_rest && !nt->is_chord && !nt->no_lyric) ? lslot++ : -1;
            int dnum = nt->dur_num > 0 ? nt->dur_num : (nt->dur_tick > 0 ? nt->dur_tick : nt->dur * 15);
            int dden = nt->dur_den > 0 ? nt->dur_den : 1;
            int midi = nt->is_rest ? -1 :
                       (v->kind == INS_UNPITCHED ? (v->unpitched > 0 ? v->unpitched : 38) :
                       (v->kind == INS_DRUMKIT && nt->source_degree >= 1 && nt->source_degree <= 8
                        ? v->drum_keys[nt->source_degree - 1]
                        : note_to_midi_val(nt->step ? nt->step : 'C', nt->alter, nt->octave)));
            if (!nt->is_rest && v->kind == INS_PITCHED && !voice_uses_bass_clef(v)) {
                int sci = nt->octave * 7 + step_to_index(nt->step ? nt->step : 'C');
                if (sci < 19 || sci > 46) {
                    int cur_dn = 0; tymp_diag_data(&cur_dn);
                    if (cur_dn < 120) {
                        char mbuf[96];
                        snprintf(mbuf, sizeof(mbuf), "音高 %c%s%d 超出常规音域 A2..G6",
                                 nt->step ? nt->step : 'C',
                                 nt->alter > 0 ? "#" : (nt->alter < 0 ? "b" : ""), nt->octave);
                        tymp_diag_push(0, nt->src_line > 0 ? nt->src_line : v->src_line, nt->col, "RANGE_OUT", mbuf);
                    }
                }
            }
            fprintf(out, "{\"col\":%d,\"srcCol\":%d,\"dur\":%d,\"durNum\":%d,\"durDen\":%d,\"grpId\":%d,\"grpOrd\":%d,"
                         "\"step\":\"%c\",\"alter\":%d,\"octave\":%d,\"midi\":%d,\"degree\":%d,"
                         "\"isRest\":%s,\"isChord\":%s,\"noLyric\":%s,\"pct\":%d,\"tmActual\":%d,\"tmNormal\":%d,"
                         "\"tupletPos\":%d,\"tieStart\":%s,\"tieStop\":%s,\"tieLyric\":%s,\"lyricSlot\":%d,"
                         "\"originKind\":%d,\"srcLine\":%d,\"srcSym\":%d,\"extraOct\":%d,\"lyric\":",
                    nt->col, note_src_col(nt), nt->dur, dnum, dden, nt->grp_id, nt->grp_ord,
                    (nt->step >= 'A' && nt->step <= 'G') ? nt->step : 'C',
                    nt->alter, nt->octave, midi, nt->source_degree,
                    nt->is_rest ? "true" : "false", nt->is_chord ? "true" : "false",
                    nt->no_lyric ? "true" : "false", nt->pct, nt->tm_actual, nt->tm_normal,
                    nt->tuplet_pos, nt->tie_start ? "true" : "false", nt->tie_stop ? "true" : "false",
                    nt->tie_lyric ? "true" : "false", cur_slot,
                    nt->origin_kind, nt->src_line > 0 ? nt->src_line : v->src_line,
                    (int)nt->src_sym, nt->extra_oct);
            if (nt->lyric) tymp_write_json_str(out, nt->lyric);
            else fputs("null", out);
            fputs(",\"lyricRuby\":", out);
            if (nt->lyric_ruby && nt->lyric_ruby[0]) tymp_write_json_str(out, nt->lyric_ruby);
            else fputs("null", out);
            fprintf(out, ",\"fixedAlter\":%d,\"auxMarks\":[", nt->src_fixed_alter);
            for (int m = 0; m < nt->n_aux_marks; m++) {
                if (m) fputc(',', out);
                char sb[2] = { nt->aux_marks[m], '\0' };
                tymp_write_json_str(out, sb);
            }
            fputs("]", out);
            if (nt->n_graces > 0 && nt->grace_kind != TYMP_GRACE_NONE) {
                const char *gk = nt->grace_kind == TYMP_GRACE_ACCIACCATURA ? "acciaccatura"
                               : (nt->grace_kind == TYMP_GRACE_APPOGGIATURA ? "appoggiatura" : "after");
                fprintf(out, ",\"graceKind\":\"%s\",\"graces\":[", gk);
                for (int gi2 = 0; gi2 < nt->n_graces; gi2++) {
                    const GraceNote *gn = &nt->graces[gi2];
                    int gmidi = note_to_midi_val(gn->step ? gn->step : 'C', gn->alter, gn->octave);
                    if (gi2) fputc(',', out);
                    fprintf(out, "{\"degree\":%d,\"step\":\"%c\",\"alter\":%d,\"octave\":%d,\"midi\":%d}",
                            gn->degree, (gn->step >= 'A' && gn->step <= 'G') ? gn->step : 'C',
                            gn->alter, gn->octave, gmidi);
                }
                fputc(']', out);
            }
            if (nt->ornament_mask != 0U) {
                fputs(",\"ornaments\":[", out);
                static const struct { unsigned int bit; const char *name; } orn_names[] = {
                    { TYMP_ORN_TRILL, "trill" }, { TYMP_ORN_MORDENT, "mordent" },
                    { TYMP_ORN_IMORDENT, "inverted-mordent" }, { TYMP_ORN_TURN, "turn" },
                    { TYMP_ORN_ITURN, "inverted-turn" }, { TYMP_ORN_ARP_UP, "arpeggio-up" },
                    { TYMP_ORN_ARP_DOWN, "arpeggio-down" }, { TYMP_ORN_GLISS, "glissando" },
                    { TYMP_ORN_STACCATO, "staccato" }, { TYMP_ORN_TENUTO, "tenuto" },
                    { TYMP_ORN_ACCENT, "accent" }, { TYMP_ORN_MARCATO, "marcato" }
                };
                int oc = 0;
                for (size_t oi = 0; oi < sizeof(orn_names) / sizeof(orn_names[0]); oi++) {
                    if (nt->ornament_mask & orn_names[oi].bit) {
                        if (oc++) fputc(',', out);
                        tymp_write_json_str(out, orn_names[oi].name);
                    }
                }
                fputc(']', out);
                if (nt->trill_alter != 0) fprintf(out, ",\"trillAlter\":%d", nt->trill_alter);
            }
            fputc('}', out);
        }
        fputs("]}", out);
    }

    /* 仅向 IDE JSON-AST 输出已声明但尚未填音符的空声部槽位（不改动 ctx->voices，
     * 从而保持 MusicXML 与纯 C99 tymp2svp 导出语义 100% 不变） */
    {
        int emitted_any = (ctx->nvoices > 0);
        int slot_seq = 0;
        unsigned char *is_slot = view->nlines > 0 ? (unsigned char *)calloc((size_t)view->nlines, 1) : NULL;
        for (int i = 0; i < ctx->nvoices; i++) {
            int sl = ctx->voices[i].src_line;
            for (int ri = 0; ri < view->nlines; ri++) {
                if (view->rows[ri].lineno == sl && is_slot) { is_slot[ri] = 2; break; }
            }
        }
        /* 先标记所有属于空声部槽的行索引，便于准确挂载 auxAboveLines */
        for (int g = 0; g < view->ngroups && is_slot; g++) {
            const TympGroupInfo *gi = &view->groups[g];
            int h_lo = gi->head_line;
            int h_hi = gi->tail_line > h_lo ? gi->tail_line : (view->nlines > 0 ? view->rows[view->nlines - 1].lineno + 1 : 0);
            for (int ri = 0; ri < view->nlines; ri++) {
                const Row *r = &view->rows[ri];
                if (r->lineno <= h_lo || r->lineno >= h_hi) continue;
                if (is_slot[ri] || r->role != ROW_BLANK) continue;
                const char *h = r->head ? r->head : "";
                const char *m = r->music ? r->music : "";
                const char *ht = h;
                while (*ht == ' ' || *ht == '\t') ht++;
                int in_acc = (gi->accomp_split_line > 0 && r->lineno > gi->accomp_split_line);
                char iid[64] = {0}, iname[128] = {0};
                int iprog = 0;
                parse_instrument_head(h, m, iid, sizeof(iid), iname, sizeof(iname), &iprog);
                if (iid[0]) {
                    is_slot[ri] = 1;
                } else if (!in_acc && ht[0] == '[') {
                    is_slot[ri] = 1;
                } else if (!in_acc) {
                    int has_lv = (strstr(h, "LV") != NULL || strstr(h, "Melody") != NULL ||
                                  strstr(h, "melody") != NULL || parse_head_octave(h) > 0);
                    int next_is_lyr = (ri + 1 < view->nlines &&
                                       view->rows[ri + 1].lineno < h_hi &&
                                       view->rows[ri + 1].role == ROW_LYRIC &&
                                       (ri == 0 || (!is_slot[ri - 1] && view->rows[ri - 1].role != ROW_NUMERIC)));
                    if (has_lv || next_is_lyr) is_slot[ri] = 1;
                }
            }
        }
        for (int g = 0; g < view->ngroups && is_slot; g++) {
            const TympGroupInfo *gi = &view->groups[g];
            int h_lo = gi->head_line;
            int h_hi = gi->tail_line > h_lo ? gi->tail_line : (view->nlines > 0 ? view->rows[view->nlines - 1].lineno + 1 : 0);
            int mel_oct = 4;
            int slot_harm = 0;
            for (int ri = 0; ri < view->nlines; ri++) {
                if (is_slot[ri] != 1) continue;
                const Row *r = &view->rows[ri];
                if (r->lineno <= h_lo || r->lineno >= h_hi) continue;
                const char *h = r->head ? r->head : "";
                const char *m = r->music ? r->music : "";
                const char *ht = h;
                while (*ht == ' ' || *ht == '\t') ht++;
                int in_acc = (gi->accomp_split_line > 0 && r->lineno > gi->accomp_split_line);
                char iid[64] = {0}, iname[128] = {0};
                int iprog = 0;
                parse_instrument_head(h, m, iid, sizeof(iid), iname, sizeof(iname), &iprog);

                int s_mel = 0, s_harm = 0, s_acc = 0;
                char vid[64] = {0}, pid[16] = {0}, ven[128] = {0}, vzh[128] = {0};
                int prog = 1, kind = INS_PITCHED, unp = 0;
                int hoct = parse_head_octave(h);
                int oct_base = hoct > 0 ? hoct : 4;

                if (iid[0]) {
                    s_acc = 1;
                    strncpy(vid, iid, sizeof(vid) - 1);
                    strncpy(ven, iname[0] ? iname : iid, sizeof(ven) - 1);
                    prog = iprog > 0 ? iprog : 1;
                    const InstrumentPrototype *pr = lookup_instrument_proto(iid, iname);
                    if (pr) {
                        kind = pr->kind; unp = pr->unpitched;
                        if (pr->base_id) strncpy(pid, pr->base_id, sizeof(pid) - 1);
                        if (pr->chinese) strncpy(vzh, pr->chinese, sizeof(vzh) - 1);
                        if (iprog <= 0 && pr->gm_program > 0) prog = pr->gm_program;
                        if (!iname[0] && pr->base_name) strncpy(ven, pr->base_name, sizeof(ven) - 1);
                    }
                    if (!iname[0] && !vzh[0]) {
                        for (int vi = 0; vi < ctx->nvoices; vi++) {
                            if (ctx->voices[vi].id && !strcmp(ctx->voices[vi].id, vid)) {
                                if (ctx->voices[vi].name_en) strncpy(ven, ctx->voices[vi].name_en, sizeof(ven) - 1);
                                if (ctx->voices[vi].name_zh) strncpy(vzh, ctx->voices[vi].name_zh, sizeof(vzh) - 1);
                                strncpy(pid, ctx->voices[vi].proto_id, sizeof(pid) - 1);
                                prog = ctx->voices[vi].program > 0 ? ctx->voices[vi].program : prog;
                                kind = ctx->voices[vi].kind; unp = ctx->voices[vi].unpitched;
                                break;
                            }
                        }
                    }
                } else if (!in_acc && ht[0] == '[') {
                    s_harm = 1;
                    slot_harm++;
                    snprintf(vid, sizeof(vid), "H%d", slot_harm);
                    snprintf(ven, sizeof(ven), "Harmony %d", slot_harm);
                    snprintf(vzh, sizeof(vzh), "和声 %d", slot_harm);
                    if (hoct <= 0) oct_base = mel_oct;
                } else {
                    s_mel = 1;
                    strcpy(vid, "P0");
                    strcpy(ven, "Melody");
                    strcpy(vzh, "主唱");
                    mel_oct = oct_base;
                }

                Voice tmpv;
                memset(&tmpv, 0, sizeof(tmpv));
                strncpy(tmpv.proto_id, pid, sizeof(tmpv.proto_id) - 1);
                tmpv.name_en = ven;
                tmpv.program = prog;
                tmpv.kind = kind;
                int tr_d = 0, tr_c = 0;
                proto_transpose(pid, &tr_d, &tr_c);
                const char *clef = (kind != INS_PITCHED) ? "percussion" : (voice_uses_bass_clef(&tmpv) ? "F" : "G");

                int aux_up[8], n_au = 0;
                for (int k = ri - 1; k >= 0 && n_au < 8; k--) {
                    const Row *ar = &view->rows[k];
                    if (ar->lineno <= h_lo) break;
                    if (gi->accomp_split_line > 0 && in_acc && ar->lineno <= gi->accomp_split_line) break;
                    if (is_slot[k] || ar->role != ROW_BLANK) break;
                    aux_up[n_au++] = ar->lineno;
                }
                int aux_dn[8], n_ad = 0;
                {
                    int hit_next_voice = 0;
                    int k_end = ri + 1;
                    for (; k_end < view->nlines; k_end++) {
                        const Row *dr = &view->rows[k_end];
                        if (dr->lineno >= h_hi) break;
                        if (gi->accomp_split_line > 0 && !in_acc && dr->lineno >= gi->accomp_split_line) break;
                        if (is_slot[k_end] || dr->role == ROW_NUMERIC) { hit_next_voice = 1; break; }
                        if (dr->role == ROW_LYRIC || dr->role == ROW_CHORD || dr->role == ROW_TIMESTAMP) break;
                    }
                    if (!hit_next_voice) {
                        for (int k = ri + 1; k < k_end && n_ad < 8; k++) {
                            const Row *dr = &view->rows[k];
                            if (dr->role == ROW_BLANK || dr->role == ROW_AUX) {
                                aux_dn[n_ad++] = dr->lineno;
                            }
                        }
                    }
                }
                int lyr_dn[4], n_ld = 0;
                if (!s_acc) {
                    for (int k = ri + 1; k < view->nlines && n_ld < 4; k++) {
                        const Row *lr = &view->rows[k];
                        if (lr->lineno >= h_hi) break;
                        if (gi->accomp_split_line > 0 && lr->lineno >= gi->accomp_split_line) break;
                        if (is_slot[k] || lr->role == ROW_NUMERIC) break;
                        if (lr->role == ROW_LYRIC) { lyr_dn[n_ld++] = lr->lineno; break; }
                        if (lr->role != ROW_BLANK && lr->role != ROW_AUX) break;
                    }
                }

                slot_seq++;
                if (emitted_any) fputc(',', out);
                emitted_any = 1;
                fprintf(out, "{\"index\":%d,\"id\":", -slot_seq);
                tymp_write_json_str(out, vid);
                fputs(",\"protoId\":", out);
                tymp_write_json_str(out, pid);
                fputs(",\"nameEn\":", out);
                tymp_write_json_str(out, ven);
                fputs(",\"nameZh\":", out);
                tymp_write_json_str(out, vzh);
                fprintf(out, ",\"line\":%d,\"groupIdx\":%d,\"workIdx\":%d,\"isMelody\":%s,\"isHarmony\":%s,\"isAccomp\":%s,\"isEmpty\":true,"
                             "\"program\":%d,\"kind\":%d,\"unpitched\":%d,\"clef\":\"%s\",\"transpose\":%d,\"octaveBase\":%d",
                        r->lineno, gi->index, gi->work,
                        s_mel ? "true" : "false", s_harm ? "true" : "false", s_acc ? "true" : "false",
                        prog, kind, unp, clef, tr_c, oct_base);
                fputs(",\"auxAboveLines\":[", out);
                for (int a = 0; a < n_au; a++) fprintf(out, "%s%d", a ? "," : "", aux_up[a]);
                fputs("],\"auxBelowLines\":[", out);
                for (int a = 0; a < n_ad; a++) fprintf(out, "%s%d", a ? "," : "", aux_dn[a]);
                fputs("],\"lyricLines\":[", out);
                for (int a = 0; a < n_ld; a++) fprintf(out, "%s%d", a ? "," : "", lyr_dn[a]);
                fputs("],\"notes\":[]}", out);
            }
        }
        free(is_slot);
    }

    fputs("],\"chords\":[", out);
    for (int i = 0; i < ctx->gs.nchords; i++) {
        const Chord *c = &ctx->gs.chords[i];
        if (i) fputc(',', out);
        kChordKind = chord_musicxml_kind(c);
        int wk = 0;
        for (int w = 0; w < view->nworks; w++)
            if (i >= view->work_ch_start[w] && i < view->work_ch_end[w]) { wk = w; break; }
        fprintf(out, "{\"work\":%d,\"group\":%d,\"line\":%d,\"col\":%d,\"raw\":",
                wk, c->group_idx, c->src_line, c->col);
        tymp_write_json_str(out, c->raw);
        fprintf(out, ",\"root\":\"%c\",\"alter\":%d,\"kind\":\"%s\",\"quality\":",
                (c->root >= 'A' && c->root <= 'G') ? c->root : 'C',
                c->root_alter, kChordKind);
        tymp_write_json_str(out, c->quality);
        fprintf(out, ",\"isNone\":%s,\"bassStep\":", c->is_none ? "true" : "false");
        if (c->bass_step >= 'A' && c->bass_step <= 'G') fprintf(out, "\"%c\"", c->bass_step);
        else fputs("null", out);
        fprintf(out, ",\"bassAlter\":%d}", c->bass_alter);
    }

    fputs("],\"marks\":[", out);
    const MarkDef *marr = view->all_marks ? view->all_marks : ctx->gs.defs;
    int mcnt = view->all_marks ? view->n_all_marks : ctx->gs.ndefs;
    for (int i = 0; i < mcnt; i++) {
        const MarkDef *d = &marr[i];
        if (i) fputc(',', out);
        fputs("{\"name\":", out);
        tymp_write_json_str(out, d->name);
        char pb[2] = { d->param, '\0' };
        fputs(",\"param\":", out);
        tymp_write_json_str(out, pb);
        fprintf(out, ",\"kind\":%d,\"chordRelative\":%s,\"voicingG\":%s,\"nUnits\":%d,\"defLine\":%d,\"scopeId\":",
                d->kind, d->chord_relative ? "true" : "false", d->voicing_g ? "true" : "false",
                d->n_units, d->def_line);
        tymp_write_json_str(out, d->scope_id);
        fputs(",\"content\":", out);
        tymp_write_json_str(out, d->content ? d->content : "");
        fputc('}', out);
    }

    fputs("],\"directions\":[", out);
    for (int i = 0; i < view->ndirs; i++) {
        const DirEv *de = &view->dirs[i];
        if (i) fputc(',', out);
        const char *dk = de->kind == 1 ? "tempo" : de->kind == 2 ? "words" :
                         de->kind == 3 ? "dynamic" : de->kind == 4 ? "wedge" : "fermata";
        const char *tk = "";
        if (de->kind == 5) tk = "fermata";
        else {
            switch (de->tempo_kind) {
                case TYMP_DIR_TEMPO_VB:    tk = "vb"; break;
                case TYMP_DIR_TEMPO_VBR:   tk = "vbr"; break;
                case TYMP_DIR_TEMPO_VS:    tk = "vs"; break;
                case TYMP_DIR_TEMPO_VR:    tk = "vr"; break;
                case TYMP_DIR_TEMPO_RIT:   tk = "rit"; break;
                case TYMP_DIR_TEMPO_RALL:  tk = "rall"; break;
                case TYMP_DIR_TEMPO_ACCEL: tk = "accel"; break;
                case TYMP_DIR_TEMPO_VE:    tk = "ve"; break;
                default: tk = ""; break;
            }
        }
        double d_tempo = (de->tempo > 0 && isfinite(de->tempo)) ? clamp_bpm_finite(de->tempo) : 0.0;
        double d_disp = (de->display_tempo > 0 && isfinite(de->display_tempo)) ? clamp_bpm_finite(de->display_tempo) : d_tempo;
        double r_a = isfinite(de->ratio_a) ? de->ratio_a : 0.0;
        double r_b = isfinite(de->ratio_b) ? de->ratio_b : 0.0;
        fprintf(out, "{\"work\":%d,\"col\":%d,\"kind\":\"%s\",\"tempoKind\":\"%s\",\"level\":%d,\"tempo\":%.3f,"
                     "\"displayTempo\":%.3f,\"tempoUnit\":\"%s\",\"ratioFrom\":%.6g,\"ratioTo\":%.6g,"
                     "\"scope\":%d,\"partRow\":%d,\"text\":",
                de->work, de->col, dk, tk, de->level, d_tempo,
                d_disp, de->tempo_dotted ? "dotted-quarter" : "quarter",
                r_a, r_b, de->scope, de->part_row);
        tymp_write_json_str(out, de->text);
        fputc('}', out);
    }

    int ndiag = 0;
    const TympDiag *diags = tymp_diag_data(&ndiag);
    fputs("],\"diagnostics\":[", out);
    for (int i = 0; i < ndiag; i++) {
        if (i) fputc(',', out);
        const char *sv = diags[i].severity == 2 ? "error" : (diags[i].severity == 1 ? "warning" : "info");
        fprintf(out, "{\"severity\":\"%s\",\"line\":%d,\"col\":%d,\"code\":",
                sv, diags[i].line, diags[i].col);
        tymp_write_json_str(out, diags[i].code);
        fputs(",\"message\":", out);
        tymp_write_json_str(out, diags[i].message);
        fputc('}', out);
    }
    fputs("]}\n", out);
    return 0;
}

void tymp_emit_instruments_json(FILE *out) {
    fputs("{\"groups\":[", out);
    for (int i = 0; i < NUM_OF_INSTRUMENT_GROUPS; i++) {
        if (i) fputc(',', out);
        fputs("{\"name\":", out);
        tymp_write_json_str(out, InstrumentGroupList[i].group_name);
        fputs(",\"chinese\":", out);
        tymp_write_json_str(out, InstrumentGroupList[i].chinese);
        fprintf(out, ",\"start\":%d,\"end\":%d}",
                InstrumentGroupList[i].start_index, InstrumentGroupList[i].end_index);
    }
    fputs("],\"prototypes\":[", out);
    for (int i = 0; i < NUM_OF_INSTRUMENT_PROTS; i++) {
        const InstrumentPrototype *p = &InstrumentPrototypeList[i];
        if (i) fputc(',', out);
        int dt = 0, ch = 0;
        proto_transpose(p->base_id, &dt, &ch);
        Voice dummy; memset(&dummy, 0, sizeof(dummy));
        strncpy(dummy.proto_id, p->base_id, sizeof(dummy.proto_id) - 1);
        dummy.program = p->gm_program;
        const char *clef = (p->kind != INS_PITCHED) ? "percussion" : (voice_uses_bass_clef(&dummy) ? "F" : "G");
        fputs("{\"id\":", out);
        tymp_write_json_str(out, p->base_id);
        fputs(",\"name\":", out);
        tymp_write_json_str(out, p->base_name);
        fputs(",\"chinese\":", out);
        tymp_write_json_str(out, p->chinese);
        fprintf(out, ",\"program\":%d,\"kind\":%d,\"unpitched\":%d,\"clef\":\"%s\",\"transpose\":%d}",
                p->gm_program, (int)p->kind, p->unpitched, clef, ch);
    }
    fputs("]}\n", out);
}

void tymp_set_nodump(int nodump) {
    g_nodump = nodump ? 1 : 0;
}

void tymp_reset_parser_globals(void) {
    g_fp = NULL;
    g_divisions = 60;
    g_nodump = 0;
    g_fifths = 0;
    g_unpitched_part = 0;
    g_display_step = 'F';
    g_display_octave = 4;
    g_note_instrument = NULL;
    g_pending_gliss = 0;
    g_up_cnt = 0;
    g_dn_cnt = 0;
    g_verbose = 0;
    free(g_dirs); g_dirs = NULL; g_ndirs = 0; g_dircap = 0;
    g_cur_work_dir = 0;
    g_last_dyn_level = 5;
    free(g_meters); g_meters = NULL; g_nmeters = 0; g_metercap = 0;
    free(g_keys); g_keys = NULL; g_nkeys = 0; g_keycap = 0;
    free(g_cur_keys); g_cur_keys = NULL; g_ncur_keys = 0;
    g_cur_group_idx = 0;
    free(g_cur_segs); g_cur_segs = NULL; g_ncur_segs = 0;
    tymp_diag_clear();
    g_diag_line = 0;
    g_collect_diag = 0;
    reset_grp_id();
}

#ifndef TYMP_LIB_MODE
static int hook_emit_ast_cb(const TympParsedView *view, void *ud) {
    return tymp_emit_json_ast_stream(view, (FILE *)ud);
}
#endif

/* 输出路径:输入所在目录下的 opt/ 子目录(不存在则创建)+ 基本名 + 扩展名。
 * 返回 0 成功,-1 失败(路径过长/建目录失败)。 */
static int make_opt_path(const char *src, const char *ext, char *out, size_t sz) {
    const char *base = src;
    const char *sl = strrchr(src, '/');
    const char *bs = strrchr(src, '\\');
    if (sl && (!bs || sl > bs)) base = sl + 1;
    else if (bs) base = bs + 1;
    size_t dirlen = (size_t)(base - src);
    if (dirlen + 4 + strlen(base) + strlen(ext) >= sz) return -1;
    memcpy(out, src, dirlen);
    memcpy(out + dirlen, "opt/", 4);
    out[dirlen + 4] = '\0';
#ifdef _WIN32
    _mkdir(out);
#else
    mkdir(out, 0755);
#endif
    char *p = out + dirlen + 4;
    strcpy(p, base);
    char *dot = strrchr(p, '.');
    if (dot) *dot = '\0';
    strcat(p, ext);
    return 0;
}

#ifndef TYMP_LIB_MODE
/* 常驻长度前缀解析守护模式:
 * 请求: "<byte_len> <nolyrics>\n<exact byte_len UTF-8 .tymp bytes>"
 * 响应: "<single-line JSON AST>\n" (立即 flush; byte_len < 0 或 EOF 退出) */
static int run_ast_daemon(void) {
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    char hdr[128];
    while (fgets(hdr, sizeof(hdr), stdin)) {
        long blen = -1;
        int nolyrics = 0;
        int got = sscanf(hdr, "%ld %d", &blen, &nolyrics);
        if (got < 1) continue;
        if (blen < 0) break;
        if (blen > 64L * 1024L * 1024L) {
            fputs("{\"error\":\"payload_too_large\"}\n", stdout);
            fflush(stdout);
            break;
        }
        char *buf = (char *)malloc((size_t)blen + 1);
        if (!buf) {
            fputs("{\"error\":\"oom\"}\n", stdout);
            fflush(stdout);
            break;
        }
        size_t read_tot = 0;
        while (read_tot < (size_t)blen) {
            size_t r = fread(buf + read_tot, 1, (size_t)blen - read_tot, stdin);
            if (r == 0) break;
            read_tot += r;
        }
        buf[read_tot] = '\0';
        tymp_reset_parser_globals();
        int rc = tymp_parse_with_hook(NULL, buf, read_tot, nolyrics, hook_emit_ast_cb, stdout);
        if (rc != 0) fputs("{\"error\":\"parse_failed\"}\n", stdout);
        fflush(stdout);
        free(buf);
    }
    return 0;
}

int main(int argc, char **argv) {
    if (argc < 2) {
        fprintf(stderr, "用法: tymp2musicxml <输入.tymp|-> [输出.musicxml] [-nolyrics] [-nodump] [-v]\n"
                        "      tymp2musicxml -json-ast <输入.tymp|-> [输出.json|-] [-nolyrics]\n"
                        "      tymp2musicxml -daemon\n"
                        "      tymp2musicxml -list-instruments\n");
        return 1;
    }
    if (!strcmp(argv[1], "-list-instruments")) {
        tymp_emit_instruments_json(stdout);
        return 0;
    }
    if (!strcmp(argv[1], "-daemon")) {
        return run_ast_daemon();
    }
    const char *src = NULL;
    const char *dst = NULL;
    int nolyrics = 0, json_ast = 0;
    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "-json-ast")) json_ast = 1;
        else if (!strcmp(argv[i], "-nolyrics")) nolyrics = 1;
        else if (!strcmp(argv[i], "-nodump")) g_nodump = 1;
        else if (!strcmp(argv[i], "-v")) g_verbose = 1;
        else if (!src) src = argv[i];
        else if (!dst) dst = argv[i];
    }
    if (!src) {
        fprintf(stderr, "错误:缺少输入文件\n");
        return 1;
    }
    if (json_ast) {
        FILE *out = (!dst || !strcmp(dst, "-")) ? stdout : fopen(dst, "wb");
        if (!out) { fprintf(stderr, "无法写出 JSON AST: %s\n", dst); return 1; }
        int rc = tymp_parse_with_hook(src, NULL, 0, nolyrics, hook_emit_ast_cb, out);
        if (out != stdout) fclose(out);
        return rc;
    }
    char buf[1024];
    if (!dst) {
        if (make_opt_path(src, ".musicxml", buf, sizeof(buf)) != 0) {
            fprintf(stderr, "输出路径过长: %s\n", src);
            return 1;
        }
        dst = buf;
    }
    return tymp2musicxml(src, dst, nolyrics);
}
#endif /* TYMP_LIB_MODE */
