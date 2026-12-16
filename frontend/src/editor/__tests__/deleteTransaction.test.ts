import { describe, expect, it } from 'vitest';
import type { AstNote, AstResponse, SparseLyricDraft } from '../../api/types';
import { getCompletions } from '../../intellisense/providers';
import {
  buildGridDeleteTx,
  buildNoteInputTx,
  planSafeRippleDeleteLine,
  removeLyricSlotsFromMusic,
  rippleShiftAuxMusicLeft,
} from '../deleteTransaction';
import { applyTransactionText, splitDocLines } from '../documentModel';

function makeNote(partial: Partial<AstNote> & { col: number }): AstNote {
  return {
    srcCol: partial.col,
    dur: 2,
    durNum: 30,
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
    lyricSlot: -1,
    originKind: 0,
    srcLine: 2,
    srcSym: 0,
    extraOct: 0,
    lyric: null,
    auxMarks: [],
    ...partial,
  };
}

function makeFixture(): { doc: string; ast: AstResponse } {
  // Cols:     01234567890123456789
  // L1 above:   '  |vb140  '
  // L2 voice: 1 2 3 4   5  6
  // L3 below:   +          -
  // L4 lyric: *l|"一 二 三 四 五 六"|mf|rit.
  const doc = [
    "        ||  '  |vb140  '  ",
    'LV      ||1 2 3 4   5  6  ',
    '        ||  +          -  ',
    '/*lyr*/ ||*l|"一 二 三 四 五 六"|mf|rit.',
  ].join('\n');

  const ast: AstResponse = {
    version: 1,
    parseMs: 1,
    headWidth: 8,
    works: [{ index: 0, title: 'T', author: 'A', maxCol: 16, maxMeasure: 1 }],
    timeSegs: [{ work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 120 }],
    groups: [{ index: 0, work: 0, headLine: 0, tailLine: 5, accompSplitLine: 0 }],
    rows: [
      { line: 1, role: 'aux', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [[5, 11]] },
      { line: 2, role: 'numeric', headLen: 8, groupIdx: 0, voiceIdx: 0, ownerVoiceIdx: 0, pipeSpans: [] },
      { line: 3, role: 'aux', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
      { line: 4, role: 'lyric', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
    ],
    voices: [
      {
        index: 0,
        id: 'LV',
        protoId: '',
        nameEn: 'Lead',
        nameZh: '主唱',
        line: 2,
        groupIdx: 0,
        workIdx: 0,
        isMelody: true,
        isHarmony: false,
        isAccomp: false,
        program: 1,
        kind: 0,
        unpitched: 0,
        clef: 'G',
        transpose: 0,
        octaveBase: 4,
        auxAboveLines: [1],
        auxBelowLines: [3],
        lyricLines: [4],
        notes: [
          makeNote({ col: 0, degree: 1, lyricSlot: 0, lyric: '一' }),
          makeNote({ col: 2, degree: 2, lyricSlot: 1, lyric: '二' }),
          makeNote({ col: 4, degree: 3, lyricSlot: 2, lyric: '三' }),
          makeNote({ col: 6, degree: 4, lyricSlot: 3, lyric: '四' }),
          makeNote({ col: 10, degree: 5, lyricSlot: 4, lyric: '五' }),
          makeNote({ col: 13, degree: 6, lyricSlot: 5, lyric: '六' }),
        ],
      },
    ],
    chords: [],
    marks: [],
    directions: [],
    diagnostics: [],
  };
  return { doc, ast };
}

describe('v1.1 #3: cascade delete of note-owned aux symbols & lyrics (protecting |vb/|mf directives)', () => {
  it('cascade-deletes bare above/below aux marks and matching lyric slot while preserving *l|"..." external directives', () => {
    const { doc, ast } = makeFixture();
    const drafts: SparseLyricDraft[] = [
      { voiceLine: 2, slot: 1, col: 2, text: '草稿二' },
      { voiceLine: 2, slot: 5, col: 13, text: '草稿六' },
    ];
    // Delete note '2' at col 2 (has "'" on L1, "+" on L3, lyricSlot 1 = "二")
    const res = buildGridDeleteTx(doc, ast, {
      kind: 'backspace',
      ranges: [{ line: 2, colStart: 2, colEnd: 3 }],
      prevCaret: { line: 2, col: 3 },
      nextCaret: { line: 2, col: 2 },
      cascadeDelete: true,
      currentDrafts: drafts,
    });
    expect(res.removedAuxCount).toBe(2);
    expect(res.removedLyricCount).toBe(1);
    const out = splitDocLines(applyTransactionText(doc, res.tx.ops)).lines;
    expect(out[0]).toBe("        ||     |vb140  '  "); // "'" at col 2 cleared, |vb140 & "'" at col 13 untouched!
    expect(out[1]).toBe('LV      ||1   3 4   5  6  ');
    expect(out[2]).toBe('        ||             -  '); // "+" at col 2 cleared, "-" at col 13 untouched!
    expect(out[3]).toBe('/*lyr*/ ||*l|"一 三 四 五 六"|mf|rit.'); // "二" deleted, |mf|rit. preserved byte-for-byte!
    // Sparse drafts updated: slot 1 removed, slot 5 shifted down to 4
    expect(res.nextDrafts).toEqual([{ voiceLine: 2, slot: 4, col: 13, text: '草稿六' }]);
  });

  it('brings back drafts only for the unchanged voice and empty cell, never old pitch modifiers', () => {
    const { doc, ast } = makeFixture();
    const caret = {line:2,col:2};
    const drafts = [{voiceLine:2,col:2,slot:1,text:'原词'},{voiceLine:2,col:13,slot:5,text:'后词'}];
    const {tx,nextDrafts} = buildGridDeleteTx(doc,ast,{kind:'delete',ranges:[{line:2,colStart:2,colEnd:3}],
      prevCaret:caret,nextCaret:caret,currentDrafts:drafts,cascadeDelete:true});
    const afterText = applyTransactionText(doc,tx.ops);
    const previous = {label:tx.label,beforeText:doc,afterText,prevCaret:caret,nextCaret:caret,lyricRepair:tx.lyricRepair};
    const insert = (line=2, text=afterText, ds=nextDrafts) =>
      buildNoteInputTx(text,ast,{line,col:2},'7',8,true,ds,previous);
    expect(insert().nextDrafts).toEqual(drafts);
    const final = applyTransactionText(afterText,insert().ops).split('\n');
    expect(final[3]).toBe(doc.split('\n')[3]);
    expect(final[0]).toBe(afterText.split('\n')[0]);
    expect(final[2]).toBe(afterText.split('\n')[2]);
    expect(insert(3).ops).toHaveLength(1);
    expect(insert(2,afterText.replace('一','改')).ops).toHaveLength(1);
    expect(insert(2,afterText,[]).ops).toHaveLength(1);
  });

  it('NEVER deletes tempo/dynamic pipe directives (|vb140) sitting directly above a deleted note', () => {
    const { doc, ast } = makeFixture();
    // Delete note '4' at col 6, which sits directly under '|vb140' (pipeSpan [5, 11))
    const res = buildGridDeleteTx(doc, ast, {
      kind: 'delete',
      ranges: [{ line: 2, colStart: 6, colEnd: 7 }],
      prevCaret: { line: 2, col: 6 },
      nextCaret: { line: 2, col: 6 },
      cascadeDelete: true,
    });
    expect(res.removedAuxCount).toBe(0);
    expect(res.removedLyricCount).toBe(1);
    const out = splitDocLines(applyTransactionText(doc, res.tx.ops)).lines;
    expect(out[0]).toBe("        ||  '  |vb140  '  "); // |vb140 100% preserved!
    expect(out[1]).toBe('LV      ||1 2 3     5  6  ');
    expect(out[3]).toBe('/*lyr*/ ||*l|"一 二 三 五 六"|mf|rit.');
  });

  it('leaves aux marks and lyrics untouched when cascadeDelete setting is disabled', () => {
    const { doc, ast } = makeFixture();
    const res = buildGridDeleteTx(doc, ast, {
      kind: 'backspace',
      ranges: [{ line: 2, colStart: 2, colEnd: 3 }],
      prevCaret: { line: 2, col: 3 },
      nextCaret: { line: 2, col: 2 },
      cascadeDelete: false,
    });
    expect(res.removedAuxCount).toBe(0);
    expect(res.removedLyricCount).toBe(0);
    const out = splitDocLines(applyTransactionText(doc, res.tx.ops)).lines;
    expect(out[0]).toBe("        ||  '  |vb140  '  ");
    expect(out[1]).toBe('LV      ||1   3 4   5  6  ');
    expect(out[2]).toBe('        ||  +          -  ');
    expect(out[3]).toBe('/*lyr*/ ||*l|"一 二 三 四 五 六"|mf|rit.');
  });

  it('handles bare CJK lyric multi-slot deletion cleanly', () => {
    const r = removeLyricSlotsFromMusic('一二三四五', [1, 3]);
    expect(r.removedCount).toBe(2);
    expect(r.nextMusic).toBe('一三五');
  });
});

describe('v1.1 #2: Shift+Backspace ripple delete pulling subsequent columns & bare aux rows left', () => {
  it('pulls voice notes and owned bare aux marks left while locking |vb140 pipeSpan at its original column', () => {
    const { doc, ast } = makeFixture();
    // Shift+Backspace at col 3 -> excises col 2 ('2'), pulling cols 3..end left by 1
    const res = buildGridDeleteTx(doc, ast, {
      kind: 'ripple-backspace',
      ranges: [{ line: 2, colStart: 2, colEnd: 3 }],
      prevCaret: { line: 2, col: 3 },
      nextCaret: { line: 2, col: 2 },
      cascadeDelete: true,
    });
    expect(res.shiftedAuxCount).toBe(2); // "'"@13->12 on L1 and "-"@13->12 on L3
    expect(res.removedLyricCount).toBe(1);
    expect(res.preservedPipeCollision).toBe(false);
    const out = splitDocLines(applyTransactionText(doc, res.tx.ops)).lines;
    // Note '6' moved from col 13 -> col 12; both "'" (L1) and "-" (L3) moved from col 13 -> col 12!
    // Meanwhile |vb140 stayed locked at col 5..10!
    expect(out[1]).toBe('LV      ||1  3 4   5  6  ');
    expect(out[1].slice(10)[12]).toBe('6');
    expect(out[0].slice(10).slice(5, 11)).toBe('|vb140');
    expect(out[0].slice(10)[12]).toBe("'");
    expect(out[2].slice(10)[12]).toBe('-');
    expect(out[3]).toBe('/*lyr*/ ||*l|"一 三 四 五 六"|mf|rit.');
  });

  it('protects pipeSpans when a shifted bare aux mark would collide with a directive span without losing the mark', () => {
    const r = rippleShiftAuxMusicLeft("  '  |vb140+ ", [[5, 11]], [{ colStart: 0, colEnd: 1 }]);
    expect(r.preservedPipeCollision).toBe(true);
    expect(r.nextMusic.slice(5, 11)).toBe('|vb140');
    expect(r.nextMusic[1]).toBe("'");
    expect(r.nextMusic[11]).toBe('+');
  });

  it('planSafeRippleDeleteLine locks overlapping directives, absorbs trailing excess spaces, and guards separator spaces', () => {
    // 1) Overlapping |vb90 absorbs excess space before |vb120
    const p1 = planSafeRippleDeleteLine('        |vb90     |vb120', [[8, 13], [18, 24]], [{ colStart: 9, colEnd: 10 }], true);
    expect(p1.protectedUntouched).toBe(true);
    expect(p1.nextMusic).toBe('        |vb90    |vb120');
    expect(p1.effectiveDeletedRanges).toEqual([{ colStart: 13, colEnd: 14 }]);

    // 2) Guard against fusing adjacent tokens when only 1 space remains
    const p2 = planSafeRippleDeleteLine('Cmaj7 G7/B', [[0, 5], [6, 10]], [{ colStart: 5, colEnd: 6 }], true);
    expect(p2.protectedUntouched).toBe(true);
    expect(p2.nextMusic).toBe('Cmaj7 G7/B');
    expect(p2.effectiveDeletedRanges).toEqual([]);

    // 3) Guard against fusing |vb90 with bare aux mark "'" on an aux row
    const p3 = planSafeRippleDeleteLine("        |vb90 '", [[8, 13]], [{ colStart: 13, colEnd: 14 }], false);
    expect(p3.protectedUntouched).toBe(true);
    expect(p3.nextMusic).toBe("        |vb90 '");

    // 4) Multi-col selection spanning prefix + overlapping [135] keeps effectiveDeletedRanges in exact descending original coords
    const p4 = planSafeRippleDeleteLine('1   2   [135]   6', [[8, 13]], [{ colStart: 6, colEnd: 10 }], false);
    expect(p4.protectedUntouched).toBe(true);
    expect(p4.nextMusic).toBe('1   2 [135] 6');
    expect(p4.effectiveDeletedRanges).toEqual([
      { colStart: 13, colEnd: 15 },
      { colStart: 6, colEnd: 8 },
    ]);
  });

  it('supports multi-range Shift+Backspace selection on a single line right-to-left', () => {
    const { doc, ast } = makeFixture();
    // Excise [2, 3) and [10, 12) (removes '2' and '5 ')
    const res = buildGridDeleteTx(doc, ast, {
      kind: 'ripple-backspace',
      ranges: [
        { line: 2, colStart: 2, colEnd: 3 },
        { line: 2, colStart: 10, colEnd: 12 },
      ],
      prevCaret: { line: 2, col: 12 },
      nextCaret: { line: 2, col: 2 },
      cascadeDelete: true,
    });
    const out = splitDocLines(applyTransactionText(doc, res.tx.ops)).lines;
    // '6' was at col 13, shifted left by 1 + 2 = 3 -> col 10 (wait: col 10 on L1 is inside |vb140 [5,11), so L1 protects |vb140 while L3 '-' shifts cleanly to col 10!)
    expect(out[1].slice(10)[10]).toBe('6');
    expect(out[0].slice(10).slice(5, 11)).toBe('|vb140');
    expect(res.preservedPipeCollision).toBe(true);
    expect(out[2].slice(10)[10]).toBe('-');
    expect(out[3]).toBe('/*lyr*/ ||*l|"一 三 四 六"|mf|rit.');
  });
});

describe('v1.1 #6: contiguous pipe directive autocomplete without spaces', () => {
  it('completes trailing | directive inside contiguous |4/4|vb and replaces only the last | segment', () => {
    const items = getCompletions({
      lineText: '{ |4/4|vb }||',
      musicText: '|4/4|vb',
      col: 7,
      lineNo: 3,
      role: 'group_head',
      ast: null,
      instruments: null,
    });
    const vb = items.find((i) => i.insertText === '|vb120');
    expect(vb).toBeDefined();
    expect(vb!.replaceLen).toBe(3); // replaces only "|vb", preserving "|4/4"
  });
});
