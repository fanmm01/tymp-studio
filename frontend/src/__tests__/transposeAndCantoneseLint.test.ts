import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AstResponse } from '../api/types';
import { applyTransactionText } from '../editor/documentModel';
import {
  buildTransposeTransaction,
  transposeChordSymbol,
} from '../editor/transposeTransaction';
import {
  buildReplaceMatchesTransaction,
  searchScore,
} from '../editor/searchScore';
import {
  buildMeasureBatchTransaction,
  measureToColRange,
} from '../editor/measureOps';
import { midiToMovableDo } from '../editor/midiInput';
import { lintCantoneseScore } from '../editor/cantoneseToneLint';
import { parseHanziJyutpingBin } from '../svs/multiLangPhonemizer';

function makeBaseNote(overrides: Record<string, unknown> = {}) {
  return {
    col: 0,
    srcCol: 0,
    dur: 4,
    durNum: 1,
    durDen: 1,
    grpId: 0,
    grpOrd: 0,
    step: 'C',
    alter: 0,
    octave: 4,
    midi: 60,
    degree: 1,
    isRest: false,
    isChord: false,
    noLyric: false,
    pct: 0,
    tmActual: 0,
    tmNormal: 0,
    tupletPos: 0,
    tieStart: false,
    tieStop: false,
    tieLyric: false,
    lyricSlot: 0,
    originKind: 0,
    srcLine: 5,
    srcSym: 0,
    extraOct: 0,
    lyric: null as string | null,
    auxMarks: [] as string[],
    ...overrides,
  };
}

