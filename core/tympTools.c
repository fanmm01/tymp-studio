/* ============================================================================
 * tympTools.c —— .tymp 既有乐谱文件维护小工具 (rule_0_3.txt §9 / rule.md §1.5)
 *
 * 子命令:
 *   1. add-group   <文件> [-t num/den] [-harm N] [-accomp M] [-accu A] [-w W] [-o 输出]
 *      在文件末尾增添一个空的乐谱组(自动继承上一组的 || 列宽、拍号、和声/伴奏结构)。
 *   2. remeter     <文件> <组序号(1基)> <num/den> [-accu A] [-o 输出]
 *      修改指定乐谱组的拍号({ |num/den })并重绘其 #timestamp: 标尺,保持列精度不变。
 *   3. add-accomp  <文件> <插入行号(1基)> [-id ID] [-name Name] [-oct N] [-rows 1|3] [-short] [-o 输出]
 *      在指定行插入空的伴奏行(缺省 3 行槽位),并自动递增所有指向 >= 插入行号的 @lN / @lN^±M 引用。
 *   4. add-harmony <文件> <插入行号(1基)> [-melody] [-oct N] [-rows 1|3] [-o 输出]
 *      在指定行插入空的和声(或 -melody 旋律)行(缺省 3 行槽位),并自动递增 @lN / @lN^±M 引用。
 *
 * 编译:
 *   gcc -I. -Wall -Wextra srcs/tympTools.c -o srcs/tympTools.exe
 * ==========================================================================*/
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    char **items;
    int n;
    int cap;
    int has_crlf;
} LineBuf;

static void lb_push(LineBuf *lb, char *s) {
    if (lb->n >= lb->cap) {
        lb->cap = lb->cap ? lb->cap * 2 : 64;
        lb->items = (char **)realloc(lb->items, (size_t)lb->cap * sizeof(char *));
    }
    lb->items[lb->n++] = s;
}

static void lb_insert(LineBuf *lb, int idx, char *s) {
    if (idx < 0) idx = 0;
    if (idx > lb->n) idx = lb->n;
    lb_push(lb, NULL);
    for (int i = lb->n - 1; i > idx; i--) lb->items[i] = lb->items[i - 1];
    lb->items[idx] = s;
}

static void lb_free(LineBuf *lb) {
    for (int i = 0; i < lb->n; i++) free(lb->items[i]);
    free(lb->items);
    lb->items = NULL; lb->n = lb->cap = 0;
}

static char *xstrdup(const char *s) {
    size_t n = strlen(s);
    char *p = (char *)malloc(n + 1);
    memcpy(p, s, n + 1);
    return p;
}

static int lb_read(const char *path, LineBuf *lb) {
    memset(lb, 0, sizeof(*lb));
    FILE *fp = fopen(path, "rb");
    if (!fp) {
        fprintf(stderr, "错误:无法打开文件 %s\n", path);
        return 0;
    }
    fseek(fp, 0, SEEK_END);
    long sz = ftell(fp);
    fseek(fp, 0, SEEK_SET);
    if (sz < 0) sz = 0;
    char *buf = (char *)malloc((size_t)sz + 1);
    size_t nr = fread(buf, 1, (size_t)sz, fp);
    buf[nr] = '\0';
    fclose(fp);

    size_t i = 0;
    while (i < nr) {
        size_t s = i;
        while (i < nr && buf[i] != '\n') i++;
        size_t e = i;
        if (e > s && buf[e - 1] == '\r') { lb->has_crlf = 1; e--; }
        char *ln = (char *)malloc(e - s + 1);
        memcpy(ln, buf + s, e - s);
        ln[e - s] = '\0';
        lb_push(lb, ln);
        if (i < nr && buf[i] == '\n') i++;
    }
    free(buf);
    return 1;
}

static int lb_write(const char *path, const LineBuf *lb) {
    FILE *fp = fopen(path, "wb");
    if (!fp) {
        fprintf(stderr, "错误:无法写入文件 %s\n", path);
        return 0;
    }
    const char *nl = lb->has_crlf ? "\r\n" : "\n";
    for (int i = 0; i < lb->n; i++) {
        fputs(lb->items[i], fp);
        fputs(nl, fp);
    }
    fclose(fp);
    return 1;
}

