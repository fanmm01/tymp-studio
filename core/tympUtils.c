/* ============================================================================
 * tympUtils.c —— 工具层(纯函数)
 * 依据 tymp2musicxml_实现方案.md §6.1:字符串 / 乐理 / 调号 / 时值 / 标记定义
 * ==========================================================================*/
#include "tympImpl.h"
#include <ctype.h>
#include <math.h>

int g_verbose = 0;
int g_diag_line = 0;
int g_collect_diag = 0;

static TympDiag *s_diags = NULL;
static int       s_ndiags = 0, s_diagcap = 0;

void tymp_diag_clear(void) {
    s_ndiags = 0;
}

void tymp_diag_push(int severity, int line, int col, const char *code, const char *msg) {
    if (!g_collect_diag) return;
    if (s_ndiags >= 2048) return;
    if (s_ndiags >= s_diagcap) {
        s_diagcap = s_diagcap ? s_diagcap * 2 : 64;
        s_diags = (TympDiag *)realloc(s_diags, (size_t)s_diagcap * sizeof(TympDiag));
        if (!s_diags) { s_ndiags = s_diagcap = 0; return; }
    }
    TympDiag *d = &s_diags[s_ndiags++];
    d->severity = severity;
    d->line = line > 0 ? line : g_diag_line;
    d->col = col;
    strncpy(d->code, code ? code : "WARN", sizeof(d->code) - 1);
    d->code[sizeof(d->code) - 1] = '\0';
    strncpy(d->message, msg ? msg : "", sizeof(d->message) - 1);
    d->message[sizeof(d->message) - 1] = '\0';
}

const TympDiag *tymp_diag_data(int *out_n) {
    if (out_n) *out_n = s_ndiags;
    return s_diags;
}

void tymp_write_json_str(FILE *fp, const char *s) {
    fputc('"', fp);
    if (s) {
        const unsigned char *p = (const unsigned char *)s;
        while (*p) {
            unsigned char c = *p;
            if (c == '"') { fputs("\\\"", fp); p++; }
            else if (c == '\\') { fputs("\\\\", fp); p++; }
            else if (c == '\b') { fputs("\\b", fp); p++; }
            else if (c == '\f') { fputs("\\f", fp); p++; }
            else if (c == '\n') { fputs("\\n", fp); p++; }
            else if (c == '\r') { fputs("\\r", fp); p++; }
            else if (c == '\t') { fputs("\\t", fp); p++; }
            else if (c < 0x20) { fprintf(fp, "\\u%04x", (unsigned)c); p++; }
            else if (c < 0x80) { fputc((int)c, fp); p++; }
            else if (c >= 0xC2 && c <= 0xDF &&
                     (p[1] & 0xC0) == 0x80) {
                fputc((int)p[0], fp); fputc((int)p[1], fp); p += 2;
            } else if (c >= 0xE0 && c <= 0xEF &&
                       (p[1] & 0xC0) == 0x80 && (p[2] & 0xC0) == 0x80 &&
                       !(c == 0xE0 && p[1] < 0xA0) &&
                       !(c == 0xED && p[1] >= 0xA0)) {
                fputc((int)p[0], fp); fputc((int)p[1], fp); fputc((int)p[2], fp); p += 3;
            } else if (c >= 0xF0 && c <= 0xF4 &&
                       (p[1] & 0xC0) == 0x80 && (p[2] & 0xC0) == 0x80 && (p[3] & 0xC0) == 0x80 &&
                       !(c == 0xF0 && p[1] < 0x90) &&
                       !(c == 0xF4 && p[1] >= 0x90)) {
                fputc((int)p[0], fp); fputc((int)p[1], fp); fputc((int)p[2], fp); fputc((int)p[3], fp); p += 4;
            } else {
                /* 清洗被 strncpy 截断或非 UTF-8 的残缺字节，保证 JSON 100% 合法 */
                fputs("\\uFFFD", fp);
                p++;
            }
        }
    }
    fputc('"', fp);
}

/* ---------------------------------------------------------------- 字符串 */

char *dup_str(const char *s) {
    if (!s) return NULL;
    size_t n = strlen(s) + 1;
    char *p = (char *)malloc(n);
    if (p) memcpy(p, s, n);
    return p;
}

void strip_crlf(char *line) {
    if (!line) return;
    size_t n = strlen(line);
    while (n > 0 && (line[n - 1] == '\n' || line[n - 1] == '\r')) line[--n] = '\0';
}

/* 去掉行尾空格;.tymp 每行有约 10000 个填充空格 */
void strip_trailing_spaces(char *line) {
    if (!line) return;
    size_t n = strlen(line);
    while (n > 0 && (line[n - 1] == ' ' || line[n - 1] == '\t')) line[--n] = '\0';
}

int utf8_len_of(const char *s) {
    if (!s || !s[0]) return 1;
    unsigned char c = (unsigned char)s[0];
    if (c < 0x80) return 1;
    if ((c & 0xE0) == 0xC0) {
        return (((unsigned char)s[1] & 0xC0) == 0x80) ? 2 : 1;
    }
    if ((c & 0xF0) == 0xE0) {
        return (((unsigned char)s[1] & 0xC0) == 0x80 &&
                ((unsigned char)s[2] & 0xC0) == 0x80) ? 3 : 1;
    }
    if ((c & 0xF8) == 0xF0) {
        return (((unsigned char)s[1] & 0xC0) == 0x80 &&
                ((unsigned char)s[2] & 0xC0) == 0x80 &&
                ((unsigned char)s[3] & 0xC0) == 0x80) ? 4 : 1;
    }
    return 1;
}

int col_is_cjk(const char *s) {
    int l = utf8_len_of(s);
    if (l < 3) return 0;
    unsigned cp = decode_utf8((const unsigned char *)s, l);
    return cp_is_cjk(cp) ? 1 : 0;
}

/* 从内存缓冲区切分为行数组(自动剥离 UTF-8 BOM 与行尾 \r) */
char **read_lines_from_mem(const char *buf, size_t used, int *n, int **linenos) {
    int cap = 256, cnt = 0;
    char **lines = (char **)malloc((size_t)cap * sizeof(char *));
    int  *nums  = (int *)malloc((size_t)cap * sizeof(int));
    if (!lines || !nums) { free(lines); free(nums); return NULL; }
    size_t start = 0;
    if (used >= 3 && (unsigned char)buf[0] == 0xEF &&
        (unsigned char)buf[1] == 0xBB && (unsigned char)buf[2] == 0xBF) {
        start = 3;
    }
    for (size_t i = start; i <= used; i++) {
        if (i == used || buf[i] == '\n') {
            size_t len = i - start;
            char *ln = (char *)malloc(len + 1);
            if (!ln) break;
            if (len > 0) memcpy(ln, buf + start, len);
            ln[len] = '\0';
            strip_crlf(ln);
            if (cnt >= cap) {
                cap *= 2;
                lines = (char **)realloc(lines, (size_t)cap * sizeof(char *));
                nums  = (int *)realloc(nums, (size_t)cap * sizeof(int));
            }
            lines[cnt] = ln;
            nums[cnt] = cnt + 1;
            cnt++;
            start = i + 1;
        }
    }
    if (n) *n = cnt;
    if (linenos) *linenos = nums; else free(nums);
    return lines;
}

/* 整文件读入为行数组;同时返回每行的文档行号 */
char **read_all_lines(const char *path, int *n, int **linenos) {
    FILE *fp = (!strcmp(path, "-")) ? stdin : fopen(path, "rb");
    if (!fp) return NULL;

    int bufsz = 1 << 16;
    char *buf = (char *)malloc((size_t)bufsz);
    if (!buf) { if (fp != stdin) fclose(fp); return NULL; }

    char chunk[8192];
    size_t used = 0;
    while (!feof(fp)) {
        size_t got = fread(chunk, 1, sizeof(chunk), fp);
        if (got == 0) break;
        if (used + got + 1 > (size_t)bufsz) {
            while (used + got + 1 > (size_t)bufsz) bufsz *= 2;
            buf = (char *)realloc(buf, (size_t)bufsz);
            if (!buf) { if (fp != stdin) fclose(fp); return NULL; }
        }
        memcpy(buf + used, chunk, got);
        used += got;
    }
    buf[used] = '\0';
    if (fp != stdin) fclose(fp);
    char **lines = read_lines_from_mem(buf, used, n, linenos);
    free(buf);
    return lines;
}

/* 找歌词控制前缀 *l(后随 " | \ 或空白);无则返回 NULL。
 * find_metadata_end 与 extract_lyric_text 共用,保证两处分界一致。 */
const char *find_lyric_ctl(const char *s) {
    if (!s) return NULL;
    for (const char *p = s; (p = strstr(p, "*l")) != NULL; p += 2) {
        char c = p[2];
        if (c == '"' || c == '|' || c == '\\' || c == ' ' || c == '\t') return p;
    }
    return NULL;
}

/* 判定块注释内容是否为历史保留歌词行标识 lyrics / lyric / lirics / liric (可选末尾冒号) */
static int tymp_is_magic_lyrics_block(const char *body, const char *end) {
    if (!body || !end || end <= body) return 0;
    while (body < end && (*body == ' ' || *body == '\t')) body++;
    while (end > body && (end[-1] == ' ' || end[-1] == '\t' || end[-1] == ':')) end--;
    size_t len = (size_t)(end - body);
    if (len < 5 || len > 8) return 0;
    char buf[16];
    for (size_t i = 0; i < len; i++) buf[i] = (char)tolower((unsigned char)body[i]);
    buf[len] = '\0';
    return !strcmp(buf, "lyrics") || !strcmp(buf, "lyric") ||
           !strcmp(buf, "lirics") || !strcmp(buf, "liric");
}

/* 判定是否为纯注释行(整行仅由 // 或非 lyrics 块注释与空白组成) */
int tymp_is_comment_only_line(const char *line) {
    if (!line) return 0;
    const char *p = line;
    while (*p == ' ' || *p == '\t') p++;
    if (!*p) return 0;
    if (p[0] == '/' && p[1] == '/') return 1;
    if (!(p[0] == '/' && p[1] == '*')) return 0;
    int saw_comment = 0;
    while (*p) {
        while (*p == ' ' || *p == '\t') p++;
        if (!*p) break;
        if (p[0] == '/' && p[1] == '/') return 1;
        if (p[0] == '/' && p[1] == '*') {
            const char *ce = strstr(p + 2, "*/");
            if (!ce) return 1; /* 未闭合块注释视为整行注释 */
            if (tymp_is_magic_lyrics_block(p + 2, ce)) return 0;
            saw_comment = 1;
            p = ce + 2;
            continue;
        }
        return 0;
    }
    return saw_comment;
}

/* 剥离引号外的 // 行尾注释与块注释(块注释按 UTF-8 字符数以等量 ASCII 空格占位以保列对齐) */
char *tymp_strip_comments_preserve_cols(const char *s, int keep_magic_lyrics) {
    if (!s) return dup_str("");
    size_t slen = strlen(s);
    char *out = (char *)malloc(slen + 1);
    if (!out) return NULL;
    size_t o = 0;
    int in_quote = 0;
    for (size_t i = 0; i < slen; ) {
        if (s[i] == '"') {
            in_quote = !in_quote;
            out[o++] = s[i++];
            continue;
        }
        if (!in_quote && s[i] == '/' && i + 1 < slen && s[i + 1] == '/') {
            break; /* // 行尾注释截断至行末, 不影响前序列对齐 */
        }
        if (!in_quote && s[i] == '/' && i + 1 < slen && s[i + 1] == '*') {
            const char *ce = strstr(s + i + 2, "*/");
            if (!ce) break; /* 未闭合块注释截断至行末 */
            size_t end_idx = (size_t)(ce + 2 - s);
            if (keep_magic_lyrics && tymp_is_magic_lyrics_block(s + i + 2, ce)) {
                memcpy(out + o, s + i, end_idx - i);
                o += end_idx - i;
            } else {
                for (size_t k = i; k < end_idx; ) {
                    int ul = utf8_len_of(s + k);
                    if (ul < 1 || k + (size_t)ul > end_idx) ul = 1;
                    out[o++] = ' ';
                    k += (size_t)ul;
                }
            }
            i = end_idx;
            continue;
        }
        out[o++] = s[i++];
    }
    out[o] = '\0';
    return out;
}

/* 找到第一个 "||",返回其**之后**的列号(0 基);无则返回 -1 */
int find_metadata_end(const char *line) {
    if (!line) return -1;
    if (tymp_is_comment_only_line(line)) return -1;
    {
        int in_quote = 0;
        for (int i = 0; line[i]; ) {
            if (line[i] == '"') { in_quote = !in_quote; i++; continue; }
            if (!in_quote && line[i] == '/' && line[i + 1] == '/') break;
            if (!in_quote && line[i] == '/' && line[i + 1] == '*') {
                const char *ce = strstr(line + i + 2, "*/");
                if (!ce) break;
                i = (int)(ce + 2 - line);
                continue;
            }
            if (!in_quote && line[i] == '|' && line[i + 1] == '|') return i + 2;
            i++;
        }
    }

    /* 歌词行在实践文件中常省略 ||。分界应位于歌词控制前缀
     * `*l` 之前；调用方把 *l 及其引号内容作为 music 解析。 */
    const char *ly = find_lyric_ctl(line);
    if (ly) return (int)(ly - line);

    /* 仅兼容没有 || 的旧式 lyrics/lirics 块注释歌词行:注释后的正文是 music */
    {
        const char *cs = strstr(line, "/*");
        const char *ce = cs ? strstr(cs + 2, "*/") : NULL;
        if (cs && ce && tymp_is_magic_lyrics_block(cs + 2, ce))
            return (int)(ce + 2 - line);
    }

    /* 行头 token 语法级剥离(无 || 行):行头吃掉 token,正文从 token 后开始 */
    const char *lead = line;
    while (*lead == ' ' || *lead == '\t') lead++;
    /* 行内乐器 `*Vln|…`:head 吃 *Vln|,music 从 | 后开始 */
    if (lead[0] == '*' && isalpha((unsigned char)lead[1])) {
        const char *q = lead + 2;
        while (isalnum((unsigned char)*q)) q++;
        if (*q == '|') return (int)(q + 1 - line);
    }
    /* 谱内乐器声明 `*#N:ID<Name$P …` 或省略 `#N` 的 `*:ID<Name$P` / `*ID<Name$P`:
     * head 吃整个声明 token */
    if (lead[0] == '*' && (lead[1] == '#' || lead[1] == ':') && lead[2] != '\0') {
        const char *q = lead + 2;
        if (lead[1] == '#') {
            while (isdigit((unsigned char)*q)) q++;
            if (*q != ':') return 0;
            q++;
        }
        while (*q == ' ' || *q == '\t') q++;
        while (*q && *q != '<' && *q != '$' && *q != ' ' && *q != '\t') q++;
        if (*q == '<') { q++; while (*q && *q != '$' && *q != ' ' && *q != '\t') q++; }
        if (*q == '$') { q++; while (isdigit((unsigned char)*q)) q++; }
        return (int)(q - line);
    }
    if (lead[0] == '*' && isalnum((unsigned char)lead[1]) &&
        !(lead[1] == 'l' && (lead[2] == '\0' || lead[2] == ' ' || lead[2] == '\t' || lead[2] == '|' || lead[2] == '"'))) {
        const char *q = lead + 1;
        while (*q && *q != '<' && *q != '$' && *q != ' ' && *q != '\t' && *q != '|') q++;
        if (*q == '<' || *q == '$') {
            if (*q == '<') { q++; while (*q && *q != '$' && *q != ' ' && *q != '\t') q++; }
            if (*q == '$') { q++; while (isdigit((unsigned char)*q)) q++; }
            return (int)(q - line);
        }
    }
    /* 伴奏行头 `(Accomponiment#N:ID<Name; …`:head 吃到分号后 */
    if (lead[0] == '(' && !strncmp(lead + 1, "Accomponiment", 13)) {
        const char *semi = strchr(lead + 1, ';');
        if (semi) return (int)(semi + 1 - line);
        return 0;
    }
    /* 其它括号头 `(…)`:有闭合则 head 吃括号 token;无闭合整行为注释 */
    if (lead[0] == '(') {
        const char *q = strchr(lead + 1, ')');
        if (q) return (int)(q + 1 - line);
        return -1;
    }

    if (*lead >= 'A' && *lead <= 'G') return 0;
    if (*lead == '#' || *lead == 'b' || *lead == '-') return 0;
    if (*lead >= '0' && *lead <= '8') return 0;
    if (*lead == '[' || *lead == '|' || *lead == '\\' ||
        *lead == '@' || *lead == '>') return 0;
    /* 机动行/孤立符号行(以 . ' * + ~ = % 开头的无 || 行)整行为 music */
    if (*lead == '.' || *lead == '\'' || *lead == '*' ||
        *lead == '+' || *lead == '~' || *lead == '=' || *lead == '%') return 0;
    /* 无 || 的裸中文歌词行(首字节非 ASCII)交由组体识别(rule.md §1.4 / §5) */
    if ((unsigned char)*lead >= 0x80) return 0;
    return -1;
}

/* ---------------------------------------------------------------- 乐理 */

int key_to_fifths(char root, int alter) {
    int base;
    switch (toupper((unsigned char)root)) {
        case 'C': base = 0;  break;
        case 'D': base = 2;  break;
        case 'E': base = 4;  break;
        case 'F': base = -1; break;
        case 'G': base = 1;  break;
        case 'A': base = 3;  break;
        case 'B': base = 5;  break;
        default:  base = 0;  break;
    }
    return base + 7 * alter;
}

