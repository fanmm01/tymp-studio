import { describe, expect, it } from 'vitest';
import type { AstResponse } from '../../api/types';
import { applyTransactionText } from '../documentModel';
import { buildSpaceTransaction } from '../spaceTransaction';

function makeFixture(): { content: string; ast: AstResponse } {
  const lines = [
    'Space Test by Tester',
    'instruments:Vocal,PNO',
    '#timestamp:|||   .   .   .   |   .   .   .   ',
    '{ |4/4 |=C }||        |vb90',
    'chords      ||Cmaj7   G7/B    Am7     F',
    '            ||        |s6',
    'melody >4   ||1   2   3   4   5   6',
    '            ||        \'',
    '/*lyrics*/  ||一二三四五六',
    'PNO >3      ||1       5       6       4',
    '}           ||        |ve',
    '{ |4/4 |=C }||',
    'melody >4   ||7   6   5   4',
    '}           ||',
  ];
  const content = lines.join('\n') + '\n';
  const ast: AstResponse = {
    version: 1,
    parseMs: 1,
    headWidth: 12,
    works: [{ index: 0, title: 'Space Test', author: 'Tester', maxCol: 32, maxMeasure: 2 }],
    timeSegs: [{ work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 120 }],
    groups: [
      { index: 0, work: 0, headLine: 4, tailLine: 11, accompSplitLine: -1 },
      { index: 1, work: 0, headLine: 12, tailLine: 14, accompSplitLine: -1 },
    ],
    rows: [
      { line: 3, role: 'timestamp', headLen: 12, groupIdx: -1, voiceIdx: -1, ownerVoiceIdx: -1, pipeSpans: [] },
      { line: 4, role: 'group_head', headLen: 12, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: -1, pipeSpans: [[8, 13]] },
      { line: 5, role: 'chord', headLen: 12, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: -1, pipeSpans: [] },
      { line: 6, role: 'aux', headLen: 12, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [[8, 11]] },
      { line: 7, role: 'numeric', headLen: 12, groupIdx: 0, voiceIdx: 0, ownerVoiceIdx: 0, pipeSpans: [] },
      { line: 8, role: 'aux', headLen: 12, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
      { line: 9, role: 'lyric', headLen: 12, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
      { line: 10, role: 'numeric', headLen: 12, groupIdx: 0, voiceIdx: 1, ownerVoiceIdx: 1, pipeSpans: [] },
      { line: 11, role: 'group_tail', headLen: 12, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: -1, pipeSpans: [[8, 11]] },
      { line: 12, role: 'group_head', headLen: 12, groupIdx: 1, voiceIdx: -1, ownerVoiceIdx: -1, pipeSpans: [] },
      { line: 13, role: 'numeric', headLen: 12, groupIdx: 1, voiceIdx: 2, ownerVoiceIdx: 2, pipeSpans: [] },
      { line: 14, role: 'group_tail', headLen: 12, groupIdx: 1, voiceIdx: -1, ownerVoiceIdx: -1, pipeSpans: [] },
    ],
    voices: [],
    chords: [],
    marks: [],
    directions: [],
    diagnostics: [],
  };
  return { content, ast };
}

describe('buildSpaceTransaction (v1.3 spacebar modes)', () => {
  it('insert-space shifts ONLY the active caret line', () => {
    const { content, ast } = makeFixture();
    const tx = buildSpaceTransaction(content, ast, { line: 7, col: 4 }, 'insert-space', 12);
    expect(tx.ops).toHaveLength(1);
    const text = applyTransactionText(content, tx.ops);
    const out = text.split('\n');
    expect(out[6]).toBe('melody >4   ||1    2   3   4   5   6');
    expect(out[3]).toBe('{ |4/4 |=C }||        |vb90');
    expect(out[4]).toBe('chords      ||Cmaj7   G7/B    Am7     F');
    expect(out[5]).toBe('            ||        |s6');
    expect(out[9]).toBe('PNO >3      ||1       5       6       4');
  });

  it('shift-group-all shifts group head, chords, all voices, aux directives & tail right 1 col, skipping #timestamp, lyrics & other groups', () => {
    const { content, ast } = makeFixture();
    const tx = buildSpaceTransaction(content, ast, { line: 7, col: 4 }, 'shift-group-all', 12);
    expect(tx.nextCaret).toEqual({ line: 7, col: 5 });
    const text = applyTransactionText(content, tx.ops);
    const out = text.split('\n');

    // Skipped: #timestamp (L3), lyrics (L9), Group 2 (L12-14)
    expect(out[2]).toBe('#timestamp:|||   .   .   .   |   .   .   .   ');
    expect(out[8]).toBe('/*lyrics*/  ||一二三四五六');
    expect(out[12]).toBe('melody >4   ||7   6   5   4');

    // Shifted: group head (|vb90), chord (Cmaj7 protected from split!), aux (|s6 & '), melody, PNO, group tail (|ve)
    expect(out[3]).toBe('{ |4/4 |=C }||         |vb90');
    expect(out[4]).toBe('chords      || Cmaj7   G7/B    Am7     F');
    expect(out[5]).toBe('            ||         |s6');
    expect(out[6]).toBe('melody >4   ||1    2   3   4   5   6');
    expect(out[7]).toBe("            ||         '");
    expect(out[9]).toBe('PNO >3      ||1        5       6       4');
    expect(out[10]).toBe('}           ||         |ve');
  });

  it('protects mid-pipeSpan directives (|vb90, |s6) and mid-chord tokens (G7/B) from being split', () => {
    const { content, ast } = makeFixture();
    // Caret col=10 is right inside |vb90 ([8,13]), G7/B (cols 8..12), and |s6 ([8,11])!
    const tx = buildSpaceTransaction(content, ast, { line: 7, col: 10 }, 'shift-group-all', 12);
    const text = applyTransactionText(content, tx.ops);
    const out = text.split('\n');

    expect(out[3]).toContain('|vb90');
    expect(out[3]).toBe('{ |4/4 |=C }||         |vb90');
    expect(out[4]).toContain('G7/B');
    expect(out[4]).toBe('chords      ||Cmaj7    G7/B    Am7     F');
    expect(out[5]).toContain('|s6');
    expect(out[5]).toBe('            ||         |s6');
    // Below aux row only has `'` at col 8 (trimmedLen=9 <= col 10): must NOT get trailing space!
    expect(out[7]).toBe("            ||        '");
  });
});
