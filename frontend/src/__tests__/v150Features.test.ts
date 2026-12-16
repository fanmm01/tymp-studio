import { describe, expect, it } from 'vitest';
import type { AstNote, AstResponse, AstVoice } from '../api/types';
import { buildTimeline, extractNotes } from '../audio/AudioEngine';
import { detectVowelFromLyric } from '../audio/FormantVocalSynth';
import {
  buildTempoTimeline,
  getActiveKeyAtCol,
  getTempoInfoAtCol,
  sampleSmfTempoEvents,
} from '../audio/tempoMap';
import { buildHoistOrnamentTx, parseGraceCaptureInput } from '../editor/auxTransaction';
import {
  applyTransactionText,
  detectHeadWidth,
  findUncommentedDoubleBar,
  splitHeadMusic,
} from '../editor/documentModel';
import {
  buildLyricScrollAnchors,
  computeAlignedCanvasScrollX,
  computeAlignedInputScrollLeft,
} from '../editor/lyricScrollSync';
import { tokenizeLyricLine } from '../editor/lyricTokenizer';
import { buildSmfFromAst } from '../export/smfBuilder';

function makeNote(partial: Partial<AstNote>): AstNote {
  return {
    col: 0,
    dur: 4,
    durNum: 60,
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
    srcLine: 2,
    srcSym: 0,
    extraOct: 0,
    lyric: null,
    auxMarks: [],
    ...partial,
  };
}

function makeMinimalAst(partial: Partial<AstResponse> = {}): AstResponse {
  return {
    version: 1,
    parseMs: 1,
    headWidth: 20,
    works: [{ index: 0, title: 'Test', author: '', maxCol: 64, maxMeasure: 4 }],
    timeSegs: [
      {
        work: 0,
        group: 0,
        startCol: 0,
        measureBase: 0,
        mcols: 16,
        beats: 4,
        beatType: 4,
        accu: 4,
        fifths: 0,
        isMinor: false,
        tempo: 120,
        tempoValid: true,
      },
    ],
    groups: [{ index: 0, work: 0, headLine: 1, tailLine: 10, accompSplitLine: 0 }],
    rows: [],
    voices: [],
    chords: [],
    marks: [],
    directions: [],
    diagnostics: [],
    ...partial,
  };
}

describe('v1.5.0 Pillar 4a/4b: Tempo Ramp Engine, Status Readout & Key Signatures', () => {
  it('integrates |rit -> |ve -> |a tempo -> |accel -> |。 analytically and inverts col<->sec exactly', () => {
    const ast = makeMinimalAst({
      directions: [
        { work: 0, col: 16, scope: 0, partRow: 0, kind: 'tempo', tempoKind: 'rit', tempo: 0, level: 0, text: 'rit.' },
        { work: 0, col: 32, scope: 0, partRow: 0, kind: 'tempo', tempoKind: 've', tempo: 0, level: 0, text: 've' },
        { work: 0, col: 48, scope: 0, partRow: 0, kind: 'tempo', tempoKind: 'atempo', tempo: 120, level: 0, text: 'A tempo' },
        { work: 0, col: 56, scope: 0, partRow: 0, kind: 'fermata', tempo: 0, level: 0, text: '。' },
      ],
    });
    const tl = buildTempoTimeline(ast, 0);

    // First bar steady 120 BPM => 16 cols = 2.000s
    expect(tl.colToSec(16)).toBeCloseTo(2.0, 5);
    // Second bar decelerates 120 -> 93.6 BPM => strictly slower (> 2.0s)
    const bar2Dur = tl.colToSec(32) - tl.colToSec(16);
    expect(bar2Dur).toBeGreaterThan(2.2);
    expect(bar2Dur).toBeLessThan(2.5);
    // Third bar locked at ve (~93.6 BPM) => must NOT snap back to 120!
    const veInfo = getTempoInfoAtCol(ast, 0, 36);
    expect(veInfo.rampState).toBe('ve');
    expect(veInfo.quarterBpm).toBeCloseTo(93.6, 1);
    expect(veInfo.label).toContain('(ve)');
    // Mid-rit readout shows rit.
    const ritInfo = getTempoInfoAtCol(ast, 0, 24);
    expect(ritInfo.rampState).toBe('rit');
    expect(ritInfo.quarterBpm).toBeCloseTo(106.8, 1);
    expect(ritInfo.label).toContain('(rit.)');
    // At col 48 A tempo restores 120 BPM
    const atInfo = getTempoInfoAtCol(ast, 0, 50);
    expect(atInfo.rampState).toBe('steady');
    expect(atInfo.quarterBpm).toBeCloseTo(120, 1);
    // Fermata beat at 56..60 stretches duration by ~1.65x (0.5s -> 0.825s)
    expect(tl.colToSec(60) - tl.colToSec(56)).toBeCloseTo(0.5 * 1.65, 3);

    // Exact analytical invertibility across all regions
    for (const c of [0, 7.5, 16, 21.25, 32, 41, 48, 57.5, 63]) {
      const s = tl.colToSec(c);
      expect(tl.secToCol(s)).toBeCloseTo(c, 5);
    }

    // SMF stepped ramp sampling produces multiple intermediate tempo points
    const smfEvs = sampleSmfTempoEvents(ast, 0, 2);
    expect(smfEvs.length).toBeGreaterThan(8);
  });

  it('formats mid-score Ab major modulation and emits MIDI 0xFF 0x59 key meta events', () => {
    const ast = makeMinimalAst({
      timeSegs: [
        { work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 120, tempoValid: true },
        { work: 0, group: 0, startCol: 16, measureBase: 1, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: -4, isMinor: false, keyRoot: 'A', keyAlter: -1, tempo: 120, tempoValid: false },
      ],
    });
    expect(getActiveKeyAtCol(ast, 0, 0).display).toBe('1=C');
    const ab = getActiveKeyAtCol(ast, 0, 20);
    expect(ab.display).toBe('1=♭A');
    expect(ab.tympDirective).toBe('|=bA');

    const smf = buildSmfFromAst(ast, 0);
    // Locate 0xFF 0x59 0x02 0xFC (-4 signed byte) 0x00 (major) in SMF Track 0
    let foundAbKeyMeta = false;
    for (let i = 0; i + 4 < smf.length; i++) {
      if (smf[i] === 0xff && smf[i + 1] === 0x59 && smf[i + 2] === 0x02 && smf[i + 3] === 0xfc && smf[i + 4] === 0x00) {
        foundAbKeyMeta = true;
        break;
      }
    }
    expect(foundAbKeyMeta).toBe(true);
  });
});

