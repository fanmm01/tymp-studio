import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { AstNote, AstResponse } from '../api/types';
import { engineController, svsApi } from '../api/client';
import { audioEngine, buildTimeline, extractNotes } from '../audio/AudioEngine';
import { buildTempoTimeline } from '../audio/tempoMap';
import { parseGraceCaptureInput } from '../editor/auxTransaction';
import {
  buildLyricScrollAnchors,
  computeAlignedCanvasScrollX,
  computeAlignedInputScrollLeft,
} from '../editor/lyricScrollSync';
import { tokenizeLyricLine } from '../editor/lyricTokenizer';
import { renderJianpuSVG } from '../export/jianpuSvg';
import { buildSmfFromAst } from '../export/smfBuilder';

interface WasmMod {
  _malloc: (n: number) => number;
  _free: (p: number) => void;
  _tymp_wasm_free: (p: number) => void;
  _tymp_wasm_parse_ast: (txtPtr: number, len: number, nolyrics: number, outLenPtr: number) => number;
  UTF8ToString: (ptr: number) => string;
  getValue: (ptr: number, type: string) => number;
  HEAPU8: Uint8Array;
}

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8');
let cachedWasm: WasmMod | null = null;

async function loadWasm(): Promise<WasmMod> {
  if (cachedWasm) return cachedWasm;
  const repoRoot = path.resolve(process.cwd(), '..');
  const wasmJs = path.join(repoRoot, 'frontend', 'public', 'wasm', 'tymp-core.js');
  const wasmBin = path.join(repoRoot, 'frontend', 'public', 'wasm', 'tymp-core.wasm');
  const factory = (await import(pathToFileURL(wasmJs).href)).default;
  const mod = (await factory({ wasmBinary: fs.readFileSync(wasmBin) })) as WasmMod;
  cachedWasm = mod;
  return mod;
}

async function parseViaWasm(score: string): Promise<AstResponse> {
  const m = await loadWasm();
  const bytes = enc.encode(score);
  const p = m._malloc(bytes.length + 1);
  const outLen = m._malloc(4);
  try {
    m.HEAPU8.set(bytes, p);
    m.HEAPU8[p + bytes.length] = 0;
    const resPtr = m._tymp_wasm_parse_ast(p, bytes.length, 0, outLen);
    const len = m.getValue(outLen, 'i32');
    const json = dec.decode(m.HEAPU8.subarray(resPtr, resPtr + len));
    m._tymp_wasm_free(resPtr);
    return JSON.parse(json) as AstResponse;
  } finally {
    m._free(p);
    m._free(outLen);
  }
}

function makeNote(partial: Partial<AstNote>): AstNote {
  return {
    col: 0,
    dur: 4,
    durNum: 60,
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
    lyricSlot: 0,
    originKind: 0,
    srcLine: 2,
    srcSym: 0,
    extraOct: 0,
    lyric: null,
    auxMarks: [],
    ...partial,
  };
}