describe('v1.6.0 Wave 3: Transpose, Find/Replace, Measure Ops, WebMIDI & Cantonese 0243 Lint', () => {
  const sampleText = [
    '{TestWork',
    'group_head      |||4/4 |=C |vb120',
    'chords:         ||C       Am7     F       G7/B',
    '                ||                ',
    'LV              ||1   2   3   5   ',
    '/*lyrics*/      ||海阔天空',
    '}',
  ].join('\n');

  const sampleAst: AstResponse = {
    version: 1,
    parseMs: 0,
    headWidth: 16,
    works: [{ index: 0, title: 'TestWork', author: '', maxCol: 16, maxMeasure: 1 }],
    groups: [{ index: 0, work: 0, headLine: 2, tailLine: 7, accompSplitLine: 0 }],
    timeSegs: [{ work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 120 }],
    rows: [
      { line: 2, role: 'group_head', headLen: 16, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: -1, pipeSpans: [] },
      { line: 3, role: 'chord', headLen: 16, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: -1, pipeSpans: [] },
      { line: 4, role: 'aux', headLen: 16, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
      { line: 5, role: 'numeric', headLen: 16, groupIdx: 0, voiceIdx: 0, ownerVoiceIdx: 0, pipeSpans: [] },
      { line: 6, role: 'lyric', headLen: 16, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
    ],
    voices: [
      {
        index: 0,
        id: 'LV',
        protoId: 'LV',
        nameEn: 'Lead Vocal',
        nameZh: '主唱',
        line: 5,
        groupIdx: 0,
        workIdx: 0,
        isMelody: true,
        isHarmony: false,
        isAccomp: false,
        program: 52,
        kind: 0,
        unpitched: 0,
        clef: 'G',
        transpose: 0,
        octaveBase: 4,
        auxAboveLines: [4],
        auxBelowLines: [],
        lyricLines: [6],
        notes: [
          makeBaseNote({ col: 0, srcCol: 0, midi: 60, step: 'C', degree: 1, lyric: '海', lyricSlot: 0 }),
          makeBaseNote({ col: 4, srcCol: 4, midi: 62, step: 'D', degree: 2, lyric: '阔', lyricSlot: 1 }),
          makeBaseNote({ col: 8, srcCol: 8, midi: 64, step: 'E', degree: 3, lyric: '天', lyricSlot: 2 }),
          makeBaseNote({ col: 12, srcCol: 12, midi: 67, step: 'G', degree: 5, lyric: '空', lyricSlot: 3 }),
        ],
      },
    ],
    chords: [],
    marks: [],
    directions: [],
    diagnostics: [],
  };

  it('transposes chords and whole work via key-signature shift + written-note shift atomically', () => {
    expect(transposeChordSymbol('Am7/G', 2, false)).toBe('Bm7/A');
    expect(transposeChordSymbol('F#m7b5/C#', -1, true)).toBe('Fm7b5/C');
    expect(transposeChordSymbol('N.C.', 5, false)).toBe('N.C.');

    // Whole work key-signature shift (+2 semitones: |=C -> |=D, chords C->D, Am7->Bm7, G7/B->A7/C#)
    const keyRes = buildTransposeTransaction(sampleText, sampleAst, { line: 5, col: 0 }, null, {
      scope: 'work',
      semitones: 2,
      shiftKeySignature: true,
      transposeChords: true,
      preferFlat: false,
    });
    expect(keyRes.transaction).not.toBeNull();
    expect(keyRes.changedKeys).toBe(1);
    expect(keyRes.changedChords).toBe(4);
    const outKey = applyTransactionText(sampleText, keyRes.transaction!.ops);
    expect(outKey).toContain('|=D');
    expect(outKey).toContain('Bm7');
    expect(outKey).toContain('A7/C#');

    // Written-note shift on voice (+2 semitones without shifting key sig: 1 2 3 5 -> 2 3 4+ 6)
    const noteRes = buildTransposeTransaction(sampleText, sampleAst, { line: 5, col: 0 }, null, {
      scope: 'voice',
      semitones: 2,
      shiftKeySignature: false,
      transposeChords: false,
      preferFlat: false,
    });
    expect(noteRes.changedNotes).toBe(4);
    const outNotes = applyTransactionText(sampleText, noteRes.transaction!.ops);
    const noteLines = outNotes.split('\n');
    expect(noteLines[4]).toContain('2   3   4   6');
    expect(noteLines[3].split('||')[1][8]).toBe('+'); // E4+2 = F#4 -> 4 with '+' on aux row above
  });

  it('finds & replaces across scopes and duplicates/inserts measures cleanly', () => {
    const lyricMatches = searchScore(sampleText, sampleAst, '海阔', 'lyrics');
    expect(lyricMatches).toHaveLength(1);
    expect(lyricMatches[0].line).toBe(6);

    const tx = buildReplaceMatchesTransaction(sampleText, lyricMatches, '星海', { line: 5, col: 0 });
    expect(tx).not.toBeNull();
    expect(applyTransactionText(sampleText, tx!.ops)).toContain('星海天空');

    const rng = measureToColRange(sampleAst, 0, 2);
    expect(rng).toEqual({ measure: 2, startCol: 16, endCol: 32, mcols: 16 });

    const dupTx = buildMeasureBatchTransaction(sampleText, sampleAst, 0, 1, 1, 'duplicate', { line: 5, col: 0 });
    expect(dupTx).not.toBeNull();
    const dupOut = applyTransactionText(sampleText, dupTx!.ops);
    expect(dupOut.split('\n')[4]).toContain('1   2   3   5   1   2   3   5');
  });

  it('maps WebMIDI pitches to movable-do digits, accidentals & octaves', () => {
    // C major (fifths=0), octaveBase=4: MIDI 60 = 1, MIDI 72 = 1', MIDI 61 = 1+, MIDI 59 = 7.
    expect(midiToMovableDo(60, 0, 4)).toEqual({ digit: '1', acc: '', octShift: 0 });
    expect(midiToMovableDo(72, 0, 4)).toEqual({ digit: '1', acc: '', octShift: 1 });
    expect(midiToMovableDo(61, 0, 4)).toEqual({ digit: '1', acc: '+', octShift: 0 });
    expect(midiToMovableDo(59, 0, 4)).toEqual({ digit: '7', acc: '', octShift: -1 });
    // F major (fifths=-1, prefer flats): MIDI 65 = 1, MIDI 66 = 2-
    expect(midiToMovableDo(65, -1, 4)).toEqual({ digit: '1', acc: '', octShift: 0 });
    expect(midiToMovableDo(66, -1, 4)).toEqual({ digit: '2', acc: '-', octShift: 0 });
  });

  it('detects Cantonese 0243 tone inversion (CONFLICT) and long checked tones (入声过长)', () => {
    const binPath = path.resolve(__dirname, '../../public/svs/hanzi_jyutping.bin');
    const jpTable = parseHanziJyutpingBin(fs.readFileSync(binPath));

    // Construct a melodic ascent (+5 st: C4 -> F4) with tone DROP: 高(gou1, 0243=4) -> 橋(kiu4, 0243=0) => YUE_CONFLICT!
    // Plus a checked tone held 2.5 beats (dur=10 in 4/4): 急(gap1, -p ending) => YUE_CHECKED_LONG!
    const yueAst: AstResponse = {
      ...sampleAst,
      voices: [
        {
          ...sampleAst.voices[0],
          notes: [
            makeBaseNote({ col: 0, srcCol: 0, dur: 4, midi: 60, lyric: '高', lyricSlot: 0 }),
            makeBaseNote({ col: 4, srcCol: 4, dur: 4, midi: 65, lyric: '橋', lyricSlot: 1 }),
            makeBaseNote({ col: 12, srcCol: 12, dur: 10, midi: 67, lyric: '急', lyricSlot: 2 }), // rest gap >= 0.5b resets phrase
          ],
        },
      ],
    };

    const issues = lintCantoneseScore(yueAst, jpTable);
    const conflict = issues.find((i) => i.code === 'YUE_CONFLICT');
    const checked = issues.find((i) => i.code === 'YUE_CHECKED_LONG');
    expect(conflict).toBeDefined();
    expect(conflict!.lyric).toBe('橋');
    expect(conflict!.severity).toBe('error');
    expect(checked).toBeDefined();
    expect(checked!.lyric).toBe('急');
    expect(checked!.isChecked).toBe(true);
  });
});
