#ifndef TYMP_IMPL_H
#define TYMP_IMPL_H
/* ============================================================================
 * tymp → MusicXML 转换器:实现内部类型
 * 依据 tymp2musicxml_实现方案.md(§5.2 的落地版)
 * ==========================================================================*/
#include "tymp.h"

/* ---------------- 行角色 ---------------- */
typedef enum {
    ROW_META = 0,
    ROW_GROUP_HEAD,
    ROW_GROUP_TAIL,
    ROW_TIMESTAMP,
    ROW_CHORD,
    ROW_LYRIC,
    ROW_NUMERIC,
    ROW_AUX,
    ROW_BLANK,
    ROW_COMMENT
} RowRole;

/* ---------------- 行 ---------------- */
typedef struct {
    char *head;      /* 元数据区(|| 之前) */
    char *music;     /* 乐曲区(|| 之后) */
    int   lineno;    /* 文档总行号(1 基) */
    int   head_len;  /* head 的显示长度(用于对齐诊断) */
    int   role;      /* RowRole */
    int   voice_idx; /* 若为 ROW_NUMERIC, 对应 ctx.voices 下标; 否则 -1 */
    int   owner_voice_idx; /* 若为 ROW_AUX / ROW_LYRIC, 归属声部下标; 否则 -1 */
    int   group_idx; /* 所属组下标; 组外为 -1 */
    int   pipe_spans[64][2]; /* 行内 | / \ 段落列区间 [start, end) */
    int   n_pipe_spans;
} Row;

/* ---------------- 特殊表记定义 ---------------- */
typedef struct {
    char  name[8];        /* 标记名(不含参数部分) */
    char  param;          /* 参数名(如 'V');0 = 非参数化 */
    int   kind;           /* 1..6 */
    int   chord_relative; /* ⑤ r */
    int   voicing_g;      /* ⑥ g */
    char *content;        /* 引号 / 括号内原文 */
    int   n_units;        /* 按 _ 切分后的单位数 */
    int   has_fixed_acc;  /* 定义尾部带 @[...] 标记变音 */
    int   fixed_alter[8]; /* 标记级固定变音(1..7) */
    char  scope_id[64];   /* 非空 = 仅限该乐器 ID 作用域;空 = 全局 */
    int   def_line;       /* 定义所在 1-based 文档行号 */
} MarkDef;

/* ---------------- 和弦(和弦行条目) ---------------- */
typedef struct {
    int  col;
    int  group_idx;       /* 所属组，用于按组输出和弦状态 */
    int  src_line;        /* 和弦行 1-based 文档行号 */
    char raw[48];         /* 原文 token */
    char root;
    int  root_alter;
    char quality[24];
    int  bass_n;          /* >0: _转位数字低音 */
    int  bass[8];
    int  has_slash_bass;  /* >0: /Bass 斜杠低音(如 C/E, Am7/G, D/F#) */
    char slash_root;      /* 解析前原始斜杠低音字母 */
    int  slash_alter;     /* 解析前原始斜杠低音升降 */
    char bass_step;       /* 最终低音字母(含 _转位 或 /Bass 按调号消解后固化) */
    int  bass_alter;
    int  is_none;         /* "-" */
    int  is_minor, has_seventh, is_maj7, is_dim, is_aug;
    int  is_full_dim7;    /* dim7/o7 = 全减七(0,3,6,9); m7b5/ø7/min7 = 半减七(0,3,6,10) */
    int  is_power;        /* 5 / omit3 */
    int  is_sus2, is_sus4, is_add9, has_sixth, has_ninth;
    int  has_eleventh, has_thirteenth;
    int  fifth_alter;     /* -1=b5, 0=P5, +1=#5 */
    int  ninth_alter;     /* -1=b9, 0=nat9, +1=#9 */
    int  eleventh_alter;  /* 0=P11, +1=#11 */
    int  thirteenth_alter;/* -1=b13, 0=nat13 */
    int  has_add2, has_add4, has_add11, add11_alter;
    int  is_alt;          /* 7alt / alt */
} Chord;