/* 构造带 || 对齐的行:head 左对齐并补齐空格到 chaBef 列后加 "||" + music */
static char *make_padded_line(const char *head, int chaBef, const char *music) {
    size_t hl = strlen(head);
    size_t pad = ((size_t)chaBef > hl) ? ((size_t)chaBef - hl) : 0;
    size_t ml = music ? strlen(music) : 0;
    char *out = (char *)malloc(hl + pad + 2 + ml + 1);
    memcpy(out, head, hl);
    memset(out + hl, ' ', pad);
    out[hl + pad] = '|';
    out[hl + pad + 1] = '|';
    if (ml > 0) memcpy(out + hl + pad + 2, music, ml);
    out[hl + pad + 2 + ml] = '\0';
    return out;
}

/* 推断文件的 || 前导列宽(取出现最多的宽度或首条 || 宽度,缺省 64) */
static int detect_head_width(const LineBuf *lb) {
    int best = -1;
    for (int i = 0; i < lb->n; i++) {
        const char *p = strstr(lb->items[i], "||");
        if (p) {
            int w = (int)(p - lb->items[i]);
            if (w > best) best = w;
        }
    }
    return best >= 0 ? best : 64;
}

/* 从一条 #timestamp: 行推断每拍列数(相邻 '|' / '.' 间距)与总格数 */
static int parse_timestamp_line(const char *ln, int *out_head_w, int *out_beat_cols, int *out_grid_cols) {
    if (!strstr(ln, "#timestamp")) return 0;
    const char *bar = strstr(ln, "||");
    if (!bar) return 0;
    int hw = (int)(bar - ln);
    const char *g = bar + 2;
    int gl = (int)strlen(g);
    int first = -1, second = -1;
    for (int i = 0; i < gl; i++) {
        if (g[i] == '|' || g[i] == '.') {
            if (first < 0) first = i;
            else { second = i; break; }
        }
    }
    if (out_head_w) *out_head_w = hw;
    if (out_beat_cols) *out_beat_cols = (first >= 0 && second > first) ? (second - first) : 4;
    if (out_grid_cols) *out_grid_cols = gl > 0 ? gl : 128;
    return 1;
}

/* 生成 #timestamp: 标尺行(每小节 num 拍,每拍 beat_cols 格;首拍 '|',其余 '.') */
static char *build_timestamp_line(int chaBef, int num, int beat_cols, int grid_cols) {
    if (num <= 0) num = 4;
    if (beat_cols <= 0) beat_cols = 4;
    if (grid_cols <= 0) grid_cols = 128;
    char *grid = (char *)malloc((size_t)grid_cols + 1);
    int mcols = num * beat_cols;
    for (int c = 0; c < grid_cols; c++) {
        int in_m = c % mcols;
        if (in_m == 0) grid[c] = '|';
        else if (in_m % beat_cols == 0) grid[c] = '.';
        else grid[c] = ' ';
    }
    grid[grid_cols] = '\0';
    char *res = make_padded_line("#timestamp:", chaBef, grid);
    free(grid);
    return res;
}

static int parse_meter_arg(const char *s, int *num, int *den) {
    int a = 0, b = 0;
    char extra = 0;
    if (!s || sscanf(s, "%d/%d%c", &a, &b, &extra) != 2 || a < 1 || a > 64) return 0;
    if (b != 1 && b != 2 && b != 4 && b != 8 && b != 16 && b != 32) return 0;
    if ((16 * a) % b != 0) {
        fprintf(stderr, "错误: 拍号 %d/%d 每小节非整数列(16*%d/%d)，当前 1/16 网格仅支持整数列拍号（如偶数分子 /32 或改用 /16）\n",
                a, b, a, b);
        return 0;
    }
    *num = a; *den = b;
    return 1;
}

/* 判断行是否为组头 '{' 或组尾 '}' */
static int is_group_head_line(const char *ln) {
    const char *p = ln;
    while (*p == ' ' || *p == '\t') p++;
    return *p == '{';
}

static int is_group_tail_line(const char *ln) {
    const char *p = ln;
    while (*p == ' ' || *p == '\t') p++;
    return *p == '}';
}

