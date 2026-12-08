import type { AstResponse, AstTimeSeg } from '../api/types';

export interface BeatMetrics {
  segStart: number;
  nextSegStart: number | null;
  beats: number;
  beatType: number;
  accu: number;
  beatCols: number;
  halfBeatCols: number;
  groupBeats: number;
  beatGroupCols: number;
  measureCols: number;
}

export type ShiftTabPreset = 'beat-group' | 'half-beat' | 'back-tab';

/** Returns sorted TimeSegs belonging to `workIdx` (falling back to all segs if empty). */
export function getWorkTimeSegs(ast: AstResponse | null, workIdx: number): AstTimeSeg[] {
  if (!ast || !ast.timeSegs?.length) return [];
  const ws = ast.timeSegs.filter((s) => s.work === workIdx);
  const src = ws.length ? ws : ast.timeSegs;
  return [...src].sort((a, b) => (a.startCol !== b.startCol ? a.startCol - b.startCol : a.measureBase - b.measureBase));
}

export function getActiveTimeSeg(ast: AstResponse | null, workIdx: number, col: number): AstTimeSeg | null {
  const segs = getWorkTimeSegs(ast, workIdx);
  if (!segs.length) return null;
  let chosen = segs[0];
  for (const s of segs) {
    if (s.startCol <= col) chosen = s;
    else break;
  }
  return chosen;
}

/**
 * Computes exact column step metrics for `col`.
 *
 * NOTE: In C core (`tympUtils.c:479`), 1 column is always a 1/16 note (`mcols = 16 * beats / beatType`),
 * and `accu` is ALREADY columns-per-beat (`16 / beatType`: 4 for x/4, 2 for x/8, 8 for x/2).
 * Prefer `mcols / beats` when exact so both real C-core ASTs (`accu=2` for 6/8, 7/8, 9/8, 12/8, 3/8)
 * and custom-scaled fixtures compute 1 beat accurately without double-dividing by `beatType`.
 */
export function getBeatMetrics(ast: AstResponse | null, workIdx: number, col: number): BeatMetrics {
  const segs = getWorkTimeSegs(ast, workIdx);
  let idx = 0;
  for (let i = 0; i < segs.length; i++) {
    if (segs[i].startCol <= col) idx = i;
    else break;
  }
  const seg = segs[idx] ?? null;
  const nextSeg = idx + 1 < segs.length ? segs[idx + 1] : null;

  const beats = seg && seg.beats > 0 ? seg.beats : 4;
  const beatType = seg && seg.beatType > 0 ? seg.beatType : 4;
  const segStart = seg ? seg.startCol : 0;
  const nextSegStart = nextSeg && nextSeg.startCol > segStart ? nextSeg.startCol : null;

  let beatCols: number;
  if (seg && seg.mcols > 0 && seg.mcols % beats === 0) {
    beatCols = Math.max(1, seg.mcols / beats);
  } else {
    beatCols = Math.max(1, Math.round(16 / beatType));
  }
  const accu = beatCols;
  const halfBeatCols = Math.max(1, Math.floor(beatCols / 2));
  const measureCols = seg && seg.mcols > 0 ? seg.mcols : beats * beatCols;

  // Shift+Tab default grouping rule:
  // - 3n meters (3/4, 3/8, 6/8, 9/8, 12/8, 6/4, ...): 3 beats
  // - Duple / quadruple / irregular meters (2/4, 4/4, 2/2, 5/4, 5/8, 7/8, ...): 2 beats
  const groupBeats = beats >= 3 && beats % 3 === 0 ? 3 : 2;
  const beatGroupCols = Math.max(1, groupBeats * beatCols);

  return {
    segStart,
    nextSegStart,
    beats,
    beatType,
    accu,
    beatCols,
    halfBeatCols,
    groupBeats,
    beatGroupCols,
    measureCols,
  };
}

export function nextStepCol(col: number, origin: number, step: number): number {
  const rel = col - origin;
  if (rel < 0) return origin;
  return origin + (Math.floor(rel / step) + 1) * step;
}

export function prevStepCol(col: number, origin: number, step: number): number {
  if (col <= 0) return 0;
  const rel = col - origin;
  if (rel <= 0) return Math.max(0, col - step);
  const rem = rel % step;
  return Math.max(0, rem === 0 ? col - step : col - rem);
}

function clampToBoundary(col: number, candidate: number, boundary: number | null): number {
  if (boundary !== null && boundary > col && candidate > boundary) {
    return boundary;
  }
  return candidate;
}

