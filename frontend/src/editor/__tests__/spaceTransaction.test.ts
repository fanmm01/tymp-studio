import { gridEdit, defaults, isPlayKey, type GridKeys, type EditKey } from '../gridKeys';
import { describe, expect, it } from 'vitest';
import type { AstResponse } from '../../api/types';
import { applyTransactionText } from '../documentModel';
import { buildSpaceTransaction } from '../spaceTransaction';

function makeFixture(): { content: string; ast: AstResponse } {
  const lines = [
    'Space Test by Tester',
    'instruments:Vocal,PNO',
    '#timestamp:|||   .   .   .   |   .   .   .   ',
    '{ |4/4 |=C }||        |vb90',
    'chords      ||Cmaj7   G7/B    Am7     F',
    '            ||        |s6',
    'melody >4   ||1   2   3   4   5   6',
    '            ||        \'',
    '/*lyrics*/  ||一二三四五六',
    'PNO >3      ||1       5       6       4',
    '}           ||        |ve',
    '{ |4/4 |=C }||',
    'melody >4   ||7   6   5   4',
    '}           ||',
  ];
  const content = lines.join('\n') + '\n';
  const ast: AstResponse = {
    version: 1,
    parseMs: 1,
    headWidth: 12,
    works: [{ index: 0, title: 'Space Test', author: 'Tester', maxCol: 32, maxMeasure: 2 }],
    timeSegs: [{ work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 120 }],
    groups: [
      { index: 0, work: 0, headLine: 4, tailLine: 11, accompSplitLine: -1 },
      { index: 1, work: 0, headLine: 12, tailLine: 14, accompSplitLine: -1 },
    ],
    rows: [
      { line: 3, role: 'timestamp', headLen: 12, groupIdx: -1, voiceIdx: -1, ownerVoiceIdx: -1, pipeSpans: [] },
      { line: 4, role: 'group_head', headLen: 12, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: -1, pipeSpans: [[8, 13]] },
      { line: 5, role: 'chord', headLen: 12, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: -1, pipeSpans: [] },
      { line: 6, role: 'aux', headLen: 12, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [[8, 11]] },
      { line: 7, role: 'numeric', headLen: 12, groupIdx: 0, voiceIdx: 0, ownerVoiceIdx: 0, pipeSpans: [] },
      { line: 8, role: 'aux', headLen: 12, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
      { line: 9, role: 'lyric', headLen: 12, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: 0, pipeSpans: [] },
      { line: 10, role: 'numeric', headLen: 12, groupIdx: 0, voiceIdx: 1, ownerVoiceIdx: 1, pipeSpans: [] },
      { line: 11, role: 'group_tail', headLen: 12, groupIdx: 0, voiceIdx: -1, ownerVoiceIdx: -1, pipeSpans: [[8, 11]] },
      { line: 12, role: 'group_head', headLen: 12, groupIdx: 1, voiceIdx: -1, ownerVoiceIdx: -1, pipeSpans: [] },
      { line: 13, role: 'numeric', headLen: 12, groupIdx: 1, voiceIdx: 2, ownerVoiceIdx: 2, pipeSpans: [] },
      { line: 14, role: 'group_tail', headLen: 12, groupIdx: 1, voiceIdx: -1, ownerVoiceIdx: -1, pipeSpans: [] },
    ],
    voices: [],
    chords: [],
    marks: [],
    directions: [],
    diagnostics: [],
  };
  return { content, ast };
}

describe('buildSpaceTransaction (v1.3 spacebar modes)', () => {
  it('insert-space shifts ONLY the active caret line', () => {
    const { content, ast } = makeFixture();
    const tx = buildSpaceTransaction(content, ast, { line: 7, col: 4 }, 'insert-space', 12);
    expect(tx.ops).toHaveLength(1);
    const text = applyTransactionText(content, tx.ops);
    const out = text.split('\n');
    expect(out[6]).toBe('melody >4   ||1    2   3   4   5   6');
    expect(out[3]).toBe('{ |4/4 |=C }||        |vb90');
    expect(out[4]).toBe('chords      ||Cmaj7   G7/B    Am7     F');
    expect(out[5]).toBe('            ||        |s6');
    expect(out[9]).toBe('PNO >3      ||1       5       6       4');
  });

  it('shift-group-all shifts group head, chords, all voices, aux directives & tail right 1 col, skipping #timestamp, lyrics & other groups', () => {
    const { content, ast } = makeFixture();
    const tx = buildSpaceTransaction(content, ast, { line: 7, col: 4 }, 'shift-group-all', 12);
    expect(tx.nextCaret).toEqual({ line: 7, col: 5 });
    const text = applyTransactionText(content, tx.ops);
    const out = text.split('\n');

    // Skipped: #timestamp (L3), lyrics (L9), Group 2 (L12-14)
    expect(out[2]).toBe('#timestamp:|||   .   .   .   |   .   .   .   ');
    expect(out[8]).toBe('/*lyrics*/  ||一二三四五六');
    expect(out[12]).toBe('melody >4   ||7   6   5   4');

    // Shifted: group head (|vb90), chord (Cmaj7 protected from split!), aux (|s6 & '), melody, PNO, group tail (|ve)
    expect(out[3]).toBe('{ |4/4 |=C }||         |vb90');
    expect(out[4]).toBe('chords      || Cmaj7   G7/B    Am7     F');
    expect(out[5]).toBe('            ||         |s6');
    expect(out[6]).toBe('melody >4   ||1    2   3   4   5   6');
    expect(out[7]).toBe("            ||         '");
    expect(out[9]).toBe('PNO >3      ||1        5       6       4');
    expect(out[10]).toBe('}           ||         |ve');
  });

  it('protects mid-pipeSpan directives (|vb90, |s6) and mid-chord tokens (G7/B) from being split', () => {
    const { content, ast } = makeFixture();
    // Caret col=10 is right inside |vb90 ([8,13]), G7/B (cols 8..12), and |s6 ([8,11])!
    const tx = buildSpaceTransaction(content, ast, { line: 7, col: 10 }, 'shift-group-all', 12);
    const text = applyTransactionText(content, tx.ops);
    const out = text.split('\n');

    expect(out[3]).toContain('|vb90');
    expect(out[3]).toBe('{ |4/4 |=C }||         |vb90');
    expect(out[4]).toContain('G7/B');
    expect(out[4]).toBe('chords      ||Cmaj7    G7/B    Am7     F');
    expect(out[5]).toContain('|s6');
    expect(out[5]).toBe('            ||         |s6');
    // Below aux row only has `'` at col 8 (trimmedLen=9 <= col 10): must NOT get trailing space!
    expect(out[7]).toBe("            ||        '");
  });
});

describe('paired editor keys', () => {
  const edit = (key: EditKey, col: number, keys: GridKeys = defaults) =>
    gridEdit({...makeFixture(), key, caret:{line:7,col}, keys, drafts:[], selections:[], cascade:true});
  it('moves without touching text even over notes or virtual columns', () => {
    for (const col of [0,4,5000]) {
      expect(edit('space',col).tx).toMatchObject({ops:[],nextCaret:{line:7,col:col+1}});
    }
    expect(edit('backspace',5000).tx?.nextCaret?.col).toBe(4996);
    expect(edit('backspace',5000,{...defaults,smart:false}).tx?.nextCaret?.col).toBe(4999);
    expect(edit('backspace',1).tx?.ops[0]).toMatchObject({insert:' ', start:0});
    expect(edit('space',0,{...defaults,space:'clear'}).tx?.ops[0]).toMatchObject({insert:' ', start:0});
  });
  it('moves a group once, protects directives without bouncing back, and leaves other groups untouched', () => {
    expect(edit('shiftSpace',6).tx!.ops.length).toBeGreaterThan(4);
    expect(edit('shiftSpace',6,{...defaults,scope:'line'}).tx!.ops).toHaveLength(1);

    // Deleting col 9 (caret at 10) overlaps |vb90 ([8,13)), G7/B ([8,12)), |s6 ([8,11)), |ve ([8,11)):
    // must NOT bounce back! Melody/PNO delete col 9, locked tokens stay intact at col 8,
    // and trailing chords (Am7, F) absorb 1 spare space after G7/B to stay column-aligned.
    const delOverDir = edit('shiftBackspace', 10);
    expect(delOverDir.tx).toBeTruthy();
    expect(delOverDir.warning).toBeTruthy();
    const afterOverDir = applyTransactionText(makeFixture().content, delOverDir.tx!.ops).split('\n');
    expect(afterOverDir[3]).toBe('{ |4/4 |=C }||        |vb90');
    expect(afterOverDir[4]).toBe('chords      ||Cmaj7   G7/B   Am7     F');
    expect(afterOverDir[5]).toBe('            ||        |s6');
    expect(afterOverDir[6]).toBe('melody >4   ||1   2   3  4   5   6');
    expect(afterOverDir[9]).toBe('PNO >3      ||1       5      6       4');
    expect(afterOverDir[10]).toBe('}           ||        |ve');
    expect(afterOverDir[12]).toBe('melody >4   ||7   6   5   4');

    const fixture = makeFixture();
    fixture.ast.voices = [{line:10,id:'PNO',groupIdx:0,lyricLines:[],auxAboveLines:[],auxBelowLines:[],
      notes:[{col:24,originKind:0,lyricSlot:-1}]}] as unknown as AstResponse['voices'];
    const result = gridEdit({...fixture,key:'shiftBackspace',keys:defaults,caret:{line:7,col:25},
      drafts:[],cascade:true,selections:[7,10].map(line=>({line,colStart:24,colEnd:25}))});
    expect(result.confirm).toContain('PNO');
    expect(result.tx!.ops.filter(x=>x.line===10)).toHaveLength(1);
    expect(result.tx!.ops.every(x=>x.line!==9 && x.line<12)).toBe(true);
  });

  it('allows repeated Shift+Backspace across |vb90 / |s6 / G7/B while keeping downstream tempo, chords & octave marks aligned', () => {
    const f = makeFixture();
    const lines = f.content.split('\n');
    lines[3] = '{ |4/4 |=C }||        |vb90     |vb120';
    lines[4] = 'chords      ||Cmaj7   G7/B      Am7';
    lines[5] = "            ||        |s6       '";
    lines[6] = 'melody >4   ||1   2   3   4     5';
    lines[9] = 'PNO >3      ||1       5         6';
    f.ast.rows[1].pipeSpans = [[8, 13], [18, 24]];
    let content = lines.join('\n');
    let col = 12;

    // Delete 4 columns one by one (cols 11, 10, 9, 8) right across |vb90, G7/B, |s6
    for (let i = 0; i < 4; i++) {
      const r = gridEdit({
        content,
        ast: f.ast,
        caret: { line: 7, col },
        keys: defaults,
        key: 'shiftBackspace',
        selections: [],
        drafts: [],
        cascade: true,
      });
      expect(r.tx).toBeTruthy();
      content = applyTransactionText(content, r.tx!.ops);
      col = r.tx!.nextCaret!.col;
    }

    const out = content.split('\n');
    // Note '5' moved from col 18 -> col 14; |vb120, Am7, aux "'", and PNO '6' ALL stayed aligned at col 14!
    // (Note '3' on melody and '5' on PNO at col 8 were both excised on the 4th press.)
    expect(out[6]).toBe('melody >4   ||1   2   4     5');
    expect(out[6].slice(14)[14]).toBe('5');
    expect(out[3]).toBe('{ |4/4 |=C }||        |vb90 |vb120');
    expect(out[3].slice(14).indexOf('|vb120')).toBe(14);
    expect(out[4]).toBe('chords      ||Cmaj7   G7/B  Am7');
    expect(out[4].slice(14).indexOf('Am7')).toBe(14);
    expect(out[5]).toBe("            ||        |s6   '");
    expect(out[5].slice(14)[14]).toBe("'");
    expect(out[9]).toBe('PNO >3      ||1             6');
    expect(out[9].slice(14)[14]).toBe('6');

    // A 5th press inside |vb90 when only 1 space remains between |vb90 and |vb120 must NOT fuse them!
    const tight = gridEdit({
      content,
      ast: { ...f.ast, rows: f.ast.rows.map((r) => (r.line === 4 ? { ...r, pipeSpans: [[8, 13], [14, 20]] } : r)) },
      caret: { line: 7, col: 10 },
      keys: defaults,
      key: 'shiftBackspace',
      selections: [],
      drafts: [],
      cascade: true,
    });
    expect(tight.tx).toBeTruthy();
    const afterTight = applyTransactionText(content, tight.tx!.ops).split('\n');
    expect(afterTight[3]).toBe('{ |4/4 |=C }||        |vb90 |vb120'); // >=1 separator space preserved!
    expect(afterTight[6]).toBe('melody >4   ||1   2   4    5');
  });

  it('allows direct Backspace / Delete / Shift+Backspace / Shift+Space typo correction inside |vbv, chords & [136] on the caret row while protecting sibling rows', () => {
    const f = makeFixture();
    const lines = f.content.split('\n');
    lines[3] = '{ |4/4 |=C }||        |vbv';
    lines[4] = 'chords      ||Cmaj7Am7G7/B    Am7     F';
    f.content = lines.join('\n');
    f.ast.rows[1].pipeSpans = [[8, 12]];

    // 1) Typing `|vbv` then pressing Backspace at col 12 erases typo `v` -> `|vb `
    const bsTypo = gridEdit({
      ...f,
      caret: { line: 4, col: 12 },
      keys: defaults,
      key: 'backspace',
      selections: [],
      drafts: [],
      cascade: true,
    });
    expect(bsTypo.tx).toBeTruthy();
    expect(bsTypo.warning).toBeUndefined();
    expect(applyTransactionText(f.content, bsTypo.tx!.ops).split('\n')[3]).toBe('{ |4/4 |=C }||        |vb ');
    expect(bsTypo.tx!.nextCaret).toEqual({ line: 4, col: 11 });

    // 2) Pressing Delete on `v` (col 11) also works directly
    const delTypo = gridEdit({
      ...f,
      caret: { line: 4, col: 11 },
      keys: defaults,
      key: 'delete',
      selections: [],
      drafts: [],
      cascade: true,
    });
    expect(delTypo.tx).toBeTruthy();
    expect(applyTransactionText(f.content, delTypo.tx!.ops).split('\n')[3]).toBe('{ |4/4 |=C }||        |vb ');

    // 3) Single-line Shift+Backspace on `|vbv` at col 12 deletes `v` -> `|vb`
    const lineRipple = gridEdit({
      ...f,
      caret: { line: 4, col: 12 },
      keys: { ...defaults, scope: 'line' },
      key: 'shiftBackspace',
      selections: [],
      drafts: [],
      cascade: true,
    });
    expect(lineRipple.tx).toBeTruthy();
    expect(applyTransactionText(f.content, lineRipple.tx!.ops).split('\n')[3]).toBe('{ |4/4 |=C }||        |vb');

    // 4) Group Shift+Backspace on `|vbv` at col 12 deletes `v` on caret row L4 while protecting sibling G7/B & |s6
    const groupRippleOnHead = gridEdit({
      ...f,
      caret: { line: 4, col: 12 },
      keys: defaults,
      key: 'shiftBackspace',
      selections: [],
      drafts: [],
      cascade: true,
    });
    expect(groupRippleOnHead.tx).toBeTruthy();
    const afterGroupHead = applyTransactionText(f.content, groupRippleOnHead.tx!.ops).split('\n');
    expect(afterGroupHead[3]).toBe('{ |4/4 |=C }||        |vb');
    expect(afterGroupHead[5]).toBe('            ||        |s6'); // sibling aux protected!

    // 5) Direct Shift+Space between joined chords `Cmaj7|Am7` splits them on caret row
    const splitChords = gridEdit({
      ...f,
      caret: { line: 5, col: 5 },
      keys: { ...defaults, scope: 'line' },
      key: 'shiftSpace',
      selections: [],
      drafts: [],
      cascade: true,
    });
    expect(splitChords.tx).toBeTruthy();
    expect(applyTransactionText(f.content, splitChords.tx!.ops).split('\n')[4]).toBe('chords      ||Cmaj7 Am7G7/B    Am7     F');

    // 6) Multi-row block Delete across L4 (|vbv) + L7 (melody) STILL protects L4's |vbv while clearing L7
    const blockClear = gridEdit({
      ...f,
      caret: { line: 7, col: 10 },
      keys: defaults,
      key: 'delete',
      selections: [
        { line: 4, colStart: 10, colEnd: 11 },
        { line: 7, colStart: 8, colEnd: 9 },
      ],
      drafts: [],
      cascade: true,
    });
    expect(blockClear.tx).toBeTruthy();
    expect(blockClear.warning).toBeTruthy();
    const afterBlock = applyTransactionText(f.content, blockClear.tx!.ops).split('\n');
    expect(afterBlock[3]).toBe('{ |4/4 |=C }||        |vbv'); // preserved in multi-row block!
    expect(afterBlock[6]).toBe('melody >4   ||1   2       4   5   6'); // melody cleared!
  });

  it('protects sibling voice [135] composite chord without false cross-voice delete confirmation', () => {
    const f = makeFixture();
    const lines = f.content.split('\n');
    lines[9] = 'PNO >3      ||1       [135]   6';
    f.content = lines.join('\n');
    f.ast.voices = [
      {
        line: 10,
        id: 'PNO',
        nameZh: '钢琴',
        groupIdx: 0,
        lyricLines: [],
        auxAboveLines: [],
        auxBelowLines: [],
        notes: [
          { col: 8, srcCol: 8, originKind: 0, lyricSlot: -1, isRest: false, tieStop: false },
          { col: 9, srcCol: 9, originKind: 0, lyricSlot: -1, isRest: false, tieStop: false },
        ],
      },
    ] as unknown as AstResponse['voices'];

    const res = gridEdit({
      ...f,
      caret: { line: 7, col: 10 },
      keys: defaults,
      key: 'shiftBackspace',
      selections: [],
      drafts: [],
      cascade: true,
    });
    expect(res.tx).toBeTruthy();
    expect(res.confirm).toBeUndefined(); // [135] was preserved untouched, not deleted!
    const out = applyTransactionText(f.content, res.tx!.ops).split('\n');
    expect(out[9]).toBe('PNO >3      ||1       [135]  6');
    expect(out[6]).toBe('melody >4   ||1   2   3  4   5   6');
  });

  it('does not bounce back voice-scope ripple delete/insert when an owned aux mark collides with a pipe directive', () => {
    const f = makeFixture();
    const lines = f.content.split('\n');
    lines[5] = "            ||  '  |vb140+ ";
    lines[6] = 'melody >4   ||1 2 3 4   5 6';
    f.content = lines.join('\n');
    f.ast.rows[3].pipeSpans = [[5, 11]];
    f.ast.voices = [
      { line: 7, groupIdx: 0, lyricLines: [9], auxAboveLines: [6], auxBelowLines: [8], notes: [] },
    ] as unknown as AstResponse['voices'];

    const delRes = gridEdit({
      ...f,
      caret: { line: 7, col: 1 },
      keys: { ...defaults, scope: 'voice' },
      key: 'shiftBackspace',
      selections: [],
      drafts: [],
      cascade: true,
    });
    expect(delRes.tx).toBeTruthy();
    expect(delRes.warning).toBeTruthy();
    const afterDel = applyTransactionText(f.content, delRes.tx!.ops).split('\n');
    expect(afterDel[6]).toBe('melody >4   || 2 3 4   5 6');
    expect(afterDel[5].slice(14).slice(5, 11)).toBe('|vb140');
    expect(afterDel[5].slice(14)[11]).toBe('+'); // kept in place instead of dropped or bouncing back!
  });
  it('pairs voice insertion and deletion without shifting the tempo directive', () => {
    const f = makeFixture();
    f.ast.voices = [{line:7,groupIdx:0,lyricLines:[9],auxAboveLines:[6],auxBelowLines:[8],notes:[]}] as unknown as AstResponse['voices'];
    const args = {...f,keys:{...defaults,scope:'voice' as const},selections:[],drafts:[],cascade:true};
    const right = gridEdit({...args,caret:{line:7,col:6},key:'shiftSpace'}).tx!;
    const content = applyTransactionText(f.content,right.ops);
    expect(content.split('\n')[7]).toContain("||         '");
    const left = gridEdit({...args,content,caret:right.nextCaret!,key:'shiftBackspace'}).tx!;
    expect(applyTransactionText(content,left.ops).trimEnd()).toEqual(f.content.trimEnd());
  });
  it('merges overlapping rectangles before insertion and relocates sparse drafts once', () => {
    const f = makeFixture();
    const selections = [{line:7,colStart:4,colEnd:6},{line:10,colStart:5,colEnd:7},{line:7,colStart:14,colEnd:15}];
    const tx = gridEdit({...f,keys:defaults,caret:{line:7,col:4},key:'shiftSpace',selections,
      drafts:[{voiceLine:7,col:16,slot:4,text:'词'}],cascade:true}).tx!;
    expect(tx.ops.filter(op=>op.line===7)).toMatchObject([{start:14,insert:' '},{start:4,insert:'   '}]);
    expect(tx.nextDrafts?.[0]).toMatchObject({col:20,slot:4});
    const content = applyTransactionText(f.content,tx.ops);
    expect(content.split('\n')[6]).toContain('||1      2   3   4');
  });
  it('never maps shifted space to playback', () => {
    const e = {key:' ',code:'Space',altKey:false,shiftKey:true,metaKey:false};
    expect(isPlayKey(e)).toBe(false);
    expect(isPlayKey({...e,altKey:true,shiftKey:false})).toBe(true);
    expect(isPlayKey({...e,key:'F5'})).toBe(true);
  });
});
