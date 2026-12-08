import type { AstResponse, AstTimeSeg } from '../api/types';

export interface BeatMetrics {
  segStart: number;
  beats: number;
  beatType: number;
  accu: number;
  beatCols: number;
  halfBeatCols: number;
  measureCols: number;
}

export type ShiftTabPreset = 'half-beat' | 'back-tab';

export function getActiveTimeSeg(ast: AstResponse | null, workIdx: number, col: number): AstTimeSeg | null {
  if (!ast || !ast.timeSegs.length) return null;
  let chosen: AstTimeSeg | null = null;
  for (const s of ast.timeSegs) {
    if (s.work !== workIdx) continue;
    if (s.startCol <= col || !chosen) chosen = s;
  }
  return chosen ?? ast.timeSegs[0];
}

export function getBeatMetrics(ast: AstResponse | null, workIdx: number, col: number): BeatMetrics {
  const seg = getActiveTimeSeg(ast, workIdx, col);
  const beats = seg && seg.beats > 0 ? seg.beats : 4;
  const beatType = seg && seg.beatType > 0 ? seg.beatType : 4;
  const accu = seg && seg.accu > 0 ? seg.accu : 4;
  const segStart = seg ? seg.startCol : 0;
  const beatCols = Math.max(1, Math.floor((accu * 4) / beatType));
  const halfBeatCols = Math.max(1, Math.floor(beatCols / 2));
  const measureCols = seg && seg.mcols > 0 ? seg.mcols : beats * beatCols;
  return { segStart, beats, beatType, accu, beatCols, halfBeatCols, measureCols };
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

export function nextBeatCol(ast: AstResponse | null, workIdx: number, col: number): number {
  const m = getBeatMetrics(ast, workIdx, col);
  return nextStepCol(col, m.segStart, m.beatCols);
}

export function prevBeatCol(ast: AstResponse | null, workIdx: number, col: number): number {
  const m = getBeatMetrics(ast, workIdx, col);
  return prevStepCol(col, m.segStart, m.beatCols);
}

export function nextHalfBeatCol(ast: AstResponse | null, workIdx: number, col: number): number {
  const m = getBeatMetrics(ast, workIdx, col);
  return nextStepCol(col, m.segStart, m.halfBeatCols);
}

export function prevHalfBeatCol(ast: AstResponse | null, workIdx: number, col: number): number {
  const m = getBeatMetrics(ast, workIdx, col);
  return prevStepCol(col, m.segStart, m.halfBeatCols);
}

export function nextMeasureCol(ast: AstResponse | null, workIdx: number, col: number): number {
  const m = getBeatMetrics(ast, workIdx, col);
  return nextStepCol(col, m.segStart, m.measureCols);
}

export function prevMeasureCol(ast: AstResponse | null, workIdx: number, col: number): number {
  const m = getBeatMetrics(ast, workIdx, col);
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
