import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isWailsDesktop } from '../api/client';
import type { AstNote, AstResponse, AstVoice, LyricPronunciation, SparseLyricDraft } from '../api/types';
import { audioEngine, computeVoiceNoteSpans, formatTempoNumber, getActiveTempoInfoAt, type NoteTickSpan } from '../audio/AudioEngine';
import { ALL_MAJOR_KEYS, ALL_MINOR_KEYS, formatKeyFromSeg, getActiveKeyAtCol } from '../audio/tempoMap';
import { buildRowTextEditTx, findTokenSpanAtCol } from '../editor/rowTextEdit';
import { AutocompletePopup } from '../components/AutocompletePopup';
import { LyricPill, type LyricPillState } from '../components/LyricPill';
import {
  buildAddAboveAuxRowTx,
  buildAuxInsertTx,
  buildAuxPopTx,
  buildAuxSegmentTx,
  buildBatchAuxInsertTx,
  buildBatchAuxPopTx,
  buildEnsureBelowAuxRowTx,
  buildHoistOrnamentTx,
  buildInsertAuxRowTx,
  buildMultiRowPasteBundleTx,
  buildPasteVoiceBundleTx,
  buildPreferAuxSuffixTx,
  canVoiceHaveBareBelowAux,
  copyVoiceBundle,
  formatJianpuAccidental,
  isAuxSym,
  isBareBelowAuxLine,
  noteSourceCol,
  parseGraceCaptureInput,
  resolveEditSuffixTargetCol,
  naturalTarget,
  type AuxSym,
  type VoiceClipboardBundle,
} from '../editor/auxTransaction';
import {
  colToMeasureBeat,
  getActiveTimeSeg,
  getBeatMetrics,
  getWorkTimeSegs,
  nextBeatCol,
  nextBeatGroupCol,
  nextHalfBeatCol,
  nextMeasureCol,
  prevBeatCol,
  prevMeasureCol,
} from '../editor/beatNavigation';
import {
  resolveGridPastePayload,
  TYMP_BUNDLE_MIME,
} from '../editor/clipboardPaste';
import { buildNoteInputTx } from '../editor/deleteTransaction';
import { gridEdit, isPlayKey, type EditKey } from '../editor/gridKeys';
import { naturalize } from '../editor/auxTransaction';
import {
  buildLineRefShiftOps,
  detectHeadWidth,
  musicOfLine,
  splitDocLines,
  splitHeadMusic,
  type DocOp,
  type Transaction,
} from '../editor/documentModel';
import {
  buildLyricScrollAnchors,
  computeAlignedCanvasScrollX,
  computeAlignedInputScrollLeft,
} from '../editor/lyricScrollSync';
import {
  inspectInlineLyricDraft,
  mapClickToLyricOffset,
  tokenizeLyricLine,
  type RenderedLyricSlot,
} from '../editor/lyricTokenizer';
import { buildInlineLyricCommitTx, buildSetNoteLyricTx } from '../editor/lyricTransaction';
import {
  buildBlockSelection,
  isColSelected,
  normalizeSelections,
  selectionBoundingCols,
  selectionEqual,
  selectionStats,
  toggleSelectionRange,
  type SelectionRange,
} from '../editor/selectionModel';
import { getCompletions, type CompletionItem } from '../intellisense/providers';
import { getVisualViewportBounds, shouldUseTouchUi, useViewportMode } from '../hooks/useViewportMode';
import { hapticTap } from '../platform/mobileBridge';
import { useStudioStore } from '../store/studioStore';
import { registerGridActionHandler, registerLyricActionHandler, type GridAction, type LyricAction } from './gridActionBus';
import {
  stepMomentum,
  TouchGestureController,
  type TouchSelectMode,
} from './touchGestureController';

const EMPTY_LYRIC_DRAFTS: SparseLyricDraft[] = [];
const EMPTY_LYRIC_PRONUNCIATIONS: LyricPronunciation[] = [];

interface InlineLyricState {
  voiceLine: number;
  lyricLine: number; // -1 if no lyric line exists yet
  mode: 'bare' | 'control';
  segmentIdx: number;
  segmentStartSlot: number;
  contentStart: number;
  contentEnd: number;
  draft: string;
  caretOffset: number;
  initialCaretOffset: number;
  clickedCol: number;
  missingLeadingSlots: number;
  sessionId: number;
}

const RULER_H = 30;
const WORK_H = 26;
const CHORD_H = 26;
const HEAD_H = 23;
const COMMENT_H = 21;
const AUX_ROW_H = 18;
const LYRIC_H = 24;
const OCT_BAND_H = 24;
const DIA_STEP_H = 8;
const CHROM_STEP_H = 7;

const FULLWIDTH_MAP: Record<string, string> = {
  '。': '.', '．': '.', '‘': "'", '’': "'", '＇': "'",
  '－': '-', '—': '-', '＋': '+', '＊': '*', '～': '~',
  '｜': '|', '（': '(', '）': ')', '【': '[', '】': ']',
  '｛': '{', '｝': '}', '＝': '=', '＿': '_', '　': ' ',
  '０': '0', '１': '1', '２': '2', '３': '3', '４': '4',
  '５': '5', '６': '6', '７': '7', '８': '8', '９': '9',
};

function normalizeFullWidth(ch: string): string {
  return FULLWIDTH_MAP[ch] ?? ch;
}