describe('v1.5.0 Pillar 2a/2b/2c: Lyric Punctuation Parity, Ruby & Center Scroll Sync', () => {
  it('never lets isolated punctuation steal a note slot and parses inline [ruby]', () => {
    const line = '春 ， 风 。 ！  长[cháng] …… 「 」 ( ) 海[yue:hoi2]， 褪[p:t u i] - 归';
    const res = tokenizeLyricLine(line);
    expect(res.tokens.map((t) => t.text)).toEqual(['春', '风', '长', '海，', '褪', '-', '归']);
    expect(res.tokens[2].ruby).toBe('cháng');
    expect(res.tokens[3].ruby).toBe('yue:hoi2');
    expect(res.tokens[4].ruby).toBe('p:t u i');
    expect(res.tokens[5].isHold).toBe(true);
  });

  it('aligns viewport-center canvas notes with inline lyric text across non-uniform note densities', () => {
    const voice: AstVoice = {
      index: 0, id: 'LV', protoId: '', nameEn: 'Vocal', nameZh: '主唱', line: 3, groupIdx: 0, workIdx: 0,
      isMelody: true, isHarmony: false, isAccomp: false, program: 1, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4,
      auxAboveLines: [], auxBelowLines: [], lyricLines: [4],
      notes: [
        // Dense 16th-note run at cols 0,1,2,3 then long whole note at col 4..20, then col 20
        makeNote({ col: 0, dur: 1, durNum: 15, midi: 60, step: 'C', degree: 1, lyricSlot: 0, lyric: '一' }),
        makeNote({ col: 1, dur: 1, durNum: 15, midi: 62, step: 'D', degree: 2, lyricSlot: 1, lyric: '二' }),
        makeNote({ col: 2, dur: 1, durNum: 15, midi: 64, step: 'E', degree: 3, lyricSlot: 2, lyric: '三' }),
        makeNote({ col: 4, dur: 16, durNum: 240, midi: 65, step: 'F', degree: 4, lyricSlot: 3, lyric: '四' }),
        makeNote({ col: 20, dur: 4, durNum: 60, midi: 67, step: 'G', degree: 5, lyricSlot: 4, lyric: '五' }),
      ],
    };
    const anchors = buildLyricScrollAnchors({
      voice,
      colWidth: 20,
      draft: '一二三四五',
      segmentStartSlot: 0,
      measureText: (s) => s.length * 14,
    });
    expect(anchors.length).toBe(5);
    const viewW = 400;
    const inputW = 360;
    const padLeft = 180;
    // When canvas center sits right over note #4 (col 20 -> docX = 410 -> scrollX = 210),
    // the aligned input scrollLeft must center character '五' (textCenterX = 4*14 + 7 = 63)
    const sl = computeAlignedInputScrollLeft({
      anchors,
      canvasScrollX: 210,
      canvasViewW: viewW,
      inputClientW: inputW,
      padLeft,
    });
    expect(sl).toBeCloseTo(63, 4);
    // Exact inverse returns canvasScrollX = 210
    const backSX = computeAlignedCanvasScrollX({
      anchors,
      inputScrollLeft: sl,
      canvasViewW: viewW,
      inputClientW: inputW,
      padLeft,
    });
    expect(backSX).toBeCloseTo(210, 4);
  });
});

