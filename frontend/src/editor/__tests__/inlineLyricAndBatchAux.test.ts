import { describe, expect, it } from 'vitest';
import type { AstNote, AstResponse } from '../../api/types';
import { applyTransactionText, splitDocLines } from '../documentModel';
import { inspectInlineLyricDraft, mapClickToLyricOffset } from '../lyricTokenizer';
import { buildInlineLyricCommitTx } from '../lyricTransaction';
import { buildBatchAuxInsertTx, buildBatchAuxPopTx } from '../auxTransaction';

const mkNote = (col: number, degree: number, midi: number, lyric: string, lyricSlot: number): AstNote => ({
  col,
  dur: 2,
  durNum: 0,
  durDen: 0,
  grpId: 0,
  grpOrd: 0,
  step: 'C',
  alter: 0,
  octave: 4,
  midi,
  degree,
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
  lyricSlot,
  originKind: 0,
  srcLine: 4,
  srcSym: 0,
  extraOct: 0,
  lyric,
  auxMarks: [],
});

const makeAst = (lyricLines: number[], auxAboveLines: number[] = [3]): AstResponse => ({
  version: 1,
  parseMs: 1,
  headWidth: 12,
  works: [{ index: 0, title: 'T', author: 'A', maxCol: 32, maxMeasure: 2 }],
  timeSegs: [{ work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 14, beats: 7, beatType: 8, accu: 2, fifths: 5, isMinor: false, tempo: 66 }],
  groups: [{ index: 0, work: 0, headLine: 2, tailLine: 6, accompSplitLine: 0 }],
  rows: [],
  voices: [
    {
      index: 0,
      id: 'V0',
      protoId: '',
      nameEn: 'Vocal',
      nameZh: '主唱',
      kind: 0,
      unpitched: 0,
      clef: 'G',
      transpose: 0,
      program: 53,
      line: 4,
      groupIdx: 0,
      workIdx: 0,
      isMelody: true,
      isHarmony: false,
      isAccomp: false,
      octaveBase: 4,
      auxAboveLines,
      auxBelowLines: [],
      lyricLines,
      notes: [
        mkNote(0, 5, 66, '不', 0),
        mkNote(2, 5, 67, '用', 1),
        mkNote(4, 4, 64, '在', 2),
        mkNote(6, 3, 63, '乎', 3),
        mkNote(8, 2, 61, '世', 4),
        mkNote(10, 2, 61, '界', 5),
        mkNote(12, 1, 59, '多', 6),
      ],
    },
  ],
  chords: [],
  marks: [],
  directions: [],
  diagnostics: [],
});

