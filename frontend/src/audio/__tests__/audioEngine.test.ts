import { describe, expect, it } from 'vitest';
import type { AstNote, AstResponse, AstVoice } from '../../api/types';
import { buildTimeline, computeVoiceNoteSpans, extractNotes } from '../AudioEngine';

function makeNote(partial: Partial<AstNote> & { col: number; midi: number }): AstNote {
  return {
    dur: 4,
    durNum: 60,
    durDen: 1,
    grpId: 0,
    grpOrd: 0,
    step: 'C',
    alter: 0,
    octave: 4,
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
    lyricSlot: -1,
    originKind: 0,
    srcLine: 5,
    srcSym: 0,
    extraOct: 0,
    lyric: null,
    auxMarks: [],
    ...partial,
  };
}

function makeAst(
  notes: AstNote[],
  opts?: {
    timeSegs?: AstResponse['timeSegs'];
    directions?: AstResponse['directions'];
    maxCol?: number;
  }
): AstResponse {
  const voice: AstVoice = {
    index: 0,
    workIdx: 0,
    groupIdx: 0,
    line: 5,
    id: 'MEL',
    protoId: 'VOC',
    nameEn: 'Lead',
    nameZh: '主唱',
    program: 1,
    clef: 'G',
    kind: 0,
    unpitched: 0,
    transpose: 0,
    octaveBase: 4,
    isMelody: true,
    isHarmony: false,
    isAccomp: false,
    isEmpty: false,
    auxAboveLines: [],
    auxBelowLines: [],
    lyricLines: [],
    notes,
  };
  return {
    version: 1,
    headWidth: 10,
    parseMs: 0.2,
    works: [{ index: 0, title: 'Test', author: 'A', maxCol: opts?.maxCol ?? 16, maxMeasure: 1 }],
    groups: [{ index: 0, work: 0, headLine: 4, tailLine: 6, accompSplitLine: 0 }],
    timeSegs: opts?.timeSegs ?? [
      { work: 0, group: 0, startCol: 0, measureBase: 1, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 120 },
    ],
    rows: [],
    voices: [voice],
    chords: [],
    marks: [],
    directions: opts?.directions ?? [],
    diagnostics: [],
  };
}

describe('AudioEngine fractional timing (#6 & COLS_PER_QUARTER)', () => {
  it('schedules a 4/4 120 BPM quarter note as 500 ms (not 45 ms floor)', () => {
    const ast = makeAst([makeNote({ col: 0, dur: 4, durNum: 60, durDen: 1, midi: 60 })]);
    const tl = buildTimeline(ast, 0);
    const notes = extractNotes(ast, tl.colToSec, 0);
    expect(notes).toHaveLength(1);
    expect(notes[0].startSec).toBeCloseTo(0, 6);
    expect(notes[0].endSec).toBeCloseTo(0.5, 6);
    expect(notes[0].endSec - notes[0].startSec).toBeCloseTo(0.5, 6);
  });

  it('schedules [123] triplet sequentially across one quarter beat', () => {
    // 1 quarter beat = 4 cols = 60 tick60 -> 3 notes of 20 tick60 (60/3)
    const ast = makeAst([
      makeNote({ col: 0, dur: 1, durNum: 60, durDen: 3, grpId: 7, grpOrd: 0, midi: 60, tmActual: 3, tmNormal: 2 }),
      makeNote({ col: 0, dur: 1, durNum: 60, durDen: 3, grpId: 7, grpOrd: 1, midi: 62, tmActual: 3, tmNormal: 2 }),
      makeNote({ col: 0, dur: 1, durNum: 60, durDen: 3, grpId: 7, grpOrd: 2, midi: 64, tmActual: 3, tmNormal: 2 }),
    ]);
    const spans = computeVoiceNoteSpans(ast.voices[0].notes);
    expect(spans.map((s) => [s.startTick60, s.endTick60])).toEqual([
      [0, 20],
      [20, 40],
      [40, 60],
    ]);
    const tl = buildTimeline(ast, 0);
    const notes = extractNotes(ast, tl.colToSec, 0);
    expect(notes).toHaveLength(3);
    expect(notes[0].startSec).toBeCloseTo(0, 6);
    expect(notes[0].endSec).toBeCloseTo(1 / 6, 6);
    expect(notes[1].startSec).toBeCloseTo(1 / 6, 6);
    expect(notes[1].endSec).toBeCloseTo(2 / 6, 6);
    expect(notes[2].startSec).toBeCloseTo(2 / 6, 6);
    expect(notes[2].endSec).toBeCloseTo(0.5, 6);
  });

  it('shares onset & duration for simultaneous chord notes and merges contiguous ties', () => {
    const ast = makeAst([
      makeNote({ col: 0, dur: 4, durNum: 60, durDen: 1, midi: 60, tieStart: true }),
      makeNote({ col: 0, dur: 4, durNum: 60, durDen: 1, midi: 64, isChord: true }),
      makeNote({ col: 4, dur: 2, durNum: 30, durDen: 1, midi: 60, tieStop: true }),
    ]);
    const tl = buildTimeline(ast, 0);
    const notes = extractNotes(ast, tl.colToSec, 0);
    const c4 = notes.find((n) => n.midi === 60)!;
    const e4 = notes.find((n) => n.midi === 64)!;
    expect(c4.startSec).toBeCloseTo(0, 6);
    expect(c4.endSec).toBeCloseTo(0.75, 6); // 4 + 2 cols at 120 BPM = 750 ms
    expect(e4.startSec).toBeCloseTo(0, 6);
    expect(e4.endSec).toBeCloseTo(0.5, 6);
  });

  it('keeps steady eighth-note pulse across 4/4 -> 7/8 (accu=2) meter change', () => {
    const bpm = 66;
    const ast = makeAst(
      [
        makeNote({ col: 0, dur: 2, durNum: 30, durDen: 1, midi: 60 }), // 1 eighth in 4/4
        makeNote({ col: 16, dur: 2, durNum: 30, durDen: 1, midi: 62 }), // 1 eighth in 7/8 (accu=2)
      ],
      {
        maxCol: 30,
        timeSegs: [
          { work: 0, group: 0, startCol: 0, measureBase: 1, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: bpm },
          { work: 0, group: 0, startCol: 16, measureBase: 2, mcols: 14, beats: 7, beatType: 8, accu: 2, fifths: 0, isMinor: false, tempo: bpm },
        ],
      }
    );
    const tl = buildTimeline(ast, 0);
    const notes = extractNotes(ast, tl.colToSec, 0);
    const eighthSec = 60 / (bpm * 2);
    expect(notes[0].endSec - notes[0].startSec).toBeCloseTo(eighthSec, 6);
    expect(notes[1].endSec - notes[1].startSec).toBeCloseTo(eighthSec, 6);
  });

  it('integrates piecewise tempo change (|vb60) occurring mid-note', () => {
    // Quarter note cols 0..4: cols 0..2 at 120 BPM (0.25 s) + cols 2..4 at 60 BPM (0.5 s) = 0.75 s
    const ast = makeAst([makeNote({ col: 0, dur: 4, durNum: 60, durDen: 1, midi: 67 })], {
      directions: [{ kind: 'tempo', work: 0, col: 2, scope: 0, partRow: 0, level: 0, tempo: 60, text: 'vb60' }],
    });
    const tl = buildTimeline(ast, 0);
    const notes = extractNotes(ast, tl.colToSec, 0);
    expect(notes[0].startSec).toBeCloseTo(0, 6);
    expect(notes[0].endSec).toBeCloseTo(0.75, 6);
  });
});