/* ---------------- 装饰音 / 演奏记号 (v1.5) ---------------- */
enum {
    TYMP_GRACE_NONE         = 0,
    TYMP_GRACE_ACCIACCATURA = 1, /* |g...  短倚音(带斜杠) */
    TYMP_GRACE_APPOGGIATURA = 2, /* |ga... 长倚音 */
    TYMP_GRACE_AFTER        = 3  /* |gp... 后倚音 */
};
enum {
    TYMP_ORN_TRILL    = 1U << 0,
    TYMP_ORN_MORDENT  = 1U << 1,
    TYMP_ORN_IMORDENT = 1U << 2,
    TYMP_ORN_TURN     = 1U << 3,
    TYMP_ORN_ITURN    = 1U << 4,
    TYMP_ORN_ARP_UP   = 1U << 5,
    TYMP_ORN_ARP_DOWN = 1U << 6,
    TYMP_ORN_GLISS    = 1U << 7,
    TYMP_ORN_STACCATO = 1U << 8,
    TYMP_ORN_TENUTO   = 1U << 9,
    TYMP_ORN_ACCENT   = 1U << 10,
    TYMP_ORN_MARCATO  = 1U << 11
};
typedef struct {
    int  degree;     /* 1..8 或 300(绝对音) */
    char step;       /* A~G */
    int  alter;      /* -2..2 */
    int  octave;     /* 0..9 */
    int  oct_delta;  /* 相对八度偏移 (' * .) */
    int  acc_mode;   /* -2..+2 变音偏移 */
    int  is_natural; /* 1=显式 ~ 还原至调内自然音 (不再与 ++=+2 冲突) */
} GraceNote;

/* ---------------- 音符 ---------------- */
typedef struct {
    int  col;             /* 乐曲区起点列 */
    int  dur;             /* 时值(列) */
    int  dur_tick;        /* 时值(tick,>0 时优先使用;用于连音/等分非整列时值) */
    int  dur_num, dur_den; /* 精确时值分数(@60 tick 基准;den>1 表示非整数 tick) */
    int  grp_id, grp_ord;  /* 精确时值差分组身份:同组音按 ord 做累计差分 */
    int  pct;              /* 0=非%/%% 1=单%组(头宽1) 2=双%%组(头宽2) */
    int  tuplet_pos;       /* 0=无 1=start 2=stop 3=both(输出 <notations><tuplet>) */
    int  mark_anchor;      /* 标记展开音:锚点按调用点重置语义(物化模拟用) */
    int  type_cols;       /* 音符型列宽(>0 时优先;连音音为 normal-type 对应的列数) */
    int  is_rest;
    int  seq;             /* 推入顺序(同列排序的稳定键) */
    char step;            /* A~G */
    int  alter;           /* -2..2 */
    int  octave;          /* 科学音高八度(C4 = 中央 C) */
    int  source_degree;   /* 原始简谱级数(鼓组/无音高显示映射) */
    char src_sym;         /* 解析时音区记号(0/1/2;-1=不参与重解析) */
    int  extra_oct;       /* 机动符号同向叠置的额外八度偏移(如 '' → +1) */
    int  src_acc;         /* 解析时后缀变音(不含固定变音) */
    int  hold_limit;      /* Exclusive end column for an explicit sustain chain. */
    int  src_fixed_alter; /* 解析时刻该音级的固定变音快照(rechain 不被行尾覆盖) */
    int  clear_fixed;     /* 显式 ~ 还原记号: 阻止后续机动行 |@[...] 覆写本音变音 */
    int  src_oct_base;    /* 若 >0,表示从此音起谱内 >N 重置了音区基准 */
    int  no_lyric;        /* 大跨度裸括号 (...) 内不分配歌词 */
    int  is_chord;        /* 与前一音同刻 */
    int  tie_start, tie_stop;
    int  dot;
    int  tm_actual, tm_normal;   /* 连音 */
    char *lyric;
    char *lyric_ruby;     /* v1.5 读音注释(内联 字[ruby], 不占歌词格) */
    int  tie_lyric;
    GraceNote graces[8];  /* v1.5 倚音簇(最多 8 音) */
    int  n_graces;
    int  grace_kind;      /* TYMP_GRACE_* */
    unsigned int ornament_mask; /* TYMP_ORN_* 位掩码 */
    int  trill_alter;     /* 颤音上方音变音: 0=调内, +1=升, -1=降, 2=还原 */
    int  src_line;        /* 溯源: 1-based 物理行号 */
    int  src_col_plus1;   /* 溯源: >0 表示 0-based 源码列+1; 0=同 col; -1=合成延音片 */
    int  origin_kind;     /* 0=直写 1=标记展开 2=@lN复制 3=@lN^±M平行和声 4=等号段 */
    char aux_marks[8];    /* 施加在该音符上的机动符号列表(供 Compact 模式徽章) */
    int  n_aux_marks;
} Note;

