import { describe, expect, it } from 'vitest';
import type { AstResponse } from '../../api/types';
import {
  colToMeasureBeat,
  getBeatMetrics,
  nextBeatCol,
  nextBeatGroupCol,
  nextHalfBeatCol,
  nextMeasureCol,
  prevBeatCol,
  smartBackspaceTarget,
} from '../beatNavigation';

// Uses REAL C core `accu = 16 / beatType` values (accu=4 for x/4, accu=2 for x/8, accu=8 for x/2)!
const multiMeterAst: AstResponse = {
  version: 1,
  parseMs: 1,
  headWidth: 16,
  works: [],
  timeSegs: [
    { work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 120 },
    { work: 0, group: 0, startCol: 32, measureBase: 2, mcols: 12, beats: 3, beatType: 4, accu: 4, fifths: 1, isMinor: false, tempo: 100 },
    { work: 0, group: 0, startCol: 44, measureBase: 3, mcols: 6, beats: 3, beatType: 8, accu: 2, fifths: 1, isMinor: false, tempo: 100 },
    { work: 0, group: 0, startCol: 50, measureBase: 4, mcols: 12, beats: 6, beatType: 8, accu: 2, fifths: 1, isMinor: false, tempo: 100 },
    { work: 0, group: 0, startCol: 62, measureBase: 5, mcols: 18, beats: 9, beatType: 8, accu: 2, fifths: 1, isMinor: false, tempo: 100 },
    { work: 0, group: 0, startCol: 80, measureBase: 6, mcols: 24, beats: 12, beatType: 8, accu: 2, fifths: 1, isMinor: false, tempo: 100 },
    { work: 0, group: 0, startCol: 104, measureBase: 7, mcols: 14, beats: 7, beatType: 8, accu: 2, fifths: 5, isMinor: false, tempo: 66 },
    { work: 0, group: 0, startCol: 118, measureBase: 8, mcols: 16, beats: 2, beatType: 2, accu: 8, fifths: 0, isMinor: false, tempo: 90 },
    { work: 0, group: 0, startCol: 134, measureBase: 9, mcols: 8, beats: 2, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 90 },
    { work: 0, group: 0, startCol: 142, measureBase: 10, mcols: 20, beats: 5, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 90 },
    { work: 0, group: 0, startCol: 162, measureBase: 11, mcols: 24, beats: 6, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 90 },
  ],
  groups: [],
  rows: [],
  voices: [],
  chords: [],
  marks: [],
  directions: [],
  diagnostics: [],
};

