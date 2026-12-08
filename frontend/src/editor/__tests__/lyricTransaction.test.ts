import { describe, expect, it } from 'vitest';
import type { AstResponse } from '../../api/types';
import { applyTransactionText, splitDocLines } from '../documentModel';
import { buildSetNoteLyricTx } from '../lyricTransaction';

function makeAst(lyricLines: number[], isAccomp = false): AstResponse {
  return {
    version: 1,
    parseMs: 1,
    headWidth: 10,
    works: [],
    timeSegs: [],
    groups: [],
    rows: [],
    voices: [
      {
        index: 0, id: 'LV', protoId: '', nameEn: 'Voice', nameZh: '主唱',
        line: 1, groupIdx: 0, workIdx: 0, isMelody: !isAccomp, isHarmony: false, isAccomp,
        program: 1, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4,
        auxAboveLines: [], auxBelowLines: [], lyricLines, notes: [],
      },
    ],
    chords: [],
    marks: [],
    directions: [],
    diagnostics: [],
  };
}

describe('lyricTransaction (Phase A zero-core-change)', () => {
  it('preserves external |mf direction marks byte-for-byte when replacing inside *l|"..."', () => {
    const doc = [
      'LV        ||1 2 3 4',
      '/*lyrics*/||*l|"你好" |mf *l|"世界"',
    ].join('\n');
    const r = buildSetNoteLyricTx(doc, makeAst([2]), {
      voiceLine: 1,
      targetSlot: 2,
      targetCol: 4,
      input: '明',
      mode: 'overwrite',
      gapStrategy: 'draft-sidecar',
    });
    expect(r.tx).not.toBeNull();
    const out = splitDocLines(applyTransactionText(doc, r.tx!.ops)).lines;
    expect(out[1]).toBe('/*lyrics*/||*l|"你好" |mf *l|"明界"');
  });

  it('supports ripple-insert shifting subsequent tokens cleanly', () => {
    const doc = [
      'LV        ||1 2 3',
      '/*lyrics*/||你世',
    ].join('\n');
    const r = buildSetNoteLyricTx(doc, makeAst([2]), {
      voiceLine: 1,
      targetSlot: 1,
      targetCol: 2,
      input: '好',
      mode: 'ripple-insert',
      gapStrategy: 'draft-sidecar',
    });
    const out = splitDocLines(applyTransactionText(doc, r.tx!.ops)).lines;
    expect(out[1]).toBe('/*lyrics*/||你好世');
  });

  it('auto-inserts /*lyrics*/|| row when absent and shifts @lN refs atomically', () => {
    const doc = [
      'LV        ||1 2 3',
      'PNO       ||1 3 5',
      'STR       ||@l2  ',
    ].join('\n');
    const r = buildSetNoteLyricTx(doc, makeAst([]), {
      voiceLine: 1,
      targetSlot: 0,
      targetCol: 0,
      input: '风',
      mode: 'overwrite',
      gapStrategy: 'draft-sidecar',
    });
    expect(r.tx).not.toBeNull();
    const out = splitDocLines(applyTransactionText(doc, r.tx!.ops)).lines;
    expect(out.length).toBe(4);
    expect(out[1]).toBe('/*lyrics*/||风');
    expect(out[3]).toBe('STR       ||@l3  ');
  });

  it('stores sparse leading-gap lyric as draft and auto-flushes when preceding slots fill in', () => {
    const doc = [
      'LV        ||1 2 3',
      '/*lyrics*/||',
    ].join('\n');
    // Step 1: type slot #2 before slots 0..1 exist -> saved as draft sidecar
    const r1 = buildSetNoteLyricTx(doc, makeAst([2]), {
      voiceLine: 1,
      targetSlot: 2,
      targetCol: 4,
      input: '光',
      mode: 'overwrite',
      gapStrategy: 'draft-sidecar',
    });
    expect(r1.tx).toBeNull();
    expect(r1.savedAsDraft?.text).toBe('光');
    expect(r1.nextDrafts).toHaveLength(1);

    // Step 2: type "星河" covering slots 0..1 -> auto-flushes draft "光" into slot 2!
    const r2 = buildSetNoteLyricTx(
      doc,
      makeAst([2]),
      {
        voiceLine: 1,
        targetSlot: 0,
        targetCol: 0,
        input: '星河',
        mode: 'overwrite',
        gapStrategy: 'draft-sidecar',
      },
      r1.nextDrafts
    );
    expect(r2.tx).not.toBeNull();
    expect(r2.flushedDraftCount).toBe(1);
    expect(r2.nextDrafts).toHaveLength(0);
    const out = splitDocLines(applyTransactionText(doc, r2.tx!.ops)).lines;
    expect(out[1]).toBe('/*lyrics*/||星河光');
  });

  it('rejects accomp voices per rule_0_3.txt:20', () => {
    const doc = 'PNO       ||1 2 3';
    const r = buildSetNoteLyricTx(doc, makeAst([], true), {
      voiceLine: 1,
      targetSlot: 0,
      targetCol: 0,
      input: '啊',
      mode: 'overwrite',
      gapStrategy: 'draft-sidecar',
    });
    expect(r.tx).toBeNull();
    expect(r.notice).toContain('伴奏');
  });
});
