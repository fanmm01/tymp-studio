import type { AstVoice } from '../api/types';
import { computeVoiceNoteSpans } from '../audio/AudioEngine';
import { inspectInlineLyricDraft } from './lyricTokenizer';

export interface LyricScrollAnchor {
  slot: number;
  canvasDocX: number;
  textCenterX: number;
}

/**
 * Builds monotonically ordered anchor pairs mapping a voice's note positions on the canvas
 * (`canvasDocX`, measured from left edge of the music area in px) to character center positions
 * (`textCenterX`, measured in px inside the inline lyric `<input>`).
 */
export function buildLyricScrollAnchors(params: {
  voice: AstVoice;
  colWidth: number;
  draft: string;
  segmentStartSlot: number;
  measureText: (s: string) => number;
}): LyricScrollAnchor[] {
  const { voice, colWidth, draft, segmentStartSlot, measureText } = params;
  const spans = computeVoiceNoteSpans(voice.notes ?? []);
  const noteXBySlot = new Map<number, number>();
  for (const sp of spans) {
    const n = sp.note;
    if (n.lyricSlot >= 0 && !noteXBySlot.has(n.lyricSlot)) {
      const startCol = sp.startTick60 / 15.0;
      noteXBySlot.set(n.lyricSlot, (startCol + 0.5) * colWidth);
    }
  }

  const { tokens } = inspectInlineLyricDraft(draft, 0, segmentStartSlot);
  const anchors: LyricScrollAnchor[] = [];
  for (const tk of tokens) {
    const docX = noteXBySlot.get(tk.slot);
    if (docX === undefined) continue;
    const x0 = measureText(draft.slice(0, tk.startOffset));
    const x1 = measureText(draft.slice(0, tk.endOffset));
    const cx = (x0 + x1) * 0.5;
    const prev = anchors[anchors.length - 1];
    if (prev) {
      if (docX <= prev.canvasDocX + 0.1 || cx <= prev.textCenterX + 0.1) {
        continue;
      }
    }
    anchors.push({ slot: tk.slot, canvasDocX: docX, textCenterX: cx });
  }
  return anchors;
}

/**
 * Piecewise-linear mapping from canvas document X (`canvasScrollX + canvasViewW/2`)
 * to the corresponding pixel position inside the inline lyric text string.
 */
export function mapCanvasXToInputTextX(
  anchors: readonly LyricScrollAnchor[],
  canvasDocX: number,
  fallbackTextW = 0
): number {
  if (anchors.length === 0) {
    return Math.max(0, Math.min(fallbackTextW, canvasDocX * 0.35));
  }
  if (anchors.length === 1) {
    const a = anchors[0];
    return Math.max(0, a.textCenterX + (canvasDocX - a.canvasDocX) * 0.35);
  }
  const first = anchors[0];
  if (canvasDocX <= first.canvasDocX) {
    const second = anchors[1];
    const slope = Math.max(0.05, Math.min(2.5, (second.textCenterX - first.textCenterX) / Math.max(1, second.canvasDocX - first.canvasDocX)));
    return Math.max(0, first.textCenterX + (canvasDocX - first.canvasDocX) * slope);
  }
  const last = anchors[anchors.length - 1];
  if (canvasDocX >= last.canvasDocX) {
    const prev = anchors[anchors.length - 2];
    const slope = Math.max(0.05, Math.min(2.5, (last.textCenterX - prev.textCenterX) / Math.max(1, last.canvasDocX - prev.canvasDocX)));
    return Math.max(0, last.textCenterX + (canvasDocX - last.canvasDocX) * slope);
  }
  // Binary search bracketing anchors
  let lo = 0;
  let hi = anchors.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (anchors[mid].canvasDocX <= canvasDocX) lo = mid;
    else hi = mid;
  }
  const a = anchors[lo];
  const b = anchors[hi];
  const t = (canvasDocX - a.canvasDocX) / Math.max(1e-6, b.canvasDocX - a.canvasDocX);
  return a.textCenterX + (b.textCenterX - a.textCenterX) * t;
}

/**
 * Exact inverse mapping: text X inside the inline lyric string -> canvas document X.
 */
export function mapInputTextXToCanvasX(
  anchors: readonly LyricScrollAnchor[],
  textX: number
): number {
  if (anchors.length === 0) return Math.max(0, textX / 0.35);
  if (anchors.length === 1) {
    const a = anchors[0];
    return Math.max(0, a.canvasDocX + (textX - a.textCenterX) / 0.35);
  }
  const first = anchors[0];
  if (textX <= first.textCenterX) {
    const second = anchors[1];
    const slope = Math.max(0.4, Math.min(20, (second.canvasDocX - first.canvasDocX) / Math.max(1, second.textCenterX - first.textCenterX)));
    return Math.max(0, first.canvasDocX + (textX - first.textCenterX) * slope);
  }
  const last = anchors[anchors.length - 1];
  if (textX >= last.textCenterX) {
    const prev = anchors[anchors.length - 2];
    const slope = Math.max(0.4, Math.min(20, (last.canvasDocX - prev.canvasDocX) / Math.max(1, last.textCenterX - prev.textCenterX)));
    return Math.max(0, last.canvasDocX + (textX - last.textCenterX) * slope);
  }
  let lo = 0;
  let hi = anchors.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (anchors[mid].textCenterX <= textX) lo = mid;
    else hi = mid;
  }
  const a = anchors[lo];
  const b = anchors[hi];
  const t = (textX - a.textCenterX) / Math.max(1e-6, b.textCenterX - a.textCenterX);
  return a.canvasDocX + (b.canvasDocX - a.canvasDocX) * t;
}

/**
 * Computes the exact `input.scrollLeft` so the syllable corresponding to the canvas's horizontal
 * viewport center sits at the horizontal center of the inline lyric input.
 * Assumes `paddingLeft = padLeft` (typically `Math.floor(inputClientW / 2)`) on the input element.
 */
export function computeAlignedInputScrollLeft(params: {
  anchors: readonly LyricScrollAnchor[];
  canvasScrollX: number;
  canvasViewW: number;
  inputClientW: number;
  padLeft: number;
  fallbackTextW?: number;
}): number {
  const { anchors, canvasScrollX, canvasViewW, inputClientW, padLeft, fallbackTextW = 0 } = params;
  const centerDocX = canvasScrollX + canvasViewW * 0.5;
  const targetTextX = mapCanvasXToInputTextX(anchors, centerDocX, fallbackTextW);
  return Math.max(0, padLeft + targetTextX - inputClientW * 0.5);
}

/**
 * Inverse: computes the canvas `scrollX` so the canvas note corresponding to the center of the
 * scrolled inline lyric input aligns with the canvas horizontal center.
 */
export function computeAlignedCanvasScrollX(params: {
  anchors: readonly LyricScrollAnchor[];
  inputScrollLeft: number;
  canvasViewW: number;
  inputClientW: number;
  padLeft: number;
}): number {
  const { anchors, inputScrollLeft, canvasViewW, inputClientW, padLeft } = params;
  const centerTextX = inputScrollLeft + inputClientW * 0.5 - padLeft;
  const targetDocX = mapInputTextXToCanvasX(anchors, centerTextX);
  return Math.max(0, targetDocX - canvasViewW * 0.5);
}