/** Tab = 1 beat (4/4 -> quarter = 4 cols; 3/8, 6/8, 7/8, 9/8, 12/8 -> eighth = 2 cols; 2/2 -> half = 8 cols). */
export function nextBeatCol(ast: AstResponse | null, workIdx: number, col: number): number {
  const m = getBeatMetrics(ast, workIdx, col);
  const cand = nextStepCol(col, m.segStart, m.beatCols);
  return clampToBoundary(col, cand, m.nextSegStart);
}

export function prevBeatCol(ast: AstResponse | null, workIdx: number, col: number): number {
  if (col <= 0) return 0;
  const m = getBeatMetrics(ast, workIdx, col - 1);
  return prevStepCol(col, m.segStart, m.beatCols);
}

/**
 * Shift+Tab default (`beat-group`):
 * - 3n meters (`beats % 3 === 0`): 3 beats (e.g. 6/8 -> 6 cols, 3/4 -> 12 cols)
 * - Duple / quadruple / irregular meters: 2 beats (e.g. 4/4 -> 8 cols, 7/8 -> 4 cols)
 * In irregular meters (e.g. 7/8 = 14 cols, 5/8 = 10 cols) or before a meter change,
 * clamps cleanly to the next barline / segment start so the caret never drifts off the next downbeat.
 */
export function nextBeatGroupCol(ast: AstResponse | null, workIdx: number, col: number): number {
  const m = getBeatMetrics(ast, workIdx, col);
  const rel = col - m.segStart;
  if (rel < 0) return m.segStart;
  const barStart = m.segStart + Math.floor(rel / m.measureCols) * m.measureCols;
  const barEnd = barStart + m.measureCols;
  const inBar = col - barStart;
  const cand = barStart + (Math.floor(inBar / m.beatGroupCols) + 1) * m.beatGroupCols;
  const clampedBar = Math.min(cand, barEnd);
  return clampToBoundary(col, clampedBar, m.nextSegStart);
}

export function nextHalfBeatCol(ast: AstResponse | null, workIdx: number, col: number): number {
  const m = getBeatMetrics(ast, workIdx, col);
  const cand = nextStepCol(col, m.segStart, m.halfBeatCols);
  return clampToBoundary(col, cand, m.nextSegStart);
}

export function prevHalfBeatCol(ast: AstResponse | null, workIdx: number, col: number): number {
  if (col <= 0) return 0;
  const m = getBeatMetrics(ast, workIdx, col - 1);
  return prevStepCol(col, m.segStart, m.halfBeatCols);
}

export function nextMeasureCol(ast: AstResponse | null, workIdx: number, col: number): number {
  const m = getBeatMetrics(ast, workIdx, col);
  const cand = nextStepCol(col, m.segStart, m.measureCols);
  return clampToBoundary(col, cand, m.nextSegStart);
}

export function prevMeasureCol(ast: AstResponse | null, workIdx: number, col: number): number {
  if (col <= 0) return 0;
  const m = getBeatMetrics(ast, workIdx, col - 1);
  return prevStepCol(col, m.segStart, m.measureCols);
}

/**
 * If all characters between the previous beat boundary and `col` are whitespace,
 * returns the previous beat boundary (smart IDE un-indent); otherwise `col - 1`.
 */
export function smartBackspaceTarget(
  music: string,
  ast: AstResponse | null,
  workIdx: number,
  col: number
): number {
  if (col <= 0) return 0;
  const prevB = prevBeatCol(ast, workIdx, col);
  if (prevB < col - 1) {
    let allBlank = true;
    for (let i = prevB; i < col; i++) {
      const ch = i < music.length ? music[i] : ' ';
      if (ch !== ' ' && ch !== '\t') {
        allBlank = false;
        break;
      }
    }
    if (allBlank) return prevB;
  }
  return col - 1;
}

export function colToMeasureBeat(
  ast: AstResponse | null,
  workIdx: number,
  col: number
): { measure: number; beat: number; sub: number } {
  const seg = getActiveTimeSeg(ast, workIdx, col);
  const m = getBeatMetrics(ast, workIdx, col);
  const rel = Math.max(0, col - m.segStart);
  const measure = (seg ? seg.measureBase : 0) + Math.floor(rel / m.measureCols) + 1;
  const inM = rel % m.measureCols;
  const beat = Math.floor(inM / m.beatCols) + 1;
  const sub = (inM % m.beatCols) + 1;
  return { measure, beat, sub };
}
