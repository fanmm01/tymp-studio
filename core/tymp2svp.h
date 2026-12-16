/* ============================================================================
 * tymp2svp.h —— 纯 ISO C99 Synthesizer V Studio 2 (.svp v196) 导出核心接口
 *
 * 零外部依赖，直接复用 core/tymp2musicXML.c 解析出的 TympParsedView 内存结构。
 * 支持独立 CLI (tymp2svp.exe) 与共享 C API，同时支持 --emit-payload-json
 * 供在线 sv2-realtime-bridge 复用同一套清洗管线。
 * ==========================================================================*/
#ifndef TYMP2SVP_H
#define TYMP2SVP_H

#include "tympImpl.h"
#include <stdint.h>

#define SV_QUARTER_BLICKS      705600000LL   /* 1 四分音符 = SV.QUARTER */
#define SV_COL16_BLICKS        176400000LL   /* 1 列 = 1/16 音符 */
#define SV_TICK60_BLICKS        11760000LL   /* 1 tick @ divisions=60 (整除 3/5/7) */
#define SV_MIDI480_BLICKS        1470000LL   /* 1 tick @ 480 PPQN */
#define SV_ORPHAN_REST_BLICKS  176400000LL   /* >120 ticks @ 480 PPQN 判定孤立 '-' */
#define SV_PHRASE_REST_BLICKS  352800000LL   /* >=240 ticks @ 480 PPQN 判定句首起音 */
#define SV_PRE_ONSET_BLICKS    198450000LL   /* -135 ticks @ 480 PPQN */
#define SV_POST_ONSET_BLICKS   110250000LL   /* +75 ticks @ 480 PPQN */
#define SV_DYN_LEAD_BLICKS     426300000LL   /* 290 ticks @ 480 PPQN 辅音前完成力度过渡 */

typedef struct {
    int64_t onset;          /* 精确 blicks 起点 */
    int64_t duration;       /* 精确 blicks 时值 (>0) */
    int     pitch;          /* MIDI 0..127 (C4 = 60) */
    int     is_extend;      /* 1 = 元音延音 '-' */
    int     tie_start;      /* 原始 tie_start */
    int     tie_stop;       /* 原始 tie_stop */
    int     seq;            /* 稳定排序键 */
    int     src_col;        /* 原始列号 */
    char    lyrics[128];    /* 清洗后的 UTF-8 歌词 */
    char    phonemes[64];   /* v1.5 显式音素覆盖(如 [p:sh i]) */
    char    ruby[64];       /* v1.5 原始读音注释(如 cháng / yue:sam1) */
    char    uuid[37];
} SvpNote;

typedef struct {
    int64_t blick;
    double  value;
} SvpPoint;

typedef struct {
    SvpPoint *pts;
    int       n, cap;
} SvpCurve;

typedef struct {
    int   index;            /* 0-based 小节号 */
    int   numerator;
    int   denominator;
} SvpMeter;

typedef struct {
    int64_t position;       /* 精确 blicks */
    double  bpm;
} SvpTempo;

typedef struct {
    int         work_idx;           /* 目标作品 (0-based) */
    int         vocals_only;        /* 1 = 仅导出旋律与和声; 0 = 全部有音高声部 */
    const int  *track_indices;      /* 指定声部下标数组 (NULL 表示按 vocals_only) */
    int         n_track_indices;
    int         auto_expr;          /* 1 = 生成呼吸/起音/滑音自动化曲线 */
    int         chord_pick_bottom;  /* 0 = 同刻和弦取最高音; 1 = 取最低音 */
    int         emit_payload_only;  /* 1 = 输出供 sv2-realtime-bridge 复用的精简 JSON */
    const char *language;           /* "mandarin" | "cantonese" | "english" | "japanese" */
    const char *orphan_lyric;       /* 休止后孤立 '-' 替换词, 缺省 "啊" */
    const char *empty_lyric;        /* 缺词音符占位词, 缺省中文 "啊" / 英文 "la" */
    const char *ref_mid_path;       /* 可选: MuseScore 4 参考 MIDI 路径 */
    uint64_t    uuid_seed;          /* 非 0 时生成确定性 UUID v4 (便于回归测试) */
} SvpExportOpts;

/* 溢出安全的精确整数乘除: floor(num * mul / den), 纯 ISO C99 无需 __int128 */
int64_t svp_mul_div_i64(int64_t num, int64_t mul, int64_t den);

/* 纯 C SMF Meta 0x51 Set Tempo 读取器 (返回 0 成功, 非 0 失败) */
int svp_load_midi_tempo_map(const char *mid_path, SvpTempo **out_tempos, int *out_n);

/* 清洗 UTF-8 歌词 (剥离中/英文标点, 保留 '-' / '+') */
void svp_clean_lyric_utf8(const char *src, char *dst, size_t dst_sz);

/* 主导出入口: 将已解析的 TympParsedView 直接写出为 SV2 version:196 UTF-8 JSON */
int tymp_export_svp_view(const TympParsedView *view, const SvpExportOpts *opts, FILE *out);

/* 文件/标准流入口封装: in_path="-" 读 stdin, out_path="-" 写 stdout */
int tymp_file_to_svp(const char *in_path, const char *out_path, const SvpExportOpts *opts);

#endif /* TYMP2SVP_H */