/* ---------------- 声部 ---------------- */
typedef struct {
    char *id, *name_en, *name_zh;
    char *xml_id;          /* 当前作品最终使用的唯一 MusicXML part id */
    int   program;
    int   kind;           /* InsKind */
    int   unpitched;
    char  display_step;
    int   display_octave;
    int   drum_keys[8];   /* 鼓组简谱 1..8 → GM percussion key */
    Note *notes; int n, cap;
    int   row_no;         /* 声部内的数字行序(1 起) */
    int   is_melody, is_harmony;
    int   is_accomp;      /* 位于第二个 #timestamp: 之后的伴奏区 */
    char  proto_id[16];   /* 匹配到的 InstrumentPrototype.base_id(用于谱号/移调) */
    int   octave_base;    /* 音区锚点:首音所在八度 */
    int   shift_oct;      /* 持续音区偏移(八度):由 . * ' 标记改变,到反向标记为止 */
    int   anchor_oct;     /* 逐音推进的八度锚点 */
    char  anchor_step;
    int   has_anchor;
    int   fixed_alter[8]; /* 声部级固定变音 */
    int   tie_pending;    /* 跨小节/跨组未完成延音线 */
    int   emit_floor;     /* 当前标记展开可回写的最早 Note 下标 */
    int   src_line;       /* 1-based 物理行号 */
    int   group_idx;      /* 所属组下标 */
    int   work_idx;       /* 所属作品下标 */
    int   aux_above[32];  /* 上方紧邻机动行号(1-based, 由近到远) */
    int   n_aux_above;
    int   aux_below[32];  /* 下方紧邻机动行号(1-based, 由近到远) */
    int   n_aux_below;
    int   lyric_lines[16];/* 归属歌词行号(1-based) */
    int   n_lyric_lines;
} Voice;

/* ---------------- 速度模式与方向速度种类 (v1.4) ---------------- */
enum {
    TYMP_TEMPO_MODE_QUARTER  = 0, /* |vb: 恒为四分音符 */
    TYMP_TEMPO_MODE_RELATIVE = 1  /* |vbr: 3/8倍数拍为附点四分，其余为四分 */
};
enum {
    TYMP_DIR_TEMPO_NONE  = 0,
    TYMP_DIR_TEMPO_VB    = 1,      /* |vbX */
    TYMP_DIR_TEMPO_VBR   = 2,      /* |vbrX */
    TYMP_DIR_TEMPO_VS    = 3,      /* |vsA-B */
    TYMP_DIR_TEMPO_VR    = 4,      /* |vr / |vb / |a tempo */
    TYMP_DIR_TEMPO_RIT   = 5,      /* |rit / |vi- */
    TYMP_DIR_TEMPO_RALL  = 6,      /* |rall */
    TYMP_DIR_TEMPO_ACCEL = 7,      /* |accel / |vi+ */
    TYMP_DIR_TEMPO_VE    = 8       /* |ve (锁定当前渐变速为新稳态) */
};

static inline int tymp_is_compound_3_8(int beats, int beat_type) {
    return beat_type == 8 && beats >= 3 && (beats % 3) == 0;
}

/* ---------------- 组状态 ---------------- */
typedef struct {
    int   beats, beat_type;
    int   fifths;
    int   is_minor;
    char  key_root;
    int   key_alter;
    int   fixed_alter[8];
    int   chord_follow;
    double tempo;
    int   tempo_valid;
    int   tempo_mode;       /* TYMP_TEMPO_MODE_* */
    int   head_tempo_kind;  /* 当前组头显式速度记号类型 TYMP_DIR_TEMPO_* (每次解析组头前清零) */
    double head_raw_tempo;  /* 组头 |vbX / |vbrX 原始数值 */
    double head_ratio_a;    /* 组头 |vsA-B 分子 A */
    double head_ratio_b;    /* 组头 |vsA-B 分母 B */
    char  tuning[6][4];
    int   tuning_valid;
    MarkDef *defs; int ndefs, defcap;
    Chord   *chords; int nchords, chordcap;
    char  voic_name[128][16];
    char  voic_fret[128][12];
    int   voic_col[128];  /* 把位定义生效列(后定义仅推翻该列及之后) */
    int   nvoic;          /* 和弦把位表(④类/{D/200232}) */
    int   accu;           /* 每拍列数 */
} GroupState;

