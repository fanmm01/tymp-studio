import { describe, expect, it } from 'vitest';
import { generateNewScoreText } from '../../api/backend';
import type { AstResponse } from '../../api/types';
import {
  buildAddAboveAuxRowTx,
  buildAuxInsertTx,
  buildAuxPopTx,
  buildEnsureBelowAuxRowTx,
  buildInsertAuxRowTx,
  buildPasteVoiceBundleTx,
  buildPreferAuxSuffixTx,
  canVoiceHaveBareBelowAux,
  copyVoiceBundle,
  formatJianpuAccidental,
  isBareBelowAuxLine,
  isProtectedInlineSuffixContext,
  keyRootAlter,
  noteSourceCol,
  resolveEditSuffixTargetCol,
  naturalTarget,
} from '../auxTransaction';
import { applyTransactionText, splitDocLines } from '../documentModel';

function makeAst(partial: Partial<AstResponse> = {}): AstResponse {
  return {
    version: 1,
    parseMs: 1,
    headWidth: 8,
    works: [],
    timeSegs: [],
    groups: [],
    rows: [],
    voices: [],
    chords: [],
    marks: [],
    directions: [],
    diagnostics: [],
    ...partial,
  };
}

describe('auxTransaction (AUX-INS mode)', () => {
  it('writes aux symbol into nearest empty above-aux row without touching numeric line', () => {
    const doc = [
      '        ||        ',
      'LV      ||6   5   ',
    ].join('\n');
    const ast = makeAst({
      voices: [
        {
          index: 0, id: 'LV', protoId: '', nameEn: 'Voice', nameZh: '主唱',
          line: 2, groupIdx: 0, workIdx: 0, isMelody: true, isHarmony: false, isAccomp: false,
          program: 1, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4,
          auxAboveLines: [1], auxBelowLines: [], lyricLines: [], notes: [],
        },
      ],
    });
    const tx = buildAuxInsertTx(doc, 2, 0, '.', ast);
    const out = applyTransactionText(doc, tx.ops);
    const lines = splitDocLines(out).lines;
    expect(lines[0]).toBe('        ||.       ');
    expect(lines[1]).toBe('LV      ||6   5   ');
    expect(tx.autoCreatedAuxLine).toBeUndefined();
  });

  it('auto-inserts a new blank aux row when occupied/inside pipe span and atomically shifts @lN refs', () => {
    const doc = [
      '        |||@[3-6-]',
      'LV      ||6   5   ',
      'HAR     ||@l2^-3  ',
    ].join('\n');
    const ast = makeAst({
      rows: [{ line: 1, role: 'aux', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [[0, 8]] }],
      voices: [
        {
          index: 0, id: 'LV', protoId: '', nameEn: 'Voice', nameZh: '主唱',
          line: 2, groupIdx: 0, workIdx: 0, isMelody: true, isHarmony: false, isAccomp: false,
          program: 1, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4,
          auxAboveLines: [1], auxBelowLines: [], lyricLines: [], notes: [],
        },
      ],
    });
    const tx = buildAuxInsertTx(doc, 2, 2, '.', ast);
    expect(tx.autoCreatedAuxLine).toBe(1);
    expect(tx.nextCaret).toEqual({ line: 3, col: 2 });
    const out = applyTransactionText(doc, tx.ops);
    const lines = splitDocLines(out).lines;
    expect(lines.length).toBe(4);
    expect(lines[0]).toBe('        ||  .');
    expect(lines[1]).toBe('        |||@[3-6-]');
    expect(lines[2]).toBe('LV      ||6   5   ');
    expect(lines[3]).toBe('HAR     ||@l3^-3  ');
  });

  it('pops topmost aux symbol LIFO and auto-collapses empty auto-created row restoring @lN', () => {
    const doc = [
      '        ||.  ',
      '        ||+  ',
      'LV      ||6  ',
      'HAR     ||@l3^-3',
    ].join('\n');
    const ast = makeAst({
      voices: [
        {
          index: 0, id: 'LV', protoId: '', nameEn: 'Voice', nameZh: '主唱',
          line: 3, groupIdx: 0, workIdx: 0, isMelody: true, isHarmony: false, isAccomp: false,
          program: 1, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4,
          auxAboveLines: [2, 1], // nearest first: L2 then L1
          auxBelowLines: [], lyricLines: [], notes: [],
        },
      ],
    });
    const tx = buildAuxPopTx(doc, 3, 0, ast, new Set([1]));
    expect(tx).not.toBeNull();
    const out = applyTransactionText(doc, tx!.ops);
    const lines = splitDocLines(out).lines;
    expect(lines.length).toBe(3);
    expect(lines[0]).toBe('        ||+  ');
    expect(lines[1]).toBe('LV      ||6  ');
    expect(lines[2]).toBe('HAR     ||@l2^-3');
  });

  it('copies and pastes voice bundle with linked aux slices (or digits-only)', () => {
    const doc = [
      '        ||. \' ',
      'LV      ||6 5     ',
    ].join('\n');
    const ast = makeAst({
      voices: [
        {
          index: 0, id: 'LV', protoId: '', nameEn: 'Voice', nameZh: '主唱',
          line: 2, groupIdx: 0, workIdx: 0, isMelody: true, isHarmony: false, isAccomp: false,
          program: 1, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4,
          auxAboveLines: [1], auxBelowLines: [], lyricLines: [], notes: [],
        },
      ],
    });
    const bundle = copyVoiceBundle(doc, 2, 0, 3, ast);
    expect(bundle.numericSlice).toBe('6 5');
    expect(bundle.auxAboveSlices).toEqual([". '"]);

    const txWith = buildPasteVoiceBundleTx(doc, 2, 4, bundle, true, ast);
    const outWith = splitDocLines(applyTransactionText(doc, txWith.ops)).lines;
    expect(outWith[0]).toBe("        ||. ' . '");
    expect(outWith[1]).toBe('LV      ||6 5 6 5 ');

    const txNo = buildPasteVoiceBundleTx(doc, 2, 4, bundle, false, ast);
    const outNo = splitDocLines(applyTransactionText(doc, txNo.ops)).lines;
    expect(outNo[0]).toBe("        ||. ' ");
    expect(outNo[1]).toBe('LV      ||6 5 6 5 ');
  });
});