/* 大调音阶半音步进(0 基:1=0, 2=2, 3=4, 4=5, 5=7, 6=9, 7=11, 8=12) */
static const int kMajorSteps[9] = { 0, 0, 2, 4, 5, 7, 9, 11, 12 };
/* 自然小调 */
static const int kMinorSteps[9] = { 0, 0, 2, 3, 5, 7, 8, 10, 12 };
static const char kStepNames[7] = { 'C', 'D', 'E', 'F', 'G', 'A', 'B' };
static const int  kStepSemis[7] = { 0, 2, 4, 5, 7, 9, 11 };

/* 音级 + 变音 → 音名与变音(相对调根音)
 * 简谱音级按其「级数」取对应音名字母:1 = 根音字母, 2 = 根音上方一个字母,
 * 依此类推(与调式音阶的半音数共同决定需补的升降号)。 */
void degree_to_step_oct(const GroupState *g, int degree, int alter,
                        char *step, int *alter_out, int *oct_out) {
    if (degree < 1) degree = 1;
    int d = degree;
    int oct_shift = 0;
    while (d > 7) { d -= 7; oct_shift++; }          /* 8 → 1 + 一个八度 */
    if (oct_out) *oct_out = oct_shift;

    int root_idx = 0;
    char r = g->key_root ? g->key_root : 'C';
    for (int i = 0; i < 7; i++) if (kStepNames[i] == toupper((unsigned char)r)) root_idx = i;

    int idx = (root_idx + d - 1) % 7;               /* 该音级对应的字母 */
    int natural = kStepSemis[idx];                  /* 该字母的自然半音 */
    int scale = (g->is_minor ? kMinorSteps[d] : kMajorSteps[d]);
    int target = kStepSemis[root_idx] + scale + g->key_alter + alter;

    int al = target - natural;
    while (al > 6) al -= 12;
    while (al < -6) al += 12;
    *step = kStepNames[idx];
    *alter_out = al;
}

/* 兼容旧签名 */
void degree_to_step(const GroupState *g, int degree, int alter,
                    char *step, int *alter_out) {
    degree_to_step_oct(g, degree, alter, step, alter_out, NULL);
}

/* (step,alter) 是否属于当前调号的自然音 */
int step_is_diatonic(int fifths, char step, int alter) {
    static const char sharp_order[7] = { 'F', 'C', 'G', 'D', 'A', 'E', 'B' };
    static const char flat_order[7]  = { 'B', 'E', 'A', 'D', 'G', 'C', 'F' };
    int base = 0;
    if (fifths > 0) {
        for (int i = 0; i < 7 && i < fifths; i++) if (toupper((unsigned char)step) == sharp_order[i]) base = 1;
    } else if (fifths < 0) {
        for (int i = 0; i < 7 && i < -fifths; i++) if (toupper((unsigned char)step) == flat_order[i]) base = -1;
    }
    return (base == alter);
}

/* ================================================================
 * 音区判定(rule_0_3.txt 第 11 条音区表格,唯一规范)
 * 表键:(音程度数 N, 前音唱名分区, 符号);符号:0=无 1='.' 2='*'/''
 * 值 = 音程度数(±方向);落点步数 = 上 d 度 → +(d-1),下 d 度 → -(d-1)。
 * ================================================================ */
typedef struct { int plain, dot, star; } OctDegRow;
static const OctDegRow kOctDeg[8] = {
    /*0*/ {  0,  0,  0 },
    /*1*/ {  0, -8, +8 },
    /*2*/ { +2, -7, +9 },
    /*3*/ { +3, -6, +3 },
    /*4*/ { +4, -5, +4 },     /* 前音唱名 (1,2,3,4,5);(6,7,8) → { -5,-5,+4 } */
    /*5*/ { +5, -4, +5 },     /* 前音唱名 (2,3,4);(1,5,6,7,8) → { -4,-4,+5 } */
    /*6*/ { -3, -3, +6 },
    /*7*/ { -2, -9, +7 },
};

static int oct_deg_value(int N, int prev_solm, int sym) {
    if (N == 4 && prev_solm >= 6) return sym == 1 ? -5 : (sym == 2 ? +4 : -5);
    if (N == 5 && !(prev_solm >= 2 && prev_solm <= 4))
        return sym == 1 ? -4 : (sym == 2 ? +5 : -4);
    const OctDegRow *r = &kOctDeg[N];
    return sym == 1 ? r->dot : (sym == 2 ? r->star : r->plain);
}

/* 字母 → 当前调内唱名 1..7(变音不参与唱名) */
int solm_from_step(const GroupState *g, char step) {
    int si = -1, ri = -1;
    char root = g->key_root ? g->key_root : 'C';
    for (int i = 0; i < 7; i++) {
        if (kStepNames[i] == toupper((unsigned char)step)) si = i;
        if (kStepNames[i] == toupper((unsigned char)root)) ri = i;
    }
    if (si < 0 || ri < 0) return 1;
    return (si - ri + 7) % 7 + 1;
}

/* 字母 → 科学音高七声音阶下标 0..6 (C=0..B=6) */
int step_to_index(char step) {
    char u = (char)toupper((unsigned char)step);
    for (int i = 0; i < 7; i++) if (kStepNames[i] == u) return i;
    return 0;
}

/* MIDI 音高(C4=60) → 合法 (step, alter∈{-1,0,1}, octave) */
void midi_to_step_oct(int midi, int prefer_flat, char *step, int *alter, int *oct) {
    static const char kSharpSt[12] = {'C','C','D','D','E','F','F','G','G','A','A','B'};
    static const int  kSharpAl[12] = { 0,  1,  0,  1,  0,  0,  1,  0,  1,  0,  1,  0 };
    static const char kFlatSt[12]  = {'C','D','D','E','E','F','G','G','A','A','B','B'};
    static const int  kFlatAl[12]  = { 0, -1,  0, -1,  0,  0, -1,  0, -1,  0, -1,  0 };
    if (midi < 0) midi = 0;
    if (midi > 127) midi = 127;
    int pc = midi % 12;
    *oct = midi / 12 - 1;
    if (*oct < 0) *oct = 0;
    if (prefer_flat) { *step = kFlatSt[pc]; *alter = kFlatAl[pc]; }
    else             { *step = kSharpSt[pc]; *alter = kSharpAl[pc]; }
}

/* 科学音高绝对七声位置(C0=0, C4=28) → 调内 (step, alter, octave)
 * 科学音高八度在 B↔C 处换组,而非调主音 7↔1 处(修复非 C 调跨 B-C 八度错位)。
 * 取消硬钳制(用户确认 A4):仅越出常规音域 A2..G6 ([19,46]) 时在 -v 下告警,
 * 极端超出科学八度 0..9 时做安全保护。 */
static void pos_to_pitch(const GroupState *g, int pos, int acc,
                         char *step, int *alter, int *oct) {
    int o = (pos >= 0) ? (pos / 7) : -(((-pos) + 6) / 7);
    int si = pos - o * 7;
    if (g_verbose && (pos < 19 || pos > 46)) {
        fprintf(stderr, "警告:音高落点 %c%d 超出常规音域 A2..G6\n", kStepNames[si], o);
    }
    if (o < 0) o = 0;
    if (o > 9) o = 9;
    int solm = solm_from_step(g, kStepNames[si]);
    degree_to_step(g, solm, acc, step, alter);
    *oct = o;
}

void shift_to_sym_extra(int sh, int *out_sym, int *out_extra) {
    int sym = (sh > 0) ? 2 : (sh < 0 ? 1 : 0);
    int extra = (sh > 1) ? (sh - 1) : ((sh < -1) ? (sh + 1) : 0);
    if (out_sym) *out_sym = sym;
    if (out_extra) *out_extra = extra;
}

int sym_extra_to_shift(int sym, int extra) {
    int base = (sym == 2) ? 1 : (sym == 1 ? -1 : 0);
    return base + extra;
}

/* 音区表主入口(带符号总移位 sh): next_solm 为简谱级数(可含 8);
 * 8 完全等价于 1' —— 先将 8 的隐式上行八度记号并入 total_sh 再查 §11 表格,
 * 避免前音为 4/5/6 (1 本就等价于 1') 时被查表后额外 +7 误抬为 1''! */
int octave_lookup_shift(Voice *v, const GroupState *g, int next_solm, int sh, int acc,
                        char *step, int *alter, int *oct) {
    int hint = 0;
    int d = next_solm;
    while (d > 7) { d -= 7; hint++; }            /* 8 → 1 + 1 个隐式 ' */
    int total_sh = sh + hint;
    if (!v->has_anchor) {
        int o = v->octave_base + total_sh;
        if (o < 0) o = 0;
        if (o > 9) o = 9;
        *oct = o;
        degree_to_step(g, d, acc, step, alter);
        return 0;
    }
    int eff_sym = 0, eff_extra = 0;
    shift_to_sym_extra(total_sh, &eff_sym, &eff_extra);
    int prev_solm = solm_from_step(g, v->anchor_step);
    int prev_sci = 7 * v->anchor_oct + step_to_index(v->anchor_step);
    int N = ((d - prev_solm + 7) % 7) + 1;
    int val = oct_deg_value(N, prev_solm, eff_sym);
    int steps = (val > 0) ? (val - 1) : (val < 0) ? (val + 1) : 0;
    pos_to_pitch(g, prev_sci + steps + 7 * eff_extra, acc, step, alter, oct);
    return 0;
}

/* 兼容单记号入口(sym: 0=无 1='.' 2='*'/'') */
int octave_lookup(Voice *v, const GroupState *g, int next_solm, int sym, int acc,
                  char *step, int *alter, int *oct) {
    return octave_lookup_shift(v, g, next_solm, sym_extra_to_shift(sym, 0), acc, step, alter, oct);
}

/* 绝对音(A-G 字母)八度消解:rule.md §4.3 回退——纯四度内连续、超出取
 * 最近、两侧距离相同时取下行。 */
int resolve_letter_octave(char prev_step, int prev_oct, char step, int *oct) {
    int ps = -1, cs = -1;
    for (int i = 0; i < 7; i++) {
        if (kStepNames[i] == toupper((unsigned char)prev_step)) ps = kStepSemis[i];
        if (kStepNames[i] == toupper((unsigned char)step))      cs = kStepSemis[i];
    }
    if (ps < 0 || cs < 0) { *oct = prev_oct; return 0; }
    int prev_midi = (prev_oct + 1) * 12 + ps;
    int best = prev_midi, bestd = 1 << 30;
    for (int o = prev_oct - 2; o <= prev_oct + 2; o++) {
        int m = (o + 1) * 12 + cs;
        int d = m - prev_midi;
        int ad = d < 0 ? -d : d;
        if (ad < bestd || (ad == bestd && d < 0)) { bestd = ad; best = m; }  /* 平手取下行 */
    }
    int o = best / 12 - 1;
    if (o < 0) o = 0;
    if (o > 9) o = 9;
    *oct = o;
    return 0;
}

/* 和弦相对音/格内标记专用:最近八度 + 无条件 shift(音级八度偏移) */
int resolve_octave(char prev_step, int prev_oct, char step, int *oct, int shift) {
    resolve_letter_octave(prev_step, prev_oct, step, oct);
    *oct += shift;
    if (*oct < 0) *oct = 0;
    if (*oct > 9) *oct = 9;
    return 0;
}

/* ---------------------------------------------------------------- 组头元数据 */

static int parse_timesig_syntax(const char *tok, int *out_n, int *out_d) {
    if (!tok || !isdigit((unsigned char)tok[0])) return 0;
    const char *p = tok;
    int n = 0;
    while (isdigit((unsigned char)*p)) {
        n = n * 10 + (*p - '0');
        if (n > 64) return 0;
        p++;
    }
    if (*p != '/' || n < 1) return 0;
    p++;
    if (!isdigit((unsigned char)*p)) return 0;
    int d = 0;
    while (isdigit((unsigned char)*p)) {
        d = d * 10 + (*p - '0');
        if (d > 32) return 0;
        p++;
    }
    if (*p != '\0' && *p != ' ' && *p != '\t' && *p != '}' && *p != '|' && *p != '\\') return 0;
    if (d != 1 && d != 2 && d != 4 && d != 8 && d != 16 && d != 32) return 0;
    if (out_n) *out_n = n;
    if (out_d) *out_d = d;
    return 1;
}

/* 严格拍号校验: 仅匹配完整的 <1..64>/<den> (den 为 1/2/4/8/16/32) 且在 1/16 网格上为整数列
 * ((16 * n) % d == 0)，避免截断 5/32 (=2.5列) 及误把机动行 '=' 替换写法当拍号。 */
int parse_timesig_strict(const char *tok, int *out_n, int *out_d) {
    int n = 0, d = 0;
    if (!parse_timesig_syntax(tok, &n, &d)) return 0;
    if ((16 * n) % d != 0) return 0;
    if (out_n) *out_n = n;
    if (out_d) *out_d = d;
    return 1;
}

/* 识别语法合法但在 1/16 网格下非整数列的拍号(如奇数分子 /32: 5/32 -> 2.5 列)，供报错诊断用 */
int parse_timesig_is_frac(const char *tok, int *out_n, int *out_d) {
    int n = 0, d = 0;
    if (!parse_timesig_syntax(tok, &n, &d)) return 0;
    if ((16 * n) % d == 0) return 0;
    if (out_n) *out_n = n;
    if (out_d) *out_d = d;
    return 1;
}

void parse_timesig(const char *tok, GroupState *g) {
    int n = 0, d = 0;
    if (parse_timesig_strict(tok, &n, &d)) {
        g->beats = n; g->beat_type = d;
        g->accu = (d > 0 && 16 % d == 0) ? 16 / d : 1;
        if (g->accu < 1) g->accu = 1;
    }
}

/* 匹配前缀/后缀升降记号: ASCII #/+ / b/- 及 UTF-8 ♯ (E2 99 AF) / ♭ (E2 99 AD)
 * is_prefix=1 时, 仅当 'b' 后紧跟音名 [A-Ga-g] 才视作降号前缀(确保 |=bm / |=b / |=b# 解析为 B 调而非 Cm!) */
static int match_key_accidental(const char *p, int allow_plus, int is_prefix, int *out_alter) {
    if (!p || !*p) return 0;
    if (*p == '#' || (allow_plus && *p == '+')) { *out_alter = 1; return 1; }
    if (*p == '-') { *out_alter = -1; return 1; }
    if (*p == 'b') {
        if (!is_prefix) { *out_alter = -1; return 1; }
        unsigned char nxt = (unsigned char)p[1];
        if ((nxt >= 'A' && nxt <= 'G') || (nxt >= 'a' && nxt <= 'g')) {
            *out_alter = -1;
            return 1;
        }
        return 0;
    }
    if ((unsigned char)p[0] == 0xE2 && (unsigned char)p[1] == 0x99) {
        if ((unsigned char)p[2] == 0xAF) { *out_alter = 1; return 3; }  /* ♯ */
        if ((unsigned char)p[2] == 0xAD) { *out_alter = -1; return 3; } /* ♭ */
    }
    return 0;
}

/* 等音归一化: 若五度圈越界(如 |=#G -> +8, |=bDm -> -8), 折算至 [-7, +7] 并对齐合法根音拼写 */
static void normalize_key_enharmonic(char *root, int *alter, int *fifths, int is_minor) {
    static const char maj_root[15]  = { 'C','G','D','A','E','B','F','C','G','D','A','E','B','F','C' };
    static const int  maj_alter[15] = { -1, -1, -1, -1, -1, -1,  0,  0,  0,  0,  0,  0,  0, +1, +1 };
    static const char min_root[15]  = { 'A','E','B','F','C','G','D','A','E','B','F','C','G','D','A' };
    static const int  min_alter[15] = { -1, -1, -1,  0,  0,  0,  0,  0,  0,  0, +1, +1, +1, +1, +1 };
    int f = *fifths;
    if (f >= -7 && f <= 7) return;
    while (f > 7) f -= 12;
    while (f < -7) f += 12;
    *fifths = f;
    int idx = f + 7;
    if (is_minor) {
        *root = min_root[idx];
        *alter = min_alter[idx];
    } else {
        *root = maj_root[idx];
        *alter = maj_alter[idx];
    }
}

/* 严格判定 token 是否为调号记号 (|=C / |=bA / |=Ab / |=-A / |=A- / |=♭A / |1=Ab / |=Dm~) */
int tymp_is_keyspec_token(const char *tok) {
    if (!tok) return 0;
    const char *p = tok;
    if (*p == '|' || *p == '\\') {
        while (*p == '|' || *p == '\\') p++;
    }
    if (p[0] == '1' && p[1] == '=') p += 2;
    else if (*p == '=') p++;
    else return 0;
    if (!*p) return 0;
    int alter = 0;
    int adv = match_key_accidental(p, 0, 1, &alter);
    if (adv > 0) p += adv;
    if (!*p) return 0;
    char rc = (char)toupper((unsigned char)*p);
    if (rc < 'A' || rc > 'G') return 0;
    p++;
    if (alter == 0) {
        adv = match_key_accidental(p, 1, 0, &alter);
        if (adv > 0) p += adv;
    }
    if (*p == 'm' || *p == 'M') p++;
    if (*p == '~') p++;
    return (*p == '\0' || *p == ' ' || *p == '\t' || *p == '|' || *p == '\\' || *p == '}');
}