/* ---------------- 一行扫描出的段 ---------------- */
typedef enum {
    SEG_EVENT,     /* 音符 / 休止 / 标记调用 / = 段 */
    SEG_PIPE,      /* | 起始段 */
    SEG_BACK,      /* \ 起始段 */
    SEG_COPY       /* @lN */
} SegKind;

typedef struct {
    SegKind kind;
    int  col;          /* 段起始列 */
    int  end;          /* 段结束列(不含) */
    char *text;        /* 段原文 */
    /* 事件额外信息 */
    int  ev_kind;      /* 见 EV_* */
    int  degree, alter, rest;
    int  mark_idx;     /* 标记调用:定义下标;-1 非标记 */
    char *mark_arg;    /* 参数化调用的实参 */
    int  chord_body;   /* {..} 的起始 */
} Seg;

enum { EV_NOTE = 0, EV_REST, EV_MARK, EV_EQ, EV_CHORD, EV_TUPLET, EV_NOTE_PAREN };

/* ---------------- 上下文 ---------------- */
typedef struct {
    GroupState gs;                 /* 当前组状态(跨组携带) */
    Voice *voices; int nvoices, vcap;   /* 全曲声部 */
    int   accu;
    const char *src_path;
    int   opt_nolyrics;
    int   opt_verbose;
} Ctx;

/* ---------------- 跨模块共享时间轴/方向/诊断/视图 ---------------- */
typedef struct {
    int start_col;          /* 段起始列(段内首音符列) */
    int mcols, beats, beat_type, fifths, is_minor;
    char key_root;          /* v1.5 调根音字母(A~G) */
    int  key_alter;         /* v1.5 调根音升降(-1/0/+1) */
    int  chord_follow;      /* v1.5 和弦是否随调号移调 */
    double tempo; int tempo_valid;
    double raw_tempo;       /* 组头显式 |vbX / |vbrX 原始数值 */
    double display_tempo;   /* 展示节拍器数值 (3/8倍数拍 |vbr 为附点四分 BPM，其余为四分 BPM) */
    int tempo_dotted;       /* 1 = 附点四分 (♩.), 0 = 四分 (♩) */
    int tempo_mode;         /* TYMP_TEMPO_MODE_* */
    int head_tempo_kind;    /* TYMP_DIR_TEMPO_* */
    double ratio_a;         /* 组头 |vsA-B 的 A */
    double ratio_b;         /* 组头 |vsA-B 的 B */
    int measure_base;       /* 段起始作品内小节号(0 基) */
    int bar_origin_col;     /* 所属拍号小节网格的起点列(纯中途转调复用前段小节网格) */
    int bar_measure_base;   /* 所属拍号小节网格的起始小节号 */
    int key_only;           /* 1 = 仅调号变化(不重置小节线/不插入假休止) */
    int seg_group;
    int work;               /* 所属作品(隔离多作品时间轴) */
    int accu;               /* 每拍列数 (16 / beat_type) */
} TimeSeg;

typedef struct {
    int col;
    int kind;        /* 1=tempo 2=words 3=dynamics 4=wedge 5=fermata */
    char text[32];
    double tempo;           /* 规范四分音符 BPM */
    double raw_tempo;       /* |vbX / |vbrX 原始数值 */
    double display_tempo;   /* 展示节拍器数值 */
    int tempo_dotted;       /* 1 = 附点四分 (♩.), 0 = 四分 (♩) */
    int tempo_kind;         /* TYMP_DIR_TEMPO_* */
    double ratio_a;         /* |vsA-B 的 A */
    double ratio_b;         /* |vsA-B 的 B */
    int level;
    int work;        /* 所属作品(隔离多作品方向记号) */
    int scope;       /* 0=全局(组尾/速度/延音) 1=仅旋律/和声(组头力度) 2=指定声部行 */
    int part_row;    /* scope==2 时的目标文档行号 */
} DirEv;