/* 从组头行解析当前拍号 |num/den */
static int extract_meter_from_head(const char *ln, int *num, int *den) {
    const char *bar = strstr(ln, "||");
    size_t hlen = bar ? (size_t)(bar - ln) : strlen(ln);
    for (size_t i = 0; i + 2 < hlen; i++) {
        if (ln[i] == '|' && isdigit((unsigned char)ln[i + 1])) {
            int a = 0, b = 0;
            if (sscanf(ln + i + 1, "%d/%d", &a, &b) == 2 && a > 0 && b > 0) {
                *num = a; *den = b;
                return 1;
            }
        }
    }
    return 0;
}

/* 递增所有指向行号 >= at_line (1基) 的 @lN / @lN^±M 引用(返回修改处数) */
static int shift_line_refs(LineBuf *lb, int at_line, int delta) {
    if (delta == 0) return 0;
    int updated = 0;
    for (int i = 0; i < lb->n; i++) {
        const char *s = lb->items[i];
        if (!strstr(s, "@l")) continue;
        size_t slen = strlen(s);
        size_t cap = slen + 64;
        char *out = (char *)malloc(cap);
        size_t oi = 0, pi = 0;
        int line_changed = 0;
        while (pi < slen) {
            if (s[pi] == '@' && pi + 2 < slen && s[pi + 1] == 'l' &&
                isdigit((unsigned char)s[pi + 2])) {
                size_t ds = pi + 2, de = ds;
                while (de < slen && isdigit((unsigned char)s[de])) de++;
                long ref = strtol(s + ds, NULL, 10);
                char numbuf[32];
                if (ref >= at_line) {
                    snprintf(numbuf, sizeof(numbuf), "@l%ld", ref + delta);
                    updated++;
                    line_changed = 1;
                } else {
                    size_t tl = de - pi;
                    if (tl >= sizeof(numbuf)) tl = sizeof(numbuf) - 1;
                    memcpy(numbuf, s + pi, tl);
                    numbuf[tl] = '\0';
                }
                size_t nl = strlen(numbuf);
                if (oi + nl + 2 >= cap) {
                    cap = (oi + nl + 64) * 2;
                    out = (char *)realloc(out, cap);
                }
                memcpy(out + oi, numbuf, nl);
                oi += nl;
                pi = de;
            } else {
                if (oi + 2 >= cap) {
                    cap *= 2;
                    out = (char *)realloc(out, cap);
                }
                out[oi++] = s[pi++];
            }
        }
        out[oi] = '\0';
        if (line_changed) {
            free(lb->items[i]);
            lb->items[i] = out;
        } else {
            free(out);
        }
    }
    return updated;
}

/* 提取伴奏行头中的乐器短 ID(用于 add-group 继承上一组伴奏列表) */
static int extract_accomp_id(const char *ln, char *id, size_t sz) {
    const char *p = ln;
    while (*p == ' ' || *p == '\t') p++;
    if (p[0] == '(' && !strncmp(p + 1, "Accomponiment", 13)) {
        p += 14;
        if (*p == '#') p++;
        while (isdigit((unsigned char)*p)) p++;
        if (*p == ':' || *p == ';') p++;
        size_t k = 0;
        while (*p && *p != '<' && *p != ';' && *p != '|' && *p != ' ' && k + 1 < sz) id[k++] = *p++;
        id[k] = '\0';
        return k > 0;
    }
    if (p[0] == '(' && p[1] == '-') {
        p += 2;
        size_t k = 0;
        while (*p && *p != '-' && *p != '|' && k + 1 < sz) id[k++] = *p++;
        id[k] = '\0';
        return k > 0;
    }
    if (p[0] == '*' && (p[1] == '#' || p[1] == ':')) {
        p += 2;
        if (p[-1] == '#') { while (isdigit((unsigned char)*p)) p++; if (*p == ':') p++; }
        while (*p == ' ' || *p == '\t') p++;
        size_t k = 0;
        while (*p && *p != '<' && *p != '$' && *p != ' ' && *p != '|' && k + 1 < sz) id[k++] = *p++;
        id[k] = '\0';
        return k > 0;
    }
    return 0;
}

