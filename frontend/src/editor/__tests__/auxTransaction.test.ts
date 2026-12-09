import { describe, expect, it } from 'vitest';
import type { AstResponse } from '../../api/types';
import {
  buildAuxInsertTx,
  buildAuxPopTx,
  buildPasteVoiceBundleTx,
  buildPreferAuxSuffixTx,
  copyVoiceBundle,
  formatJianpuAccidental,
  isProtectedInlineSuffixContext,
  keyRootAlter,
  noteSourceCol,
  resolveEditSuffixTargetCol,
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

    // Case 3: col 1 already occupied by '-' and no 2nd aux row -> returns null (caller falls back to inline write)
    const txFull = buildPreferAuxSuffixTx(lines2.join('\n'), 2, 2, 1, "'", ast);
    expect(txFull).toBeNull();
  });

  it('uses second existing free aux row when nearest aux row is occupied or inside pipeSpans, and falls back when none exist', () => {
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

    // No aux rows at all -> null (inline fallback)
    const noAuxAst = makeAst({
      voices: [{ ...ast.voices[0], auxAboveLines: [] }],
    });
    expect(buildPreferAuxSuffixTx(doc, 3, 1, 0, '-', noAuxAst)).toBeNull();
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
