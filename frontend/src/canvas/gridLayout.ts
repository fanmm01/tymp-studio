/**
 * Pure geometry, strip layout, pitch-to-Y projection, and drawing primitives
 * extracted from OctaveGridEditor.tsx for maintainability and reuse by ScoreMinimap
 * and offscreen background caches.
 */
import type { AstNote, AstResponse, AstVoice, SparseLyricDraft } from '../api/types';
import { musicOfLine } from '../editor/documentModel';

export const RULER_H = 30;
export const WORK_H = 26;
export const CHORD_H = 26;
export const HEAD_H = 23;
export const COMMENT_H = 21;
export const AUX_ROW_H = 18;
export const LYRIC_H = 24;
export const OCT_BAND_H = 24;
export const DIA_STEP_H = 8;
export const CHROM_STEP_H = 7;

export const FULLWIDTH_MAP: Record<string, string> = {
  '。': '.', '．': '.', '‘': "'", '’': "'", '＇': "'",
  '－': '-', '—': '-', '＋': '+', '＊': '*', '～': '~',
  '｜': '|', '（': '(', '）': ')', '【': '[', '】': ']',
  '｛': '{', '｝': '}', '＝': '=', '＿': '_', '　': ' ',
  '０': '0', '１': '1', '２': '2', '３': '3', '４': '4',
  '５': '5', '６': '6', '７': '7', '８': '8', '９': '9',
};

export function normalizeFullWidth(ch: string): string {
  return FULLWIDTH_MAP[ch] ?? ch;
}

export interface LayoutStrip {
  kind: 'work_banner' | 'group_head' | 'chord' | 'comment' | 'voice';
  line: number; // 1-based physical line (for voice: voice.line)
  groupIdx: number;
  workIdx: number;
  y: number;
  h: number;
  title?: string;
  collapsed?: boolean;
  hiddenVoiceCount?: number;
  groupHasNotes?: boolean;
  voice?: AstVoice;
  visibleAuxAbove?: number[]; // top-to-bottom (farthest first -> nearest voice)
  visibleAuxBelow?: number[];
  auxTopH?: number;
  pitchTopY?: number;
  pitchH?: number;
  lyricY?: number;
  hasLyricStrip?: boolean;
  minOct?: number;
  maxOct?: number;
  minDia?: number;
  maxDia?: number;
  minMidi?: number;
  maxMidi?: number;
}

export const STEP_INDEX: Record<string, number> = { C: 0, D: 1, E: 2, F: 3, G: 4, A: 5, B: 6 };
export const OCT_ZH: Record<number, string> = {
  0: 'C₂', 1: 'C₁', 2: 'C', 3: 'c', 4: 'c¹', 5: 'c²', 6: 'c³', 7: 'c⁴', 8: 'c⁵', 9: 'c⁶',
};

export function voiceAccentColor(v: AstVoice, style: CSSStyleDeclaration): string {
  if (v.isMelody) return style.getPropertyValue('--v-melody').trim() || '#f59e0b';
  if (v.isHarmony) return style.getPropertyValue('--v-harmony').trim() || '#38bdf8';
  if (v.kind === 1 || v.kind === 2 || v.clef === 'percussion') {
    return style.getPropertyValue('--v-perc').trim() || '#f97316';
  }
  const p = v.program;
  if (p >= 41 && p <= 56) return style.getPropertyValue('--v-strings').trim() || '#fb7185';
  if (p >= 57 && p <= 64) return style.getPropertyValue('--v-brass').trim() || '#fbbf24';
  if (p >= 65 && p <= 80) return style.getPropertyValue('--v-winds').trim() || '#34d399';
  if (p >= 25 && p <= 40) return style.getPropertyValue('--v-guitar').trim() || '#a78bfa';
  return style.getPropertyValue('--v-keys').trim() || '#818cf8';
}

export function fmtPitch(n: AstNote): string {
  if (n.isRest) return 'Rest';
  const acc = n.alter === 1 ? '♯' : n.alter === -1 ? '♭' : n.alter === 2 ? '𝄪' : n.alter === -2 ? '𝄫' : '';
  return `${n.step}${acc}${n.octave}`;
}

export function noteToY(strip: LayoutStrip, n: AstNote, pitchMode: string): number {
  const top = strip.pitchTopY ?? strip.y;
  const h = strip.pitchH ?? strip.h;
  if (n.isRest) return top + h * 0.5;
  if (pitchMode === 'diatonic-roll') {
    const dia = n.octave * 7 + (STEP_INDEX[n.step] ?? 0);
    const maxD = strip.maxDia ?? 42;
    return top + (maxD - dia) * DIA_STEP_H + DIA_STEP_H * 0.5;
  }
  if (pitchMode === 'chromatic-roll') {
    const maxM = strip.maxMidi ?? 84;
    return top + (maxM - n.midi) * CHROM_STEP_H + CHROM_STEP_H * 0.5;
  }
  // octave-band (default): every note in octave o renders strictly 1 band above o-1
  const maxO = strip.maxOct ?? 6;
  const oct = Math.max(strip.minOct ?? 1, Math.min(maxO, n.octave));
  return top + (maxO - oct) * OCT_BAND_H + OCT_BAND_H * 0.5;
}

