/**
 * Real-time Cantonese 0243 Tone-Melody Alignment (粵語協音 / 倒字 / 入聲過長) linter.
 * Implements the 9-tone/6-tone -> 0243 rules using `hanzi_jyutping.bin` + inline/sidecar ruby overrides:
 *   - Tone 1 (陰平 / 高陰入, 55) -> 4
 *   - Tone 2 (陰上, 35)          -> 2->4 (rising, avg 3.0)
 *   - Tone 3 (陰去 / 中陰入, 33) -> 3
 *   - Tone 4 (陽平, 21)          -> 0
 *   - Tone 5 (陽上, 23)          -> 0->2 (rising, avg 1.0)
 *   - Tone 6 (陽去 / 陽入, 22)   -> 2
 */
import type { AstResponse, LyricPronunciation } from '../api/types';
import { getBeatMetrics, colToMeasureBeat } from './beatNavigation';
import { noteSourceCol } from './auxTransaction';
import { parseHanziJyutpingBin, type HanziJyutpingTable } from '../svs/multiLangPhonemizer';

export interface CantoneseToneIssue {
  id: string;
  voiceIdx: number;
  voiceName: string;
  line: number;
  col: number;
  measure: number;
  beat: number;
  lyric: string;
  jyutping: string;
  toneNum: number;     // 1..6
  tone0243: number;    // 0, 1, 2, 3, 4
  isRising: boolean;
  isChecked: boolean;
  severity: 'error' | 'warning';
  code: 'YUE_CONFLICT' | 'YUE_RISING_DROP' | 'YUE_UNISON_JUMP' | 'YUE_WIDE_FLAT' | 'YUE_CHECKED_LONG';
  deltaSt: number;
  deltaTone: number;
  message: string;
  suggestion: string;
}

interface ToneSpec {
  val: number;
  startVal: number;
  endVal: number;
  rising: boolean;
  label: string;
}

const TONE_0243_MAP: Record<number, ToneSpec> = {
  1: { val: 4, startVal: 4, endVal: 4, rising: false, label: '4 (陰平/高陰入)' },
  2: { val: 3, startVal: 2, endVal: 4, rising: true, label: '2→4 (陰上)' },
  3: { val: 3, startVal: 3, endVal: 3, rising: false, label: '3 (陰去/中陰入)' },
  4: { val: 0, startVal: 0, endVal: 0, rising: false, label: '0 (陽平)' },
  5: { val: 1, startVal: 0, endVal: 2, rising: true, label: '0→2 (陽上)' },
  6: { val: 2, startVal: 2, endVal: 2, rising: false, label: '2 (陽去/陽入)' },
};

let cachedJyutpingTable: HanziJyutpingTable | null = null;
let loadingPromise: Promise<HanziJyutpingTable | null> | null = null;

export function setCantoneseLintTable(table: HanziJyutpingTable | null): void {
  cachedJyutpingTable = table;
}

export function getLoadedCantoneseLintTable(): HanziJyutpingTable | null {
  return cachedJyutpingTable;
}

export async function ensureCantoneseLintTableLoaded(): Promise<HanziJyutpingTable | null> {
  if (cachedJyutpingTable) return cachedJyutpingTable;
  if (!loadingPromise) {
    loadingPromise = fetch('/svs/hanzi_jyutping.bin')
      .then((r) => (r.ok ? r.arrayBuffer() : null))
      .then((ab) => {
        if (!ab) {
          loadingPromise = null;
          return null;
        }
        cachedJyutpingTable = parseHanziJyutpingBin(ab);
        return cachedJyutpingTable;
      })
      .catch(() => {
        loadingPromise = null;
        return null;
      });
  }
  return loadingPromise;
}

export function parseJyutpingSyllable(raw: string): { syllable: string; tone: number; isChecked: boolean } | null {
  let clean = (raw || '').trim().toLowerCase();
  if (!clean) return null;
  const colon = clean.indexOf(':');
  if (colon >= 0) {
    const pref = clean.slice(0, colon).trim();
    if (pref !== 'yue' && pref !== 'cantonese' && pref !== 'jyutping') return null;
    clean = clean.slice(colon + 1).trim();
  }
  const m = /^([a-z]+)([1-6])$/.exec(clean);
  if (!m) return null;
  const base = m[1];
  const tone = Number(m[2]);
  const isChecked = /[ptk]$/.test(base);
  return { syllable: `${base}${tone}`, tone, isChecked };
}

