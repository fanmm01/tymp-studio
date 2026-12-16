import { describe, expect, it, vi } from 'vitest';
import { buildMultiRowPasteBundleTx, type VoiceClipboardBundle } from '../editor/auxTransaction';
import { buildGridDeleteTx, planSafeRippleDeleteLine } from '../editor/deleteTransaction';
import { applyTransactionText } from '../editor/documentModel';
import { gridEdit, type GridKeys } from '../editor/gridKeys';
import { buildSetNoteLyricTx } from '../editor/lyricTransaction';
import { buildRowTextEditTx } from '../editor/rowTextEdit';
import { APP_BUNDLE_VERSION, checkForAppUpdate } from '../platform/appUpdater';
import { openExternalHttpsUrl } from '../platform/mobileBridge';
import { LocalWasmBackend } from '../api/localWasmBackend';
import { HybridSyncBackend } from '../api/hybridSyncBackend';
import { localWorkspace } from '../storage/opfsStore';
import { engineController } from '../api/client';
import type { AstResponse, SparseLyricDraft } from '../api/types';

function makeRow(line: number, role: AstResponse['rows'][0]['role'], voiceIdx = -1, pipeSpans: [number, number][] = []): AstResponse['rows'][0] {
  return { line, role, headLen: 6, groupIdx: 0, voiceIdx, ownerVoiceIdx: voiceIdx, pipeSpans };
}

function makeMinimalAst(lines: string[], overrides: Partial<AstResponse> = {}): AstResponse {
  return {
    version: 1,
    parseMs: 0,
    headWidth: 6,
    works: [{ index: 0, title: 'T', author: '', maxCol: 32, maxMeasure: 2 }],
    groups: [{ index: 0, work: 0, headLine: 2, tailLine: lines.length, accompSplitLine: 0 }],
    timeSegs: [{ work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 120 }],
    rows: lines.map((_, idx) => makeRow(idx + 1, 'meta')),
    voices: [],
    chords: [],
    marks: [],
    directions: [],
    diagnostics: [],
    ...overrides,
  };
}