/* ---- 子命令 1: add-group ---- */
static int cmd_add_group(int argc, char **argv) {
    if (argc < 3) {
        fprintf(stderr, "用法: tympTools add-group <文件> [-t num/den] [-harm N] [-accomp M] [-accu A] [-w W] [-o 输出]\n");
        return 1;
    }
    const char *in_path = argv[2];
    const char *out_path = in_path;
    int opt_num = 0, opt_den = 0, has_meter = 0;
    int opt_harm = -1, opt_accomp = -1, opt_accu = -1, opt_w = -1, opt_above = 1;
    for (int i = 3; i < argc; i++) {
        if (!strcmp(argv[i], "-t") && i + 1 < argc) {
            if (!parse_meter_arg(argv[++i], &opt_num, &opt_den)) {
                fprintf(stderr, "错误:无效拍号 %s\n", argv[i]); return 1;
            }
            has_meter = 1;
        } else if (!strcmp(argv[i], "-harm") && i + 1 < argc) opt_harm = atoi(argv[++i]);
        else if (!strcmp(argv[i], "-accomp") && i + 1 < argc) opt_accomp = atoi(argv[++i]);
        else if (!strcmp(argv[i], "-accu") && i + 1 < argc) opt_accu = atoi(argv[++i]);
        else if (!strcmp(argv[i], "-w") && i + 1 < argc) opt_w = atoi(argv[++i]);
        else if (!strcmp(argv[i], "-above") && i + 1 < argc) opt_above = atoi(argv[++i]);
        else if (!strcmp(argv[i], "-o") && i + 1 < argc) out_path = argv[++i];
        else { fprintf(stderr, "错误:未知参数 %s\n", argv[i]); return 1; }
    }
    if (opt_above < 1) opt_above = 1;
    if (opt_above > 4) opt_above = 4;

    LineBuf lb;
    if (!lb_read(in_path, &lb)) return 1;

    int chaBef = detect_head_width(&lb);
    int last_num = 4, last_den = 4, last_bc = 4, last_gc = 128;
    int last_ghead = -1, last_gtail = -1;
    for (int i = 0; i < lb.n; i++) {
        int hw, bc, gc;
        if (parse_timestamp_line(lb.items[i], &hw, &bc, &gc)) {
            chaBef = hw; last_bc = bc; last_gc = gc;
        }
        if (is_group_head_line(lb.items[i])) {
            last_ghead = i;
            extract_meter_from_head(lb.items[i], &last_num, &last_den);
        } else if (is_group_tail_line(lb.items[i]) && last_ghead >= 0) {
            last_gtail = i;
        }
    }
    int num = has_meter ? opt_num : last_num;
    int den = has_meter ? opt_den : last_den;
    int accu = (opt_accu > 0) ? opt_accu : (last_bc * last_den / 4);
    if (accu <= 0) accu = 4;
    int beat_cols = accu * 4 / den;
    if (beat_cols <= 0) beat_cols = 1;
    int grid_cols = (opt_w > 0) ? opt_w : last_gc;

    /* 推断上一组的和声数与伴奏乐器 ID 列表 */
    int inf_harm = 0;
    char acc_ids[64][64]; int n_acc = 0;
    if (last_ghead >= 0) {
        int ge = (last_gtail > last_ghead) ? last_gtail : lb.n;
        int in_acc = 0;
        for (int i = last_ghead + 1; i < ge; i++) {
            const char *ln = lb.items[i];
            if (strstr(ln, "#timestamp")) { in_acc = 1; continue; }
            const char *p = ln;
            while (*p == ' ' || *p == '\t') p++;
            if (!in_acc && *p == '[') inf_harm++;
            char aid[64];
            if (extract_accomp_id(ln, aid, sizeof(aid))) {
                int dup = 0;
                for (int j = 0; j < n_acc; j++) if (!strcmp(acc_ids[j], aid)) { dup = 1; break; }
                if (!dup && n_acc < 64) { strncpy(acc_ids[n_acc], aid, 63); acc_ids[n_acc][63] = '\0'; n_acc++; }
            }
        }
    }
    int nharm = (opt_harm >= 0) ? opt_harm : inf_harm;
    int naccomp = (opt_accomp >= 0) ? opt_accomp : (n_acc > 0 ? n_acc : 1);

    lb_push(&lb, xstrdup(""));
    lb_push(&lb, build_timestamp_line(chaBef, num, beat_cols, grid_cols));
    char hbuf[64];
    if (has_meter) snprintf(hbuf, sizeof(hbuf), "{ |%d/%d }", num, den);
    else snprintf(hbuf, sizeof(hbuf), "{ ");
    lb_push(&lb, make_padded_line(hbuf, chaBef, ""));
    lb_push(&lb, make_padded_line("chords:", chaBef, ""));
    for (int a = 0; a < opt_above; a++) lb_push(&lb, make_padded_line("", chaBef, ""));
    lb_push(&lb, make_padded_line(">4", chaBef, ""));
    lb_push(&lb, make_padded_line("", chaBef, ""));
    lb_push(&lb, make_padded_line("/*lyrics*/", chaBef, ""));
    for (int j = 0; j < nharm; j++) {
        for (int a = 0; a < opt_above; a++) lb_push(&lb, make_padded_line("", chaBef, ""));
        lb_push(&lb, make_padded_line("[", chaBef, ""));
        lb_push(&lb, make_padded_line("", chaBef, ""));
        lb_push(&lb, make_padded_line("/*lyrics*/", chaBef, ""));
    }
    lb_push(&lb, build_timestamp_line(chaBef, num, beat_cols, grid_cols));
    for (int j = 0; j < naccomp; j++) {
        char abuf[80];
        if (j < n_acc) snprintf(abuf, sizeof(abuf), "(-%s-", acc_ids[j]);
        else snprintf(abuf, sizeof(abuf), "(-INST%d-", j + 1);
        for (int a = 0; a < opt_above; a++) lb_push(&lb, make_padded_line("", chaBef, ""));
        lb_push(&lb, make_padded_line(abuf, chaBef, ""));
        lb_push(&lb, make_padded_line("", chaBef, ""));
        if (j != 0 && j % 5 == 0)
            lb_push(&lb, build_timestamp_line(chaBef, num, beat_cols, grid_cols));
    }
    lb_push(&lb, make_padded_line("}", chaBef, ""));

    int ok = lb_write(out_path, &lb);
    lb_free(&lb);
    if (!ok) return 1;
    printf("已增添空乐谱组: 拍号 %d/%d, 每拍 %d 列, 和声 %d, 伴奏 %d → %s\n",
           num, den, beat_cols, nharm, naccomp, out_path);
    return 0;
}