typedef struct {
    int  severity;   /* 0=info 1=warning 2=error */
    int  line;       /* 1-based, 0=未知 */
    int  col;        /* 0-based, -1=未知 */
    char code[32];
    char message[256];
} TympDiag;

typedef struct {
    int index;
    int work;
    int head_line;
    int tail_line;
    int accomp_split_line;
} TympGroupInfo;

typedef struct {
    const Ctx           *ctx;
    const Row           *rows;
    int                  nlines;
    int                  head_width;
    const TympGroupInfo *groups;
    int                  ngroups;
    const TimeSeg       *segs;
    int                  nsegs;
    const DirEv         *dirs;
    int                  ndirs;
    const char         (*work_titles)[256];
    const char         (*work_authors)[256];
    int                  nworks;
    const int           *work_ch_start;
    const int           *work_ch_end;
    const MarkDef       *all_marks;
    int                  n_all_marks;
    double               parse_ms;
} TympParsedView;

typedef int (*TympParseHook)(const TympParsedView *view, void *userdata);

/* ============================ tympUtils.c ============================ */
char  *dup_str(const char *s);
void   strip_crlf(char *line);
void   strip_trailing_spaces(char *line);
char **read_all_lines(const char *path, int *n, int **linenos);
char **read_lines_from_mem(const char *buf, size_t len, int *n, int **linenos);
void   tymp_write_json_str(FILE *fp, const char *s);
void   tymp_diag_clear(void);
void   tymp_diag_push(int severity, int line, int col, const char *code, const char *msg);
const TympDiag *tymp_diag_data(int *out_n);
extern int g_diag_line;    /* 当前正在解析的 1-based 文档行号 */
extern int g_collect_diag; /* 1 = 收集诊断到数组 */
int    find_metadata_end(const char *line);      /* 返回 || 之后的起始列(-1 = 无) */
int    tymp_is_comment_only_line(const char *line); /* v1.5 整行 // 或非 lyrics 块注释 */
char  *tymp_strip_comments_preserve_cols(const char *s, int keep_magic_lyrics); /* v1.5 剥离注释保列对齐 */
const char *find_lyric_ctl(const char *s);       /* 歌词控制前缀 *l 定位(无则 NULL) */
int    col_is_cjk(const char *s);                /* UTF-8 首字符是否 CJK */
int    utf8_len_of(const char *s);

int    key_to_fifths(char root, int alter);
void   degree_to_step(const GroupState *g, int degree, int alter,
                      char *step, int *alter_out);
void   degree_to_step_oct(const GroupState *g, int degree, int alter,
                         char *step, int *alter_out, int *oct_out);
int    step_is_diatonic(int fifths, char step, int alter);
int    resolve_octave(char prev_step, int prev_oct, char step, int *oct, int shift);
int    resolve_letter_octave(char prev_step, int prev_oct, char step, int *oct);
/* 音区表(rule_0_3.txt 第 11 节,唯一规范):next_solm 简谱级数(可含 8, 严格等价于 1');
 * sym: 0=无 1='.' 2='*'/'';acc = 附加变音;返回落点 step/alter/oct */
void   shift_to_sym_extra(int sh, int *out_sym, int *out_extra);
int    sym_extra_to_shift(int sym, int extra);
int    octave_lookup_shift(Voice *v, const GroupState *g, int next_solm, int sh, int acc,
                           char *step, int *alter, int *oct);
int    octave_lookup(Voice *v, const GroupState *g, int next_solm, int sym, int acc,
                     char *step, int *alter, int *oct);
int    solm_from_step(const GroupState *g, char step);   /* 字母 → 调内唱名 1..7 */

int    parse_timesig_strict(const char *tok, int *out_n, int *out_d);
int    parse_timesig_is_frac(const char *tok, int *out_n, int *out_d);
void   parse_timesig(const char *tok, GroupState *g);
int    tymp_is_keyspec_token(const char *tok);   /* v1.5 严格校验 |=K / |1=K 调号记号 */
void   parse_keyspec(const char *tok, GroupState *g);
int    parse_tempo_mark(const char *tok, GroupState *g);
int    parse_tempo_ratio_mark(const char *tok, double *out_a, double *out_b);
void   parse_tuning(const char *tok, GroupState *g);
void   parse_fixed_acc(const char *tok, GroupState *g);
int    parse_dynamic_level(const char *tok);     /* |sN / |ppp → 级别;0 = 非力度 */

