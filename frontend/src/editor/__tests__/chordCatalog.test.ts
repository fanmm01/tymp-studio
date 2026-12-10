import { describe, expect, it } from 'vitest';
import type { AstResponse } from '../../api/types';
import { getCompletions } from '../../intellisense/providers';
import {
  CHORD_CATALOG,
  CHORD_CATEGORY_META,
  parseChordToMidi,
  parseChordToken,
} from '../chordCatalog';

describe('chordCatalog (v1.3 comprehensive chords & slash bass)', () => {
  it('covers 60+ chord qualities across all 6 categories', () => {
    expect(CHORD_CATALOG.length).toBeGreaterThanOrEqual(60);
    const cats = new Set(CHORD_CATALOG.map((c) => c.category));
    for (const meta of CHORD_CATEGORY_META) {
      expect(cats.has(meta.id)).toBe(true);
    }
  });

  it('distinguishes full dim7/o7 (0,3,6,9) from half-diminished m7b5/min7/ø7 (0,3,6,10) and preserves legacy maj/min', () => {
    const dim7 = parseChordToken('Cdim7');
    expect(dim7?.spec.musicxmlKind).toBe('diminished-seventh');
    expect(dim7?.midi).toEqual([48, 51, 54, 57]);

    const o7 = parseChordToken('Co7');
    expect(o7?.spec.musicxmlKind).toBe('diminished-seventh');
    expect(o7?.midi).toEqual([48, 51, 54, 57]);

    for (const half of ['Cm7b5', 'Cmin7', 'Cø7']) {
      const p = parseChordToken(half);
      expect(p?.spec.musicxmlKind).toBe('half-diminished');
      expect(p?.midi).toEqual([48, 51, 54, 58]);
    }

    // Legacy compatibility: bare maj = augmented triad, bare min = diminished triad
    expect(parseChordToken('Cmaj')?.spec.musicxmlKind).toBe('augmented');
    expect(parseChordToken('Cmaj')?.midi).toEqual([48, 52, 56]);
    expect(parseChordToken('Cmin')?.spec.musicxmlKind).toBe('diminished');
    expect(parseChordToken('Cmin')?.midi).toEqual([48, 51, 54]);
  });

  it('parses rich 7th, extended 9/11/13, power, sus, add, 6/9, and altered dominant chords', () => {
    expect(parseChordToken('CmM7')?.spec.musicxmlKind).toBe('major-minor');
    expect(parseChordToMidi('CmM7')).toEqual([48, 51, 55, 59]);
    expect(parseChordToken('Cmmaj7')?.spec.musicxmlKind).toBe('major-minor');

    expect(parseChordToken('C5')?.spec.musicxmlKind).toBe('power');
    expect(parseChordToMidi('C5')).toEqual([48, 55]);

    expect(parseChordToken('Caug7')?.spec.musicxmlKind).toBe('augmented-seventh');
    expect(parseChordToMidi('C7#5')).toEqual([48, 52, 56, 58]);

    expect(parseChordToken('C6/9')?.spec.musicxmlKind).toBe('major-sixth');
    expect(parseChordToMidi('C6/9')).toEqual([48, 52, 55, 57, 62]);

    expect(parseChordToken('Cmaj7#11')?.spec.musicxmlKind).toBe('major-seventh');
    expect(parseChordToMidi('Cmaj7#11')).toEqual([48, 52, 55, 59, 66]);

    expect(parseChordToken('G7b9')?.midi).toEqual([55, 59, 62, 65, 68]);
    expect(parseChordToken('G7#9')?.midi).toEqual([55, 59, 62, 65, 70]);
    expect(parseChordToken('G7alt')?.spec.musicxmlKind).toBe('dominant');
    expect(parseChordToken('Am11')?.spec.musicxmlKind).toBe('minor-11th');
    expect(parseChordToken('G13sus4')?.spec.musicxmlKind).toBe('dominant-13th');
  });

  it('parses /Bass slash chords (including C6/9/G and leading/trailing accidentals) with bass strictly lowest', () => {
    const ce = parseChordToken('C/E');
    expect(ce).not.toBeNull();
    expect(ce!.slashBass).toBe('E');
    expect(ce!.midi[0] % 12).toBe(4);
    expect(ce!.midi[0]).toBeLessThan(ce!.midi[1]);

    const dfSharp = parseChordToken('D/F#');
    expect(dfSharp).not.toBeNull();
    expect(dfSharp!.root).toBe('D');
    expect(dfSharp!.slashBass).toBe('F#');
    expect(dfSharp!.midi[0] % 12).toBe(6);

    const dPreSharp = parseChordToken('D/#F');
    expect(dPreSharp?.slashBass).toBe('F#');
    expect(dPreSharp?.midi).toEqual(dfSharp!.midi);

    const c69g = parseChordToken('C6/9/G');
    expect(c69g).not.toBeNull();
    expect(c69g!.quality).toBe('6/9');
    expect(c69g!.slashBass).toBe('G');
    expect(c69g!.midi[0] % 12).toBe(7);

    const cmBe = parseChordToken('Cm/bE');
    expect(cmBe).not.toBeNull();
    expect(cmBe!.slashBass).toBe('Eb');
    expect(cmBe!.midi[0] % 12).toBe(3);
  });

  it('provides rich quality completions and /Bass slash completions with live audition MIDI', () => {
    const ast: AstResponse = {
      version: 1,
      parseMs: 1,
      headWidth: 12,
      works: [],
      timeSegs: [{ work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 120 }],
      groups: [],
      rows: [],
      voices: [],
      chords: [],
      marks: [],
      directions: [],
      diagnostics: [],
    };

    const altered = getCompletions({
      lineText: 'chords||G7b',
      musicText: 'G7b',
      col: 3,
      lineNo: 3,
      role: 'chord',
      ast,
      instruments: null,
    });
    expect(altered.some((x) => x.label === 'G7b9')).toBe(true);
    expect(altered.some((x) => x.label === 'G7b13')).toBe(true);
    expect(altered[0].previewMidi?.length).toBeGreaterThanOrEqual(4);

    const slash = getCompletions({
      lineText: 'chords||C/',
      musicText: 'C/',
      col: 2,
      lineNo: 3,
      role: 'chord',
      ast,
      instruments: null,
    });
    // Chord tones E & G should be prioritized as inversion slash basses
    expect(slash.slice(0, 2).map((x) => x.label).sort()).toEqual(['C/E', 'C/G']);
    expect(slash[0].previewMidi?.[0]).toBeLessThan(slash[0].previewMidi![1]);

    const sixSlash = getCompletions({
      lineText: 'chords||C6/',
      musicText: 'C6/',
      col: 3,
      lineNo: 3,
      role: 'chord',
      ast,
      instruments: null,
    });
    expect(sixSlash[0].label).toBe('C6/9');
    expect(sixSlash.some((x) => x.label === 'C6/G')).toBe(true);
  });
});
