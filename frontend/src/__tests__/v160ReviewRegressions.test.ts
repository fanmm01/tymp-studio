/**
 * 1-to-1 regression suite covering ALL P0/P1/P2 findings from the v1.6.0
 * Independent Adversarial Code Review (v1_6_0_independent_code_review.md).
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, beforeEach } from 'vitest';
import type { AstResponse } from '../api/types';
import { SCORE_TEMPLATES } from '../components/modals/ScoreTemplates';
import { parseChordToMidi } from '../editor/chordCatalog';
import { ClientPhonemizer } from '../svs/hanziPinyin';
import { lintCantoneseScore } from '../editor/cantoneseToneLint';
import {
  buildTransposeTransaction,
  transposeChordSymbol,
} from '../editor/transposeTransaction';
import { buildMidiStepInputTransaction } from '../editor/midiInput';
import { buildMeasureBatchTransaction } from '../editor/measureOps';
import { buildReplaceMatchesTransaction, searchScore } from '../editor/searchScore';
import { applyTransactionText } from '../editor/documentModel';
import { auditScoreTheory } from '../editor/scoreAudit';
import { extractProposedTympFromReply, validateByokUrl } from '../ai/directLlmClient';
import { LocalWorkspaceStore } from '../storage/opfsStore';
import { computeSimpleLineDiff } from '../components/modals/SnapshotHistoryModal';
import { renderJianpuSVG } from '../export/jianpuSvg';
import { computeScoreLayout } from '../canvas/gridLayout';

interface WasmMod {
  _malloc: (n: number) => number;
  _free: (p: number) => void;
  _tymp_wasm_free: (p: number) => void;
  _tymp_wasm_last_error: () => number;
  _tymp_wasm_parse_ast: (txtPtr: number, len: number, nolyrics: number, outLenPtr: number) => number;
  UTF8ToString: (ptr: number) => string;
  getValue: (ptr: number, type: string) => number;
  HEAPU8: Uint8Array;
}

const repoRoot = path.resolve(process.cwd(), '..');
const wasmJsPath = path.join(repoRoot, 'frontend', 'public', 'wasm', 'tymp-core.js');
const wasmBinPath = path.join(repoRoot, 'frontend', 'public', 'wasm', 'tymp-core.wasm');
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8');

let cachedWasm: WasmMod | null = null;
async function loadWasm(): Promise<WasmMod> {
  if (cachedWasm) return cachedWasm;
  const mod = (await import(pathToFileURL(wasmJsPath).href)) as {
    default: (opts: { locateFile: (p: string) => string }) => Promise<WasmMod>;
  };
  cachedWasm = await mod.default({
    locateFile: (p) => (p.endsWith('.wasm') ? wasmBinPath : path.join(path.dirname(wasmJsPath), p)),
  });
  return cachedWasm;
}

async function parseViaWasm(text: string): Promise<AstResponse> {
  const m = await loadWasm();
  const b = enc.encode(text);
  const ptr = m._malloc(b.byteLength + 1);
  const outLen = m._malloc(4);
  m.HEAPU8.set(b, ptr);
  m.HEAPU8[ptr + b.byteLength] = 0;
  try {
    const resPtr = m._tymp_wasm_parse_ast(ptr, b.byteLength, 0, outLen);
    if (!resPtr) throw new Error(m.UTF8ToString(m._tymp_wasm_last_error()) || 'WASM parse error');
    const len = m.getValue(outLen, 'i32');
    const buf = new Uint8Array(len);
    buf.set(m.HEAPU8.subarray(resPtr, resPtr + len));
    m._tymp_wasm_free(resPtr);
    return JSON.parse(dec.decode(buf)) as AstResponse;
  } finally {
    m._free(ptr);
    m._free(outLen);
  }
}

describe('v1.6.0 Independent Code Review Regressions', () => {
  it('R-P1-15: all 4 ScoreTemplates parse validly in tymp-core.wasm with groups, voices, and notes', async () => {
    expect(SCORE_TEMPLATES.length).toBe(4);
    for (const tpl of SCORE_TEMPLATES) {
      const txt = tpl.build({
        title: `Test ${tpl.id}`,
        author: 'Reviewer',
        key: tpl.key,
        beats: tpl.beats,
        beatType: tpl.beatType,
        tempo: tpl.tempo,
      });
      const ast = await parseViaWasm(txt);
      expect(ast.groups.length, `${tpl.id} groups`).toBeGreaterThan(0);
      expect(ast.voices.length, `${tpl.id} voices`).toBeGreaterThan(0);
      const totalNotes = ast.voices.reduce((s, v) => s + (v.notes?.filter((n) => !n.isRest).length ?? 0), 0);
      expect(totalNotes, `${tpl.id} pitched notes`).toBeGreaterThan(0);
      const errors = (ast.diagnostics ?? []).filter((d) => d.severity === 'error');
      expect(errors, `${tpl.id} parse errors`).toEqual([]);
    }
  });

  it('R-P1-1: parseChordToMidi uses MIDI C3=48 default (never 10Hz octave index 4)', () => {
    const cNotes = parseChordToMidi('C', 48);
    expect(cNotes).toEqual([48, 52, 55]);
    expect(cNotes[0]).toBeGreaterThanOrEqual(48);
  });

  it('R-P1-3: ClientPhonemizer honors prefixed ruby language overrides (ja:/en:/yue:/ko:)', () => {
    const ph = new ClientPhonemizer(null, null);
    ['SP', 'AP', 's', 'a', 'k', 'u', 'r', 'l', 'ah', 'v', 'g', 'w', 'o', 'ng', 'h', 'n', 'AA', 'L', 'V', 'AH'].forEach((p, idx) => {
      ph.phonemeToId.set(p, idx);
    });
    const ja = ph.noteToPhones('桜', 'ja:sakura', 'mandarin');
    expect(ja.effLang).toBe('ja');
    expect(ja.phones).toContain('k');
    const en = ph.noteToPhones('爱', 'en:love', 'mandarin');
    expect(en.effLang).toBe('en');
    expect(en.phones.length).toBeGreaterThan(0);
    const yue = ph.noteToPhones('光', 'yue:gwong2', 'mandarin');
    expect(yue.effLang).toBe('yue');
    expect(yue.phones.length).toBeGreaterThan(0);
  });

  it('R-P1-9: Cantonese 0243 lint preserves tieStop notes for checked-tone total duration and unbroken phrases', () => {
    const fakeAst = {
      headWidth: 64,
      works: [{ index: 0, title: 'YueTie', maxCol: 32, maxMeasure: 2 }],
      groups: [{ index: 0, work: 0, headLine: 3, tailLine: 8, accompSplitLine: 7 }],
      timeSegs: [{ work: 0, startCol: 0, beats: 4, beatType: 4, mcols: 16, fifths: 0, isMinor: false, tempo: 120, measureBase: 0 }],
      voices: [
        {
          index: 0,
          workIdx: 0,
          groupIdx: 0,
          id: 'LV',
          nameZh: '主唱',
          nameEn: 'LV',
          line: 5,
          kind: 0,
          program: 53,
          isMelody: true,
          isHarmony: false,
          isAccomp: false,
          isEmpty: false,
          octaveBase: 4,
          auxAboveLines: [],
          auxBelowLines: [],
          lyricLines: [6],
          notes: [
            // Checked-tone syllable `hak1` split across barline: 4 cols (1 beat) + 6 cols tieStop (1.5 beats) = 2.5 beats >= 2.0b
            { col: 0, dur: 4, midi: 67, degree: 5, step: 'G', alter: 0, octave: 4, extraOct: 0, isRest: false, tieStart: true, tieStop: false, lyric: '黑', lyricRuby: 'yue:hak1', lyricSlot: 0 },
            { col: 4, dur: 6, midi: 67, degree: 5, step: 'G', alter: 0, octave: 4, extraOct: 0, isRest: false, tieStart: false, tieStop: true, lyric: '', lyricSlot: -1 },
            // Immediately follows tieStop at col 10 (gap 0) with upward leap +5st onto tone 4 (0243=0) -> must flag YUE_CONFLICT!
            { col: 10, dur: 4, midi: 72, degree: 1, step: 'C', alter: 0, octave: 5, extraOct: 0, isRest: false, tieStart: false, tieStop: false, lyric: '人', lyricRuby: 'yue:jan4', lyricSlot: 1 },
          ],
        },
      ],
      rows: [],
      chords: [],
      directions: [],
      diagnostics: [],
    } as unknown as AstResponse;

    const issues = lintCantoneseScore(fakeAst, null);
    expect(issues.some((i) => i.code === 'YUE_CHECKED_LONG')).toBe(true);
    expect(issues.some((i) => i.code === 'YUE_CONFLICT')).toBe(true);
  });

  it('R-P1-16: transposeTransaction Mode A rewrites sp.head |=Key & keeps mid-song directives aligned; prefix chords transpose cleanly', async () => {
    const score = SCORE_TEMPLATES[0].build({
      title: 'KeyShiftTest',
      author: 'T',
      key: 'C',
      beats: 4,
      beatType: 4,
      tempo: 96,
    });
    const ast = await parseViaWasm(score);
    const res = buildTransposeTransaction(score, ast, { line: 7, col: 0 }, null, {
      scope: 'work',
      semitones: 2,
      shiftKeySignature: true,
      transposeChords: true,
    });
    expect(res.transaction).not.toBeNull();
    expect(res.changedKeys).toBeGreaterThanOrEqual(1);
    const next = applyTransactionText(score, res.transaction!.ops);
    const nextAst = await parseViaWasm(next);
    expect(nextAst.timeSegs[0]?.fifths).toBe(2); // D major = +2 fifths
    // Prefix accidental chords retain prefix form
    expect(transposeChordSymbol('bAmaj_46', 2, true)).toBe('bBmaj_46');
    expect(transposeChordSymbol('#Fmin/#C', 1, false)).toBe('Gmin/D');
  });

  it('R-P1-16: transposeTransaction Mode B produces exact MIDI pitch shift through tymp-core.wasm (incl. progressive octave & +14/+24)', async () => {
    const score = SCORE_TEMPLATES[0].build({
      title: 'WrittenShift',
      author: 'T',
      key: 'C',
      beats: 4,
      beatType: 4,
      tempo: 96,
    });
    const ast = await parseViaWasm(score);
    const lv = ast.voices.find((v) => v.isMelody)!;
    const origMidis = lv.notes.filter((n) => !n.isRest && !n.tieStop).map((n) => n.midi);

    // Transpose melody voice up by +14 semitones (+1 octave + major 2nd)
    const res = buildTransposeTransaction(score, ast, { line: lv.line, col: 0 }, null, {
      scope: 'voice',
      semitones: 14,
      shiftKeySignature: false,
      transposeChords: false,
    });
    expect(res.transaction).not.toBeNull();
    const nextText = applyTransactionText(score, res.transaction!.ops);
    const nextAst = await parseViaWasm(nextText);
    const nextLv = nextAst.voices.find((v) => v.isMelody)!;
    const nextMidis = nextLv.notes.filter((n) => !n.isRest && !n.tieStop).map((n) => n.midi);

    expect(nextMidis.length).toBe(origMidis.length);
    for (let i = 0; i < origMidis.length; i++) {
      expect(nextMidis[i], `note[${i}] shifted +14`).toBe(origMidis[i] + 14);
    }
  });

  it('R-P1-16: buildMidiStepInputTransaction handles multi-key chord +2 octaves without "*" and shifts nextCaret.line accurately', async () => {
    const score = SCORE_TEMPLATES[0].build({
      title: 'MidiChordTest',
      author: 'T',
      key: 'C',
      beats: 4,
      beatType: 4,
      tempo: 96,
    });
    const ast = await parseViaWasm(score);
    const lv = ast.voices.find((v) => v.isMelody)!;
    // Insert a high C6 (MIDI 84 = +2 octaves above C4) + E4 (MIDI 64) chord at col 48
    const tx = buildMidiStepInputTransaction(score, ast, { line: lv.line, col: 48 }, [64, 84], 4);
    expect(tx).not.toBeNull();
    const nextText = applyTransactionText(score, tx!.ops);
    expect(nextText).not.toContain('*||');
    const nextAst = await parseViaWasm(nextText);
    const nextLv = nextAst.voices.find((v) => v.isMelody)!;
    const insertedNote = nextLv.notes.find((n) => n.col === 48 && !n.isRest);
    expect(insertedNote?.midi).toBe(84); // C6!
    expect(tx!.nextCaret?.line).toBe(nextLv.line);
    expect(tx!.nextCaret?.col).toBe(52);
  });

  it('R-P1-16: buildMeasureBatchTransaction syncs /*lyrics*/ on duplicate/delete and never shreds group_head', async () => {
    const score = SCORE_TEMPLATES[0].build({
      title: 'MeasureOpsTest',
      author: 'T',
      key: 'C',
      beats: 4,
      beatType: 4,
      tempo: 96,
    });
    const ast = await parseViaWasm(score);
    const tx = buildMeasureBatchTransaction(score, ast, 0, 1, 1, 'duplicate', { line: 7, col: 0 });
    expect(tx).not.toBeNull();
    const next = applyTransactionText(score, tx!.ops);
    const lyricLine = next.split('\n').find((l) => l.includes('/*lyrics*/')) ?? '';
    // Measure 1 had 4 lyrics ("微风轻轻"); duplicating M1 duplicates those 4 syllables -> "微风轻轻微风轻轻..."
    expect(lyricLine).toContain('微风轻轻微风轻轻');
    const nextAst = await parseViaWasm(next);
    expect(nextAst.groups.length).toBeGreaterThan(0);
  });

  it('R-P2-14: searchScore finds directives inside sp.head and buildReplaceMatchesTransaction preserves grid column widths', async () => {
    const score = SCORE_TEMPLATES[0].build({
      title: 'SearchHead',
      author: 'T',
      key: 'C',
      beats: 4,
      beatType: 4,
      tempo: 92,
    });
    const ast = await parseViaWasm(score);
    const dirMatches = searchScore(score, ast, 'vb92', 'directives');
    expect(dirMatches.length).toBe(1);
    expect(dirMatches[0].inHead).toBe(true);

    const chordMatches = searchScore(score, ast, 'Am', 'chords');
    expect(chordMatches.length).toBe(1);
    const tx = buildReplaceMatchesTransaction(score, chordMatches, 'Am7', { line: 1, col: 0 });
    expect(tx).not.toBeNull();
    const replaced = applyTransactionText(score, tx!.ops);
    const chordRow = replaced.split('\n')[chordMatches[0].line - 1];
    const barIdx = chordRow.indexOf('||');
    const music = chordRow.slice(barIdx + 2);
    // 'F' was originally at col 32 and must remain at col 32 after 'Am' -> 'Am7' absorbed 1 trailing space!
    expect(music.indexOf('F')).toBe(32);
  });

  it('R-P0-2 & R-P3-1: directLlmClient rejects http://10.example.org, accepts [::1], and picks LAST fenced tymp block', () => {
    expect(validateByokUrl('http://10.example.org/v1')).not.toBeNull();
    expect(validateByokUrl('http://192.168.evil.com/v1')).not.toBeNull();
    expect(validateByokUrl('http://[::1]:11434/v1')).toBeNull();
    expect(validateByokUrl('http://127.0.0.1:11434/v1')).toBeNull();
    expect(validateByokUrl('https://api.deepseek.com/v1')).toBeNull();

    const reply = [
      'Before:\n```tymp\nOld\n{ |4/4 |=C }||\nLV ||1 2 3 4\n```',
      'After:\n```tymp\nNew\n{ |4/4 |=D }||\nLV ||5 6 7 1\n```',
    ].join('\n\n');
    const extracted = extractProposedTympFromReply(reply);
    expect(extracted).toContain('|=D');
    expect(extracted).toContain('5 6 7 1');
  });

  it('R-P1-13: scoreAudit uses 1-based GM voice ranges & detects single >8s sustained vocal note', () => {
    const fakeAst = {
      headWidth: 64,
      works: [{ index: 0, title: 'Audit', maxCol: 64, maxMeasure: 4 }],
      groups: [{ index: 0, work: 0, headLine: 3, tailLine: 8, accompSplitLine: 7 }],
      timeSegs: [{ work: 0, startCol: 0, beats: 4, beatType: 4, mcols: 16, fifths: 0, isMinor: false, tempo: 60, measureBase: 0 }],
      voices: [
        {
          index: 0,
          workIdx: 0,
          groupIdx: 0,
          id: 'LV',
          nameZh: '主唱',
          nameEn: 'LV',
          line: 5,
          kind: 0,
          program: 53, // 1-based Voice Oohs
          isMelody: true,
          isHarmony: false,
          isAccomp: false,
          isEmpty: false,
          octaveBase: 4,
          auxAboveLines: [],
          auxBelowLines: [],
          lyricLines: [],
          notes: [
            // At 60 BPM, 1 beat = 1s = 4 cols -> 40 cols = 10s > 8s single note!
            { col: 0, dur: 40, midi: 60, degree: 1, step: 'C', alter: 0, octave: 4, extraOct: 0, isRest: false, tieStart: false, tieStop: false, lyric: '啊', lyricSlot: 0 },
          ],
        },
        {
          index: 1,
          workIdx: 0,
          groupIdx: 0,
          id: 'VLN',
          nameZh: '小提琴',
          nameEn: 'Violin',
          line: 8,
          kind: 0,
          program: 41, // 1-based GM Violin [55..100]
          isMelody: false,
          isHarmony: false,
          isAccomp: true,
          isEmpty: false,
          octaveBase: 4,
          auxAboveLines: [],
          auxBelowLines: [],
          lyricLines: [],
          notes: [
            { col: 0, dur: 4, midi: 50, degree: 2, step: 'D', alter: 0, octave: 3, extraOct: 0, isRest: false, tieStart: false, tieStop: false, lyric: '', lyricSlot: -1 },
          ],
        },
      ],
      rows: [],
      chords: [],
      directions: [],
      diagnostics: [],
    } as unknown as AstResponse;

    const report = auditScoreTheory(fakeAst);
    expect(report.issues.some((i) => i.category === 'breath')).toBe(true);
    expect(report.issues.some((i) => i.category === 'range' && i.voice === '小提琴')).toBe(true);
  });

  describe('R-P0-4 & R-P1-16: LocalWorkspaceStore legacy IP scope migration & recursive root listing', () => {
    const store = new LocalWorkspaceStore();
    beforeEach(() => {
      store.resetMemoryForTest();
    });

    it('migrates files, snapshots, sync index, and outboxes from 154.8.155.71:27865 to https://xingxu-fz.fun', async () => {
      const legacyScope = 'node:srv-default|http://154.8.155.71:27865|u:alice';
      const newScope = 'node:srv-default|https://xingxu-fz.fun|u:alice';

      await store.writeFile('albums/ballad.tymp', 'v1', 'init', false, legacyScope);
      await store.writeFile('albums/ballad.tymp', 'v2-offline-edit', 'save', true, legacyScope);
      await store.setSyncRecord(
        {
          path: 'albums/ballad.tymp',
          scopeKey: legacyScope,
          baseSha256: 'abc',
          localSha256: 'def',
          remoteSha256: 'abc',
          updatedAt: new Date().toISOString(),
        },
        legacyScope
      );
      await store.enqueueOutbox(
        {
          path: 'albums/ballad.tymp',
          op: 'save',
          content: 'v2-offline-edit',
          baseSha256: 'abc',
          reason: 'offline-save',
        },
        legacyScope
      );

      // Switch to migrated HTTPS domain scope -> must seamlessly carry over ALL state!
      const loaded = await store.readFile('albums/ballad.tymp', newScope);
      expect(loaded?.content).toBe('v2-offline-edit');

      const outbox = await store.getOutbox(newScope);
      expect(outbox.length).toBe(1);
      expect(outbox[0].scopeKey).toBe(newScope);
      expect(outbox[0].content).toBe('v2-offline-edit');

      const snaps = await store.listSnapshots('albums/ballad.tymp', newScope);
      expect(snaps.length).toBe(1);

      // Root listing emits nested file `albums/ballad.tymp` recursively for LeftSidebar tree
      const entries = await store.listFiles('', newScope);
      expect(entries.some((e) => !e.isDir && e.path === 'albums/ballad.tymp')).toBe(true);
    });
  });

  it('R-P2-18 & R-P2-2 & R-P2-13: LCS snapshot diff, slash-prefix chord SVG, and globalOctaveLock skips percussion', async () => {
    // Inserting 1 line at top should produce 1 'add' line, NOT N shifted del/add pairs
    const diff = computeSimpleLineDiff('A\nB\nC', 'HEADER\nA\nB\nC');
    expect(diff.filter((d) => d.kind === 'add').length).toBe(1);
    expect(diff.filter((d) => d.kind === 'del').length).toBe(0);

    // Jianpu SVG with fretboards renders chord diagram for prefix slash chord `#Fm/#C` without throwing
    const score = SCORE_TEMPLATES[0].build({
      title: 'FretTest',
      author: 'T',
      key: 'C',
      beats: 4,
      beatType: 4,
      tempo: 92,
    });
    const ast = await parseViaWasm(score);
    const jp = renderJianpuSVG(ast, { showChords: true, showFretboards: true, showLyrics: true });
    expect(jp.pages.length).toBeGreaterThan(0);
    expect(jp.pages[0]).toContain('jp-fret');

    // globalOctaveLock excludes percussion voice (kind=2)
    const astWithPerc = {
      ...ast,
      voices: [
        ...ast.voices,
        {
          ...ast.voices[0],
          index: 99,
          kind: 2,
          notes: [{ ...ast.voices[0].notes[0], octave: 9, midi: 120 }],
        },
      ],
    } as AstResponse;
    const layout = computeScoreLayout({
      ast: astWithPerc,
      docLines: score.split('\n'),
      auxMode: 'auto',
      pitchMode: 'octave-band',
      globalOctaveLock: true,
      editMode: 'edit',
      caretLine: 7,
      caretCol: 0,
      lyricDrafts: [],
      collapsedGroups: [],
    });
    const voiceStrip = layout.strips.find((s) => s.kind === 'voice' && s.voice?.kind === 0);
    expect(voiceStrip?.maxOct).toBeLessThan(8);
  });
});
