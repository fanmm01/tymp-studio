import { describe, expect, it } from 'vitest';
import type { AstResponse } from '../api/types';
import { renderJianpuSVG } from '../export/jianpuSvg';

describe('v1.6.0 Wave 5: Interactive Jianpu Bidirectional Sync, Part Extraction & Fretboards', () => {
  const baseNote = {
    durNum: 1, durDen: 1, grpId: 0, grpOrd: 0, step: 'C', alter: 0, octave: 4, degree: 1,
    isRest: false, isChord: false, noLyric: false, pct: 0, tmActual: 0, tmNormal: 0, tupletPos: 0,
    tieStart: false, tieStop: false, tieLyric: false, lyricSlot: 0, originKind: 0, srcLine: 4, srcSym: 0,
    extraOct: 0, auxMarks: [] as string[],
  };

  const mockAst: AstResponse = {
    version: 1,
    parseMs: 0,
    headWidth: 16,
    works: [{ index: 0, title: 'SyncTest', author: 'Tester', maxCol: 16, maxMeasure: 1 }],
    groups: [{ index: 0, work: 0, headLine: 2, tailLine: 6, accompSplitLine: 5 }],
    timeSegs: [{ work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 120 }],
    rows: [],
    marks: [],
    directions: [],
    diagnostics: [],
    chords: [
      { work: 0, group: 0, line: 3, col: 0, raw: 'C', root: 'C', alter: 0, kind: 'major', isNone: false, bassStep: null, bassAlter: 0 },
      { work: 0, group: 0, line: 3, col: 8, raw: 'Am', root: 'A', alter: 0, kind: 'minor', isNone: false, bassStep: null, bassAlter: 0 },
    ],
    voices: [
      {
        index: 0, workIdx: 0, groupIdx: 0, id: 'LV', protoId: 'LV', nameEn: 'Lead Vocal', nameZh: '主唱',
        line: 4, program: 52, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4,
        isMelody: true, isHarmony: false, isAccomp: false, auxAboveLines: [], auxBelowLines: [], lyricLines: [],
        notes: [
          { ...baseNote, col: 0, srcCol: 0, dur: 4, midi: 60, step: 'C', degree: 1, lyric: '星' },
          { ...baseNote, col: 4, srcCol: 4, dur: 4, midi: 64, step: 'E', degree: 3, lyric: '辰' },
        ],
      },
      {
        index: 1, workIdx: 0, groupIdx: 0, id: 'PNO', protoId: 'PNO', nameEn: 'Piano', nameZh: '钢琴',
        line: 6, program: 0, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4,
        isMelody: false, isHarmony: false, isAccomp: true, auxAboveLines: [], auxBelowLines: [], lyricLines: [],
        notes: [
          { ...baseNote, col: 0, srcCol: 0, dur: 8, midi: 48, step: 'C', degree: 1, lyric: null, lyricSlot: -1 },
        ],
      },
    ],
  };

  it('embeds data-line/data-col/data-end-col/data-src-col/data-voice on .jp-note elements for bidirectional sync', () => {
    const res = renderJianpuSVG(mockAst, { showChords: true, showLyrics: true, showFretboards: true });
    expect(res.pages).toHaveLength(1);
    const svg = res.pages[0];
    expect(svg).toContain('class="jp-note" data-line="4" data-col="0" data-end-col="4" data-src-col="0" data-voice="0"');
    expect(svg).toContain('class="jp-note" data-line="4" data-col="4" data-end-col="8" data-src-col="4" data-voice="0"');
    expect(svg).toContain('.jp-note.jp-active');
    expect(svg).toContain('class="jp-fret"');
  });

  it('extracts single-voice parts cleanly via voiceIndices', () => {
    const res = renderJianpuSVG(mockAst, { voiceIndices: [1], showChords: true, showLyrics: false });
    const svg = res.pages[0];
    expect(svg).toContain('data-line="6"');
    expect(svg).toContain('data-voice="1"');
    expect(svg).not.toContain('data-voice="0"');
  });
});
