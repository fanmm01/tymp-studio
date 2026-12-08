import type { AstResponse } from '../api/types';
import type { Caret } from './documentModel';

/** Half-open column selection `[colStart, colEnd)` on a 1-based physical document line. */
export interface SelectionRange {
  line: number;
  colStart: number;
  colEnd: number;
}

/**
 * Normalizes selection ranges: clamps negative columns, swaps inverted ends,
 * drops empty intervals, sorts by `(line, colStart)`, and merges overlapping
 * or immediately adjacent ranges on the same line.
 */
export function normalizeSelections(ranges: readonly SelectionRange[]): SelectionRange[] {
  const cleaned: SelectionRange[] = [];
  for (const r of ranges) {
    if (!Number.isFinite(r.line) || r.line < 1) continue;
    const lo = Math.max(0, Math.floor(Math.min(r.colStart, r.colEnd)));
    const hi = Math.max(0, Math.floor(Math.max(r.colStart, r.colEnd)));
    if (hi <= lo) continue;
    cleaned.push({ line: r.line, colStart: lo, colEnd: hi });
  }
  cleaned.sort((a, b) => (a.line !== b.line ? a.line - b.line : a.colStart - b.colStart || a.colEnd - b.colEnd));
  const merged: SelectionRange[] = [];
  for (const r of cleaned) {
    const prev = merged[merged.length - 1];
    if (prev && prev.line === r.line && r.colStart <= prev.colEnd) {
      if (r.colEnd > prev.colEnd) prev.colEnd = r.colEnd;
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

/** Returns true iff every column in `[target.colStart, target.colEnd)` is covered in `ranges`. */
export function isRangeCovered(ranges: readonly SelectionRange[], target: SelectionRange): boolean {
  const norm = normalizeSelections(ranges);
  const lo = Math.max(0, Math.min(target.colStart, target.colEnd));
  const hi = Math.max(0, Math.max(target.colStart, target.colEnd));
  if (hi <= lo) return false;
  return norm.some((r) => r.line === target.line && r.colStart <= lo && r.colEnd >= hi);
}

/** Subtracts `target` from `ranges`, splitting an enclosing interval if necessary. */
export function subtractSelectionRange(ranges: readonly SelectionRange[], target: SelectionRange): SelectionRange[] {
  const lo = Math.max(0, Math.min(target.colStart, target.colEnd));
  const hi = Math.max(0, Math.max(target.colStart, target.colEnd));
  if (hi <= lo) return normalizeSelections(ranges);
  const out: SelectionRange[] = [];
  for (const r of normalizeSelections(ranges)) {
    if (r.line !== target.line || r.colEnd <= lo || r.colStart >= hi) {
      out.push(r);
      continue;
    }
    if (r.colStart < lo) out.push({ line: r.line, colStart: r.colStart, colEnd: lo });
    if (r.colEnd > hi) out.push({ line: r.line, colStart: hi, colEnd: r.colEnd });
  }
  return out;
}

/**
 * Ctrl-click toggle semantics: if `target` is already completely covered, removes it
 * (splitting an existing contiguous span cleanly); otherwise adds and merges it.
 */
export function toggleSelectionRange(ranges: readonly SelectionRange[], target: SelectionRange): SelectionRange[] {
  if (isRangeCovered(ranges, target)) {
    return subtractSelectionRange(ranges, target);
  }
  return normalizeSelections([...ranges, target]);
}

/**
 * Builds a contiguous rectangular block spanning all navigable lines between `anchor.line`
 * and `target.line` (inclusive, following `navLines` visual order).
 * When `inclusiveEnd` is true (mouse Shift-click / drag), includes both endpoint columns `[lo, hi + 1)`.
 */
export function buildBlockSelection(
  anchor: Caret,
  target: Caret,
  navLines: readonly number[],
  inclusiveEnd = true
): SelectionRange[] {
  const lo = Math.max(0, Math.min(anchor.col, target.col));
  const rawHi = Math.max(0, Math.max(anchor.col, target.col));
  const hi = inclusiveEnd ? rawHi + 1 : rawHi;
  if (hi <= lo) return [];

  const aIdx = navLines.indexOf(anchor.line);
  const tIdx = navLines.indexOf(target.line);
  if (aIdx < 0 || tIdx < 0) {
    const lines = anchor.line === target.line ? [anchor.line] : [anchor.line, target.line];
    return normalizeSelections(lines.map((line) => ({ line, colStart: lo, colEnd: hi })));
  }
  const s = Math.min(aIdx, tIdx);
  const e = Math.max(aIdx, tIdx);
  const out: SelectionRange[] = [];
  for (let i = s; i <= e; i++) {
    out.push({ line: navLines[i], colStart: lo, colEnd: hi });
  }
  return normalizeSelections(out);
}

export function isColSelected(ranges: readonly SelectionRange[], line: number, col: number): boolean {
  for (const r of ranges) {
    if (r.line === line && col >= r.colStart && col < r.colEnd) return true;
  }
  return false;
}

export function selectionEqual(a: readonly SelectionRange[], b: readonly SelectionRange[]): boolean {
  const na = normalizeSelections(a);
  const nb = normalizeSelections(b);
  if (na.length !== nb.length) return false;
  for (let i = 0; i < na.length; i++) {
    if (na[i].line !== nb[i].line || na[i].colStart !== nb[i].colStart || na[i].colEnd !== nb[i].colEnd) {
      return false;
    }
  }
  return true;
}

export function selectionBoundingCols(ranges: readonly SelectionRange[]): [number, number] | null {
  const norm = normalizeSelections(ranges);
  if (!norm.length) return null;
  let lo = Infinity;
  let hi = 0;
  for (const r of norm) {
    if (r.colStart < lo) lo = r.colStart;
    if (r.colEnd > hi) hi = r.colEnd;
  }
  return hi > lo ? [lo, hi] : null;
}

export function selectionStats(ranges: readonly SelectionRange[]): {
  spans: number;
  lines: number;
  cols: number;
} {
  const norm = normalizeSelections(ranges);
  const lineSet = new Set<number>();
  let cols = 0;
  for (const r of norm) {
    lineSet.add(r.line);
    cols += r.colEnd - r.colStart;
  }
  return { spans: norm.length, lines: lineSet.size, cols };
}

/** Compact label for status bar and AI `selectionNote` context. */
export function selectionSummary(ranges: readonly SelectionRange[], ast?: AstResponse | null): string {
  const norm = normalizeSelections(ranges);
  if (!norm.length) return '';
  if (norm.length === 1) {
    const r = norm[0];
    const v = ast?.voices.find((x) => x.line === r.line);
    const vTag = v ? `${v.nameZh || v.nameEn || v.id} ` : '';
    return `${vTag}L${r.line} C${r.colStart}–C${r.colEnd} (${r.colEnd - r.colStart} 列)`;
  }
  const st = selectionStats(norm);
  const bounds = selectionBoundingCols(norm);
  const bStr = bounds ? ` C${bounds[0]}–C${bounds[1]}` : '';
  return st.lines > 1
    ? `已选 ${st.lines} 行 · ${st.spans} 处 · ${st.cols} 列${bStr}`
    : `L${norm[0].line} 已选 ${st.spans} 处 · ${st.cols} 列${bStr}`;
}
