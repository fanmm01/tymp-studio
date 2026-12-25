import { describe, expect, it } from 'vitest';
import { computeHunkMergedText, extractDiffHunks } from '../editor/hunkDiff';
import { auditScoreTheory } from '../editor/scoreAudit';
import { extractProposedTympFromReply, validateByokUrl } from '../ai/directLlmClient';
import type { AstResponse } from '../api/types';

describe('v1.6.0 Wave 4: BYOK Multi-LLM, Music-Theory Audit & Hunk-Level Partial Diff', () => {
  it('extracts independent voice/section diff hunks and applies partial selections accurately', () => {
    const orig = [
      '{Demo',
      'group_head      |||4/4 |=C |vb120',
      'LV              ||1   2   3   4   ',
      '/*lyrics*/      ||一二三四',
      'PNO             ||1       5       ',
      'BASS            ||1       5       ',
      '}',
    ].join('\n');

    const proposed = [
      '{Demo',
      'group_head      |||4/4 |=C |vb120',
      'LV              ||1   2   3   5   ',
      '/*lyrics*/      ||一二三四',
      'PNO             ||1   3   5   3   ',
      'BASS            ||1       5       ',
      '}',
    ].join('\n');

    const hunks = extractDiffHunks(orig, proposed);
    expect(hunks).toHaveLength(2);
    expect(hunks[0].label).toContain('LV');
    expect(hunks[1].label).toContain('PNO');

    // Accept ONLY PNO (hunk 1), reject LV (hunk 0)
    const partial = computeHunkMergedText(orig, hunks, new Set([hunks[1].id]));
    expect(partial).toContain('LV              ||1   2   3   4');
    expect(partial).toContain('PNO             ||1   3   5   3');

    // Accept ALL -> equals proposed
    const full = computeHunkMergedText(orig, hunks, new Set(hunks.map((h) => h.id)));
    expect(full).toBe(proposed);
  });

  it('audits vocal range, >8s continuous breath gap, and >12st leaps', () => {
    const baseNote = {
      durNum: 1, durDen: 1, grpId: 0, grpOrd: 0, step: 'C', alter: 0, octave: 4, degree: 1,
      isRest: false, isChord: false, noLyric: false, pct: 0, tmActual: 0, tmNormal: 0, tupletPos: 0,
      tieStart: false, tieStop: false, tieLyric: false, lyricSlot: 0, originKind: 0, srcLine: 3, srcSym: 0,
      extraOct: 0, lyric: '啊', auxMarks: [] as string[],
    };
    const ast: AstResponse = {
      version: 1,
      parseMs: 0,
      headWidth: 16,
      works: [{ index: 0, title: 'AuditTest', author: '', maxCol: 128, maxMeasure: 8 }],
      groups: [{ index: 0, work: 0, headLine: 2, tailLine: 4, accompSplitLine: 0 }],
      timeSegs: [{ work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 120 }],
      rows: [],
      chords: [],
      marks: [],
      directions: [],
      diagnostics: [],
      voices: [
        {
          index: 0, workIdx: 0, groupIdx: 0, id: 'LV', protoId: 'LV', nameEn: 'Vocal', nameZh: '主唱',
          line: 3, program: 52, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4,
          isMelody: true, isHarmony: false, isAccomp: false, auxAboveLines: [], auxBelowLines: [], lyricLines: [4],
          notes: [
            // 120 BPM => 1 col = 0.125s; 80 cols continuous = 10s > 8s!
            // Also midi 88 > 84 (range) and jump 60 -> 88 (+28 st > 12 st leap!)
            { ...baseNote, col: 0, dur: 32, midi: 60 },
            { ...baseNote, col: 32, dur: 48, midi: 88 },
          ],
        },
      ],
    };

    const report = auditScoreTheory(ast);
    expect(report.issues.some((i) => i.category === 'range')).toBe(true);
    expect(report.issues.some((i) => i.category === 'breath')).toBe(true);
    expect(report.issues.some((i) => i.category === 'leap')).toBe(true);
  });

  it('validates BYOK URLs safely and extracts fenced .tymp proposals', () => {
    expect(validateByokUrl('https://api.deepseek.com/v1')).toBeNull();
    expect(validateByokUrl('http://127.0.0.1:11434/v1')).toBeNull();
    expect(validateByokUrl('http://evil.example.com/v1')).not.toBeNull();
    expect(validateByokUrl('file:///etc/passwd')).not.toBeNull();

    const reply = '已完成伴奏优化：\n```tymp\n{Song\nLV ||1 2 3 4\n}\n```';
    expect(extractProposedTympFromReply(reply)).toContain('LV ||1 2 3 4');
    expect(extractProposedTympFromReply('仅做文字分析，不改谱')).toBeNull();
  });
});
