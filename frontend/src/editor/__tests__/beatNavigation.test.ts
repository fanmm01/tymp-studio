import { describe, expect, it } from 'vitest';
import type { AstResponse } from '../../api/types';
import {
  colToMeasureBeat,
  nextBeatCol,
  nextHalfBeatCol,
  nextMeasureCol,
  prevBeatCol,
  smartBackspaceTarget,
} from '../beatNavigation';

const multiMeterAst: AstResponse = {
  version: 1,
  parseMs: 1,
  headWidth: 16,
  works: [],
  timeSegs: [
    { work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 120 },
    { work: 0, group: 0, startCol: 32, measureBase: 2, mcols: 12, beats: 3, beatType: 4, accu: 4, fifths: 1, isMinor: false, tempo: 100 },
    { work: 0, group: 0, startCol: 44, measureBase: 3, mcols: 12, beats: 6, beatType: 8, accu: 4, fifths: 1, isMinor: false, tempo: 100 },
    { work: 0, group: 0, startCol: 56, measureBase: 4, mcols: 16, beats: 2, beatType: 2, accu: 4, fifths: 0, isMinor: false, tempo: 90 },
  ],
  groups: [],
  rows: [],
  voices: [],
  chords: [],
  marks: [],
  directions: [],
  diagnostics: [],
};

describe('beatNavigation (Tab / Shift+Tab / Smart Backspace)', () => {
  it('handles 4/4 whole beat (4 cols) and half beat (2 cols)', () => {
    expect(nextBeatCol(multiMeterAst, 0, 0)).toBe(4);
    expect(nextBeatCol(multiMeterAst, 0, 1)).toBe(4);
    expect(nextHalfBeatCol(multiMeterAst, 0, 0)).toBe(2);
    expect(nextHalfBeatCol(multiMeterAst, 0, 2)).toBe(4);
    expect(prevBeatCol(multiMeterAst, 0, 8)).toBe(4);
    expect(prevBeatCol(multiMeterAst, 0, 7)).toBe(4);
    expect(nextMeasureCol(multiMeterAst, 0, 3)).toBe(16);
  });

  it('switches beat metrics seamlessly in 3/4, 6/8, and 2/2 segments', () => {
    // 3/4 starting at col 32 (beatCols=4, measureCols=12)
    expect(colToMeasureBeat(multiMeterAst, 0, 32)).toEqual({ measure: 3, beat: 1, sub: 1 });
    expect(nextMeasureCol(multiMeterAst, 0, 32)).toBe(44);
    // 6/8 starting at col 44 (beatCols = 4*4/8 = 2, halfBeatCols = 1)
    expect(nextBeatCol(multiMeterAst, 0, 44)).toBe(46);
    expect(nextHalfBeatCol(multiMeterAst, 0, 44)).toBe(45);
    // 2/2 starting at col 56 (beatCols = 4*4/2 = 8, halfBeatCols = 4)
    expect(nextBeatCol(multiMeterAst, 0, 56)).toBe(64);
    expect(nextHalfBeatCol(multiMeterAst, 0, 56)).toBe(60);
  });

  it('smartBackspace un-indents full empty beat gap but deletes single char when non-blank exists', () => {
    expect(smartBackspaceTarget('1   ', multiMeterAst, 0, 8)).toBe(4);
    expect(smartBackspaceTarget('1   5 ', multiMeterAst, 0, 6)).toBe(5);
  });
});