describe('EDIT-mode default aux-suffix routing & movable-do accidentals', () => {
  it('routes suffix to existing free above-aux row right after typing a digit AND when caret sits on a digit', () => {
    const doc = [
      '        ||        ',
      'LV      ||%654    ',
    ].join('\n');
    const ast = makeAst({
      voices: [
        {
          index: 0, id: 'LV', protoId: '', nameEn: 'Voice', nameZh: '主唱',
          line: 2, groupIdx: 0, workIdx: 0, isMelody: true, isHarmony: false, isAccomp: false,
          program: 1, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4,
          auxAboveLines: [1], auxBelowLines: [], lyricLines: [], notes: [],
        },
      ],
    });

    // Case 1: just typed '6' at col 1, caret now at col 2 (sitting on '5')
    const targetJustTyped = resolveEditSuffixTargetCol('%654    ', 2, 1);
    expect(targetJustTyped).toBe(1);
    const tx1 = buildPreferAuxSuffixTx(doc, 2, 2, targetJustTyped, '-', ast);
    expect(tx1).not.toBeNull();
    expect(tx1!.nextCaret).toEqual({ line: 2, col: 2 }); // caret stays put
    const lines1 = splitDocLines(applyTransactionText(doc, tx1!.ops)).lines;
    expect(lines1.length).toBe(2); // NEVER inserts a new line
    expect(lines1[0]).toBe('        || -      ');
    expect(lines1[1]).toBe('LV      ||%654    ');

    // Case 2: clicked directly on '5' at col 2 (lastTypedNoteCol = null)
    const targetOnDigit = resolveEditSuffixTargetCol('%654    ', 2, null);
    expect(targetOnDigit).toBe(2);
    const tx2 = buildPreferAuxSuffixTx(lines1.join('\n'), 2, 2, targetOnDigit, "'", ast);
    expect(tx2).not.toBeNull();
    expect(tx2!.nextCaret).toEqual({ line: 2, col: 2 });
    const lines2 = splitDocLines(applyTransactionText(lines1.join('\n'), tx2!.ops)).lines;
    expect(lines2[0]).toBe("        || -'     ");

    // Case 3 (v1.1 #5): col 1 already occupied by '-' and no bare below-aux safe/present ->
    // stacks a new above-aux row instead of returning null / falling back to inline right-of-note!
    const txFull = buildPreferAuxSuffixTx(lines2.join('\n'), 2, 2, 1, "'", ast);
    expect(txFull).not.toBeNull();
    expect(txFull!.insertedRowSide).toBe('above');
    expect(txFull!.nextVoiceLine).toBe(3);
    expect(txFull!.nextCaret).toEqual({ line: 3, col: 2 });
    const lines3 = splitDocLines(applyTransactionText(lines2.join('\n'), txFull!.ops)).lines;
    expect(lines3.length).toBe(3);
    expect(lines3[0]).toBe("        || '");
    expect(lines3[1]).toBe("        || -'     ");
    expect(lines3[2]).toBe('LV      ||%654    ');
  });

  it('uses second existing free aux row when nearest aux row is occupied or inside pipeSpans, and creates new aux row when none exist', () => {
    const doc = [
      '        ||        ',
      '        |||@[3-6-]',
      'LV      ||6   5   ',
    ].join('\n');
    const ast = makeAst({
      rows: [{ line: 2, role: 'aux', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [[0, 8]] }],
      voices: [
        {
          index: 0, id: 'LV', protoId: '', nameEn: 'Voice', nameZh: '主唱',
          line: 3, groupIdx: 0, workIdx: 0, isMelody: true, isHarmony: false, isAccomp: false,
          program: 1, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4,
          auxAboveLines: [2, 1], // nearest first: L2 (pipeSpan) then L1 (free)
          auxBelowLines: [], lyricLines: [], notes: [],
        },
      ],
    });
    const tx = buildPreferAuxSuffixTx(doc, 3, 1, 0, '-', ast);
    expect(tx).not.toBeNull();
    const out = splitDocLines(applyTransactionText(doc, tx!.ops)).lines;
    expect(out.length).toBe(3);
    expect(out[0]).toBe('        ||-       ');

    // No aux rows at all (v1.1 #5) -> creates a new above-aux row rather than placing inline!
    const noAuxAst = makeAst({
      voices: [{ ...ast.voices[0], auxAboveLines: [] }],
    });
    const txNoAux = buildPreferAuxSuffixTx(doc, 3, 1, 0, '-', noAuxAst);
    expect(txNoAux).not.toBeNull();
    expect(txNoAux!.insertedRowSide).toBe('above');
    expect(txNoAux!.nextVoiceLine).toBe(4);
    const outNoAux = splitDocLines(applyTransactionText(doc, txNoAux!.ops)).lines;
    expect(outNoAux.length).toBe(4);
    expect(outNoAux[2]).toBe('        ||-');
    expect(outNoAux[3]).toBe('LV      ||6   5   ');
  });

  it('protects inline syntactic contexts ({...}, [...], (...), "...", @lN^±M, |dir, standalone stop -)', () => {
    expect(isProtectedInlineSuffixContext('{13', 3)).toBe(true);
    expect(isProtectedInlineSuffixContext('[~123', 1)).toBe(true);
    expect(isProtectedInlineSuffixContext('(1', 2)).toBe(true);
    expect(isProtectedInlineSuffixContext('"hello1', 7)).toBe(true);
    expect(isProtectedInlineSuffixContext('@l7^', 4)).toBe(true);
    expect(isProtectedInlineSuffixContext('|@[3', 4)).toBe(true);
    expect(isProtectedInlineSuffixContext('|s5', 2)).toBe(true);

    // Standalone '-' after space or mark name stays inline (§4.8 stop mark)
    expect(naturalTarget('7++  6',3,null)).toBe(0);
    expect(naturalTarget('7- 6',1,null)).toBe(0);
    expect(naturalTarget('|@[7-]',4,null)).toBe(-1);
    expect(resolveEditSuffixTargetCol('X   ', 4, null)).toBe(-1);
    expect(resolveEditSuffixTargetCol('@l7^', 4, null)).toBe(-1);
    expect(resolveEditSuffixTargetCol('{13', 3, 2)).toBe(-1);

    // Normal note right before space
    expect(resolveEditSuffixTargetCol('6   ', 1, null)).toBe(0);
    // Normal tuplet note
    expect(resolveEditSuffixTargetCol('%17-6', 5, 4)).toBe(4);
  });

  it('computes movable-do Jianpu accidentals across major/minor keys and noteSourceCol fallback', () => {
    expect(noteSourceCol({ col: 444, srcCol: 445 })).toBe(445);
    expect(noteSourceCol({ col: 4, srcCol: -1 })).toBe(-1);
    expect(noteSourceCol({ col: 10 })).toBe(10);

    // Key signature root alters
    expect(keyRootAlter(0, 'A')).toBe(0);
    expect(keyRootAlter(3, 'F')).toBe(1);   // A major: F#
    expect(keyRootAlter(-5, 'B')).toBe(-1); // Db major: Bb

    // Scale degree 6 (diatonic vs flattened 6- vs raised 6+) across keys:
    const cases: Array<{ key: string; fifths: number; step: string; diat: number }> = [
      { key: 'C/Am', fifths: 0, step: 'A', diat: 0 },
      { key: 'G/Em', fifths: 1, step: 'E', diat: 0 },
      { key: 'D', fifths: 2, step: 'B', diat: 0 },
      { key: 'A', fifths: 3, step: 'F', diat: 1 },
      { key: 'E', fifths: 4, step: 'C', diat: 1 },
      { key: 'F', fifths: -1, step: 'D', diat: 0 },
      { key: 'Bb', fifths: -2, step: 'G', diat: 0 },
      { key: 'Eb', fifths: -3, step: 'C', diat: 0 },
      { key: 'Db', fifths: -5, step: 'B', diat: -1 },
    ];
    for (const c of cases) {
      expect(formatJianpuAccidental({ degree: 6, step: c.step, alter: c.diat }, c.fifths), `${c.key} diatonic 6`).toBe('');
      expect(formatJianpuAccidental({ degree: 6, step: c.step, alter: c.diat - 1 }, c.fifths), `${c.key} 6-`).toBe('♭');
      expect(formatJianpuAccidental({ degree: 6, step: c.step, alter: c.diat + 1 }, c.fifths), `${c.key} 6+`).toBe('♯');
      expect(formatJianpuAccidental({ degree: 6, step: c.step, alter: c.diat - 2 }, c.fifths), `${c.key} 6--`).toBe('𝄫');
      expect(formatJianpuAccidental({ degree: 6, step: c.step, alter: c.diat + 2 }, c.fifths), `${c.key} 6++`).toBe('𝄪');
    }
    // Absolute pitch letter (degree 0) uses absolute alter
    expect(formatJianpuAccidental({ degree: 0, step: 'F', alter: 1 }, 3)).toBe('♯');
  });
});