/* ---- 子命令 2: remeter ---- */
static char *replace_meter_in_head(const char *ln, int num, int den) {
    const char *bar = strstr(ln, "||");
    size_t hlen = bar ? (size_t)(bar - ln) : strlen(ln);
    const char *tail = bar ? bar : "";
    char mtok[32];
    snprintf(mtok, sizeof(mtok), "|%d/%d", num, den);

    /* 查找已有 |old_num/old_den 并替换 */
    for (size_t i = 0; i + 2 < hlen; i++) {
        if (ln[i] == '|' && isdigit((unsigned char)ln[i + 1])) {
            size_t j = i + 1;
            while (j < hlen && isdigit((unsigned char)ln[j])) j++;
            if (j < hlen && ln[j] == '/' && j + 1 < hlen && isdigit((unsigned char)ln[j + 1])) {
                j++;
                while (j < hlen && isdigit((unsigned char)ln[j])) j++;
                size_t old_len = j - i;
                size_t new_len = strlen(mtok);
                /* 尽量维持 || 列位置不变:调整 || 前的尾部空格 */
                size_t head_new_len = hlen - old_len + new_len;
                char *hb = (char *)malloc(head_new_len + hlen + 16);
                memcpy(hb, ln, i);
                memcpy(hb + i, mtok, new_len);
                memcpy(hb + i + new_len, ln + j, hlen - j);
                hb[head_new_len] = '\0';
                if (bar) {
                    while (head_new_len > hlen && head_new_len > 0 && hb[head_new_len - 1] == ' ')
                        hb[--head_new_len] = '\0';
                    while (head_new_len < hlen) hb[head_new_len++] = ' ';
                    hb[head_new_len] = '\0';
                }
                char *res = (char *)malloc(head_new_len + strlen(tail) + 1);
                memcpy(res, hb, head_new_len);
                strcpy(res + head_new_len, tail);
                free(hb);
                return res;
            }
        }
    }
    /* 未包含旧拍号:在 '{' 后插入 "|num/den " */
    const char *lb = strchr(ln, '{');
    size_t ins = lb ? (size_t)(lb - ln + 1) : 0;
    char ins_str[40];
    snprintf(ins_str, sizeof(ins_str), " %s", mtok);
    size_t il = strlen(ins_str);
    size_t head_new_len = hlen + il;
    char *hb = (char *)malloc(head_new_len + hlen + 16);
    memcpy(hb, ln, ins);
    memcpy(hb + ins, ins_str, il);
    memcpy(hb + ins + il, ln + ins, hlen - ins);
    hb[head_new_len] = '\0';
    if (bar) {
        while (head_new_len > hlen && head_new_len > 0 && hb[head_new_len - 1] == ' ')
            hb[--head_new_len] = '\0';
    }
    char *res = (char *)malloc(head_new_len + strlen(tail) + 1);
    memcpy(res, hb, head_new_len);
    strcpy(res + head_new_len, tail);
    free(hb);
    return res;
}