export function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const rad = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

export interface ComputeScoreLayoutInput {
  ast: AstResponse | null;
  docLines: string[];
  auxMode: 'auto' | 'expanded' | 'compact';
  pitchMode: 'octave-band' | 'diatonic-roll' | 'chromatic-roll';
  globalOctaveLock: boolean;
  editMode: 'edit' | 'aux-ins';
  caretLine: number;
  caretCol: number;
  lyricDrafts: readonly SparseLyricDraft[];
  collapsedGroups: readonly number[];
}

export interface ScoreLayoutResult {
  strips: LayoutStrip[];
  totalH: number;
  totalCols: number;
}

export function computeScoreLayout(input: ComputeScoreLayoutInput): ScoreLayoutResult {
  const {
    ast,
    docLines,
    auxMode,
    pitchMode,
    globalOctaveLock,
    editMode,
    caretLine,
    caretCol,
    lyricDrafts,
    collapsedGroups,
  } = input;

  if (!ast) return { strips: [], totalH: 200, totalCols: 80 };

  let gMinO = 8;
  let gMaxO = 1;
  if (globalOctaveLock) {
    let any = false;
    for (const v of ast.voices ?? []) {
      if (v.kind !== 0) continue;
      for (const n of v.notes ?? []) {
        if (!n.isRest) {
          if (n.octave < gMinO) gMinO = n.octave;
          if (n.octave > gMaxO) gMaxO = n.octave;
          any = true;
        }
      }
    }
    if (!any) {
      gMinO = 3;
      gMaxO = 5;
    } else {
      gMinO = Math.max(0, gMinO - 1);
      gMaxO = Math.min(8, gMaxO + 1);
    }
  }

  let maxCol = 64;
  for (const w of ast.works ?? []) if (w.maxCol + 48 > maxCol) maxCol = w.maxCol + 48;
  for (const ln of docLines) {
    const idx = ln.indexOf('||');
    const m = idx >= 0 ? ln.slice(idx + 2) : ln;
    const mLen = m.trimEnd().length;
    if (mLen + 48 > maxCol) maxCol = mLen + 48;
  }
  if (caretCol + 32 > maxCol) maxCol = caretCol + 32;

  const strips: LayoutStrip[] = [];
  let y = 6;
  const collapsedSet = new Set(collapsedGroups);
  const groups = ast.groups ?? [];
  const multiWork = (ast.works?.length ?? 0) > 1;
  let lastWorkIdx = -1;

  for (const g of groups) {
    if (multiWork && g.work !== lastWorkIdx) {
      const wk = ast.works?.find((w) => w.index === g.work);
      strips.push({
        kind: 'work_banner',
        line: g.headLine,
        groupIdx: g.index,
        workIdx: g.work,
        y,
        h: WORK_H,
        title: `作品 #${g.work + 1} · ${wk?.title || '未命名'}${wk?.maxMeasure ? ` (${wk.maxMeasure} 小节)` : ''}`,
      });
      y += WORK_H + 3;
      lastWorkIdx = g.work;
    }

    const gVoices = [...(ast.voices ?? [])]
      .filter((v) => v.groupIdx === g.index)
      .sort((a, b) => a.line - b.line);
    const groupHasNotes = gVoices.some((v) => !v.isEmpty && v.notes.length > 0);
    const isCollapsed = collapsedSet.has(g.index);

    if (g.headLine >= 1 && g.headLine <= docLines.length) {
      strips.push({
        kind: 'group_head',
        line: g.headLine,
        groupIdx: g.index,
        workIdx: g.work,
        y,
        h: HEAD_H,
        collapsed: isCollapsed,
        hiddenVoiceCount: gVoices.length,
        groupHasNotes,
      });
      y += HEAD_H + (isCollapsed ? 6 : 2);
    }
    if (isCollapsed) continue;

    const commentRows = (ast.rows ?? []).filter((r) => r.groupIdx === g.index && r.role === 'comment');
    for (const cmr of commentRows) {
      strips.push({
        kind: 'comment',
        line: cmr.line,
        groupIdx: g.index,
        workIdx: g.work,
        y,
        h: COMMENT_H,
      });
      y += COMMENT_H + 2;
    }

    const chordRows = (ast.rows ?? []).filter((r) => r.groupIdx === g.index && r.role === 'chord');
    for (const cr of chordRows) {
      strips.push({
        kind: 'chord',
        line: cr.line,
        groupIdx: g.index,
        workIdx: g.work,
        y,
        h: CHORD_H,
      });
      y += CHORD_H + 2;
    }

    for (const v of gVoices) {
      const isActiveVoice =
        caretLine === v.line ||
        v.auxAboveLines.includes(caretLine) ||
        v.auxBelowLines.includes(caretLine) ||
        v.lyricLines.includes(caretLine);

      const aboveTopDown = [...v.auxAboveLines].reverse();
      const belowTopDown = [...v.auxBelowLines];
      let visAbove: number[] = [];
      let visBelow: number[] = [];
      if (auxMode === 'expanded') {
        visAbove = aboveTopDown;
        visBelow = belowTopDown;
      } else if (auxMode === 'auto') {
        visAbove = aboveTopDown.filter(
          (ln) => musicOfLine(docLines, ln).trim().length > 0 || caretLine === ln
        );
        if (visAbove.length === 0 && editMode === 'aux-ins' && isActiveVoice && aboveTopDown.length > 0) {
          visAbove = [aboveTopDown[aboveTopDown.length - 1]];
        }
        visBelow = belowTopDown.filter(
          (ln) => musicOfLine(docLines, ln).trim().length > 0 || caretLine === ln
        );
        if (visBelow.length === 0 && editMode === 'aux-ins' && isActiveVoice && belowTopDown.length > 0) {
          visBelow = [belowTopDown[0]];
        }
      }
      if (auxMode === 'compact' && v.auxAboveLines.includes(caretLine)) {
        visAbove = [caretLine];
      }
      if (auxMode === 'compact' && v.auxBelowLines.includes(caretLine)) {
        visBelow = [caretLine];
      }

      const auxTopH = visAbove.length * AUX_ROW_H;
      const auxBotH = visBelow.length * AUX_ROW_H;

      let minOct = v.octaveBase || 4;
      let maxOct = v.octaveBase || 4;
      let minDia = minOct * 7;
      let maxDia = maxOct * 7 + 6;
      let minMidi = (v.octaveBase || 4) * 12 + 12;
      let maxMidi = minMidi + 12;

      const isPerc = v.kind === 1 || v.kind === 2 || v.clef === 'percussion';
      if (isPerc) {
        minOct = 4;
        maxOct = 4;
      } else if (globalOctaveLock && pitchMode === 'octave-band') {
        minOct = gMinO;
        maxOct = gMaxO;
      } else {
        let any = false;
        for (const n of v.notes) {
          if (n.isRest) continue;
          if (!any) {
            minOct = maxOct = n.octave;
            const d = n.octave * 7 + (STEP_INDEX[n.step] ?? 0);
            minDia = maxDia = d;
            minMidi = maxMidi = n.midi;
            any = true;
          } else {
            if (n.octave < minOct) minOct = n.octave;
            if (n.octave > maxOct) maxOct = n.octave;
            const d = n.octave * 7 + (STEP_INDEX[n.step] ?? 0);
            if (d < minDia) minDia = d;
            if (d > maxDia) maxDia = d;
            if (n.midi < minMidi) minMidi = n.midi;
            if (n.midi > maxMidi) maxMidi = n.midi;
          }
        }
        if (any) {
          minOct = Math.max(0, minOct - (maxOct - minOct < 1 ? 1 : 0));
          maxOct = Math.min(8, maxOct + 1);
          minDia -= 2;
          maxDia += 2;
          minMidi = Math.max(21, minMidi - 3);
          maxMidi = Math.min(108, maxMidi + 3);
        } else {
          minOct = Math.max(1, (v.octaveBase || 4) - 1);
          maxOct = Math.min(7, (v.octaveBase || 4) + 1);
        }
      }

      const pitchH = isPerc
        ? 34
        : pitchMode === 'diatonic-roll'
        ? Math.max(68, Math.min(240, (maxDia - minDia + 1) * DIA_STEP_H))
        : pitchMode === 'chromatic-roll'
        ? Math.max(84, Math.min(260, (maxMidi - minMidi + 1) * CHROM_STEP_H))
        : Math.max(2, maxOct - minOct + 1) * OCT_BAND_H;

      const hasDrafts = lyricDrafts.some((d) => d.voiceLine === v.line);
      const hasLyricStrip = !v.isAccomp && (v.isMelody || v.isHarmony || v.lyricLines.length > 0 || hasDrafts);
      const lyrH = hasLyricStrip ? LYRIC_H : 0;
      const totalLaneH = auxTopH + pitchH + auxBotH + lyrH;

      strips.push({
        kind: 'voice',
        line: v.line,
        groupIdx: g.index,
        workIdx: g.work,
        y,
        h: totalLaneH,
        voice: v,
        visibleAuxAbove: visAbove,
        visibleAuxBelow: visBelow,
        auxTopH,
        pitchTopY: y + auxTopH,
        pitchH,
        lyricY: y + auxTopH + pitchH + auxBotH,
        hasLyricStrip,
        minOct,
        maxOct,
        minDia,
        maxDia,
        minMidi,
        maxMidi,
      });
      y += totalLaneH + 8;
    }
    y += 10;
  }

  return { strips, totalH: Math.max(y + 40, 240), totalCols: maxCol };
}
