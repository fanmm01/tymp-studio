import { describe, expect, it } from 'vitest';
import type { AstResponse } from '../../api/types';
import {
  buildAuxInsertTx,
  buildAuxPopTx,
  buildPasteVoiceBundleTx,
  copyVoiceBundle,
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