describe('v1.5.1 Independent Code Review 1-to-1 Regressions', () => {
  it('P0-1: wrapper scroll alignment math stays invertible on narrow 320px phone viewports with zero clipping', () => {
    const barW = 308; // 320px phone - 12px margin
    const padHalf = Math.max(60, Math.floor(barW * 0.5)); // 154px spacer
    const scrollClientW = 210; // flex:1 viewport inside bar
    const voice = {
      index: 0,
      id: 'P0',
      nameEn: 'Melody',
      nameZh: '',
      line: 2,
      groupIdx: 0,
      workIdx: 0,
      isMelody: true,
      isHarmony: false,
      isAccomp: false,
      isEmpty: false,
      program: 1,
      protoId: '',
      kind: 0,
      unpitched: 0,
      clef: 'G' as const,
      transpose: 0,
      octaveBase: 4,
      auxAboveLines: [],
      auxBelowLines: [],
      lyricLines: [3],
      notes: [
        makeNote({ col: 0, dur: 4, lyricSlot: 0, lyric: '春' }),
        makeNote({ col: 8, dur: 4, lyricSlot: 1, lyric: '风' }),
        makeNote({ col: 16, dur: 4, lyricSlot: 2, lyric: '又' }),
      ],
    };
    const anchors = buildLyricScrollAnchors({
      voice,
      colWidth: 18,
      draft: '春风又',
      segmentStartSlot: 0,
      measureText: (s) => s.length * 14,
    });
    const sl = computeAlignedInputScrollLeft({
      anchors,
      canvasScrollX: 120,
      canvasViewW: 260,
      inputClientW: scrollClientW,
      padLeft: padHalf,
    });
    expect(sl).toBeGreaterThan(0);
    const back = computeAlignedCanvasScrollX({
      anchors,
      inputScrollLeft: sl,
      canvasViewW: 260,
      inputClientW: scrollClientW,
      padLeft: padHalf,
    });
    expect(back).toBeCloseTo(120, 3);
  });

  it('P1-1 & P2-5: real WASM AST |rit. -> |ve -> |a tempo (kind="words") ramps TS timeline & SMF, and ignores wrong-direction |vb180', async () => {
    const ast = await parseViaWasm(
      'WasmRamp\n' +
        '{ |4/4 |=C |vb120 }||                |rit.           |ve             |a tempo        |\n' +
        '>4                 ||1   2   3   4   1   2   3   4   1   2   3   4   1   2   3   4   |\n' +
        '}||\n'
    );
    const tl = buildTempoTimeline(ast, 0);
    // Bar 1 = 2.0s @ 120 BPM; Bar 2 (|rit.) must be strictly slower than 2.0s!
    expect(tl.colToSec(16)).toBeCloseTo(2.0, 4);
    expect(tl.colToSec(32) - tl.colToSec(16)).toBeGreaterThan(2.15);
    // Bar 3 (|ve) stays slow
    expect(tl.bpmAtCol(36)).toBeLessThan(100);
    // Bar 4 (|a tempo) returns to 120
    expect(tl.bpmAtCol(50)).toBeCloseTo(120, 1);

    // SMF must contain >= 5 SetTempo (0xFF 0x51 0x03) events
    const smf = buildSmfFromAst(ast, 0);
    let setTempos = 0;
    for (let i = 0; i + 2 < smf.length; i++) {
      if (smf[i] === 0xff && smf[i + 1] === 0x51 && smf[i + 2] === 0x03) setTempos++;
    }
    expect(setTempos).toBeGreaterThanOrEqual(5);

    // P2-5: |rit. followed by faster |vb180 must still decelerate instead of ramping up to 180
    const astWrongDir = await parseViaWasm(
      'WrongDir\n' +
        '{ |4/4 |=C |vb120 }||                |rit.           |vb180          |\n' +
        '>4                 ||1   2   3   4   1   2   3   4   1   2   3   4   |\n' +
        '}||\n'
    );
    const tl2 = buildTempoTimeline(astWrongDir, 0);
    expect(tl2.bpmAtCol(24)).toBeLessThan(115);
    expect(tl2.bpmAtCol(32)).toBeCloseTo(180, 1);
  });

  it('P1-2, P1-8, P2-1, P2-6: arpeggio-up stagger, key-sig diatonic trill + tr♮ + preserved lyric, glissando, and Jianpu movable-do graces + key badge', async () => {
    const ast = await parseViaWasm(
      'OrnAudio\n' +
        '{ |4/4 |=G |vb120 }||                                |=bA            |\n' +
        '                   || |arp   |tr     |tr~    |gliss  |gG             |\n' +
        '>4                 || {135}  6       6       1       5               |\n' +
        'lyrics:            ||和      颤      还      滑      音\n' +
        '}||\n'
    );
    const tl = buildTimeline(ast, 0);
    const notes = extractNotes(ast, tl.colToSec, 0, [
      { voiceLine: 4, slot: 4, col: 32, lyricText: '音', ruby: 'yīn' },
    ]);

    // P1-2: {135} chord at col 1 has 3 notes staggered by arpeggio-up
    const col0 = notes.filter((n) => n.col === 1);
    expect(col0.length).toBe(3);
    expect(col0[1].startSec - col0[0].startSec).toBeGreaterThan(0.02);
    expect(col0[2].startSec - col0[1].startSec).toBeGreaterThan(0.02);

    // P1-8a: In G major (F#) at >4, degree 6 is E5 (MIDI 76); diatonic |tr upper neighbor is F#5 (78), while |tr~ is F5 (77)!
    const col8 = notes.filter((n) => n.col === 8);
    expect(col8.some((n) => n.midi === 78)).toBe(true);
    expect(col8.some((n) => n.lyric === '颤')).toBe(true);
    const col16 = notes.filter((n) => n.col === 16);
    expect(col16.some((n) => n.midi === 77)).toBe(true);
    expect(col16.some((n) => n.lyric === '还')).toBe(true);

    // P1-8b: |gliss emits stepped intermediate notes between col 24 and col 32
    const col24 = notes.filter((n) => n.col === 24);
    expect(col24.length).toBeGreaterThanOrEqual(3);
    expect(col24[0].lyric).toBe('滑');

    // P2-12: sidecar lyricPronunciations merged into extractNotes!
    const col32 = notes.filter((n) => n.col === 32);
    expect(col32.some((n) => n.lyricRuby === 'yīn')).toBe(true);

    // P2-1 & P2-6 & P1-8: TS Jianpu SVG renders tr♮, no "300", and mid-score 1=bA badge
    const svg = renderJianpuSVG(ast, { showLyrics: true }).pages[0];
    expect(svg).toContain('tr♮');
    expect(svg).not.toContain('>300<');
    expect(svg).toContain('1=bA');
  });

  it('P1-19: AudioEngine exposes clearSvsCache and accepts sidecar pronunciations', () => {
    expect(typeof audioEngine.clearSvsCache).toBe('function');
    audioEngine.setVocalConfig({ '0': 'diffsinger' }, { '0': '' }, [
      { voiceLine: 3, slot: 0, col: 0, lyricText: '长', ruby: 'cháng' },
    ]);
    audioEngine.clearSvsCache();
  });

  it('P1-20: parseGraceCaptureInput normalizes prefix accidentals and rejects dangling modifiers', () => {
    expect(parseGraceCaptureInput('#4')).toBe('|g4+');
    expect(parseGraceCaptureInput('b7')).toBe('|g7-');
    expect(parseGraceCaptureInput('3#4')).toBe('|g34+');
    expect(parseGraceCaptureInput('3b7')).toBe('|g37-');
    expect(parseGraceCaptureInput("=b3'")).toBe("|ga3-'");
    expect(parseGraceCaptureInput('/#43')).toBe('|gp4+3');
    expect(parseGraceCaptureInput('3++')).toBe('|g3++');
    expect(parseGraceCaptureInput('#')).toBeNull();
    expect(parseGraceCaptureInput('b')).toBeNull();
    expect(parseGraceCaptureInput('3#')).toBe('|g3+');
  });

  it('P2-3: lyricTokenizer matches C99 on CJK extended punct, fullwidth － hold, and 〖〗 / 海，[yue:hoi2]', () => {
    const res = tokenizeLyricLine('〖海，[yue:hoi2]〗 － 阔⋯天〜空※');
    expect(res.tokens.map((t) => ({ text: t.text, ruby: t.ruby, isHold: t.isHold }))).toEqual([
      { text: '〖海，〗', ruby: 'yue:hoi2', isHold: false },
      { text: '-', ruby: undefined, isHold: true },
      { text: '阔⋯', ruby: undefined, isHold: false },
      { text: '天〜', ruby: undefined, isHold: false },
      { text: '空※', ruby: undefined, isHold: false },
    ]);
  });

  it('P2-15 / v1.5.4: svsApi runs strictly client-side in offline mode without hitting any remote /api/v1/svs/* endpoint', async () => {
    const prevMode = engineController.getMode();
    const origFetch = globalThis.fetch;
    const remoteCalls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      remoteCalls.push(u);
      throw new Error(`unexpected network call: ${u}`);
    }) as typeof fetch;
    engineController.setMode('offline');
    try {
      const st = await svsApi.status();
      expect(st.deploymentScope).toBe('web-opfs');
      expect(st.voicebanks.length).toBeGreaterThanOrEqual(2);
      await svsApi.clearCache();
      await svsApi.deleteVoicebank('non-existent-vb');
      await expect(
        svsApi.renderPhrase({ voicebankId: 'missing-vb', notes: [{ midi: 60, startSec: 0, durSec: 0.5, lyric: 'a' }] })
      ).rejects.toThrow(/未安装/);
      expect(remoteCalls.filter((u) => u.includes('/api/v1/svs'))).toEqual([]);
    } finally {
      globalThis.fetch = origFetch;
      engineController.setMode(prevMode);
    }
  });

  it('v1.5.3: WASM preserves Chinese, A-G, comment-prefixed, and multi-work titles/authors', async () => {
    const score = [
      '// leading comment',
      '如梦人生 by 范逸徐 // 2026',
      'instruments:Vocal',
      '  { |4/4 |=C |vb120 }||        |',
      '                  >4||1 2 3 4 |',
      '                   }||        |',
      '',
      'FirstWork by Alice',
      'instruments:PNO',
      '  { |3/4 |=G |vb96  }||      |',
      '                  *4||5 6 7 |',
      '                   }||      |',
      '',
      '第二乐章 by 范逸徐 // 续',
      'instruments:PNO',
      '  { |4/4 |=F |vb100 }||        |',
      '                  *4||1 3 5 6 |',
      '                   }||        |',
    ].join('\n');
    const ast = await parseViaWasm(score);
    expect(ast.works.map((w) => ({ title: w.title, author: w.author }))).toEqual([
      { title: '如梦人生', author: '范逸徐' },
      { title: 'FirstWork', author: 'Alice' },
      { title: '第二乐章', author: '范逸徐' },
    ]);
  });
});