describe('v1.4.4 frontend editor, sync, updater & platform regressions', () => {
  it('P1-16: engineController.upsertProfile defaults to activate: false so pinging non-active node never hijacks activeServerId', async () => {
    const p1 = await engineController.upsertProfile(
      { id: 'node-a', name: 'Node A', url: 'https://a.example.com', authKind: 'none', useWasmAccel: true },
      undefined,
      { activate: true }
    );
    expect(engineController.getSettings().activeServerId).toBe(p1.id);

    // Default upsertProfile (like handlePing updating latency) MUST NOT switch activeServerId!
    await engineController.upsertProfile({
      id: 'node-b',
      name: 'Node B',
      url: 'https://b.example.com',
      authKind: 'none',
      useWasmAccel: true,
      lastPingMs: 25,
    });
    expect(engineController.getSettings().activeServerId).toBe('node-a');
  });

  it('P1-18: voice-scope Shift+Space protects colliding adjacent aux symbols without overwriting', () => {
    const doc = [
      'Title',
      '{ |4/4 |=C }||',
      '      ||    .\'|vb120',
      '   >4 ||1   2 3   4 ',
      '     }||',
    ].join('\n');
    const ast = makeMinimalAst(doc.split('\n'), {
      rows: [
        makeRow(1, 'meta'),
        makeRow(2, 'group_head'),
        makeRow(3, 'aux', 0, [[6, 12]]),
        makeRow(4, 'numeric', 0),
        makeRow(5, 'group_tail'),
      ],
      voices: [
        {
          index: 0, id: 'V1', protoId: '', nameEn: 'V', nameZh: 'V', line: 4, groupIdx: 0, workIdx: 0,
          isMelody: true, isHarmony: false, isAccomp: false, program: 1, kind: 0, unpitched: 0,
          clef: 'G', transpose: 0, octaveBase: 4, auxAboveLines: [3], auxBelowLines: [], lyricLines: [], notes: [],
        },
      ],
    });
    const keys: GridKeys = {
      space: 'clear', shiftSpace: 'ripple', backspace: 'clear', shiftBackspace: 'ripple',
      scope: 'voice', smart: false, confirm: false,
    };
    const res = gridEdit({ content: doc, ast, caret: { line: 4, col: 0 }, selections: [], key: 'shiftSpace', keys, cascade: true, drafts: [] });
    expect(res.tx).toBeTruthy();
    const after = applyTransactionText(doc, res.tx!.ops).split('\n');
    // Both `.` (col 4) and `'` (col 5) must survive intact before `|vb120`!
    expect(after[2]).toContain(".'|vb120");
    expect(res.warning).toBeTruthy();
  });

  it('P1-19: buildGridDeleteTx passes effectiveLineRanges (not raw rangesDesc) to owned aux rows', () => {
    const doc = [
      'Title',
      '{ |4/4 |=C }||',
      "      ||    '   .   ",
      '   >4 |||s6 1   2   ',
      '     }||',
    ].join('\n');
    const ast = makeMinimalAst(doc.split('\n'), {
      rows: [
        makeRow(1, 'meta'),
        makeRow(2, 'group_head'),
        makeRow(3, 'aux', 0),
        makeRow(4, 'numeric', 0, [[0, 3]]),
        makeRow(5, 'group_tail'),
      ],
      voices: [
        {
          index: 0, id: 'V1', protoId: '', nameEn: 'V', nameZh: 'V', line: 4, groupIdx: 0, workIdx: 0,
          isMelody: true, isHarmony: false, isAccomp: false, program: 1, kind: 0, unpitched: 0,
          clef: 'G', transpose: 0, octaveBase: 4, auxAboveLines: [3], auxBelowLines: [], lyricLines: [], notes: [],
        },
      ],
    });
    // Protect |s6 on line 4 and delete col 1 (inside |s6, with only 1 separator space before `1` -> 0 cols actually deleted!).
    const protectedLines = new Map([[4, { spans: [[0, 3] as [number, number]], preserveTokenGap: false }]]);
    const res = buildGridDeleteTx(doc, ast, {
      kind: 'ripple-backspace',
      ranges: [{ line: 4, colStart: 1, colEnd: 2 }],
      prevCaret: { line: 4, col: 1 },
      nextCaret: { line: 4, col: 1 },
      cascadeDelete: true,
      shiftOwnedAux: true,
      protectedLines,
    });
    const after = applyTransactionText(doc, res.tx.ops).split('\n');
    // Line 4 stayed unchanged (`|s6 1   2   `), so line 3's `'` at col 4 MUST stay at col 4 (not shifted to col 3)!
    expect(after[3]).toBe('   >4 |||s6 1   2   ');
    expect(after[2]).toBe("      ||    '   .   ");
  });

  it('P1-20 & P1-21: multi-range draft col shift uses immutable original col & planSafeRippleDeleteLine separates erased vs shifted ranges in original coords', () => {
    // P1-21(a): separator-replacement branch (`Am71234Dm7`, deleting [3, 7) -> `Am7 Dm7`)
    const pSep = planSafeRippleDeleteLine('Am71234Dm7', [[0, 3], [7, 10]], [{ colStart: 3, colEnd: 7 }], true);
    expect(pSep.nextMusic).toBe('Am7 Dm7');
    expect(pSep.erasedRanges).toEqual([{ colStart: 3, colEnd: 7 }]);
    expect(pSep.effectiveDeletedRanges).toEqual([{ colStart: 3, colEnd: 6 }]);

    // P1-21(b): multi-range absorption never emits overlapping coordinates
    const pMulti = planSafeRippleDeleteLine('|vb90   1   2', [[0, 5]], [{ colStart: 6, colEnd: 8 }, { colStart: 1, colEnd: 3 }], false);
    const ranges = pMulti.effectiveDeletedRanges;
    for (let i = 1; i < ranges.length; i++) {
      // Strictly descending disjoint intervals: prev.colStart >= cur.colEnd
      expect(ranges[i - 1].colStart).toBeGreaterThanOrEqual(ranges[i].colEnd);
    }

    // P1-20: multi-range ripple delete on one line shifts sparse draft col=10 by 4 -> col=6 (not 8!)
    const doc = [
      'Title',
      '{ |4/4 |=C }||',
      '   >4 ||1 2 3 4 5 6 ',
      '     }||',
    ].join('\n');
    const ast = makeMinimalAst(doc.split('\n'), {
      rows: [
        makeRow(1, 'meta'),
        makeRow(2, 'group_head'),
        makeRow(3, 'numeric', 0),
        makeRow(4, 'group_tail'),
      ],
      voices: [
        {
          index: 0, id: 'V1', protoId: '', nameEn: 'V', nameZh: 'V', line: 3, groupIdx: 0, workIdx: 0,
          isMelody: true, isHarmony: false, isAccomp: false, program: 1, kind: 0, unpitched: 0,
          clef: 'G', transpose: 0, octaveBase: 4, auxAboveLines: [], auxBelowLines: [], lyricLines: [], notes: [],
        },
      ],
    });
    const drafts: SparseLyricDraft[] = [{ voiceLine: 3, slot: 5, col: 10, text: '风' }];
    const keys: GridKeys = {
      space: 'clear', shiftSpace: 'ripple', backspace: 'clear', shiftBackspace: 'ripple',
      scope: 'voice', smart: false, confirm: false,
    };
    const res = gridEdit({
      content: doc,
      ast,
      caret: { line: 3, col: 2 },
      selections: [
        { line: 3, colStart: 2, colEnd: 4 },
        { line: 3, colStart: 8, colEnd: 10 },
      ],
      key: 'shiftBackspace',
      keys,
      cascade: false,
      drafts,
    });
    expect(res.tx?.nextDrafts?.[0].col).toBe(6);
  });

  it('P1-23: buildMultiRowPasteBundleTx restores BOTH auxAboveSlices and auxBelowSlices', () => {
    const doc = [
      'Title',
      '{ |4/4 |=C }||',
      '      ||            ',
      '   >4 ||1   2   3   ',
      '      ||            ',
      '   *l ||"一 二 三"   ',
      '      ||            ',
      '   >3 ||4   5   6   ',
      '      ||            ',
      '   *l ||"四 五 六"   ',
      '     }||',
    ].join('\n');
    const ast = makeMinimalAst(doc.split('\n'), {
      rows: [
        makeRow(1, 'meta'),
        makeRow(2, 'group_head'),
        makeRow(3, 'aux', 0),
        makeRow(4, 'numeric', 0),
        makeRow(5, 'aux', 0),
        makeRow(6, 'lyric', 0),
        makeRow(7, 'aux', 1),
        makeRow(8, 'numeric', 1),
        makeRow(9, 'aux', 1),
        makeRow(10, 'lyric', 1),
        makeRow(11, 'group_tail'),
      ],
      voices: [
        {
          index: 0, id: 'V1', protoId: '', nameEn: 'V1', nameZh: 'V1', line: 4, groupIdx: 0, workIdx: 0,
          isMelody: true, isHarmony: false, isAccomp: false, program: 1, kind: 0, unpitched: 0,
          clef: 'G', transpose: 0, octaveBase: 4, auxAboveLines: [3], auxBelowLines: [5], lyricLines: [6], notes: [],
        },
        {
          index: 1, id: 'V2', protoId: '', nameEn: 'V2', nameZh: 'V2', line: 8, groupIdx: 0, workIdx: 0,
          isMelody: false, isHarmony: true, isAccomp: false, program: 1, kind: 0, unpitched: 0,
          clef: 'G', transpose: 0, octaveBase: 3, auxAboveLines: [7], auxBelowLines: [9], lyricLines: [10], notes: [],
        },
      ],
    });
    const cb: VoiceClipboardBundle = {
      kind: 'tymp-voice-bundle',
      width: 4,
      numericSlice: '6   ',
      auxAboveSlices: ["'   "],
      auxBelowSlices: ['+   '],
      multiRows: [
        { rowOffset: 0, colOffset: 0, bundle: { kind: 'tymp-voice-bundle', width: 4, numericSlice: '6   ', auxAboveSlices: ["'   "], auxBelowSlices: ['+   '] } },
        { rowOffset: 1, colOffset: 0, bundle: { kind: 'tymp-voice-bundle', width: 4, numericSlice: '7   ', auxAboveSlices: ['.   '], auxBelowSlices: ['-   '] } },
      ],
    };
    const tx = buildMultiRowPasteBundleTx(doc, { line: 4, col: 4 }, [4, 8], cb, true, ast);
    expect(tx).toBeTruthy();
    const after = applyTransactionText(doc, tx!.ops).split('\n');
    // Line prefix is 6-char head + '||' (8 chars); pasted at col 4 -> string slice [12, 16)
    expect(after[2].slice(12, 16)).toBe("'   "); // V1 above
    expect(after[4].slice(12, 16)).toBe('+   '); // V1 below restored!
    expect(after[6].slice(12, 16)).toBe('.   '); // V2 above
    expect(after[8].slice(12, 16)).toBe('-   '); // V2 below restored!
  });

  it('P1-24: buildRowTextEditTx keeps separator space when lengthening tokens and works on bare rows without ||', () => {
    const doc1 = 'chords||C   Am7';
    const r1 = buildRowTextEditTx(doc1, 1, 0, 'Cmaj7', { replaceSpan: [0, 1], headWidth: 6 });
    expect(applyTransactionText(doc1, r1.tx.ops)).toBe('chords||Cmaj7 Am7');

    const doc2 = '   aux|||vb90  1 2';
    const r2 = buildRowTextEditTx(doc2, 1, 0, '|vbr120', { replaceSpan: [0, 5], headWidth: 6 });
    expect(applyTransactionText(doc2, r2.tx.ops)).toBe('   aux|||vbr120 1 2');

    // Fresh insert right before `1` must also preserve separator space
    const doc3 = '   aux||     1 2';
    const r3 = buildRowTextEditTx(doc3, 1, 0, '|vb90', { headWidth: 6 });
    expect(applyTransactionText(doc3, r3.tx.ops)).toBe('   aux|||vb90 1 2');

    // Bare row without `||` must read split.music instead of treating music as empty
    const doc4 = 'C   Am7';
    const r4 = buildRowTextEditTx(doc4, 1, 0, 'Cmaj7', { replaceSpan: [0, 1], headWidth: 0 });
    expect(applyTransactionText(doc4, r4.tx.ops)).toBe('Cmaj7 Am7');
  });

  it('P2-13: HybridSyncBackend.importUpload pins scopeKey without mutating global activeScope or leaking to another node', async () => {
    let activeProfile = 'node-A';
    const savedRemoteCalls: { profile: string; path: string }[] = [];
    const makePinnedRemote = (profile: string) => ({
      saveFile: vi.fn(async (p: string) => {
        savedRemoteCalls.push({ profile, path: p });
        return { ok: true, sha256: 'rem-sha-' + profile };
      }),
    });
    const fakeRemote = {
      snapshotTarget: vi.fn(async () => ({
        profileId: activeProfile,
        baseUrl: `https://${activeProfile}.example.com`,
        workspaceRoot: '',
        username: 'u1',
        token: '',
      })),
      withPinnedTarget: vi.fn((t: { profileId: string }) => makePinnedRemote(t.profileId)),
    };
    const fakeLocal = {
      importUpload: vi.fn(async (_f: File, targetPath: string, _parts: string, scopeKey?: string) => {
        // Simulate user switching active server to node-B while importUpload is mid-await!
        activeProfile = 'node-B';
        return {
          file: { path: targetPath || 'imp.tymp', content: 'Demo', sha256: 'loc-sha', meta: { version: 1 }, ast: makeMinimalAst([]) },
          log: 'ok',
          _seenScope: scopeKey,
        };
      }),
    };
    const setScopeSpy = vi.spyOn(localWorkspace, 'setActiveScope');
    const hybrid = new HybridSyncBackend(
      fakeLocal as unknown as LocalWasmBackend,
      fakeRemote as never
    );
    const f = new File(['Demo'], 'imp.tymp', { type: 'text/plain' });
    await hybrid.importUpload(f, 'imp.tymp');
    expect(setScopeSpy).not.toHaveBeenCalled();
    expect(fakeLocal.importUpload).toHaveBeenCalledWith(f, 'imp.tymp', '', expect.stringContaining('node-A'));
    expect(savedRemoteCalls).toEqual([{ profile: 'node-A', path: 'imp.tymp' }]);
    setScopeSpy.mockRestore();
  });

  it('P2-14: HTTP IP update source releasePageUrl resolves to HTTPS release page & openExternalHttpsUrl blocks path traversal', async () => {
    const res = await checkForAppUpdate({
      currentVersion: '1.4.0',
      policy: 'server-only',
      serverBaseUrls: ['http://154.8.155.71:27865'],
      fetchText: async () => ({
        status: 200,
        contentType: 'application/json',
        finalUrl: 'http://154.8.155.71:27865/api/v1/releases/latest',
        text: JSON.stringify({ tag_name: 'v1.4.4', name: 'v1.4.4', assets: [] }),
      }),
    });
    expect(res.status).toBe('update-available');
    expect(res.releasePageUrl).toMatch(/^https:\/\/gitee\.com\/fan-yixu\/tymp-studio\/releases\/tag\/v1\.4\.4$/);

    // Path traversal on HTTP fallback MUST be rejected!
    await expect(openExternalHttpsUrl('http://154.8.155.71:27865/api/v1/releases/../../login')).rejects.toThrow();
    await expect(openExternalHttpsUrl('http://154.8.155.71:27865/')).rejects.toThrow();
  });

  it('P2-18: multi-token lyric overwrite preserves left/right boundary spaces around ASCII tokens', () => {
    const doc = [
      'Title',
      '{ |4/4 |=C }||',
      '   >4 ||1 2 3 ',
      '   *l ||a吹雨',
      '     }||',
    ].join('\n');
    const ast = makeMinimalAst(doc.split('\n'), {
      voices: [
        {
          index: 0, id: 'V1', protoId: '', nameEn: 'V', nameZh: 'V', line: 3, groupIdx: 0, workIdx: 0,
          isMelody: true, isHarmony: false, isAccomp: false, program: 1, kind: 0, unpitched: 0,
          clef: 'G', transpose: 0, octaveBase: 4, auxAboveLines: [], auxBelowLines: [], lyricLines: [4], notes: [],
        },
      ],
    });
    const res = buildSetNoteLyricTx(doc, ast, {
      voiceLine: 3,
      targetSlot: 1,
      targetCol: 2,
      input: 'b c',
      mode: 'overwrite',
      gapStrategy: 'extend-dash',
    });
    expect(res.tx).toBeTruthy();
    const after = applyTransactionText(doc, res.tx!.ops).split('\n');
    expect(after[3]).toBe('   *l ||a b c');
  });

  it('P3-1: LocalWasmBackend.systemInfo reports live APP_BUNDLE_VERSION', async () => {
    const local = new LocalWasmBackend();
    const info = await local.systemInfo();
    expect(info.version).toBe(APP_BUNDLE_VERSION);
  });
});
