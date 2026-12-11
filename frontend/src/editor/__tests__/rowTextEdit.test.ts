import { describe, expect, it } from 'vitest';
import { applyTransactionText, splitDocLines } from '../documentModel';
import { buildRowTextEditTx, findTokenSpanAtCol } from '../rowTextEdit';

describe('rowTextEdit (v1.4.0 mobile custom keyboard & directive editing)', () => {
  it('isolates individual |... tokens inside contiguous pipe chains and ordinary chords', () => {
    const music = '    |4/4|vs6-4   |vbr100  Cmaj7   ';
    expect(findTokenSpanAtCol(music, 0)).toBeNull();
    expect(findTokenSpanAtCol(music, 4)).toEqual({ start: 4, end: 8, text: '|4/4' });
    expect(findTokenSpanAtCol(music, 7)).toEqual({ start: 4, end: 8, text: '|4/4' });
    expect(findTokenSpanAtCol(music, 8)).toEqual({ start: 8, end: 14, text: '|vs6-4' });
    expect(findTokenSpanAtCol(music, 11)).toEqual({ start: 8, end: 14, text: '|vs6-4' });
    expect(findTokenSpanAtCol(music, 17)).toEqual({ start: 17, end: 24, text: '|vbr100' });
    expect(findTokenSpanAtCol(music, 27)).toEqual({ start: 26, end: 31, text: 'Cmaj7' });
  });

  it('replaces, expands, clears, and inserts directives while keeping later columns aligned', () => {
    const doc = [
      'Demo by Test',
      '{ |4/4 |=C |vb120 }||',
      '                   ||    |vb120     |s7',
      '>4                 ||1   2   3   4   5 ',
      '}||',
    ].join('\n');

    // 1. Shorter replacement pads to preserve |s7 at col 15
    const r1 = buildRowTextEditTx(doc, 3, 4, '|vb96', { replaceSpan: [4, 10], headWidth: 19 });
    const d1 = applyTransactionText(doc, r1.tx.ops);
    const l3_1 = splitDocLines(d1).lines[2];
    expect(l3_1).toBe('                   ||    |vb96      |s7');

    // 2. Longer replacement absorbs adjacent trailing blank space so |s7 stays at col 15!
    const r2 = buildRowTextEditTx(d1, 3, 4, '|vbr108', { replaceSpan: [4, 9], headWidth: 19 });
    const d2 = applyTransactionText(d1, r2.tx.ops);
    const l3_2 = splitDocLines(d2).lines[2];
    expect(l3_2).toBe('                   ||    |vbr108    |s7');

    // 3. Clearing an existing token writes equal-width spaces so |s7 stays at col 15!
    const r3 = buildRowTextEditTx(d2, 3, 4, '   ', { replaceSpan: [4, 11], headWidth: 19 });
    const d3 = applyTransactionText(d2, r3.tx.ops);
    const l3_3 = splitDocLines(d3).lines[2];
    expect(l3_3).toBe('                   ||               |s7');

    // 4. Fresh insertion at blank col 4 overwrites padding spaces so |s7 stays at col 15!
    const r4 = buildRowTextEditTx(d3, 3, 4, '|vs6-4', { replaceSpan: null, headWidth: 19 });
    const d4 = applyTransactionText(d3, r4.tx.ops);
    const l3_4 = splitDocLines(d4).lines[2];
    expect(l3_4).toBe('                   ||    |vs6-4     |s7');
  });
});