describe('beatNavigation (Tab = 1 beat, Shift+Tab = beat-group 2/3 beats)', () => {
  it('Tab moves 1 exact beat without double-dividing C core accu', () => {
    // 4/4 -> quarter = 4 cols
    expect(nextBeatCol(multiMeterAst, 0, 0)).toBe(4);
    expect(nextBeatCol(multiMeterAst, 0, 1)).toBe(4);
    expect(prevBeatCol(multiMeterAst, 0, 8)).toBe(4);
    expect(prevBeatCol(multiMeterAst, 0, 7)).toBe(4);
    expect(nextMeasureCol(multiMeterAst, 0, 3)).toBe(16);

    // 3/8, 6/8, 9/8, 12/8, 7/8 with real C core accu=2 -> eighth = 2 cols!
    expect(getBeatMetrics(multiMeterAst, 0, 44).beatCols).toBe(2);
    expect(nextBeatCol(multiMeterAst, 0, 44)).toBe(46); // 3/8
    expect(nextBeatCol(multiMeterAst, 0, 50)).toBe(52); // 6/8
    expect(nextBeatCol(multiMeterAst, 0, 62)).toBe(64); // 9/8
    expect(nextBeatCol(multiMeterAst, 0, 80)).toBe(82); // 12/8
    expect(nextBeatCol(multiMeterAst, 0, 104)).toBe(106); // 7/8
    expect(nextHalfBeatCol(multiMeterAst, 0, 50)).toBe(51); // 6/8 half-beat = 1/16 = 1 col

    // 2/2 with real C core accu=8 -> half note = 8 cols!
    expect(getBeatMetrics(multiMeterAst, 0, 118).beatCols).toBe(8);
    expect(nextBeatCol(multiMeterAst, 0, 118)).toBe(126);
    expect(nextHalfBeatCol(multiMeterAst, 0, 118)).toBe(122);
  });

  it('Shift+Tab default (beat-group): 3 beats for 3n meters, 2 beats for duple/quadruple/irregular', () => {
    // 4/4 (2 beats = 8 cols)
    expect(nextBeatGroupCol(multiMeterAst, 0, 0)).toBe(8);
    expect(nextBeatGroupCol(multiMeterAst, 0, 8)).toBe(16);
    // 2/4 (2 beats = 8 cols)
    expect(nextBeatGroupCol(multiMeterAst, 0, 134)).toBe(142);
    // 2/2 (2 beats = 16 cols)
    expect(nextBeatGroupCol(multiMeterAst, 0, 118)).toBe(134);
    // 3/4 (3n -> 3 beats = 12 cols)
    expect(nextBeatGroupCol(multiMeterAst, 0, 32)).toBe(44);
    // 6/4 (3n -> 3 beats = 12 cols)
    expect(nextBeatGroupCol(multiMeterAst, 0, 162)).toBe(174);
    expect(nextBeatGroupCol(multiMeterAst, 0, 174)).toBe(186);
    // 3/8 (3n -> 3 beats = 6 cols)
    expect(nextBeatGroupCol(multiMeterAst, 0, 44)).toBe(50);
    // 6/8 (3n -> 3 beats = 6 cols)
    expect(nextBeatGroupCol(multiMeterAst, 0, 50)).toBe(56);
    expect(nextBeatGroupCol(multiMeterAst, 0, 56)).toBe(62);
    // 9/8 (3n -> 3 beats = 6 cols)
    expect(nextBeatGroupCol(multiMeterAst, 0, 62)).toBe(68);
    expect(nextBeatGroupCol(multiMeterAst, 0, 74)).toBe(80);
    // 12/8 (3n -> 3 beats = 6 cols)
    expect(nextBeatGroupCol(multiMeterAst, 0, 80)).toBe(86);
    expect(nextBeatGroupCol(multiMeterAst, 0, 98)).toBe(104);
  });

  it('Shift+Tab clamps cleanly to the barline / next TimeSeg in irregular 7/8 and 5/4', () => {
    // 7/8 starting at col 104 (14 cols -> ends at 118): 104 -> 108 -> 112 -> 116 -> 118 (not 120!)
    expect(colToMeasureBeat(multiMeterAst, 0, 104)).toEqual({ measure: 8, beat: 1, sub: 1 });
    expect(nextBeatGroupCol(multiMeterAst, 0, 104)).toBe(108);
    expect(nextBeatGroupCol(multiMeterAst, 0, 108)).toBe(112);
    expect(nextBeatGroupCol(multiMeterAst, 0, 112)).toBe(116);
    expect(nextBeatGroupCol(multiMeterAst, 0, 116)).toBe(118);
    expect(nextMeasureCol(multiMeterAst, 0, 104)).toBe(118);

    // 5/4 starting at col 142 (20 cols -> ends at 162): 142 -> 150 -> 158 -> 162
    expect(nextBeatGroupCol(multiMeterAst, 0, 142)).toBe(150);
    expect(nextBeatGroupCol(multiMeterAst, 0, 150)).toBe(158);
    expect(nextBeatGroupCol(multiMeterAst, 0, 158)).toBe(162);
  });

  it('smartBackspace un-indents full empty beat gap and handles segment boundaries', () => {
    expect(smartBackspaceTarget('1   ', multiMeterAst, 0, 8)).toBe(4);
    expect(smartBackspaceTarget('1   5 ', multiMeterAst, 0, 6)).toBe(5);
    expect(prevBeatCol(multiMeterAst, 0, 118)).toBe(116); // step back inside preceding 7/8 bar
  });
});