void parse_keyspec(const char *tok, GroupState *g) {
    /* |=C / |=bA / |=Ab / |=-A / |=A- / |=♭A / |=#G / |=Dm / |=Dm~ / |1=G ; |-7-3-6(旧) ; |@[7-3-6-] / |@[0] */
    while (*tok == '|' || *tok == '\\') tok++;
    if (*tok == '@') { parse_fixed_acc(tok, g); return; }
    int had_eq = 0;
    if (tok[0] == '1' && tok[1] == '=') { tok += 2; had_eq = 1; }
    else if (*tok == '=') { tok++; had_eq = 1; }
    /* 仅当 '-' 后紧跟数字 1..7 时视为旧式固定变音 |-7-3-6；若跟字母 A..G(如 |=-A)则按降调号解析 */
    if (*tok == '-' && (!had_eq || (tok[1] >= '1' && tok[1] <= '7'))) {
        for (int i = 0; i < 8; i++) g->fixed_alter[i] = 0;
        const char *p = tok;
        while (*p && *p != ' ' && *p != '\t' && *p != '|' && *p != '\\' && *p != '}') {
            if (*p == '-') { int d = atoi(p + 1); if (d >= 1 && d <= 7) g->fixed_alter[d] = -1; }
            p++;
        }
        return;
    }
    int alter = 0;
    int adv = match_key_accidental(tok, 0, 1, &alter);
    if (adv > 0) tok += adv;
    if (*tok && toupper((unsigned char)*tok) >= 'A' && toupper((unsigned char)*tok) <= 'G') {
        g->key_root = (char)toupper((unsigned char)*tok);
        tok++;
    } else {
        g->key_root = 'C';
        alter = 0;
    }
    if (alter == 0) {
        adv = match_key_accidental(tok, 1, 0, &alter);
        if (adv > 0) tok += adv;
    }
    g->key_alter = alter;
    if (*tok == 'm') { g->is_minor = 1; tok++; }
    else { g->is_minor = 0; if (*tok == 'M') tok++; }
    if (*tok == '~') g->chord_follow = 0; else g->chord_follow = 1;
    g->fifths = key_to_fifths(g->key_root, g->key_alter);
    if (g->is_minor) g->fifths -= 3;   /* 关系小调 */
    normalize_key_enharmonic(&g->key_root, &g->key_alter, &g->fifths, g->is_minor);
    for (int i = 0; i < 8; i++) g->fixed_alter[i] = 0;
}

/* 严格解析无符号十进制正浮点数(禁止 e/E/x/X/p/P/inf/nan), 返回消耗字节数(0=失败) */
static int parse_strict_positive_decimal(const char *s, double *out_val) {
    if (!s || (!isdigit((unsigned char)s[0]) && s[0] != '.')) return 0;
    int i = 0, digits = 0, dots = 0;
    while (s[i]) {
        unsigned char ch = (unsigned char)s[i];
        if (isdigit(ch)) {
            digits++;
            i++;
        } else if (ch == '.' && dots == 0) {
            dots = 1;
            i++;
        } else {
            break;
        }
    }
    if (digits == 0 || i <= 0 || i >= 32) return 0;
    char buf[32];
    memcpy(buf, s, (size_t)i);
    buf[i] = '\0';
    char *ep = NULL;
    double v = strtod(buf, &ep);
    if (ep != buf + i || !isfinite(v) || !(v > 0.0)) return 0;
    if (out_val) *out_val = v;
    return i;
}

/* 解析 |vbX (恒为四分音符) 或 |vbrX (3/8倍数拍为附点四分，其余为四分)。
 * 返回: 1 = |vbX, 2 = |vbrX, 0 = 非速度记号 */
int parse_tempo_mark(const char *tok, GroupState *g) {
    if (!tok) return 0;
    while (*tok == '|' || *tok == '\\') tok++;
    int is_rel = 0;
    const char *nump = NULL;
    if (tok[0] == 'v' && tok[1] == 'b' && tok[2] == 'r' && isdigit((unsigned char)tok[3])) {
        is_rel = 1;
        nump = tok + 3;
    } else if (tok[0] == 'v' && tok[1] == 'b' && isdigit((unsigned char)tok[2])) {
        is_rel = 0;
        nump = tok + 2;
    } else {
        return 0;
    }
    double t = 0.0;
    int used = parse_strict_positive_decimal(nump, &t);
    if (used <= 0 || !isfinite(t) || t < 1.0 || t > 10000.0) return 0;
    const char *ep = nump + used;
    if (*ep && *ep != ' ' && *ep != '\t' && *ep != '\r' && *ep != '\n' &&
        *ep != '|' && *ep != '\\' && *ep != '}') {
        return 0;
    }
    if (g) {
        g->tempo = t;
        g->tempo_valid = 1;
        g->tempo_mode = is_rel ? TYMP_TEMPO_MODE_RELATIVE : TYMP_TEMPO_MODE_QUARTER;
        g->head_tempo_kind = is_rel ? TYMP_DIR_TEMPO_VBR : TYMP_DIR_TEMPO_VB;
        g->head_raw_tempo = t;
        g->head_ratio_a = 0;
        g->head_ratio_b = 0;
    }
    return is_rel ? 2 : 1;
}

/* 解析 |vsA-B 比例变速记号(支持正整数与正小数，如 |vs6-4 / |vs1.5-1)。
 * 返回: 1 = 合法, -1 = 以 vs 开头但参数非法, 0 = 非 vs 记号 */
int parse_tempo_ratio_mark(const char *tok, double *out_a, double *out_b) {
    if (!tok) return 0;
    while (*tok == '|' || *tok == '\\') tok++;
    if (!(tok[0] == 'v' && tok[1] == 's')) return 0;
    char w[32]; int wn = 0;
    while (tok[wn] && tok[wn] != ' ' && tok[wn] != '\t' && tok[wn] != '\r' &&
           tok[wn] != '\n' && tok[wn] != '|' && tok[wn] != '\\' && tok[wn] != '}' && wn < 31) {
        w[wn] = tok[wn]; wn++;
    }
    w[wn] = '\0';
    if (wn <= 2) return 0;
    const char *p = w + 2;
    if (!isdigit((unsigned char)*p) && *p != '-' && *p != '.') return 0;
    double a = 0.0;
    int u1 = parse_strict_positive_decimal(p, &a);
    if (u1 <= 0 || p[u1] != '-') return -1;
    const char *p2 = p + u1 + 1;
    if (!*p2) return -1;
    double b = 0.0;
    int u2 = parse_strict_positive_decimal(p2, &b);
    if (u2 <= 0 || p2[u2] != '\0') return -1;
    if (!isfinite(a) || !isfinite(b) || a < 0.001 || b < 0.001 || a > 1000.0 || b > 1000.0) return -1;
    if (out_a) *out_a = a;
    if (out_b) *out_b = b;
    return 1;
}

/* |s1..|s10 / |pppp..|ffff / |mp / |mf → 十级力度(1..10);0 = 非力度记号
 * 映射对齐 rule.md §2.4:1=pppp 2=ppp 3=pp 4=p 5=mp 6=mf 7=f 8=ff 9=fff 10=ffff */
int parse_dynamic_level(const char *tok) {
    if (!tok) return 0;
    while (*tok == '|' || *tok == '\\') tok++;
    char w[16]; int wn = 0;
    while (tok[wn] && tok[wn] != ' ' && tok[wn] != '\t' && tok[wn] != '\r' &&
           tok[wn] != '\n' && tok[wn] != '|' && tok[wn] != '\\' && tok[wn] != '}' && wn < 15) {
        w[wn] = tok[wn]; wn++;
    }
    w[wn] = '\0';
    if (wn == 0) return 0;
    if (w[0] == 's' && isdigit((unsigned char)w[1])) {
        int j = 1;
        while (isdigit((unsigned char)w[j])) j++;
        if (w[j] == '\0') {
            int n = atoi(w + 1);
            if (n >= 1 && n <= 10) return n;
        }
        return 0;
    }
    if (!strcmp(w, "mp")) return 5;
    if (!strcmp(w, "mf")) return 6;
    int p = 0; while (w[p] == 'p') p++;
    if (p >= 1 && p <= 4 && w[p] == '\0') return 5 - p;   /* pppp→1 .. p→4 */
    int f = 0; while (w[f] == 'f') f++;
    if (f >= 1 && f <= 4 && w[f] == '\0') return 6 + f;   /* f→7 .. ffff→10 */
    return 0;
}

void parse_fixed_acc(const char *tok, GroupState *g) {
    while (*tok == '|' || *tok == '\\') tok++;
    if (*tok != '@') return;
    tok++;
    if (*tok != '[') return;
    tok++;
    if (*tok == '0') { for (int i = 0; i < 8; i++) g->fixed_alter[i] = 0; return; }
    /* 增量增减语义(rule_0_3.txt:193):保留未提及音级的既有固定变音,~ 清除指定音级 */
    int cur = 0;
    while (*tok && *tok != ']' && *tok != '|' && *tok != '\\' && *tok != '}') {
        if (isdigit((unsigned char)*tok)) { cur = *tok - '0'; }
        else if (*tok == '+') { if (cur >= 1 && cur <= 7) g->fixed_alter[cur] = 1; }
        else if (*tok == '-') { if (cur >= 1 && cur <= 7) g->fixed_alter[cur] = -1; }
        else if (*tok == '~') { if (cur >= 1 && cur <= 7) g->fixed_alter[cur] = 0; }
        tok++;
    }
}

void parse_temp_acc_list(const char *s, int deg_acc[8], int let_acc[7]) {
    if (!s) return;
    int cur_d = 0, cur_l = -1;
    for (const char *p = s; *p && *p != ' ' && *p != '\t' && *p != ']'; p++) {
        if (*p >= '1' && *p <= '7') { cur_d = *p - '0'; cur_l = -1; }
        else if (toupper((unsigned char)*p) >= 'A' && toupper((unsigned char)*p) <= 'G') {
            cur_l = step_to_index(*p); cur_d = 0;
        } else if (*p == '+') {
            if (cur_d >= 1 && deg_acc) deg_acc[cur_d] = 1;
            else if (cur_l >= 0 && let_acc) let_acc[cur_l] = 1;
        } else if (*p == '-') {
            if (cur_d >= 1 && deg_acc) deg_acc[cur_d] = -1;
            else if (cur_l >= 0 && let_acc) let_acc[cur_l] = -1;
        } else if (*p == '~') {
            if (cur_d >= 1 && deg_acc) deg_acc[cur_d] = 0;
            else if (cur_l >= 0 && let_acc) let_acc[cur_l] = 0;
        }
    }
}

void parse_tuning(const char *tok, GroupState *g) {
    /* &gt: {a=E2,b=A2,c=D3,d=G3,e=B3,f=E4} */
    const char *p = strchr(tok, '{');
    if (!p) return;
    p++;
    for (int i = 0; i < 6; i++) {
        while (*p && (*p == ' ' || *p == ',')) p++;
        if (!*p || *p == '}') break;
        int si = i;
        if (*p >= 'a' && *p <= 'f' && p[1] == '=') { si = *p - 'a'; p += 2; }
        else { if (*p >= 'a' && *p <= 'f') p++; while (*p == '=') p++; }
        if (!*p || *p == '}') break;
        int alter = 0, oct = 0;
        while (*p == '#' || *p == 'b') { if (*p == '#') alter++; else alter--; p++; }
        char step = *p ? *p++ : 'E';
        while (*p == '#' || *p == 'b') { if (*p == '#') alter++; else alter--; p++; }
        if (isdigit((unsigned char)*p)) { oct = atoi(p); while (isdigit((unsigned char)*p)) p++; }
        g->tuning[si][0] = (char)toupper((unsigned char)step);
        g->tuning[si][1] = (char)('0' + (oct > 9 ? 9 : (oct < 0 ? 0 : oct)));
        g->tuning[si][2] = (char)('0' + (alter + 2));
        g->tuning[si][3] = '\0';
    }
    g->tuning_valid = 1;
}

/* ---------------------------------------------------------------- 吉他把位表 */

/* 内建常用开放/横按和弦把位(1=低弦;x=不弹;0-9/A-F=0..15品);
 * 未命中时按 E/A 型横按自动移调覆盖全部 12 根音×常用品质 */
static const char *kDefaultVoicings[][2] = {
    {"C",     "x32010"}, {"Cm",    "x35543"}, {"C7",    "x32310"}, {"Cm7",   "x35343"},
    {"Cmaj7", "x32000"}, {"Cdim",  "x3454x"}, {"Cdim7", "x3424x"}, {"Cm7b5", "x3434x"},
    {"Caug",  "x32110"}, {"Csus2", "x30013"}, {"Csus4", "x33011"}, {"C6",    "x32210"},
    {"C9",    "x32333"}, {"C5",    "x355xx"}, {"CmM7",  "x35443"},
    {"D",     "xx0232"}, {"Dm",    "xx0231"}, {"D7",    "xx0212"}, {"Dm7",   "xx0211"},
    {"Dmaj7", "xx0222"}, {"Ddim",  "xx0131"}, {"Ddim7", "xx0101"}, {"Dm7b5", "xx0111"},
    {"Daug",  "xx0332"}, {"Dsus2", "xx0230"}, {"Dsus4", "xx0233"}, {"D6",    "xx0202"},
    {"D5",    "xx023x"}, {"DmM7",  "xx0221"},
    {"E",     "022100"}, {"Em",    "022000"}, {"E7",    "020100"}, {"Em7",   "020000"},
    {"Emaj7", "021100"}, {"Edim",  "0120xx"}, {"Edim7", "012020"}, {"Em7b5", "012030"},
    {"Eaug",  "032110"}, {"Esus4", "022200"}, {"E6",    "022120"}, {"E5",    "022xxx"},
    {"EmM7",  "021000"},
    {"F",     "133211"}, {"Fm",    "133111"}, {"F7",    "131211"}, {"Fm7",   "131111"},
    {"Fmaj7", "xx3210"}, {"Fdim",  "xx3464"}, {"Faug",  "xx3221"}, {"Fsus4", "133311"},
    {"F5",    "133xxx"},
    {"G",     "320003"}, {"Gm",    "355333"}, {"G7",    "320001"}, {"Gm7",   "353333"},
    {"Gmaj7", "320002"}, {"Gdim",  "3453xx"}, {"Gaug",  "321003"}, {"Gsus4", "330013"},
    {"G6",    "320000"}, {"G5",    "355xxx"},
    {"A",     "x02220"}, {"Am",    "x02210"}, {"A7",    "x02020"}, {"Am7",   "x02010"},
    {"Amaj7", "x02120"}, {"Adim",  "x0121x"}, {"Adim7", "x01212"}, {"Am7b5", "x0101x"},
    {"Aaug",  "x03221"}, {"Asus2", "x02200"}, {"Asus4", "x02230"}, {"A6",    "x02222"},
    {"A5",    "x022xx"}, {"AmM7",  "x02110"},
    {"B",     "x24442"}, {"Bm",    "x24432"}, {"B7",    "x21202"}, {"Bm7",   "x24232"},
    {"Bmaj7", "x24342"}, {"Bdim",  "x2343x"}, {"Bdim7", "x2313x"}, {"Bm7b5", "x2323x"},
    {"Baug",  "x21003"}, {"B5",    "x244xx"},
    {"Bb",    "x13331"}, {"Bbm",   "x13321"}, {"Bb7",   "x13131"}, {"Bbm7",  "x13121"},
    {"Bbmaj7","x13231"}, {"Eb",    "xx5343"}, {"Ebm",   "xx4342"}, {"Ab",    "466544"},
    {"F#",    "244322"}, {"F#m",   "244222"}, {"F#7",   "242322"}, {"F#m7",  "242222"},
    {"C#m",   "x46654"}, {"G#m",   "466444"},
    {NULL, NULL}
};

static int fret_char_val(char ch) {
    if (ch >= '0' && ch <= '9') return ch - '0';
    if (ch >= 'A' && ch <= 'F') return 10 + (ch - 'A');
    return -1; /* 'x' / 'X' = 闷弦/不弹 */
}

static char val_to_fret_char(int v) {
    if (v < 0) return 'x';
    if (v <= 9) return (char)('0' + v);
    if (v <= 15) return (char)('A' + (v - 10));
    return (char)('0' + (v % 12));
}

void add_voicing_at(GroupState *gs, const char *name, const char *frets, int col) {
    if (!gs || !name || !frets || gs->nvoic >= 128) return;
    /* 同名同列覆盖;不同列保留历史以便按拍位推翻(rule.md §2.5) */
    for (int i = gs->nvoic - 1; i >= 0; i--) {
        if (!strcmp(gs->voic_name[i], name) && gs->voic_col[i] == col) {
            strncpy(gs->voic_fret[i], frets, 11);
            gs->voic_fret[i][11] = '\0';
            return;
        }
    }
    strncpy(gs->voic_name[gs->nvoic], name, 15);
    gs->voic_name[gs->nvoic][15] = '\0';
    strncpy(gs->voic_fret[gs->nvoic], frets, 11);
    gs->voic_fret[gs->nvoic][11] = '\0';
    gs->voic_col[gs->nvoic] = col;
    gs->nvoic++;
}

void add_voicing(GroupState *gs, const char *name, const char *frets) {
    add_voicing_at(gs, name, frets, 0);
}