static int cmd_remeter(int argc, char **argv) {
    if (argc < 5) {
        fprintf(stderr, "用法: tympTools remeter <文件> <组序号(1基)> <num/den> [-accu A] [-o 输出]\n");
        return 1;
    }
    const char *in_path = argv[2];
    int target_g = atoi(argv[3]);
    int num = 0, den = 0;
    if (target_g < 1 || !parse_meter_arg(argv[4], &num, &den)) {
        fprintf(stderr, "错误:无效组序号或拍号\n");
        return 1;
    }
    const char *out_path = in_path;
    int opt_accu = -1;
    for (int i = 5; i < argc; i++) {
        if (!strcmp(argv[i], "-accu") && i + 1 < argc) opt_accu = atoi(argv[++i]);
        else if (!strcmp(argv[i], "-o") && i + 1 < argc) out_path = argv[++i];
        else { fprintf(stderr, "错误:未知参数 %s\n", argv[i]); return 1; }
    }

    LineBuf lb;
    if (!lb_read(in_path, &lb)) return 1;

    int gno = 0, gstart = -1, gend = lb.n - 1;
    int prev_num = 4, prev_den = 4;
    for (int i = 0; i < lb.n; i++) {
        if (is_group_head_line(lb.items[i])) {
            gno++;
            int tn = 0, td = 0;
            if (extract_meter_from_head(lb.items[i], &tn, &td)) { prev_num = tn; prev_den = td; }
            if (gno == target_g) { gstart = i; break; }
        }
    }
    if (gstart < 0) {
        fprintf(stderr, "错误:未找到第 %d 组(共 %d 组)\n", target_g, gno);
        lb_free(&lb);
        return 1;
    }
    for (int i = gstart + 1; i < lb.n; i++) {
        if (is_group_tail_line(lb.items[i])) { gend = i; break; }
        if (is_group_head_line(lb.items[i])) { gend = i - 1; break; }
    }

    /* 保持列精度不变(accu = 每四分音符列数,默认从既有 #timestamp: 反推或 4) */
    int accu = opt_accu;
    if (accu <= 0) {
        int probe_bc = 0;
        if (gstart > 0 && parse_timestamp_line(lb.items[gstart - 1], NULL, &probe_bc, NULL)) {
            accu = probe_bc * prev_den / 4;
        } else {
            for (int i = gstart + 1; i <= gend; i++) {
                if (parse_timestamp_line(lb.items[i], NULL, &probe_bc, NULL)) {
                    accu = probe_bc * prev_den / 4; break;
                }
            }
        }
        if (accu <= 0) accu = 4;
    }
    if ((accu * 4) % den != 0) {
        fprintf(stderr, "警告:当前精度(每四分音符 %d 列)不能整除拍号分母 %d,标尺取整\n", accu, den);
    }
    int new_bc = (accu * 4) / den;
    if (new_bc <= 0) new_bc = 1;

    /* 更新组头拍号 */
    char *nh = replace_meter_in_head(lb.items[gstart], num, den);
    free(lb.items[gstart]);
    lb.items[gstart] = nh;

    /* 更新组前紧邻 #timestamp: 与组内全部 #timestamp: */
    int ts_cnt = 0;
    int scan_lo = (gstart > 0 && strstr(lb.items[gstart - 1], "#timestamp")) ? gstart - 1 : gstart;
    for (int i = scan_lo; i <= gend; i++) {
        int hw = 0, bc = 0, gc = 0;
        if (parse_timestamp_line(lb.items[i], &hw, &bc, &gc)) {
            char *nt = build_timestamp_line(hw, num, new_bc, gc);
            free(lb.items[i]);
            lb.items[i] = nt;
            ts_cnt++;
        }
    }

    int ok = lb_write(out_path, &lb);
    lb_free(&lb);
    if (!ok) return 1;
    printf("已修改第 %d 组拍号: %d/%d → %d/%d (精度保持每四分音符 %d 列, 每拍 %d 列, 更新 %d 条 #timestamp:) → %s\n",
           target_g, prev_num, prev_den, num, den, accu, new_bc, ts_cnt, out_path);
    return 0;
}

