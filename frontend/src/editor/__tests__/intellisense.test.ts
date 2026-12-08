import { describe, expect, it } from 'vitest';
import type { AstResponse } from '../../api/types';
import {
  buildFretboardSvgData,
  diatonicChordsForKey,
  getCompletions,
  isValidParallelM,
} from '../../intellisense/providers';

describe('intellisense providers', () => {
  it('ranks diatonic chords above non-diatonic chords in G major (1 sharp)', () => {
    const diat = diatonicChordsForKey(1, false);
    expect(diat.has('G')).toBe(true);
    expect(diat.has('Em')).toBe(true);
    expect(diat.has('Bm')).toBe(true);
    expect(diat.has('F#min')).toBe(true);
    expect(diat.has('Eb')).toBe(false);

    const ast: AstResponse = {
      version: 1, parseMs: 1, headWidth: 12, works: [],
      timeSegs: [{ work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 1, isMinor: false, tempo: 120 }],
      groups: [], rows: [], voices: [], chords: [], marks: [], directions: [], diagnostics: [],
    };
    const items = getCompletions({
      lineText: 'chords||D',
      musicText: 'D',
      col: 1,
      lineNo: 3,
      role: 'chord',
      ast,
      instruments: null,
    });
    expect(items[0].label).toBe('D');
    expect(items[0].badge).toBe('顺阶');
    expect(items[0].previewMidi).toBeDefined();
  });

  it('prioritizes instrument-local scoped marks over global marks', () => {
    const ast: AstResponse = {
      version: 1, parseMs: 1, headWidth: 12, works: [], timeSegs: [], groups: [], rows: [], voices: [], chords: [],
      marks: [
        { name: 'X', param: '', kind: 0, chordRelative: true, voicingG: false, nUnits: 4, defLine: 2, scopeId: '', content: '1_5_' },
        { name: 'X', param: '', kind: 0, chordRelative: true, voicingG: false, nUnits: 4, defLine: 5, scopeId: 'PNO', content: '1_{35}_' },
        { name: 'X', param: '', kind: 0, chordRelative: true, voicingG: false, nUnits: 4, defLine: 6, scopeId: 'GTR', content: 'fedcba' },
      ],
      directions: [], diagnostics: [],
    };
    const items = getCompletions({
      lineText: 'PNO||X',
      musicText: 'X',
      col: 1,
      lineNo: 8,
      role: 'numeric',
      scopeId: 'PNO',
      ast,
      instruments: null,
    });
    expect(items[0].badge).toContain('PNO');
    expect(items.some((i) => i.badge?.includes('GTR'))).toBe(false);
  });

  it('validates parallel harmony degree rule 7n+{3,4,5,6,8}', () => {
    for (const v of [3, -3, 4, 5, -5, 6, 8, -8, 10, 12, 15]) {
      expect(isValidParallelM(v)).toBe(true);
    }
    for (const v of [0, 1, 2, -2, 7, 9, 14]) {
      expect(isValidParallelM(v)).toBe(false);
    }
  });

  it('parses guitar fretboard voicing data cleanly', () => {
    const d = buildFretboardSvgData('xx0232');
    expect(d.baseFret).toBe(1);
    expect(d.strings).toEqual(['x', 'x', 0, 2, 3, 2]);
    const barre = buildFretboardSvgData('577655');
    expect(barre.baseFret).toBe(5);
  });
});