/* 构造和弦查询名:根音大写 + #/b + 完整品质(修正原 else if 吞掉 Am7/Dm7/Em7 与丢弃升降号) */
static void chord_voicing_name(const Chord *c, char *out, int sz, int prefix_acc) {
    int n = 0;
    if (prefix_acc && c->root_alter != 0 && n < sz - 1)
        out[n++] = (c->root_alter > 0) ? '#' : 'b';
    if (n < sz - 1) out[n++] = (char)toupper((unsigned char)(c->root ? c->root : 'C'));
    if (!prefix_acc && c->root_alter != 0 && n < sz - 1)
        out[n++] = (c->root_alter > 0) ? '#' : 'b';
    const char *suf = "";
    if (c->is_power) suf = "5";
    else if (c->is_dim && c->has_seventh && c->is_full_dim7) suf = "dim7";
    else if (c->is_dim && c->has_seventh) suf = "m7b5";
    else if (c->is_dim) suf = "dim";
    else if (c->is_aug) suf = "aug";
    else if (c->is_sus2) suf = "sus2";
    else if (c->is_sus4) suf = "sus4";
    else if (c->is_minor && c->is_maj7) suf = "mM7";
    else if (c->is_minor && c->has_seventh) suf = "m7";
    else if (c->is_minor) suf = "m";
    else if (c->is_maj7) suf = "maj7";
    else if (c->has_ninth) suf = "9";
    else if (c->has_seventh) suf = "7";
    else if (c->has_sixth) suf = "6";
    for (int i = 0; suf[i] && n < sz - 1; i++) out[n++] = suf[i];
    out[n] = '\0';
}

/* 动态 E 型横按移调兜底:为任意 12 根音×品质生成合法 6 弦把位 */
static void build_barre_voicing(const Chord *c, char out[16]) {
    int ri = step_to_index(c->root ? c->root : 'C');
    int pc = (kStepSemis[ri] + c->root_alter + 120) % 12;
    int fret = (pc - 4 + 12) % 12; /* 相对低音 E 弦(4) */
    static const int kEMaj[6]  = {0,2,2,1,0,0};
    static const int kEMin[6]  = {0,2,2,0,0,0};
    static const int kE5[6]    = {0,2,2,-1,-1,-1};
    static const int kE7[6]    = {0,2,0,1,0,0};
    static const int kEM7[6]   = {0,2,0,0,0,0};
    static const int kEMaj7[6] = {0,2,1,1,0,0};
    static const int kEmM7[6]  = {0,2,1,0,0,0};
    static const int kEDim[6]  = {0,1,2,0,-1,-1};
    static const int kEAug[6]  = {0,3,2,1,1,0};
    static const int kESus4[6] = {0,2,2,2,0,0};
    static const int kASus2[6] = {-1,0,2,2,0,0};
    static const int kADim7[6] = {-1,0,1,2,1,2};
    static const int kAHalf[6] = {-1,0,1,0,1,-1};
    const int *sh = kEMaj;
    if (c->is_power) sh = kE5;
    else if (c->is_sus2) {
        fret = (pc - 9 + 12) % 12; /* 相对 A 弦(9) */
        sh = kASus2;
    } else if (c->is_dim && c->has_seventh && c->is_full_dim7) {
        fret = (pc - 9 + 12) % 12; /* A 型全减七: x 0 1 2 1 2 */
        sh = kADim7;
    } else if (c->is_dim && c->has_seventh) {
        fret = (pc - 9 + 12) % 12; /* A 型半减七: x 0 1 0 1 x */
        sh = kAHalf;
    } else if (c->is_dim) sh = kEDim;
    else if (c->is_aug) sh = kEAug;
    else if (c->is_sus4) sh = kESus4;
    else if (c->is_minor && c->is_maj7) sh = kEmM7;
    else if (c->is_minor && c->has_seventh) sh = kEM7;
    else if (c->is_minor) sh = kEMin;
    else if (c->is_maj7) sh = kEMaj7;
    else if (c->has_seventh) sh = kE7;
    for (int i = 0; i < 6; i++)
        out[i] = (sh[i] < 0) ? 'x' : val_to_fret_char(fret + sh[i]);
    out[6] = '\0';
}

const char *voicing_lookup_at(const GroupState *gs, const Chord *c, int col, char dyn_buf[16]) {
    if (!gs || !c || c->is_none) return NULL;
    char n_post[16], n_pre[16], n_raw[24];
    chord_voicing_name(c, n_post, sizeof(n_post), 0);
    chord_voicing_name(c, n_pre, sizeof(n_pre), 1);
    snprintf(n_raw, sizeof(n_raw), "%s%c%s",
             c->root_alter > 0 ? "#" : (c->root_alter < 0 ? "b" : ""),
             (char)toupper((unsigned char)(c->root ? c->root : 'C')),
             c->quality);
    /* 1) 用户自定义把位(④类/{D/200232}):取 <= col 中最后生效的一条 */
    int best = -1, best_col = -1;
    for (int i = 0; i < gs->nvoic; i++) {
        if (gs->voic_col[i] > col) continue;
        if (!strcmp(gs->voic_name[i], n_post) || !strcmp(gs->voic_name[i], n_pre) ||
            !strcmp(gs->voic_name[i], n_raw)) {
            if (gs->voic_col[i] >= best_col) { best = i; best_col = gs->voic_col[i]; }
        }
    }
    if (best >= 0) return gs->voic_fret[best];
    /* 2) 内建常用把位库 */
    for (int i = 0; kDefaultVoicings[i][0]; i++)
        if (!strcmp(kDefaultVoicings[i][0], n_post)) return kDefaultVoicings[i][1];
    /* 3) 全 12 调横按动态把位兜底 */
    if (dyn_buf) {
        build_barre_voicing(c, dyn_buf);
        return dyn_buf;
    }
    return NULL;
}

const char *voicing_lookup(const GroupState *gs, const Chord *c) {
    static char s_dyn[16];
    return voicing_lookup_at(gs, c, 0x7fffffff, s_dyn);
}

/* ---------------------------------------------------------------- 标记定义 */

int is_mark_letter(char c) {
    /* 标记名:字母,且不含 A~G */
    if (!isalpha((unsigned char)c)) return 0;
    char u = (char)toupper((unsigned char)c);
    if (u >= 'A' && u <= 'G') return 0;
    return 1;
}

void add_mark_def(GroupState *gs, const MarkDef *d) {
    if ((g_verbose || g_collect_diag) && d && d->name[0]) {
        for (int i = 0; i < gs->ndefs; i++) {
            if (!strcmp(gs->defs[i].name, d->name) &&
                (gs->defs[i].param != 0) == (d->param != 0) &&
                !strcmp(gs->defs[i].scope_id, d->scope_id)) {
                if (g_verbose)
                    fprintf(stderr, "警告:特殊表记 %s 重复定义(后定义覆盖先定义)\n", d->name);
                if (g_collect_diag) {
                    char mbuf[160];
                    snprintf(mbuf, sizeof(mbuf), "特殊表记 %s 重复定义(后定义覆盖先定义)", d->name);
                    tymp_diag_push(1, g_diag_line, -1, "DUP_MARK", mbuf);
                }
                break;
            }
        }
        if (d->content && strlen(d->name) > strlen(d->content)) {
            if (g_verbose)
                fprintf(stderr, "警告:特殊表记 %s 名称长度(%u)大于定义内容长度(%u)\n",
                        d->name, (unsigned)strlen(d->name), (unsigned)strlen(d->content));
            if (g_collect_diag) {
                char mbuf[160];
                snprintf(mbuf, sizeof(mbuf), "特殊表记 %s 名称长度(%u)大于定义内容长度(%u)",
                         d->name, (unsigned)strlen(d->name), (unsigned)strlen(d->content));
                tymp_diag_push(1, g_diag_line, -1, "LONG_MARK_NAME", mbuf);
            }
        }
    }
    if (gs->ndefs >= gs->defcap) {
        gs->defcap = gs->defcap ? gs->defcap * 2 : 16;
        gs->defs = (MarkDef *)realloc(gs->defs, gs->defcap * sizeof(MarkDef));
    }
    MarkDef cp = *d;
    if (cp.def_line <= 0) cp.def_line = g_diag_line;
    gs->defs[gs->ndefs++] = cp;
}

/* 查找标记定义(支持乐器级作用域 → 全局回退)。
 * 同名可同时存在「非参数化」与「参数化」两份定义,按调用形态择一。 */
int find_mark_def_scoped(const GroupState *gs, const char *name, int namelen,
                         int want_param, const char *scope_id) {
    if (namelen <= 0) return -1;
    int wp = want_param ? 1 : 0;
    if (scope_id && scope_id[0]) {
        int fb = -1;
        for (int i = gs->ndefs - 1; i >= 0; i--) {
            if (strcmp(gs->defs[i].scope_id, scope_id)) continue;
            if ((int)strlen(gs->defs[i].name) != namelen ||
                strncmp(gs->defs[i].name, name, namelen)) continue;
            if ((gs->defs[i].param != 0) == wp) return i;
            if (fb < 0) fb = i;
        }
        if (fb >= 0) return fb;
    }
    int fallback = -1;
    for (int i = gs->ndefs - 1; i >= 0; i--) {   /* 全局作用域,后定义优先 */
        if (gs->defs[i].scope_id[0] != '\0') continue;
        if ((int)strlen(gs->defs[i].name) != namelen ||
            strncmp(gs->defs[i].name, name, namelen)) continue;
        if ((gs->defs[i].param != 0) == wp) return i;
        if (fallback < 0) fallback = i;
    }
    return fallback;
}

int find_mark_def(const GroupState *gs, const char *name, int namelen, int want_param) {
    return find_mark_def_scoped(gs, name, namelen, want_param, NULL);
}

/* 统计 _ 分隔的单位数 */
static int count_units(const char *content, char sep) {
    int n = 1;
    for (const char *p = content; *p; p++) if (*p == sep) n++;
    return n;
}

/* 解析一个标记定义;成功返回 1,end_col 给出结束列 */
int parse_mark_def(const char *s, int *end_col, MarkDef *out) {
    int i = 0;
    memset(out, 0, sizeof(*out));

    /* 名:1~4 字符(不含 A~G;首尾不得为数字,中间允许数字) */
    int nl = 0;
    if (!is_mark_letter(s[i])) return 0;
    while (nl < 4 && (is_mark_letter(s[i]) || isdigit((unsigned char)s[i]))) {
        out->name[nl++] = s[i++];
    }
    while (nl > 0 && isdigit((unsigned char)out->name[nl - 1])) { nl--; i--; }
    if (nl == 0) return 0;
    out->name[nl] = '\0';

    /* 可选参数 (X) */
    if (s[i] == '(') {
        int j = i + 1;
        if (isalpha((unsigned char)s[j]) && s[j + 1] == ')') {
            out->param = s[j];
            i = j + 2;
        }
    }

    int is_fw_tilde = ((unsigned char)s[i] == 0xEF &&
                       (unsigned char)s[i + 1] == 0xBD &&
                       (unsigned char)s[i + 2] == 0x9E);
    if (s[i] == '~' || is_fw_tilde) {       /* ① 瞬时:保留 {...} 使其展开为单刻柱式和弦 */
        out->kind = 1; i += is_fw_tilde ? 3 : 1;
        if (s[i] != '{') return 0;
        int j = i + 1;
        while (s[j] && s[j] != '}') j++;
        int closed = (s[j] == '}');
        int body_len = j - i - 1;
        out->content = (char *)malloc((size_t)body_len + 3);
        out->content[0] = '{';
        memcpy(out->content + 1, s + i + 1, (size_t)body_len);
        out->content[body_len + 1] = '}';
        out->content[body_len + 2] = '\0';
        i = closed ? j + 1 : j;
    } else if (s[i] == '&') {               /* ② ③ ⑤ ⑥ */
        i++;
        if (s[i] == 'r') { out->chord_relative = 1; i++; }
        else if (s[i] == 'g') { out->voicing_g = 1; i++; }
        if (s[i] == '"') {
            int j = i + 1;
            while (s[j] && s[j] != '"') j++;
            int closed = s[j] == '"';
            if (!closed) {
                if (g_verbose)
                    fprintf(stderr, "警告:标记 %s 定义引号未闭合,按空白截断\n", out->name);
                j = i + 1;
                while (s[j] && s[j] != ' ') j++;
            }
            out->content = (char *)malloc(j - i);
            memcpy(out->content, s + i + 1, j - i - 1);
            out->content[j - i - 1] = '\0';
            i = closed ? j + 1 : j;
        } else if (s[i] == '{' || s[i] == '[' || isdigit((unsigned char)s[i]) || s[i] == '_') {
            int j = i;
            while (s[j] && s[j] != ' ' && s[j] != '\t' && !(s[j] == '@' && s[j + 1] == '[')) j++;
            out->content = (char *)malloc(j - i + 1);
            memcpy(out->content, s + i, j - i);
            out->content[j - i] = '\0';
            i = j;
        } else {
            free(out->content); out->content = NULL; return 0;
        }
        out->kind = out->voicing_g ? 6 : (out->chord_relative ? 5 : 2);
        /* 可选定义尾变音后缀 @[6-7-3-] (rule.md §3.4) */
        if (s[i] == '@' && s[i + 1] == '[') {
            GroupState tg; memset(&tg, 0, sizeof(tg));
            parse_fixed_acc(s + i, &tg);
            out->has_fixed_acc = 1;
            for (int f2 = 0; f2 < 8; f2++) out->fixed_alter[f2] = tg.fixed_alter[f2];
            while (s[i] && s[i] != ']') i++;
            if (s[i] == ']') i++;
        }
    } else {
        return 0;
    }

    out->n_units = count_units(out->content, '_');
    if (end_col) *end_col = i;
    return 1;
}

/* ---------------------------------------------------------------- 和弦 */

/* 解析独立音名 token([#|b]?[A-G][#|b]?); 成功返回消耗字节数(>0), 失败返回 0 */
static int parse_pitch_class_prefix(const char *s, char *out_step, int *out_alter) {
    if (!s || !*s) return 0;
    const char *p = s;
    int pre_al = 0;
    if (*p == '#') { pre_al = 1; p++; }
    else if (*p == 'b') { pre_al = -1; p++; }
    if (!(*p >= 'A' && *p <= 'G')) return 0;
    char st = *p++;
    int al = pre_al;
    if (pre_al == 0 && (*p == '#' || *p == 'b')) {
        al = (*p == '#') ? 1 : -1;
        p++;
    }
    if (out_step) *out_step = st;
    if (out_alter) *out_alter = al;
    return (int)(p - s);
}

/* 拆分和弦品质与可选的 /Bass 斜杠低音或 _转位数字:
 * 注意正确保留 6/9 与 m6/9 内部的 '/' 不被误判为斜杠低音! */
static int split_chord_suffix(const char *s, char qual_out[24],
                              int *has_slash, char *slash_step, int *slash_alter,
                              int *bass_n, int bass_digits[8]) {
    if (has_slash) *has_slash = 0;
    if (slash_step) *slash_step = 0;
    if (slash_alter) *slash_alter = 0;
    if (bass_n) *bass_n = 0;
    int qi = 0;
    const char *p = s;
    while (*p && *p != '_' && qi < 23) {
        if (*p == '/') {
            /* 6/9 或 m6/9: '/' 属于品质本身 */
            if (qi > 0 && qual_out[qi - 1] == '6' && p[1] == '9' &&
                (p[2] == '\0' || p[2] == '/' || p[2] == '_')) {
                qual_out[qi++] = *p++;
                continue;
            }
            break;
        }
        qual_out[qi++] = *p++;
    }
    qual_out[qi] = '\0';
    if (*p == '/') {
        p++;
        char bs = 0; int ba = 0;
        int used = parse_pitch_class_prefix(p, &bs, &ba);
        if (used <= 0 || p[used] != '\0') return 0;
        if (has_slash) *has_slash = 1;
        if (slash_step) *slash_step = bs;
        if (slash_alter) *slash_alter = ba;
        return 1;
    }
    if (*p == '_') {
        p++;
        if (!isdigit((unsigned char)*p)) return 0;
        int bn = 0;
        while (*p && isdigit((unsigned char)*p)) {
            if (bass_digits && bn < 8) bass_digits[bn] = *p - '0';
            bn++;
            p++;
        }
        if (*p != '\0') return 0;
        if (bass_n) *bass_n = bn < 8 ? bn : 8;
        return 1;
    }
    return (*p == '\0') ? 1 : 0;
}

/* 权威和弦品质表解析(覆盖三和弦、强力、挂留、加音、六/六九、全系列七和弦、九/十一/十三、变化属和弦):
 * 兼容历史规范: maj=增三, min=减三, min7=半减七; v1.3 升级 dim7/o7/°7=全减七(0,3,6,9)。
 * 返回 1=合法品质, 0=未识别品质。 */
