import { describe, expect, it } from 'vitest';
import {
  buildBlockSelection,
  isColSelected,
  normalizeSelections,
  selectionBoundingCols,
  selectionEqual,
  selectionStats,
  selectionSummary,
  toggleSelectionRange,
} from '../selectionModel';

describe('selectionModel (Ctrl multi-select / Shift block / Ctrl+A)', () => {
  it('normalizes inverted, overlapping, and adjacent intervals per line', () => {
    const res = normalizeSelections([
      { line: 7, colStart: 10, colEnd: 6 },
      { line: 7, colStart: 10, colEnd: 12 },
      { line: 7, colStart: 2, colEnd: 4 },
      { line: 5, colStart: 0, colEnd: 3 },
      { line: 7, colStart: 5, colEnd: 5 }, // empty dropped
    ]);
    expect(res).toEqual([
      { line: 5, colStart: 0, colEnd: 3 },
      { line: 7, colStart: 2, colEnd: 4 },
      { line: 7, colStart: 6, colEnd: 12 },
    ]);
  });

  it('Ctrl-click toggles disjoint cells and splits enclosing contiguous spans cleanly', () => {
    let s = toggleSelectionRange([], { line: 7, colStart: 2, colEnd: 6 });
    expect(s).toEqual([{ line: 7, colStart: 2, colEnd: 6 }]);
    // Deselect col 3 in the middle -> splits into [2,3) and [4,6)
    s = toggleSelectionRange(s, { line: 7, colStart: 3, colEnd: 4 });
    expect(s).toEqual([
      { line: 7, colStart: 2, colEnd: 3 },
      { line: 7, colStart: 4, colEnd: 6 },
    ]);
    // Re-add col 3 -> merges back into [2,6)
    s = toggleSelectionRange(s, { line: 7, colStart: 3, colEnd: 4 });
    expect(s).toEqual([{ line: 7, colStart: 2, colEnd: 6 }]);
    expect(isColSelected(s, 7, 5)).toBe(true);
    expect(isColSelected(s, 7, 6)).toBe(false);
  });

  it('Shift-click builds multi-line rectangular block selections along navLines order', () => {
    const nav = [4, 5, 6, 7, 10, 13];
    const blk = buildBlockSelection({ line: 10, col: 8 }, { line: 6, col: 4 }, nav, true);
    expect(blk).toEqual([
      { line: 6, colStart: 4, colEnd: 9 },
      { line: 7, colStart: 4, colEnd: 9 },
      { line: 10, colStart: 4, colEnd: 9 },
    ]);
    expect(selectionBoundingCols(blk)).toEqual([4, 9]);
    expect(selectionStats(blk)).toEqual({ spans: 3, lines: 3, cols: 15 });
    expect(selectionSummary(blk)).toContain('3 行');
    expect(selectionEqual(blk, [...blk].reverse())).toBe(true);
  });
});