/* ---- 子命令 3: add-accomp ---- */
static int cmd_add_accomp(int argc, char **argv) {
    if (argc < 4) {
        fprintf(stderr, "用法: tympTools add-accomp <文件> <插入行号(1基)> [-id ID] [-name Name] [-oct N] [-rows 1|3] [-above N] [-short] [-o 输出]\n");
        return 1;
    }
    const char *in_path = argv[2];
    int at_line = atoi(argv[3]);
    const char *out_path = in_path;
    const char *id = "INST";
    const char *name = "Instrument";
    int oct = 4, nrows = 3, opt_above = 1, use_short = 0;
    for (int i = 4; i < argc; i++) {
        if (!strcmp(argv[i], "-id") && i + 1 < argc) id = argv[++i];
        else if (!strcmp(argv[i], "-name") && i + 1 < argc) name = argv[++i];
        else if (!strcmp(argv[i], "-oct") && i + 1 < argc) oct = atoi(argv[++i]);
        else if (!strcmp(argv[i], "-rows") && i + 1 < argc) nrows = atoi(argv[++i]);
        else if (!strcmp(argv[i], "-above") && i + 1 < argc) opt_above = atoi(argv[++i]);
        else if (!strcmp(argv[i], "-short")) use_short = 1;
        else if (!strcmp(argv[i], "-o") && i + 1 < argc) out_path = argv[++i];
        else { fprintf(stderr, "错误:未知参数 %s\n", argv[i]); return 1; }
    }
    if (nrows < 1) nrows = 1;
    if (nrows > 3) nrows = 3;
    if (opt_above < 1) opt_above = 1;
    if (opt_above > 4) opt_above = 4;

    LineBuf lb;
    if (!lb_read(in_path, &lb)) return 1;
    if (at_line < 1 || at_line > lb.n + 1) {
        fprintf(stderr, "错误:插入行号 %d 越界(允许 1..%d)\n", at_line, lb.n + 1);
        lb_free(&lb);
        return 1;
    }

    int chaBef = detect_head_width(&lb);
    char hbuf[160];
    if (use_short)
        snprintf(hbuf, sizeof(hbuf), "(-%s- >%d", id, oct);
    else
        snprintf(hbuf, sizeof(hbuf), "(Accomponiment:%s<%s; >%d", id, name, oct);

    int above_n = (nrows == 1) ? (opt_above > 1 ? opt_above : 0) : opt_above;
    int below_n = (nrows >= 3) ? 1 : 0;
    int total_rows = above_n + 1 + below_n;
    int refs_updated = shift_line_refs(&lb, at_line, total_rows);
    int idx = at_line - 1;
    int off = 0;
    for (int a = 0; a < above_n; a++) lb_insert(&lb, idx + (off++), make_padded_line("", chaBef, ""));
    lb_insert(&lb, idx + (off++), make_padded_line(hbuf, chaBef, ""));
    for (int b = 0; b < below_n; b++) lb_insert(&lb, idx + (off++), make_padded_line("", chaBef, ""));

    int ok = lb_write(out_path, &lb);
    lb_free(&lb);
    if (!ok) return 1;
    printf("已在第 %d 行插入 %d 行空伴奏(%s), 自动更新 %d 处 @lN 引用 → %s\n",
           at_line, total_rows, id, refs_updated, out_path);
    return 0;
}