static int chord_apply_quality(const char *q, Chord *out) {
    if (!q) return 0;
    /* --- 1. 三和弦 / 强力 --- */
    if (q[0] == '\0' || !strcmp(q, "M") || !strcmp(q, "maj3")) {
        return 1;
    }
    if (!strcmp(q, "m")) {
        if (out) out->is_minor = 1;
        return 1;
    }
    if (!strcmp(q, "-64")) {
        if (out) { out->is_minor = 1; out->bass[0] = 4; out->bass[1] = 6; out->bass_n = 2; }
        return 1;
    }
    if (!strcmp(q, "dim") || !strcmp(q, "min") || !strcmp(q, "o") || !strcmp(q, "\xC2\xB0")) {
        if (out) { out->is_dim = 1; out->fifth_alter = -1; }
        return 1;
    }
    if (!strcmp(q, "aug") || !strcmp(q, "maj") || !strcmp(q, "+")) {
        if (out) { out->is_aug = 1; out->fifth_alter = 1; }
        return 1;
    }
    if (!strcmp(q, "5") || !strcmp(q, "omit3")) {
        if (out) out->is_power = 1;
        return 1;
    }
    if (!strcmp(q, "b5") || !strcmp(q, "(b5)")) {
        if (out) out->fifth_alter = -1;
        return 1;
    }

    /* --- 2. 挂留 / 加音 --- */
    if (!strcmp(q, "sus2")) {
        if (out) out->is_sus2 = 1;
        return 1;
    }
    if (!strcmp(q, "sus4") || !strcmp(q, "sus")) {
        if (out) out->is_sus4 = 1;
        return 1;
    }
    if (!strcmp(q, "sus2sus4") || !strcmp(q, "sus4sus2")) {
        if (out) { out->is_sus4 = 1; out->has_add2 = 1; }
        return 1;
    }
    if (!strcmp(q, "add2")) {
        if (out) out->has_add2 = 1;
        return 1;
    }
    if (!strcmp(q, "madd2")) {
        if (out) { out->is_minor = 1; out->has_add2 = 1; }
        return 1;
    }
    if (!strcmp(q, "add4")) {
        if (out) out->has_add4 = 1;
        return 1;
    }
    if (!strcmp(q, "madd4")) {
        if (out) { out->is_minor = 1; out->has_add4 = 1; }
        return 1;
    }
    if (!strcmp(q, "add9")) {
        if (out) out->is_add9 = 1;
        return 1;
    }
    if (!strcmp(q, "madd9")) {
        if (out) { out->is_minor = 1; out->is_add9 = 1; }
        return 1;
    }
    if (!strcmp(q, "add11")) {
        if (out) out->has_add11 = 1;
        return 1;
    }
    if (!strcmp(q, "madd11")) {
        if (out) { out->is_minor = 1; out->has_add11 = 1; }
        return 1;
    }
    if (!strcmp(q, "add#11")) {
        if (out) { out->has_add11 = 1; out->add11_alter = 1; }
        return 1;
    }

    /* --- 3. 六和弦 / 六九 --- */
    if (!strcmp(q, "6")) {
        if (out) out->has_sixth = 1;
        return 1;
    }
    if (!strcmp(q, "m6")) {
        if (out) { out->is_minor = 1; out->has_sixth = 1; }
        return 1;
    }
    if (!strcmp(q, "6/9") || !strcmp(q, "69")) {
        if (out) { out->has_sixth = 1; out->is_add9 = 1; }
        return 1;
    }
    if (!strcmp(q, "m6/9") || !strcmp(q, "m69")) {
        if (out) { out->is_minor = 1; out->has_sixth = 1; out->is_add9 = 1; }
        return 1;
    }

    /* --- 4. 七和弦全系 --- */
    if (!strcmp(q, "7")) {
        if (out) out->has_seventh = 1;
        return 1;
    }
    if (!strcmp(q, "maj7") || !strcmp(q, "M7") || !strcmp(q, "\xCE\x94") || !strcmp(q, "\xCE\x94""7")) {
        if (out) { out->has_seventh = 1; out->is_maj7 = 1; }
        return 1;
    }
    if (!strcmp(q, "m7")) {
        if (out) { out->is_minor = 1; out->has_seventh = 1; }
        return 1;
    }
    if (!strcmp(q, "mM7") || !strcmp(q, "mmaj7") || !strcmp(q, "m(maj7)") || !strcmp(q, "m\xCE\x94""7")) {
        if (out) { out->is_minor = 1; out->has_seventh = 1; out->is_maj7 = 1; }
        return 1;
    }
    if (!strcmp(q, "dim7") || !strcmp(q, "o7") || !strcmp(q, "\xC2\xB0""7")) {
        if (out) { out->is_dim = 1; out->has_seventh = 1; out->is_full_dim7 = 1; out->fifth_alter = -1; }
        return 1;
    }
    if (!strcmp(q, "m7b5") || !strcmp(q, "min7") || !strcmp(q, "m7(b5)") ||
        !strcmp(q, "\xC3\xB8") || !strcmp(q, "\xC3\xB8""7")) {
        if (out) { out->is_dim = 1; out->has_seventh = 1; out->fifth_alter = -1; }
        return 1;
    }
    if (!strcmp(q, "dimmaj7") || !strcmp(q, "dimM7")) {
        if (out) { out->is_dim = 1; out->has_seventh = 1; out->is_maj7 = 1; out->fifth_alter = -1; }
        return 1;
    }
    if (!strcmp(q, "aug7") || !strcmp(q, "7#5") || !strcmp(q, "+7") || !strcmp(q, "7+")) {
        if (out) { out->is_aug = 1; out->has_seventh = 1; out->fifth_alter = 1; }
        return 1;
    }
    if (!strcmp(q, "augmaj7") || !strcmp(q, "maj7#5") || !strcmp(q, "M7#5") ||
        !strcmp(q, "+maj7") || !strcmp(q, "maj7+")) {
        if (out) { out->is_aug = 1; out->has_seventh = 1; out->is_maj7 = 1; out->fifth_alter = 1; }
        return 1;
    }
    if (!strcmp(q, "7sus4") || !strcmp(q, "7sus")) {
        if (out) { out->is_sus4 = 1; out->has_seventh = 1; }
        return 1;
    }
    if (!strcmp(q, "7sus2")) {
        if (out) { out->is_sus2 = 1; out->has_seventh = 1; }
        return 1;
    }
    if (!strcmp(q, "7b5")) {
        if (out) { out->has_seventh = 1; out->fifth_alter = -1; }
        return 1;
    }
    if (!strcmp(q, "maj7b5") || !strcmp(q, "M7b5")) {
        if (out) { out->has_seventh = 1; out->is_maj7 = 1; out->fifth_alter = -1; }
        return 1;
    }

    /* --- 5. 九 / 十一 / 十三延伸 --- */
    if (!strcmp(q, "9")) {
        if (out) { out->has_seventh = 1; out->has_ninth = 1; }
        return 1;
    }
    if (!strcmp(q, "maj9") || !strcmp(q, "M9") || !strcmp(q, "\xCE\x94""9")) {
        if (out) { out->has_seventh = 1; out->is_maj7 = 1; out->has_ninth = 1; }
        return 1;
    }
    if (!strcmp(q, "m9")) {
        if (out) { out->is_minor = 1; out->has_seventh = 1; out->has_ninth = 1; }
        return 1;
    }
    if (!strcmp(q, "mM9") || !strcmp(q, "mmaj9")) {
        if (out) { out->is_minor = 1; out->has_seventh = 1; out->is_maj7 = 1; out->has_ninth = 1; }
        return 1;
    }
    if (!strcmp(q, "9sus4") || !strcmp(q, "9sus")) {
        if (out) { out->is_sus4 = 1; out->has_seventh = 1; out->has_ninth = 1; }
        return 1;
    }
    if (!strcmp(q, "9#5") || !strcmp(q, "aug9")) {
        if (out) { out->is_aug = 1; out->has_seventh = 1; out->has_ninth = 1; out->fifth_alter = 1; }
        return 1;
    }
    if (!strcmp(q, "9b5")) {
        if (out) { out->has_seventh = 1; out->has_ninth = 1; out->fifth_alter = -1; }
        return 1;
    }
    if (!strcmp(q, "9#11")) {
        if (out) { out->has_seventh = 1; out->has_ninth = 1; out->has_eleventh = 1; out->eleventh_alter = 1; }
        return 1;
    }
    if (!strcmp(q, "maj7#11") || !strcmp(q, "M7#11")) {
        if (out) { out->has_seventh = 1; out->is_maj7 = 1; out->has_eleventh = 1; out->eleventh_alter = 1; }
        return 1;
    }
    if (!strcmp(q, "maj9#11") || !strcmp(q, "M9#11")) {
        if (out) { out->has_seventh = 1; out->is_maj7 = 1; out->has_ninth = 1; out->has_eleventh = 1; out->eleventh_alter = 1; }
        return 1;
    }
    if (!strcmp(q, "11")) {
        if (out) { out->has_seventh = 1; out->has_ninth = 1; out->has_eleventh = 1; }
        return 1;
    }
    if (!strcmp(q, "maj11") || !strcmp(q, "M11")) {
        if (out) { out->has_seventh = 1; out->is_maj7 = 1; out->has_ninth = 1; out->has_eleventh = 1; }
        return 1;
    }
    if (!strcmp(q, "m11")) {
        if (out) { out->is_minor = 1; out->has_seventh = 1; out->has_ninth = 1; out->has_eleventh = 1; }
        return 1;
    }
    if (!strcmp(q, "m11b5")) {
        if (out) { out->is_minor = 1; out->is_dim = 1; out->has_seventh = 1; out->has_ninth = 1; out->has_eleventh = 1; out->fifth_alter = -1; }
        return 1;
    }
    if (!strcmp(q, "7#11")) {
        if (out) { out->has_seventh = 1; out->has_eleventh = 1; out->eleventh_alter = 1; }
        return 1;
    }
    if (!strcmp(q, "13")) {
        if (out) { out->has_seventh = 1; out->has_ninth = 1; out->has_thirteenth = 1; }
        return 1;
    }
    if (!strcmp(q, "maj13") || !strcmp(q, "M13")) {
        if (out) { out->has_seventh = 1; out->is_maj7 = 1; out->has_ninth = 1; out->has_thirteenth = 1; }
        return 1;
    }
    if (!strcmp(q, "m13")) {
        if (out) { out->is_minor = 1; out->has_seventh = 1; out->has_ninth = 1; out->has_thirteenth = 1; }
        return 1;
    }
    if (!strcmp(q, "13sus4") || !strcmp(q, "13sus")) {
        if (out) { out->is_sus4 = 1; out->has_seventh = 1; out->has_ninth = 1; out->has_thirteenth = 1; }
        return 1;
    }
    if (!strcmp(q, "13#11")) {
        if (out) { out->has_seventh = 1; out->has_ninth = 1; out->has_eleventh = 1; out->eleventh_alter = 1; out->has_thirteenth = 1; }
        return 1;
    }
    if (!strcmp(q, "7b13") || !strcmp(q, "7(b13)")) {
        if (out) { out->has_seventh = 1; out->has_thirteenth = 1; out->thirteenth_alter = -1; }
        return 1;
    }

    /* --- 6. 变化属和弦 (Altered Dominants) --- */
    if (!strcmp(q, "7b9")) {
        if (out) { out->has_seventh = 1; out->has_ninth = 1; out->ninth_alter = -1; }
        return 1;
    }
    if (!strcmp(q, "7#9")) {
        if (out) { out->has_seventh = 1; out->has_ninth = 1; out->ninth_alter = 1; }
        return 1;
    }
    if (!strcmp(q, "7b9b5") || !strcmp(q, "7b5b9")) {
        if (out) { out->has_seventh = 1; out->fifth_alter = -1; out->has_ninth = 1; out->ninth_alter = -1; }
        return 1;
    }
    if (!strcmp(q, "7b9#5") || !strcmp(q, "7#5b9")) {
        if (out) { out->is_aug = 1; out->has_seventh = 1; out->fifth_alter = 1; out->has_ninth = 1; out->ninth_alter = -1; }
        return 1;
    }
    if (!strcmp(q, "7#9b5") || !strcmp(q, "7b5#9")) {
        if (out) { out->has_seventh = 1; out->fifth_alter = -1; out->has_ninth = 1; out->ninth_alter = 1; }
        return 1;
    }
    if (!strcmp(q, "7#9#5") || !strcmp(q, "7#5#9")) {
        if (out) { out->is_aug = 1; out->has_seventh = 1; out->fifth_alter = 1; out->has_ninth = 1; out->ninth_alter = 1; }
        return 1;
    }
    if (!strcmp(q, "7b9#11")) {
        if (out) { out->has_seventh = 1; out->has_ninth = 1; out->ninth_alter = -1; out->has_eleventh = 1; out->eleventh_alter = 1; }
        return 1;
    }
    if (!strcmp(q, "7b9b13")) {
        if (out) { out->has_seventh = 1; out->has_ninth = 1; out->ninth_alter = -1; out->has_thirteenth = 1; out->thirteenth_alter = -1; }
        return 1;
    }
    if (!strcmp(q, "7alt") || !strcmp(q, "alt")) {
        if (out) { out->has_seventh = 1; out->is_alt = 1; out->fifth_alter = -1; out->has_ninth = 1; out->ninth_alter = -1; }
        return 1;
    }
    if (!strcmp(q, "11b9")) {
        if (out) { out->has_seventh = 1; out->has_ninth = 1; out->ninth_alter = -1; out->has_eleventh = 1; }
        return 1;
    }
    if (!strcmp(q, "13b9")) {
        if (out) { out->has_seventh = 1; out->has_ninth = 1; out->ninth_alter = -1; out->has_thirteenth = 1; }
        return 1;
    }
    return 0;
}

int is_valid_chord_token(const char *s, int *is_real_chord) {
    if (is_real_chord) *is_real_chord = 0;
    if (!s || !*s) return 0;
    if (!strcmp(s, "-")) return 1;
    char rstep = 0; int ralter = 0;
    int used = parse_pitch_class_prefix(s, &rstep, &ralter);
    if (used <= 0) return 0;
    char q[24];
    int has_slash = 0, slash_al = 0, bn = 0;
    char slash_st = 0;
    if (!split_chord_suffix(s + used, q, &has_slash, &slash_st, &slash_al, &bn, NULL)) return 0;
    if (!chord_apply_quality(q, NULL)) return 0;
    if (is_real_chord) *is_real_chord = 1;
    return 1;
}

void parse_chord_token(const char *s, int col, Chord *out) {
    memset(out, 0, sizeof(*out));
    out->col = col;
    out->src_line = g_diag_line;
    if (!s) return;
    int rl = 0;
    while (s[rl] && s[rl] != ' ' && s[rl] != '\t' && rl < 47) { out->raw[rl] = s[rl]; rl++; }
    out->raw[rl] = '\0';
    if (out->raw[0] == '-') { out->is_none = 1; return; }
    char rstep = 'C'; int ralter = 0;
    int used = parse_pitch_class_prefix(out->raw, &rstep, &ralter);
    if (used <= 0) {
        /* 宽松兜底:支持小写根音或异常输入 */
        const char *p = out->raw;
        if (*p == '#') { ralter = 1; p++; }
        else if (*p == 'b') { ralter = -1; p++; }
        rstep = *p ? (char)toupper((unsigned char)*p++) : 'C';
        if (ralter == 0 && (*p == '#' || *p == 'b')) { ralter = (*p == '#') ? 1 : -1; p++; }
        used = (int)(p - out->raw);
    }
    out->root = rstep;
    out->root_alter = ralter;

    char q[24];
    int has_slash = 0, slash_al = 0, bn = 0;
    char slash_st = 0;
    int bdig[8] = {0};
    split_chord_suffix(out->raw + used, q, &has_slash, &slash_st, &slash_al, &bn, bdig);
    strncpy(out->quality, q, sizeof(out->quality) - 1);
    out->quality[sizeof(out->quality) - 1] = '\0';

    if (!chord_apply_quality(out->quality, out)) {
        /* 未知后缀保守兜底(按常见标记提取主品质) */
        if (strstr(out->quality, "maj7") || strstr(out->quality, "M7")) { out->is_maj7 = 1; out->has_seventh = 1; }
        else if (strstr(out->quality, "7")) out->has_seventh = 1;
        if (strstr(out->quality, "sus2")) out->is_sus2 = 1;
        else if (strstr(out->quality, "sus")) out->is_sus4 = 1;
        if (strstr(out->quality, "dim") || strstr(out->quality, "min")) { out->is_dim = 1; out->fifth_alter = -1; }
        if (strstr(out->quality, "aug")) { out->is_aug = 1; out->fifth_alter = 1; }
        if (out->quality[0] == 'm' && strncmp(out->quality, "maj", 3) != 0 && strncmp(out->quality, "min", 3) != 0)
            out->is_minor = 1;
    }

    if (has_slash) {
        out->has_slash_bass = 1;
        out->slash_root = slash_st;
        out->slash_alter = slash_al;
        out->bass_step = slash_st;
        out->bass_alter = slash_al;
    } else if (bn > 0) {
        out->bass_n = bn;
        for (int k = 0; k < bn; k++) out->bass[k] = bdig[k];
    }
}

const char *chord_musicxml_kind(const Chord *c) {
    if (!c || c->is_none) return "none";
    if (c->is_power) return "power";
    if (c->is_dim && c->has_seventh && c->is_full_dim7) return "diminished-seventh";
    if (c->is_dim && c->has_seventh && c->is_maj7) return "diminished";
    if (c->is_dim && c->has_seventh && c->has_eleventh) return "minor-11th";
    if (c->is_dim && c->has_seventh) return "half-diminished";
    if (c->is_dim) return "diminished";
    if (c->is_aug && c->has_seventh && !c->is_maj7 && !c->has_ninth && !c->has_eleventh && !c->has_thirteenth)
        return "augmented-seventh";
    if (c->is_aug && !c->has_seventh && !c->has_sixth && !c->has_ninth && !c->has_eleventh && !c->has_thirteenth)
        return "augmented";
    if (c->is_sus2 && !c->has_seventh && !c->has_ninth && !c->has_eleventh && !c->has_thirteenth)
        return "suspended-second";
    if (c->is_sus4 && !c->has_seventh && !c->has_ninth && !c->has_eleventh && !c->has_thirteenth)
        return "suspended-fourth";
    if (c->is_minor && c->is_maj7) return "major-minor";
    if (c->has_thirteenth && c->thirteenth_alter == 0) {
        if (c->is_maj7) return "major-13th";
        if (c->is_minor) return "minor-13th";
        return "dominant-13th";
    }
    if (c->has_eleventh && c->eleventh_alter == 0) {
        if (c->is_maj7) return "major-11th";
        if (c->is_minor) return "minor-11th";
        return "dominant-11th";
    }
    if (c->has_ninth && c->ninth_alter == 0) {
        if (c->is_maj7) return "major-ninth";
        if (c->is_minor) return "minor-ninth";
        return "dominant-ninth";
    }
    if (c->is_maj7) return "major-seventh";
    if (c->is_minor && c->has_seventh) return "minor-seventh";
    if (c->has_seventh) return "dominant";
    if (c->is_minor && c->has_sixth) return "minor-sixth";
    if (c->has_sixth) return "major-sixth";
    if (c->is_minor) return "minor";
    return "major";
}