describe('v1.5.0 Pillar 3: <3> Grace Hoist, Comments & Ornament Audio Realization', () => {
  it('parses <3> / <32> / <=3> / </21> grace shorthands and hoists with zero column distortion', () => {
    expect(parseGraceCaptureInput('3')).toBe('|g3');
    expect(parseGraceCaptureInput('32')).toBe('|g32');
    expect(parseGraceCaptureInput('=3')).toBe('|ga3');
    expect(parseGraceCaptureInput('/21')).toBe('|gp21');
    expect(parseGraceCaptureInput('')).toBeNull();
    expect(parseGraceCaptureInput('abc')).toBeNull();

    const doc = [
      'head                ||',
      '                    ||    |tr   ',
      'LV                  ||1   5   3 ',
      'Ref                 ||@l3       ',
    ].join('\n');
    const ast = makeMinimalAst({
      headWidth: 20,
      voices: [
        {
          index: 0, id: 'LV', protoId: '', nameEn: 'LV', nameZh: '主唱', line: 3, groupIdx: 0, workIdx: 0,
          isMelody: true, isHarmony: false, isAccomp: false, program: 1, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4,
          auxAboveLines: [2], auxBelowLines: [], lyricLines: [], notes: [],
        },
      ],
    });
    // Col 4 is occupied by |tr on L2 -> MUST stack a new above-aux row & shift @l3 -> @l4, leaving L3 numeric cols intact!
    const tx = buildHoistOrnamentTx(doc, 3, 4, 4, '|g32', ast);
    expect(tx).not.toBeNull();
    const after = applyTransactionText(doc, tx!.ops);
    const lines = after.split('\n');
    expect(lines.length).toBe(5);
    expect(lines[1]).toContain('|g32');
    expect(lines[2]).toContain('|tr');
    expect(lines[3]).toBe('LV                  ||1   5   3 '); // zero column shift!
    expect(lines[4]).toContain('@l4'); // @l3 shifted to @l4!
  });

  it('ignores || inside // and /* ... */ comments in documentModel', () => {
    expect(findUncommentedDoubleBar('// comment || fake')).toBe(-1);
    expect(findUncommentedDoubleBar('/* block || fake */ head||1 2 3')).toBe(24);
    expect(splitHeadMusic('/*lyrics*/||春风').hasBar).toBe(true);
    expect(detectHeadWidth(['// very long comment line || ignored', 'head||1 2 3'])).toBe(4);
  });

  it('realizes grace notes, trills, staccato & accents in AudioEngine.extractNotes', () => {
    const ast = makeMinimalAst({
      voices: [
        {
          index: 0, id: 'P0', protoId: 'PNO', nameEn: 'Piano', nameZh: '钢琴', line: 2, groupIdx: 0, workIdx: 0,
          isMelody: true, isHarmony: false, isAccomp: false, program: 1, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4,
          auxAboveLines: [], auxBelowLines: [], lyricLines: [],
          notes: [
            makeNote({
              col: 0, dur: 4, durNum: 60, midi: 64, step: 'E', degree: 3, lyricSlot: 0, lyric: '春',
              graceKind: 'appoggiatura', graces: [{ degree: 2, step: 'D', alter: 0, octave: 4, midi: 62 }],
            }),
            makeNote({
              col: 4, dur: 8, durNum: 120, midi: 67, step: 'G', degree: 5, lyricSlot: 1, lyric: '风',
              ornaments: ['trill', 'accent'],
            }),
            makeNote({
              col: 12, dur: 4, durNum: 60, midi: 60, step: 'C', degree: 1, lyricSlot: 2, lyric: '来',
              ornaments: ['staccato'],
            }),
          ],
        },
      ],
    });
    const tl = buildTimeline(ast, 0);
    const notes = extractNotes(ast, tl.colToSec, 0);
    // Appoggiatura splits note 0 into grace (62) + main (64)
    expect(notes[0].midi).toBe(62);
    expect(notes[1].midi).toBe(64);
    expect(notes[1].startSec).toBeGreaterThan(0.15);
    // Trill on G4 (67) alternates 67 and 69
    const trillNotes = notes.filter((n) => n.col === 4);
    expect(trillNotes.length).toBeGreaterThanOrEqual(4);
    expect(trillNotes.some((n) => n.midi === 69)).toBe(true);
    // Staccato on col 12 shortens 0.5s quarter note to ~0.24s
    const stac = notes.find((n) => n.col === 12)!;
    expect(stac.endSec - stac.startSec).toBeLessThan(0.3);
  });
});

describe('v1.5.0 Pillar 1: Offline Formant Vocal Synth Vowel Detection', () => {
  it('maps inline ruby overrides and zero-download Hanzi to singing vowels', () => {
    expect(detectVowelFromLyric('长', 'cháng')).toBe('a');
    expect(detectVowelFromLyric('曲', 'qǔ')).toBe('v');
    expect(detectVowelFromLyric('海', 'yue:hoi2')).toBe('o');
    expect(detectVowelFromLyric('路', '')).toBe('u');
    expect(detectVowelFromLyric('风', '')).toBe('e');
    expect(detectVowelFromLyric('星', '')).toBe('i');
  });
});