/* ---- 子命令 4: add-harmony ---- */
static int cmd_add_harmony(int argc, char **argv) {
    if (argc < 4) {
        fprintf(stderr, "用法: tympTools add-harmony <文件> <插入行号(1基)> [-melody] [-oct N] [-rows 1|2|3|4] [-above N] [-o 输出]\n");
        return 1;
    }
    const char *in_path = argv[2];
    int at_line = atoi(argv[3]);
    const char *out_path = in_path;
    int is_melody = 0, oct = 0, nrows = 4, opt_above = 1;
    for (int i = 4; i < argc; i++) {
        if (!strcmp(argv[i], "-melody")) is_melody = 1;
        else if (!strcmp(argv[i], "-oct") && i + 1 < argc) oct = atoi(argv[++i]);
        else if (!strcmp(argv[i], "-rows") && i + 1 < argc) nrows = atoi(argv[++i]);
        else if (!strcmp(argv[i], "-above") && i + 1 < argc) opt_above = atoi(argv[++i]);
        else if (!strcmp(argv[i], "-o") && i + 1 < argc) out_path = argv[++i];
        else { fprintf(stderr, "错误:未知参数 %s\n", argv[i]); return 1; }
    }
    if (nrows < 1) nrows = 1;
    if (nrows > 4) nrows = 4;
    if (opt_above < 1) opt_above = 1;
    if (opt_above > 4) opt_above = 4;

    LineBuf lb;
    if (!lb_read(in_path, &lb)) return 1;
    if (at_line < 1 || at_line > lb.n + 1) {
        fprintf(stderr, "错误:插入行号 %d 越界(允许 1..%d)\n", at_line, lb.n + 1);
        lb_free(&lb);
        return 1;
    }

    int chaBef = detect_head_width(&lb);
    char hbuf[64];
    if (is_melody)
        snprintf(hbuf, sizeof(hbuf), ">%d", oct > 0 ? oct : 4);
    else if (oct > 0)
        snprintf(hbuf, sizeof(hbuf), "[/*Harmony*/ >%d", oct);
    else
        snprintf(hbuf, sizeof(hbuf), "[/*Harmony*/");

    int above_n = (nrows == 1) ? (opt_above > 1 ? opt_above : 0) : opt_above;
    int below_n = (nrows >= 4) ? 1 : 0;
    int lyric_n = (nrows >= 3) ? 1 : 0;
    int total_rows = above_n + 1 + below_n + lyric_n;
    int refs_updated = shift_line_refs(&lb, at_line, total_rows);
    int idx = at_line - 1;
    int off = 0;
    for (int a = 0; a < above_n; a++) lb_insert(&lb, idx + (off++), make_padded_line("", chaBef, ""));
    lb_insert(&lb, idx + (off++), make_padded_line(hbuf, chaBef, ""));
    if (below_n) lb_insert(&lb, idx + (off++), make_padded_line("", chaBef, ""));
    if (lyric_n) lb_insert(&lb, idx + (off++), make_padded_line("/*lyrics*/", chaBef, ""));

    int ok = lb_write(out_path, &lb);
    lb_free(&lb);
    if (!ok) return 1;
    printf("已在第 %d 行插入 %d 行空%s, 自动更新 %d 处 @lN 引用 → %s\n",
           at_line, total_rows, is_melody ? "旋律" : "和声", refs_updated, out_path);
    return 0;
}

static void print_usage(void) {
    fprintf(stderr,
        "tympTools —— .tymp 乐谱文件维护小工具 (rule_0_3.txt §9 / rule.md §1.5)\n"
        "用法:\n"
        "  tympTools add-group   <文件> [-t num/den] [-harm N] [-accomp M] [-accu A] [-w W] [-o 输出]\n"
        "  tympTools remeter     <文件> <组序号(1基)> <num/den> [-accu A] [-o 输出]\n"
        "  tympTools add-accomp  <文件> <插入行号(1基)> [-id ID] [-name Name] [-oct N] [-rows 1|3] [-short] [-o 输出]\n"
        "  tympTools add-harmony <文件> <插入行号(1基)> [-melody] [-oct N] [-rows 1|3] [-o 输出]\n");
}

int tymp_tool_run(int argc, char **argv) {
    if (argc < 2) { print_usage(); return 1; }
    if (!strcmp(argv[1], "add-group"))   return cmd_add_group(argc, argv);
    if (!strcmp(argv[1], "remeter"))     return cmd_remeter(argc, argv);
    if (!strcmp(argv[1], "add-accomp"))  return cmd_add_accomp(argc, argv);
    if (!strcmp(argv[1], "add-harmony")) return cmd_add_harmony(argc, argv);
    print_usage();
    return 1;
}

#ifndef TYMP_LIB_MODE
int main(int argc, char **argv) {
    return tymp_tool_run(argc, argv);
}
#endif /* TYMP_LIB_MODE */