static void write_xml_degree(FILE *fp, int val, int alt, const char *dtype) {
    fprintf(fp, "        <degree><degree-value>%d</degree-value><degree-alter>%d</degree-alter><degree-type>%s</degree-type></degree>\n",
            val, alt, dtype);
}

void chord_write_musicxml_degrees(FILE *fp, const Chord *c) {
    if (!fp || !c || c->is_none) return;
    const char *kind = chord_musicxml_kind(c);
    if (c->is_alt) {
        write_xml_degree(fp, 5, -1, "alter");
        write_xml_degree(fp, 9, -1, "add");
        write_xml_degree(fp, 9, 1, "add");
        return;
    }
    if (c->has_seventh && (c->is_sus4 || c->is_sus2)) {
        write_xml_degree(fp, c->is_sus4 ? 4 : 2, 0, "add");
        write_xml_degree(fp, 3, 0, "subtract");
    }
    int fifth_encoded = (!strcmp(kind, "diminished") || !strcmp(kind, "diminished-seventh") ||
                         !strcmp(kind, "half-diminished") || !strcmp(kind, "augmented") ||
                         !strcmp(kind, "augmented-seventh"));
    if (c->fifth_alter != 0 && !fifth_encoded) {
        write_xml_degree(fp, 5, c->fifth_alter, "alter");
    }
    if (c->is_dim && c->is_maj7 && c->has_seventh) {
        write_xml_degree(fp, 7, 0, "add");
    }
    if (c->has_add2) write_xml_degree(fp, 2, 0, "add");
    if (c->has_add4) write_xml_degree(fp, 4, 0, "add");
    if (c->is_add9) write_xml_degree(fp, 9, 0, "add");
    if (c->has_add11) write_xml_degree(fp, 11, c->add11_alter, "add");

    if (c->has_ninth && c->ninth_alter != 0) {
        int kind_has_9 = (!strcmp(kind, "dominant-11th") || !strcmp(kind, "major-11th") ||
                          !strcmp(kind, "minor-11th") || !strcmp(kind, "dominant-13th") ||
                          !strcmp(kind, "major-13th") || !strcmp(kind, "minor-13th"));
        write_xml_degree(fp, 9, c->ninth_alter, kind_has_9 ? "alter" : "add");
    } else if (c->has_ninth && c->is_minor && c->is_maj7) {
        write_xml_degree(fp, 9, 0, "add");
    }
    if (c->has_eleventh && c->eleventh_alter != 0) {
        write_xml_degree(fp, 11, c->eleventh_alter, "add");
    }
    if (c->has_thirteenth && c->thirteenth_alter != 0) {
        write_xml_degree(fp, 13, c->thirteenth_alter, "add");
    }
}

/* ---------------------------------------------------------------- 标记展开 */

/* 和弦内音的半音偏移(相对和弦根音;v1.3: dim7/o7=9全减七, m7b5/min7/ø7=10半减七) */
static int chord_tone_semitone(const Chord *c, int degree, int *is_chord_tone) {
    *is_chord_tone = 1;
    if (!c || c->is_none) { *is_chord_tone = 0; return 0; }
    switch (degree) {
        case 1: return 0;
        case 3:
            if (c->is_power) return 7;
            if (c->is_sus2) return 2;
            if (c->is_sus4) return 5;
            return (c->is_minor || c->is_dim) ? 3 : 4;
        case 5:
            if (c->fifth_alter < 0 || c->is_dim) return 6;
            if (c->fifth_alter > 0 || c->is_aug) return 8;
            return 7;
        case 7:
            if (c->has_seventh) {
                if (c->is_full_dim7) return 9;
                return c->is_maj7 ? 11 : 10;
            }
            if (c->has_sixth) return 9;
            *is_chord_tone = 0; return 0;
        case 8: return 12;
        case 9:
            if (c->has_seventh || c->has_ninth || c->is_add9) return 14 + c->ninth_alter;
            *is_chord_tone = 0; return 0;
        default: *is_chord_tone = 0; return 0;
    }
}

static int chord_root_step_index(char root) {
    for (int i = 0; i < 7; i++) if (kStepNames[i] == toupper((unsigned char)root)) return i;
    return 0;
}

static void chord_spell_offset(int ri, int root_alter, int letter_off, int semi,
                               char *st, int *alo) {
    int idx = (ri + letter_off) % 7;
    int target = kStepSemis[ri] + root_alter + semi;
    int al = target - kStepSemis[idx];
    while (al > 6) al -= 12;
    while (al < -6) al += 12;
    *st = kStepNames[idx];
    *alo = al;
}

/* 解析 bass[] 返回转位旋转量:0=原位(_3/_5/_7), 1=三音(_6/_56), 2=五音(_4/_46/_34), 3=七音(_2) */
static int chord_inversion_rot(const Chord *c) {
    if (!c || c->bass_n <= 0) return 0;
    if (c->bass_n == 1) {
        if (c->bass[0] == 6) return 1;
        if (c->bass[0] == 4) return 2;
        if (c->bass[0] == 2) return 3;
        return 0;
    }
    if (c->bass[0] == 5 && c->bass[1] == 6) return 1;
    if (c->bass[0] == 4 && c->bass[1] == 6) return 2;
    if (c->bass[0] == 3 && c->bass[1] == 4) return 2;
    return 0;
}

/* 构造按转位旋转后的和弦内音列(返回内音数 3..4):
 * 对原位 G: [G,B,D]; 对 G_6: [B,D,G]; 对 Dm_46: [A,D,F]; 对 G7_56: [B,D,F,G]。 */
int chord_build_tones(const Chord *c, const GroupState *gs, char steps[4], int alters[4]) {
    if (!c || c->is_none) {
        char r = (gs && gs->key_root) ? gs->key_root : 'C';
        steps[0] = r; alters[0] = gs ? gs->key_alter : 0;
        int ri = chord_root_step_index(r);
        chord_spell_offset(ri, alters[0], 2, 4, &steps[1], &alters[1]);
        chord_spell_offset(ri, alters[0], 4, 7, &steps[2], &alters[2]);
        return 3;
    }
    int ri = chord_root_step_index(c->root ? c->root : 'C');
    int ra = c->root_alter;
    char bs[4]; int ba[4]; int nt = 3, isct = 0;
    bs[0] = kStepNames[ri]; ba[0] = ra;
    int off3 = c->is_power ? 4 : (c->is_sus2 ? 1 : (c->is_sus4 ? 3 : 2));
    chord_spell_offset(ri, ra, off3, chord_tone_semitone(c, 3, &isct), &bs[1], &ba[1]);
    chord_spell_offset(ri, ra, 4, chord_tone_semitone(c, 5, &isct), &bs[2], &ba[2]);
    if (c->has_seventh || c->has_sixth) {
        int off7 = c->has_seventh ? 6 : 5;
        chord_spell_offset(ri, ra, off7, chord_tone_semitone(c, 7, &isct), &bs[3], &ba[3]);
        nt = 4;
    }
    if (c->has_slash_bass && c->bass_step >= 'A' && c->bass_step <= 'G') {
        int bpc = (kStepSemis[chord_root_step_index(c->bass_step)] + c->bass_alter + 120) % 12;
        int match = -1;
        for (int i = 0; i < nt; i++) {
            int pc = (kStepSemis[chord_root_step_index(bs[i])] + ba[i] + 120) % 12;
            if (pc == bpc) { match = i; break; }
        }
        if (match >= 0) {
            for (int i = 0; i < nt; i++) {
                steps[i] = bs[(match + i) % nt];
                alters[i] = ba[(match + i) % nt];
            }
            return nt;
        }
        /* 非和弦内音斜杠低音(如 F/G, Am/G): 置底于 slot 1, 其余和弦音紧随其后 */
        steps[0] = c->bass_step; alters[0] = c->bass_alter;
        steps[1] = bs[0]; alters[1] = ba[0];
        steps[2] = bs[1]; alters[2] = ba[1];
        steps[3] = bs[2]; alters[3] = ba[2];
        return 4;
    }
    int rot = chord_inversion_rot(c);
    if (rot == 3 && nt == 3 && gs) {
        /* 三和弦 _2:低音为紧邻根音下方的调内七音 */
        int rs = solm_from_step(gs, bs[0]);
        int s7 = ((rs - 2 + 7) % 7) + 1;
        degree_to_step(gs, s7, 0, &steps[0], &alters[0]);
        steps[1] = bs[0]; alters[1] = ba[0];
        steps[2] = bs[1]; alters[2] = ba[1];
        steps[3] = bs[2]; alters[3] = ba[2];
        return 4;
    }
    rot %= nt;
    for (int i = 0; i < nt; i++) {
        steps[i] = bs[(rot + i) % nt];
        alters[i] = ba[(rot + i) % nt];
    }
    return nt;
}

/* 按 rule_0_3.txt:231-235 消解和弦相对音级(1..9):
 * - 1,3,5,7(七和弦),8,9(七/九/add9) = 和弦内音(*is_ct=1)
 * - 2,4,6,7(三和弦) = 紧邻和弦 1/3/5 上方、8 下方的调内音(*is_ct=0) */
static void chord_slot_pitch(const Chord *c, const GroupState *gs, int dg,
                             char *st, int *alo, int *o8, int *is_ct) {
    char ts[4]; int ta[4];
    int nt = chord_build_tones(c, gs, ts, ta);
    *o8 = 0;
    if (is_ct) *is_ct = 1;
    if (dg == 1) { *st = ts[0]; *alo = ta[0]; return; }
    if (dg == 3) { *st = ts[1]; *alo = ta[1]; return; }
    if (dg == 5) { *st = ts[2]; *alo = ta[2]; return; }
    if (dg == 8) { *st = ts[0]; *alo = ta[0]; *o8 = 1; return; }
    if (dg == 7) {
        if (nt >= 4 && c && (c->has_seventh || c->has_sixth)) {
            *st = ts[3]; *alo = ta[3]; return;
        }
        if (is_ct) *is_ct = 0;
        int s1 = solm_from_step(gs, ts[0]);
        int s7 = ((s1 - 2 + 7) % 7) + 1;
        degree_to_step(gs, s7, 0, st, alo);
        return;
    }
    if (dg == 9) {
        if (c && (c->has_seventh || c->has_ninth || c->is_add9)) {
            int ri = chord_root_step_index(ts[0]);
            chord_spell_offset(ri, ta[0], 1, 2 + c->ninth_alter, st, alo);
            *o8 = 1;
            return;
        }
        if (is_ct) *is_ct = 0;
        int s1 = solm_from_step(gs, ts[0]);
        degree_to_step(gs, (s1 % 7) + 1, 0, st, alo);
        *o8 = 1;
        return;
    }
    /* 和弦外音 2/4/6:分别紧邻 1/3/5 上方的调内音 */
    if (is_ct) *is_ct = 0;
    int ref_i = (dg == 4) ? 1 : (dg == 6) ? 2 : 0;
    int rs = solm_from_step(gs, ts[ref_i]);
    degree_to_step(gs, (rs % 7) + 1, 0, st, alo);
}

/* 计算在 (base_step, base_oct) 上方(dir=+1)或下方(dir=-1)最近的 target_step 所在八度 */
static int nearest_oct_dir(char base_step, int base_oct, char target_step, int dir) {
    int bi = step_to_index(base_step);
    int ti = step_to_index(target_step);
    if (dir > 0) return base_oct + (ti <= bi ? 1 : 0);
    return base_oct - (ti >= bi ? 1 : 0);
}

/* 平行和声(rule_0_3 v0.3.1 #2 a 条):
 * 若 (src_step,src_alter) 为 c 的和弦内音,以该音为转位起点按和弦诸音规则取 ±|M| 度音 */
int chord_parallel_tone(const Chord *c, const GroupState *gs, const int fixed_alter[8],
                        char src_step, int src_alter, int src_oct, int M,
                        char *out_step, int *out_alter, int *out_oct) {
    if (!c || c->is_none || M == 0) return 0;
    Chord base = *c;
    base.bass_n = 0; /* 取原位内音集合以匹配音级 */
    char bs[4]; int ba[4];
    int nt = chord_build_tones(&base, gs, bs, ba);
    int src_pc = (kStepSemis[step_to_index(src_step)] + src_alter + 120) % 12;
    int hit = -1;
    for (int i = 0; i < nt; i++) {
        int pc = (kStepSemis[step_to_index(bs[i])] + ba[i] + 120) % 12;
        if (pc == src_pc) { hit = i; break; }
    }
    if (hit < 0) return 0;
    /* 旋转使 hit 成为 t[0] */
    char ts[4]; int ta[4];
    for (int i = 0; i < nt; i++) {
        ts[i] = bs[(hit + i) % nt];
        ta[i] = ba[(hit + i) % nt];
    }
    int am = M > 0 ? M : -M;
    int oct_extra = (am - 1) / 7;
    int rem = ((am - 1) % 7) + 1; /* 1..7; 例:8→oct_extra=1,rem=1 */
    if (rem == 1) {
        *out_step = ts[0]; *out_alter = ta[0];
        *out_oct = src_oct + (M > 0 ? oct_extra : -oct_extra);
        return 1;
    }
    if (M > 0) {
        char st; int al; int oct;
        if (rem == 3) {
            st = ts[1]; al = ta[1];
            oct = nearest_oct_dir(src_step, src_oct, st, +1);
        } else if (rem == 5) {
            st = ts[2]; al = ta[2];
            int o1 = nearest_oct_dir(src_step, src_oct, ts[1], +1);
            oct = nearest_oct_dir(ts[1], o1, st, +1);
        } else if (rem == 7 && nt >= 4) {
            st = ts[3]; al = ta[3];
            int o1 = nearest_oct_dir(src_step, src_oct, ts[1], +1);
            int o2 = nearest_oct_dir(ts[1], o1, ts[2], +1);
            oct = nearest_oct_dir(ts[2], o2, st, +1);
        } else if (rem == 7) {
            int s1 = solm_from_step(gs, ts[0]);
            int s7 = ((s1 - 2 + 7) % 7) + 1;
            int fa = fixed_alter ? fixed_alter[s7] : 0;
            degree_to_step(gs, s7, fa, &st, &al);
            oct = nearest_oct_dir(ts[0], src_oct + 1, st, -1);
        } else {
            /* 2/4/6:紧邻 t[0]/t[1]/t[2] 上方的调内音 */
            int ref_i = (rem == 4) ? 1 : (rem == 6) ? 2 : 0;
            int ref_o = src_oct;
            for (int r = 1; r <= ref_i; r++)
                ref_o = nearest_oct_dir(ts[r - 1], ref_o, ts[r], +1);
            int rs = solm_from_step(gs, ts[ref_i]);
            int ns = (rs % 7) + 1;
            int fa = fixed_alter ? fixed_alter[ns] : 0;
            degree_to_step(gs, ns, fa, &st, &al);
            oct = nearest_oct_dir(ts[ref_i], ref_o, st, +1);
        }
        *out_step = st; *out_alter = al; *out_oct = oct + oct_extra;
        return 1;
    } else {
        /* 下行:沿和弦内音列向下对应 */
        char st; int al; int oct;
        if (rem == 3) {
            st = ts[nt - 1]; al = ta[nt - 1];
            oct = nearest_oct_dir(src_step, src_oct, st, -1);
        } else if (rem == 5) {
            int o1 = nearest_oct_dir(src_step, src_oct, ts[nt - 1], -1);
            st = ts[nt - 2]; al = ta[nt - 2];
            oct = nearest_oct_dir(ts[nt - 1], o1, st, -1);
        } else if (rem == 7 && nt >= 4) {
            int o1 = nearest_oct_dir(src_step, src_oct, ts[nt - 1], -1);
            int o2 = nearest_oct_dir(ts[nt - 1], o1, ts[nt - 2], -1);
            st = ts[nt - 3]; al = ta[nt - 3];
            oct = nearest_oct_dir(ts[nt - 2], o2, st, -1);
        } else if (rem == 7) {
            int s1 = solm_from_step(gs, ts[0]);
            int s2 = (s1 % 7) + 1;
            int fa = fixed_alter ? fixed_alter[s2] : 0;
            degree_to_step(gs, s2, fa, &st, &al);
            oct = nearest_oct_dir(ts[0], src_oct - 1, st, +1);
        } else {
            /* -2/-4/-6:先检查目标度数若本身落在紧邻和弦音(如 C 下4度=G)直接取之,
             * 否则取紧邻对应下行和弦音下方的调内音 */
            int ti = (step_to_index(src_step) - (rem - 1) + 70) % 7;
            int found = -1;
            for (int r = 1; r < nt; r++)
                if (step_to_index(ts[r]) == ti) { found = r; break; }
            if (found >= 0) {
                st = ts[found]; al = ta[found];
                oct = nearest_oct_dir(src_step, src_oct, st, -1);
            } else {
                int ns = solm_from_step(gs, kStepNames[ti]);
                int fa = fixed_alter ? fixed_alter[ns] : 0;
                degree_to_step(gs, ns, fa, &st, &al);
                oct = nearest_oct_dir(src_step, src_oct, st, -1);
            }
        }
        *out_step = st; *out_alter = al; *out_oct = oct - oct_extra;
        return 1;
    }
}