describe('inlineLyric & batchAux', () => {
  it('maps single-click X pixel to exact left/right character offset on bare and *l|"..." lyric lines', () => {
    const slots = [0, 1, 2, 3, 4, 5, 6].map((slot) => ({
      slot,
      col: slot * 2,
      leftX: 100 + slot * 30,
      rightX: 120 + slot * 30,
    }));
    // Bare: left half of '世' (slot 4: leftX=220, rightX=240) -> offset 4
    const mBareL = mapClickToLyricOffset('不用在乎世界多     ', 224, slots);
    expect(mBareL.mode).toBe('bare');
    expect(mBareL.editableText).toBe('不用在乎世界多');
    expect(mBareL.caretOffset).toBe(4);
    // Right half of '世' -> offset 5
    const mBareR = mapClickToLyricOffset('不用在乎世界多', 236, slots);
    expect(mBareR.caretOffset).toBe(5);

    // Control line with two *l|"..." segments and external |mf preserved
    const ctl = '*l|"不用在乎" |mf *l|"世界多"';
    const mCtl = mapClickToLyricOffset(ctl, 224, slots);
    expect(mCtl.mode).toBe('control');
    expect(mCtl.segmentIdx).toBe(1);
    expect(mCtl.segmentStartSlot).toBe(4);
    expect(mCtl.editableText).toBe('世界多');
    expect(mCtl.caretOffset).toBe(0);

    // Live draft inspector tracks active slot
    const live = inspectInlineLyricDraft('世界多', 1, 4);
    expect(live.activeSlot).toBe(5);
  });

  it('commits control segment edits preserving external |mf byte-for-byte & auto-creates missing lyric line shifting @lN', () => {
    const ctlDoc = [
      'Title by A',
      '{ |7/8 }    ||',
      '            ||',
      '>4          ||5 5 4 3 2 2 1',
      '/*lyrics*/  ||*l|"不用在乎" |mf *l|"世界多"',
      '}           ||',
    ].join('\n');
    const astCtl = makeAst([5]);
    const ctlMusic = '*l|"不用在乎" |mf *l|"世界多"';
    const slots = [0, 1, 2, 3, 4, 5, 6].map((slot) => ({
      slot,
      col: slot * 2,
      leftX: 100 + slot * 30,
      rightX: 120 + slot * 30,
    }));
    const mapped = mapClickToLyricOffset(ctlMusic, 224, slots);
    const res = buildInlineLyricCommitTx(ctlDoc, astCtl, {
      voiceLine: 4,
      lyricLine: 5,
      mode: mapped.mode,
      contentStart: mapped.contentStart,
      contentEnd: mapped.contentEnd,
      nextSegmentText: '天地宽',
      returnCaret: { line: 4, col: 8 },
    });
    expect(res.tx).not.toBeNull();
    const afterCtl = splitDocLines(applyTransactionText(ctlDoc, res.tx!.ops)).lines;
    expect(afterCtl[4]).toBe('/*lyrics*/  ||*l|"不用在乎" |mf *l|"天地宽"');

    // Missing lyric line -> inserts at L5 and shifts @l5 -> @l6
    const noLyrDoc = [
      'Title by A',
      '{ |7/8 }    ||',
      '            ||',
      '>4          ||5 5 4 3 2 2 1',
      '[           ||@l5',
      '}           ||',
    ].join('\n');
    const resNew = buildInlineLyricCommitTx(noLyrDoc, makeAst([]), {
      voiceLine: 4,
      lyricLine: -1,
      mode: 'bare',
      contentStart: 0,
      contentEnd: 0,
      nextSegmentText: '不用在乎世界多',
      returnCaret: { line: 4, col: 0 },
    });
    expect(resNew.tx).not.toBeNull();
    const afterNew = splitDocLines(applyTransactionText(noLyrDoc, resNew.tx!.ops)).lines;
    expect(afterNew[4]).toBe('/*lyrics*/  ||不用在乎世界多');
    expect(afterNew[5]).toBe('[           ||@l6');
  });

  it('batch AUX-INS insert & pop acts on note onset columns atomically', () => {
    const doc = [
      'Title by A',
      '{ |7/8 }    ||',
      '            ||',
      '>4          ||5 5 4 3 2 2 1',
      '}           ||',
    ].join('\n');
    const ast = makeAst([]);
    const { tx, count } = buildBatchAuxInsertTx(
      doc,
      [
        { line: 4, colStart: 0, colEnd: 3 }, // covers cols 0, 2 (2 notes)
        { line: 4, colStart: 8, colEnd: 9 }, // covers col 8 (1 note)
      ],
      "'",
      ast,
      { line: 4, col: 0 }
    );
    expect(count).toBe(3);
    const after = applyTransactionText(doc, tx!.ops);
    expect(splitDocLines(after).lines[2]).toBe("            ||' '     '");

    const popped = buildBatchAuxPopTx(
      after,
      [{ line: 4, colStart: 0, colEnd: 10 }],
      ast,
      { line: 4, col: 0 }
    );
    expect(popped.count).toBe(3);
    expect(splitDocLines(applyTransactionText(after, popped.tx!.ops)).lines[2].trimEnd()).toBe('            ||');
  });
});
