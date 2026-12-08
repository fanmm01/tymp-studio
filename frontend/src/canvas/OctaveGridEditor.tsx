import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AstNote, AstResponse, AstVoice, SparseLyricDraft } from '../api/types';
import { audioEngine } from '../audio/AudioEngine';
import { AutocompletePopup } from '../components/AutocompletePopup';
import { LyricPill, type LyricPillState } from '../components/LyricPill';
import {
  buildAuxInsertTx,
  buildAuxPopTx,
  buildAuxSegmentTx,
  buildPasteVoiceBundleTx,
  copyVoiceBundle,
  isAuxSym,
  type AuxSym,
} from '../editor/auxTransaction';
import {
  colToMeasureBeat,
  getBeatMetrics,
  nextBeatCol,
  nextHalfBeatCol,
  nextMeasureCol,
  prevBeatCol,
  prevMeasureCol,
  smartBackspaceTarget,
} from '../editor/beatNavigation';
import {
  detectHeadWidth,
  musicOfLine,
  splitDocLines,
  type Transaction,
} from '../editor/documentModel';
import { tokenizeLyricLine } from '../editor/lyricTokenizer';
import { buildSetNoteLyricTx } from '../editor/lyricTransaction';
import { getCompletions, type CompletionItem } from '../intellisense/providers';
import { useStudioStore } from '../store/studioStore';

const GUTTER_W = 154;
const RULER_H = 30;
const CHORD_H = 26;
const HEAD_H = 22;
const AUX_ROW_H = 18;
const LYRIC_H = 24;
const OCT_BAND_H = 24;
const DIA_STEP_H = 8;
const CHROM_STEP_H = 7;