/* 和弦根音位置标注消解(rule.md 附录 B-5 匡正):
 * `_3`/`_5` = 原位三和弦、`_7` = 原位七和弦(低音 = 根音);
 * `_6`/`_56` = 三音为低音;`_46`/`_34` = 五音为低音;`_2` = 七音为低音。
 * 返回 0 = 无低音标注;否则写入低音 (step, alter)。 */
int chord_bass_resolve(const Chord *c, const GroupState *gs, char *step, int *alter) {
    if (!c || c->is_none) return 0;
    if (c->has_slash_bass && c->bass_step >= 'A' && c->bass_step <= 'G') {
        *step = c->bass_step;
        *alter = c->bass_alter;
        return 1;
    }
    if (c->bass_n <= 0) return 0;
    char ts[4]; int ta[4];
    chord_build_tones(c, gs, ts, ta);
    *step = ts[0];
    *alter = ta[0];
    return 1;
}

/* 精确时值差分组 ID 生成器(跨文件唯一) */
static int g_grp_seq = 0;
int next_grp_id(void) { return ++g_grp_seq; }
void reset_grp_id(void) { g_grp_seq = 0; }

/* 标记展开写音符:带 mark_anchor 标记(物化锚点模拟用) */
void voice_push_mark(Voice *v, Note nt) {
    nt.mark_anchor = 1;
    voice_push(v, nt);
}

/* 把 (step, alter, octave) 写入声部(取消硬钳制,仅极端 0..9 保护与 -v 告警) */
void voice_push(Voice *v, Note nt) {
    if (v->n >= v->cap) {
        v->cap = v->cap ? v->cap * 2 : 64;
        v->notes = (Note *)realloc(v->notes, v->cap * sizeof(Note));
    }
    if (!nt.is_rest) {
        int sci = 7 * nt.octave + step_to_index(nt.step);
        if (g_verbose && (sci < 19 || sci > 46)) {
            fprintf(stderr, "警告:声部音符 %c%d(列%d) 超出常规音域 A2..G6\n",
                    nt.step, nt.octave, nt.col);
        }
        if (nt.octave > 9) nt.octave = 9;
        if (nt.octave < 0) nt.octave = 0;
    }
    nt.seq = v->n;              /* 稳定排序键:同列音保持推入顺序 */
    v->notes[v->n++] = nt;
}

/* UTF-8 中文小写数字 一~八 → 1..8;非中文数字返回 0 */
static int zh_num_degree(const char *s, int avail) {
    if (avail < 3) return 0;
    unsigned cp = decode_utf8((const unsigned char *)s, 3);
    switch (cp) {
        case 0x4E00: return 1; /* 一 */
        case 0x4E8C: return 2; /* 二 */
        case 0x4E09: return 3; /* 三 */
        case 0x56DB: return 4; /* 四 */
        case 0x4E94: return 5; /* 五 */
        case 0x516D: return 6; /* 六 */
        case 0x4E03: return 7; /* 七 */
        case 0x516B: return 8; /* 八 */
        default:     return 0;
    }
}

/* 辅助:根据标记级变音与调用处临时变音(x@|3-6- / x@|E-A-)修正最终音高 alter
 * call_deg_acc / call_let_acc 使用 127 表示未指定,指定时覆盖标记级固定变音(含 ~ 还原为 0) */
static void apply_mark_temp_acc(const MarkDef *d, const GroupState *gs,
                                const int *call_deg_acc, const int *call_let_acc,
                                char st, int *alter) {
    int sm = solm_from_step(gs, st);
    int d_eff = (d && d->has_fixed_acc && sm >= 1 && sm <= 7) ? d->fixed_alter[sm] : 0;
    if (call_deg_acc && sm >= 1 && sm <= 7 && call_deg_acc[sm] != 127)
        d_eff = call_deg_acc[sm];
    int li = step_to_index(st);
    if (call_let_acc && call_let_acc[li] != 127) {
        *alter = call_let_acc[li];
        return;
    }
    *alter += d_eff;
}

/* 辅助:计算吉他第 si 弦(0=低弦..5=高弦)在活动和弦下的音高;闷弦返回 0
 * 未显式写 &gt: 时自动回退标准定弦 E2-A2-D3-G3-B3-E4 */
static int guitar_string_pitch(const GroupState *gs, const Chord *chord, int col, int si,
                               char *st_out, int *al_out, int *oct_out) {
    static const char kStdTuning[6][3] = {
        {'E','2','2'}, {'A','2','2'}, {'D','3','2'},
        {'G','3','2'}, {'B','3','2'}, {'E','4','2'}
    };
    if (si < 0 || si >= 6) return 0;
    const char *t = (gs && gs->tuning_valid) ? gs->tuning[si] : kStdTuning[si];
    if (t[0] < 'A' || t[0] > 'G' || t[1] < '0' || t[1] > '9')
        t = kStdTuning[si];
    int base_si = step_to_index(t[0]);
    int base_oct = t[1] - '0';
    int base_al = t[2] - '2';
    int midi = (base_oct + 1) * 12 + kStepSemis[base_si] + base_al;
    char dyn[16];
    const char *fr = (chord && !chord->is_none) ? voicing_lookup_at(gs, chord, col, dyn) : NULL;
    if (fr && si < (int)strlen(fr)) {
        int fv = fret_char_val(fr[si]);
        if (fv < 0) return 0;  /* 'x' = 闷弦/不弹 */
        midi += fv;
    }
    int prefer_flat = (gs->fifths < 0) || (chord && chord->root_alter < 0);
    midi_to_step_oct(midi, prefer_flat, st_out, al_out, oct_out);
    return 1;
}

/* 辅助:解析括号内单音 (7/8) 条件音 或 (A-) 绝对音;返回 1 已发射 */
static int emit_paren_unit(const char *s, int len, int *pos_io,
                           const MarkDef *d, const Chord *chord, const GroupState *gs,
                           const int *call_deg_acc, const int *call_let_acc,
                           int col, int is_chord, int abs_solm, Voice *v) {
    int k = *pos_io;
    if (k >= len || s[k] != '(') return 0;
    int end = k + 1;
    while (end < len && s[end] != ')') end++;
    int next_k = (end < len) ? end + 1 : len;
    int a = 0, b = 0;
    if (sscanf(s + k, "(%d/%d)", &a, &b) == 2 && a >= 1 && b >= 1) {
        int isct = 0;
        if (d->chord_relative && !abs_solm && chord && !chord->is_none) {
            chord_tone_semitone(chord, a, &isct);
            int use = isct ? a : b;
            char st; int al; int o8 = 0;
            chord_slot_pitch(chord, gs, use, &st, &al, &o8, NULL);
            apply_mark_temp_acc(d, gs, call_deg_acc, call_let_acc, st, &al);
            Note nt; memset(&nt, 0, sizeof(nt));
            nt.col = col; nt.dur = 1; nt.is_chord = is_chord;
            nt.source_degree = use; nt.src_sym = -1;
            nt.step = st; nt.alter = al;
            int oct = v->anchor_oct;
            if (v->has_anchor) resolve_octave(v->anchor_step, v->anchor_oct, st, &oct, o8);
            else oct += o8;
            nt.octave = oct + v->shift_oct;
            voice_push_mark(v, nt);
            v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
        } else {
            char st; int al; int oct;
            octave_lookup(v, gs, a, 0, 0, &st, &al, &oct);
            apply_mark_temp_acc(d, gs, call_deg_acc, call_let_acc, st, &al);
            Note nt; memset(&nt, 0, sizeof(nt));
            nt.col = col; nt.dur = 1; nt.is_chord = is_chord;
            nt.source_degree = a; nt.src_sym = 0;
            nt.step = st; nt.alter = al; nt.octave = oct;
            voice_push_mark(v, nt);
            v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
        }
        *pos_io = next_k;
        return 1;
    }
    /* (A-) / (F+) 括号绝对音 */
    int p = k + 1;
    if (p < end && isalpha((unsigned char)s[p])) {
        char st = (char)toupper((unsigned char)s[p]);
        if (st >= 'A' && st <= 'G') {
            p++;
            int al = 0, sh = 0;
            while (p < end) {
                if (s[p] == '+' || s[p] == '#') al++;
                else if (s[p] == '-' || s[p] == 'b') al--;
                else if (s[p] == '~') al = 0;
                else if (s[p] == '\'' || s[p] == '*') sh++;
                else if (s[p] == '.') sh--;
                p++;
            }
            apply_mark_temp_acc(d, gs, call_deg_acc, call_let_acc, st, &al);
            Note nt; memset(&nt, 0, sizeof(nt));
            nt.col = col; nt.dur = 1; nt.is_chord = is_chord;
            nt.src_sym = -1; nt.step = st; nt.alter = al;
            int oct = v->anchor_oct;
            if (v->has_anchor) resolve_letter_octave(v->anchor_step, v->anchor_oct, st, &oct);
            nt.octave = oct + sh + v->shift_oct;
            voice_push_mark(v, nt);
            v->anchor_step = st; v->anchor_oct = nt.octave; v->has_anchor = 1;
            *pos_io = next_k;
            return 1;
        }
    }
    /* (3+) 括号简谱单音 */
    if (p < end && isdigit((unsigned char)s[p]) && s[p] != '0') {
        int dg = s[p] - '0'; p++;
        int al = 0, sh = 0;
        while (p < end) {
            if (s[p] == '+') al++; else if (s[p] == '-') al--; else if (s[p] == '~') al = 0;
            else if (s[p] == '\'' || s[p] == '*') sh++; else if (s[p] == '.') sh--;
            p++;
        }
        char st; int alo; int oct;
        if (d->chord_relative && !abs_solm && chord && !chord->is_none) {
            int o8 = 0;
            chord_slot_pitch(chord, gs, dg, &st, &alo, &o8, NULL);
            alo += al;
            apply_mark_temp_acc(d, gs, call_deg_acc, call_let_acc, st, &alo);
            oct = v->anchor_oct;
            if (v->has_anchor) resolve_octave(v->anchor_step, v->anchor_oct, st, &oct, sh + o8);
            else oct += sh + o8;
            Note nt; memset(&nt, 0, sizeof(nt));
            nt.col = col; nt.dur = 1; nt.is_chord = is_chord;
            nt.source_degree = dg; nt.src_sym = -1;
            nt.step = st; nt.alter = alo; nt.octave = oct + v->shift_oct;
            voice_push_mark(v, nt);
            v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
        } else {
            int sym = 0, extra = 0;
            shift_to_sym_extra(sh, &sym, &extra);
            octave_lookup_shift(v, gs, dg, sh, al, &st, &alo, &oct);
            apply_mark_temp_acc(d, gs, call_deg_acc, call_let_acc, st, &alo);
            Note nt; memset(&nt, 0, sizeof(nt));
            nt.col = col; nt.dur = 1; nt.is_chord = is_chord;
            nt.source_degree = dg; nt.src_sym = (char)sym; nt.extra_oct = extra; nt.src_acc = al;
            nt.step = st; nt.alter = alo; nt.octave = oct;
            voice_push_mark(v, nt);
            v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
        }
        *pos_io = next_k;
        return 1;
    }
    *pos_io = next_k;
    return 0;
}

/* 解析一个格内容(单音 / 柱式和弦 / 条件音 / 等分 / 吉他弦)→ 追加入声部;返回消耗的列数
 * 注: \x01...\x02 为参数化标记 X(V) 实参哨兵——内部数字强制按绝对唱名消解(rule_0_3.txt:215)。 */
