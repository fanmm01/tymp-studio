import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { AstResponse } from '../../api/types';
import {
  convertSvpBytesToTymp,
  inspectSvpBytes,
  parsePartsOption,
} from '../svpToTymp';

interface WasmMod {
  _malloc: (n: number) => number;
  _free: (p: number) => void;
  _tymp_wasm_free: (p: number) => void;
  _tymp_wasm_last_error: () => number;
  _tymp_wasm_parse_ast: (txtPtr: number, len: number, nolyrics: number, outLenPtr: number) => number;
  _tymp_wasm_export_svp: (txtPtr: number, len: number, optsPtr: number, outLenPtr: number) => number;
  UTF8ToString: (ptr: number) => string;
  getValue: (ptr: number, type: string) => number;
  HEAPU8: Uint8Array;
}

const repoRoot = path.resolve(process.cwd(), '..');
const fixtureDir = path.join(repoRoot, 'internal', 'converter', 'testdata', 'svp');
const wasmJsPath = path.join(repoRoot, 'frontend', 'public', 'wasm', 'tymp-core.js');
const wasmBinPath = path.join(repoRoot, 'frontend', 'public', 'wasm', 'tymp-core.wasm');

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8');
let cachedMod: WasmMod | null = null;

async function loadWasm(): Promise<WasmMod> {
  if (cachedMod) return cachedMod;
  const mod = (await import(pathToFileURL(wasmJsPath).href)) as {
    default: (opts: { locateFile: (p: string) => string }) => Promise<WasmMod>;
  };
  cachedMod = await mod.default({
    locateFile: (p) => (p.endsWith('.wasm') ? wasmBinPath : path.join(path.dirname(wasmJsPath), p)),
  });
  return cachedMod;
}

function allocStr(m: WasmMod, s: string): { ptr: number; len: number } {
  const b = enc.encode(s);
  const ptr = m._malloc(b.byteLength + 1);
  m.HEAPU8.set(b, ptr);
  m.HEAPU8[ptr + b.byteLength] = 0;
  return { ptr, len: b.byteLength };
}

function takeBuf(m: WasmMod, ptr: number, outLenPtr: number): Uint8Array {
  if (!ptr) throw new Error(m.UTF8ToString(m._tymp_wasm_last_error()) || 'WASM error');
  const len = m.getValue(outLenPtr, 'i32');
  const out = new Uint8Array(len);
  out.set(m.HEAPU8.subarray(ptr, ptr + len));
  m._tymp_wasm_free(ptr);
  return out;
}

async function wasmParseAst(text: string): Promise<AstResponse> {
  const m = await loadWasm();
  const outLen = m._malloc(4);
  const inp = allocStr(m, text);
  try {
    const p = m._tymp_wasm_parse_ast(inp.ptr, inp.len, 0, outLen);
    return JSON.parse(dec.decode(takeBuf(m, p, outLen))) as AstResponse;
  } finally {
    m._free(inp.ptr);
    m._free(outLen);
  }
}

async function wasmExportSvp(text: string, opts: Record<string, unknown> = {}): Promise<Uint8Array> {
  const m = await loadWasm();
  const outLen = m._malloc(4);
  const inp = allocStr(m, text);
  const op = allocStr(m, JSON.stringify(opts));
  try {
    const p = m._tymp_wasm_export_svp(inp.ptr, inp.len, op.ptr, outLen);
    return takeBuf(m, p, outLen);
  } finally {
    m._free(inp.ptr);
    m._free(op.ptr);
    m._free(outLen);
  }
}

function readFixture(name: string): Uint8Array {
  return new Uint8Array(fs.readFileSync(path.join(fixtureDir, name)));
}