int    parse_mark_def(const char *s, int *end_col, MarkDef *out);
void   add_mark_def(GroupState *gs, const MarkDef *d);
int    find_mark_def(const GroupState *gs, const char *name, int namelen, int want_param);
int    find_mark_def_scoped(const GroupState *gs, const char *name, int namelen,
                            int want_param, const char *scope_id);

void   parse_chord_token(const char *s, int col, Chord *out);
int    is_valid_chord_token(const char *s, int *is_real_chord);
const char *chord_musicxml_kind(const Chord *c);
void   chord_write_musicxml_degrees(FILE *fp, const Chord *c);
int    chord_bass_resolve(const Chord *c, const GroupState *gs, char *step, int *alter);
/* 构造和弦按转位旋转后的内音列(返回内音数 3..4;供标记展开与 @lN^±M 平行和声共用) */
int    chord_build_tones(const Chord *c, const GroupState *gs, char steps[4], int alters[4]);
/* 平行和声(rule_0_3 v0.3.1 #2):若 (step,alter) 是 c 的和弦内音则按和弦诸音取音,返回 1;否则返回 0 */
int    chord_parallel_tone(const Chord *c, const GroupState *gs, const int fixed_alter[8],
                           char src_step, int src_alter, int src_oct, int M,
                           char *out_step, int *out_alter, int *out_oct);
const char *voicing_lookup(const GroupState *gs, const Chord *c);
const char *voicing_lookup_at(const GroupState *gs, const Chord *c, int col, char dyn_buf[16]);
void   add_voicing(GroupState *gs, const char *name, const char *frets);
void   add_voicing_at(GroupState *gs, const char *name, const char *frets, int col);

/* 把一个标记定义的内容展开为音符序列(追加到 voice);
 * ovr_bass/ovr_bass_n: H_6/H_46 覆盖低音位置(0=无);
 * call_deg_acc[8]/call_let_acc[7]: x@|3-6- / x@|E-A- 临时绝对变音(可 NULL) */
void   expand_mark(const MarkDef *d, const Chord *chord, const GroupState *gs,
                   int start_col, int span_cols, Voice *v, int us_cell);
void   expand_mark_ex(const MarkDef *d, const Chord *chord, const GroupState *gs,
                      int start_col, int span_cols, Voice *v, int us_cell,
                      const int *ovr_bass, int ovr_bass_n,
                      const int *call_deg_acc, const int *call_let_acc);
/* 解析临时绝对变音串(如 3-6-7-4+ 或 E-A-B-F+) */
void   parse_temp_acc_list(const char *s, int deg_acc[8], int let_acc[7]);

/* 追加音符到声部 */
void   voice_push(Voice *v, Note nt);
void   voice_push_mark(Voice *v, Note nt);   /* 标记展开音(锚点按调用点重置) */
int    next_grp_id(void);    /* 精确时值差分组 ID 生成器 */
void   reset_grp_id(void);   /* 重置精确时值差分组 ID(供可重入库模式) */
/* 标记名字符判定(字母且不含 A~G) */
int    is_mark_letter(char c);
int    step_to_index(char step);
void   midi_to_step_oct(int midi, int prefer_flat, char *step, int *alter, int *oct);

/* ============================ tymp2musicXML.c ============================ */
extern int g_verbose;      /* -v 诊断开关(tympUtils.c 告警共用) */
int    tymp2musicxml(const char *src, const char *dst, int nolyrics);
int    tymp_parse_with_hook(const char *src_path, const char *mem_text, size_t mem_len,
                            int nolyrics, TympParseHook hook, void *userdata);
int    tymp_emit_json_ast_stream(const TympParsedView *view, FILE *out);
void   tymp_emit_instruments_json(FILE *out);
void   tymp_reset_parser_globals(void);
void   tymp_set_nodump(int nodump);

/* ============================ 可重入库入口 (TYMP_LIB_MODE / WASM) ============================ */
int    tymp_musicxml_to_tymp_file(const char *in_path, const char *out_path, const char *parts, int verbose);
int    tymp_tool_run(int argc, char **argv);
int    tymp_newfile_generate(const char *out_path, const char *title, const char *author,
                             const char *keyroot, int num, int den, double speed,
                             int numofHarm, int numofAcco, int numofLines, int accuracy);

#endif /* TYMP_IMPL_H */