static int emit_unit(const char *unit, int len, const MarkDef *d, const Chord *chord,
                     const GroupState *gs, const int *call_deg_acc, const int *call_let_acc,
                     int col0, Voice *v) {
    int consumed = 0;
    int pending_shift = 0;          /* 孤立 '.' 兼作前缀(用户确认 A1) */
    int abs_solm = 0;               /* 处于 \x01...\x02 参数化实参内 */
    for (int i = 0; i < len; ) {
        char c = unit[i];
        if (c == '\x01') { abs_solm = 1; i++; continue; }
        if (c == '\x02') { abs_solm = 0; i++; continue; }
        if (c == '_' || c == ' ') { i++; continue; }
        if (c == '.') { pending_shift--; i++; continue; }   /* 孤立 '.' 作前缀兜底 */
        if (c == '\'' || c == '*') { pending_shift++; i++; continue; }

        if (c == '(') {                                   /* 独立条件音 (7/8) 或绝对音 (A-) */
            if (emit_paren_unit(unit, len, &i, d, chord, gs, call_deg_acc, call_let_acc,
                                col0 + consumed, 0, abs_solm, v))
                consumed++;
            continue;
        }

        if (c == '{') {                                   /* 柱式和弦 */
            int j = i + 1;
            while (j < len && unit[j] != '}') j++;
            int first = 1;
            int inner_abs = abs_solm;
            for (int k = i + 1; k < j; ) {
                if (unit[k] == '\x01') { inner_abs = 1; k++; continue; }
                if (unit[k] == '\x02') { inner_abs = 0; k++; continue; }
                if (unit[k] == '(') {                     /* (7/8) / (A-) / (3+) */
                    if (emit_paren_unit(unit, j, &k, d, chord, gs, call_deg_acc, call_let_acc,
                                        col0 + consumed, !first, inner_abs, v))
                        first = 0;
                    continue;
                }
                int zdg = zh_num_degree(unit + k, j - k);
                if (isdigit((unsigned char)unit[k]) || zdg > 0) {
                    int dg;
                    if (zdg > 0) { dg = zdg; k += 3; }
                    else { dg = unit[k] - '0'; k++; }
                    if (dg == 0) continue;
                    int al = 0, sh = 0;
                    while (k < j && (unit[k] == '+' || unit[k] == '-' || unit[k] == '~' ||
                                     unit[k] == '\'' || unit[k] == '*' || unit[k] == '.')) {
                        if (unit[k] == '+') al++; else if (unit[k] == '-') al--;
                        else if (unit[k] == '~') al = 0;
                        else if (unit[k] == '\'' || unit[k] == '*') sh++;
                        else if (unit[k] == '.') sh--;
                        k++;
                    }
                    char st; int alo; int oct;
                    if (d->chord_relative && !inner_abs && chord && !chord->is_none) {
                        int o8 = 0;
                        chord_slot_pitch(chord, gs, dg, &st, &alo, &o8, NULL);
                        alo += al;
                        apply_mark_temp_acc(d, gs, call_deg_acc, call_let_acc, st, &alo);
                        Note nt; memset(&nt, 0, sizeof(nt));
                        nt.col = col0 + consumed; nt.dur = 1; nt.is_chord = !first; first = 0;
                        nt.source_degree = dg; nt.src_sym = -1;
                        nt.step = st; nt.alter = alo;
                        oct = v->anchor_oct;
                        if (v->has_anchor) resolve_octave(v->anchor_step, v->anchor_oct, st, &oct, sh + o8);
                        else oct += sh + o8;
                        nt.octave = oct + v->shift_oct;
                        voice_push_mark(v, nt);
                        v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
                        continue;
                    }
                    int sym = 0, extra = 0;
                    shift_to_sym_extra(sh, &sym, &extra);
                    octave_lookup_shift(v, gs, dg, sh, al, &st, &alo, &oct);
                    apply_mark_temp_acc(d, gs, call_deg_acc, call_let_acc, st, &alo);
                    Note nt; memset(&nt, 0, sizeof(nt));
                    nt.col = col0 + consumed; nt.dur = 1; nt.is_chord = !first; first = 0;
                    nt.source_degree = dg;
                    nt.src_sym = (char)sym; nt.extra_oct = extra; nt.src_acc = al;
                    nt.step = st; nt.alter = alo; nt.octave = oct;
                    voice_push_mark(v, nt);
                    v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
                    continue;
                }
                if (unit[k] >= 'a' && unit[k] <= 'f') {   /* 柱式内吉他弦 */
                    char st; int al, oct;
                    int si = unit[k] - 'a'; k++;
                    if (guitar_string_pitch(gs, chord, col0 + consumed, si, &st, &al, &oct)) {
                        Note nt; memset(&nt, 0, sizeof(nt));
                        nt.col = col0 + consumed; nt.dur = 1; nt.is_chord = !first; first = 0;
                        nt.source_degree = si + 1; nt.src_sym = -1;
                        nt.step = st; nt.alter = al; nt.octave = oct;
                        voice_push_mark(v, nt);
                        v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
                    }
                    continue;
                }
                if (isalpha((unsigned char)unit[k])) {    /* 和弦内绝对音(支持 +/-/~ 变音) */
                    char st = (char)toupper((unsigned char)unit[k]);
                    k++;
                    if (st < 'A' || st > 'G') continue;
                    int al = 0, sh = 0;
                    while (k < j && (unit[k] == '+' || unit[k] == '-' || unit[k] == '~' ||
                                     unit[k] == '\'' || unit[k] == '*' || unit[k] == '.')) {
                        if (unit[k] == '+') al++; else if (unit[k] == '-') al--;
                        else if (unit[k] == '~') al = 0;
                        else if (unit[k] == '\'' || unit[k] == '*') sh++;
                        else if (unit[k] == '.') sh--;
                        k++;
                    }
                    apply_mark_temp_acc(d, gs, call_deg_acc, call_let_acc, st, &al);
                    Note nt; memset(&nt, 0, sizeof(nt));
                    nt.col = col0 + consumed; nt.dur = 1; nt.is_chord = !first; first = 0;
                    nt.step = st; nt.alter = al; nt.src_sym = -1;
                    int oct = v->anchor_oct;
                    if (v->has_anchor) resolve_letter_octave(v->anchor_step, v->anchor_oct, st, &oct);
                    nt.octave = oct + sh + v->shift_oct;
                    voice_push_mark(v, nt);
                    v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
                    continue;
                }
                k++;
            }
            consumed++;
            i = (j < len) ? j + 1 : len;
            continue;
        }

        if (c == '0') {                                   /* 停止 / 休止 */
            Note nt; memset(&nt, 0, sizeof(nt));
            nt.col = col0 + consumed; nt.dur = 1; nt.is_rest = 1;
            voice_push_mark(v, nt);
            consumed++;
            i++;
            continue;
        }

        if (c == '[') {                                   /* [56] 平分:支持 0/后缀/和弦外音 */
            int j = i + 1;
            while (j < len && unit[j] != ']') j++;
            int bdg[32], bal[32], bsh[32], babs[32]; int cnt = 0;
            int inner_abs = abs_solm;
            for (int k = i + 1; k < j && cnt < 32; ) {
                if (unit[k] == '\x01') { inner_abs = 1; k++; continue; }
                if (unit[k] == '\x02') { inner_abs = 0; k++; continue; }
                if (isdigit((unsigned char)unit[k])) {
                    bdg[cnt] = unit[k] - '0'; bal[cnt] = 0; bsh[cnt] = 0; babs[cnt] = inner_abs;
                    k++;
                    while (k < j && (unit[k] == '+' || unit[k] == '-' || unit[k] == '~' ||
                                     unit[k] == '\'' || unit[k] == '*' || unit[k] == '.')) {
                        if (unit[k] == '+') bal[cnt]++; else if (unit[k] == '-') bal[cnt]--;
                        else if (unit[k] == '~') bal[cnt] = 0;
                        else if (unit[k] == '\'' || unit[k] == '*') bsh[cnt]++;
                        else if (unit[k] == '.') bsh[cnt]--;
                        k++;
                    }
                    cnt++;
                } else k++;
            }
            if (cnt > 0) {
                int gid = next_grp_id();
                for (int q2 = 0; q2 < cnt; q2++) {
                    Note nt; memset(&nt, 0, sizeof(nt));
                    nt.col = col0 + consumed; nt.dur = 1;
                    nt.dur_tick = 15 / cnt + (q2 < 15 % cnt ? 1 : 0);
                    if (nt.dur_tick < 1) nt.dur_tick = 1;
                    nt.dur_num = 15; nt.dur_den = cnt;
                    nt.grp_id = gid; nt.grp_ord = q2;
                    nt.type_cols = 1;
                    if (bdg[q2] == 0) {
                        nt.is_rest = 1;
                        voice_push_mark(v, nt);
                        continue;
                    }
                    char st; int alo; int oct;
                    if (d->chord_relative && !babs[q2] && chord && !chord->is_none) {
                        int o8 = 0;
                        chord_slot_pitch(chord, gs, bdg[q2], &st, &alo, &o8, NULL);
                        alo += bal[q2];
                        apply_mark_temp_acc(d, gs, call_deg_acc, call_let_acc, st, &alo);
                        oct = v->anchor_oct;
                        if (v->has_anchor) resolve_octave(v->anchor_step, v->anchor_oct, st, &oct, bsh[q2] + o8);
                        else oct += bsh[q2] + o8;
                        nt.src_sym = -1;
                    } else {
                        int sym = 0, extra = 0;
                        shift_to_sym_extra(bsh[q2], &sym, &extra);
                        octave_lookup_shift(v, gs, bdg[q2], bsh[q2], bal[q2], &st, &alo, &oct);
                        apply_mark_temp_acc(d, gs, call_deg_acc, call_let_acc, st, &alo);
                        nt.src_sym = (char)sym; nt.extra_oct = extra; nt.src_acc = bal[q2];
                    }
                    nt.source_degree = bdg[q2];
                    nt.step = st; nt.alter = alo; nt.octave = oct;
                    voice_push_mark(v, nt);
                    v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
                }
            }
            consumed++;
            i = (j < len) ? j + 1 : len;
            continue;
        }

        int zdg = zh_num_degree(unit + i, len - i);
        if (isdigit((unsigned char)c) || zdg > 0) {       /* 单音(可连续书写) */
            int dg;
            if (zdg > 0) { dg = zdg; i += 3; }
            else { dg = c - '0'; i++; }
            int al = 0, sh = pending_shift;
            pending_shift = 0;
            while (i < len) {
                char t = unit[i];
                if (t == '+') { al++; i++; }
                else if (t == '-') { al--; i++; }
                else if (t == '~') { al = 0; i++; }
                else if (t == '\'' || t == '*') { sh++; i++; }
                else if (t == '.') { sh--; i++; }
                else break;
            }
            char st; int alo; int oct;
            if (d->chord_relative && !abs_solm && chord && !chord->is_none) {
                int o8 = 0;
                chord_slot_pitch(chord, gs, dg, &st, &alo, &o8, NULL);
                alo += al;
                apply_mark_temp_acc(d, gs, call_deg_acc, call_let_acc, st, &alo);
                Note nt; memset(&nt, 0, sizeof(nt));
                nt.col = col0 + consumed; nt.dur = 1;
                nt.source_degree = dg; nt.src_sym = -1;
                nt.step = st; nt.alter = alo;
                oct = v->anchor_oct;
                if (v->has_anchor) resolve_octave(v->anchor_step, v->anchor_oct, st, &oct, sh + o8);
                else oct += sh + o8;
                nt.octave = oct + v->shift_oct;
                voice_push_mark(v, nt);
                v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
                consumed++;
                continue;
            }
            int sym = 0, extra = 0;
            shift_to_sym_extra(sh, &sym, &extra);
            octave_lookup_shift(v, gs, dg, sh, al, &st, &alo, &oct);
            apply_mark_temp_acc(d, gs, call_deg_acc, call_let_acc, st, &alo);
            Note nt; memset(&nt, 0, sizeof(nt));
            nt.col = col0 + consumed; nt.dur = 1;
            nt.source_degree = dg;
            nt.src_sym = (char)sym; nt.extra_oct = extra; nt.src_acc = al;
            nt.step = st; nt.alter = alo; nt.octave = oct;
            voice_push_mark(v, nt);
            v->anchor_step = st; v->anchor_oct = oct; v->has_anchor = 1;
            consumed++;
            continue;
        }

        if (isalpha((unsigned char)c)) {                  /* 绝对音:A~G 音名;小写 a~f 吉他弦 */
            char st; int al = 0, sh = pending_shift;
            pending_shift = 0;
            int oct;
            if (c >= 'a' && c <= 'f') {
                int si = c - 'a'; i++;
                while (i < len && (unit[i] == '+' || unit[i] == '-' || unit[i] == '~' ||
                                   unit[i] == '\'' || unit[i] == '*' || unit[i] == '.')) {
                    if (unit[i] == '+') al++; else if (unit[i] == '-') al--;
                    else if (unit[i] == '~') al = 0;
                    else if (unit[i] == '\'' || unit[i] == '*') sh++;
                    else if (unit[i] == '.') sh--;
                    i++;
                }
                int gal = 0;
                if (!guitar_string_pitch(gs, chord, col0 + consumed, si, &st, &gal, &oct)) {
                    consumed++; /* 闷弦 'x' 占 1 列不发音 */
                    continue;
                }
                al += gal;
                Note nt; memset(&nt, 0, sizeof(nt));
                nt.col = col0 + consumed; nt.dur = 1;
                nt.source_degree = si + 1; nt.src_sym = -1;
                nt.step = st; nt.alter = al; nt.octave = oct + sh;
                voice_push_mark(v, nt);
                v->anchor_step = st; v->anchor_oct = nt.octave; v->has_anchor = 1;
                consumed++;
                continue;
            }
            st = (char)toupper((unsigned char)c);
            if (st < 'A' || st > 'G') { i++; continue; }
            oct = v->anchor_oct;
            if (v->has_anchor) resolve_letter_octave(v->anchor_step, v->anchor_oct, st, &oct);
            i++;
            while (i < len) {
                char t = unit[i];
                if (t == '+') { al++; i++; }
                else if (t == '-') { al--; i++; }
                else if (t == '~') { al = 0; i++; }
                else if (t == '\'' || t == '*') { sh++; i++; }
                else if (t == '.') { sh--; i++; }
                else break;
            }
            apply_mark_temp_acc(d, gs, call_deg_acc, call_let_acc, st, &al);
            Note nt; memset(&nt, 0, sizeof(nt));
            nt.col = col0 + consumed; nt.dur = 1;
            nt.source_degree = 0; nt.src_sym = -1;
            nt.step = st; nt.alter = al; nt.octave = oct + sh;
            voice_push_mark(v, nt);
            v->anchor_step = st; v->anchor_oct = nt.octave; v->has_anchor = 1;
            consumed++;
            continue;
        }
        i++;                                              /* 未识别字符:跳过 */
    }
    return consumed;
}

/* 取 col 处(之前最近一个)的活动和弦;无则 NULL */
static const Chord *chord_at(const GroupState *gs, int col) {
    const Chord *ch = NULL;
    for (int c = 0; c < gs->nchords; c++)
        if (gs->chords[c].col <= col) ch = &gs->chords[c];
        else break;
    return ch;
}

/* 合并 H_6 / H_46 调用处转位覆盖(不影响全局和弦表) */
static const Chord *apply_bass_override(const Chord *base, const int *ovr_bass, int ovr_n,
                                        Chord *storage) {
    if (!base || !ovr_bass || ovr_n <= 0) return base;
    *storage = *base;
    int n = ovr_n > 8 ? 8 : ovr_n;
    for (int i = 0; i < n; i++) storage->bass[i] = ovr_bass[i];
    storage->bass_n = n;
    return storage;
}

/* 把定义内容铺满 span 列:内容按顶层 _ 或 / 切分为单位(跳过括号内 / 如 (7/8));
 * 周期 = 一周期总格数;不足则整周期重复(自动重复语义)。 */
void expand_mark_ex(const MarkDef *d, const Chord *chord, const GroupState *gs,
                    int start_col, int span_cols, Voice *v, int us_cell,
                    const int *ovr_bass, int ovr_bass_n,
                    const int *call_deg_acc, const int *call_let_acc) {
    if (!d || !d->content || span_cols <= 0 || !v) return;

    int saved_floor = v->emit_floor;
    v->emit_floor = v->n;

    /* ⑥ 吉他把位表注 X&g"xxxxxx":每字符一个弦号(1=低弦..6=高弦),按把位库+调弦(缺省标准定弦)取音 */
    if (d->kind == 6) {
        size_t clen = strlen(d->content);
        if (clen == 0) { v->emit_floor = saved_floor; return; }
        for (int col = 0; col < span_cols; col++) {
            char cc = d->content[col % clen];
            if (cc == '_' || cc == '/') {
                if (v->n > v->emit_floor) {
                    int lc = v->notes[v->n - 1].col;
                    for (int q = v->n - 1; q >= v->emit_floor && v->notes[q].col == lc; q--)
                        v->notes[q].dur += 1;
                }
                continue;
            }
            if (cc == '0') {
                Note nt; memset(&nt, 0, sizeof(nt));
                nt.col = start_col + col; nt.dur = 1; nt.is_rest = 1;
                voice_push_mark(v, nt);
                continue;
            }
            int si;
            if (cc >= '1' && cc <= '6') si = cc - '1';
            else if (cc >= 'a' && cc <= 'f') si = cc - 'a';
            else continue;
            const Chord *cur = chord_at(gs, start_col + col);
            Chord ovr_tmp;
            const Chord *use = apply_bass_override(cur ? cur : chord, ovr_bass, ovr_bass_n, &ovr_tmp);
            char st; int al, oct;
            if (!guitar_string_pitch(gs, use, start_col + col, si, &st, &al, &oct)) continue;
            Note nt; memset(&nt, 0, sizeof(nt));
            nt.col = start_col + col; nt.dur = 1;
            nt.source_degree = si + 1;
            nt.step = st; nt.alter = al; nt.octave = oct;
            nt.src_sym = -1;
            voice_push_mark(v, nt);
            v->anchor_step = nt.step; v->anchor_oct = nt.octave; v->has_anchor = 1;
        }
        v->emit_floor = saved_floor;
        return;
    }

    const char *c = d->content;
    char *units[256]; int lens[256]; int nu = 0;
    while (*c && nu < 256) {
        if (us_cell && (*c == '_' || *c == '/')) { /* 顶层 _ 或 / = 空格单元,占 1 列 */
            units[nu] = (char *)malloc(1);
            units[nu][0] = '\0'; lens[nu] = 0; nu++;
            c++;
            continue;
        }
        int l = 0, depth = 0;
        while (c[l]) {
            char ch2 = c[l];
            if (ch2 == '(' || ch2 == '{' || ch2 == '[') depth++;
            else if ((ch2 == ')' || ch2 == '}' || ch2 == ']') && depth > 0) depth--;
            else if (depth == 0 && (ch2 == '_' || (us_cell && ch2 == '/'))) break;
            l++;
        }
        units[nu] = (char *)malloc((size_t)l + 1);
        memcpy(units[nu], c, (size_t)l); units[nu][l] = '\0';
        lens[nu] = l; nu++;
        c += l;
        if (!us_cell && *c == '_') { c++; }
    }
    if (nu == 0) { v->emit_floor = saved_floor; return; }

    Chord probe_ovr;
    const Chord *probe_ch = apply_bass_override(chord, ovr_bass, ovr_bass_n, &probe_ovr);
    Voice probe; memset(&probe, 0, sizeof(probe));
    probe.anchor_oct = v->anchor_oct; probe.anchor_step = v->anchor_step;
    probe.has_anchor = v->has_anchor;
    int width = 0;
    for (int i = 0; i < nu; i++) {
        int u = emit_unit(units[i], lens[i], d, probe_ch, gs, call_deg_acc, call_let_acc, 0, &probe);
        width += (u > 0 ? u : 1);
    }
    free(probe.notes);
    if (width <= 0) {
        for (int i = 0; i < nu; i++) free(units[i]);
        v->emit_floor = saved_floor;
        return;
    }

    if (width == 1) {
        /* 单单位标记(如 R&r"{135}"、x~{135}):一次性,不自动重复;
         * 单音/同刻柱式持满调用跨度;若为 [56] 顺序细分则保留各子音精确时值 */
        int q0 = v->n;
        const Chord *cur0 = chord_at(gs, start_col);
        Chord ovr0;
        const Chord *use0 = apply_bass_override(cur0 ? cur0 : chord, ovr_bass, ovr_bass_n, &ovr0);
        int used = emit_unit(units[0], lens[0], d, use0, gs, call_deg_acc, call_let_acc, start_col, v);
        if (used <= 0) used = 1;
        int n_heads = 0;
        for (int q = q0; q < v->n; q++) if (!v->notes[q].is_chord) n_heads++;
        if (n_heads <= 1) {
            for (int q = v->n - 1; q >= q0; q--) {
                v->notes[q].dur = span_cols;
                v->notes[q].dur_tick = 0;
                v->notes[q].dur_num = 0; v->notes[q].dur_den = 0;
                v->notes[q].type_cols = 0;
            }
        }
        for (int i = 0; i < nu; i++) free(units[i]);
        v->emit_floor = saved_floor;
        return;
    }

    char save_step = v->anchor_step;
    int  save_oct  = v->anchor_oct;
    int  save_has  = v->has_anchor;

    int col = 0, ui = 0;
    int exp0 = v->emit_floor;
    const Chord *prev_ch = chord_at(gs, start_col);
    while (col < span_cols) {
        const Chord *cur = chord_at(gs, start_col + col);
        if (d->chord_relative && cur != prev_ch) { ui = 0; prev_ch = cur; }
        if (d->chord_relative || ui == 0) {
            v->anchor_step = save_step; v->anchor_oct = save_oct; v->has_anchor = save_has;
        }
        Chord ovr_cur;
        const Chord *use = apply_bass_override(cur ? cur : chord, ovr_bass, ovr_bass_n, &ovr_cur);
        int used = emit_unit(units[ui], lens[ui], d, use, gs, call_deg_acc, call_let_acc,
                             start_col + col, v);
        if (used <= 0) {
            if (v->n > exp0) {
                int lc = v->notes[v->n - 1].col;
                for (int q = v->n - 1; q >= exp0 && v->notes[q].col == lc; q--)
                    v->notes[q].dur += 1;
            }
            used = 1;
        }
        if (col + used > span_cols) {
            for (int q = v->n - 1; q >= exp0; q--) {
                if (v->notes[q].col >= start_col + span_cols) v->n = q;
                else break;
            }
            if (g_verbose)
                fprintf(stderr, "警告:标记 %s 单位越界(列%d 宽%d > 跨度%d),已钳制\n",
                        d->name, col, used, span_cols);
        }
        col += used;
        ui = (ui + 1) % nu;
    }
    for (int i = 0; i < nu; i++) free(units[i]);
    v->emit_floor = saved_floor;
}

void expand_mark(const MarkDef *d, const Chord *chord, const GroupState *gs,
                 int start_col, int span_cols, Voice *v, int us_cell) {
    expand_mark_ex(d, chord, gs, start_col, span_cols, v, us_cell, NULL, 0, NULL, NULL);
}