describe('Dual-aux semantic split (octave↑ / accidental↓), spillover & extensible add-aux-row APIs', () => {
  it('routes octaves to above-aux and accidentals to below-aux, spilling over when preferred side is occupied', () => {
    const doc = [
      '        ||        ',
      'LV      ||6   5   ',
      '        ||        ',
      '/*lyr*/ ||啊  哦  ',
    ].join('\n');
    const ast = makeAst({
      rows: [
        { line: 1, role: 'blank', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 2, role: 'numeric', headLen: 8, groupIdx: 0, voiceIdx: 0, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 3, role: 'blank', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 4, role: 'lyric', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
      ],
      voices: [
        {
          index: 0, id: 'LV', protoId: '', nameEn: 'Voice', nameZh: '主唱',
          line: 2, groupIdx: 0, workIdx: 0, isMelody: true, isHarmony: false, isAccomp: false,
          program: 1, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4,
          auxAboveLines: [1], auxBelowLines: [3], lyricLines: [4], notes: [],
        },
      ],
    });

    // 1) Accidental '-' prefers below-aux (L3)
    const txFlat = buildPreferAuxSuffixTx(doc, 2, 1, 0, '-', ast);
    expect(txFlat?.auxSide).toBe('below');
    const doc1 = applyTransactionText(doc, txFlat!.ops);
    expect(splitDocLines(doc1).lines[2]).toBe('        ||-       ');

    // 2) Octave "'" prefers above-aux (L1) -> now col 0 has BOTH "'" above and "-" below!
    const txOct = buildPreferAuxSuffixTx(doc1, 2, 1, 0, "'", ast);
    expect(txOct?.auxSide).toBe('above');
    const doc2 = applyTransactionText(doc1, txOct!.ops);
    const l2 = splitDocLines(doc2).lines;
    expect(l2[0]).toBe("        ||'       ");
    expect(l2[2]).toBe('        ||-       ');

    // 3) Both sides full at col 0 (v1.1 #5) -> EDIT auto-stacks a new above-aux row instead of writing inline!
    const txThird = buildPreferAuxSuffixTx(doc2, 2, 1, 0, "'", ast);
    expect(txThird).not.toBeNull();
    expect(txThird!.insertedRowSide).toBe('above');
    expect(txThird!.nextVoiceLine).toBe(3);
    expect(txThird!.nextCaret).toEqual({ line: 3, col: 1 });
    const l3 = splitDocLines(applyTransactionText(doc2, txThird!.ops)).lines;
    expect(l3.length).toBe(5);
    expect(l3[0]).toBe("        ||'");
    expect(l3[1]).toBe("        ||'       ");
    expect(l3[2]).toBe('LV      ||6   5   ');
    expect(l3[3]).toBe('        ||-       ');

    // 4) Mutual spillover: col 4 gets "'" (above) then second "'" spills to below!
    const txOctA = buildPreferAuxSuffixTx(doc2, 2, 5, 4, "'", ast);
    expect(txOctA?.auxSide).toBe('above');
    const doc3 = applyTransactionText(doc2, txOctA!.ops);
    const txOctB = buildPreferAuxSuffixTx(doc3, 2, 5, 4, "'", ast);
    expect(txOctB?.auxSide).toBe('below');
    const l4 = splitDocLines(applyTransactionText(doc3, txOctB!.ops)).lines;
    expect(l4[0]).toBe("        ||'   '   ");
    expect(l4[2]).toBe("        ||-   '   ");
  });

  it('auto-inserts below-aux on legacy 3-row vocal score in AUX-INS when above-aux is full, shifts @lN, and pops cleanly', () => {
    const doc = [
      "        ||'       ",
      'LV      ||6   5   ',
      '/*lyr*/ ||啊  哦  ',
      'HAR     ||@l2^-3  ',
    ].join('\n');
    const ast = makeAst({
      rows: [
        { line: 1, role: 'aux', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 2, role: 'numeric', headLen: 8, groupIdx: 0, voiceIdx: 0, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 3, role: 'lyric', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 4, role: 'numeric', headLen: 8, groupIdx: 0, voiceIdx: 1, ownerVoiceIdx: 1, pipeSpans: [] },
      ],
      voices: [
        {
          index: 0, id: 'LV', protoId: '', nameEn: 'Voice', nameZh: '主唱',
          line: 2, groupIdx: 0, workIdx: 0, isMelody: true, isHarmony: false, isAccomp: false,
          program: 1, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4,
          auxAboveLines: [1], auxBelowLines: [], lyricLines: [3], notes: [],
        },
      ],
    });

    const tx = buildAuxInsertTx(doc, 2, 0, '-', ast);
    expect(tx.autoCreatedAuxLine).toBe(3); // inserted between LV (L2) and /*lyr*/ (L3 -> L4)!
    expect(tx.nextCaret).toEqual({ line: 2, col: 0 }); // voiceLine unshifted
    const out = applyTransactionText(doc, tx.ops);
    const lines = splitDocLines(out).lines;
    expect(lines.length).toBe(5);
    expect(lines[2]).toBe('        ||-');
    expect(lines[3]).toBe('/*lyr*/ ||啊  哦  ');
    expect(lines[4]).toBe('HAR     ||@l2^-3  '); // L2 < 3 so @l2 stays @l2!

    // Pop from below-aux collapses auto-created L3 cleanly
    const astAfter = makeAst({
      rows: [
        { line: 1, role: 'aux', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 2, role: 'numeric', headLen: 8, groupIdx: 0, voiceIdx: 0, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 3, role: 'aux', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 4, role: 'lyric', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
      ],
      voices: [{ ...ast.voices[0], auxBelowLines: [3], lyricLines: [4] }],
    });
    const popTx = buildAuxPopTx(out, 2, 0, astAfter, new Set([3]));
    expect(popTx).not.toBeNull();
    const popped = splitDocLines(applyTransactionText(out, popTx!.ops)).lines;
    expect(popped.length).toBe(4);
    expect(popped[0]).toBe("        ||'       ");
    expect(popped[2]).toBe('/*lyr*/ ||啊  哦  ');
  });

  it('guards non-bounded backslash below-aux rows and supports extensible buildAddAboveAuxRowTx / buildEnsureBelowAuxRowTx / copy-paste', () => {
    // Voice 1 (L2) followed directly by Voice 2 (L4) with L3 between them (no lyric barrier)
    const twoVoiceAst = makeAst({
      rows: [
        { line: 1, role: 'blank', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 2, role: 'numeric', headLen: 8, groupIdx: 0, voiceIdx: 0, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 3, role: 'aux', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [[0, 6]] },
        { line: 4, role: 'numeric', headLen: 8, groupIdx: 0, voiceIdx: 1, ownerVoiceIdx: 1, pipeSpans: [] },
        { line: 5, role: 'group_tail', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: -1, pipeSpans: [] },
      ],
      voices: [
        {
          index: 0, id: 'PNO', protoId: 'PNO', nameEn: 'Piano', nameZh: '钢琴',
          line: 2, groupIdx: 0, workIdx: 0, isMelody: false, isHarmony: false, isAccomp: true,
          program: 1, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4,
          auxAboveLines: [1], auxBelowLines: [3], lyricLines: [], notes: [],
        },
        {
          index: 1, id: 'STR', protoId: 'STR', nameEn: 'Strings', nameZh: '弦乐',
          line: 4, groupIdx: 0, workIdx: 0, isMelody: false, isHarmony: false, isAccomp: true,
          program: 49, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4,
          auxAboveLines: [], auxBelowLines: [], lyricLines: [], notes: [],
        },
      ],
    });
    expect(isBareBelowAuxLine(twoVoiceAst, twoVoiceAst.voices[0], 3)).toBe(false);
    expect(canVoiceHaveBareBelowAux(twoVoiceAst, twoVoiceAst.voices[0])).toBe(false);
    // Last voice (STR) IS bounded below by group end -> can have bare below-aux!
    expect(canVoiceHaveBareBelowAux(twoVoiceAst, twoVoiceAst.voices[1])).toBe(true);

    // Extensible buildAddAboveAuxRowTx & buildInsertAuxRowTx (+2 above rows shifting @l2 -> @l4)
    const doc = [
      '        ||        ',
      'LV      ||6   5   ',
      '/*lyr*/ ||啊  哦  ',
      'HAR     ||@l2^-3  ',
    ].join('\n');
    const vocalAst = makeAst({
      rows: [
        { line: 1, role: 'blank', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 2, role: 'numeric', headLen: 8, groupIdx: 0, voiceIdx: 0, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 3, role: 'lyric', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 4, role: 'numeric', headLen: 8, groupIdx: 0, voiceIdx: 1, ownerVoiceIdx: 1, pipeSpans: [] },
      ],
      voices: [
        {
          index: 0, id: 'LV', protoId: '', nameEn: 'Voice', nameZh: '主唱',
          line: 2, groupIdx: 0, workIdx: 0, isMelody: true, isHarmony: false, isAccomp: false,
          program: 1, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4,
          auxAboveLines: [1], auxBelowLines: [], lyricLines: [3], notes: [],
        },
      ],
    });
    const addAboveTx = buildAddAboveAuxRowTx(doc, 2, vocalAst, 1, 0, false);
    expect(addAboveTx).not.toBeNull();
    const afterAbove = splitDocLines(applyTransactionText(doc, addAboveTx!.ops)).lines;
    expect(afterAbove.length).toBe(5);
    expect(afterAbove[4]).toBe('HAR     ||@l3^-3  ');

    const addAbove2Tx = buildInsertAuxRowTx(doc, 2, vocalAst, { side: 'above', count: 2, caretCol: 0 });
    expect(addAbove2Tx!.nextCaret).toEqual({ line: 4, col: 0 });
    const afterAbove2 = splitDocLines(applyTransactionText(doc, addAbove2Tx!.ops)).lines;
    expect(afterAbove2.length).toBe(6);
    expect(afterAbove2[5]).toBe('HAR     ||@l4^-3  ');

    const ensureBelowTx = buildEnsureBelowAuxRowTx(doc, 2, vocalAst, 0);
    expect(ensureBelowTx).not.toBeNull();
    const afterBelow = splitDocLines(applyTransactionText(doc, ensureBelowTx!.ops)).lines;
    expect(afterBelow.length).toBe(5);
    expect(afterBelow[2]).toBe('        ||');
    expect(afterBelow[3]).toBe('/*lyr*/ ||啊  哦  ');

    // Copy & paste bundle preserves BOTH above-aux and below-aux slices
    const dualDoc = [
      "        ||' .     ",
      'LV      ||6 5     ',
      '        ||- +     ',
      '/*lyr*/ ||啊哦    ',
    ].join('\n');
    const dualAst = makeAst({
      rows: [
        { line: 1, role: 'aux', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 2, role: 'numeric', headLen: 8, groupIdx: 0, voiceIdx: 0, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 3, role: 'aux', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 4, role: 'lyric', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
      ],
      voices: [{ ...vocalAst.voices[0], auxAboveLines: [1], auxBelowLines: [3], lyricLines: [4] }],
    });
    const b = copyVoiceBundle(dualDoc, 2, 0, 3, dualAst);
    expect(b.auxAboveSlices).toEqual(["' ."]);
    expect(b.auxBelowSlices).toEqual(['- +']);
    const pTx = buildPasteVoiceBundleTx(dualDoc, 2, 4, b, true, dualAst);
    const pLines = splitDocLines(applyTransactionText(dualDoc, pTx.ops)).lines;
    expect(pLines[0]).toBe("        ||' . ' . ");
    expect(pLines[1]).toBe('LV      ||6 5 6 5 ');
    expect(pLines[2]).toBe('        ||- + - + ');

    // generateNewScoreText emits 4-row vocal default & honors aboveAuxRows: 2
    const tpl1 = generateNewScoreText({ title: 'T', author: 'A', harmonies: 1 });
    expect(tpl1).toContain('/*LV.pitch range of 1st note:*/ >4');
    const tplLines1 = splitDocLines(tpl1).lines;
    const lvIdx1 = tplLines1.findIndex((l) => l.includes('/*LV.'));
    expect(tplLines1[lvIdx1 + 1].trim()).toBe('||');
    expect(tplLines1[lvIdx1 + 2]).toContain('/*lyrics*/');

    const tpl2 = generateNewScoreText({ title: 'T', author: 'A', harmonies: 0, aboveAuxRows: 2 });
    const tplLines2 = splitDocLines(tpl2).lines;
    const lvIdx2 = tplLines2.findIndex((l) => l.includes('/*LV.'));
    expect(tplLines2[lvIdx2 - 1].trim()).toBe('||');
    expect(tplLines2[lvIdx2 - 2].trim()).toBe('||');
    expect(tplLines2[lvIdx2 + 1].trim()).toBe('||');
    expect(tplLines2[lvIdx2 + 2]).toContain('/*lyrics*/');
  });

  it('v1.1 #1 & #5: legacy 3-row vocal file auto-inserts below-aux when above-aux is full, then stacks above-aux on 3rd suffix, shifting @lN', () => {
    const legacyDoc = [
      "        ||'       ",
      'LV      ||6   5   ',
      '/*lyr*/ ||啊  哦  ',
      'HAR     ||@l2^-3  ',
    ].join('\n');
    const legacyAst = makeAst({
      rows: [
        { line: 1, role: 'aux', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 2, role: 'numeric', headLen: 8, groupIdx: 0, voiceIdx: 0, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 3, role: 'lyric', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 4, role: 'numeric', headLen: 8, groupIdx: 0, voiceIdx: 1, ownerVoiceIdx: 1, pipeSpans: [] },
      ],
      voices: [
        {
          index: 0, id: 'LV', protoId: '', nameEn: 'Voice', nameZh: '主唱',
          line: 2, groupIdx: 0, workIdx: 0, isMelody: true, isHarmony: false, isAccomp: false,
          program: 1, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4,
          auxAboveLines: [1], auxBelowLines: [], lyricLines: [3], notes: [],
        },
      ],
    });

    // Step 1: above-aux L1 col 0 already holds "'" -> typing "-" in EDIT mode inserts bare below-aux at L3!
    const txBelow = buildPreferAuxSuffixTx(legacyDoc, 2, 1, 0, '-', legacyAst);
    expect(txBelow).not.toBeNull();
    expect(txBelow!.auxSide).toBe('below');
    expect(txBelow!.insertedRowSide).toBe('below');
    expect(txBelow!.insertedAt).toBe(3);
    expect(txBelow!.nextVoiceLine).toBe(2);
    expect(txBelow!.nextCaret).toEqual({ line: 2, col: 1 });
    const docAfterBelow = applyTransactionText(legacyDoc, txBelow!.ops);
    const linesAfterBelow = splitDocLines(docAfterBelow).lines;
    expect(linesAfterBelow.length).toBe(5);
    expect(linesAfterBelow[0]).toBe("        ||'       ");
    expect(linesAfterBelow[1]).toBe('LV      ||6   5   ');
    expect(linesAfterBelow[2]).toBe('        ||-');
    expect(linesAfterBelow[3]).toBe('/*lyr*/ ||啊  哦  ');
    expect(linesAfterBelow[4]).toBe('HAR     ||@l2^-3  ');

    // Step 2: now both L1 (above) and L3 (below) are occupied at col 0 -> 3rd suffix "'" stacks a new above-aux at L1 & shifts @l2 -> @l3!
    const astAfterBelow = makeAst({
      rows: [
        { line: 1, role: 'aux', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 2, role: 'numeric', headLen: 8, groupIdx: 0, voiceIdx: 0, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 3, role: 'aux', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 4, role: 'lyric', headLen: 8, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
        { line: 5, role: 'numeric', headLen: 8, groupIdx: 0, voiceIdx: 1, ownerVoiceIdx: 1, pipeSpans: [] },
      ],
      voices: [{ ...legacyAst.voices[0], auxBelowLines: [3], lyricLines: [4] }],
    });
    const txAbove2 = buildPreferAuxSuffixTx(docAfterBelow, 2, 1, 0, "'", astAfterBelow);
    expect(txAbove2).not.toBeNull();
    expect(txAbove2!.insertedRowSide).toBe('above');
    expect(txAbove2!.nextVoiceLine).toBe(3);
    expect(txAbove2!.nextCaret).toEqual({ line: 3, col: 1 });
    const linesAfterAbove2 = splitDocLines(applyTransactionText(docAfterBelow, txAbove2!.ops)).lines;
    expect(linesAfterAbove2.length).toBe(6);
    expect(linesAfterAbove2[0]).toBe("        ||'");
    expect(linesAfterAbove2[1]).toBe("        ||'       ");
    expect(linesAfterAbove2[2]).toBe('LV      ||6   5   ');
    expect(linesAfterAbove2[3]).toBe('        ||-');
    expect(linesAfterAbove2[5]).toBe('HAR     ||@l3^-3  ');
  });
});