function resolveJyutping(
  lyric: string,
  ruby: string | null | undefined,
  table: HanziJyutpingTable | null
): { syllable: string; tone: number; isChecked: boolean } | null {
  if (ruby) {
    const parsed = parseJyutpingSyllable(ruby);
    if (parsed) return parsed;
  }
  const clean = (lyric || '').replace(/[\s,.;:!?()[\]{}'"，。、？！：；（）【】「」『』《》…—～·-]+/g, '');
  if (!clean) return null;
  if (table) {
    for (const ch of clean) {
      const jp = table.lookupChar(ch);
      if (jp) {
        const parsed = parseJyutpingSyllable(jp);
        if (parsed) return parsed;
      }
    }
  }
  return null;
}

function targetToneHint(prevTone0243: number, deltaSt: number): string {
  if (deltaSt >= 2) {
    const want = prevTone0243 <= 0 ? '2/3/4 (第6/3/1/2聲)' : prevTone0243 <= 2 ? '3/4 (第3/1/2聲)' : '4 (第1聲)';
    return `旋律上行 +${deltaSt} 半音，建議換用更高聲調 ${want}，或將此音下調旋律`;
  }
  if (deltaSt <= -2) {
    const want = prevTone0243 >= 4 ? '0/2/3 (第4/6/3聲)' : prevTone0243 >= 3 ? '0/2 (第4/6聲)' : '0 (第4聲)';
    return `旋律下行 ${deltaSt} 半音，建議換用更低聲調 ${want}，或微調旋律上行`;
  }
  return '建議微調用字聲調或旋律音高以改善協音';
}

/**
 * Runs real-time Cantonese 0243 tone-melody lint over vocal voices in `ast`.
 */
export function lintCantoneseScore(
  ast: AstResponse | null,
  table: HanziJyutpingTable | null,
  options?: {
    pronunciations?: readonly LyricPronunciation[];
    voiceIdxFilter?: number | null;
    workIdx?: number;
  }
): CantoneseToneIssue[] {
  if (!ast) return [];
  const rubyByKey = new Map<string, string>();
  for (const p of options?.pronunciations ?? []) {
    if (p.ruby?.trim()) {
      rubyByKey.set(`${p.voiceLine}:${p.slot}`, p.ruby.trim());
    }
  }

  const issues: CantoneseToneIssue[] = [];
  for (const v of ast.voices ?? []) {
    if (v.kind !== 0) continue;
    if (options?.workIdx !== undefined && v.workIdx !== options.workIdx) continue;
    if (options?.voiceIdxFilter !== undefined && options.voiceIdxFilter !== null && v.index !== options.voiceIdxFilter) {
      continue;
    }

    // Keep tieStop notes (only exclude rests and secondary chord tones) so tied/melisma syllables
    // accumulate full duration without causing false phrase resets!
    const sortedNotes = [...(v.notes ?? [])]
      .filter((n) => !n.isRest && !n.isChord && n.midi > 0)
      .sort((a, b) => a.col - b.col);

    interface SylEvent {
      col: number;
      endCol: number;
      midi: number;
      measure: number;
      beat: number;
      durBeats: number;
      checkedReported: boolean;
      lyric: string;
      jp: { syllable: string; tone: number; isChecked: boolean };
      spec: ToneSpec;
    }

    const maybeReportCheckedLong = (ev: SylEvent) => {
      if (ev.jp.isChecked && !ev.checkedReported && ev.durBeats >= 2.0) {
        ev.checkedReported = true;
        issues.push({
          id: `yue-chk-${v.line}-${ev.col}`,
          voiceIdx: v.index,
          voiceName: v.nameZh || v.id,
          line: v.line,
          col: ev.col,
          measure: ev.measure,
          beat: ev.beat,
          lyric: ev.lyric,
          jyutping: ev.jp.syllable,
          toneNum: ev.jp.tone,
          tone0243: ev.spec.val,
          isRising: ev.spec.rising,
          isChecked: true,
          severity: 'warning',
          code: 'YUE_CHECKED_LONG',
          deltaSt: 0,
          deltaTone: 0,
          message: `入聲字「${ev.lyric}」(${ev.jp.syllable}) 拖長達 ${ev.durBeats.toFixed(1)} 拍（≥2拍易斷氣）`,
          suggestion: '建議改用非入聲韻母字，或在後拍縮短時值/加休止',
        });
      }
    };

    let prev: SylEvent | null = null;
    for (const n of sortedNotes) {
      const sc = noteSourceCol(n);
      const metrics = getBeatMetrics(ast, v.workIdx, n.col);
      const durBeats = n.dur / Math.max(1, metrics.beatCols);

      // Phrase boundary detection: rests / gaps >= 0.5 beats reset relative comparison
      if (prev) {
        const gapCols = n.col - prev.endCol;
        const gapBeats = gapCols / Math.max(1, metrics.beatCols);
        if (gapBeats >= 0.5) {
          prev = null;
        }
      }

      const rawLyric = (n.lyric || '').trim();
      if (n.tieStop || !rawLyric || rawLyric === '-' || rawLyric === '~') {
        if (prev) {
          prev.endCol = Math.max(prev.endCol, n.col + n.dur);
          prev.durBeats += durBeats;
          maybeReportCheckedLong(prev);
        }
        continue;
      }

      const hasTrailingPunct = /[，。、？！：；,.;:!?]$/.test(rawLyric);
      const ruby = n.lyricRuby || (n.lyricSlot >= 0 ? rubyByKey.get(`${v.line}:${n.lyricSlot}`) : '') || '';
      const jp = resolveJyutping(rawLyric, ruby, table);
      if (!jp) {
        prev = null;
        continue;
      }
      const spec = TONE_0243_MAP[jp.tone];
      const mb = colToMeasureBeat(ast, v.workIdx, n.col);
      const cur: SylEvent = {
        col: sc >= 0 ? sc : n.col,
        endCol: n.col + n.dur,
        midi: n.midi,
        measure: mb.measure,
        beat: mb.beat,
        durBeats,
        checkedReported: false,
        lyric: rawLyric.replace(/[，。、？！：；,.;:!?]+$/g, ''),
        jp,
        spec,
      };

      // Rule 1: Checked tone (-p/-t/-k) held >= 2.0 beats
      maybeReportCheckedLong(cur);

      if (prev) {
        const deltaSt = cur.midi - prev.midi;
        const deltaTone = cur.spec.val - prev.spec.val;

        // Rule 2: Core 0243 CONFLICT (倒字)
        if ((deltaSt >= 2 && deltaTone < 0) || (deltaSt <= -2 && deltaTone > 0)) {
          issues.push({
            id: `yue-conf-${v.line}-${cur.col}`,
            voiceIdx: v.index,
            voiceName: v.nameZh || v.id,
            line: v.line,
            col: cur.col,
            measure: mb.measure,
            beat: mb.beat,
            lyric: cur.lyric,
            jyutping: jp.syllable,
            toneNum: jp.tone,
            tone0243: spec.val,
            isRising: spec.rising,
            isChecked: jp.isChecked,
            severity: 'error',
            code: 'YUE_CONFLICT',
            deltaSt,
            deltaTone,
            message: `倒字：「${prev.lyric}」(${prev.jp.syllable}, 0243=${prev.spec.val}) → 「${cur.lyric}」(${jp.syllable}, 0243=${spec.val})，旋律 ${deltaSt > 0 ? `+${deltaSt}` : deltaSt} 半音方向相反`,
            suggestion: targetToneHint(prev.spec.val, deltaSt),
          });
        } else if (cur.spec.rising && deltaSt <= -2) {
          // Rule 3: Rising tone (2 or 5) on a downward leap
          issues.push({
            id: `yue-rise-${v.line}-${cur.col}`,
            voiceIdx: v.index,
            voiceName: v.nameZh || v.id,
            line: v.line,
            col: cur.col,
            measure: mb.measure,
            beat: mb.beat,
            lyric: cur.lyric,
            jyutping: jp.syllable,
            toneNum: jp.tone,
            tone0243: spec.val,
            isRising: true,
            isChecked: jp.isChecked,
            severity: 'warning',
            code: 'YUE_RISING_DROP',
            deltaSt,
            deltaTone,
            message: `上聲「${cur.lyric}」(${jp.syllable}, ${spec.label}) 落於下行 ${deltaSt} 半音，易唱偏`,
            suggestion: '陰上(2)/陽上(5) 宜置於平進或上行音程，可改平/去聲字',
          });
        } else if (Math.abs(deltaSt) <= 1 && Math.abs(deltaTone) >= 3) {
          // Rule 4: Near-unison with extreme 0 <-> 4 tone jump
          issues.push({
            id: `yue-uni-${v.line}-${cur.col}`,
            voiceIdx: v.index,
            voiceName: v.nameZh || v.id,
            line: v.line,
            col: cur.col,
            measure: mb.measure,
            beat: mb.beat,
            lyric: cur.lyric,
            jyutping: jp.syllable,
            toneNum: jp.tone,
            tone0243: spec.val,
            isRising: spec.rising,
            isChecked: jp.isChecked,
            severity: 'warning',
            code: 'YUE_UNISON_JUMP',
            deltaSt,
            deltaTone,
            message: `同音/半音處聲調落差過大：「${prev.lyric}」(${prev.spec.val}) → 「${cur.lyric}」(${spec.val})`,
            suggestion: '相鄰近音建議縮小 0243 聲調跨度（如改用 2 或 3 調字）',
          });
        } else if (Math.abs(deltaSt) >= 5 && Math.abs(deltaTone) < 1.5) {
          // Rule 5: Wide melodic leap with flat tone separation
          issues.push({
            id: `yue-leap-${v.line}-${cur.col}`,
            voiceIdx: v.index,
            voiceName: v.nameZh || v.id,
            line: v.line,
            col: cur.col,
            measure: mb.measure,
            beat: mb.beat,
            lyric: cur.lyric,
            jyutping: jp.syllable,
            toneNum: jp.tone,
            tone0243: spec.val,
            isRising: spec.rising,
            isChecked: jp.isChecked,
            severity: 'warning',
            code: 'YUE_WIDE_FLAT',
            deltaSt,
            deltaTone,
            message: `大跳 ${deltaSt > 0 ? `+${deltaSt}` : deltaSt} 半音但聲調近乎持平：「${prev.lyric}」(${prev.spec.val}) → 「${cur.lyric}」(${spec.val})`,
            suggestion: '大跳音程建議配合更明顯的 0243 聲調拉開（如 0→3/4 或 4→0/2）',
          });
        }
      }

      prev = hasTrailingPunct ? null : cur;
    }
  }
  return issues;
}