interface LayoutStrip {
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

export interface OctaveGridEditorProps {
  touchSelectMode?: TouchSelectMode;
  onChangeTouchSelectMode?: (m: TouchSelectMode) => void;
}

export const OctaveGridEditor: React.FC<OctaveGridEditorProps> = ({
  touchSelectMode = 'normal',
  onChangeTouchSelectMode,
}) => {
  const viewport = useViewportMode();
  const GUTTER_W = viewport.gutterWidth;
  const isPhone = viewport.layoutTier === 'phone';
  const isTouchUi = shouldUseTouchUi(viewport.layoutTier, viewport.isCoarsePointer, isWailsDesktop());
  const setColWidth = useStudioStore((s) => s.setColWidth);
  const updateMixerChannel = useStudioStore((s) => s.updateMixerChannel);
  const filePath = useStudioStore((s) => s.filePath);
  const content = useStudioStore((s) => s.content);
  const ast = useStudioStore((s) => s.ast);
  const instruments = useStudioStore((s) => s.instruments);
  const meta = useStudioStore((s) => s.meta);
  const caret = useStudioStore((s) => s.caret);
  const selections = useStudioStore((s) => s.selections);
  const editMode = useStudioStore((s) => s.editMode);
  const pitchMode = useStudioStore((s) => s.pitchMode);
  const auxMode = useStudioStore((s) => s.auxMode);
  const shiftTabPreset = useStudioStore((s) => s.shiftTabPreset);
  const lyricGapStrategy = useStudioStore((s) => s.lyricGapStrategy);
  const showLyricRuby = useStudioStore((s) => s.showLyricRuby);
  const globalOctaveLock = useStudioStore((s) => s.globalOctaveLock);
  const showGhostNotes = useStudioStore((s) => s.showGhostNotes);
  const typingAudition = useStudioStore((s) => s.typingAudition);
  const colWidth = useStudioStore((s) => s.colWidth);
  const theme = useStudioStore((s) => s.theme);
  const themePreset = useStudioStore((s) => s.themePreset);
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
  const setSelections = useStudioStore((s) => s.setSelections);
  const clearSelections = useStudioStore((s) => s.clearSelections);
  const setSelectionAnchor = useStudioStore((s) => s.setSelectionAnchor);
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
  const setLyricEditSession = useStudioStore((s) => s.setLyricEditSession);
  const setLyricPronunciation = useStudioStore((s) => s.setLyricPronunciation);
  const seekPlay = useStudioStore((s) => s.seekPlay);
  const togglePlay = useStudioStore((s) => s.togglePlay);
  const setLoopRange = useStudioStore((s) => s.setLoopRange);
  const sendAiPrompt = useStudioStore((s) => s.sendAiPrompt);
  const collapsedGroups = useStudioStore((s) => s.collapsedGroups);
  const toggleGroupCollapsed = useStudioStore((s) => s.toggleGroupCollapsed);
  const gridFocusNonce = useStudioStore((s) => s.gridFocusNonce);

  const hostRef = useRef<HTMLDivElement>(null);
  const lastTouchTsRef = useRef(0);
  const touchSelectModeRef = useRef<TouchSelectMode>(touchSelectMode);
  touchSelectModeRef.current = touchSelectMode;
  const momentumRafRef = useRef<number | null>(null);
  const momentumVelRef = useRef({ vx: 0, vy: 0 });
  const scrollRef = useRef({ x: 0, y: 0 });
  const [gutterPop, setGutterPop] = useState<{ voice: AstVoice; x: number; y: number } | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imeInputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const keydownDedupRef = useRef<{ ch: string; ts: number }>({ ch: '', ts: 0 });
  const lastTypedNoteRef = useRef<{ line: number; col: number } | null>(null);
  const copyHandledTsRef = useRef(0);
  const pastePlainOnlyRef = useRef(false);
  const pasteHandledTsRef = useRef(0);
  const auxPopBusyRef = useRef(false);
  const editQueueRef = useRef<Promise<void>>(Promise.resolve());
  const enqueueEdit = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    const run = editQueueRef.current.then(fn, fn);
    editQueueRef.current = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }, []);
  const [gridFocused, setGridFocused] = useState(false);
  const [size, setSize] = useState({ w: 960, h: 520 });
  const [scrollX, setScrollX] = useState(0);
  const [scrollY, setScrollY] = useState(0);
  const [hoverInfo, setHoverInfo] = useState<{ voiceLine: number; lyricSlot: number; col: number } | null>(null);
  const [lyricPill, setLyricPill] = useState<LyricPillState | null>(null);
  const lyricPillRef = useRef<LyricPillState | null>(null);
  lyricPillRef.current = lyricPill;
  const lyricPillActionRef = useRef<((action: LyricAction) => void) | null>(null);
  const [inlineLyric, setInlineLyric] = useState<InlineLyricState | null>(null);
  const inlineLyricRef = useRef<InlineLyricState | null>(null);
  inlineLyricRef.current = inlineLyric;
  const inlineLyricScrollRef = useRef<HTMLDivElement>(null);
  const inlineLyricInputRef = useRef<HTMLInputElement>(null);
  const inlineLyricComposingRef = useRef(false);
  const inlineLyricCommittingRef = useRef(false);
  const inlineLyricSeqRef = useRef(0);
  const lyricSyncSourceRef = useRef<'none' | 'canvas' | 'input'>('none');
  const lyricSyncTimerRef = useRef<number | null>(null);
  const lyricMeasureCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const [acState, setAcState] = useState<{ items: CompletionItem[]; idx: number; x: number; y: number } | null>(null);
  const [segPop, setSegPop] = useState<{ voiceLine: number; col: number; x: number; y: number; text: string } | null>(null);
  const [meterPop, setMeterPop] = useState<{ headLine: number; col: number; x: number; y: number; text: string } | null>(null);
  const [keyPop, setKeyPop] = useState<{ headLine: number; col: number; x: number; y: number; custom: string } | null>(null);
  const [graceCap, setGraceCap] = useState<{ voiceLine: number; targetCol: number; caretCol: number; body: string } | null>(null);
  const [textEditPop, setTextEditPop] = useState<{
    line: number;
    col: number;
    text: string;
    replaceSpan: [number, number] | null;
    preferAux: boolean;
    voiceLine?: number;
    title: string;
    x: number;
    y: number;
  } | null>(null);
  const textEditInputRef = useRef<HTMLInputElement>(null);
  const lastTouchTapRef = useRef<{ line: number; col: number; ts: number }>({ line: -1, col: -1, ts: 0 });
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; line: number; col: number; voice?: AstVoice } | null>(null);

  const dragSelRef = useRef<{
    active: boolean;
    anchorLine: number;
    anchorCol: number;
    mode: 'replace' | 'add';
    baseSelections: SelectionRange[];
    moved: boolean;
  } | null>(null);
  const prevNoteYRef = useRef<Map<string, number>>(new Map());
  const animNoteRef = useRef<Map<string, { fromY: number; toY: number; startMs: number }>>(new Map());

  useEffect(() => {
    lastTypedNoteRef.current = null;
  }, [filePath, editMode]);
  const animRafRef = useRef<number | null>(null);
  const [animTick, setAnimTick] = useState(0);

  const docLines = useMemo(() => splitDocLines(content).lines, [content]);
  const lyricDrafts = meta.lyricDrafts ?? EMPTY_LYRIC_DRAFTS;
  const lyricPronunciations = meta.lyricPronunciations ?? EMPTY_LYRIC_PRONUNCIATIONS;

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
    for (const w of ast.works ?? []) if (w.maxCol + 48 > maxCol) maxCol = w.maxCol + 48;
    for (const ln of docLines) {
      const idx = ln.indexOf('||');
      const m = idx >= 0 ? ln.slice(idx + 2) : ln;
      // Use trimmed content width ONLY for scrollbar range (never mutates trailing spaces in document!)
      const mLen = m.trimEnd().length;
      if (mLen + 48 > maxCol) maxCol = mLen + 48;
    }
    if (caret.col + 32 > maxCol) maxCol = caret.col + 32;

    const strips: LayoutStrip[] = [];
    let y = 6;
    const collapsedSet = new Set(collapsedGroups);
    const hasGroups = (ast.groups?.length ?? 0) > 0;
    const groups = hasGroups ? ast.groups : [];
    const multiWork = (ast.works?.length ?? 0) > 1;
    let lastWorkIdx = -1;

    for (const g of groups) {
      // Multi-work divider banner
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

      // Voice rows in this group sorted strictly by physical line ascending (keeps empty LV slot above Harmony!)
      const gVoices = [...(ast.voices ?? [])]
        .filter((v) => v.groupIdx === g.index)
        .sort((a, b) => a.line - b.line);
      const groupHasNotes = gVoices.some((v) => !v.isEmpty && v.notes.length > 0);
      const isCollapsed = collapsedSet.has(g.index);

      // Group head strip (clickable to collapse/expand)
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

      // Comment rows belonging to this group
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

      // Chord rows in this group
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
          if (visBelow.length === 0 && editMode === 'aux-ins' && isActiveVoice && belowTopDown.length > 0) {
            visBelow = [belowTopDown[0]];
          }
        }
        // compact => inline badges on notes, zero aux strip height (unless caret sits directly on an aux row)
        if (auxMode === 'compact' && v.auxAboveLines.includes(caret.line)) {
          visAbove = [caret.line];
        }
        if (auxMode === 'compact' && v.auxBelowLines.includes(caret.line)) {
          visBelow = [caret.line];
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
  }, [ast, docLines, auxMode, pitchMode, globalOctaveLock, editMode, caret.line, caret.col, lyricDrafts, collapsedGroups]);

  const focusGrid = useCallback(() => {
    const el = imeInputRef.current;
    if (!el) return;
    if (document.activeElement !== el) {
      el.focus({ preventScroll: true });
    }
  }, []);

  // Return keyboard focus to grid whenever store signals (file open, modal close, toolbar click)
  useEffect(() => {
    if (gridFocusNonce === 0) return;
    const id = requestAnimationFrame(() => focusGrid());
    return () => cancelAnimationFrame(id);
  }, [gridFocusNonce, focusGrid]);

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
  }, [playing, playCol, colWidth, size.w, scrollX, GUTTER_W]);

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
    [colWidth, layout.strips, size.h, size.w, GUTTER_W]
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
    [colWidth, layout.strips, scrollX, scrollY, GUTTER_W]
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
      const sidecarRuby = lyricPronunciations.find((p) => p.voiceLine === voice.line && p.slot === note.lyricSlot)?.ruby;
      const targetCol = noteSourceCol(note) >= 0 ? noteSourceCol(note) : note.col;
      const pos = getCaretScreenPos(voice.line, targetCol, true);
      setLyricPill({
        voiceLine: voice.line,
        targetSlot: note.lyricSlot,
        targetCol,
        initialText: seedText !== undefined ? seedText : (draft?.text ?? note.lyric ?? ''),
        initialRuby: note.lyricRuby || sidecarRuby || '',
        initialRubyStorage: !note.lyricRuby && sidecarRuby ? 'sidecar' : 'inline',
        x: pos.x,
        y: pos.y,
        hasLeadingGap: existingToks.length === 0 && note.lyricSlot > 0,
        isDraft: Boolean(draft),
      });
    },
    [docLines, getCaretScreenPos, lyricDrafts, lyricPronunciations, showToast]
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
    const infoCol = cs.getPropertyValue('--info').trim() || '#38bdf8';
    const infoSoft = cs.getPropertyValue('--info-soft').trim() || 'rgba(56,189,248,0.16)';
    const infoBorder = cs.getPropertyValue('--info-border').trim() || 'rgba(56,189,248,0.45)';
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
    if (layout.strips.length === 0) {
      ctx.fillStyle = txtMut;
      ctx.font = `13px ${fontUi}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(
        '当前文件尚无乐谱组 — 请点击上方「+ 组/声部」新建段落组，或开启「源码对照」编辑',
        GUTTER_W + viewW * 0.5,
        RULER_H + Math.min(viewH * 0.4, 160)
      );
    }

    for (const s of layout.strips) {
      const sy = RULER_H + s.y - scrollY;
      if (sy + s.h < RULER_H - 10 || sy > H + 10) continue;

      if (s.kind === 'work_banner') {
        ctx.fillStyle = 'rgba(99, 102, 241, 0.14)';
        ctx.fillRect(GUTTER_W, sy, viewW, s.h);
        ctx.strokeStyle = 'rgba(99, 102, 241, 0.42)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(GUTTER_W, sy + s.h - 0.5);
        ctx.lineTo(W, sy + s.h - 0.5);
        ctx.stroke();
        ctx.fillStyle = txtPri;
        ctx.font = `700 11.5px ${fontUi}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(s.title ?? `作品 #${s.workIdx + 1}`, GUTTER_W + 10, sy + s.h * 0.5);
        continue;
      }

      if (s.kind === 'group_head') {
        ctx.fillStyle = s.collapsed ? bgPanelAlt : bgPanel;
        ctx.fillRect(GUTTER_W, sy, viewW, s.h);
        ctx.strokeStyle = borderSub;
        ctx.beginPath();
        ctx.moveTo(GUTTER_W, sy + s.h);
        ctx.lineTo(W, sy + s.h);
        ctx.stroke();

        if (s.collapsed) {
          ctx.font = `11px ${fontUi}`;
          ctx.fillStyle = txtMut;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          const tag = s.groupHasNotes
            ? `已折叠 · ${s.hiddenVoiceCount ?? 0} 个声部（点击展开）`
            : `空续组 · ${s.hiddenVoiceCount ?? 0} 个空声部槽（点击展开即可直接记谱）`;
          ctx.fillText(tag, GUTTER_W + 10, sy + s.h * 0.5);
          continue;
        }

        const raw = musicOfLine(docLines, s.line);
        const headRaw = (docLines[s.line - 1] ?? '').split('||')[0]?.trim() ?? '';
        ctx.font = `11px ${fontMono}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        if (raw.trim().length === 0) {
          if (headRaw) {
            ctx.fillStyle = txtMut;
            ctx.fillText(headRaw, GUTTER_W + 8, sy + s.h * 0.5);
          }
        } else {
          for (let c = visStartCol; c < Math.min(raw.length, visEndCol); c++) {
            const ch = raw[c];
            if (ch === ' ') continue;
            ctx.fillStyle = ch === '|' || ch === '&' ? accent : txtSec;
            ctx.fillText(ch, GUTTER_W + c * colWidth - scrollX + 4, sy + s.h * 0.5);
          }
        }
        for (const sr of selections) {
          if (sr.line !== s.line) continue;
          const sx1 = GUTTER_W + sr.colStart * colWidth - scrollX;
          const sw = Math.max(colWidth, (sr.colEnd - sr.colStart) * colWidth);
          ctx.fillStyle = 'rgba(99,102,241,0.22)';
          ctx.fillRect(sx1, sy + 1, sw, s.h - 2);
          ctx.strokeStyle = accent;
          ctx.lineWidth = 1;
          ctx.strokeRect(sx1 + 0.5, sy + 1.5, sw - 1, s.h - 3);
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

      if (s.kind === 'comment') {
        ctx.fillStyle = theme === 'dark' ? 'rgba(16, 185, 129, 0.08)' : 'rgba(5, 150, 105, 0.07)';
        ctx.fillRect(GUTTER_W, sy, viewW, s.h);
        ctx.strokeStyle = borderSub;
        ctx.beginPath();
        ctx.moveTo(GUTTER_W, sy + s.h);
        ctx.lineTo(W, sy + s.h);
        ctx.stroke();
        const rawLine = (docLines[s.line - 1] ?? '').trim();
        ctx.fillStyle = theme === 'dark' ? '#6ee7b7' : '#047857';
        ctx.font = `italic 11px ${fontMono}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(rawLine || '// 注释', GUTTER_W + 10, sy + s.h * 0.5);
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
            ctx.fillStyle = infoCol;
            ctx.fillText(ch, GUTTER_W + c * colWidth - scrollX + 3, sy + s.h * 0.5);
          }
          const cx = GUTTER_W + caret.col * colWidth - scrollX;
          ctx.fillStyle = infoSoft;
          ctx.fillRect(cx, sy + 1, colWidth, s.h - 2);
          ctx.fillStyle = infoCol;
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
            ctx.fillStyle = ch.isNone ? 'rgba(148,163,184,0.14)' : infoSoft;
            ctx.fill();
            ctx.strokeStyle = ch.isNone ? borderStr : infoBorder;
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.fillStyle = ch.isNone ? txtMut : txtPri;
            ctx.fillText(label, px + 7, sy + s.h * 0.5);
          }
        }
        for (const sr of selections) {
          if (sr.line !== s.line) continue;
          const sx1 = GUTTER_W + sr.colStart * colWidth - scrollX;
          const sw = Math.max(colWidth, (sr.colEnd - sr.colStart) * colWidth);
          ctx.fillStyle = 'rgba(99,102,241,0.22)';
          ctx.fillRect(sx1, sy + 1, sw, s.h - 2);
          ctx.strokeStyle = accent;
          ctx.lineWidth = 1;
          ctx.strokeRect(sx1 + 0.5, sy + 1.5, sw - 1, s.h - 3);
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

        for (const sr of selections) {
          if (sr.line !== ln) continue;
          const sx1 = GUTTER_W + sr.colStart * colWidth - scrollX;
          const sw = Math.max(colWidth, (sr.colEnd - sr.colStart) * colWidth);
          ctx.fillStyle = 'rgba(99,102,241,0.22)';
          ctx.fillRect(sx1, ay + 1, sw, AUX_ROW_H - 2);
          ctx.strokeStyle = accent;
          ctx.lineWidth = 1;
          ctx.strokeRect(sx1 + 0.5, ay + 1.5, sw - 1, AUX_ROW_H - 3);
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

      // Vertical measure / beat / half-beat grid lines (dynamically switches TimeSeg per column for mid-score |7/8!)
      const vSegs = getWorkTimeSegs(ast, v.workIdx);
      let vSegIdx = 0;
      while (vSegIdx + 1 < vSegs.length && vSegs[vSegIdx + 1].startCol <= visStartCol) vSegIdx++;
      for (let c = visStartCol; c <= visEndCol; c++) {
        while (vSegIdx + 1 < vSegs.length && vSegs[vSegIdx + 1].startCol <= c) vSegIdx++;
        const curSeg = vSegs[vSegIdx];
        const segStart = curSeg ? curSeg.startCol : 0;
        const beats = curSeg && curSeg.beats > 0 ? curSeg.beats : 4;
        const beatType = curSeg && curSeg.beatType > 0 ? curSeg.beatType : 4;
        const mcols = curSeg && curSeg.mcols > 0 ? curSeg.mcols : Math.max(1, Math.round((16 * beats) / beatType));
        const beatCols = mcols % beats === 0 ? Math.max(1, mcols / beats) : Math.max(1, Math.round(16 / beatType));
        const halfBeatCols = Math.max(1, Math.floor(beatCols / 2));
        const rel = c - segStart;
        if (rel < 0) continue;
        const isMeterChange = vSegIdx > 0 && c === segStart;
        const isBar = isMeterChange || rel % mcols === 0;
        const isBeat = !isBar && rel % beatCols === 0;
        const isHalf = !isBar && !isBeat && beatCols >= 2 && rel % halfBeatCols === 0;
        if (!isBar && !isBeat && !isHalf) continue;
        const gx = Math.floor(GUTTER_W + c * colWidth - scrollX) + 0.5;
        ctx.strokeStyle = isMeterChange ? modeAux : isBar ? cBar : isBeat ? cBeat : cHalf;
        ctx.lineWidth = isMeterChange ? 1.8 : isBar ? 1.2 : 0.75;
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

      // Multi-selection range highlights (supports Ctrl disjoint + Shift rectangular block)
      for (const sr of selections) {
        if (sr.line !== v.line) continue;
        const sx1 = GUTTER_W + sr.colStart * colWidth - scrollX;
        const sw = Math.max(colWidth, (sr.colEnd - sr.colStart) * colWidth);
        ctx.fillStyle = 'rgba(99, 102, 241, 0.24)';
        ctx.fillRect(sx1, pTop, sw, pH);
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.2;
        ctx.strokeRect(sx1 + 0.5, pTop + 0.5, sw - 1, pH - 1);
      }

      // Active voice caret column highlight (works on virtual whitespace past EOL!)
      if (caret.line === v.line) {
        const cx = GUTTER_W + caret.col * colWidth - scrollX;
        const cColor = editMode === 'aux-ins' ? modeAux : accent;
        ctx.fillStyle =
          editMode === 'aux-ins'
            ? gridFocused ? 'rgba(245, 158, 11, 0.22)' : 'rgba(245, 158, 11, 0.09)'
            : gridFocused ? 'rgba(99, 102, 241, 0.20)' : 'rgba(99, 102, 241, 0.08)';
        ctx.fillRect(cx, pTop, colWidth, pH);
        if (gridFocused) {
          ctx.fillStyle = cColor;
          ctx.fillRect(cx, pTop, editMode === 'aux-ins' ? 2.8 : 2.2, pH);
        } else {
          ctx.save();
          ctx.strokeStyle = cColor;
          ctx.setLineDash([3, 3]);
          ctx.lineWidth = 1.4;
          ctx.strokeRect(cx + 0.5, pTop + 0.5, colWidth - 1, pH - 1);
          ctx.restore();
        }
      }

      // Subtle watermark inside empty voice slots so users immediately know they can type
      if (v.isEmpty && voiceRaw.trim().length === 0 && scrollX < 260) {
        ctx.save();
        ctx.fillStyle = txtMut;
        ctx.globalAlpha = 0.55;
        ctx.font = `11px ${fontUi}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(
          v.isMelody
            ? '主唱空轨 · 点击任意列键入 1–7 记谱 · 空格行为可在设置中调整 · Insert 进机动/歌词模式'
            : '空声部 · 点击任意列键入 1–7 / 标记开始记谱',
          GUTTER_W + 14 - scrollX,
          pTop + pH * 0.5
        );
        ctx.restore();
      }

      // Exact fractional rhythmic spans for tuplets / subdivisions (matches AudioEngine & tymp2svp.c)
      const noteSpans = computeVoiceNoteSpans(v.notes);
      const spanByNote = new Map<AstNote, NoteTickSpan>();
      for (const sp of noteSpans) spanByNote.set(sp.note, sp);

      // Active time segments for this work (key-signature relative accidental lookup)
      const fifthsAtCol = (col: number): number => {
        if (!vSegs.length) return 0;
        let chosen = vSegs[0];
        for (const seg of vSegs) {
          if (seg.startCol <= col) chosen = seg;
          else break;
        }
        return chosen.fifths ?? 0;
      };

      // Group chord stem connectors by exact onset tick (prevents bogus stems across sequential tuplet notes!)
      const onsetYs = new Map<number, { gx: number; ys: number[] }>();

      const isFractionalGrouped = (n: AstNote): boolean => n.grpId > 0 && (n.tmActual > 0 || n.durDen > 1);
      const noteGeo = (n: AstNote): { nx: number; nw: number; startCol: number; endCol: number } => {
        const sp = spanByNote.get(n);
        if (sp && isFractionalGrouped(n)) {
          const startCol = sp.startTick60 / 15;
          const endCol = sp.endTick60 / 15;
          const nx = GUTTER_W + startCol * colWidth - scrollX;
          const nw = Math.max(11, (endCol - startCol) * colWidth - 2);
          return { nx, nw, startCol, endCol };
        }
        const nx = GUTTER_W + n.col * colWidth - scrollX;
        const colsDur = sp
          ? Math.max(0.45, (sp.endTick60 - sp.startTick60) / 15)
          : Math.max(0.45, n.dur > 0 ? n.dur : 1);
        const nw = Math.max(colWidth - 2, colsDur * colWidth - 3);
        return { nx, nw, startCol: n.col, endCol: n.col + colsDur };
      };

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
            if (bn.isRest || bn.col + Math.max(1, bn.dur) < visStartCol - 2 || bn.col > visEndCol + 2) continue;
            const k = `${v.index}:${bn.col}:${bn.grpOrd}`;
            if (!nextNoteMap.has(k)) {
              const nx = GUTTER_W + bn.col * colWidth - scrollX;
              const ny = pTop + (noteToY(s, bn, pitchMode) - (s.pitchTopY ?? 0));
              const nw = Math.max(colWidth - 2, Math.max(1, bn.dur) * colWidth - 3);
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

      // Collect Ys for chord stem connectors (same rhythmic onset only)
      for (const n of v.notes) {
        if (n.isRest || n.col + Math.max(1, n.dur) < visStartCol - 2 || n.col > visEndCol + 2) continue;
        if (!showGhostNotes && n.originKind >= 1 && n.originKind <= 3) continue;
        const ny = resolveAnimY(n);
        const sp = spanByNote.get(n);
        const onsetKey = sp ? Math.round(sp.startTick60 * 100) : n.col * 1500;
        const geo = noteGeo(n);
        const entry = onsetYs.get(onsetKey);
        if (entry) entry.ys.push(ny);
        else onsetYs.set(onsetKey, { gx: geo.nx + Math.min(geo.nw, colWidth) * 0.5, ys: [ny] });
      }
      ctx.strokeStyle = vColor;
      ctx.lineWidth = 1.6;
      ctx.globalAlpha = 0.45;
      for (const { gx, ys } of onsetYs.values()) {
        if (ys.length < 2) continue;
        ctx.beginPath();
        ctx.moveTo(gx, Math.min(...ys));
        ctx.lineTo(gx, Math.max(...ys));
        ctx.stroke();
      }
      ctx.globalAlpha = 1;

      // Pre-collect tuplet bracket bounding boxes & subtle backing spans
      const pillH = pitchMode === 'octave-band' ? 18 : pitchMode === 'diatonic-roll' ? 14 : 12;
      const tupletBoxes = new Map<
        number,
        { tmActual: number; count: number; minX: number; maxX: number; minTopY: number; maxBotY: number; isGhost: boolean }
      >();
      for (const n of v.notes) {
        if (n.grpId <= 0 || n.tmActual <= 0) continue;
        if (n.col + Math.max(1, n.dur) < visStartCol - 12 || n.col > visEndCol + 2) continue;
        const isGhost = n.originKind >= 1 && n.originKind <= 3;
        if (isGhost && !showGhostNotes) continue;
        const geo = noteGeo(n);
        const ny = resolveAnimY(n);
        const topY = ny - pillH * 0.5;
        const botY = ny + pillH * 0.5;
        const existing = tupletBoxes.get(n.grpId);
        if (existing) {
          existing.minX = Math.min(existing.minX, geo.nx + 1);
          existing.maxX = Math.max(existing.maxX, geo.nx + geo.nw + 1);
          existing.minTopY = Math.min(existing.minTopY, topY);
          existing.maxBotY = Math.max(existing.maxBotY, botY);
          if (!n.isChord) existing.count += 1;
        } else {
          tupletBoxes.set(n.grpId, {
            tmActual: n.tmActual,
            count: n.isChord ? 0 : 1,
            minX: geo.nx + 1,
            maxX: geo.nx + geo.nw + 1,
            minTopY: topY,
            maxBotY: botY,
            isGhost,
          });
        }
      }
      // Subtle translucent backing plate behind each tuplet group for visual cohesion
      for (const box of tupletBoxes.values()) {
        const bw = box.maxX - box.minX;
        if (bw < 6) continue;
        ctx.save();
        ctx.fillStyle = vColor;
        ctx.globalAlpha = box.isGhost ? 0.04 : 0.08;
        drawRoundedRect(ctx, box.minX - 1, box.minTopY - 1.5, bw + 2, box.maxBotY - box.minTopY + 3, 5);
        ctx.fill();
        ctx.restore();
      }

      // Render Notes!
      const noteHeadBySlot = new Map<number, { x: number; y: number }>();

      for (const n of v.notes) {
        if (n.col + Math.max(1, n.dur) < visStartCol - 2 || n.col > visEndCol + 2) continue;
        const isGhost = n.originKind >= 1 && n.originKind <= 3;
        if (isGhost && !showGhostNotes) continue;

        const { nx, nw } = noteGeo(n);
        const ny = resolveAnimY(n);
        const srcCol = noteSourceCol(n);

        if (n.lyricSlot >= 0) {
          noteHeadBySlot.set(n.lyricSlot, { x: nx + Math.min(nw, colWidth) * 0.5, y: ny + pillH * 0.5 });
        }

        if (n.isRest) {
          ctx.fillStyle = txtMut;
          ctx.font = `500 11px ${fontMono}`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('0', nx + Math.min(nw, colWidth) * 0.5, ny);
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
        const isAtCaret = caret.line === v.line && srcCol >= 0 && caret.col === srcCol;
        const isSelected = srcCol >= 0 && isColSelected(selections, v.line, srcCol);
        const liveLyricInfo =
          inlineLyric && inlineLyric.voiceLine === v.line
            ? inspectInlineLyricDraft(inlineLyric.draft, inlineLyric.caretOffset, inlineLyric.segmentStartSlot)
            : null;
        const isInlineLyricActive = !!(liveLyricInfo && n.lyricSlot >= 0 && n.lyricSlot === liveLyricInfo.activeSlot);

        const acc = isPerc || n.tieStop ? '' : formatJianpuAccidental(n, fifthsAtCol(n.col));

        ctx.save();
        if (isGhost) ctx.globalAlpha = 0.42;

        // Crisp note head capsule width (slightly wider when carrying ♯/♭/𝄪/𝄫 so e.g. ♭6 stays crisp even at narrow zoom)
        const minAccW = acc ? 17 : 12;
        const headW = Math.min(Math.max(nw, minAccW), Math.max(colWidth - 2, acc ? 20 : 16));

        // Light-colored sustain duration range bar (shows true column duration, capped at 2 full measures)
        drawRoundedRect(ctx, nx + 1, ny - pillH * 0.5, nw, pillH, 4.5);
        ctx.fillStyle = fillCol;
        ctx.globalAlpha = isGhost ? 0.16 : isSelected ? 0.36 : nw > headW + 2 ? 0.22 : 0.28;
        ctx.fill();
        if (nw > headW + 2) {
          ctx.strokeStyle = fillCol;
          ctx.lineWidth = 0.9;
          ctx.globalAlpha = isGhost ? 0.24 : isSelected ? 0.55 : 0.36;
          ctx.stroke();
        }

        // Crisp note head capsule
        drawRoundedRect(ctx, nx + 1, ny - pillH * 0.5, headW, pillH, 4.5);
        ctx.globalAlpha = isGhost ? 0.52 : 0.94;
        ctx.fillStyle = fillCol;
        ctx.fill();

        if (isInlineLyricActive || isAtCaret || isSelected || isHovered || diffRing) {
          ctx.globalAlpha = 1;
          ctx.strokeStyle =
            diffRing ||
            (isInlineLyricActive
              ? playheadCol
              : isSelected
                ? (theme === 'dark' ? '#ffffff' : '#0f172a')
                : editMode === 'aux-ins'
                  ? (theme === 'dark' ? '#ffffff' : modeAux)
                  : txtPri);
          ctx.lineWidth = isInlineLyricActive ? 2.2 : isAtCaret ? 2 : 1.5;
          drawRoundedRect(ctx, nx + 0.5, ny - pillH * 0.5 - 0.5, Math.max(nw, headW) + 1, pillH + 1, 5);
          ctx.stroke();
        }

        // Jianpu digit + key-relative movable-do accidental inside head (degree 8 = high '1')
        ctx.globalAlpha = isGhost ? 0.85 : 1;
        const degTxt = n.tieStop ? '_' : isPerc ? '×' : n.degree === 8 ? '1' : n.degree >= 1 && n.degree <= 7 ? String(n.degree) : n.step;
        ctx.fillStyle = theme === 'dark' ? '#0b0e14' : '#ffffff';
        const baseFont =
          pitchMode === 'octave-band'
            ? acc
              ? headW < 18
                ? 8.5
                : headW < 21
                  ? 9.5
                  : 11
              : 11.5
            : 9.5;
        ctx.font = `700 ${baseFont}px ${fontMono}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(acc ? acc + degTxt : degTxt, nx + 1 + headW * 0.5, ny + 0.5);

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
        // v1.5.0 Grace notes (slashed acciaccatura / appoggiatura / after-grace) with miniature slur
        if (n.graces && n.graces.length > 0 && !n.isRest) {
          const isPost = n.graceKind === 'after';
          const gLabel = n.graces.map((g) => String(g.degree || 1)).join('');
          const gx = isPost ? nx + nw + 8 : nx - 9;
          const gy = ny - pillH * 0.5 - 4;
          ctx.font = `700 9px ${fontMono}`;
          ctx.fillStyle = modeAux;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(gLabel, gx, gy);
          if (n.graceKind === 'acciaccatura') {
            ctx.strokeStyle = modeAux;
            ctx.lineWidth = 0.9;
            ctx.beginPath();
            ctx.moveTo(gx - 5, gy + 3);
            ctx.lineTo(gx + 5, gy - 4);
            ctx.stroke();
          }
          ctx.strokeStyle = modeAux;
          ctx.lineWidth = 0.85;
          ctx.beginPath();
          if (isPost) {
            ctx.moveTo(nx + nw - 1, ny - 2);
            ctx.quadraticCurveTo(nx + nw + 4, gy + 5, gx, gy + 4);
          } else {
            ctx.moveTo(gx, gy + 4);
            ctx.quadraticCurveTo(gx + 5, gy + 7, nx + 1, ny - 2);
          }
          ctx.stroke();
        }
        // v1.5.0 Ornaments & articulations badge above note pill
        if (n.ornaments && n.ornaments.length > 0 && !n.isRest) {
          const ornGlyphs: Record<string, string> = {
            trill: n.trillAlter && n.trillAlter > 0 ? 'tr♯' : n.trillAlter && n.trillAlter < 0 ? 'tr♭' : 'tr',
            mordent: '∿',
            'inverted-mordent': '∿̵',
            turn: '∽',
            'inverted-turn': '∽̵',
            arpeggio: '𝆃',
            'arpeggio-down': '↓𝆃',
            glissando: '〰',
            staccato: '▼',
            tenuto: '—',
            accent: '>',
            marcato: '^',
          };
          const ornTxt = n.ornaments.map((o) => ornGlyphs[o] || '').filter(Boolean).join(' ');
          if (ornTxt) {
            ctx.font = `italic 700 9.5px ${fontMono}`;
            ctx.fillStyle = modeAux;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(ornTxt, nx + Math.min(nw, colWidth) * 0.5, ny - pillH * 0.5 - 6);
          }
        }
        ctx.restore();
      }

      // Draw engraved tuplet brackets (`┌── 3 ──┐` / `┌── 5 ──┐` / `┌── 6 ──┐` / `┌── 7 ──┐`)
      for (const box of tupletBoxes.values()) {
        const bw = box.maxX - box.minX;
        if (bw < 10) continue;
        const displayNum = box.count > box.tmActual && box.count % box.tmActual === 0 ? box.count : box.tmActual;
        const label = String(displayNum);
        const midX = (box.minX + box.maxX) * 0.5;
        const gapHalf = Math.max(7, label.length * 4.5 + 3);
        const canAbove = box.minTopY - 7 >= pTop + 1;
        const canBelow = !canAbove && box.maxBotY + 7 <= pTop + pH - 1;
        const hookDir = canBelow ? -1 : 1; // +1 hooks down (bracket above), -1 hooks up (bracket below)
        const by = canAbove ? box.minTopY - 5.5 : canBelow ? box.maxBotY + 5.5 : pTop + 3;
        const hookLen = canAbove || canBelow ? 3.5 : 2.5;
        const lx = box.minX + 1.5;
        const rx = box.maxX - 1.5;

        ctx.save();
        ctx.globalAlpha = box.isGhost ? 0.45 : 0.9;
        ctx.strokeStyle = vColor;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        // Left arm + hook
        ctx.moveTo(lx, by + hookDir * hookLen);
        ctx.lineTo(lx, by);
        if (midX - gapHalf > lx + 2) {
          ctx.lineTo(midX - gapHalf, by);
        }
        // Right arm + hook
        if (rx - 2 > midX + gapHalf) {
          ctx.moveTo(midX + gapHalf, by);
        } else {
          ctx.moveTo(rx, by);
        }
        ctx.lineTo(rx, by);
        ctx.lineTo(rx, by + hookDir * hookLen);
        ctx.stroke();

        // Crisp centered tuplet numeral
        if (!canAbove && !canBelow) {
          ctx.fillStyle = bgCanvas;
          drawRoundedRect(ctx, midX - gapHalf + 1, by - 4.5, (gapHalf - 1) * 2, 9, 3);
          ctx.fill();
        }
        ctx.fillStyle = vColor;
        ctx.font = `700 9.5px ${fontMono}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, midX, by + 0.5);
        ctx.restore();
      }

      // Draw 0ms optimistic digit capsules while awaiting C-core AST + raw non-note symbols
      const parsedCols = new Set<number>();
      const grpColBounds = new Map<number, { minCol: number; maxCol: number }>();
      for (const n of v.notes) {
        parsedCols.add(n.col);
        const sc = noteSourceCol(n);
        if (sc >= 0) parsedCols.add(sc);
        if (n.grpId > 0) {
          const sp = spanByNote.get(n);
          const spanEndCol = sp ? Math.ceil(sp.endTick60 / 15) - 1 : n.col;
          const hiCol = Math.max(n.col, sc >= 0 ? sc : n.col, spanEndCol);
          const cur = grpColBounds.get(n.grpId);
          if (cur) {
            cur.minCol = Math.min(cur.minCol, n.col);
            cur.maxCol = Math.max(cur.maxCol, hiCol);
          } else {
            grpColBounds.set(n.grpId, { minCol: n.col, maxCol: hiCol });
          }
        }
      }
      for (const b of grpColBounds.values()) {
        for (let c = b.minCol; c <= b.maxCol; c++) parsedCols.add(c);
      }
      const baseOct = Math.max(s.minOct ?? 1, Math.min(s.maxOct ?? 6, v.octaveBase || 4));
      const optY =
        pitchMode === 'octave-band'
          ? pTop + ((s.maxOct ?? 6) - baseOct) * OCT_BAND_H + OCT_BAND_H * 0.5
          : pTop + pH * 0.5;
      for (let c = visStartCol; c < Math.min(voiceRaw.length, visEndCol); c++) {
        const ch = voiceRaw[c];
        if (ch === ' ') continue;
        if (ch >= '1' && ch <= '8' && !parsedCols.has(c)) {
          const ox = GUTTER_W + c * colWidth - scrollX;
          ctx.save();
          ctx.globalAlpha = 0.72;
          drawRoundedRect(ctx, ox + 1, optY - pillH * 0.5, Math.max(colWidth - 2, 16), pillH, 4.5);
          ctx.fillStyle = vColor;
          ctx.fill();
          ctx.fillStyle = theme === 'dark' ? '#0b0e14' : '#ffffff';
          ctx.font = `700 11px ${fontMono}`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(ch, ox + colWidth * 0.5, optY + 0.5);
          ctx.restore();
          continue;
        }
        if (ch === '0' && !parsedCols.has(c)) {
          ctx.fillStyle = txtMut;
          ctx.font = `500 11px ${fontMono}`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('0', GUTTER_W + c * colWidth - scrollX + colWidth * 0.5, pTop + pH * 0.5);
          continue;
        }
        if ((ch >= '0' && ch <= '9') || ch === '_' || ch === '-') continue;
        if (/[A-Za-z@~^{}()|+*'.]/.test(ch)) {
          ctx.font = `10px ${fontMono}`;
          ctx.fillStyle = txtMut;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'bottom';
          ctx.fillText(ch, GUTTER_W + c * colWidth - scrollX + colWidth * 0.5, pTop + pH - 2);
        }
      }

      // Below-aux rows (symmetric styling, selection & caret parity with above-aux rows)
      for (let i = 0; i < visBelow.length; i++) {
        const ln = visBelow[i];
        const by = pTop + pH + i * AUX_ROW_H;
        ctx.fillStyle = cAuxBg;
        ctx.fillRect(GUTTER_W, by, viewW, AUX_ROW_H);
        ctx.strokeStyle = borderSub;
        ctx.lineWidth = 0.7;
        ctx.beginPath();
        ctx.moveTo(GUTTER_W, by);
        ctx.lineTo(W, by);
        ctx.stroke();

        const rowInfo = ast.rows.find((r) => r.line === ln);
        if (rowInfo?.pipeSpans) {
          ctx.fillStyle = 'rgba(99,102,241,0.12)';
          for (const [ps, pe] of rowInfo.pipeSpans) {
            const x1 = GUTTER_W + ps * colWidth - scrollX;
            const x2 = GUTTER_W + pe * colWidth - scrollX;
            ctx.fillRect(x1, by + 1, Math.max(colWidth, x2 - x1), AUX_ROW_H - 2);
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
          ctx.fillText(ch, GUTTER_W + c * colWidth - scrollX + colWidth * 0.5, by + AUX_ROW_H * 0.5);
        }

        for (const sr of selections) {
          if (sr.line !== ln) continue;
          const sx1 = GUTTER_W + sr.colStart * colWidth - scrollX;
          const sw = Math.max(colWidth, (sr.colEnd - sr.colStart) * colWidth);
          ctx.fillStyle = 'rgba(99,102,241,0.22)';
          ctx.fillRect(sx1, by + 1, sw, AUX_ROW_H - 2);
          ctx.strokeStyle = accent;
          ctx.lineWidth = 1;
          ctx.strokeRect(sx1 + 0.5, by + 1.5, sw - 1, AUX_ROW_H - 3);
        }

        if (caret.line === ln) {
          const cx = GUTTER_W + caret.col * colWidth - scrollX;
          ctx.fillStyle = 'rgba(245,158,11,0.22)';
          ctx.fillRect(cx, by + 1, colWidth, AUX_ROW_H - 2);
          ctx.fillStyle = modeAux;
          ctx.fillRect(cx, by + 1, 2, AUX_ROW_H - 2);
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
        const vSidecarRuby = new Map<number, string>();
        for (const pr of lyricPronunciations) {
          if (pr.voiceLine === v.line && pr.ruby) vSidecarRuby.set(pr.slot, pr.ruby);
        }

        ctx.font = `12px ${fontUi}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';

        for (const n of v.notes) {
          if (n.lyricSlot < 0 || n.col < visStartCol - 6 || n.col > visEndCol + 4) continue;
          const draft = vDrafts.get(n.lyricSlot);
          const rawTxt = draft ? draft.text : n.lyric;
          const txt = rawTxt || (n.tieLyric ? '—' : '');
          if (!txt) continue;
          const rubyTxt = showLyricRuby ? (n.lyricRuby || vSidecarRuby.get(n.lyricSlot) || '') : '';
          const headPos = noteHeadBySlot.get(n.lyricSlot);
          const lx = headPos ? headPos.x : GUTTER_W + n.col * colWidth - scrollX + colWidth * 0.5;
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
            if (rubyTxt) {
              ctx.save();
              ctx.font = `600 8.5px ${fontMono}`;
              ctx.fillStyle = accent;
              ctx.fillText(rubyTxt, lx, ly + 5.5);
              ctx.restore();
              ctx.font = `12px ${fontUi}`;
            }
            ctx.fillStyle = txt === '-' || (!rawTxt && n.tieLyric) ? txtMut : txtPri;
            ctx.fillText(txt, lx, ly + (rubyTxt ? LYRIC_H * 0.68 : LYRIC_H * 0.5 + 0.5));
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
        // 0ms live syllable-to-note pairing strip right above the active inline lyric input!
        if (inlineLyric && inlineLyric.voiceLine === v.line) {
          const live = inspectInlineLyricDraft(inlineLyric.draft, inlineLyric.caretOffset, inlineLyric.segmentStartSlot);
          const liveMap = new Map<number, string>();
          for (const tk of live.tokens) liveMap.set(tk.slot, tk.text);
          const tagY = Math.max(pTop + 8, pTop + pH - 10);
          ctx.save();
          ctx.font = `600 10.5px ${fontUi}`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          for (const n of v.notes) {
            if (n.lyricSlot < 0 || n.col < visStartCol - 4 || n.col > visEndCol + 4) continue;
            const isAct = n.lyricSlot === live.activeSlot;
            const segEndSlot = inlineLyric.segmentStartSlot + live.tokens.length;
            const inEditedSeg =
              inlineLyric.mode === 'bare' ||
              (n.lyricSlot >= inlineLyric.segmentStartSlot && n.lyricSlot <= segEndSlot);
            const txt = inEditedSeg ? (liveMap.get(n.lyricSlot) ?? (isAct ? '▏' : '')) : (n.lyric ?? '');
            if (!txt && !isAct) continue;
            const headPos = noteHeadBySlot.get(n.lyricSlot);
            const lx = headPos ? headPos.x : GUTTER_W + n.col * colWidth - scrollX + colWidth * 0.5;
            const tw = Math.max(15, ctx.measureText(txt || ' ').width + 6);
            drawRoundedRect(ctx, lx - tw * 0.5, tagY - 7.5, tw, 15, 3.5);
            ctx.fillStyle = isAct
              ? (theme === 'dark' ? 'rgba(45, 212, 191, 0.28)' : 'rgba(13, 148, 136, 0.16)')
              : (theme === 'dark' ? 'rgba(15, 23, 42, 0.68)' : 'rgba(255, 255, 255, 0.92)');
            ctx.fill();
            if (isAct) {
              ctx.strokeStyle = playheadCol;
              ctx.lineWidth = 1.2;
              ctx.stroke();
              const head = noteHeadBySlot.get(n.lyricSlot);
              if (head) {
                ctx.beginPath();
                ctx.setLineDash([2, 2]);
                ctx.moveTo(lx, tagY - 8);
                ctx.lineTo(head.x, head.y);
                ctx.stroke();
                ctx.setLineDash([]);
              }
            } else if (theme === 'light') {
              ctx.strokeStyle = borderStr;
              ctx.lineWidth = 0.8;
              ctx.stroke();
            }
            ctx.fillStyle = isAct ? playheadCol : (theme === 'dark' ? '#f8fafc' : txtPri);
            ctx.fillText(txt, lx, tagY + 0.5);
          }
          ctx.restore();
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

    const activeVoiceForRuler = ast.voices.find((v) => v.line === caret.line);
    const activeRowForRuler = ast.rows.find((r) => r.line === caret.line);
    const activeGrpForRuler = activeRowForRuler ? ast.groups.find((g) => g.index === activeRowForRuler.groupIdx) : undefined;
    const rulerWorkIdx = activeVoiceForRuler?.workIdx ?? activeGrpForRuler?.work ?? 0;
    const rSegs = getWorkTimeSegs(ast, rulerWorkIdx);
    let rSegIdx = 0;
    while (rSegIdx + 1 < rSegs.length && rSegs[rSegIdx + 1].startCol <= visStartCol) rSegIdx++;

    // Loop bracket on ruler
    if (loopEnabled && loopRange[1] > loopRange[0]) {
      const lx1 = GUTTER_W + loopRange[0] * colWidth - scrollX;
      const lx2 = GUTTER_W + loopRange[1] * colWidth - scrollX;
      ctx.fillStyle = 'rgba(45, 212, 191, 0.35)';
      ctx.fillRect(lx1, 0, lx2 - lx1, 5);
    }

    for (let c = visStartCol; c <= visEndCol; c++) {
      while (rSegIdx + 1 < rSegs.length && rSegs[rSegIdx + 1].startCol <= c) rSegIdx++;
      const curSeg = rSegs[rSegIdx];
      const segStart = curSeg ? curSeg.startCol : 0;
      const beats = curSeg && curSeg.beats > 0 ? curSeg.beats : 4;
      const beatType = curSeg && curSeg.beatType > 0 ? curSeg.beatType : 4;
      const mcols = curSeg && curSeg.mcols > 0 ? curSeg.mcols : Math.max(1, Math.round((16 * beats) / beatType));
      const beatCols = mcols % beats === 0 ? Math.max(1, mcols / beats) : Math.max(1, Math.round(16 / beatType));
      const rel = c - segStart;
      if (rel < 0) continue;
      const gx = Math.floor(GUTTER_W + c * colWidth - scrollX) + 0.5;
      const isMeterChange = rSegIdx > 0 && c === segStart;
      const prevSeg = rSegIdx > 0 ? rSegs[rSegIdx - 1] : undefined;
      const isKeyChange = Boolean(
        isMeterChange &&
        curSeg &&
        prevSeg &&
        (curSeg.fifths !== prevSeg.fifths || Boolean(curSeg.isMinor) !== Boolean(prevSeg.isMinor))
      );
      const isMeterActuallyChanged = Boolean(
        isMeterChange &&
        curSeg &&
        prevSeg &&
        (curSeg.beats !== prevSeg.beats || curSeg.beatType !== prevSeg.beatType)
      );
      if (isMeterChange || rel % mcols === 0) {
        const mb = colToMeasureBeat(ast, rulerWorkIdx, c);
        ctx.strokeStyle = isMeterChange ? modeAux : cBar;
        ctx.lineWidth = isMeterChange ? 1.8 : 1;
        ctx.beginPath();
        ctx.moveTo(gx, isMeterChange ? 2 : 6);
        ctx.lineTo(gx, RULER_H);
        ctx.stroke();
        ctx.lineWidth = 1;
        const mLabel = `M${mb.measure}`;
        ctx.fillStyle = isMeterChange ? modeAux : txtPri;
        ctx.font = `700 10.5px ${fontMono}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(mLabel, gx + 4, 15);
        let badgeX = gx + 7 + ctx.measureText(mLabel).width;
        if (isMeterActuallyChanged && curSeg) {
          const tsTxt = `${curSeg.beats}/${curSeg.beatType}`;
          ctx.font = `700 9.5px ${fontMono}`;
          const pillW = ctx.measureText(tsTxt).width + 8;
          drawRoundedRect(ctx, badgeX, 7, pillW, 15, 3.5);
          ctx.fillStyle = 'rgba(245, 158, 11, 0.22)';
          ctx.fill();
          ctx.strokeStyle = modeAux;
          ctx.lineWidth = 0.9;
          ctx.stroke();
          ctx.fillStyle = modeAux;
          ctx.fillText(tsTxt, badgeX + 4, 15);
          badgeX += pillW + 4;
        }
        if (isKeyChange && curSeg) {
          const kInfo = formatKeyFromSeg(curSeg);
          const kTxt = kInfo.display;
          ctx.font = `700 9.5px ${fontMono}`;
          const pillW = ctx.measureText(kTxt).width + 8;
          drawRoundedRect(ctx, badgeX, 7, pillW, 15, 3.5);
          ctx.fillStyle = 'rgba(99, 102, 241, 0.22)';
          ctx.fill();
          ctx.strokeStyle = accent;
          ctx.lineWidth = 0.9;
          ctx.stroke();
          ctx.fillStyle = accent;
          ctx.fillText(kTxt, badgeX + 4, 15);
        }
      } else if (rel % beatCols === 0) {
        const beatNo = Math.floor((rel % mcols) / beatCols) + 1;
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

    // Direction markers (tempo / ramp / fermata) along ruler top
    for (const d of ast.directions ?? []) {
      if (d.work !== rulerWorkIdx) continue;
      if (d.col < visStartCol - 4 || d.col > visEndCol) continue;
      const dx = GUTTER_W + d.col * colWidth - scrollX;
      if (d.kind === 'fermata') {
        ctx.fillStyle = modeAux;
        ctx.font = `700 11px ${fontMono}`;
        ctx.textAlign = 'left';
        ctx.fillText('𝄐', dx + 2, 15);
      } else if (d.kind === 'tempo') {
        const tk = (d.tempoKind || '').toLowerCase();
        let label = '';
        if (tk === 'rit' || tk === 'vi-') label = 'rit.';
        else if (tk === 'rall') label = 'rall.';
        else if (tk === 'accel' || tk === 'vi+') label = 'accel.';
        else if (tk === 've') label = d.tempo > 0 ? `ve·♩${formatTempoNumber(d.tempo)}` : 've';
        else if (tk === 'vr' || tk === 'atempo') label = d.tempo > 0 ? `A tempo·♩${formatTempoNumber(d.tempo)}` : 'A tempo';
        else if (d.tempo > 0) {
          const glyph = d.tempoUnit === 'dotted-quarter' ? '♩.' : '♩';
          const disp = d.displayTempo && d.displayTempo > 0 ? d.displayTempo : d.tempo;
          label =
            d.ratioFrom && d.ratioTo
              ? `${d.text || `vs${d.ratioFrom}-${d.ratioTo}`}·${glyph}${formatTempoNumber(disp)}`
              : `${glyph}=${formatTempoNumber(disp)}`;
        }
        if (label) {
          ctx.fillStyle = modeAux;
          ctx.font = `${tk === 'rit' || tk === 'rall' || tk === 'accel' ? 'italic ' : ''}700 9.5px ${fontMono}`;
          ctx.textAlign = 'left';
          ctx.fillText(label, dx + 28, 15);
        }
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

      if (s.kind === 'work_banner') {
        ctx.fillStyle = 'rgba(99, 102, 241, 0.22)';
        ctx.fillRect(0, sy, GUTTER_W, s.h);
        ctx.fillStyle = accent;
        ctx.fillRect(0, sy, 4, s.h);
        ctx.fillStyle = txtPri;
        ctx.font = `700 10.5px ${fontUi}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(`WORK #${s.workIdx + 1}`, 10, sy + s.h * 0.5);
        continue;
      }

      if (s.kind === 'group_head') {
        ctx.fillStyle = bgPanelAlt;
        ctx.fillRect(0, sy, GUTTER_W, s.h);
        ctx.fillStyle = s.collapsed ? txtPri : txtMut;
        ctx.font = `600 10px ${fontMono}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const arrow = s.collapsed ? '▸' : '▾';
        ctx.fillText(`${arrow} GROUP #${s.groupIdx + 1}  L${s.line}`, 8, sy + s.h * 0.5);
        continue;
      }

      if (s.kind === 'comment') {
        ctx.fillStyle = theme === 'dark' ? 'rgba(16, 185, 129, 0.12)' : 'rgba(5, 150, 105, 0.10)';
        ctx.fillRect(0, sy, GUTTER_W, s.h);
        ctx.fillStyle = theme === 'dark' ? '#6ee7b7' : '#047857';
        ctx.font = `700 10px ${fontMono}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText('// 注释', GUTTER_W < 105 ? 6 : 10, sy + s.h * 0.5);
        ctx.fillStyle = txtMut;
        ctx.font = `9.5px ${fontMono}`;
        ctx.textAlign = 'right';
        ctx.fillText(`L${s.line}`, GUTTER_W - 8, sy + s.h * 0.5);
        continue;
      }

      if (s.kind === 'chord') {
        ctx.fillStyle = cChordBg;
        ctx.fillRect(0, sy, GUTTER_W, s.h);
        ctx.fillStyle = infoCol;
        ctx.font = `600 10.5px ${fontUi}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(GUTTER_W < 105 ? '和弦' : '和弦 Chords', GUTTER_W < 105 ? 6 : 10, sy + s.h * 0.5);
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
      const isActive =
        caret.line === v.line ||
        v.auxAboveLines.includes(caret.line) ||
        v.auxBelowLines.includes(caret.line);

      ctx.fillStyle = isActive ? bgPanelAlt : bgPanel;
      ctx.fillRect(0, sy, GUTTER_W, s.h);

      // Left family color accent bar
      ctx.fillStyle = vColor;
      ctx.fillRect(0, sy, 3.5, s.h);

      // Aux row badges in gutter (above + below)
      const visAbove = s.visibleAuxAbove ?? [];
      const visBelow = s.visibleAuxBelow ?? [];
      for (let i = 0; i < visAbove.length; i++) {
        const ay = sy + i * AUX_ROW_H;
        ctx.fillStyle = modeAux;
        ctx.font = `600 9px ${fontMono}`;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText(`aux L${visAbove[i]}`, GUTTER_W - 6, ay + AUX_ROW_H * 0.5);
      }
      for (let i = 0; i < visBelow.length; i++) {
        const by = pTop + pH + i * AUX_ROW_H;
        ctx.fillStyle = modeAux;
        ctx.font = `600 9px ${fontMono}`;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText(`aux↓ L${visBelow[i]}`, GUTTER_W - 6, by + AUX_ROW_H * 0.5);
      }

      // Voice title (distinguish bracketed [/*Harmony*/ promoted when LV row above is empty!)
      const rawHeadTrim = (docLines[v.line - 1] ?? '').split('||')[0]?.trimStart() ?? '';
      const groupHasExplicitLV = ast.voices.some(
        (ov) => ov.groupIdx === v.groupIdx && ov.line < v.line && ov.isMelody
      );
      const isBracketHarm = rawHeadTrim.startsWith('[') && groupHasExplicitLV;
      ctx.fillStyle = v.isEmpty ? txtSec : txtPri;
      ctx.font = `600 11.5px ${fontUi}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      const label = isBracketHarm
        ? `和声 [L${v.line}]`
        : v.isMelody
        ? '主唱 Melody'
        : v.isHarmony
        ? `和声 ${v.id || 'H'}`
        : v.nameZh || v.nameEn || v.id || `Voice ${v.index + 1}`;
      const maxChars = GUTTER_W <= 90 ? 5 : GUTTER_W <= 124 ? 8 : 11;
      const compactLabel =
        GUTTER_W <= 90
          ? isBracketHarm
            ? `和[L${v.line}]`
            : v.isMelody
            ? '主唱'
            : v.isHarmony
            ? `和声`
            : (v.nameZh || v.id || v.nameEn || `V${v.index + 1}`)
          : label;
      ctx.fillText(compactLabel.slice(0, maxChars), GUTTER_W <= 90 ? 6 : 10, pTop + 5);

      ctx.fillStyle = v.isEmpty ? modeAux : txtMut;
      ctx.font = `${GUTTER_W <= 90 ? 8.5 : 9.5}px ${fontMono}`;
      const hiddenAux =
        Math.max(0, v.auxAboveLines.length - visAbove.length) +
        Math.max(0, v.auxBelowLines.length - visBelow.length);
      ctx.fillText(
        GUTTER_W <= 90
          ? `L${v.line} >${v.octaveBase}`
          : `L${v.line} >${v.octaveBase}${v.isEmpty ? ' (空)' : ''}${hiddenAux > 0 ? ` +${hiddenAux}aux` : ''}`,
        GUTTER_W <= 90 ? 6 : 10,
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
          ctx.font = `${o === 4 ? '700' : '500'} ${GUTTER_W <= 90 ? 8.5 : 9.5}px ${fontMono}`;
          ctx.fillText(GUTTER_W <= 90 ? `O${o}` : `O${o} ${OCT_ZH[o] ?? ''}`, GUTTER_W - 4, by + OCT_BAND_H * 0.5);
        }
      } else if (!isPerc && pitchMode === 'chromatic-roll') {
        // Miniature piano-key ticks on right edge of gutter
        const minM = s.minMidi ?? 48;
        const maxM = s.maxMidi ?? 84;
        const blacks = new Set([1, 3, 6, 8, 10]);
        for (let m = maxM; m >= minM; m--) {
          const by = pTop + (maxM - m) * CHROM_STEP_H;
          ctx.fillStyle = blacks.has(m % 12)
            ? (theme === 'dark' ? '#202634' : '#334155')
            : (theme === 'dark' ? '#cbd5e1' : '#f1f5f9');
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
        ctx.fillText(
          GUTTER_W <= 90 ? (dCount > 0 ? `词(${dCount})` : '歌词') : dCount > 0 ? `歌词 (${dCount}草稿)` : '歌词 Lyrics',
          GUTTER_W <= 90 ? 6 : 10,
          ly + LYRIC_H * 0.5
        );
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

    const curCornerSeg = getActiveTimeSeg(ast, rulerWorkIdx, caret.col);
    const cornerTempo = getActiveTempoInfoAt(ast, rulerWorkIdx, caret.col);
    const cornerKey = getActiveKeyAtCol(ast, rulerWorkIdx, caret.col);
    ctx.fillStyle = txtSec;
    ctx.font = `700 10px ${fontMono}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const keyTxt = curCornerSeg
      ? GUTTER_W <= 90
        ? `${curCornerSeg.beats}/${curCornerSeg.beatType} ${cornerKey.shortName}`
        : `${curCornerSeg.beats}/${curCornerSeg.beatType} ${cornerKey.display} ${cornerTempo.glyph}${formatTempoNumber(cornerTempo.displayBpm)}`
      : `4/4 ${cornerKey.display}`;
    ctx.fillText(keyTxt, GUTTER_W <= 90 ? 5 : 8, RULER_H * 0.5);
    ctx.fillStyle = editMode === 'aux-ins' ? modeAux : accent;
    ctx.textAlign = 'right';
    ctx.fillText(
      GUTTER_W <= 90 ? (editMode === 'aux-ins' ? 'AUX' : 'EDT') : editMode === 'aux-ins' ? 'AUX' : 'EDT',
      GUTTER_W - (GUTTER_W <= 90 ? 4 : 6),
      RULER_H * 0.5
    );
  }, [
    ast, docLines, layout, size, scrollX, scrollY, colWidth, caret, selections, editMode,
    pitchMode, auxMode, showGhostNotes, showLyricRuby, lyricPronunciations, theme, themePreset, playCol, loopEnabled, loopRange,
    hoverInfo, lyricDrafts, diffPair, animTick, gridFocused, inlineLyric, GUTTER_W,
  ]);

  // Visual-order list of selectable lines for Shift rectangular block selection & Up/Down navigation
  const navLines = useMemo(() => {
    const out: number[] = [];
    for (const s of layout.strips) {
      if (s.kind === 'work_banner') continue;
      if (s.kind === 'voice') {
        for (const al of s.visibleAuxAbove ?? []) out.push(al);
        out.push(s.line);
        for (const bl of s.visibleAuxBelow ?? []) out.push(bl);
      } else if (!s.collapsed) {
        out.push(s.line);
      }
    }
    return out;
  }, [layout.strips]);

  // Close inline lyric editor, LyricPill & popovers when switching files
  useEffect(() => {
    setInlineLyric(null);
    setLyricPill(null);
    setMeterPop(null);
    setKeyPop(null);
    setGraceCap(null);
  }, [filePath]);

  // Sync active lyric editing session to store so MobileNotationKeypad switches to Lyric Symbol Accessory Strip
  // Depend ONLY on primitive voiceLine values so typing inside inlineLyric never churns App/Keypad re-renders.
  const inlineLyricVoiceLine = inlineLyric?.voiceLine ?? null;
  const lyricPillVoiceLine = lyricPill?.voiceLine ?? null;
  useEffect(() => {
    if (inlineLyricVoiceLine !== null) {
      setLyricEditSession({ kind: 'inline', voiceLine: inlineLyricVoiceLine });
    } else if (lyricPillVoiceLine !== null) {
      setLyricEditSession({ kind: 'pill', voiceLine: lyricPillVoiceLine });
    } else {
      setLyricEditSession(null);
    }
  }, [inlineLyricVoiceLine, lyricPillVoiceLine, setLyricEditSession]);

  useEffect(() => () => setLyricEditSession(null), [setLyricEditSession]);

  const measureInlineLyricText = useCallback((s: string): number => {
    if (!s) return 0;
    if (!lyricMeasureCtxRef.current && typeof document !== 'undefined') {
      const c = document.createElement('canvas');
      lyricMeasureCtxRef.current = c.getContext('2d');
    }
    const mctx = lyricMeasureCtxRef.current;
    if (mctx) {
      const ff =
        typeof getComputedStyle === 'function'
          ? getComputedStyle(document.documentElement).getPropertyValue('--font-sans').trim() || 'sans-serif'
          : 'sans-serif';
      mctx.font = `13px ${ff}`;
      return mctx.measureText(s).width + s.length * 0.52;
    }
    return s.length * 10;
  }, []);

  const inlineLyricAnchors = useMemo(() => {
    if (!inlineLyric || !ast) return [];
    const v = ast.voices.find((x) => x.line === inlineLyric.voiceLine);
    if (!v) return [];
    return buildLyricScrollAnchors({
      voice: v,
      colWidth,
      draft: inlineLyric.draft,
      segmentStartSlot: inlineLyric.segmentStartSlot,
      measureText: measureInlineLyricText,
    });
  }, [ast, colWidth, inlineLyric, measureInlineLyricText]);

  const inlineLyricAnchorsRef = useRef(inlineLyricAnchors);
  inlineLyricAnchorsRef.current = inlineLyricAnchors;
  const inlineLyricDraftRef = useRef('');
  inlineLyricDraftRef.current = inlineLyric?.draft ?? '';

  // Smooth viewport-center lock: scrolling the canvas slides the inline lyric scroll container
  // so the syllable at viewport center aligns directly beneath the note at viewport center!
  // Only triggers on session open, canvas scroll, zoom, or viewport resize (NEVER fights typing!).
  useEffect(() => {
    if (!inlineLyric?.sessionId) return;
    if (lyricSyncSourceRef.current === 'input') return;
    const sc = inlineLyricScrollRef.current;
    if (!sc) return;
    const raf = window.requestAnimationFrame(() => {
      const container = inlineLyricScrollRef.current;
      if (!container || lyricSyncSourceRef.current === 'input') return;
      const viewW = Math.max(120, size.w - GUTTER_W);
      const clientW = Math.max(80, container.clientWidth);
      const padLeft = Number(container.dataset.padLeft) || Math.floor(clientW * 0.5);
      const nextSL = computeAlignedInputScrollLeft({
        anchors: inlineLyricAnchorsRef.current,
        canvasScrollX: scrollX,
        canvasViewW: viewW,
        inputClientW: clientW,
        padLeft,
        fallbackTextW: measureInlineLyricText(inlineLyricDraftRef.current),
      });
      lyricSyncSourceRef.current = 'canvas';
      container.scrollLeft = nextSL;
      if (lyricSyncTimerRef.current !== null) window.clearTimeout(lyricSyncTimerRef.current);
      lyricSyncTimerRef.current = window.setTimeout(() => {
        if (lyricSyncSourceRef.current === 'canvas') lyricSyncSourceRef.current = 'none';
      }, 60);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [GUTTER_W, inlineLyric?.sessionId, colWidth, measureInlineLyricText, scrollX, size.w]);

  // Focus & place exact click cursor inside inline lyric <input> when opened
  useEffect(() => {
    if (!inlineLyric) return;
    const el = inlineLyricInputRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    const off = Math.max(0, Math.min(el.value.length, inlineLyric.initialCaretOffset));
    try {
      el.setSelectionRange(off, off);
    } catch { /* ignore */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inlineLyric?.sessionId]);

  const commitInlineLyric = useCallback(
    async (returnFocus = true) => {
      if (inlineLyricCommittingRef.current) return;
      const cur = inlineLyricRef.current;
      if (!cur) return;
      // Read live DOM input value BEFORE unmounting so fast typing '-' + immediate Enter/blur never drops last char!
      const liveDraft = inlineLyricInputRef.current ? inlineLyricInputRef.current.value : cur.draft;
      inlineLyricCommittingRef.current = true;
      inlineLyricRef.current = null;
      setInlineLyric(null);
      try {
        const st = useStudioStore.getState();
        if (st.ast) {
          const res = buildInlineLyricCommitTx(st.content, st.ast, {
            voiceLine: cur.voiceLine,
            lyricLine: cur.lyricLine,
            mode: cur.mode,
            contentStart: cur.contentStart,
            contentEnd: cur.contentEnd,
            nextSegmentText: liveDraft,
            returnCaret: { line: cur.voiceLine, col: cur.clickedCol },
          });
          if (res.tx) {
            await commitTransaction(res.tx);
          } else if (res.notice) {
            showToast(res.notice, 'info');
          }
        }
      } finally {
        inlineLyricCommittingRef.current = false;
        if (returnFocus) {
          window.requestAnimationFrame(() => focusGrid());
        }
      }
    },
    [commitTransaction, focusGrid, showToast]
  );

  const openInlineLyricAt = useCallback(
    (voice: AstVoice, clientX: number, clickedCol: number) => {
      const rect = hostRef.current?.getBoundingClientRect();
      const mx = rect ? clientX - rect.left : GUTTER_W + clickedCol * colWidth - scrollX;
      const st = useStudioStore.getState();
      const lines = splitDocLines(st.content).lines;
      const lyrLine = voice.lyricLines[0] ?? -1;
      const lyrMusic = lyrLine > 0 ? musicOfLine(lines, lyrLine) : '';
      const measureCtx = canvasRef.current?.getContext('2d');
      if (measureCtx) {
        const cs = getComputedStyle(document.documentElement);
        measureCtx.font = `12px ${cs.getPropertyValue('--font-sans').trim() || 'sans-serif'}`;
      }
      const slots: RenderedLyricSlot[] = [];
      for (const n of voice.notes) {
        if (n.lyricSlot < 0) continue;
        const centerX = GUTTER_W + n.col * colWidth - scrollX + colWidth * 0.5;
        const txt = n.lyric ?? '';
        const tw = txt && measureCtx ? measureCtx.measureText(txt).width : colWidth * 0.8;
        const halfW = Math.max(colWidth * 0.5, tw * 0.5 + 3);
        slots.push({ slot: n.lyricSlot, col: n.col, leftX: centerX - halfW, rightX: centerX + halfW });
      }
      const mapped = mapClickToLyricOffset(lyrMusic, mx, slots);
      setLyricPill(null);
      setAcState(null);
      setSegPop(null);
      setMeterPop(null);
      const next: InlineLyricState = {
        voiceLine: voice.line,
        lyricLine: lyrLine,
        mode: mapped.mode,
        segmentIdx: mapped.segmentIdx,
        segmentStartSlot: mapped.segmentStartSlot,
        contentStart: mapped.contentStart,
        contentEnd: mapped.contentEnd,
        draft: mapped.editableText,
        caretOffset: mapped.caretOffset,
        initialCaretOffset: mapped.caretOffset,
        clickedCol,
        missingLeadingSlots: mapped.missingLeadingSlots,
        sessionId: ++inlineLyricSeqRef.current,
      };
      inlineLyricRef.current = next;
      setInlineLyric(next);
    },
    [colWidth, scrollX, GUTTER_W]
  );

  // Hit-test pointer coordinates -> physical line, column, zone
  const hitTest = useCallback(
    (clientX: number, clientY: number) => {
      const rect = hostRef.current?.getBoundingClientRect();
      if (!rect) return null;
      const mx = clientX - rect.left;
      const my = clientY - rect.top;
      const col = Math.max(0, Math.floor((mx - GUTTER_W + scrollX) / colWidth));
      if (my < RULER_H) {
        if (mx < GUTTER_W) {
          return { zone: 'corner' as const, col: caret.col, line: caret.line };
        }
        return { zone: 'ruler' as const, col, line: caret.line };
      }
      const docY = my - RULER_H + scrollY;
      const inGutter = mx < GUTTER_W;
      for (const s of layout.strips) {
        if (docY >= s.y && docY <= s.y + s.h) {
          if (s.kind === 'work_banner') {
            return { zone: 'work_banner' as const, col, line: s.line, strip: s, inGutter };
          }
          if (s.kind !== 'voice') {
            return { zone: s.kind, col, line: s.line, strip: s, inGutter };
          }
          const v = s.voice!;
          const relY = docY - s.y;
          const visAbove = s.visibleAuxAbove ?? [];
          if (relY < visAbove.length * AUX_ROW_H) {
            const idx = Math.floor(relY / AUX_ROW_H);
            return { zone: 'aux' as const, col, line: visAbove[idx], voice: v, strip: s, inGutter };
          }
          const visBelow = s.visibleAuxBelow ?? [];
          const belowTopY = (s.pitchTopY ?? s.y) + (s.pitchH ?? 60);
          if (visBelow.length > 0 && docY >= belowTopY && docY < belowTopY + visBelow.length * AUX_ROW_H) {
            const idx = Math.min(visBelow.length - 1, Math.floor((docY - belowTopY) / AUX_ROW_H));
            return { zone: 'aux' as const, col, line: visBelow[idx], voice: v, strip: s, inGutter };
          }
          if (s.hasLyricStrip && s.lyricY !== undefined && docY >= s.lyricY) {
            return { zone: 'lyric' as const, col, line: v.line, voice: v, strip: s, inGutter };
          }
          return { zone: 'voice' as const, col, line: v.line, voice: v, strip: s, inGutter };
        }
      }
      return null;
    },
    [caret.line, colWidth, layout.strips, scrollX, scrollY, GUTTER_W]
  );

  const openTextEditAt = useCallback(
    (opts?: { initial?: string; targetLine?: number; targetCol?: number; preferAux?: boolean; title?: string }) => {
      const st = useStudioStore.getState();
      const curAst = st.ast;
      if (!curAst) return;
      const line = opts?.targetLine ?? st.caret.line;
      const col = opts?.targetCol ?? st.caret.col;
      const rowInfo = curAst.rows.find((r) => r.line === line);
      const role = rowInfo?.role ?? 'numeric';
      const activeV =
        curAst.voices.find(
          (v) =>
            v.line === line ||
            v.auxAboveLines.includes(line) ||
            v.auxBelowLines.includes(line) ||
            v.lyricLines.includes(line)
        ) ?? curAst.voices[0];

      const linesArr = splitDocLines(st.content).lines;
      const sp = splitHeadMusic(linesArr[line - 1] ?? '');
      const music = sp.hasBar ? sp.music : '';
      const preferAux = Boolean(opts?.preferAux && role === 'numeric' && activeV);
      const existing = !preferAux && opts?.initial === undefined ? findTokenSpanAtCol(music, col) : null;
      const roleLabel =
        role === 'aux'
          ? '附加行'
          : role === 'group_head'
          ? '组头'
          : role === 'group_tail'
          ? '组尾'
          : role === 'chord'
          ? '和弦'
          : preferAux
          ? '上方附加行'
          : '谱面';

      const pos = getCaretScreenPos(line, col, false);
      setAcState(null);
      setSegPop(null);
      setMeterPop(null);
      setCtxMenu(null);
      setTextEditPop({
        line,
        col: existing ? existing.start : col,
        text: opts?.initial !== undefined ? opts.initial : existing ? existing.text : '',
        replaceSpan: existing ? [existing.start, existing.end] : null,
        preferAux,
        voiceLine: activeV?.line,
        title: opts?.title || `${roleLabel} L${line}:C${existing ? existing.start : col}`,
        x: pos.x,
        y: pos.y - 44,
      });
      window.requestAnimationFrame(() => {
        const inp = textEditInputRef.current;
        if (inp) {
          inp.focus();
          const len = inp.value.length;
          try {
            inp.setSelectionRange(len, len);
          } catch {
            /* ignore */
          }
        }
      });
    },
    [getCaretScreenPos]
  );

  const commitTextEditPop = useCallback(async () => {
    if (!textEditPop || !ast) return;
    const pop = textEditPop;
    setTextEditPop(null);
    const trimmed = pop.text.trim();
    if (!trimmed && !pop.replaceSpan) {
      focusGrid();
      return;
    }
    const st = useStudioStore.getState();
    const curAst = st.ast;
    if (!curAst) return;

    if (pop.preferAux && pop.voiceLine !== undefined && trimmed) {
      const tx = buildAuxSegmentTx(st.content, pop.voiceLine, pop.col, trimmed, curAst);
      await commitTransaction(tx);
      ensureCaretVisible(pop.voiceLine, pop.col);
      focusGrid();
      return;
    }

    const hw = curAst.headWidth > 0 ? curAst.headWidth : detectHeadWidth(splitDocLines(st.content).lines);
    const { tx, nextCol } = buildRowTextEditTx(st.content, pop.line, pop.col, pop.text, {
      replaceSpan: pop.replaceSpan,
      headWidth: hw,
      prevCaret: st.caret,
    });
    await commitTransaction(tx);
    ensureCaretVisible(pop.line, nextCol);
    focusGrid();
  }, [ast, commitTransaction, ensureCaretVisible, focusGrid, textEditPop]);

  // Keep live scroll mirror for momentum & pinch gesture math
  scrollRef.current = { x: scrollX, y: scrollY };

  const stopMomentum = useCallback(() => {
    if (momentumRafRef.current !== null) {
      cancelAnimationFrame(momentumRafRef.current);
      momentumRafRef.current = null;
    }
    momentumVelRef.current = { vx: 0, vy: 0 };
  }, []);

  useEffect(() => () => stopMomentum(), [stopMomentum]);

  const touchHandlersRef = useRef<{
    hitTest: typeof hitTest;
    commitInlineLyric: typeof commitInlineLyric;
    openInlineLyricAt: typeof openInlineLyricAt;
    openTextEditAt: typeof openTextEditAt;
    focusGrid: typeof focusGrid;
    navLines: number[];
    layout: typeof layout;
    size: typeof size;
    colWidth: number;
    gutterW: number;
    isPhone: boolean;
    typingAudition: boolean;
  }>({
    hitTest,
    commitInlineLyric,
    openInlineLyricAt,
    openTextEditAt,
    focusGrid,
    navLines,
    layout,
    size,
    colWidth,
    gutterW: GUTTER_W,
    isPhone,
    typingAudition,
  });
  touchHandlersRef.current = {
    hitTest,
    commitInlineLyric,
    openInlineLyricAt,
    openTextEditAt,
    focusGrid,
    navLines,
    layout,
    size,
    colWidth,
    gutterW: GUTTER_W,
    isPhone,
    typingAudition,
  };

  const touchCtrl = useMemo(
    () =>
      new TouchGestureController({
        getMode: () => touchSelectModeRef.current,
        getViewportState: () => {
          const cur = touchHandlersRef.current;
          return {
            scrollX: scrollRef.current.x,
            scrollY: scrollRef.current.y,
            colWidth: cur.colWidth,
            gutterWidth: cur.gutterW,
            maxScrollX: Math.max(0, cur.layout.totalCols * cur.colWidth - (cur.size.w - cur.gutterW) + 160),
            maxScrollY: Math.max(0, cur.layout.totalH - (cur.size.h - RULER_H) + 60),
          };
        },
        onTap: (clientX, clientY, mode) => {
          const cur = touchHandlersRef.current;
          setCtxMenu(null);
          setGutterPop(null);
          const hit = cur.hitTest(clientX, clientY);
          const hadInline = !!inlineLyricRef.current;
          if (hadInline) void cur.commitInlineLyric(false);
          if (!hit) return;

          if (hit.zone === 'lyric' && hit.voice && !hit.inGutter && mode === 'normal') {
            setCaret({ line: hit.voice.line, col: hit.col });
            clearSelections();
            setSelectionAnchor({ line: hit.voice.line, col: hit.col });
            const tv = hit.voice;
            const hcol = hit.col;
            if (hadInline) window.setTimeout(() => cur.openInlineLyricAt(tv, clientX, hcol), 0);
            else cur.openInlineLyricAt(tv, clientX, hcol);
            return;
          }

          if (hit.zone === 'voice' && hit.voice && hit.inGutter && cur.isPhone) {
            hapticTap('light');
            setGutterPop({ voice: hit.voice, x: clientX, y: clientY });
            return;
          }

          cur.focusGrid();
          if (hit.zone === 'ruler') {
            seekPlay(hit.col);
            return;
          }
          if (hit.zone === 'work_banner') return;
          if (hit.zone === 'group_head' && hit.strip && (hit.inGutter || hit.strip.collapsed)) {
            toggleGroupCollapsed(hit.strip.groupIdx);
            return;
          }

          setAcState(null);
          setSegPop(null);
          setMeterPop(null);
          setKeyPop(null);
          setGraceCap(null);
          setTextEditPop(null);
          lastTypedNoteRef.current = null;
          const st = useStudioStore.getState();
          const target = { line: hit.line, col: hit.col };

          // Double-tap on aux / group_head / group_tail / chord opens custom text/directive keyboard editor
          const nowTs = performance.now();
          const prevTap = lastTouchTapRef.current;
          const isEditableTextZone =
            hit.zone === 'aux' ||
            hit.zone === 'group_head' ||
            hit.zone === 'chord';
          const isDoubleTap =
            mode === 'normal' &&
            isEditableTextZone &&
            prevTap.line === hit.line &&
            Math.abs(prevTap.col - hit.col) <= 2 &&
            nowTs - prevTap.ts < 340;
          lastTouchTapRef.current = { line: hit.line, col: hit.col, ts: nowTs };

          if (mode === 'add') {
            hapticTap('light');
            let base = st.selections;
            if (base.length === 0 && (st.caret.line !== hit.line || st.caret.col !== hit.col)) {
              base = [{ line: st.caret.line, colStart: st.caret.col, colEnd: st.caret.col + 1 }];
            }
            const nextSels = toggleSelectionRange(base, { line: hit.line, colStart: hit.col, colEnd: hit.col + 1 });
            setSelections(nextSels, target);
            setCaret(target);
          } else {
            setCaret(target);
            clearSelections();
            setSelectionAnchor(target);
            if (isDoubleTap) {
              hapticTap('light');
              cur.openTextEditAt({ targetLine: hit.line, targetCol: hit.col });
              return;
            }
          }

          if (hit.zone === 'voice' && hit.voice && cur.typingAudition) {
            const n = hit.voice.notes.find((x) => !x.isRest && noteSourceCol(x) === hit.col);
            if (n) {
              const isPerc = hit.voice.kind === 1 || hit.voice.kind === 2;
              audioEngine.auditionNote(n.midi, Math.max(0, hit.voice.program - 1), 0.25, 76, isPerc);
            }
          }
        },
        onLongPress: (clientX, clientY) => {
          const cur = touchHandlersRef.current;
          const hit = cur.hitTest(clientX, clientY);
          if (!hit || hit.zone === 'ruler') return;
          hapticTap('medium');
          setGutterPop(null);
          setCaret({ line: hit.line, col: hit.col });
          setCtxMenu({ x: clientX, y: clientY, line: hit.line, col: hit.col, voice: hit.voice });
        },
        onPan: (dx, dy) => {
          const cur = touchHandlersRef.current;
          const maxX = Math.max(0, cur.layout.totalCols * cur.colWidth - (cur.size.w - cur.gutterW) + 160);
          const maxY = Math.max(0, cur.layout.totalH - (cur.size.h - RULER_H) + 60);
          setScrollX((x) => {
            const nx = Math.max(0, Math.min(maxX, x + dx));
            scrollRef.current.x = nx;
            return nx;
          });
          setScrollY((y) => {
            const ny = Math.max(0, Math.min(maxY, y + dy));
            scrollRef.current.y = ny;
            return ny;
          });
        },
        onMomentumStart: (vx, vy) => {
          stopMomentum();
          momentumVelRef.current = { vx, vy };
          const tick = () => {
            const cur = touchHandlersRef.current;
            const maxX = Math.max(0, cur.layout.totalCols * cur.colWidth - (cur.size.w - cur.gutterW) + 160);
            const maxY = Math.max(0, cur.layout.totalH - (cur.size.h - RULER_H) + 60);
            const res = stepMomentum(scrollRef.current.x, scrollRef.current.y, momentumVelRef.current, { maxX, maxY });
            scrollRef.current.x = res.scrollX;
            scrollRef.current.y = res.scrollY;
            momentumVelRef.current = { vx: res.vx, vy: res.vy };
            setScrollX(res.scrollX);
            setScrollY(res.scrollY);
            if (res.active) {
              momentumRafRef.current = requestAnimationFrame(tick);
            } else {
              momentumRafRef.current = null;
            }
          };
          momentumRafRef.current = requestAnimationFrame(tick);
        },
        onMomentumStop: () => stopMomentum(),
        onPinch: (nextColWidth, nextScrollX, dy) => {
          const cur = touchHandlersRef.current;
          const rounded = Math.max(10, Math.min(34, Math.round(nextColWidth)));
          if (rounded !== cur.colWidth) setColWidth(rounded);
          const maxX = Math.max(0, cur.layout.totalCols * rounded - (cur.size.w - cur.gutterW) + 160);
          const maxY = Math.max(0, cur.layout.totalH - (cur.size.h - RULER_H) + 60);
          const clampedX = Math.max(0, Math.min(maxX, nextScrollX));
          scrollRef.current.x = clampedX;
          setScrollX(clampedX);
          if (Math.abs(dy) > 0.2) {
            setScrollY((y) => {
              const ny = Math.max(0, Math.min(maxY, y + dy));
              scrollRef.current.y = ny;
              return ny;
            });
          }
        },
        onRangeStart: (clientX, clientY) => {
          const cur = touchHandlersRef.current;
          const hit = cur.hitTest(clientX, clientY);
          if (!hit || hit.zone === 'ruler' || hit.zone === 'work_banner') return;
          hapticTap('light');
          dragSelRef.current = {
            active: true,
            anchorLine: hit.line,
            anchorCol: hit.col,
            mode: 'replace',
            baseSelections: [],
            moved: false,
          };
          setSelectionAnchor({ line: hit.line, col: hit.col });
          setCaret({ line: hit.line, col: hit.col });
        },
        onRangeMove: (clientX, clientY) => {
          const cur = touchHandlersRef.current;
          const d = dragSelRef.current;
          if (!d?.active) return;
          const hit = cur.hitTest(clientX, clientY);
          if (!hit || hit.zone === 'ruler' || hit.zone === 'work_banner') return;
          d.moved = true;
          const block = buildBlockSelection(
            { line: d.anchorLine, col: d.anchorCol },
            { line: hit.line, col: hit.col },
            cur.navLines,
            true
          );
          setSelections(block);
          setCaret({ line: hit.line, col: hit.col });
        },
        onRangeEnd: () => {
          if (dragSelRef.current) dragSelRef.current.active = false;
        },
      }),
    [clearSelections, seekPlay, setCaret, setColWidth, setSelectionAnchor, setSelections, stopMomentum, toggleGroupCollapsed]
  );

  useEffect(() => () => touchCtrl.reset(), [touchCtrl]);

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.pointerType === 'mouse') return;
    const tgt = e.target as HTMLElement | null;
    if (tgt && tgt.closest('[data-tymp-overlay="1"], [data-tymp-inline-lyric-bar="1"], .lyric-pill, .floating-pop')) {
      return;
    }
    lastTouchTsRef.current = performance.now();
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* ignore */ }
    const rect = hostRef.current?.getBoundingClientRect();
    touchCtrl.pointerDown(e.pointerId, e.clientX, e.clientY, rect?.left ?? 0, performance.now());
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (e.pointerType === 'mouse') return;
    lastTouchTsRef.current = performance.now();
    const rect = hostRef.current?.getBoundingClientRect();
    touchCtrl.pointerMove(e.pointerId, e.clientX, e.clientY, rect?.left ?? 0, performance.now());
  };

  const onPointerUp = (e: React.PointerEvent) => {
    if (e.pointerType === 'mouse') return;
    lastTouchTsRef.current = performance.now();
    try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    touchCtrl.pointerUp(e.pointerId, e.clientX, e.clientY, e.type === 'pointercancel', performance.now());
  };

  // Mouse handlers (virtual whitespace + Ctrl multi-select + Shift block select + single-click inline lyric edit!)
  const onMouseDown = (e: React.MouseEvent) => {
    if (performance.now() - lastTouchTsRef.current < 500) return;
    setCtxMenu(null);
    setGutterPop(null);
    if (e.button === 2) return;
    const hit = hitTest(e.clientX, e.clientY);
    const hadInline = !!inlineLyricRef.current;
    const commitPromise = hadInline ? commitInlineLyric(false) : null;

    const ctrl = e.ctrlKey || e.metaKey;
    const shift = e.shiftKey;

    // Single-click directly on a lyric strip -> open native inline text editing at exact clicked character!
    if (hit && hit.zone === 'lyric' && hit.voice && !hit.inGutter && !ctrl && !shift) {
      e.preventDefault();
      setCaret({ line: hit.voice.line, col: hit.col });
      clearSelections();
      setSelectionAnchor({ line: hit.voice.line, col: hit.col });
      dragSelRef.current = null;
      const targetVoice = hit.voice;
      const cx = e.clientX;
      const hcol = hit.col;
      if (commitPromise) {
        void commitPromise.then(() => {
          const freshAst = useStudioStore.getState().ast;
          const freshVoice = freshAst?.voices.find((v) => v.line === targetVoice.line) ?? targetVoice;
          openInlineLyricAt(freshVoice, cx, hcol);
        });
      } else {
        openInlineLyricAt(targetVoice, cx, hcol);
      }
      return;
    }

    // CRITICAL (R9): prevent Chromium/WebView2 default mousedown from blurring imeInputRef back to body!
    e.preventDefault();
    focusGrid();
    if (!hit) return;
    if (hit.zone === 'corner') {
      const rowInfo = ast?.rows.find((r) => r.line === caret.line);
      const grp = ast?.groups.find((g) => g.index === (rowInfo?.groupIdx ?? ast?.groups[0]?.index ?? 0));
      const headLine = grp?.headLine ?? ast?.groups[0]?.headLine ?? 1;
      const rect = hostRef.current?.getBoundingClientRect();
      setKeyPop((prev) =>
        prev
          ? null
          : {
              headLine,
              col: caret.col,
              x: (rect?.left ?? 16) + 8,
              y: (rect?.top ?? 48) + RULER_H + 6,
              custom: getActiveKeyAtCol(ast, grp?.work ?? 0, caret.col).tympDirective,
            }
      );
      return;
    }
    if (hit.zone === 'ruler') {
      setKeyPop(null);
      seekPlay(hit.col);
      return;
    }
    if (hit.zone === 'work_banner') {
      return;
    }
    if (hit.zone === 'group_head' && hit.strip && (hit.inGutter || hit.strip.collapsed)) {
      toggleGroupCollapsed(hit.strip.groupIdx);
      return;
    }
    setAcState(null);
    setSegPop(null);
    setMeterPop(null);
    setKeyPop(null);
    setGraceCap(null);
    lastTypedNoteRef.current = null;

    const st = useStudioStore.getState();
    const target = { line: hit.line, col: hit.col };

    if (shift && ctrl) {
      // Ctrl+Shift+click: append rectangular block to existing disjoint selections
      const anchor = st.selectionAnchor ?? st.caret;
      const block = buildBlockSelection(anchor, target, navLines, true);
      const merged = normalizeSelections([...st.selections, ...block]);
      setSelections(merged, anchor);
      setCaret(target);
      dragSelRef.current = {
        active: true,
        anchorLine: anchor.line,
        anchorCol: anchor.col,
        mode: 'add',
        baseSelections: st.selections,
        moved: true,
      };
    } else if (shift) {
      // Shift+click: contiguous single-line or multi-line rectangular block selection from anchor
      const anchor = st.selectionAnchor ?? st.caret;
      const block = buildBlockSelection(anchor, target, navLines, true);
      setSelections(block, anchor);
      setCaret(target);
      dragSelRef.current = {
        active: true,
        anchorLine: anchor.line,
        anchorCol: anchor.col,
        mode: 'replace',
        baseSelections: [],
        moved: true,
      };
    } else if (ctrl) {
      // Ctrl/Cmd+click: disjoint add/toggle selection (seed previous caret cell when starting from none!)
      let base = st.selections;
      if (base.length === 0 && (st.caret.line !== hit.line || st.caret.col !== hit.col)) {
        base = [{ line: st.caret.line, colStart: st.caret.col, colEnd: st.caret.col + 1 }];
      }
      const nextSels = toggleSelectionRange(base, { line: hit.line, colStart: hit.col, colEnd: hit.col + 1 });
      setSelections(nextSels, target);
      setCaret(target);
      dragSelRef.current = {
        active: true,
        anchorLine: hit.line,
        anchorCol: hit.col,
        mode: 'add',
        baseSelections: nextSels,
        moved: false,
      };
    } else {
      setCaret(target);
      clearSelections();
      setSelectionAnchor(target);
      dragSelRef.current = {
        active: true,
        anchorLine: hit.line,
        anchorCol: hit.col,
        mode: 'replace',
        baseSelections: [],
        moved: false,
      };
    }

    if (hit.zone === 'voice' && hit.voice && typingAudition) {
      const n = hit.voice.notes.find((x) => !x.isRest && noteSourceCol(x) === hit.col);
      if (n) {
        const isPerc = hit.voice.kind === 1 || hit.voice.kind === 2;
        audioEngine.auditionNote(n.midi, Math.max(0, hit.voice.program - 1), 0.25, 76, isPerc);
      }
    }
  };

  const onMouseMove = (e: React.MouseEvent) => {
    const hit = hitTest(e.clientX, e.clientY);
    const d = dragSelRef.current;
    if (d?.active && hit && hit.zone !== 'ruler' && hit.zone !== 'work_banner') {
      if (hit.col !== d.anchorCol || hit.line !== d.anchorLine || d.moved) {
        d.moved = true;
        const block = buildBlockSelection(
          { line: d.anchorLine, col: d.anchorCol },
          { line: hit.line, col: hit.col },
          navLines,
          true
        );
        if (d.mode === 'add') {
          setSelections(normalizeSelections([...d.baseSelections, ...block]));
        } else {
          setSelections(block);
        }
        setCaret({ line: hit.line, col: hit.col });
      }
      return;
    }
    if (hit && hit.voice && (hit.zone === 'lyric' || hit.zone === 'voice')) {
      const n = hit.voice.notes.find((x) => x.lyricSlot >= 0 && noteSourceCol(x) === hit.col);
      if (n) {
        if (hoverInfo?.voiceLine !== hit.voice.line || hoverInfo?.lyricSlot !== n.lyricSlot) {
          setHoverInfo({ voiceLine: hit.voice.line, lyricSlot: n.lyricSlot, col: noteSourceCol(n) });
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
        hit.voice.notes.find((n) => n.lyricSlot >= 0 && noteSourceCol(n) === hit.col) ??
        hit.voice.notes.find((n) => n.lyricSlot >= 0 && Math.abs(noteSourceCol(n) - hit.col) <= 1);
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
      const beforeNote = voice.notes.find((n) => !n.isRest && noteSourceCol(n) === col);
      const tx = buildAuxInsertTx(content, voice.line, col, sym, ast);
      const nextAst = await commitTransaction(tx);
      if (!nextAst) return;
      const nextVoiceLine = tx.nextCaret?.line ?? voice.line;
      const afterVoice = nextAst.voices.find((v) => v.line === nextVoiceLine || v.index === voice.index);
      const afterNote = afterVoice?.notes.find((n) => !n.isRest && noteSourceCol(n) === col);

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

  // Commit handler for LyricPill (supports Pillar 2c inline + sidecar ruby annotations)
  const handleLyricCommit = useCallback(
    async (
      input: string,
      mode: 'overwrite' | 'ripple-insert' | 'delete',
      advance: -1 | 0 | 1,
      rubyInfo?: { ruby: string; storage: 'inline' | 'sidecar' }
    ) => {
      if (!ast || !lyricPill) return;
      const hadSidecar = lyricPronunciations.some(
        (p) => p.voiceLine === lyricPill.voiceLine && p.slot === lyricPill.targetSlot
      );
      if (rubyInfo?.storage === 'sidecar') {
        setLyricPronunciation({
          voiceLine: lyricPill.voiceLine,
          slot: lyricPill.targetSlot,
          col: lyricPill.targetCol,
          lyricText: input,
          ruby: mode === 'delete' ? '' : rubyInfo.ruby,
        });
      } else if (hadSidecar && (mode === 'delete' || rubyInfo?.storage === 'inline')) {
        // Clear stale sidecar ruby when deleted or switched back to inline storage
        setLyricPronunciation({
          voiceLine: lyricPill.voiceLine,
          slot: lyricPill.targetSlot,
          col: lyricPill.targetCol,
          lyricText: input,
          ruby: '',
        });
      }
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
      const nextCol = noteSourceCol(nextNote) >= 0 ? noteSourceCol(nextNote) : nextNote.col;
      setCaret({ line: nextVoice.line, col: nextCol });
      ensureCaretVisible(nextVoice.line, nextCol);
      if (typingAudition) {
        audioEngine.auditionNote(nextNote.midi, Math.max(0, nextVoice.program - 1), 0.22, 72);
      }
      const pos = getCaretScreenPos(nextVoice.line, nextCol, true);
      const nextDraft = res.nextDrafts.find((d) => d.voiceLine === nextVoice.line && d.slot === nextNote.lyricSlot);
      const nextSidecarRuby = (useStudioStore.getState().meta.lyricPronunciations ?? []).find(
        (p) => p.voiceLine === nextVoice.line && p.slot === nextNote.lyricSlot
      )?.ruby;
      const lyrLine = nextVoice.lyricLines[0] ?? -1;
      const freshLines = splitDocLines(useStudioStore.getState().content).lines;
      const toks = lyrLine > 0 ? tokenizeLyricLine(musicOfLine(freshLines, lyrLine)).tokens : [];
      setLyricPill({
        voiceLine: nextVoice.line,
        targetSlot: nextNote.lyricSlot,
        targetCol: nextCol,
        initialText: nextDraft?.text ?? nextNote.lyric ?? '',
        initialRuby: nextNote.lyricRuby || nextSidecarRuby || '',
        initialRubyStorage: !nextNote.lyricRuby && nextSidecarRuby ? 'sidecar' : 'inline',
        x: pos.x,
        y: pos.y,
        hasLeadingGap: toks.length === 0 && nextNote.lyricSlot > 0,
        isDraft: Boolean(nextDraft),
      });
    },
    [
      ast, commitTransaction, content, ensureCaretVisible, getCaretScreenPos,
      lyricDrafts, lyricGapStrategy, lyricPill, lyricPronunciations, setCaret, setLyricPronunciation, showToast, typingAudition, updateLyricDrafts,
    ]
  );

  const editGridInner = useCallback(async (key: EditKey | 'delete') => {
    const st = useStudioStore.getState();
    if (!st.ast || st.modal || st.unsavedPrompt || st.saveConflict) return;
    lastTypedNoteRef.current = null;
    const { tx, warning, confirm } = gridEdit({
      content: st.content, ast: st.ast, caret: st.caret, selections: st.selections, key,
      previous: st.undoStack.at(-1),
      keys: st.gridKeys, cascade: st.cascadeDeleteNoteAttachments, drafts: st.meta.lyricDrafts ?? [],
    });
    if (!tx) {
      if (warning) showToast(warning, 'warn');
      return;
    }
    if (confirm && !window.confirm(confirm)) return;
    if (warning) showToast(warning, 'warn');
    clearSelections();
    setAcState(null);
    if (tx.nextCaret) ensureCaretVisible(tx.nextCaret.line, tx.nextCaret.col);
    if (!tx.ops.length && tx.nextCaret) setCaret(tx.nextCaret);
    else await commitTransaction(tx);
  }, [clearSelections, commitTransaction, ensureCaretVisible, setCaret, showToast]);

  const editGrid = useCallback(
    (key: EditKey | 'delete') => enqueueEdit(() => editGridInner(key)),
    [editGridInner, enqueueEdit]
  );

  // Shared fresh-state character commit helper (used by BOTH keydown AND IME onChange so rapid typing & Chinese IME never drop chars!)
  const commitTypedText = useCallback(
    (rawText: string) =>
      enqueueEdit(async () => {
      if (!rawText) return;
      for (const rawCh of Array.from(rawText)) {
        const st = useStudioStore.getState();
        const curAst = st.ast;
        if (!curAst) return;
        const curCaret = st.caret;
        const curLines = splitDocLines(st.content).lines;
        const hw = curAst.headWidth > 0 ? curAst.headWidth : detectHeadWidth(curLines);
        const activeV = curAst.voices.find((v) => v.line === curCaret.line);
        const ch = normalizeFullWidth(rawCh);

        if (ch === '~' && activeV) {
          const last = lastTypedNoteRef.current;
          const music = musicOfLine(curLines, curCaret.line);
          const col = st.editMode === 'aux-ins' ? curCaret.col :
            naturalTarget(music, curCaret.col, last?.line === curCaret.line ? last.col : null);
          if (col >= 0 || st.selections.length) {
            const tx = naturalize(st.content, curAst, curCaret, st.selections.length ? st.selections :
              [{ line: curCaret.line, colStart: col, colEnd: col+1 }]);
            if (tx.ops.length) await commitTransaction(tx);
            continue;
          }
        }
        // AUX-INS mode handling
        if (st.editMode === 'aux-ins' && activeV) {
          if (isAuxSym(ch)) {
            if (st.selections.length > 0) {
              const { tx, count } = buildBatchAuxInsertTx(st.content, st.selections, ch, curAst, curCaret);
              if (tx) {
                await commitTransaction(tx);
                showToast(`已批量写入 '${ch}'（${count} 处）`, 'success');
              }
            } else {
              await applyAuxSymbol(activeV, curCaret.col, ch);
            }
            continue;
          }
          if (ch === ' ') {
            const nc = curCaret.col + 1;
            setCaret({ line: curCaret.line, col: nc });
            ensureCaretVisible(curCaret.line, nc);
            continue;
          }
          if (ch === '"' || rawCh === '“' || rawCh === '”' || ch === 'l' || ch === 'L') {
            const note =
              activeV.notes.find((n) => n.lyricSlot >= 0 && noteSourceCol(n) === curCaret.col) ??
              activeV.notes.find((n) => n.lyricSlot >= 0 && noteSourceCol(n) >= curCaret.col);
            if (note) openLyricPillAt(activeV, note);
            else showToast('该位置没有可填词的音符（休止/和弦续音不可填词）', 'warn');
            return;
          }
          if (ch === '|' || ch === '\\' || ch === '@' || ch === '>') {
            const pos = getCaretScreenPos(activeV.line, curCaret.col, false);
            setSegPop({
              voiceLine: activeV.line,
              col: curCaret.col,
              x: pos.x,
              y: pos.y - 38,
              text: ch === '@' ? '|@[' : ch === '>' ? '|>' : ch,
            });
            return;
          }
          if ((rawCh.codePointAt(0) ?? 0) >= 0x80) {
            const note = activeV.notes.find((n) => n.lyricSlot >= 0 && noteSourceCol(n) === curCaret.col);
            if (note) openLyricPillAt(activeV, note, rawText);
            else showToast('请先将光标移到可填词的音符上再输入中文歌词', 'warn');
            return;
          }
          continue;
        }

        // EDIT mode handling
        const code = ch.charCodeAt(0);
        if (ch.length !== 1 || code < 32 || code >= 127) continue;

        if (ch === ' ') {
          await editGridInner('space');
          continue;
        }

        // EDIT-mode default aux-row suffix routing (v1.1: never overflows to right of note;
        // auto-inserts a bare below-aux row on legacy files or stacks a new above-aux row when full).
        if (activeV && isAuxSym(ch)) {
          const voiceMusic = musicOfLine(curLines, curCaret.line);
          const lastCol = lastTypedNoteRef.current?.line === curCaret.line ? lastTypedNoteRef.current.col : null;
          const targetCol = resolveEditSuffixTargetCol(voiceMusic, curCaret.col, lastCol);
          if (targetCol >= 0) {
            const auxTx = buildPreferAuxSuffixTx(st.content, activeV.line, curCaret.col, targetCol, ch, curAst);
            if (auxTx) {
              const beforeNote = activeV.notes.find((n) => !n.isRest && noteSourceCol(n) === targetCol);
              // Keep consecutive suffixes locked on the same note even if inserting an above-aux row shifts voiceLine +1
              if (lastTypedNoteRef.current?.line === activeV.line && lastTypedNoteRef.current.col === targetCol) {
                lastTypedNoteRef.current = { line: auxTx.nextVoiceLine, col: targetCol };
              }
              const nextAst = await commitTransaction(auxTx);
              setAcState(null);
              if (nextAst) {
                const afterVoice = nextAst.voices.find((v) => v.line === auxTx.nextVoiceLine || v.index === activeV.index);
                const afterNote = afterVoice?.notes.find((n) => !n.isRest && noteSourceCol(n) === targetCol);
                const sideLabel =
                  auxTx.insertedRowSide === 'below'
                    ? '新增下附加行'
                    : auxTx.insertedRowSide === 'above'
                      ? '追加上附加行'
                      : auxTx.auxSide === 'below'
                        ? '下附加行'
                        : '上附加行';
                if (beforeNote && afterNote) {
                  if (beforeNote.midi !== afterNote.midi) {
                    const diff = afterNote.midi - beforeNote.midi;
                    const octTag = diff === 12 ? '+8va' : diff === -12 ? '-8va' : diff > 0 ? `+${diff}st` : `${diff}st`;
                    showToast(`${fmtPitch(beforeNote)} → ${fmtPitch(afterNote)} (${octTag}) · 已写入${sideLabel}`, 'success');
                  } else {
                    showToast(`已写入${sideLabel} '${ch}'`, 'info');
                  }
                  if (st.typingAudition) {
                    audioEngine.auditionNote(afterNote.midi, Math.max(0, activeV.program - 1), 0.3, 86, activeV.kind !== 0);
                  }
                } else {
                  showToast(`已写入${sideLabel} '${ch}'`, 'info');
                }
              }
              continue;
            }
          }
        }

        if (activeV && ch >= '1' && ch <= '8') {
          lastTypedNoteRef.current = { line: curCaret.line, col: curCaret.col };
        } else {
          lastTypedNoteRef.current = null;
        }

        const tx = buildNoteInputTx(st.content, curAst, curCaret, ch, hw,
          st.cascadeDeleteNoteAttachments, st.meta.lyricDrafts ?? [], st.undoStack.at(-1));
        const nextAst = await commitTransaction(tx);
        ensureCaretVisible(curCaret.line, curCaret.col + 1);
        const latestContent = useStudioStore.getState().content;
        refreshAutocomplete(curCaret.line, curCaret.col + 1, false, latestContent);

        if (st.typingAudition && activeV && nextAst && ch >= '1' && ch <= '8') {
          const av = nextAst.voices.find((v) => v.line === curCaret.line);
          const n = av?.notes.find((x) => !x.isRest && noteSourceCol(x) === curCaret.col);
          if (n) {
            audioEngine.auditionNote(n.midi, Math.max(0, activeV.program - 1), 0.28, 82, activeV.kind !== 0);
          }
        }
      }
      }),
    [editGridInner, enqueueEdit, applyAuxSymbol, commitTransaction, ensureCaretVisible, getCaretScreenPos, openLyricPillAt, refreshAutocomplete, setCaret, showToast]
  );

  // Full Keyboard Handler on the hidden IME input / canvas host
  const handleKeyDown = async (e: React.KeyboardEvent) => {
    if (composingRef.current || e.nativeEvent.isComposing || e.key === 'Process') return;
    const st = useStudioStore.getState();
    const curAst = st.ast;
    if (!curAst) return;
    const curCaret = st.caret;
    const curContent = st.content;
    const curSels = st.selections;
    const curSel = st.selection;
    const curLines = splitDocLines(curContent).lines;

    if (isPlayKey(e)) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat && !st.modal && !st.unsavedPrompt && !st.saveConflict) {
        audioEngine.unlockFromGesture();
        togglePlay();
      }
      return;
    }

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
    const activeVoice = curAst.voices.find((v) => v.line === curCaret.line);
    const workIdx = activeVoice?.workIdx ?? 0;
    const headWidth = curAst.headWidth > 0 ? curAst.headWidth : detectHeadWidth(curLines);

    // 1.5) Inline `<...>` grace-note capture on numeric rows (Decision A4: hoists to |g... / |ga... / |gp... with zero column shift!)
    if (graceCap) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setGraceCap(null);
        return;
      }
      if (e.key === 'Backspace') {
        if (graceCap.body.length === 0) setGraceCap(null);
        else setGraceCap({ ...graceCap, body: graceCap.body.slice(0, -1) });
        return;
      }
      if (e.key === '>' || e.key === '》' || e.key === 'Enter') {
        const dir = parseGraceCaptureInput(graceCap.body);
        const cap = graceCap;
        setGraceCap(null);
        if (!dir) {
          showToast('倚音格式无效（示例：<3>、<32>、<=3>、</21>）', 'warn');
          return;
        }
        const tx = buildHoistOrnamentTx(curContent, cap.voiceLine, cap.targetCol, cap.caretCol, dir, curAst);
        if (tx) {
          await commitTransaction(tx);
          showToast(`已上浮装饰音 ${dir} 至上方附加行（零列偏移）`, 'success');
        }
        return;
      }
      if (!ctrl && !e.altKey && e.key.length === 1) {
        const norm = normalizeFullWidth(e.key);
        if (/^[1-7+\-~'.*#b=/]$/.test(norm) && graceCap.body.length < 16) {
          setGraceCap({ ...graceCap, body: graceCap.body + norm });
        }
      }
      return;
    }

    // 2) Global IDE shortcuts
    if (ctrl && !e.altKey && e.key === '/') {
      e.preventDefault();
      const targetLn = curCaret.line;
      const lineStr = curLines[targetLn - 1] ?? '';
      if (/^\s*\/\//.test(lineStr)) {
        const nextStr = lineStr.replace(/^(\s*)\/\/\s?/, '$1');
        if (!nextStr.includes('||')) {
          // Pure comment row (e.g. `// 乐句注释`): delete cleanly and shift `@lN` refs instead of leaving stray unparsed text
          const ops: DocOp[] = [
            ...buildLineRefShiftOps(curLines, targetLn, -1),
            { kind: 'delete_line', line: targetLn },
          ];
          await commitTransaction({
            label: '删除注释行',
            ops,
            prevCaret: curCaret,
            nextCaret: { line: Math.max(1, Math.min(curLines.length - 1, targetLn)), col: curCaret.col },
          });
        } else {
          await commitTransaction({
            label: '取消行注释',
            ops: [{ kind: 'set_line', line: targetLn, text: nextStr }],
            prevCaret: curCaret,
            nextCaret: curCaret,
          });
        }
      } else {
        const curRow = curAst.rows.find((r) => r.line === targetLn);
        // Never insert a comment row ABOVE `group_head` `{ ... }||` (insert inside the group right after it instead)
        const insertAt = curRow?.role === 'group_head' ? targetLn + 1 : Math.max(1, targetLn);
        const ops: DocOp[] = [
          ...buildLineRefShiftOps(curLines, insertAt, +1),
          { kind: 'insert_line', line: insertAt, text: '// 乐句注释' },
        ];
        await commitTransaction({
          label: '插入注释行',
          ops,
          prevCaret: curCaret,
          nextCaret: curRow?.role === 'group_head' ? curCaret : { line: insertAt + 1, col: curCaret.col },
        });
        showToast(`已在 L${insertAt} 插入注释行（同步更新 @lN，源码分屏 Ctrl+\\ 可自由编辑）`, 'info');
      }
      return;
    }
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
    if (ctrl && !e.altKey && e.code === 'Space') {
      e.preventDefault();
      refreshAutocomplete(curCaret.line, curCaret.col, true);
      return;
    }
    if (ctrl && e.key.toLowerCase() === 'l') {
      e.preventDefault();
      if (activeVoice) {
        const note = activeVoice.notes.find((n) => n.lyricSlot >= 0 && noteSourceCol(n) === curCaret.col)
          ?? activeVoice.notes.find((n) => n.lyricSlot >= 0 && noteSourceCol(n) >= curCaret.col);
        if (note) openLyricPillAt(activeVoice, note);
        else showToast('当前位置没有可填词的音符', 'warn');
      }
      return;
    }

    if (ctrl && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      // Progressive 3-stage Select All: (1) current line -> (2) current group voices -> (3) current work voices
      const lineLen = Math.max(1, musicOfLine(curLines, curCaret.line).trimEnd().length);
      const stage1: SelectionRange[] = [{ line: curCaret.line, colStart: 0, colEnd: lineLen }];

      const curRowMeta = curAst.rows.find((r) => r.line === curCaret.line);
      const curGroupIdx = activeVoice?.groupIdx ?? curRowMeta?.groupIdx ?? curAst.groups[0]?.index ?? 0;
      const grpVoices = curAst.voices.filter((v) => v.groupIdx === curGroupIdx);
      const grpPicked = grpVoices.some((v) => !v.isEmpty) ? grpVoices.filter((v) => !v.isEmpty) : grpVoices;
      const grpMax = Math.max(
        1,
        ...grpPicked.map((v) => musicOfLine(curLines, v.line).trimEnd().length)
      );
      const stage2 = normalizeSelections(grpPicked.map((v) => ({ line: v.line, colStart: 0, colEnd: grpMax })));

      const collapsedSet = new Set(st.collapsedGroups);
      const workVoices = curAst.voices.filter((v) => v.workIdx === workIdx && !collapsedSet.has(v.groupIdx));
      const workPicked = workVoices.some((v) => !v.isEmpty) ? workVoices.filter((v) => !v.isEmpty) : workVoices;
      const workMax = Math.max(
        1,
        ...workPicked.map((v) => musicOfLine(curLines, v.line).trimEnd().length)
      );
      const stage3 = normalizeSelections(workPicked.map((v) => ({ line: v.line, colStart: 0, colEnd: workMax })));

      if (selectionEqual(curSels, stage1) && stage2.length > 0 && !selectionEqual(stage2, stage1)) {
        setSelections(stage2, { line: stage2[0].line, col: 0 });
        showToast(
          `已全选当前组 ${stage2.length} 轨（${grpMax} 列）${!selectionEqual(stage3, stage2) ? ' · 再按 Ctrl+A 扩至全曲' : ''}`,
          'info'
        );
      } else if (
        (selectionEqual(curSels, stage2) || selectionEqual(curSels, stage1)) &&
        stage3.length > 0 &&
        !selectionEqual(stage3, curSels)
      ) {
        setSelections(stage3, { line: stage3[0].line, col: 0 });
        showToast(`已全选当前作品 ${stage3.length} 轨（${workMax} 列）`, 'info');
      } else {
        setSelections(stage1, { line: curCaret.line, col: 0 });
        showToast(
          `已全选当前行（${lineLen} 列）${stage2.length > 0 && !selectionEqual(stage2, stage1) ? ' · 再按 Ctrl+A 扩至当前组' : ''}`,
          'info'
        );
      }
      return;
    }

    // Copy / Cut / Paste voice bundle (supports single-line & multi-line rectangular selections + aux rows!)
    if (ctrl && (e.key.toLowerCase() === 'c' || e.key.toLowerCase() === 'x')) {
      // Do NOT preventDefault: let native `copy`/`cut` run handleCopyEvent so both `text/plain`
      // and `application/x-tymp-bundle` are placed cleanly on the OS clipboard (#16).
      const ranges: SelectionRange[] =
        curSels.length > 0
          ? curSels
          : [{ line: curCaret.line, colStart: curCaret.col, colEnd: curCaret.col + 1 }];

      const isCut = e.key.toLowerCase() === 'x';
      const copyStartTs = performance.now();
      let plainForFallback = '';
      if (ranges.length === 1) {
        const r = ranges[0];
        const bundle = copyVoiceBundle(curContent, r.line, r.colStart, r.colEnd, curAst);
        plainForFallback = bundle.numericSlice;
        setClipboardBundle(bundle);
        if (imeInputRef.current) {
          imeInputRef.current.value = bundle.numericSlice || ' ';
          imeInputRef.current.select();
        }
        if (isCut) {
          void commitTransaction({
            label: `剪切 ${bundle.width} 列`,
            ops: [{ kind: 'splice_music', line: r.line, start: r.colStart, deleteCount: bundle.width, insert: ' '.repeat(bundle.width), headWidth }],
            prevCaret: curCaret,
            nextCaret: { line: r.line, col: r.colStart },
          });
          clearSelections();
        }
        showToast(`${isCut ? '已剪切' : '已复制'} ${bundle.width} 列（含 ${bundle.auxAboveSlices.length} 行机动符号）`, 'info');
      } else {
        const baseNavIdx = Math.min(
          ...ranges.map((r) => {
            const idx = navLines.indexOf(r.line);
            return idx >= 0 ? idx : 0;
          })
        );
        const baseCol = Math.min(...ranges.map((r) => r.colStart));
        const multiRows = ranges.map((r) => {
          const idx = navLines.indexOf(r.line);
          return {
            rowOffset: idx >= 0 ? idx - baseNavIdx : 0,
            colOffset: r.colStart - baseCol,
            bundle: copyVoiceBundle(curContent, r.line, r.colStart, r.colEnd, curAst),
          };
        });
        const firstB = multiRows[0].bundle;
        const maxWidth = Math.max(...multiRows.map((m) => m.colOffset + m.bundle.width));
        const composite: VoiceClipboardBundle = {
          kind: 'tymp-voice-bundle',
          width: maxWidth,
          numericSlice: firstB.numericSlice,
          auxAboveSlices: firstB.auxAboveSlices,
          multiRows,
        };
        const plainMulti = multiRows.map((m) => m.bundle.numericSlice).join('\n');
        plainForFallback = plainMulti;
        setClipboardBundle(composite);
        if (imeInputRef.current) {
          imeInputRef.current.value = plainMulti || ' ';
          imeInputRef.current.select();
        }
        if (isCut) {
          const ops: DocOp[] = ranges.map((r) => ({
            kind: 'splice_music',
            line: r.line,
            start: r.colStart,
            deleteCount: r.colEnd - r.colStart,
            insert: ' '.repeat(r.colEnd - r.colStart),
            headWidth,
          }));
          void commitTransaction({
            label: `批量剪切 ${ranges.length} 处`,
            ops,
            prevCaret: curCaret,
            nextCaret: { line: ranges[0].line, col: ranges[0].colStart },
          });
          clearSelections();
        }
        const stats = selectionStats(ranges);
        showToast(`${isCut ? '已批量剪切' : '已批量复制'} ${stats.lines} 行 · ${stats.spans} 处（${stats.cols} 列）`, 'info');
      }
      window.setTimeout(() => {
        if (imeInputRef.current && imeInputRef.current.value) {
          imeInputRef.current.value = '';
        }
        if (copyHandledTsRef.current < copyStartTs) {
          try {
            void navigator.clipboard.writeText(plainForFallback);
          } catch { /* ignore */ }
        }
      }, 0);
      return;
    }
    if (ctrl && e.key.toLowerCase() === 'v') {
      // Do NOT preventDefault: let the browser dispatch native `paste` so system clipboard updates are always honored (#12).
      pastePlainOnlyRef.current = e.shiftKey;
      if (imeInputRef.current) imeInputRef.current.value = '';
      return;
    }

    // Quick octave shift Alt+Up / Alt+Down (supports batch multi-selection!)
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      const sym: AuxSym = e.key === 'ArrowUp' ? "'" : '.';
      if (curSels.length > 0) {
        e.preventDefault();
        const { tx, count } = buildBatchAuxInsertTx(curContent, curSels, sym, curAst, curCaret);
        if (tx) {
          await commitTransaction(tx);
          showToast(`已批量${sym === "'" ? '升' : '降'}八度（${count} 个音符）`, 'success');
        }
        return;
      }
      if (activeVoice) {
        e.preventDefault();
        await applyAuxSymbol(activeVoice, curCaret.col, sym);
        return;
      }
    }

    // Toggle EDIT <-> AUX-INS mode with Insert key
    if (e.key === 'Insert') {
      e.preventDefault();
      toggleEditMode();
      return;
    }
    if (e.key === 'Escape') {
      if (curSels.length > 0) {
        e.preventDefault();
        clearSelections();
        return;
      }
      if (st.editMode === 'aux-ins') {
        e.preventDefault();
        toggleEditMode();
        return;
      }
    }

    // 3) Smart Beat Navigation: Tab (1 beat) / Shift+Tab (default: beat-group 2 or 3 beats) / Alt+Arrows / Ctrl+Arrows
    if (e.key === 'Tab') {
      e.preventDefault();
      lastTypedNoteRef.current = null;
      let nextC = curCaret.col;
      if (e.shiftKey) {
        const preset = st.shiftTabPreset;
        nextC =
          preset === 'beat-group'
            ? nextBeatGroupCol(curAst, workIdx, curCaret.col)
            : preset === 'half-beat'
            ? nextHalfBeatCol(curAst, workIdx, curCaret.col)
            : prevBeatCol(curAst, workIdx, curCaret.col);
      } else {
        nextC = nextBeatCol(curAst, workIdx, curCaret.col);
      }
      setCaret({ line: curCaret.line, col: nextC });
      clearSelections();
      setSelectionAnchor({ line: curCaret.line, col: nextC });
      ensureCaretVisible(curCaret.line, nextC);
      return;
    }

    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      lastTypedNoteRef.current = null;
      const nextC = ctrl
        ? prevMeasureCol(curAst, workIdx, curCaret.col)
        : e.altKey
        ? prevBeatCol(curAst, workIdx, curCaret.col)
        : Math.max(0, curCaret.col - 1);
      if (e.shiftKey) {
        const anchor = st.selectionAnchor ?? (curSel ? { line: curCaret.line, col: curCaret.col === curSel.colEnd ? curSel.colStart : curSel.colEnd } : curCaret);
        const block = buildBlockSelection(anchor, { line: curCaret.line, col: nextC }, navLines, false);
        setSelections(block, anchor);
      } else {
        clearSelections();
        setSelectionAnchor({ line: curCaret.line, col: nextC });
      }
      setCaret({ line: curCaret.line, col: nextC });
      ensureCaretVisible(curCaret.line, nextC);
      return;
    }
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      lastTypedNoteRef.current = null;
      const nextC = ctrl
        ? nextMeasureCol(curAst, workIdx, curCaret.col)
        : e.altKey
        ? nextBeatCol(curAst, workIdx, curCaret.col)
        : curCaret.col + 1;
      if (e.shiftKey) {
        const anchor = st.selectionAnchor ?? (curSel ? { line: curCaret.line, col: curCaret.col === curSel.colStart ? curSel.colEnd : curSel.colStart } : curCaret);
        const block = buildBlockSelection(anchor, { line: curCaret.line, col: nextC }, navLines, false);
        setSelections(block, anchor);
      } else {
        clearSelections();
        setSelectionAnchor({ line: curCaret.line, col: nextC });
      }
      setCaret({ line: curCaret.line, col: nextC });
      ensureCaretVisible(curCaret.line, nextC);
      return;
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      lastTypedNoteRef.current = null;
      const idx = navLines.indexOf(curCaret.line);
      const nextIdx =
        idx < 0
          ? 0
          : Math.max(0, Math.min(navLines.length - 1, idx + (e.key === 'ArrowUp' ? -1 : 1)));
      const nl = navLines[nextIdx] ?? curCaret.line;
      if (e.shiftKey) {
        const anchor = st.selectionAnchor ?? curCaret;
        const block = buildBlockSelection(anchor, { line: nl, col: curCaret.col }, navLines, true);
        setSelections(block, anchor);
      } else {
        clearSelections();
        setSelectionAnchor({ line: nl, col: curCaret.col });
      }
      setCaret({ line: nl, col: curCaret.col });
      ensureCaretVisible(nl, curCaret.col);
      return;
    }
    if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      const targetC = e.key === 'Home' ? 0 : musicOfLine(curLines, curCaret.line).trimEnd().length;
      if (e.shiftKey) {
        const anchor = st.selectionAnchor ?? curCaret;
        setSelections(buildBlockSelection(anchor, { line: curCaret.line, col: targetC }, navLines, false), anchor);
      } else {
        clearSelections();
        setSelectionAnchor({ line: curCaret.line, col: targetC });
      }
      setCaret({ line: curCaret.line, col: targetC });
      ensureCaretVisible(curCaret.line, targetC);
      return;
    }

    // 4) AUX-INS Backspace / Delete pops topmost aux mark (supports batch multi-selection!)
    if (st.editMode === 'aux-ins' && (e.key === 'Backspace' || e.key === 'Delete')) {
      e.preventDefault();
      await enqueueEdit(async () => {
        if (auxPopBusyRef.current) return;
        auxPopBusyRef.current = true;
        try {
          const fresh = useStudioStore.getState();
          if (!fresh.ast) return;
          if (fresh.selections.length > 0) {
            const { tx, count } = buildBatchAuxPopTx(fresh.content, fresh.selections, fresh.ast, fresh.caret);
            if (tx) {
              await commitTransaction(tx);
              showToast(`已批量移除 ${count} 个机动符号`, 'info');
            } else {
              showToast('选区上方没有可移除的机动符号', 'info');
            }
            return;
          }
          const av = fresh.ast.voices.find((v) => v.line === fresh.caret.line);
          if (av) {
            const tx = buildAuxPopTx(
              fresh.content,
              av.line,
              fresh.caret.col,
              fresh.ast,
              new Set(fresh.autoCreatedAuxLines)
            );
            if (tx) await commitTransaction(tx);
            else showToast('当前列上方没有可移除的机动符号', 'info');
          }
        } finally {
          auxPopBusyRef.current = false;
        }
      });
      return;
    }

    if (e.key === 'Backspace' || e.key === 'Delete') {
      e.preventDefault();
      await editGrid(e.key === 'Delete' ? 'delete' : e.shiftKey ? 'shiftBackspace' : 'backspace');
      return;
    }
    if (!ctrl && !e.altKey && (e.key === ' ' || e.code === 'Space')) {
      e.preventDefault();
      e.stopPropagation();
      keydownDedupRef.current = { ch: ' ', ts: performance.now() };
      if (imeInputRef.current) imeInputRef.current.value = '';
      await editGrid(e.shiftKey ? 'shiftSpace' : 'space');
      return;
    }

    // 7) Printable ASCII or mapped full-width punctuation
    if (!ctrl && !e.altKey && e.key.length === 1) {
      const norm = normalizeFullWidth(e.key);
      // Decision A4: `<` on numeric row in EDIT mode opens inline `<3>` -> `|g3` grace capture (never pollutes numeric columns!)
      if (st.editMode === 'edit' && activeVoice && curCaret.line === activeVoice.line && (norm === '<' || e.key === '《')) {
        e.preventDefault();
        keydownDedupRef.current = { ch: e.key, ts: performance.now() };
        if (imeInputRef.current) imeInputRef.current.value = '';
        const vMusic = musicOfLine(curLines, activeVoice.line);
        const resolvedCol = resolveEditSuffixTargetCol(
          vMusic,
          curCaret.col,
          lastTypedNoteRef.current?.line === activeVoice.line ? lastTypedNoteRef.current.col : null
        );
        const targetCol = resolvedCol >= 0 ? resolvedCol : curCaret.col;
        setGraceCap({ voiceLine: activeVoice.line, targetCol, caretCol: curCaret.col, body: '' });
        return;
      }
      const code = norm.charCodeAt(0);
      if (code >= 32 && code < 127) {
        e.preventDefault();
        keydownDedupRef.current = { ch: e.key, ts: performance.now() };
        if (imeInputRef.current) imeInputRef.current.value = '';
        await commitTypedText(e.key);
      }
    }
  };

  const applyPasteBundle = useCallback(
    (cb: VoiceClipboardBundle, includeAux: boolean) =>
      enqueueEdit(async () => {
        const st = useStudioStore.getState();
        const curAst = st.ast;
        if (!curAst) return;
        const curCaret = st.caret;
        const curContent = st.content;
        if (cb.multiRows && cb.multiRows.length > 1) {
          const tx = buildMultiRowPasteBundleTx(curContent, curCaret, navLines, cb, includeAux, curAst);
          if (tx) {
            await commitTransaction(tx);
            clearSelections();
            showToast(`已批量粘贴 ${cb.multiRows.length} 处${includeAux ? '（含上下机动行）' : '（纯数字）'}`, 'success');
          }
        } else {
          const tx = buildPasteVoiceBundleTx(curContent, curCaret.line, curCaret.col, cb, includeAux, curAst);
          await commitTransaction(tx);
          clearSelections();
          showToast(includeAux ? '已粘贴音符及联动机动行' : '已仅粘贴纯数字音符', 'success');
        }
      }),
    [clearSelections, commitTransaction, enqueueEdit, navLines, showToast]
  );

  const handleCopyEvent = useCallback((e: React.ClipboardEvent) => {
    const target = e.target as HTMLElement | null;
    if (target && target !== imeInputRef.current && target !== hostRef.current) return;
    const st = useStudioStore.getState();
    if (!st.clipboardBundle || !e.clipboardData) return;
    e.preventDefault();
    copyHandledTsRef.current = performance.now();
    if (imeInputRef.current) imeInputRef.current.value = '';
    const cb = st.clipboardBundle;
    const plain =
      cb.multiRows && cb.multiRows.length > 1
        ? cb.multiRows.map((m) => m.bundle.numericSlice).join('\n')
        : cb.numericSlice;
    e.clipboardData.setData('text/plain', plain);
    try {
      e.clipboardData.setData(TYMP_BUNDLE_MIME, JSON.stringify(cb));
    } catch { /* ignore unsupported custom MIME */ }
  }, []);

  const handlePasteEvent = useCallback(
    (e: React.ClipboardEvent) => {
      // Only handle grid paste when focus is on the proxy input or canvas host (leave inline lyric / popovers alone)
      const target = e.target as HTMLElement | null;
      if (target && target !== imeInputRef.current && target !== hostRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      pasteHandledTsRef.current = performance.now();
      if (imeInputRef.current) imeInputRef.current.value = '';

      const st = useStudioStore.getState();
      const curAst = st.ast;
      if (!curAst) return;
      const includeAux = !pastePlainOnlyRef.current;
      pastePlainOnlyRef.current = false;

      const resolved = resolveGridPastePayload((mime) => e.clipboardData?.getData(mime), includeAux);
      if (resolved.kind === 'bundle') {
        void applyPasteBundle(resolved.bundle, resolved.includeAux);
        return;
      }
      if (resolved.kind === 'empty') return;
      const rawPlain = resolved.text;
      const norm = rawPlain.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\t/g, '    ');
      const pasteLines = norm.split('\n');
      if (pasteLines.length > 1 && pasteLines[pasteLines.length - 1] === '') {
        pasteLines.pop();
      }
      const curCaret = st.caret;
      const curLines = splitDocLines(st.content).lines;
      const headWidth = curAst.headWidth > 0 ? curAst.headWidth : detectHeadWidth(curLines);
      const startNav = navLines.indexOf(curCaret.line);
      const ops: DocOp[] = [];
      for (let i = 0; i < pasteLines.length; i++) {
        const lineText = pasteLines[i];
        if (lineText.length === 0) continue;
        const targetLine =
          i === 0
            ? curCaret.line
            : startNav >= 0
            ? navLines[startNav + i]
            : undefined;
        if (!targetLine) break;
        ops.push({
          kind: 'splice_music',
          line: targetLine,
          start: curCaret.col,
          deleteCount: lineText.length,
          insert: lineText,
          headWidth,
        });
      }
      if (ops.length === 0) return;
      const adv = pasteLines[0]?.length ?? 0;
      void commitTransaction({
        label: ops.length > 1 ? `粘贴文本 (${ops.length} 行)` : `粘贴文本 (${adv} 列)`,
        ops,
        prevCaret: curCaret,
        nextCaret: { line: curCaret.line, col: curCaret.col + adv },
      }).then(() => {
        clearSelections();
        showToast(
          ops.length > 1 ? `已从剪贴板粘贴 ${ops.length} 行纯文本` : `已从剪贴板粘贴 ${adv} 列纯文本`,
          'success'
        );
      });
    },
    [applyPasteBundle, clearSelections, commitTransaction, navLines, showToast]
  );

  // Bind MobileNotationKeypad / touch floating action bar commands via gridActionBus
  const handleKeyDownRef = useRef(handleKeyDown);
  handleKeyDownRef.current = handleKeyDown;

  useEffect(() => {
    const synthKey = (key: string, opts?: { code?: string; shift?: boolean; ctrl?: boolean; alt?: boolean }) => {
      const fake = {
        key,
        code: opts?.code ?? key,
        shiftKey: Boolean(opts?.shift),
        ctrlKey: Boolean(opts?.ctrl),
        metaKey: false,
        altKey: Boolean(opts?.alt),
        nativeEvent: { isComposing: false },
        preventDefault: () => {},
        stopPropagation: () => {},
      } as unknown as React.KeyboardEvent;
      return handleKeyDownRef.current(fake);
    };

    const insertMeterToken = async (rawTok: string) => {
      const st = useStudioStore.getState();
      const curAst = st.ast;
      if (!curAst) return;
      const tok = rawTok.startsWith('|') ? rawTok.trim() : `|${rawTok.trim()}`;
      const mMatch = /^\|([1-9]|[1-5]\d|6[0-4])\/(1|2|4|8|16|32)$/.exec(tok);
      if (!mMatch) {
        showToast('拍号格式应为 |分子/分母（如 |7/8）', 'warn');
        return;
      }
      const mNum = Number(mMatch[1]);
      const mDen = Number(mMatch[2]);
      if ((16 * mNum) % mDen !== 0) {
        showToast(`拍号 ${mNum}/${mDen} 无法对齐 1/16 整数列网格`, 'warn');
        return;
      }
      const curCaret = st.caret;
      const curLines = splitDocLines(st.content).lines;
      const rowInfo = curAst.rows.find((r) => r.line === curCaret.line);
      const voiceInfo = curAst.voices.find((v) => v.line === curCaret.line);
      const gIdx = voiceInfo?.groupIdx ?? rowInfo?.groupIdx ?? curAst.groups[0]?.index ?? 0;
      const grp = curAst.groups.find((g) => g.index === gIdx);
      const headLine = grp?.headLine ?? curCaret.line;
      const hw = curAst.headWidth > 0 ? curAst.headWidth : detectHeadWidth(curLines);
      await commitTransaction({
        label: `在 C${curCaret.col} 插入拍号 ${tok}`,
        ops: [{ kind: 'splice_music', line: headLine, start: curCaret.col, deleteCount: tok.length, insert: tok, headWidth: hw }],
        prevCaret: curCaret,
        nextCaret: curCaret,
      });
      showToast(`已在组头 L${headLine}:C${curCaret.col} 写入 ${tok}`, 'success');
    };

    // Register Mobile Lyric Symbol Accessory Strip actions (supports BOTH inline lyric input AND LyricPill!)
    const unregLyric = registerLyricActionHandler(async (action: LyricAction) => {
      const cur = inlineLyricRef.current;
      if (!cur) {
        if (lyricPillRef.current) {
          if (lyricPillActionRef.current) {
            lyricPillActionRef.current(action);
          } else if (action.kind === 'cancel') {
            setLyricPill(null);
            focusGrid();
          }
        }
        return;
      }
      if (action.kind === 'commit') {
        await commitInlineLyric(true);
        return;
      }
      if (action.kind === 'cancel') {
        inlineLyricRef.current = null;
        setInlineLyric(null);
        window.requestAnimationFrame(() => focusGrid());
        return;
      }
      const inp = inlineLyricInputRef.current;
      const val = inp ? inp.value : cur.draft;
      const start = inp?.selectionStart ?? cur.caretOffset;
      const end = inp?.selectionEnd ?? start;
      let nextVal = val;
      let nextPos = start;
      if (action.kind === 'insert_text') {
        nextVal = val.slice(0, start) + action.text + val.slice(end);
        nextPos = start + action.text.length;
      } else if (action.kind === 'insert_ruby') {
        nextVal = val.slice(0, start) + '[]' + val.slice(end);
        nextPos = start + 1;
      } else if (action.kind === 'backspace') {
        if (end > start) {
          nextVal = val.slice(0, start) + val.slice(end);
          nextPos = start;
        } else if (start > 0) {
          nextVal = val.slice(0, start - 1) + val.slice(end);
          nextPos = start - 1;
        }
      } else if (action.kind === 'move_caret') {
        nextPos = Math.max(0, Math.min(val.length, start + action.delta));
      }
      setInlineLyric((prev) => (prev ? { ...prev, draft: nextVal, caretOffset: nextPos } : null));
      window.requestAnimationFrame(() => {
        const el = inlineLyricInputRef.current;
        if (el) {
          el.focus({ preventScroll: true });
          try { el.setSelectionRange(nextPos, nextPos); } catch { /* ignore */ }
        }
      });
    });

    const unregGrid = registerGridActionHandler(async (action: GridAction) => {
      // Pillar 2b hard guard: while editing lyrics, NEVER dispatch note/aux mutations onto the grid!
      if (inlineLyricRef.current || lyricPillRef.current) {
        return;
      }
      const st = useStudioStore.getState();
      const curAst = st.ast;
      if (!curAst) return;
      const curCaret = st.caret;
      const curLines = splitDocLines(st.content).lines;
      const hw = curAst.headWidth > 0 ? curAst.headWidth : detectHeadWidth(curLines);
      const activeV = curAst.voices.find((v) => v.line === curCaret.line);

      switch (action.kind) {
        case 'type':
          await commitTypedText(action.text);
          break;
        case 'note_with_oct': {
          const colBefore = curCaret.col;
          const lineBefore = curCaret.line;
          await commitTypedText(action.digit);
          if (action.octSym) {
            const st2 = useStudioStore.getState();
            const v2 = st2.ast?.voices.find((v) => v.line === lineBefore);
            if (v2 && st2.ast) {
              const tx = buildAuxInsertTx(st2.content, v2.line, colBefore, action.octSym, st2.ast);
              const nextAst = await commitTransaction({
                ...tx,
                nextCaret: { line: tx.nextCaret?.line ?? lineBefore, col: colBefore + 1 },
              });
              if (st2.typingAudition && nextAst) {
                const av = nextAst.voices.find((v) => v.line === (tx.nextCaret?.line ?? lineBefore) || v.index === v2.index);
                const nt = av?.notes.find((x) => !x.isRest && noteSourceCol(x) === colBefore);
                if (nt) audioEngine.auditionNote(nt.midi, Math.max(0, v2.program - 1), 0.3, 84, v2.kind !== 0);
              }
            }
          }
          break;
        }
        case 'space':
          await synthKey(' ', { code: 'Space', shift: action.shift });
          break;
        case 'tab':
          await synthKey('Tab', { shift: action.shift });
          break;
        case 'arrow': {
          const map = { left: 'ArrowLeft', right: 'ArrowRight', up: 'ArrowUp', down: 'ArrowDown' } as const;
          await synthKey(map[action.dir], { shift: action.shift });
          break;
        }
        case 'backspace':
          await synthKey('Backspace', { shift: action.shift });
          break;
        case 'delete':
          await synthKey('Delete');
          break;
        case 'select_all':
          await synthKey('a', { ctrl: true });
          break;
        case 'clear_selection':
          clearSelections();
          onChangeTouchSelectMode?.('normal');
          break;
        case 'octave_shift':
          await synthKey(action.dir > 0 ? 'ArrowUp' : 'ArrowDown', { alt: true });
          break;
        case 'copy':
          await synthKey('c', { ctrl: true });
          break;
        case 'cut':
          await synthKey('x', { ctrl: true });
          break;
        case 'paste':
          if (st.clipboardBundle) {
            await applyPasteBundle(st.clipboardBundle, action.includeAux !== false);
          } else {
            showToast('剪贴板为空', 'info');
          }
          break;
        case 'aux_sym':
          if (action.sym === '~') { await commitTypedText('~'); break; }
          if (st.selections.length > 0) {
            const { tx, count } = buildBatchAuxInsertTx(st.content, st.selections, action.sym, curAst, curCaret);
            if (tx) {
              await commitTransaction(tx);
              showToast(`已批量写入 '${action.sym}'（${count} 处）`, 'success');
            }
          } else if (activeV) {
            await applyAuxSymbol(activeV, curCaret.col, action.sym);
          }
          break;
        case 'aux_pop':
          if (auxPopBusyRef.current) break;
          auxPopBusyRef.current = true;
          try {
            if (st.selections.length > 0) {
              const { tx, count } = buildBatchAuxPopTx(st.content, st.selections, curAst, curCaret);
              if (tx) {
                await commitTransaction(tx);
                showToast(`已批量弹出机动符号（${count} 处）`, 'info');
              }
            } else if (activeV) {
              const tx = buildAuxPopTx(st.content, activeV.line, curCaret.col, curAst, new Set(st.autoCreatedAuxLines));
              if (tx) await commitTransaction(tx);
            }
          } finally {
            auxPopBusyRef.current = false;
          }
          break;
        case 'add_aux_row': {
          const targetV =
            (action.voiceLine ? curAst.voices.find((v) => v.line === action.voiceLine) : null) ??
            activeV ??
            curAst.voices.find(
              (v) => v.auxAboveLines.includes(curCaret.line) || v.auxBelowLines.includes(curCaret.line)
            );
          if (!targetV) {
            showToast('请先选择目标声部', 'warn');
            break;
          }
          const tx =
            action.side === 'below'
              ? buildEnsureBelowAuxRowTx(st.content, targetV.line, curAst, curCaret.col, action.focusInserted)
              : buildInsertAuxRowTx(st.content, targetV.line, curAst, {
                  side: 'above',
                  count: action.count ?? 1,
                  caretCol: curCaret.col,
                  focusInserted: action.focusInserted,
                });
          if (!tx) {
            showToast(
              action.side === 'below'
                ? '该声部已有下方附加行，或与下方无歌词声部紧邻（下指请使用 \\ 段）'
                : '无法添加上方附加行',
              'info'
            );
            break;
          }
          await commitTransaction(tx);
          showToast(
            action.side === 'below' ? '已添加下方附加行（同步更新 @lN）' : '已添加上方附加行（同步更新 @lN）',
            'success'
          );
          break;
        }
        case 'open_inline_lyric': {
          const targetV =
            (activeV && !activeV.isAccomp ? activeV : null) ??
            curAst.voices.find((v) => !v.isAccomp && (v.isMelody || v.isHarmony || v.lyricLines.length > 0));
          if (!targetV) {
            showToast('当前乐谱没有可填词的人声轨', 'warn');
            return;
          }
          const pos = getCaretScreenPos(targetV.line, curCaret.col, true);
          openInlineLyricAt(targetV, pos.x, curCaret.col);
          break;
        }
        case 'open_lyric_pill': {
          if (!activeV || activeV.isAccomp) {
            showToast('请先将光标移至人声轨', 'warn');
            return;
          }
          const note =
            activeV.notes.find((n) => n.lyricSlot >= 0 && noteSourceCol(n) === curCaret.col) ??
            activeV.notes.find((n) => n.lyricSlot >= 0 && noteSourceCol(n) >= curCaret.col);
          if (note) openLyricPillAt(activeV, note);
          else showToast('附近没有可填词的音符', 'warn');
          break;
        }
        case 'insert_meter':
          await insertMeterToken(action.token);
          break;
        case 'open_meter_pop': {
          const rowInfo = curAst.rows.find((r) => r.line === curCaret.line);
          const gIdx = activeV?.groupIdx ?? rowInfo?.groupIdx ?? curAst.groups[0]?.index ?? 0;
          const grp = curAst.groups.find((g) => g.index === gIdx);
          const headLine = grp?.headLine ?? curCaret.line;
          const pos = getCaretScreenPos(curCaret.line, curCaret.col, false);
          setMeterPop({ headLine, col: curCaret.col, x: pos.x, y: pos.y - 38, text: action.preset ?? '|7/8' });
          break;
        }
        case 'open_seg_pop': {
          if (!activeV) return;
          const pos = getCaretScreenPos(activeV.line, curCaret.col, false);
          setSegPop({ voiceLine: activeV.line, col: curCaret.col, x: pos.x, y: pos.y - 38, text: action.initial ?? '|@[' });
          break;
        }
        case 'open_text_edit': {
          openTextEditAt({
            initial: action.initial,
            targetLine: action.targetLine,
            targetCol: action.targetCol,
            preferAux: action.preferAux,
            title: action.title,
          });
          break;
        }
        case 'insert_chord':
        case 'insert_directive': {
          const tok = action.token + (action.kind === 'insert_chord' ? ' ' : ' ');
          await commitTransaction({
            label: `插入 ${action.token}`,
            ops: [{ kind: 'splice_music', line: curCaret.line, start: curCaret.col, deleteCount: tok.length, insert: tok, headWidth: hw }],
            prevCaret: curCaret,
            nextCaret: { line: curCaret.line, col: curCaret.col + tok.length },
          });
          ensureCaretVisible(curCaret.line, curCaret.col + tok.length);
          break;
        }
        case 'set_loop_selection': {
          const bounds = selectionBoundingCols(st.selections);
          const lo = bounds ? bounds[0] : curCaret.col;
          const hi = bounds ? bounds[1] : curCaret.col + 16;
          setLoopRange([lo, hi]);
          if (!st.loopEnabled) useStudioStore.getState().toggleLoop();
          showToast(`已设置循环区间 C${lo}–C${hi}`, 'info');
          break;
        }
        case 'ai_quick_selection': {
          const mb = colToMeasureBeat(curAst, activeV?.workIdx ?? 0, curCaret.col);
          useStudioStore.getState().setRightTab('ai');
          showToast(`已打开 AI 助手（M${mb.measure}.${mb.beat} 选区上下文已就绪）`, 'info');
          break;
        }
      }
    });
    return () => {
      unregLyric();
      unregGrid();
    };
  }, [
    applyAuxSymbol,
    applyPasteBundle,
    clearSelections,
    commitInlineLyric,
    commitTransaction,
    commitTypedText,
    ensureCaretVisible,
    focusGrid,
    getCaretScreenPos,
    onChangeTouchSelectMode,
    openInlineLyricAt,
    openLyricPillAt,
    openTextEditAt,
    setLoopRange,
    showToast,
  ]);

  // Caret screen anchor for dynamic IME proxy positioning (so Chinese IME candidate box appears at the note!)
  const imePos = getCaretScreenPos(caret.line, caret.col, editMode === 'aux-ins');

  // Scrollbar ratios
  const maxSX = Math.max(1, layout.totalCols * colWidth - (size.w - GUTTER_W) + 160);
  const maxSY = Math.max(1, layout.totalH - (size.h - RULER_H) + 60);

  return (
    <div
      ref={hostRef}
      tabIndex={0}
      className={`canvas-host ${editMode === 'aux-ins' ? 'aux-mode' : ''}`}
      onFocus={(e) => {
        if (e.target === hostRef.current) focusGrid();
      }}
      onCopy={handleCopyEvent}
      onCut={handleCopyEvent}
      onPaste={handlePasteEvent}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onMouseDown={onMouseDown}
      onMouseMove={onMouseMove}
      onMouseUp={onMouseUp}
      onMouseLeave={onMouseUp}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
      onWheel={onWheel}
      style={{ touchAction: 'none' }}
    >
      <canvas ref={canvasRef} style={{ width: '100%', height: '100%', display: 'block', cursor: 'crosshair', touchAction: 'none' }} />

      {/* Caret-anchored transparent DOM IME proxy: supports rapid ASCII typing, Space insert, & Windows Chinese IME */}
      <input
        ref={imeInputRef}
        data-tymp-grid="1"
        aria-label="Tymp Grid Input Proxy"
        inputMode={isTouchUi ? 'none' : 'text'}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        onFocus={() => setGridFocused(true)}
        onBlur={() => {
          setGridFocused(false);
          setGraceCap(null);
        }}
        onKeyDown={handleKeyDown}
        onCopy={handleCopyEvent}
        onCut={handleCopyEvent}
        onPaste={handlePasteEvent}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={(e) => {
          composingRef.current = false;
          const text = e.data || e.currentTarget.value;
          e.currentTarget.value = '';
          if (text) void commitTypedText(text);
        }}
        onChange={(e) => {
          if (composingRef.current) return;
          const val = e.currentTarget.value;
          e.currentTarget.value = '';
          if (!val) return;
          if (performance.now() - pasteHandledTsRef.current < 100) return;
          // Guard against double-commit when browser/IME fires `input` despite keydown preventDefault()
          const d = keydownDedupRef.current;
          if (val === d.ch && performance.now() - d.ts < 80) {
            keydownDedupRef.current = { ch: '', ts: 0 };
            return;
          }
          void commitTypedText(val);
        }}
        style={{
          position: 'fixed',
          left: Math.max(0, Math.min(window.innerWidth - 4, imePos.x)),
          top: Math.max(0, Math.min(window.innerHeight - 20, imePos.y)),
          width: 2,
          height: 18,
          opacity: 0,
          border: 'none',
          padding: 0,
          margin: 0,
          background: 'transparent',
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
          background: 'var(--scrub-track)',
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
            background: 'var(--scrub-thumb)',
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
            background: 'var(--scrub-track)',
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
              background: 'var(--scrub-thumb)',
            }}
          />
        </div>
      )}

      {/* Direct Single-Click Inline Lyric Text Editor (native IME, char-by-char editing, *l|"..." safe) */}
      {inlineLyric && (() => {
        const strip = layout.strips.find((s) => s.kind === 'voice' && s.line === inlineLyric.voiceLine);
        if (!strip || strip.lyricY === undefined) return null;
        const rawTop = RULER_H + strip.lyricY - scrollY - 2;
        const dockForMobileKb = isPhone && (viewport.keyboardInset > 0 || rawTop < RULER_H - 12 || rawTop > size.h - 44);
        if (!dockForMobileKb && (rawTop < RULER_H - 12 || rawTop > size.h - 4)) return null;
        const top = dockForMobileKb ? Math.max(RULER_H + 4, size.h - 42) : rawTop;
        const barW = dockForMobileKb ? Math.max(180, size.w - 12) : Math.max(180, size.w - GUTTER_W - 11);
        const padHalf = Math.max(60, Math.floor(barW * 0.5));
        const inputContentW = Math.max(120, Math.ceil(measureInlineLyricText(inlineLyric.draft)) + 48);
        return (
          <div
            data-tymp-inline-lyric-bar="1"
            onMouseDown={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            style={{
              position: 'absolute',
              left: dockForMobileKb ? 6 : GUTTER_W,
              top,
              width: barW,
              height: isPhone ? 38 : LYRIC_H + 4,
              zIndex: 35,
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '0 8px',
              background: 'var(--bg-panel)',
              borderTop: '1.5px solid var(--playhead)',
              borderBottom: '1.5px solid var(--playhead)',
              borderRadius: dockForMobileKb ? 8 : 0,
              boxShadow: '0 4px 14px rgba(0,0,0,0.38)',
            }}
          >
            {inlineLyric.mode === 'control' && (
              <span
                className="badge badge-accent"
                style={{ fontSize: 10, padding: '1px 5px', flexShrink: 0 }}
                title='受控歌词段 (*l|"...")：仅编辑引号内正文，行外 |mf / < < 记号 100% 原样保留'
              >
                *l 保护
              </span>
            )}
            <div
              style={{
                position: 'relative',
                flex: 1,
                minWidth: 80,
                height: '100%',
                overflow: 'hidden',
                display: 'flex',
                alignItems: 'center',
              }}
            >
              {/* Subtle center alignment tick showing where canvas viewport-center note aligns */}
              <div
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  left: '50%',
                  top: 0,
                  width: 1.5,
                  height: 6,
                  transform: 'translateX(-50%)',
                  background: 'var(--playhead)',
                  opacity: 0.75,
                  pointerEvents: 'none',
                  zIndex: 2,
                }}
              />
              <div
                ref={inlineLyricScrollRef}
                data-tymp-inline-lyric-scroll="1"
                data-pad-left={padHalf}
                onScroll={(e) => {
                  if (lyricSyncSourceRef.current === 'canvas') return;
                  const sc = e.currentTarget;
                  const clientW = Math.max(80, sc.clientWidth);
                  const viewW = Math.max(120, size.w - GUTTER_W);
                  const nextCanvasSX = computeAlignedCanvasScrollX({
                    anchors: inlineLyricAnchorsRef.current,
                    inputScrollLeft: sc.scrollLeft,
                    canvasViewW: viewW,
                    inputClientW: clientW,
                    padLeft: padHalf,
                  });
                  lyricSyncSourceRef.current = 'input';
                  setScrollX(Math.max(0, Math.min(maxSX, nextCanvasSX)));
                  if (lyricSyncTimerRef.current !== null) window.clearTimeout(lyricSyncTimerRef.current);
                  lyricSyncTimerRef.current = window.setTimeout(() => {
                    if (lyricSyncSourceRef.current === 'input') lyricSyncSourceRef.current = 'none';
                  }, 80);
                }}
                style={{
                  width: '100%',
                  height: '100%',
                  overflowX: 'auto',
                  overflowY: 'hidden',
                  display: 'flex',
                  alignItems: 'center',
                  scrollbarWidth: 'none',
                }}
              >
                <div aria-hidden="true" style={{ flex: '0 0 auto', width: padHalf, height: 1 }} />
                <input
                  ref={inlineLyricInputRef}
                  data-tymp-inline-lyric="1"
                  type="text"
                  value={inlineLyric.draft}
                  placeholder="直接输入歌词（中文/英文/‘-’延音/字[读音]，滑屏自动与中心音符对齐）…"
                  onCompositionStart={() => { inlineLyricComposingRef.current = true; }}
                  onCompositionEnd={(e) => {
                    inlineLyricComposingRef.current = false;
                    const el = e.currentTarget;
                    const off = el.selectionStart ?? el.value.length;
                    setInlineLyric((prev) => (prev ? { ...prev, draft: el.value, caretOffset: off } : null));
                  }}
                  onChange={(e) => {
                    const el = e.currentTarget;
                    const val = el.value;
                    const off = el.selectionStart ?? val.length;
                    setInlineLyric((prev) => (prev ? { ...prev, draft: val, caretOffset: off } : null));
                  }}
                  onSelect={(e) => {
                    const off = e.currentTarget.selectionStart ?? 0;
                    setInlineLyric((prev) => (prev && prev.caretOffset !== off ? { ...prev, caretOffset: off } : prev));
                  }}
                  onKeyUp={(e) => {
                    const off = e.currentTarget.selectionStart ?? 0;
                    setInlineLyric((prev) => (prev && prev.caretOffset !== off ? { ...prev, caretOffset: off } : prev));
                  }}
                  onClick={(e) => {
                    const off = e.currentTarget.selectionStart ?? 0;
                    setInlineLyric((prev) => (prev && prev.caretOffset !== off ? { ...prev, caretOffset: off } : prev));
                  }}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (inlineLyricComposingRef.current || e.nativeEvent.isComposing || e.key === 'Process') return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void commitInlineLyric(true);
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      inlineLyricRef.current = null;
                      setInlineLyric(null);
                      window.requestAnimationFrame(() => focusGrid());
                    } else if (e.key === '"' && inlineLyric.mode === 'control') {
                      e.preventDefault();
                      showToast('受控段 *l|"..." 内禁止裸双引号，请使用中文引号 ”', 'warn');
                    }
                  }}
                  onBlur={() => {
                    if (inlineLyricRef.current && !inlineLyricCommittingRef.current) {
                      void commitInlineLyric(false);
                    }
                  }}
                  style={{
                    flex: '0 0 auto',
                    width: inputContentW,
                    height: '100%',
                    border: 'none',
                    outline: 'none',
                    background: 'transparent',
                    color: 'var(--text-primary)',
                    fontSize: 13,
                    fontFamily: 'var(--font-sans)',
                    letterSpacing: '0.04em',
                    padding: 0,
                    boxSizing: 'border-box',
                  }}
                />
                <div aria-hidden="true" style={{ flex: '0 0 auto', width: padHalf, height: 1 }} />
              </div>
            </div>
            {inlineLyric.missingLeadingSlots > 0 && (
              <button
                type="button"
                className="btn btn-sm btn-ghost-border"
                style={{ height: 20, fontSize: 10, padding: '0 6px', flexShrink: 0, color: 'var(--mode-aux)' }}
                title={`当前点击位置前方有 ${inlineLyric.missingLeadingSlots} 个未填词音符，点击补入 '-' 延音占位`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onClick={() => {
                  const n = inlineLyric.missingLeadingSlots;
                  const el = inlineLyricInputRef.current;
                  const pos = el?.selectionStart ?? inlineLyric.draft.length;
                  const before = inlineLyric.draft.slice(0, pos);
                  const after = inlineLyric.draft.slice(pos);
                  const needSp = before.length > 0 && !/\s$/.test(before);
                  const pad = (needSp ? ' ' : '') + Array(n).fill('-').join(' ') + ' ';
                  const nextDraft = before + pad + after;
                  const nextPos = before.length + pad.length;
                  setInlineLyric((prev) =>
                    prev ? { ...prev, draft: nextDraft, caretOffset: nextPos, missingLeadingSlots: 0 } : null
                  );
                  window.requestAnimationFrame(() => {
                    const inp = inlineLyricInputRef.current;
                    if (inp) {
                      inp.focus();
                      try { inp.setSelectionRange(nextPos, nextPos); } catch { /* ignore */ }
                    }
                  });
                }}
              >
                +{inlineLyric.missingLeadingSlots} &quot;-&quot;
              </button>
            )}
            {isPhone ? (
              <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  style={{ height: 28, minWidth: 36, padding: '0 8px' }}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void commitInlineLyric(true)}
                >
                  ✓
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost-border"
                  style={{ height: 28, minWidth: 32, padding: '0 6px' }}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    inlineLyricRef.current = null;
                    setInlineLyric(null);
                  }}
                >
                  ✕
                </button>
              </div>
            ) : (
              <span style={{ fontSize: 10, color: 'var(--text-muted)', flexShrink: 0, whiteSpace: 'nowrap' }}>
                Enter 确认 · Esc 取消
              </span>
            )}
          </div>
        );
      })()}

      {/* Inline `<3>` Grace-Note Capture Preview Chip (Decision A4: zero column distortion!) */}
      {graceCap && (() => {
        const pos = getCaretScreenPos(graceCap.voiceLine, graceCap.targetCol, false);
        const preview = parseGraceCaptureInput(graceCap.body);
        return (
          <div
            className="lyric-pill"
            data-tymp-overlay="1"
            data-testid="grace-capture-chip"
            style={{
              position: 'fixed',
              left: Math.max(12, Math.min(window.innerWidth - 280, pos.x - 16)),
              top: Math.max(54, pos.y - 42),
              zIndex: 550,
              gap: 6,
            }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <span className="lyric-pill-tag" style={{ background: 'var(--mode-aux)', color: '#111' }}>倚音</span>
            <code style={{ fontFamily: 'var(--font-mono)', fontWeight: 700, fontSize: 12.5 }}>
              &lt;{graceCap.body}<span style={{ opacity: 0.45 }}>|</span>&gt;
            </code>
            <span style={{ fontSize: 11, color: preview ? 'var(--success)' : 'var(--text-muted)' }}>
              {preview ? `→ ${preview}` : '输入 3 / 32 / =3 / /21 后按 >'}
            </span>
          </div>
        );
      })()}

      {/* Inline Single-Note Lyric Pill (Phase A zero-core-change + v1.5.0 reactive pos & ruby) */}
      {lyricPill && (
        <LyricPill
          pill={lyricPill}
          livePos={getCaretScreenPos(lyricPill.voiceLine, lyricPill.targetCol, true)}
          gapStrategy={lyricGapStrategy}
          onChangeGapStrategy={setLyricGapStrategy}
          onCommit={handleLyricCommit}
          actionRef={lyricPillActionRef}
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
      {segPop && ast && (() => {
        const vv = getVisualViewportBounds();
        const left = isPhone ? 8 : Math.max(12, Math.min(vv.width - 260, segPop.x));
        const top = isPhone ? Math.max(vv.offsetTop + 52, vv.offsetTop + vv.height - 64) : Math.max(vv.offsetTop + 54, Math.min(vv.offsetTop + vv.height - 64, segPop.y));
        const submitSeg = async () => {
          if (!segPop.text.trim()) {
            setSegPop(null);
            focusGrid();
            return;
          }
          const tx = buildAuxSegmentTx(content, segPop.voiceLine, segPop.col, segPop.text.trim(), ast);
          setSegPop(null);
          await commitTransaction(tx);
          focusGrid();
        };
        return (
        <div
          className="lyric-pill"
          style={{ left, top, ...(isPhone ? { right: 8 } : {}) }}
          onMouseDown={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <span className="lyric-pill-tag">机动段</span>
          <input
            autoFocus
            inputMode="text"
            value={segPop.text}
            placeholder="|@[3-6-] 或 |>5|"
            onChange={(e) => setSegPop({ ...segPop, text: e.target.value })}
            onKeyDown={async (e) => {
              e.stopPropagation();
              if (e.key === 'Escape') {
                setSegPop(null);
                focusGrid();
              } else if (e.key === 'Enter') {
                e.preventDefault();
                await submitSeg();
              }
            }}
          />
          <button type="button" className="btn btn-sm btn-primary" style={{ height: 26, padding: '0 8px' }} onClick={() => void submitSeg()}>
            ✓
          </button>
          <button type="button" className="btn btn-sm btn-ghost-border" style={{ height: 26, padding: '0 6px' }} onClick={() => { setSegPop(null); focusGrid(); }}>
            ✕
          </button>
        </div>
        );
      })()}

      {/* Mid-Score Meter Change Mini Popover (|7/8, |3/4, |4/4, etc.) */}
      {meterPop && ast && (() => {
        const vv = getVisualViewportBounds();
        const left = isPhone ? 8 : Math.max(12, Math.min(vv.width - 260, meterPop.x));
        const top = isPhone ? Math.max(vv.offsetTop + 52, vv.offsetTop + vv.height - 64) : Math.max(vv.offsetTop + 54, Math.min(vv.offsetTop + vv.height - 64, meterPop.y));
        const submitMeter = async () => {
          const raw = meterPop.text.trim();
          const norm = raw.startsWith('|') ? raw : `|${raw}`;
          const mMatch = /^\|([1-9]|[1-5]\d|6[0-4])\/(1|2|4|8|16|32)$/.exec(norm);
          if (!mMatch) {
            showToast('拍号格式应为 |分子/分母（分母支持 1/2/4/8/16/32，如 |7/8）', 'warn');
            return;
          }
          const mNum = Number(mMatch[1]);
          const mDen = Number(mMatch[2]);
          if ((16 * mNum) % mDen !== 0) {
            showToast(`拍号 ${mNum}/${mDen} 每小节为 ${(16 * mNum) / mDen} 列，无法对齐 1/16 整数列网格（如 |6/32 合法，|5/32 非法）`, 'warn');
            return;
          }
          const hw = ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(docLines);
          const tok = norm;
          setMeterPop(null);
          await commitTransaction({
            label: `在 C${meterPop.col} 插入拍号 ${tok}`,
            ops: [{ kind: 'splice_music', line: meterPop.headLine, start: meterPop.col, deleteCount: tok.length, insert: tok, headWidth: hw }],
            prevCaret: caret,
            nextCaret: caret,
          });
          showToast(`已在组头 L${meterPop.headLine}:C${meterPop.col} 写入 ${tok}`, 'success');
          focusGrid();
        };
        return (
        <div
          className="lyric-pill"
          style={{ left, top, ...(isPhone ? { right: 8 } : {}) }}
          onMouseDown={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <span className="lyric-pill-tag">改拍号</span>
          <input
            autoFocus
            inputMode="text"
            value={meterPop.text}
            placeholder="|7/8"
            onChange={(e) => setMeterPop({ ...meterPop, text: e.target.value })}
            onKeyDown={async (e) => {
              e.stopPropagation();
              if (e.key === 'Escape') {
                setMeterPop(null);
                focusGrid();
              } else if (e.key === 'Enter') {
                e.preventDefault();
                await submitMeter();
              }
            }}
          />
          <button type="button" className="btn btn-sm btn-primary" style={{ height: 26, padding: '0 8px' }} onClick={() => void submitMeter()}>
            ✓
          </button>
          <button type="button" className="btn btn-sm btn-ghost-border" style={{ height: 26, padding: '0 6px' }} onClick={() => { setMeterPop(null); focusGrid(); }}>
            ✕
          </button>
        </div>
        );
      })()}

      {/* Clickable Key Signature Picker (all 12 major + 12 minor + custom |=Ab / |=-A) */}
      {keyPop && ast && (() => {
        const vv = getVisualViewportBounds();
        const left = isPhone ? 8 : Math.max(12, Math.min(vv.width - 370, keyPop.x));
        const top = isPhone ? Math.max(vv.offsetTop + 56, vv.offsetTop + 72) : Math.max(vv.offsetTop + 54, Math.min(vv.offsetTop + vv.height - 280, keyPop.y));
        const applyKeyDirective = async (rawTok: string) => {
          const clean = rawTok.trim();
          if (!clean) return;
          const tok = clean.startsWith('|=') ? clean : clean.startsWith('=') ? `|${clean}` : `|=${clean.replace(/^\|/, '')}`;
          const hw = ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(docLines);
          setKeyPop(null);
          await commitTransaction({
            label: `在 C${keyPop.col} 插入调号 ${tok}`,
            ops: [{ kind: 'splice_music', line: keyPop.headLine, start: keyPop.col, deleteCount: tok.length, insert: tok, headWidth: hw }],
            prevCaret: caret,
            nextCaret: caret,
          });
          showToast(`已在组头 L${keyPop.headLine}:C${keyPop.col} 写入调号 ${tok}`, 'success');
          focusGrid();
        };
        return (
          <div
            className="floating-pop"
            data-tymp-overlay="1"
            style={{
              position: 'fixed',
              left,
              top,
              width: isPhone ? 'calc(100vw - 16px)' : 356,
              padding: 10,
              borderRadius: 10,
              background: 'var(--bg-panel)',
              border: '1px solid var(--border-strong)',
              boxShadow: '0 10px 28px rgba(0,0,0,0.35)',
              zIndex: 600,
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
            onMouseDown={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, fontWeight: 700 }}>
              <span>调号选择器（插入到 L{keyPop.headLine}:C{keyPop.col}）</span>
              <button type="button" className="btn btn-icon btn-sm" onClick={() => { setKeyPop(null); focusGrid(); }}>✕</button>
            </div>
            <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
              大调 Major（降 A 调支持 <code>|=bA</code> / <code>|=Ab</code> / <code>|=-A</code> / <code>|=♭A</code>）
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              {ALL_MAJOR_KEYS.map((k) => (
                <button
                  key={k.value}
                  type="button"
                  className="btn btn-sm btn-ghost-border"
                  style={{ padding: '2px 6px', fontSize: 11, fontFamily: 'var(--font-mono)' }}
                  title={`${k.label} · ${k.directive} (${k.hint})`}
                  onClick={() => void applyKeyDirective(k.directive)}
                >
                  {k.value}
                </button>
              ))}
            </div>
            <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>小调 Minor</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              {ALL_MINOR_KEYS.map((k) => (
                <button
                  key={k.value}
                  type="button"
                  className="btn btn-sm btn-ghost-border"
                  style={{ padding: '2px 6px', fontSize: 11, fontFamily: 'var(--font-mono)' }}
                  title={`${k.label} · ${k.directive}`}
                  onClick={() => void applyKeyDirective(k.directive)}
                >
                  {k.value}
                </button>
              ))}
            </div>
            <div style={{ display: 'flex', gap: 4 }}>
              <input
                value={keyPop.custom}
                placeholder="如 |=bA 或 |=Ab 或 |=Fm~"
                style={{ flex: 1, fontSize: 11.5, fontFamily: 'var(--font-mono)' }}
                onChange={(e) => setKeyPop({ ...keyPop, custom: e.target.value })}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Escape') { setKeyPop(null); focusGrid(); }
                  else if (e.key === 'Enter') { e.preventDefault(); void applyKeyDirective(keyPop.custom); }
                }}
              />
              <button type="button" className="btn btn-sm btn-primary" onClick={() => void applyKeyDirective(keyPop.custom)}>
                应用
              </button>
            </div>
          </div>
        );
      })()}

      {/* Custom Free-Text & Directive Editor Bar (summons Android/iOS soft keyboard on aux/header/chord/any row) */}
      {textEditPop && ast && (() => {
        const vv = getVisualViewportBounds();
        const barW = isPhone ? Math.max(240, vv.width - 16) : Math.min(460, Math.max(300, vv.width - 24));
        const left = isPhone ? 8 : Math.max(12, Math.min(vv.width - barW - 12, textEditPop.x));
        const top = isPhone
          ? Math.max(vv.offsetTop + 48, vv.offsetTop + vv.height - 96)
          : Math.max(vv.offsetTop + 52, Math.min(vv.offsetTop + vv.height - 104, textEditPop.y));
        const quickChips = ['|vb', '|vbr', '|vs1-2', '|vs2-1', '|vs2-3', '|vs3-2', '|vs6-4', '|rit.', '|accel.', '|ve', '|vr', '|s7', '|mf', '|6/8', '|4/4', '|=C', '|@[]'];
        return (
          <div
            data-tymp-overlay="1"
            data-testid="custom-text-edit-bar"
            className="floating-pop"
            style={{
              position: 'fixed',
              left,
              top,
              width: barW,
              zIndex: 80,
              padding: '8px 10px',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
            onMouseDown={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span className="lyric-pill-tag" style={{ flexShrink: 0 }}>{textEditPop.title}</span>
              <input
                ref={textEditInputRef}
                data-testid="custom-text-edit-input"
                type="text"
                inputMode="text"
                autoFocus
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                value={textEditPop.text}
                placeholder="输入 |vb120 / |vbr100 / |vs6-4 / |mf / 任意文本…"
                onChange={(e) => setTextEditPop((prev) => (prev ? { ...prev, text: e.target.value } : null))}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setTextEditPop(null);
                    focusGrid();
                  } else if (e.key === 'Enter') {
                    e.preventDefault();
                    void commitTextEditPop();
                  }
                }}
                style={{
                  flex: 1,
                  minWidth: 100,
                  height: 32,
                  padding: '0 8px',
                  borderRadius: 6,
                  border: '1px solid var(--accent-border)',
                  background: 'var(--bg-input)',
                  color: 'var(--text-primary)',
                  fontFamily: 'var(--font-mono)',
                  fontSize: 13,
                  outline: 'none',
                }}
              />
              <button
                type="button"
                className="btn btn-sm btn-primary"
                data-testid="custom-text-edit-confirm"
                style={{ height: 32, padding: '0 10px', flexShrink: 0 }}
                onClick={() => void commitTextEditPop()}
              >
                ✓
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost-border"
                data-testid="custom-text-edit-cancel"
                style={{ height: 32, padding: '0 8px', flexShrink: 0 }}
                onClick={() => {
                  setTextEditPop(null);
                  focusGrid();
                }}
              >
                ✕
              </button>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, overflowX: 'auto', paddingBottom: 1 }}>
              {quickChips.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  className="mk-tray-chip"
                  style={{ minHeight: 26, padding: '0 7px', fontSize: 11 }}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setTextEditPop((prev) => {
                      if (!prev) return null;
                      const next = prev.text ? `${prev.text}${chip}` : chip;
                      return { ...prev, text: next };
                    });
                    window.requestAnimationFrame(() => textEditInputRef.current?.focus());
                  }}
                >
                  {chip}
                </button>
              ))}
            </div>
          </div>
        );
      })()}

      {/* Phone Gutter Quick Track Info / Mute / Solo Popover */}
      {gutterPop && (() => {
        const v = gutterPop.voice;
        const ch = meta.mixer?.[String(v.index)] ?? { volume: 0.85, pan: 0, mute: false, solo: false };
        const fullLabel = v.isMelody
          ? '主唱 Melody'
          : v.isHarmony
          ? `和声 ${v.id || 'H'}`
          : [v.nameZh, v.nameEn, v.id].filter(Boolean).join(' · ') || `Voice ${v.index + 1}`;
        return (
          <div
            data-tymp-overlay="1"
            className="floating-pop"
            style={{
              left: 8,
              top: Math.max(8, Math.min(window.innerHeight - 130, gutterPop.y - 20)),
              padding: '10px 12px',
              minWidth: 210,
              maxWidth: 'calc(100vw - 16px)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
            onMouseDown={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div style={{ fontWeight: 700, fontSize: 12.5 }}>{fullLabel}</div>
            <div style={{ fontSize: 10.5, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
              L{v.line} · 基准 &gt;{v.octaveBase} · GM {v.program || 1}
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className={`btn btn-sm ${ch.mute ? 'btn-danger' : 'btn-ghost-border'}`}
                onClick={() => updateMixerChannel(v.index, { mute: !ch.mute })}
              >
                {ch.mute ? '已静音 M' : '静音 M'}
              </button>
              <button
                type="button"
                className={`btn btn-sm ${ch.solo ? 'btn-active' : 'btn-ghost-border'}`}
                onClick={() => updateMixerChannel(v.index, { solo: !ch.solo })}
              >
                {ch.solo ? '独奏中 S' : '独奏 S'}
              </button>
              <button type="button" className="btn btn-sm" onClick={() => setGutterPop(null)}>
                关闭
              </button>
            </div>
            {ast && (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost-border"
                  onClick={async () => {
                    const tx = buildAddAboveAuxRowTx(content, v.line, ast, 1, caret.col, false);
                    setGutterPop(null);
                    if (tx) {
                      await commitTransaction(tx);
                      showToast('已添加上方附加行（同步更新 @lN）', 'success');
                    }
                  }}
                >
                  + 上附加行
                </button>
                {canVoiceHaveBareBelowAux(ast, v) &&
                  !v.auxBelowLines.some((ln) => isBareBelowAuxLine(ast, v, ln)) && (
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost-border"
                      onClick={async () => {
                        const tx = buildEnsureBelowAuxRowTx(content, v.line, ast, caret.col, false);
                        setGutterPop(null);
                        if (tx) {
                          await commitTransaction(tx);
                          showToast('已添加下方附加行（同步更新 @lN）', 'success');
                        }
                      }}
                    >
                      + 下附加行
                    </button>
                  )}
              </div>
            )}
          </div>
        );
      })()}

      {/* Floating Touch Selection Action Bar */}
      {isTouchUi && selections.length > 0 && !inlineLyric && (
        <div
          data-tymp-overlay="1"
          className="touch-sel-bar"
          onMouseDown={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <span className="badge badge-accent">{selectionStats(selections).cols}列</span>
          <button type="button" className="touch-sel-btn" onClick={() => void handleKeyDownRef.current({ key: 'ArrowUp', code: 'ArrowUp', altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, nativeEvent: { isComposing: false }, preventDefault() {}, stopPropagation() {} } as unknown as React.KeyboardEvent)}>升八</button>
          <button type="button" className="touch-sel-btn" onClick={() => void handleKeyDownRef.current({ key: 'ArrowDown', code: 'ArrowDown', altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, nativeEvent: { isComposing: false }, preventDefault() {}, stopPropagation() {} } as unknown as React.KeyboardEvent)}>降八</button>
          <button type="button" className="touch-sel-btn" onClick={() => void handleKeyDownRef.current({ key: 'c', code: 'KeyC', altKey: false, ctrlKey: true, metaKey: false, shiftKey: false, nativeEvent: { isComposing: false }, preventDefault() {}, stopPropagation() {} } as unknown as React.KeyboardEvent)}>复制</button>
          <button type="button" className="touch-sel-btn" onClick={() => void handleKeyDownRef.current({ key: 'x', code: 'KeyX', altKey: false, ctrlKey: true, metaKey: false, shiftKey: false, nativeEvent: { isComposing: false }, preventDefault() {}, stopPropagation() {} } as unknown as React.KeyboardEvent)}>剪切</button>
          <button type="button" className="touch-sel-btn" onClick={() => void handleKeyDownRef.current({ key: 'Delete', code: 'Delete', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, nativeEvent: { isComposing: false }, preventDefault() {}, stopPropagation() {} } as unknown as React.KeyboardEvent)}>清空</button>
          <button
            type="button"
            className="touch-sel-btn"
            onClick={() => {
              const bounds = selectionBoundingCols(selections);
              if (!bounds) return;
              setLoopRange([bounds[0], bounds[1]]);
              if (!loopEnabled) useStudioStore.getState().toggleLoop();
              showToast(`已设循环 C${bounds[0]}–C${bounds[1]}`, 'info');
            }}
          >
            循环
          </button>
          <button
            type="button"
            className="touch-sel-btn"
            onClick={() => useStudioStore.getState().setRightTab('ai')}
          >
            AI
          </button>
          <button
            type="button"
            className="touch-sel-btn"
            onClick={() => {
              clearSelections();
              onChangeTouchSelectMode?.('normal');
            }}
          >
            ✕
          </button>
        </div>
      )}

      {/* Right-click / Long-Press Context Menu (Bottom Sheet on Touch/Phone!) w/ AI Quick Arranging */}
      {ctxMenu && (
        <>
        {isTouchUi && (
          <div
            data-tymp-overlay="1"
            className="mobile-sheet-backdrop"
            onClick={() => setCtxMenu(null)}
            onPointerDown={(e) => e.stopPropagation()}
          />
        )}
        <div
          data-tymp-overlay="1"
          className={`floating-pop ${isTouchUi ? 'mobile-ctx-sheet' : ''}`}
          style={
            isTouchUi
              ? undefined
              : {
                  left: Math.max(8, Math.min(window.innerWidth - 212, ctxMenu.x)),
                  top: Math.max(8, Math.min(window.innerHeight - 248, ctxMenu.y)),
                  width: 204,
                  maxWidth: 'calc(100vw - 16px)',
                  maxHeight: 'calc(100dvh - 16px)',
                  overflowY: 'auto',
                  padding: '4px 0',
                }
          }
          onMouseDown={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {isTouchUi && <div className="sheet-grabber" />}
          {ctxMenu.voice && !ctxMenu.voice.isAccomp && (
            <div
              className="ac-item"
              onClick={() => {
                const note = ctxMenu.voice!.notes.find((n) => n.lyricSlot >= 0 && noteSourceCol(n) === ctxMenu.col)
                  ?? ctxMenu.voice!.notes.find((n) => n.lyricSlot >= 0 && noteSourceCol(n) >= ctxMenu.col);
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
              const targetLine = ctxMenu.line;
              const targetCol = ctxMenu.col;
              setCtxMenu(null);
              openTextEditAt({ targetLine, targetCol });
            }}
          >
            <span>⌨ 唤起键盘自定义编辑</span>
            <span className="ac-detail">文本/指令</span>
          </div>
          <div
            className="ac-item"
            onClick={() => {
              const targetLine = ctxMenu.line;
              const targetCol = ctxMenu.col;
              setCtxMenu(null);
              openTextEditAt({ targetLine, targetCol, initial: '|vb', preferAux: true, title: '插入变速 (|vb / |vbr / |vs)' });
            }}
          >
            <span>⏱ 在此列插入变速</span>
            <span className="ac-detail">|vb / |vbr / |vs</span>
          </div>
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
          {ctxMenu.voice && ast && (
            <>
              <div
                className="ac-item"
                onClick={async () => {
                  const targetV = ctxMenu.voice!;
                  const col = ctxMenu.col;
                  setCtxMenu(null);
                  const tx = buildAddAboveAuxRowTx(content, targetV.line, ast, 1, col, false);
                  if (tx) {
                    await commitTransaction(tx);
                    showToast('已添加上方附加行（同步更新 @lN）', 'success');
                  }
                }}
              >
                <span>添加上方附加行</span>
                <span className="ac-detail">+aux↑</span>
              </div>
              {canVoiceHaveBareBelowAux(ast, ctxMenu.voice) &&
                !ctxMenu.voice.auxBelowLines.some((ln) => isBareBelowAuxLine(ast, ctxMenu.voice!, ln)) && (
                  <div
                    className="ac-item"
                    onClick={async () => {
                      const targetV = ctxMenu.voice!;
                      const col = ctxMenu.col;
                      setCtxMenu(null);
                      const tx = buildEnsureBelowAuxRowTx(content, targetV.line, ast, col, false);
                      if (tx) {
                        await commitTransaction(tx);
                        showToast('已添加下方附加行（同步更新 @lN）', 'success');
                      }
                    }}
                  >
                    <span>添加下方附加行</span>
                    <span className="ac-detail">+aux↓</span>
                  </div>
                )}
            </>
          )}
          <div
            className="ac-item"
            onClick={() => {
              const rowInfo = ast?.rows.find((r) => r.line === ctxMenu.line);
              const gIdx = ctxMenu.voice?.groupIdx ?? rowInfo?.groupIdx ?? ast?.groups[0]?.index ?? 0;
              const grp = ast?.groups.find((g) => g.index === gIdx);
              const headLine = grp?.headLine ?? ctxMenu.line;
              const x = ctxMenu.x;
              const y = ctxMenu.y;
              const col = ctxMenu.col;
              setCtxMenu(null);
              setMeterPop({ headLine, col, x, y, text: '|7/8' });
            }}
          >
            <span>在此列插入中途改拍号</span>
            <span className="ac-detail">|7/8</span>
          </div>
          <div
            className="ac-item"
            onClick={() => {
              const rowInfo = ast?.rows.find((r) => r.line === ctxMenu.line);
              const gIdx = ctxMenu.voice?.groupIdx ?? rowInfo?.groupIdx ?? ast?.groups[0]?.index ?? 0;
              const grp = ast?.groups.find((g) => g.index === gIdx);
              const headLine = grp?.headLine ?? ctxMenu.line;
              const x = ctxMenu.x;
              const y = ctxMenu.y;
              const col = ctxMenu.col;
              setCtxMenu(null);
              setKeyPop({ headLine, col, x, y, custom: '|=bA' });
            }}
          >
            <span>在此列插入中途转调 (Key)</span>
            <span className="ac-detail">|=bA</span>
          </div>
          <div
            className="ac-item"
            onClick={() => {
              const bounds = selectionBoundingCols(selections);
              const lo = bounds ? bounds[0] : ctxMenu.col;
              const hi = bounds ? bounds[1] : ctxMenu.col + 16;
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
          {isPhone && (
            <div className="ac-item" style={{ justifyContent: 'center', color: 'var(--text-muted)' }} onClick={() => setCtxMenu(null)}>
              取消
            </div>
          )}
        </div>
        </>
      )}
    </div>
  );
};