interface LayoutStrip {
  kind: 'group_head' | 'chord' | 'voice';
  line: number; // 1-based physical line (for voice: voice.line)
  groupIdx: number;
  workIdx: number;
  y: number;
  h: number;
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

const STEP_INDEX: Record<string, number> = { C: 0, D: 1, E: 2, F: 3, G: 4, A: 5, B: 6 };
const OCT_ZH: Record<number, string> = {
  0: 'C₂', 1: 'C₁', 2: 'C', 3: 'c', 4: 'c¹', 5: 'c²', 6: 'c³', 7: 'c⁴', 8: 'c⁵', 9: 'c⁶',
};

function voiceAccentColor(v: AstVoice, style: CSSStyleDeclaration): string {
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

function fmtPitch(n: AstNote): string {
  if (n.isRest) return 'Rest';
  const acc = n.alter === 1 ? '♯' : n.alter === -1 ? '♭' : n.alter === 2 ? '𝄪' : n.alter === -2 ? '𝄫' : '';
  return `${n.step}${acc}${n.octave}`;
}

function noteToY(strip: LayoutStrip, n: AstNote, pitchMode: string): number {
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
  // octave-band (Decision D3 default): every note in octave o renders strictly 1 band above o-1
  const maxO = strip.maxOct ?? 6;
  const oct = Math.max(strip.minOct ?? 1, Math.min(maxO, n.octave));
  return top + (maxO - oct) * OCT_BAND_H + OCT_BAND_H * 0.5;
}

function drawRoundedRect(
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

export const OctaveGridEditor: React.FC = () => {
  const content = useStudioStore((s) => s.content);
  const ast = useStudioStore((s) => s.ast);
  const instruments = useStudioStore((s) => s.instruments);
  const meta = useStudioStore((s) => s.meta);
  const caret = useStudioStore((s) => s.caret);
  const selection = useStudioStore((s) => s.selection);
  const editMode = useStudioStore((s) => s.editMode);
  const pitchMode = useStudioStore((s) => s.pitchMode);
  const auxMode = useStudioStore((s) => s.auxMode);
  const shiftTabPreset = useStudioStore((s) => s.shiftTabPreset);
  const lyricGapStrategy = useStudioStore((s) => s.lyricGapStrategy);
  const globalOctaveLock = useStudioStore((s) => s.globalOctaveLock);
  const showGhostNotes = useStudioStore((s) => s.showGhostNotes);
  const typingAudition = useStudioStore((s) => s.typingAudition);
  const colWidth = useStudioStore((s) => s.colWidth);
  const theme = useStudioStore((s) => s.theme);
  const playing = useStudioStore((s) => s.playing);
  const playCol = useStudioStore((s) => s.playCol);
  const loopEnabled = useStudioStore((s) => s.loopEnabled);
  const loopRange = useStudioStore((s) => s.loopRange);
  const autoCreatedAuxLines = useStudioStore((s) => s.autoCreatedAuxLines);
  const clipboardBundle = useStudioStore((s) => s.clipboardBundle);
  const proposals = useStudioStore((s) => s.proposals);
  const turns = useStudioStore((s) => s.turns);
  const activeDiffProposalId = useStudioStore((s) => s.activeDiffProposalId);
  const activeDiffTurnId = useStudioStore((s) => s.activeDiffTurnId);

  const setCaret = useStudioStore((s) => s.setCaret);
  const setSelection = useStudioStore((s) => s.setSelection);
  const toggleEditMode = useStudioStore((s) => s.toggleEditMode);
  const cyclePitchMode = useStudioStore((s) => s.cyclePitchMode);
  const cycleAuxMode = useStudioStore((s) => s.cycleAuxMode);
  const toggleRawSplit = useStudioStore((s) => s.toggleRawSplit);
  const commitTransaction = useStudioStore((s) => s.commitTransaction);
  const saveCurrentFile = useStudioStore((s) => s.saveCurrentFile);
  const undo = useStudioStore((s) => s.undo);
  const redo = useStudioStore((s) => s.redo);
  const setModal = useStudioStore((s) => s.setModal);
  const showToast = useStudioStore((s) => s.showToast);
  const setClipboardBundle = useStudioStore((s) => s.setClipboardBundle);
  const updateLyricDrafts = useStudioStore((s) => s.updateLyricDrafts);
  const setLyricGapStrategy = useStudioStore((s) => s.setLyricGapStrategy);
  const seekPlay = useStudioStore((s) => s.seekPlay);
  const togglePlay = useStudioStore((s) => s.togglePlay);
  const setLoopRange = useStudioStore((s) => s.setLoopRange);
  const sendAiPrompt = useStudioStore((s) => s.sendAiPrompt);

  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imeInputRef = useRef<HTMLInputElement>(null);
  const [size, setSize] = useState({ w: 960, h: 520 });
  const [scrollX, setScrollX] = useState(0);
  const [scrollY, setScrollY] = useState(0);
  const [hoverInfo, setHoverInfo] = useState<{ voiceLine: number; lyricSlot: number; col: number } | null>(null);
  const [lyricPill, setLyricPill] = useState<LyricPillState | null>(null);
  const [acState, setAcState] = useState<{ items: CompletionItem[]; idx: number; x: number; y: number } | null>(null);
  const [segPop, setSegPop] = useState<{ voiceLine: number; col: number; x: number; y: number; text: string } | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; line: number; col: number; voice?: AstVoice } | null>(null);

  const dragSelRef = useRef<{ active: boolean; line: number; anchorCol: number } | null>(null);
  const prevNoteYRef = useRef<Map<string, number>>(new Map());
  const animNoteRef = useRef<Map<string, { fromY: number; toY: number; startMs: number }>>(new Map());
  const animRafRef = useRef<number | null>(null);
  const [animTick, setAnimTick] = useState(0);

  const docLines = useMemo(() => splitDocLines(content).lines, [content]);
  const lyricDrafts = meta.lyricDrafts ?? [];

  // Compute active AI diff AST pair if inspecting a proposal or applied turn
  const diffPair = useMemo<{ base?: AstResponse; next?: AstResponse; label?: string } | null>(() => {
    if (activeDiffProposalId) {
      const p = proposals.find((x) => x.id === activeDiffProposalId);
      if (p?.originalAst && p?.previewAst) return { base: p.originalAst, next: p.previewAst, label: p.explanation };
    }
    if (activeDiffTurnId) {
      const t = turns.find((x) => x.turnId === activeDiffTurnId);
      if (t?.beforeAst && t?.afterAst) return { base: t.beforeAst, next: t.afterAst, label: t.prompt };
    }
    return null;
  }, [activeDiffProposalId, activeDiffTurnId, proposals, turns]);

  // Compute vertical layout strips for every group (head -> chord -> voices)
  const layout = useMemo<{ strips: LayoutStrip[]; totalH: number; totalCols: number }>(() => {
    if (!ast) return { strips: [], totalH: 200, totalCols: 80 };

    // Global octave bounds for globalOctaveLock
    let gMinO = 3;
    let gMaxO = 5;
    for (const v of ast.voices) {
      for (const n of v.notes) {
        if (n.isRest || v.kind !== 0) continue;
        if (n.octave < gMinO) gMinO = n.octave;
        if (n.octave > gMaxO) gMaxO = n.octave;
      }
    }
    gMinO = Math.max(0, gMinO - 1);
    gMaxO = Math.min(8, gMaxO + 1);

    let maxCol = 64;
    for (const w of ast.works) if (w.maxCol + 24 > maxCol) maxCol = w.maxCol + 24;
    for (const ln of docLines) {
      const idx = ln.indexOf('||');
      const mLen = idx >= 0 ? ln.length - idx - 2 : ln.length;
      if (mLen + 20 > maxCol) maxCol = mLen + 20;
    }

    const strips: LayoutStrip[] = [];
    let y = 6;
    const groups = ast.groups.length
      ? ast.groups
      : [{ index: 0, work: 0, headLine: 1, tailLine: docLines.length, accompSplitLine: -1 }];

    for (const g of groups) {
      // Group head strip
      if (g.headLine >= 1 && g.headLine <= docLines.length) {
        strips.push({
          kind: 'group_head',
          line: g.headLine,
          groupIdx: g.index,
          workIdx: g.work,
          y,
          h: HEAD_H,
        });
        y += HEAD_H + 2;
      }
      // Chord rows in this group
      const chordRows = ast.rows.filter((r) => r.groupIdx === g.index && r.role === 'chord');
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

      // Voice rows in this group
      const gVoices = ast.voices.filter((v) => v.groupIdx === g.index);
      for (const v of gVoices) {
        const isActiveVoice =
          caret.line === v.line ||
          v.auxAboveLines.includes(caret.line) ||
          v.auxBelowLines.includes(caret.line) ||
          v.lyricLines.includes(caret.line);

        // Determine visible above-aux rows based on auxMode (nearest-to-voice reversed to top-down)
        const aboveTopDown = [...v.auxAboveLines].reverse();
        const belowTopDown = [...v.auxBelowLines];
        let visAbove: number[] = [];
        let visBelow: number[] = [];
        if (auxMode === 'expanded') {
          visAbove = aboveTopDown;
          visBelow = belowTopDown;
        } else if (auxMode === 'auto') {
          visAbove = aboveTopDown.filter(
            (ln) => musicOfLine(docLines, ln).trim().length > 0 || caret.line === ln
          );
          if (visAbove.length === 0 && editMode === 'aux-ins' && isActiveVoice && aboveTopDown.length > 0) {
            visAbove = [aboveTopDown[aboveTopDown.length - 1]];
          }
          visBelow = belowTopDown.filter(
            (ln) => musicOfLine(docLines, ln).trim().length > 0 || caret.line === ln
          );
        }
        // compact => inline badges on notes, zero aux strip height (unless caret sits directly on an aux row)
        if (auxMode === 'compact' && v.auxAboveLines.includes(caret.line)) {
          visAbove = [caret.line];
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
  }, [ast, docLines, auxMode, pitchMode, globalOctaveLock, editMode, caret.line, lyricDrafts]);

  // Detect octave/vertical Y shifts and trigger smooth 120ms spring animation (0% CPU when idle!)
  useEffect(() => {
    if (!ast) return;
    const nextMap = new Map<string, number>();
    const now = performance.now();
    let startedAny = false;

    for (const s of layout.strips) {
      if (s.kind !== 'voice' || !s.voice) continue;
      for (const n of s.voice.notes) {
        if (n.isRest) continue;
        const key = `${s.voice.index}:${n.col}:${n.grpOrd}`;
        const targetY = noteToY(s, n, pitchMode) - (s.pitchTopY ?? 0);
        nextMap.set(key, targetY);
        const prev = prevNoteYRef.current.get(key);
        if (prev !== undefined && Math.abs(prev - targetY) > 1.5 && Math.abs(prev - targetY) < 280) {
          animNoteRef.current.set(key, { fromY: prev, toY: targetY, startMs: now });
          startedAny = true;
        }
      }
    }
    prevNoteYRef.current = nextMap;

    if (startedAny && animRafRef.current === null) {
      const step = () => {
        const t = performance.now();
        let active = false;
        for (const [k, a] of animNoteRef.current.entries()) {
          if (t - a.startMs >= 135) animNoteRef.current.delete(k);
          else active = true;
        }
        setAnimTick((x) => x + 1);
        if (active) animRafRef.current = requestAnimationFrame(step);
        else animRafRef.current = null;
      };
      animRafRef.current = requestAnimationFrame(step);
    }
  }, [ast, layout, pitchMode]);

  useEffect(() => {
    return () => {
      if (animRafRef.current !== null) cancelAnimationFrame(animRafRef.current);
    };
  }, []);

  // Measure host element
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r) setSize({ w: Math.max(200, Math.floor(r.width)), h: Math.max(160, Math.floor(r.height)) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Auto-follow playhead horizontally when playing
  useEffect(() => {
    if (!playing) return;
    const viewW = Math.max(100, size.w - GUTTER_W);
    const px = playCol * colWidth;
    if (px < scrollX + 40 || px > scrollX + viewW - 80) {
      setScrollX(Math.max(0, px - viewW * 0.25));
    }
  }, [playing, playCol, colWidth, size.w, scrollX]);

  // Keep caret scrolled into view
  const ensureCaretVisible = useCallback(
    (lineNo: number, col: number) => {
      const viewW = Math.max(120, size.w - GUTTER_W);
      const viewH = Math.max(100, size.h - RULER_H);
      const cx = col * colWidth;
      setScrollX((sx) => {
        if (cx < sx + 24) return Math.max(0, cx - 48);
        if (cx > sx + viewW - 64) return cx - viewW + 96;
        return sx;
      });
      const st = layout.strips.find(
        (s) =>
          s.line === lineNo ||
          s.voice?.auxAboveLines.includes(lineNo) ||
          s.voice?.auxBelowLines.includes(lineNo) ||
          s.voice?.lyricLines.includes(lineNo)
      );
      if (st) {
        setScrollY((sy) => {
          if (st.y < sy + 12) return Math.max(0, st.y - 16);
          if (st.y + st.h > sy + viewH - 12) return Math.max(0, st.y + st.h - viewH + 24);
          return sy;
        });
      }
    },
    [colWidth, layout.strips, size.h, size.w]
  );

  // Locate screen coordinates of caret for floating popups
  const getCaretScreenPos = useCallback(
    (lineNo: number, col: number, preferLyric = false): { x: number; y: number } => {
      const rect = hostRef.current?.getBoundingClientRect();
      const ox = rect?.left ?? 0;
      const oy = rect?.top ?? 0;
      const x = ox + GUTTER_W + col * colWidth - scrollX;
      const st = layout.strips.find(
        (s) =>
          s.line === lineNo ||
          s.voice?.auxAboveLines.includes(lineNo) ||
          s.voice?.auxBelowLines.includes(lineNo) ||
          s.voice?.lyricLines.includes(lineNo)
      );
      let y = oy + RULER_H + 40;
      if (st) {
        if (preferLyric && st.lyricY !== undefined) y = oy + RULER_H + st.lyricY - scrollY + LYRIC_H;
        else y = oy + RULER_H + st.y - scrollY + Math.min(st.h, 48);
      }
      return { x, y };
    },
    [colWidth, layout.strips, scrollX, scrollY]
  );

  // Open LyricPill for a given voice & slot
  const openLyricPillAt = useCallback(
    (voice: AstVoice, note: AstNote, seedText?: string) => {
      if (voice.isAccomp) {
        showToast('伴奏声部不附着歌词（rule_0_3.txt:20）', 'warn');
        return;
      }
      if (note.lyricSlot < 0) {
        showToast('休止符、和弦续音或大跨度括号音不分配歌词', 'warn');
        return;
      }
      const lyrLine = voice.lyricLines[0] ?? -1;
      const lyrMusic = lyrLine > 0 ? musicOfLine(docLines, lyrLine) : '';
      const existingToks = tokenizeLyricLine(lyrMusic).tokens;
      const draft = lyricDrafts.find((d) => d.voiceLine === voice.line && d.slot === note.lyricSlot);
      const pos = getCaretScreenPos(voice.line, note.col, true);
      setLyricPill({
        voiceLine: voice.line,
        targetSlot: note.lyricSlot,
        targetCol: note.col,
        initialText: seedText !== undefined ? seedText : (draft?.text ?? note.lyric ?? ''),
        x: pos.x,
        y: pos.y,
        hasLeadingGap: existingToks.length === 0 && note.lyricSlot > 0,
        isDraft: Boolean(draft),
      });
    },
    [docLines, getCaretScreenPos, lyricDrafts, showToast]
  );

  // Trigger autocomplete at current caret
  const refreshAutocomplete = useCallback(
    (lineNo: number, col: number, force = false, overrideContent?: string) => {
      const lines = overrideContent ? splitDocLines(overrideContent).lines : docLines;
      const lineText = lines[lineNo - 1] ?? '';
      const musicText = musicOfLine(lines, lineNo);
      const row = ast?.rows.find((r) => r.line === lineNo);
      const voice = ast?.voices.find((v) => v.line === lineNo);
      const role = row?.role ?? (voice ? 'numeric' : 'blank');

      const before = musicText.slice(0, col);
      const tok = before.match(/([^\s]+)$/)?.[1] ?? '';
      const shouldOpen =
        force ||
        tok.startsWith('|') ||
        tok.startsWith('@l') ||
        (tok.startsWith('*') && !tok.startsWith('*l')) ||
        (tok.startsWith('{') && (role === 'group_head' || role === 'aux')) ||
        (role === 'chord' && tok.length >= 1);

      if (!shouldOpen) {
        setAcState(null);
        return;
      }
      const items = getCompletions({
        lineText,
        musicText,
        col,
        lineNo,
        role,
        scopeId: voice?.id,
        ast,
        instruments,
      });
      if (!items.length) {
        setAcState(null);
        return;
      }
      const pos = getCaretScreenPos(lineNo, col, false);
      setAcState({ items, idx: 0, x: pos.x, y: pos.y + 4 });
    },
    [ast, docLines, getCaretScreenPos, instruments]
  );

  const acceptCompletion = useCallback(
    async (item: CompletionItem) => {
      const headWidth = ast && ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(docLines);
      const start = Math.max(0, caret.col - item.replaceLen);
      const tx: Transaction = {
        label: `补全 ${item.label}`,
        ops: [
          {
            kind: 'splice_music',
            line: caret.line,
            start,
            deleteCount: item.replaceLen,
            insert: item.insertText,
            headWidth,
          },
        ],
        prevCaret: caret,
        nextCaret: { line: caret.line, col: start + item.insertText.length },
      };
      setAcState(null);
      await commitTransaction(tx);
      if (item.previewMidi && typingAudition) {
        audioEngine.auditionChord(item.previewMidi);
      }
      imeInputRef.current?.focus();
    },
    [ast, caret, commitTransaction, docLines, typingAudition]
  );

  // Canvas 2D Render Effect
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = size.w;
    const H = size.h;
    if (canvas.width !== Math.floor(W * dpr) || canvas.height !== Math.floor(H * dpr)) {
      canvas.width = Math.floor(W * dpr);
      canvas.height = Math.floor(H * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const cs = getComputedStyle(document.documentElement);
    const bgCanvas = cs.getPropertyValue('--bg-canvas').trim() || '#13161c';
    const bgPanel = cs.getPropertyValue('--bg-panel').trim() || '#181c24';
    const bgPanelAlt = cs.getPropertyValue('--bg-panel-alt').trim() || '#1e232e';
    const borderSub = cs.getPropertyValue('--border-subtle').trim() || '#232937';
    const borderStr = cs.getPropertyValue('--border-strong').trim() || '#323a4d';
    const txtPri = cs.getPropertyValue('--text-primary').trim() || '#eef2f8';
    const txtSec = cs.getPropertyValue('--text-secondary').trim() || '#9aa5b8';
    const txtMut = cs.getPropertyValue('--text-muted').trim() || '#647086';
    const cBar = cs.getPropertyValue('--c-bar').trim() || '#3a4459';
    const cBeat = cs.getPropertyValue('--c-beat').trim() || '#272e3d';
    const cHalf = cs.getPropertyValue('--c-half').trim() || '#1e2431';
    const cEven = cs.getPropertyValue('--c-band-even').trim() || '#141820';
    const cOdd = cs.getPropertyValue('--c-band-odd').trim() || '#171b24';
    const cC4 = cs.getPropertyValue('--c-c4-line').trim() || 'rgba(99,102,241,0.42)';
    const cAuxBg = cs.getPropertyValue('--c-aux-bg').trim() || '#11151d';
    const cLyrBg = cs.getPropertyValue('--c-lyr-bg').trim() || '#10131a';
    const cChordBg = cs.getPropertyValue('--c-chord-bg').trim() || '#161b24';
    const accent = cs.getPropertyValue('--accent').trim() || '#6366f1';
    const modeAux = cs.getPropertyValue('--mode-aux').trim() || '#f59e0b';
    const playheadCol = cs.getPropertyValue('--playhead').trim() || '#2dd4bf';
    const success = cs.getPropertyValue('--success').trim() || '#10b981';
    const danger = cs.getPropertyValue('--danger').trim() || '#f43f5e';
    const fontMono = '"JetBrains Mono","Cascadia Mono","Consolas","Noto Sans SC",monospace';
    const fontUi = '"Inter","Segoe UI","Noto Sans SC","Microsoft YaHei",sans-serif';

    ctx.fillStyle = bgCanvas;
    ctx.fillRect(0, 0, W, H);

    if (!ast) {
      ctx.fillStyle = txtMut;
      ctx.font = `13px ${fontUi}`;
      ctx.textAlign = 'center';
      ctx.fillText('请从左侧打开或新建一个 .tymp 乐谱文件', W * 0.5, H * 0.45);
      return;
    }

    const viewW = W - GUTTER_W;
    const viewH = H - RULER_H;
    const visStartCol = Math.max(0, Math.floor(scrollX / colWidth) - 4);
    const visEndCol = Math.min(layout.totalCols + 40, Math.ceil((scrollX + viewW) / colWidth) + 8);
    const nowMs = performance.now();

    // Build diff lookup maps when reviewing AI patch
    const baseNoteMap = new Map<string, AstNote>();
    const nextNoteMap = new Map<string, AstNote>();
    if (diffPair?.base && diffPair?.next) {
      for (const v of diffPair.base.voices) {
        for (const n of v.notes) {
          if (!n.isRest) baseNoteMap.set(`${v.index}:${n.col}:${n.grpOrd}`, n);
        }
      }
      for (const v of diffPair.next.voices) {
        for (const n of v.notes) {
          if (!n.isRest) nextNoteMap.set(`${v.index}:${n.col}:${n.grpOrd}`, n);
        }
      }
    }

    // ─── 1. MUSIC BODY (clipped right of gutter & below ruler) ───────────
    ctx.save();
    ctx.beginPath();
    ctx.rect(GUTTER_W, RULER_H, viewW, viewH);
    ctx.clip();

    // Loop range shading
    if (loopEnabled && loopRange[1] > loopRange[0]) {
      const lx1 = GUTTER_W + loopRange[0] * colWidth - scrollX;
      const lx2 = GUTTER_W + loopRange[1] * colWidth - scrollX;
      ctx.fillStyle = 'rgba(45, 212, 191, 0.06)';
      ctx.fillRect(lx1, RULER_H, lx2 - lx1, viewH);
    }

    // Draw visible strips
    for (const s of layout.strips) {
      const sy = RULER_H + s.y - scrollY;
      if (sy + s.h < RULER_H - 10 || sy > H + 10) continue;

      if (s.kind === 'group_head') {
        ctx.fillStyle = bgPanel;
        ctx.fillRect(GUTTER_W, sy, viewW, s.h);
        ctx.strokeStyle = borderSub;
        ctx.beginPath();
        ctx.moveTo(GUTTER_W, sy + s.h);
        ctx.lineTo(W, sy + s.h);
        ctx.stroke();

        const raw = musicOfLine(docLines, s.line);
        const headRaw = (docLines[s.line - 1] ?? '').split('||')[0]?.trim() ?? '';
        ctx.font = `11px ${fontMono}`;
        ctx.fillStyle = txtSec;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        if (headRaw) {
          ctx.fillText(headRaw, GUTTER_W + 8 - Math.min(scrollX, 0), sy + s.h * 0.5);
        }
        for (let c = visStartCol; c < Math.min(raw.length, visEndCol); c++) {
          const ch = raw[c];
          if (ch === ' ') continue;
          ctx.fillStyle = ch === '|' || ch === '&' ? accent : txtSec;
          ctx.fillText(ch, GUTTER_W + c * colWidth - scrollX + 4, sy + s.h * 0.5);
        }
        if (caret.line === s.line) {
          const cx = GUTTER_W + caret.col * colWidth - scrollX;
          ctx.fillStyle = 'rgba(99,102,241,0.22)';
          ctx.fillRect(cx, sy + 1, colWidth, s.h - 2);
          ctx.fillStyle = accent;
          ctx.fillRect(cx, sy + 1, 2, s.h - 2);
        }
        continue;
      }

      if (s.kind === 'chord') {
        ctx.fillStyle = cChordBg;
        ctx.fillRect(GUTTER_W, sy, viewW, s.h);
        ctx.strokeStyle = borderSub;
        ctx.beginPath();
        ctx.moveTo(GUTTER_W, sy + s.h);
        ctx.lineTo(W, sy + s.h);
        ctx.stroke();

        // Render raw text pills for parsed chords + editable raw chars on active chord row
        const lineChords = ast.chords.filter((ch) => ch.line === s.line);
        if (caret.line === s.line) {
          const raw = musicOfLine(docLines, s.line);
          ctx.font = `600 12px ${fontMono}`;
          ctx.textBaseline = 'middle';
          ctx.textAlign = 'left';
          for (let c = visStartCol; c < Math.min(raw.length, visEndCol); c++) {
            const ch = raw[c];
            if (ch === ' ') continue;
            ctx.fillStyle = '#38bdf8';
            ctx.fillText(ch, GUTTER_W + c * colWidth - scrollX + 3, sy + s.h * 0.5);
          }
          const cx = GUTTER_W + caret.col * colWidth - scrollX;
          ctx.fillStyle = 'rgba(56,189,248,0.2)';
          ctx.fillRect(cx, sy + 1, colWidth, s.h - 2);
          ctx.fillStyle = '#38bdf8';
          ctx.fillRect(cx, sy + 1, 2, s.h - 2);
        } else {
          ctx.font = `600 11.5px ${fontMono}`;
          ctx.textBaseline = 'middle';
          ctx.textAlign = 'left';
          for (const ch of lineChords) {
            if (ch.col < visStartCol - 8 || ch.col > visEndCol) continue;
            const px = GUTTER_W + ch.col * colWidth - scrollX;
            const label = ch.raw || ch.root;
            const pw = Math.max(24, ctx.measureText(label).width + 12);
            drawRoundedRect(ctx, px + 1, sy + 3, pw, s.h - 6, 5);
            ctx.fillStyle = ch.isNone ? 'rgba(148,163,184,0.14)' : 'rgba(56,189,248,0.16)';
            ctx.fill();
            ctx.strokeStyle = ch.isNone ? borderStr : 'rgba(56,189,248,0.45)';
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.fillStyle = ch.isNone ? txtMut : txtPri;
            ctx.fillText(label, px + 7, sy + s.h * 0.5);
          }
        }
        continue;
      }

      // ─── VOICE LANE ─────────────────────────────────────────────────────
      const v = s.voice!;
      const vColor = voiceAccentColor(v, cs);
      const isPerc = v.kind === 1 || v.kind === 2 || v.clef === 'percussion';
      const visAbove = s.visibleAuxAbove ?? [];
      const visBelow = s.visibleAuxBelow ?? [];
      const pTop = RULER_H + (s.pitchTopY ?? s.y) - scrollY;
      const pH = s.pitchH ?? 60;

      // Above-aux row backgrounds & text
      for (let i = 0; i < visAbove.length; i++) {
        const ln = visAbove[i];
        const ay = sy + i * AUX_ROW_H;
        ctx.fillStyle = cAuxBg;
        ctx.fillRect(GUTTER_W, ay, viewW, AUX_ROW_H);
        ctx.strokeStyle = borderSub;
        ctx.lineWidth = 0.7;
        ctx.beginPath();
        ctx.moveTo(GUTTER_W, ay + AUX_ROW_H);
        ctx.lineTo(W, ay + AUX_ROW_H);
        ctx.stroke();

        // Highlight pipe spans `|...|`
        const rowInfo = ast.rows.find((r) => r.line === ln);
        if (rowInfo?.pipeSpans) {
          ctx.fillStyle = 'rgba(99,102,241,0.12)';
          for (const [ps, pe] of rowInfo.pipeSpans) {
            const x1 = GUTTER_W + ps * colWidth - scrollX;
            const x2 = GUTTER_W + pe * colWidth - scrollX;
            ctx.fillRect(x1, ay + 1, Math.max(colWidth, x2 - x1), AUX_ROW_H - 2);
          }
        }

        const raw = musicOfLine(docLines, ln);
        ctx.font = `600 11.5px ${fontMono}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        for (let c = visStartCol; c < Math.min(raw.length, visEndCol); c++) {
          const ch = raw[c];
          if (ch === ' ') continue;
          ctx.fillStyle = isAuxSym(ch) ? modeAux : ch === '|' || ch === '\\' ? accent : txtSec;
          ctx.fillText(ch, GUTTER_W + c * colWidth - scrollX + colWidth * 0.5, ay + AUX_ROW_H * 0.5);
        }

        if (caret.line === ln) {
          const cx = GUTTER_W + caret.col * colWidth - scrollX;
          ctx.fillStyle = 'rgba(245,158,11,0.22)';
          ctx.fillRect(cx, ay + 1, colWidth, AUX_ROW_H - 2);
          ctx.fillStyle = modeAux;
          ctx.fillRect(cx, ay + 1, 2, AUX_ROW_H - 2);
        }
      }

      // Octave / Pitch bands (absolute vertical display!)
      if (isPerc) {
        ctx.fillStyle = cEven;
        ctx.fillRect(GUTTER_W, pTop, viewW, pH);
        ctx.strokeStyle = cBeat;
        ctx.beginPath();
        ctx.moveTo(GUTTER_W, pTop + pH * 0.5);
        ctx.lineTo(W, pTop + pH * 0.5);
        ctx.stroke();
      } else if (pitchMode === 'octave-band') {
        const minO = s.minOct ?? 3;
        const maxO = s.maxOct ?? 5;
        for (let o = maxO; o >= minO; o--) {
          const by = pTop + (maxO - o) * OCT_BAND_H;
          ctx.fillStyle = o % 2 === 0 ? cEven : cOdd;
          ctx.fillRect(GUTTER_W, by, viewW, OCT_BAND_H);
          // Subtle band divider
          ctx.strokeStyle = o === 4 ? cC4 : borderSub;
          ctx.lineWidth = o === 4 ? 1.4 : 0.7;
          ctx.beginPath();
          ctx.moveTo(GUTTER_W, by + OCT_BAND_H);
          ctx.lineTo(W, by + OCT_BAND_H);
          ctx.stroke();
        }
      } else if (pitchMode === 'diatonic-roll') {
        const minD = s.minDia ?? 21;
        const maxD = s.maxDia ?? 42;
        for (let d = maxD; d >= minD; d--) {
          const by = pTop + (maxD - d) * DIA_STEP_H;
          const isC = ((d % 7) + 7) % 7 === 0;
          ctx.fillStyle = isC ? cOdd : cEven;
          ctx.fillRect(GUTTER_W, by, viewW, DIA_STEP_H);
          if (isC) {
            ctx.strokeStyle = d === 28 ? cC4 : borderSub;
            ctx.lineWidth = d === 28 ? 1.3 : 0.7;
            ctx.beginPath();
            ctx.moveTo(GUTTER_W, by + DIA_STEP_H);
            ctx.lineTo(W, by + DIA_STEP_H);
            ctx.stroke();
          }
        }
      } else {
        // chromatic-roll
        const minM = s.minMidi ?? 48;
        const maxM = s.maxMidi ?? 84;
        const blacks = new Set([1, 3, 6, 8, 10]);
        for (let m = maxM; m >= minM; m--) {
          const by = pTop + (maxM - m) * CHROM_STEP_H;
          ctx.fillStyle = blacks.has(m % 12) ? cAuxBg : cEven;
          ctx.fillRect(GUTTER_W, by, viewW, CHROM_STEP_H);
          if (m % 12 === 0) {
            ctx.strokeStyle = m === 60 ? cC4 : borderSub;
            ctx.lineWidth = m === 60 ? 1.3 : 0.6;
            ctx.beginPath();
            ctx.moveTo(GUTTER_W, by + CHROM_STEP_H);
            ctx.lineTo(W, by + CHROM_STEP_H);
            ctx.stroke();
          }
        }
      }

      // Vertical measure / beat / half-beat grid lines
      const bm = getBeatMetrics(ast, v.workIdx, visStartCol);
      for (let c = visStartCol; c <= visEndCol; c++) {
        const rel = c - bm.segStart;
        if (rel < 0) continue;
        const isBar = rel % bm.measureCols === 0;
        const isBeat = !isBar && rel % bm.beatCols === 0;
        const isHalf = !isBar && !isBeat && bm.halfBeatCols >= 1 && rel % bm.halfBeatCols === 0;
        if (!isBar && !isBeat && !isHalf) continue;
        const gx = Math.floor(GUTTER_W + c * colWidth - scrollX) + 0.5;
        ctx.strokeStyle = isBar ? cBar : isBeat ? cBeat : cHalf;
        ctx.lineWidth = isBar ? 1.2 : 0.75;
        if (isHalf) ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(gx, sy);
        ctx.lineTo(gx, pTop + pH);
        ctx.stroke();
        if (isHalf) ctx.setLineDash([]);
      }

      // Highlight `=` <-> `|__` pairing spans subtly when raw line contains `=`
      const voiceRaw = musicOfLine(docLines, v.line);
      for (let c = visStartCol; c < Math.min(voiceRaw.length, visEndCol); c++) {
        if (voiceRaw[c] === '=') {
          const ex = GUTTER_W + c * colWidth - scrollX;
          ctx.strokeStyle = 'rgba(167,139,250,0.55)';
          ctx.setLineDash([3, 2]);
          ctx.strokeRect(ex + 1, sy + 1, colWidth - 2, pTop + pH - sy - 2);
          ctx.setLineDash([]);
        }
      }

      // Selection range highlight
      if (selection && selection.line === v.line) {
        const lo = Math.min(selection.colStart, selection.colEnd);
        const hi = Math.max(selection.colStart, selection.colEnd);
        const sx1 = GUTTER_W + lo * colWidth - scrollX;
        const sx2 = GUTTER_W + hi * colWidth - scrollX;
        ctx.fillStyle = 'rgba(99, 102, 241, 0.22)';
        ctx.fillRect(sx1, pTop, Math.max(colWidth, sx2 - sx1), pH);
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1;
        ctx.strokeRect(sx1 + 0.5, pTop + 0.5, Math.max(colWidth, sx2 - sx1) - 1, pH - 1);
      }

      // Active voice caret column highlight (works on virtual whitespace past EOL!)
      if (caret.line === v.line) {
        const cx = GUTTER_W + caret.col * colWidth - scrollX;
        ctx.fillStyle = editMode === 'aux-ins' ? 'rgba(245, 158, 11, 0.16)' : 'rgba(99, 102, 241, 0.14)';
        ctx.fillRect(cx, pTop, colWidth, pH);
        ctx.fillStyle = editMode === 'aux-ins' ? modeAux : accent;
        ctx.fillRect(cx, pTop, editMode === 'aux-ins' ? 2.5 : 2, pH);
      }

      // Group chord stem connectors (notes sharing same col)
      const colYs = new Map<number, number[]>();
      const defaultAccu = ast.timeSegs?.[0]?.accu > 0 ? ast.timeSegs[0].accu : 4;

      const resolveAnimY = (n: AstNote): number => {
        const relY = noteToY(s, n, pitchMode) - (s.pitchTopY ?? 0);
        const key = `${v.index}:${n.col}:${n.grpOrd}`;
        const anim = animNoteRef.current.get(key);
        if (!anim) return pTop + relY;
        const u = Math.min(1, (nowMs - anim.startMs) / 120);
        // Smooth ease-out overshoot spring
        const ease = 1 - Math.pow(1 - u, 3) * Math.cos(u * Math.PI * 0.45);
        return pTop + anim.fromY + (anim.toY - anim.fromY) * ease;
      };

      // Draw removed ghost notes if reviewing AI diff
      if (diffPair?.base) {
        const bv = diffPair.base.voices.find((x) => x.index === v.index);
        if (bv) {
          for (const bn of bv.notes) {
            if (bn.isRest || bn.col < visStartCol - 4 || bn.col > visEndCol + 2) continue;
            const k = `${v.index}:${bn.col}:${bn.grpOrd}`;
            if (!nextNoteMap.has(k)) {
              const nx = GUTTER_W + bn.col * colWidth - scrollX;
              const ny = pTop + (noteToY(s, bn, pitchMode) - (s.pitchTopY ?? 0));
              const nw = Math.max(colWidth - 2, (bn.dur / 60) * defaultAccu * colWidth - 3);
              ctx.save();
              ctx.globalAlpha = 0.55;
              ctx.strokeStyle = danger;
              ctx.setLineDash([3, 2]);
              drawRoundedRect(ctx, nx + 1, ny - 8, nw, 16, 4);
              ctx.stroke();
              ctx.restore();
            }
          }
        }
      }

      // Collect Ys for chord stem connectors
      for (const n of v.notes) {
        if (n.isRest || n.col < visStartCol - 8 || n.col > visEndCol + 2) continue;
        if (!showGhostNotes && n.originKind >= 1 && n.originKind <= 3) continue;
        const ny = resolveAnimY(n);
        const arr = colYs.get(n.col);
        if (arr) arr.push(ny);
        else colYs.set(n.col, [ny]);
      }
      ctx.strokeStyle = vColor;
      ctx.lineWidth = 1.6;
      ctx.globalAlpha = 0.45;
      for (const [c, ys] of colYs.entries()) {
        if (ys.length < 2) continue;
        const gx = GUTTER_W + c * colWidth - scrollX + colWidth * 0.5;
        ctx.beginPath();
        ctx.moveTo(gx, Math.min(...ys));
        ctx.lineTo(gx, Math.max(...ys));
        ctx.stroke();
      }
      ctx.globalAlpha = 1;

      // Render Notes!
      const noteHeadBySlot = new Map<number, { x: number; y: number }>();
      const pillH = pitchMode === 'octave-band' ? 18 : pitchMode === 'diatonic-roll' ? 14 : 12;

      for (const n of v.notes) {
        if (n.col < visStartCol - 12 || n.col > visEndCol + 2) continue;
        const isGhost = n.originKind >= 1 && n.originKind <= 3;
        if (isGhost && !showGhostNotes) continue;

        const nx = GUTTER_W + n.col * colWidth - scrollX;
        const colsDur = Math.max(0.45, (n.dur / 60) * defaultAccu);
        const nw = Math.max(colWidth - 2, colsDur * colWidth - 3);
        const ny = resolveAnimY(n);

        if (n.lyricSlot >= 0) {
          noteHeadBySlot.set(n.lyricSlot, { x: nx + colWidth * 0.5, y: ny + pillH * 0.5 });
        }

        if (n.isRest) {
          ctx.fillStyle = txtMut;
          ctx.font = `500 11px ${fontMono}`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('0', nx + colWidth * 0.5, ny);
          continue;
        }

        // Diff coloring if active
        let fillCol = vColor;
        let diffRing = '';
        if (diffPair?.base && diffPair?.next) {
          const k = `${v.index}:${n.col}:${n.grpOrd}`;
          const prev = baseNoteMap.get(k);
          if (!prev) {
            fillCol = success;
            diffRing = success;
          } else if (prev.midi !== n.midi || prev.dur !== n.dur) {
            fillCol = modeAux;
            diffRing = modeAux;
          }
        }

        const isHovered = hoverInfo && hoverInfo.voiceLine === v.line && hoverInfo.lyricSlot === n.lyricSlot && n.lyricSlot >= 0;
        const isAtCaret = caret.line === v.line && caret.col === n.col;

        ctx.save();
        if (isGhost) ctx.globalAlpha = 0.42;

        // Duration tail bar
        drawRoundedRect(ctx, nx + 1, ny - pillH * 0.5, nw, pillH, 4.5);
        ctx.fillStyle = fillCol;
        ctx.globalAlpha = isGhost ? 0.22 : 0.28;
        ctx.fill();

        // Crisp note head capsule
        const headW = Math.min(nw, Math.max(colWidth - 2, 16));
        drawRoundedRect(ctx, nx + 1, ny - pillH * 0.5, headW, pillH, 4.5);
        ctx.globalAlpha = isGhost ? 0.52 : 0.94;
        ctx.fillStyle = fillCol;
        ctx.fill();

        if (isAtCaret || isHovered || diffRing) {
          ctx.globalAlpha = 1;
          ctx.strokeStyle = diffRing || (editMode === 'aux-ins' ? '#fff' : txtPri);
          ctx.lineWidth = isAtCaret ? 2 : 1.5;
          drawRoundedRect(ctx, nx + 0.5, ny - pillH * 0.5 - 0.5, nw + 1, pillH + 1, 5);
          ctx.stroke();
        }

        // Jianpu digit + accidental inside head
        ctx.globalAlpha = isGhost ? 0.85 : 1;
        const acc = n.alter === 1 ? '♯' : n.alter === -1 ? '♭' : '';
        const degTxt = isPerc ? '×' : n.degree >= 1 && n.degree <= 7 ? String(n.degree) : n.step;
        ctx.fillStyle = theme === 'dark' ? '#0b0e14' : '#ffffff';
        ctx.font = `700 ${pitchMode === 'octave-band' ? 11.5 : 9.5}px ${fontMono}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(acc ? acc + degTxt : degTxt, nx + 1 + headW * 0.5, ny + 0.5);

        // Tuplet bracket micro-tag
        if (n.tmActual > 0 && n.tupletPos === 1) {
          ctx.fillStyle = txtSec;
          ctx.font = `700 8.5px ${fontMono}`;
          ctx.fillText(String(n.tmActual), nx + nw * 0.5, ny - pillH * 0.5 - 5);
        }

        // Compact-mode inline aux badges
        if (auxMode === 'compact' && n.auxMarks?.length) {
          ctx.fillStyle = modeAux;
          ctx.font = `700 9px ${fontMono}`;
          ctx.textAlign = 'left';
          ctx.fillText(n.auxMarks.join(''), nx + headW + 2, ny - pillH * 0.5 + 3);
        }

        // Cross-bar / tie arc
        if (n.tieStart) {
          ctx.strokeStyle = fillCol;
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.moveTo(nx + nw - 2, ny - pillH * 0.5);
          ctx.quadraticCurveTo(nx + nw + 6, ny - pillH * 0.5 - 8, nx + nw + 12, ny - pillH * 0.5);
          ctx.stroke();
        }
        ctx.restore();
      }

      // Draw unrecognized/raw non-note source characters (e.g., mark names, typing in progress) subtly
      ctx.font = `10px ${fontMono}`;
      ctx.fillStyle = txtMut;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      for (let c = visStartCol; c < Math.min(voiceRaw.length, visEndCol); c++) {
        const ch = voiceRaw[c];
        if (ch === ' ' || (ch >= '0' && ch <= '9') || ch === '_' || ch === '-') continue;
        if (/[A-Za-z@~^{}()|]/.test(ch)) {
          ctx.fillText(ch, GUTTER_W + c * colWidth - scrollX + colWidth * 0.5, pTop + pH - 2);
        }
      }

      // Below-aux rows
      for (let i = 0; i < visBelow.length; i++) {
        const ln = visBelow[i];
        const by = pTop + pH + i * AUX_ROW_H;
        ctx.fillStyle = cAuxBg;
        ctx.fillRect(GUTTER_W, by, viewW, AUX_ROW_H);
        const raw = musicOfLine(docLines, ln);
        ctx.font = `11px ${fontMono}`;
        ctx.fillStyle = txtSec;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        for (let c = visStartCol; c < Math.min(raw.length, visEndCol); c++) {
          const ch = raw[c];
          if (ch !== ' ') ctx.fillText(ch, GUTTER_W + c * colWidth - scrollX + colWidth * 0.5, by + AUX_ROW_H * 0.5);
        }
      }

      // Lyric strip + sparse sidecar drafts + hover pairing arc!
      if (s.hasLyricStrip && s.lyricY !== undefined) {
        const ly = RULER_H + s.lyricY - scrollY;
        ctx.fillStyle = cLyrBg;
        ctx.fillRect(GUTTER_W, ly, viewW, LYRIC_H);
        ctx.strokeStyle = borderSub;
        ctx.lineWidth = 0.7;
        ctx.beginPath();
        ctx.moveTo(GUTTER_W, ly);
        ctx.lineTo(W, ly);
        ctx.stroke();

        const vDrafts = new Map<number, SparseLyricDraft>();
        for (const d of lyricDrafts) {
          if (d.voiceLine === v.line) vDrafts.set(d.slot, d);
        }

        ctx.font = `12px ${fontUi}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';

        for (const n of v.notes) {
          if (n.lyricSlot < 0 || n.col < visStartCol - 6 || n.col > visEndCol + 4) continue;
          const draft = vDrafts.get(n.lyricSlot);
          const txt = draft ? draft.text : n.lyric;
          if (!txt) continue;
          const lx = GUTTER_W + n.col * colWidth - scrollX + colWidth * 0.5;
          const isHov = hoverInfo?.voiceLine === v.line && hoverInfo?.lyricSlot === n.lyricSlot;

          if (draft) {
            // Dashed translucent capsule for .tympproj.json sparse draft
            const tw = Math.max(20, ctx.measureText(txt).width + 10);
            ctx.save();
            ctx.fillStyle = 'rgba(245, 158, 11, 0.12)';
            ctx.strokeStyle = modeAux;
            ctx.setLineDash([3, 2]);
            ctx.lineWidth = 1;
            drawRoundedRect(ctx, lx - tw * 0.5, ly + 3, tw, LYRIC_H - 6, 5);
            ctx.fill();
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.fillStyle = modeAux;
            ctx.fillText(txt, lx, ly + LYRIC_H * 0.5 + 0.5);
            ctx.restore();
          } else {
            if (isHov) {
              const tw = Math.max(20, ctx.measureText(txt).width + 8);
              drawRoundedRect(ctx, lx - tw * 0.5, ly + 3, tw, LYRIC_H - 6, 4);
              ctx.fillStyle = 'rgba(99,102,241,0.22)';
              ctx.fill();
            }
            ctx.fillStyle = txt === '-' ? txtMut : txtPri;
            ctx.fillText(txt, lx, ly + LYRIC_H * 0.5 + 0.5);
          }

          // Hover pairing Bezier arc linking lyric syllable <-> exact lyricSlot note!
          if (isHov) {
            const head = noteHeadBySlot.get(n.lyricSlot);
            if (head) {
              ctx.save();
              ctx.strokeStyle = draft ? modeAux : playheadCol;
              ctx.lineWidth = 1.4;
              ctx.setLineDash([3, 2]);
              ctx.beginPath();
              ctx.moveTo(lx, ly + 2);
              ctx.quadraticCurveTo(lx + 10, (ly + head.y) * 0.5, head.x, head.y);
              ctx.stroke();
              ctx.restore();
            }
          }
        }
      }

      // Lane bottom border
      ctx.strokeStyle = borderStr;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(GUTTER_W, sy + s.h);
      ctx.lineTo(W, sy + s.h);
      ctx.stroke();
    }

    // Playhead vertical laser beam
    const phX = GUTTER_W + playCol * colWidth - scrollX;
    if (phX >= GUTTER_W - 2 && phX <= W + 2) {
      ctx.strokeStyle = playheadCol;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(phX, RULER_H);
      ctx.lineTo(phX, H);
      ctx.stroke();
    }

    ctx.restore(); // end music body clip

    // ─── 2. TOP MEASURE / BEAT RULER ────────────────────────────────────
    ctx.fillStyle = bgPanel;
    ctx.fillRect(GUTTER_W, 0, viewW, RULER_H);
    ctx.strokeStyle = borderStr;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, RULER_H - 0.5);
    ctx.lineTo(W, RULER_H - 0.5);
    ctx.stroke();

    ctx.save();
    ctx.beginPath();
    ctx.rect(GUTTER_W, 0, viewW, RULER_H);
    ctx.clip();

    const rBm = getBeatMetrics(ast, 0, visStartCol);
    // Loop bracket on ruler
    if (loopEnabled && loopRange[1] > loopRange[0]) {
      const lx1 = GUTTER_W + loopRange[0] * colWidth - scrollX;
      const lx2 = GUTTER_W + loopRange[1] * colWidth - scrollX;
      ctx.fillStyle = 'rgba(45, 212, 191, 0.35)';
      ctx.fillRect(lx1, 0, lx2 - lx1, 5);
    }

    for (let c = visStartCol; c <= visEndCol; c++) {
      const rel = c - rBm.segStart;
      if (rel < 0) continue;
      const gx = Math.floor(GUTTER_W + c * colWidth - scrollX) + 0.5;
      if (rel % rBm.measureCols === 0) {
        const mb = colToMeasureBeat(ast, 0, c);
        ctx.strokeStyle = cBar;
        ctx.beginPath();
        ctx.moveTo(gx, 6);
        ctx.lineTo(gx, RULER_H);
        ctx.stroke();
        ctx.fillStyle = txtPri;
        ctx.font = `700 10.5px ${fontMono}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(`M${mb.measure}`, gx + 4, 15);
      } else if (rel % rBm.beatCols === 0) {
        const beatNo = Math.floor((rel % rBm.measureCols) / rBm.beatCols) + 1;
        ctx.strokeStyle = cBeat;
        ctx.beginPath();
        ctx.moveTo(gx, 18);
        ctx.lineTo(gx, RULER_H);
        ctx.stroke();
        if (colWidth >= 14) {
          ctx.fillStyle = txtMut;
          ctx.font = `9.5px ${fontMono}`;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(`.${beatNo}`, gx + 2, 20);
        }
      }
    }

    // Direction markers (tempo / dynamic) along ruler top
    for (const d of ast.directions ?? []) {
      if (d.col < visStartCol - 4 || d.col > visEndCol) continue;
      if (d.kind === 'tempo' && d.tempo > 0) {
        const dx = GUTTER_W + d.col * colWidth - scrollX;
        ctx.fillStyle = modeAux;
        ctx.font = `700 9.5px ${fontMono}`;
        ctx.textAlign = 'left';
        ctx.fillText(`♩=${Math.round(d.tempo)}`, dx + 28, 15);
      }
    }

    // Playhead triangle marker
    if (phX >= GUTTER_W - 6 && phX <= W + 6) {
      ctx.fillStyle = playheadCol;
      ctx.beginPath();
      ctx.moveTo(phX - 6, RULER_H - 9);
      ctx.lineTo(phX + 6, RULER_H - 9);
      ctx.lineTo(phX, RULER_H);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();

    // ─── 3. PINNED LEFT GUTTER (Voice names + Octave band labels) ───────
    ctx.fillStyle = bgPanel;
    ctx.fillRect(0, RULER_H, GUTTER_W, viewH);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, RULER_H, GUTTER_W, viewH);
    ctx.clip();

    for (const s of layout.strips) {
      const sy = RULER_H + s.y - scrollY;
      if (sy + s.h < RULER_H - 10 || sy > H + 10) continue;

      if (s.kind === 'group_head') {
        ctx.fillStyle = bgPanelAlt;
        ctx.fillRect(0, sy, GUTTER_W, s.h);
        ctx.fillStyle = txtMut;
        ctx.font = `600 10px ${fontMono}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(`GROUP #${s.groupIdx + 1}  L${s.line}`, 10, sy + s.h * 0.5);
        continue;
      }

      if (s.kind === 'chord') {
        ctx.fillStyle = cChordBg;
        ctx.fillRect(0, sy, GUTTER_W, s.h);
        ctx.fillStyle = '#38bdf8';
        ctx.font = `600 10.5px ${fontUi}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText('和弦 Chords', 10, sy + s.h * 0.5);
        ctx.fillStyle = txtMut;
        ctx.font = `9.5px ${fontMono}`;
        ctx.textAlign = 'right';
        ctx.fillText(`L${s.line}`, GUTTER_W - 8, sy + s.h * 0.5);
        continue;
      }

      const v = s.voice!;
      const vColor = voiceAccentColor(v, cs);
      const isPerc = v.kind === 1 || v.kind === 2 || v.clef === 'percussion';
      const pTop = RULER_H + (s.pitchTopY ?? s.y) - scrollY;
      const pH = s.pitchH ?? 60;
      const isActive = caret.line === v.line || v.auxAboveLines.includes(caret.line);

      ctx.fillStyle = isActive ? bgPanelAlt : bgPanel;
      ctx.fillRect(0, sy, GUTTER_W, s.h);

      // Left family color accent bar
      ctx.fillStyle = vColor;
      ctx.fillRect(0, sy, 3.5, s.h);

      // Aux row badges in gutter
      const visAbove = s.visibleAuxAbove ?? [];
      for (let i = 0; i < visAbove.length; i++) {
        const ay = sy + i * AUX_ROW_H;
        ctx.fillStyle = modeAux;
        ctx.font = `600 9px ${fontMono}`;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText(`aux L${visAbove[i]}`, GUTTER_W - 6, ay + AUX_ROW_H * 0.5);
      }

      // Voice title
      ctx.fillStyle = txtPri;
      ctx.font = `600 11.5px ${fontUi}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      const label = v.isMelody
        ? '主唱 Melody'
        : v.isHarmony
        ? `和声 ${v.id || 'H'}`
        : v.nameZh || v.nameEn || v.id || `Voice ${v.index + 1}`;
      ctx.fillText(label.slice(0, 11), 10, pTop + 5);

      ctx.fillStyle = txtMut;
      ctx.font = `9.5px ${fontMono}`;
      const hiddenAux = v.auxAboveLines.length - visAbove.length;
      ctx.fillText(
        `L${v.line} >${v.octaveBase}${hiddenAux > 0 ? ` +${hiddenAux}aux` : ''}`,
        10,
        pTop + 21
      );

      // Right-edge absolute octave labels inside gutter
      if (!isPerc && pitchMode === 'octave-band') {
        const minO = s.minOct ?? 3;
        const maxO = s.maxOct ?? 5;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        for (let o = maxO; o >= minO; o--) {
          const by = pTop + (maxO - o) * OCT_BAND_H;
          ctx.fillStyle = o === 4 ? accent : txtMut;
          ctx.font = `${o === 4 ? '700' : '500'} 9.5px ${fontMono}`;
          ctx.fillText(`O${o} ${OCT_ZH[o] ?? ''}`, GUTTER_W - 6, by + OCT_BAND_H * 0.5);
        }
      } else if (!isPerc && pitchMode === 'chromatic-roll') {
        // Miniature piano-key ticks on right edge of gutter
        const minM = s.minMidi ?? 48;
        const maxM = s.maxMidi ?? 84;
        const blacks = new Set([1, 3, 6, 8, 10]);
        for (let m = maxM; m >= minM; m--) {
          const by = pTop + (maxM - m) * CHROM_STEP_H;
          ctx.fillStyle = blacks.has(m % 12) ? '#202634' : '#cbd5e1';
          ctx.fillRect(GUTTER_W - (blacks.has(m % 12) ? 11 : 16), by, blacks.has(m % 12) ? 11 : 16, CHROM_STEP_H - 0.5);
          if (m % 12 === 0) {
            ctx.fillStyle = m === 60 ? accent : txtMut;
            ctx.font = `8px ${fontMono}`;
            ctx.textAlign = 'right';
            ctx.textBaseline = 'middle';
            ctx.fillText(`C${Math.floor(m / 12) - 1}`, GUTTER_W - 19, by + CHROM_STEP_H * 0.5);
          }
        }
      } else if (!isPerc && pitchMode === 'diatonic-roll') {
        const minD = s.minDia ?? 21;
        const maxD = s.maxDia ?? 42;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        for (let d = maxD; d >= minD; d--) {
          if (((d % 7) + 7) % 7 === 0) {
            const o = Math.floor(d / 7);
            const by = pTop + (maxD - d) * DIA_STEP_H;
            ctx.fillStyle = o === 4 ? accent : txtMut;
            ctx.font = `8.5px ${fontMono}`;
            ctx.fillText(`C${o}`, GUTTER_W - 6, by + DIA_STEP_H * 0.5);
          }
        }
      }

      // Lyric row label
      if (s.hasLyricStrip && s.lyricY !== undefined) {
        const ly = RULER_H + s.lyricY - scrollY;
        ctx.fillStyle = cLyrBg;
        ctx.fillRect(3.5, ly, GUTTER_W - 3.5, LYRIC_H);
        ctx.fillStyle = txtMut;
        ctx.font = `9.5px ${fontUi}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const dCount = lyricDrafts.filter((d) => d.voiceLine === v.line).length;
        ctx.fillText(dCount > 0 ? `歌词 (${dCount}草稿)` : '歌词 Lyrics', 10, ly + LYRIC_H * 0.5);
      }

      ctx.strokeStyle = borderStr;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, sy + s.h);
      ctx.lineTo(GUTTER_W, sy + s.h);
      ctx.stroke();
    }
    ctx.restore();

    // Top-left corner header + vertical gutter divider
    ctx.fillStyle = bgPanel;
    ctx.fillRect(0, 0, GUTTER_W, RULER_H);
    ctx.strokeStyle = borderStr;
    ctx.beginPath();
    ctx.moveTo(GUTTER_W - 0.5, 0);
    ctx.lineTo(GUTTER_W - 0.5, H);
    ctx.moveTo(0, RULER_H - 0.5);
    ctx.lineTo(GUTTER_W, RULER_H - 0.5);
    ctx.stroke();

    const seg0 = ast.timeSegs?.[0];
    ctx.fillStyle = txtSec;
    ctx.font = `700 10.5px ${fontMono}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const keyTxt = seg0 ? `${seg0.beats}/${seg0.beatType} · ♩${Math.round(seg0.tempo || 120)}` : '4/4';
    ctx.fillText(keyTxt, 10, RULER_H * 0.5);
    ctx.fillStyle = editMode === 'aux-ins' ? modeAux : accent;
    ctx.textAlign = 'right';
    ctx.fillText(editMode === 'aux-ins' ? 'AUX-INS' : 'EDIT', GUTTER_W - 8, RULER_H * 0.5);
  }, [
    ast, docLines, layout, size, scrollX, scrollY, colWidth, caret, selection, editMode,
    pitchMode, auxMode, showGhostNotes, theme, playCol, loopEnabled, loopRange,
    hoverInfo, lyricDrafts, diffPair, animTick,
  ]);

  // Hit-test pointer coordinates -> physical line, column, zone
  const hitTest = useCallback(
    (clientX: number, clientY: number) => {
      const rect = hostRef.current?.getBoundingClientRect();
      if (!rect) return null;
      const mx = clientX - rect.left;
      const my = clientY - rect.top;
      const col = Math.max(0, Math.floor((mx - GUTTER_W + scrollX) / colWidth));
      if (my < RULER_H) {
        return { zone: 'ruler' as const, col, line: caret.line };
      }
      const docY = my - RULER_H + scrollY;
      for (const s of layout.strips) {
        if (docY >= s.y && docY <= s.y + s.h) {
          if (s.kind !== 'voice') {
            return { zone: s.kind, col, line: s.line, strip: s };
          }
          const v = s.voice!;
          const relY = docY - s.y;
          const visAbove = s.visibleAuxAbove ?? [];
          if (relY < visAbove.length * AUX_ROW_H) {
            const idx = Math.floor(relY / AUX_ROW_H);
            return { zone: 'aux' as const, col, line: visAbove[idx], voice: v, strip: s };
          }
          if (s.hasLyricStrip && s.lyricY !== undefined && docY >= s.lyricY) {
            return { zone: 'lyric' as const, col, line: v.line, voice: v, strip: s };
          }
          return { zone: 'voice' as const, col, line: v.line, voice: v, strip: s };
        }
      }
      return null;
    },
    [caret.line, colWidth, layout.strips, scrollX, scrollY]
  );

  // Mouse handlers (click anywhere virtual whitespace + drag select + double-click lyric!)
  const onMouseDown = (e: React.MouseEvent) => {
    setCtxMenu(null);
    if (e.button === 2) return;
    imeInputRef.current?.focus();
    const hit = hitTest(e.clientX, e.clientY);
    if (!hit) return;
    if (hit.zone === 'ruler') {
      seekPlay(hit.col);
      return;
    }
    setAcState(null);
    setSegPop(null);
    setCaret({ line: hit.line, col: hit.col });
    setSelection(null);
    dragSelRef.current = { active: true, line: hit.line, anchorCol: hit.col };

    if (hit.zone === 'voice' && hit.voice && typingAudition) {
      const n = hit.voice.notes.find((x) => !x.isRest && x.col === hit.col);
      if (n) {
        const isPerc = hit.voice.kind === 1 || hit.voice.kind === 2;
        audioEngine.auditionNote(n.midi, Math.max(0, hit.voice.program - 1), 0.25, 76, isPerc);
      }
    }
  };

  const onMouseMove = (e: React.MouseEvent) => {
    const hit = hitTest(e.clientX, e.clientY);
    if (dragSelRef.current?.active && hit && hit.zone !== 'ruler') {
      const a = dragSelRef.current.anchorCol;
      if (hit.col !== a) {
        setSelection({ line: dragSelRef.current.line, colStart: Math.min(a, hit.col), colEnd: Math.max(a, hit.col) + 1 });
      }
      return;
    }
    if (hit && hit.voice && (hit.zone === 'lyric' || hit.zone === 'voice')) {
      const n = hit.voice.notes.find((x) => x.lyricSlot >= 0 && Math.abs(x.col - hit.col) <= 0);
      if (n) {
        if (hoverInfo?.voiceLine !== hit.voice.line || hoverInfo?.lyricSlot !== n.lyricSlot) {
          setHoverInfo({ voiceLine: hit.voice.line, lyricSlot: n.lyricSlot, col: n.col });
        }
        return;
      }
    }
    if (hoverInfo) setHoverInfo(null);
  };

  const onMouseUp = () => {
    if (dragSelRef.current) dragSelRef.current.active = false;
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    const hit = hitTest(e.clientX, e.clientY);
    if (!hit || !hit.voice) return;
    if (hit.zone === 'lyric') {
      const note =
        hit.voice.notes.find((n) => n.lyricSlot >= 0 && n.col === hit.col) ??
        hit.voice.notes.find((n) => n.lyricSlot >= 0 && Math.abs(n.col - hit.col) <= 1);
      if (note) openLyricPillAt(hit.voice, note);
    }
  };

  const onContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const hit = hitTest(e.clientX, e.clientY);
    if (!hit || hit.zone === 'ruler') return;
    setCaret({ line: hit.line, col: hit.col });
    setCtxMenu({ x: e.clientX, y: e.clientY, line: hit.line, col: hit.col, voice: hit.voice });
  };

  const onWheel = (e: React.WheelEvent) => {
    if (e.ctrlKey) return;
    const maxSX = Math.max(0, layout.totalCols * colWidth - (size.w - GUTTER_W) + 160);
    const maxSY = Math.max(0, layout.totalH - (size.h - RULER_H) + 60);
    if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      const dx = e.shiftKey && Math.abs(e.deltaX) < 1 ? e.deltaY : e.deltaX;
      setScrollX((x) => Math.max(0, Math.min(maxSX, x + dx)));
    } else {
      setScrollY((y) => Math.max(0, Math.min(maxSY, y + e.deltaY)));
    }
  };

  // Helper: execute an AUX-INS symbol edit with accurate pitch-delta toast & audition!
  const applyAuxSymbol = useCallback(
    async (voice: AstVoice, col: number, sym: AuxSym) => {
      if (!ast) return;
      const beforeNote = voice.notes.find((n) => !n.isRest && n.col === col);
      const tx = buildAuxInsertTx(content, voice.line, col, sym, ast);
      const nextAst = await commitTransaction(tx);
      if (!nextAst) return;
      const nextVoiceLine = tx.nextCaret?.line ?? voice.line;
      const afterVoice = nextAst.voices.find((v) => v.line === nextVoiceLine || v.index === voice.index);
      const afterNote = afterVoice?.notes.find((n) => !n.isRest && n.col === col);

      if (beforeNote && afterNote) {
        if (beforeNote.midi !== afterNote.midi) {
          const diff = afterNote.midi - beforeNote.midi;
          const octTag = diff === 12 ? '+8va' : diff === -12 ? '-8va' : diff > 0 ? `+${diff}st` : `${diff}st`;
          showToast(`${fmtPitch(beforeNote)} → ${fmtPitch(afterNote)} (${octTag})`, 'success');
        } else {
          showToast(`§11 表值不变，已写入 '${sym}'`, 'info');
        }
        if (typingAudition) {
          audioEngine.auditionNote(afterNote.midi, Math.max(0, voice.program - 1), 0.3, 86, voice.kind !== 0);
        }
      } else {
        showToast(`已在机动行写入 '${sym}'${tx.autoCreatedAuxLine ? '（自动新增一行并同步 @lN）' : ''}`, 'info');
      }
    },
    [ast, commitTransaction, content, showToast, typingAudition]
  );

  // Commit handler for LyricPill
  const handleLyricCommit = useCallback(
    async (input: string, mode: 'overwrite' | 'ripple-insert' | 'delete', advance: -1 | 0 | 1) => {
      if (!ast || !lyricPill) return;
      const res = buildSetNoteLyricTx(
        content,
        ast,
        {
          voiceLine: lyricPill.voiceLine,
          targetSlot: lyricPill.targetSlot,
          targetCol: lyricPill.targetCol,
          input,
          mode,
          gapStrategy: lyricGapStrategy,
        },
        lyricDrafts
      );

      if (res.nextDrafts !== lyricDrafts) {
        updateLyricDrafts(res.nextDrafts);
      }
      let activeAst: AstResponse | null = ast;
      if (res.tx) {
        activeAst = (await commitTransaction(res.tx)) ?? ast;
      } else if (res.notice) {
        showToast(res.notice, res.savedAsDraft ? 'warn' : 'info');
      }

      if (advance === 0) {
        setLyricPill(null);
        imeInputRef.current?.focus();
        return;
      }

      // Jump to next/previous attachable lyricSlot note (skipping rests, chords, noLyric!)
      const nextVoice = activeAst.voices.find((v) => v.line === lyricPill.voiceLine);
      if (!nextVoice) {
        setLyricPill(null);
        return;
      }
      const attachable = nextVoice.notes.filter((n) => n.lyricSlot >= 0).sort((a, b) => a.lyricSlot - b.lyricSlot);
      const targetIdx = attachable.findIndex((n) => n.lyricSlot === lyricPill.targetSlot) + advance;
      const nextNote = attachable[targetIdx];
      if (!nextNote) {
        setLyricPill(null);
        showToast(advance > 0 ? '已到达本声部最后一个可填词音符' : '已到达第一个可填词音符', 'info');
        imeInputRef.current?.focus();
        return;
      }
      setCaret({ line: nextVoice.line, col: nextNote.col });
      ensureCaretVisible(nextVoice.line, nextNote.col);
      if (typingAudition) {
        audioEngine.auditionNote(nextNote.midi, Math.max(0, nextVoice.program - 1), 0.22, 72);
      }
      const pos = getCaretScreenPos(nextVoice.line, nextNote.col, true);
      const nextDraft = res.nextDrafts.find((d) => d.voiceLine === nextVoice.line && d.slot === nextNote.lyricSlot);
      const lyrLine = nextVoice.lyricLines[0] ?? -1;
      const freshLines = splitDocLines(useStudioStore.getState().content).lines;
      const toks = lyrLine > 0 ? tokenizeLyricLine(musicOfLine(freshLines, lyrLine)).tokens : [];
      setLyricPill({
        voiceLine: nextVoice.line,
        targetSlot: nextNote.lyricSlot,
        targetCol: nextNote.col,
        initialText: nextDraft?.text ?? nextNote.lyric ?? '',
        x: pos.x,
        y: pos.y,
        hasLeadingGap: toks.length === 0 && nextNote.lyricSlot > 0,
        isDraft: Boolean(nextDraft),
      });
    },
    [
      ast, commitTransaction, content, ensureCaretVisible, getCaretScreenPos,
      lyricDrafts, lyricGapStrategy, lyricPill, setCaret, showToast, typingAudition, updateLyricDrafts,
    ]
  );

  // Full Keyboard Handler on the hidden IME input / canvas host
  const handleKeyDown = async (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (!ast) return;

    // 1) Autocomplete navigation takes priority when open
    if (acState && acState.items.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setAcState((s) => (s ? { ...s, idx: (s.idx + 1) % s.items.length } : null));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setAcState((s) => (s ? { ...s, idx: (s.idx - 1 + s.items.length) % s.items.length } : null));
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        await acceptCompletion(acState.items[acState.idx]);
        return;
      }
      if (e.altKey && (e.key === 'p' || e.key === 'P')) {
        e.preventDefault();
        const pm = acState.items[acState.idx]?.previewMidi;
        if (pm) audioEngine.auditionChord(pm);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setAcState(null);
        return;
      }
    }

    const ctrl = e.ctrlKey || e.metaKey;
    const activeVoice = ast.voices.find((v) => v.line === caret.line);
    const workIdx = activeVoice?.workIdx ?? 0;
    const headWidth = ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(docLines);

    // 2) Global IDE shortcuts
    if (ctrl && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void saveCurrentFile('manual');
      return;
    }
    if (ctrl && e.key.toLowerCase() === 'z' && !e.shiftKey) {
      e.preventDefault();
      undo();
      return;
    }
    if ((ctrl && e.key.toLowerCase() === 'y') || (ctrl && e.shiftKey && e.key.toLowerCase() === 'z')) {
      e.preventDefault();
      redo();
      return;
    }
    if (ctrl && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      setModal('palette');
      return;
    }
    if (ctrl && e.key === '\\') {
      e.preventDefault();
      toggleRawSplit();
      return;
    }
    if (ctrl && e.shiftKey && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      cyclePitchMode();
      return;
    }
    if (e.altKey && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      cycleAuxMode();
      return;
    }
    if (ctrl && e.code === 'Space') {
      e.preventDefault();
      refreshAutocomplete(caret.line, caret.col, true);
      return;
    }
    if (ctrl && e.key.toLowerCase() === 'l') {
      e.preventDefault();
      if (activeVoice) {
        const note = activeVoice.notes.find((n) => n.lyricSlot >= 0 && n.col === caret.col)
          ?? activeVoice.notes.find((n) => n.lyricSlot >= 0 && n.col >= caret.col);
        if (note) openLyricPillAt(activeVoice, note);
        else showToast('当前位置没有可填词的音符', 'warn');
      }
      return;
    }

    // Copy / Cut / Paste voice bundle (with aux rows!)
    if (ctrl && (e.key.toLowerCase() === 'c' || e.key.toLowerCase() === 'x')) {
      e.preventDefault();
      const lo = selection ? Math.min(selection.colStart, selection.colEnd) : caret.col;
      const hi = selection ? Math.max(selection.colStart, selection.colEnd) : caret.col + 1;
      const bundle = copyVoiceBundle(content, caret.line, lo, hi, ast);
      setClipboardBundle(bundle);
      try {
        await navigator.clipboard.writeText(bundle.numericSlice);
      } catch { /* ignore */ }
      if (e.key.toLowerCase() === 'x') {
        await commitTransaction({
          label: `剪切 ${bundle.width} 列`,
          ops: [{ kind: 'splice_music', line: caret.line, start: lo, deleteCount: bundle.width, insert: ' '.repeat(bundle.width), headWidth }],
          prevCaret: caret,
          nextCaret: { line: caret.line, col: lo },
        });
      }
      showToast(`${e.key.toLowerCase() === 'x' ? '已剪切' : '已复制'} ${bundle.width} 列（含 ${bundle.auxAboveSlices.length} 行机动符号）`, 'info');
      return;
    }
    if (ctrl && e.key.toLowerCase() === 'v') {
      e.preventDefault();
      if (clipboardBundle) {
        const includeAux = !e.shiftKey;
        const tx = buildPasteVoiceBundleTx(content, caret.line, caret.col, clipboardBundle, includeAux, ast);
        await commitTransaction(tx);
        showToast(includeAux ? '已粘贴音符及联动机动行' : '已仅粘贴纯数字音符', 'success');
      }
      return;
    }

    // Quick octave shift Alt+Up / Alt+Down
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && activeVoice) {
      e.preventDefault();
      await applyAuxSymbol(activeVoice, caret.col, e.key === 'ArrowUp' ? "'" : '.');
      return;
    }

    // Toggle EDIT <-> AUX-INS mode with Insert key
    if (e.key === 'Insert') {
      e.preventDefault();
      toggleEditMode();
      return;
    }
    if (e.key === 'Escape' && editMode === 'aux-ins') {
      e.preventDefault();
      toggleEditMode();
      return;
    }

    // 3) Smart Beat Navigation: Tab / Shift+Tab / Alt+Arrows / Ctrl+Arrows
    if (e.key === 'Tab') {
      e.preventDefault();
      let nextC = caret.col;
      if (e.shiftKey) {
        nextC =
          shiftTabPreset === 'half-beat'
            ? nextHalfBeatCol(ast, workIdx, caret.col)
            : prevBeatCol(ast, workIdx, caret.col);
      } else {
        nextC = nextBeatCol(ast, workIdx, caret.col);
      }
      setCaret({ line: caret.line, col: nextC });
      setSelection(null);
      ensureCaretVisible(caret.line, nextC);
      return;
    }

    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const nextC = ctrl
        ? prevMeasureCol(ast, workIdx, caret.col)
        : e.altKey
        ? prevBeatCol(ast, workIdx, caret.col)
        : Math.max(0, caret.col - 1);
      if (e.shiftKey) {
        const anchor = selection ? (caret.col === selection.colEnd ? selection.colStart : selection.colEnd) : caret.col;
        setSelection({ line: caret.line, colStart: Math.min(anchor, nextC), colEnd: Math.max(anchor, nextC) });
      } else {
        setSelection(null);
      }
      setCaret({ line: caret.line, col: nextC });
      ensureCaretVisible(caret.line, nextC);
      return;
    }
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      const nextC = ctrl
        ? nextMeasureCol(ast, workIdx, caret.col)
        : e.altKey
        ? nextBeatCol(ast, workIdx, caret.col)
        : caret.col + 1;
      if (e.shiftKey) {
        const anchor = selection ? (caret.col === selection.colStart ? selection.colEnd : selection.colStart) : caret.col;
        setSelection({ line: caret.line, colStart: Math.min(anchor, nextC), colEnd: Math.max(anchor, nextC) });
      } else {
        setSelection(null);
      }
      setCaret({ line: caret.line, col: nextC });
      ensureCaretVisible(caret.line, nextC);
      return;
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const navLines: number[] = [];
      for (const s of layout.strips) {
        if (s.kind === 'voice') {
          for (const al of s.visibleAuxAbove ?? []) navLines.push(al);
          navLines.push(s.line);
        } else {
          navLines.push(s.line);
        }
      }
      const idx = navLines.indexOf(caret.line);
      const nextIdx =
        idx < 0
          ? 0
          : Math.max(0, Math.min(navLines.length - 1, idx + (e.key === 'ArrowUp' ? -1 : 1)));
      const nl = navLines[nextIdx] ?? caret.line;
      setCaret({ line: nl, col: caret.col });
      setSelection(null);
      ensureCaretVisible(nl, caret.col);
      return;
    }
    if (e.key === 'Home') {
      e.preventDefault();
      setCaret({ line: caret.line, col: 0 });
      ensureCaretVisible(caret.line, 0);
      return;
    }

    // 4) AUX-INS mode editing (aux symbols, pop, inline lyric pill, aux segment popover)
    if (editMode === 'aux-ins' && activeVoice) {
      if (isAuxSym(e.key)) {
        e.preventDefault();
        await applyAuxSymbol(activeVoice, caret.col, e.key);
        return;
      }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        const tx = buildAuxPopTx(content, activeVoice.line, caret.col, ast, new Set(autoCreatedAuxLines));
        if (tx) await commitTransaction(tx);
        else showToast('当前列上方没有可移除的机动符号', 'info');
        return;
      }
      if (e.key === '"' || e.key === 'l' || e.key === 'L') {
        e.preventDefault();
        const note = activeVoice.notes.find((n) => n.lyricSlot >= 0 && n.col === caret.col)
          ?? activeVoice.notes.find((n) => n.lyricSlot >= 0 && n.col >= caret.col);
        if (note) openLyricPillAt(activeVoice, note);
        else showToast('该位置没有可填词的音符（休止/和弦续音不可填词）', 'warn');
        return;
      }
      if (e.key === '|' || e.key === '\\' || e.key === '@' || e.key === '>') {
        e.preventDefault();
        const pos = getCaretScreenPos(activeVoice.line, caret.col, false);
        setSegPop({
          voiceLine: activeVoice.line,
          col: caret.col,
          x: pos.x,
          y: pos.y - 38,
          text: e.key === '@' ? '|@[' : e.key === '>' ? '|>' : e.key,
        });
        return;
      }
      if (e.key === ' ') {
        e.preventDefault();
        togglePlay(caret.col);
        return;
      }
      return;
    }

    // 5) EDIT mode typing (virtual whitespace padded atomically ONLY on real edit!)
    if (e.key === 'Backspace') {
      e.preventDefault();
      if (caret.col <= 0) return;
      const music = musicOfLine(docLines, caret.line);
      const target = smartBackspaceTarget(music, ast, workIdx, caret.col);
      if (target < music.length) {
        const delLen = caret.col - target;
        await commitTransaction({
          label: '退格删除',
          ops: [{ kind: 'splice_music', line: caret.line, start: target, deleteCount: delLen, insert: ' '.repeat(delLen), headWidth }],
          prevCaret: caret,
          nextCaret: { line: caret.line, col: target },
        });
      } else {
        setCaret({ line: caret.line, col: target });
      }
      ensureCaretVisible(caret.line, target);
      return;
    }

    if (e.key === 'Delete') {
      e.preventDefault();
      const lo = selection ? Math.min(selection.colStart, selection.colEnd) : caret.col;
      const w = selection ? Math.max(1, Math.abs(selection.colEnd - selection.colStart)) : 1;
      await commitTransaction({
        label: '清空列',
        ops: [{ kind: 'splice_music', line: caret.line, start: lo, deleteCount: w, insert: ' '.repeat(w), headWidth }],
        prevCaret: caret,
        nextCaret: { line: caret.line, col: lo },
      });
      setSelection(null);
      return;
    }

    // Printable ASCII character in EDIT mode -> overwrite char at virtual column & advance caret!
    if (!ctrl && !e.altKey && e.key.length === 1) {
      const code = e.key.charCodeAt(0);
      if (code >= 32 && code < 127) {
        e.preventDefault();
        const ch = e.key;
        const tx: Transaction = {
          label: `输入 '${ch}'`,
          ops: [{ kind: 'set_music_char', line: caret.line, col: caret.col, char: ch, headWidth }],
          prevCaret: caret,
          nextCaret: { line: caret.line, col: caret.col + 1 },
        };
        const nextAst = await commitTransaction(tx);
        ensureCaretVisible(caret.line, caret.col + 1);
        const latestContent = useStudioStore.getState().content;
        refreshAutocomplete(caret.line, caret.col + 1, false, latestContent);

        if (typingAudition && activeVoice && nextAst && ch >= '1' && ch <= '7') {
          const av = nextAst.voices.find((v) => v.line === caret.line);
          const n = av?.notes.find((x) => !x.isRest && x.col === caret.col);
          if (n) {
            audioEngine.auditionNote(n.midi, Math.max(0, activeVoice.program - 1), 0.28, 82, activeVoice.kind !== 0);
          }
        }
      }
    }
  };

  // Scrollbar ratios
  const maxSX = Math.max(1, layout.totalCols * colWidth - (size.w - GUTTER_W) + 160);
  const maxSY = Math.max(1, layout.totalH - (size.h - RULER_H) + 60);

  return (
    <div
      ref={hostRef}
      className={`canvas-host ${editMode === 'aux-ins' ? 'aux-mode' : ''}`}
      onMouseDown={onMouseDown}
      onMouseMove={onMouseMove}
      onMouseUp={onMouseUp}
      onMouseLeave={onMouseUp}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
      onWheel={onWheel}
    >
      <canvas ref={canvasRef} style={{ width: '100%', height: '100%', display: 'block', cursor: 'crosshair' }} />

      {/* Hidden DOM IME proxy so Chinese IME triggers LyricPill seamlessly in AUX-INS */}
      <input
        ref={imeInputRef}
        aria-label="Tymp Grid Input Proxy"
        value=""
        onChange={() => {}}
        onKeyDown={handleKeyDown}
        onCompositionEnd={(e) => {
          const text = e.data;
          if (!text || !ast) return;
          if (editMode === 'aux-ins') {
            const v = ast.voices.find((x) => x.line === caret.line);
            if (v) {
              const note = v.notes.find((n) => n.lyricSlot >= 0 && n.col === caret.col);
              if (note) openLyricPillAt(v, note, text);
            }
          }
        }}
        style={{
          position: 'fixed',
          left: -9999,
          top: 0,
          width: 2,
          height: 2,
          opacity: 0,
          pointerEvents: 'none',
        }}
      />

      {/* Horizontal compact scrub bar */}
      <div
        style={{
          position: 'absolute',
          left: GUTTER_W,
          right: 10,
          bottom: 0,
          height: 9,
          background: 'rgba(0,0,0,0.14)',
        }}
        onMouseDown={(e) => {
          e.stopPropagation();
          const rect = e.currentTarget.getBoundingClientRect();
          const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
          setScrollX(ratio * maxSX);
        }}
      >
        <div
          style={{
            position: 'absolute',
            left: `${(scrollX / maxSX) * 78}%`,
            width: '22%',
            height: 5,
            top: 2,
            borderRadius: 4,
            background: 'rgba(148,163,184,0.42)',
          }}
        />
      </div>

      {/* Vertical compact scrub bar */}
      {layout.totalH > size.h - RULER_H && (
        <div
          style={{
            position: 'absolute',
            top: RULER_H,
            right: 0,
            bottom: 9,
            width: 9,
            background: 'rgba(0,0,0,0.14)',
          }}
          onMouseDown={(e) => {
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            const ratio = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
            setScrollY(ratio * maxSY);
          }}
        >
          <div
            style={{
              position: 'absolute',
              top: `${(scrollY / maxSY) * 76}%`,
              height: '24%',
              width: 5,
              left: 2,
              borderRadius: 4,
              background: 'rgba(148,163,184,0.42)',
            }}
          />
        </div>
      )}

      {/* Inline Single-Note Lyric Pill (Phase A zero-core-change) */}
      {lyricPill && (
        <LyricPill
          pill={lyricPill}
          gapStrategy={lyricGapStrategy}
          onChangeGapStrategy={setLyricGapStrategy}
          onCommit={handleLyricCommit}
          onClose={() => {
            setLyricPill(null);
            imeInputRef.current?.focus();
          }}
        />
      )}

      {/* Autocomplete Popup (Chords, Marks, Guitar SVG Fretboard, Directives, @lN) */}
      {acState && (
        <AutocompletePopup
          items={acState.items}
          selectedIndex={acState.idx}
          x={acState.x}
          y={acState.y}
          onHover={(idx) => setAcState((s) => (s ? { ...s, idx } : null))}
          onSelect={(it) => void acceptCompletion(it)}
          onAudition={(midi) => audioEngine.auditionChord(midi)}
        />
      )}

      {/* AUX-INS Mini Segment Popover (|@[...] / |>...| / |__...) */}
      {segPop && ast && (
        <div
          className="lyric-pill"
          style={{ left: Math.max(12, Math.min(window.innerWidth - 260, segPop.x)), top: Math.max(54, segPop.y) }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <span className="lyric-pill-tag">机动段</span>
          <input
            autoFocus
            value={segPop.text}
            placeholder="|@[3-6-] 或 |>5|"
            onChange={(e) => setSegPop({ ...segPop, text: e.target.value })}
            onKeyDown={async (e) => {
              if (e.key === 'Escape') {
                setSegPop(null);
                imeInputRef.current?.focus();
              } else if (e.key === 'Enter' && segPop.text.trim()) {
                const tx = buildAuxSegmentTx(content, segPop.voiceLine, segPop.col, segPop.text.trim(), ast);
                setSegPop(null);
                await commitTransaction(tx);
                imeInputRef.current?.focus();
              }
            }}
          />
        </div>
      )}

      {/* Right-click Context Menu w/ AI Quick Arranging */}
      {ctxMenu && (
        <div
          className="floating-pop"
          style={{
            left: Math.min(window.innerWidth - 210, ctxMenu.x),
            top: Math.min(window.innerHeight - 240, ctxMenu.y),
            width: 204,
            padding: '4px 0',
          }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {ctxMenu.voice && !ctxMenu.voice.isAccomp && (
            <div
              className="ac-item"
              onClick={() => {
                const note = ctxMenu.voice!.notes.find((n) => n.lyricSlot >= 0 && n.col === ctxMenu.col)
                  ?? ctxMenu.voice!.notes.find((n) => n.lyricSlot >= 0 && n.col >= ctxMenu.col);
                setCtxMenu(null);
                if (note) openLyricPillAt(ctxMenu.voice!, note);
                else showToast('附近没有可填词音符', 'warn');
              }}
            >
              <span>在此音符填词</span>
              <span className="ac-detail">Ctrl+L</span>
            </div>
          )}
          <div
            className="ac-item"
            onClick={() => {
              setCtxMenu(null);
              toggleEditMode();
            }}
          >
            <span>切换 {editMode === 'edit' ? 'AUX-INS 机动模式' : 'EDIT 模式'}</span>
            <span className="ac-detail">Ins</span>
          </div>
          <div
            className="ac-item"
            onClick={() => {
              const lo = selection ? Math.min(selection.colStart, selection.colEnd) : ctxMenu.col;
              const hi = selection ? Math.max(selection.colStart, selection.colEnd) : ctxMenu.col + 16;
              setLoopRange([lo, hi]);
              if (!loopEnabled) useStudioStore.getState().toggleLoop();
              setCtxMenu(null);
              showToast(`已设置循环区间 C${lo}–C${hi}`, 'info');
            }}
          >
            <span>设为循环试听区间</span>
            <span className="ac-detail">Loop</span>
          </div>
          <div style={{ height: 1, background: 'var(--border-subtle)', margin: '3px 0' }} />
          <div
            className="ac-item"
            onClick={() => {
              const mb = colToMeasureBeat(ast, 0, ctxMenu.col);
              setCtxMenu(null);
              void sendAiPrompt(
                `请在第 ${mb.measure} 小节附近为行 L${ctxMenu.line} 设计一条自然的三度/六度和声声部（尽量使用 @l${ctxMenu.line}^-3 或精修过渡音），保持总时值严格守恒。`,
                `L${ctxMenu.line} C${ctxMenu.col} (M${mb.measure}.${mb.beat})`
              );
            }}
          >
            <span>✦ AI 配三度和声</span>
            <span className="badge badge-accent">AI</span>
          </div>
          <div
            className="ac-item"
            onClick={() => {
              const mb = colToMeasureBeat(ast, 0, ctxMenu.col);
              setCtxMenu(null);
              void sendAiPrompt(
                `请优化第 ${mb.measure} 小节起的伴奏织体与低音进行，优先复用和弦相对标记 &r"..."，确保不破坏原有主旋律与歌词。`,
                `L${ctxMenu.line} C${ctxMenu.col} (M${mb.measure}.${mb.beat})`
              );
            }}
          >
            <span>✦ AI 优化伴奏织体</span>
            <span className="badge badge-accent">AI</span>
          </div>
          <div
            className="ac-item"
            onClick={() => {
              const mb = colToMeasureBeat(ast, 0, ctxMenu.col);
              setCtxMenu(null);
              void sendAiPrompt(
                `请检查当前乐谱第 ${mb.measure} 小节附近的音域、声部交叉、和弦外音与歌词对齐，并给出修改方案。`,
                `L${ctxMenu.line} C${ctxMenu.col} (M${mb.measure}.${mb.beat})`
              );
            }}
          >
            <span>✦ AI 乐谱审校</span>
            <span className="badge badge-accent">AI</span>
          </div>
        </div>
      )}
    </div>
  );
};