describe('SVP -> .tymp offline TypeScript engine & WASM parity', () => {
  it('inspects and converts SV2 multi-track fixture with UTF-8 BOM + trailing NUL bytes', async () => {
    const raw = readFixture('basic_sv2_multi_track.svp');
    const withQuirks = new Uint8Array(3 + raw.byteLength + 3);
    withQuirks.set([0xef, 0xbb, 0xbf], 0);
    withQuirks.set(raw, 3);
    withQuirks.set([0x00, 0x00, 0x0a], 3 + raw.byteLength);

    const insp = inspectSvpBytes(withQuirks, 'night_light.svp');
    expect(insp.version).toBe(196);
    expect(insp.skippedAudioTracks).toBe(1);
    expect(insp.tracks).toHaveLength(2);
    expect(insp.tracks[0].name).toBe('主唱 Lead');
    expect(insp.tracks[0].noteCount).toBe(5);
    expect(insp.tracks[0].breathCount).toBe(1);
    expect(insp.declaredKey?.key).toBe('bA');

    const res = convertSvpBytesToTymp(withQuirks, 'night_light.svp');
    expect(res.keyUsed).toBe('bA');
    expect(res.trackCount).toBe(2);
    expect(res.noteCount).toBe(8);
    expect(res.skippedBreathNotes).toBe(1);
    expect(res.skippedMutedNotes).toBe(1);
    expect(res.tympText).toContain('褪[p:t u i]');

    const ast = await wasmParseAst(res.tympText);
    const errs = (ast.diagnostics ?? []).filter((d) => d.severity === 'error');
    expect(errs).toEqual([]);
    expect(ast.voices).toHaveLength(2);

    const leadPitched = ast.voices[0].notes.filter((n) => !n.isRest && !n.isChord);
    expect(leadPitched.map((n) => n.midi)).toEqual([68, 70, 72, 75, 80]);
    expect(leadPitched.map((n) => (n.tieLyric ? '-' : n.lyric))).toEqual(['夜', '褪', '-', '光', '明']);
    expect(leadPitched[1].lyricRuby).toBe('p:t u i');
  });

  it('expands SV1 library[] + groups[] with blickOffset/pitchOffset/clip, multi-meter/tempo, and Krumhansl key detection', async () => {
    const raw = readFixture('sv1_library_groups_meter_tempo.svp');
    const res = convertSvpBytesToTymp(raw, 'sv1_demo.svp');
    expect(res.keyUsed).toBe('G');
    expect(res.thinnedTempos).toBeGreaterThanOrEqual(1);
    expect(res.noteCount).toBe(10);
    expect(res.tympText).not.toContain('被裁掉');
    expect(res.tympText).toContain('|6/8|vb138');
    expect(res.tympText).toContain('|3/4|vb108.5');

    const ast = await wasmParseAst(res.tympText);
    expect((ast.diagnostics ?? []).filter((d) => d.severity === 'error')).toEqual([]);
    const pitched = ast.voices[0].notes.filter((n) => !n.isRest && !n.isChord);
    expect(pitched.map((n) => n.midi)).toEqual([67, 71, 74, 78, 67, 69, 71, 79, 81, 83]);
  });

  it('detects 1-beat & 2-beat triplets, splits >2-bar sustains, and wraps edge ASCII lyrics safely', async () => {
    const raw = readFixture('triplets_and_long_sustain.svp');
    const res = convertSvpBytesToTymp(raw, 'triplets.svp');
    expect(res.tripletCount).toBe(3);
    expect(res.autoSplitCount).toBe(1);
    expect(res.tympText).toContain('%123');
    expect(res.tympText).toContain('%_56');
    expect(res.tympText).toContain('%%176');
    expect(res.tympText).toContain('*l|"1st a -"');

    const ast = await wasmParseAst(res.tympText);
    expect((ast.diagnostics ?? []).filter((d) => d.severity === 'error')).toEqual([]);
    expect(ast.voices).toHaveLength(2);
    const v2Lyrs = ast.voices[1].notes
      .filter((n) => !n.isRest && !n.isChord)
      .map((n) => (n.tieLyric ? '-' : n.lyric));
    expect(v2Lyrs).toEqual(['1st', 'a', '-']);
  });

  it('round-trips .tymp -> WASM exportSVP -> convertSvpBytesToTymp -> WASM parseAST losslessly', async () => {
    const origTymp = [
      '往返验真曲 by Tymp',
      'instruments: PNO',
      '#timestamp:                                                     |||   .   .   .   |   .   .   .   |',
      '{ |4/4 |=bA |vb104 }                                            ||                |vb128',
      'chords,eg.C,Am,Bmin7:                                           ||',
      "                                                                ||            '               '",
      '/*LV.pitch range of 1st note:*/ >4                              ||1   2   3   5   6   5   3   1   ',
      '                                                                ||                -',
      '/*lyrics*/                                                      ||春 褪[p:t u i] - 归 去 来 兮 梦',
      '                                                                ||',
      '[/*Harmony*/ >4                                                 ||3   4   5   7   1   7   5   3   ',
      '                                                                ||',
      '/*lyrics*/                                                      ||春 褪 - 归 去 来 兮 梦',
      '}                                                               ||',
    ].join('\n') + '\n';

    const origAst = await wasmParseAst(origTymp);
    const svpBytes = await wasmExportSvp(origTymp, { vocalsOnly: true, language: 'mandarin', uuidSeed: 42 });
    const reimp = convertSvpBytesToTymp(svpBytes, 'roundtrip.svp');
    const reAst = await wasmParseAst(reimp.tympText);

    expect((reAst.diagnostics ?? []).filter((d) => d.severity === 'error')).toEqual([]);
    expect(reAst.voices).toHaveLength(origAst.voices.length);

    for (let vi = 0; vi < origAst.voices.length; vi++) {
      const oNotes = origAst.voices[vi].notes.filter((n) => !n.isRest && !n.isChord);
      const rNotes = reAst.voices[vi].notes.filter((n) => !n.isRest && !n.isChord);
      expect(rNotes.map((n) => n.midi)).toEqual(oNotes.map((n) => n.midi));
      expect(rNotes.map((n) => (n.tieLyric ? '-' : n.lyric))).toEqual(
        oNotes.map((n) => (n.tieLyric ? '-' : n.lyric))
      );
    }
    const rLead = reAst.voices[0].notes.filter((n) => !n.isRest && !n.isChord);
    expect(rLead[1].lyricRuby).toBe('p:t u i');
  });

  it('encodes Minor keys accurately matching C99 do-based minor semantics', async () => {
    const svpBytes = enc.encode(
      JSON.stringify({
        version: 196,
        time: { meter: [{ index: 0, numerator: 4, denominator: 4 }], tempo: [{ position: 0, bpm: 100 }] },
        tracks: [
          {
            name: 'Minor Lead',
            mainGroup: {
              uuid: 'g1',
              musicalScale: { type: 'Minor', root: 'A' },
              notes: [69, 71, 72, 74, 76, 77, 80, 81].map((pitch, idx) => ({
                onset: idx * 352800000,
                duration: 352800000,
                pitch,
                lyrics: '啊',
              })),
            },
            mainRef: { groupID: 'g1', blickAbsoluteBegin: 0, blickAbsoluteEnd: -1, blickOffset: 0, pitchOffset: 0 },
            groups: [],
          },
        ],
      })
    );
    const res = convertSvpBytesToTymp(svpBytes, 'minor.svp', { keyMode: 'svp' });
    expect(res.keyUsed).toBe('Am');
    const ast = await wasmParseAst(res.tympText);
    const pitched = ast.voices[0].notes.filter((n) => !n.isRest && !n.isChord);
    expect(pitched.map((n) => n.midi)).toEqual([69, 71, 72, 74, 76, 77, 80, 81]);
  });

  it('rejects empty, corrupt, or audio-only .svp files cleanly and parses parts filter', () => {
    expect(() => inspectSvpBytes(new Uint8Array(0), 'empty.svp')).toThrow(/空/);
    expect(() => inspectSvpBytes(enc.encode('not json'), 'bad.svp')).toThrow(/无效/);
    const audioOnly = enc.encode(
      JSON.stringify({
        version: 196,
        tracks: [{ name: 'BGM', mainGroup: { notes: [] }, mainRef: { isInstrumental: true, audio: { filename: 'bgm.wav' } } }],
      })
    );
    expect(() => convertSvpBytesToTymp(audioOnly, 'bgm.svp')).toThrow(/不包含任何可导入/);
    expect(parsePartsOption('2, 1, 2, bad, 0')).toEqual([1, 0]);
  });

  it.skipIf(process.env.TYMP_RUN_GO_PARITY !== '1')(
    'produces byte-for-byte identical .tymp output as Go internal/converter across all 3 shared golden fixtures',
    () => {
      const goOut = execFileSync(
        'go',
        ['test', './internal/converter/...', '-run', 'TestSvpGoldenDumpForParity', '-v', '-count=1'],
        { cwd: repoRoot, encoding: 'utf-8', env: { ...process.env, TYMP_DUMP_SVP_PARITY: '1' } }
      );
      const fixtures = [
        'basic_sv2_multi_track.svp',
        'sv1_library_groups_meter_tempo.svp',
        'triplets_and_long_sustain.svp',
      ];
      for (const name of fixtures) {
        const markerStart = `<<<SVP_PARITY_START:${name}>>>`;
        const markerEnd = `<<<SVP_PARITY_END:${name}>>>`;
        const sIdx = goOut.indexOf(markerStart);
        const eIdx = goOut.indexOf(markerEnd);
        expect(sIdx, `missing Go parity dump for ${name}`).toBeGreaterThanOrEqual(0);
        expect(eIdx).toBeGreaterThan(sIdx);
        const goTymp = JSON.parse(goOut.slice(sIdx + markerStart.length, eIdx)) as string;
        const tsRes = convertSvpBytesToTymp(readFixture(name), name);
        expect(tsRes.tympText, `Go vs TS output mismatch on ${name}`).toBe(goTymp);
      }
    }
  );
});
