import { buildGridDeleteTx, buildNoteInputTx } from '../../editor/deleteTransaction';
import type { AppliedUndo, Transaction } from '../../editor/documentModel';
import { naturalize } from '../../editor/auxTransaction';
import { applyTransactionText } from '../../editor/documentModel';
import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AstResponse } from '../../api/types';
import { parsePairingString } from '../../api/serverProfiles';
import { LocalWorkspaceStore } from '../../storage/opfsStore';
import { renderJianpuSVG } from '../jianpuSvg';
import { extractNotes, buildTimeline, getActiveTempoInfoAt } from '../../audio/AudioEngine';
import { buildSmfFromAst } from '../smfBuilder';

interface WasmMod {
  _malloc: (n: number) => number;
  _free: (p: number) => void;
  _tymp_wasm_free: (p: number) => void;
  _tymp_wasm_last_error: () => number;
  _tymp_wasm_parse_ast: (txtPtr: number, len: number, nolyrics: number, outLenPtr: number) => number;
  _tymp_wasm_list_instruments: (outLenPtr: number) => number;
  _tymp_wasm_export_musicxml: (txtPtr: number, len: number, nolyrics: number, dumpExp: number, workIdx: number, outLenPtr: number) => number;
  _tymp_wasm_export_svp: (txtPtr: number, len: number, optsPtr: number, outLenPtr: number) => number;
  _tymp_wasm_import_musicxml: (xmlPtr: number, len: number, partsPtr: number, outLenPtr: number) => number;
  _tymp_wasm_run_tool: (txtPtr: number, len: number, subcmdPtr: number, argsPtr: number, outLenPtr: number) => number;
  UTF8ToString: (ptr: number) => string;
  getValue: (ptr: number, type: string) => number;
  HEAPU8: Uint8Array;
}

const repoRoot = path.resolve(process.cwd(), '..');
const wasmJsPath = path.join(repoRoot, 'frontend', 'public', 'wasm', 'tymp-core.js');
const wasmBinPath = path.join(repoRoot, 'frontend', 'public', 'wasm', 'tymp-core.wasm');
// A running desktop instance can lock core/*.exe. Accept a newer local release build.
const nativeDirs = [path.join(repoRoot, 'core'), path.join(repoRoot, 'dist', 'v1.4.1', 'windows', 'core')];
const buildTime = (dir: string) => fs.statSync(path.join(dir, 'tymp2musicxml.exe'), { throwIfNoEntry: false })?.mtimeMs ?? 0;
const coreDir = process.env.TYMP_TEST_CORE || process.env.TYMP_CORE_DIR || nativeDirs.sort((a,b) => buildTime(b) - buildTime(a))[0];
const nativeXmlExe = path.join(coreDir, 'tymp2musicxml.exe');
const nativeSvpExe = path.join(coreDir, 'tymp2svp.exe');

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
  if (!ptr) {
    throw new Error(m.UTF8ToString(m._tymp_wasm_last_error()) || 'WASM error');
  }
  const len = m.getValue(outLenPtr, 'i32');
  const out = new Uint8Array(len);
  out.set(m.HEAPU8.subarray(ptr, ptr + len));
  m._tymp_wasm_free(ptr);
  return out;
}

function wasmParseAst(m: WasmMod, text: string): AstResponse {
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

const SAMPLE_78 = [
  '天堂漫游舞Demo by Test',
  'instruments: PNO',
  '                                                     #timestamp:|||   .   .   .   | . . . . . . |   .   .   .   ',
  '               { |4/4 |=C |vb128 &gt: {a=E2,b=A2,c=D3,d=G3,e=B3,f=E4}}||                |7/8          |4/4            ',
  '                                          chords,eg.C,Am,Bmin7:||C               Dm            G               ',
  '                              /*LV.pitch range of 1st note:*/ >4||1   3   5   3   2 3 4 5 6 5 4 5               ',
  '                                                      /*lyrics*/||轻  风  掠  过  七拍漫游自由飞翔              ',
  '                                                               }||',
  '',
].join('\n');

function findCorpusFile(pattern: RegExp): string | null {
  const roots = [path.resolve('d:/Datastruct/luoguc'), path.join(repoRoot, 'sample_workspace')];
  for (const r of roots) {
    if (!fs.existsSync(r)) continue;
    const stack = [r];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === '.git' || ent.name === 'opt') continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) stack.push(full);
        else if (pattern.test(ent.name)) return full;
      }
    }
  }
  return null;
}

describe('Pure C99 WASM core parity, memory leak check & TS exporters', () => {
  it('lists instrument catalog via tymp-core.wasm', async () => {
    expect(fs.existsSync(wasmBinPath)).toBe(true);
    const m = await loadWasm();
    const outLen = m._malloc(4);
    try {
      const p = m._tymp_wasm_list_instruments(outLen);
      const cat = JSON.parse(dec.decode(takeBuf(m, p, outLen))) as { groups: unknown[]; prototypes: unknown[] };
      expect(cat.groups.length).toBeGreaterThan(5);
      expect(cat.prototypes.length).toBeGreaterThan(50);
    } finally {
      m._free(outLen);
    }
  });

  it('matches native C core on mid-score |7/8 AST, MusicXML, SVP v196, import round-trip, and tympTools', async () => {
    const m = await loadWasm();
    const ast = wasmParseAst(m, SAMPLE_78);
    expect(ast.timeSegs.some((s) => s.beats === 7 && s.beatType === 8)).toBe(true);

    const outLen = m._malloc(4);
    const inp = allocStr(m, SAMPLE_78);
    try {
      // Export MusicXML
      const xp = m._tymp_wasm_export_musicxml(inp.ptr, inp.len, 0, 0, 0, outLen);
      const xml = dec.decode(takeBuf(m, xp, outLen));
      expect(xml).toContain('<beats>7</beats>');
      expect(xml).toContain('<beat-type>8</beat-type>');

      // Import MusicXML back to .tymp preserving |7/8
      const xinp = allocStr(m, xml);
      const empty = allocStr(m, '');
      try {
        const ip = m._tymp_wasm_import_musicxml(xinp.ptr, xinp.len, empty.ptr, outLen);
        const rtTymp = dec.decode(takeBuf(m, ip, outLen));
        expect(rtTymp).toContain('|7/8');
      } finally {
        m._free(xinp.ptr);
        m._free(empty.ptr);
      }

      // Export pure C99 SV2 v196 .svp
      const opts = allocStr(m, JSON.stringify({ vocalsOnly: true, uuidSeed: 42, language: 'mandarin' }));
      try {
        const sp = m._tymp_wasm_export_svp(inp.ptr, inp.len, opts.ptr, outLen);
        const svp = JSON.parse(dec.decode(takeBuf(m, sp, outLen))) as {
          version: number;
          time: { meter: Array<{ index: number; numerator: number; denominator: number }> };
          tracks: Array<{ mainGroup: { notes: unknown[] } }>;
        };
        expect(svp.version).toBe(196);
        expect(svp.time.meter.some((mt) => mt.numerator === 7 && mt.denominator === 8)).toBe(true);
        expect(svp.tracks[0].mainGroup.notes.length).toBeGreaterThanOrEqual(4);
      } finally {
        m._free(opts.ptr);
      }

      // Run tympTools add-group
      const sub = allocStr(m, 'add-group');
      const args = allocStr(m, JSON.stringify(['-t', '6/8']));
      try {
        const tp = m._tymp_wasm_run_tool(inp.ptr, inp.len, sub.ptr, args.ptr, outLen);
        const added = dec.decode(takeBuf(m, tp, outLen));
        expect(added).toContain('|6/8');
      } finally {
        m._free(sub.ptr);
        m._free(args.ptr);
      }
    } finally {
      m._free(inp.ptr);
      m._free(outLen);
    }

    // TS Jianpu SVG contains >7/8< badge
    const jp = renderJianpuSVG(ast, { workIdx: 0, measuresPerRow: 4, showChords: true, showLyrics: true });
    expect(jp.pages.length).toBeGreaterThanOrEqual(1);
    expect(jp.pages[0]).toContain('>7/8<');
    expect(jp.html).toContain('<!DOCTYPE html>');

    // TS SMF Type 1 contains MThd + FF 58 04 07 03 18 08 (7/8 meter event)
    const smf = buildSmfFromAst(ast, 0);
    expect(dec.decode(smf.subarray(0, 4))).toBe('MThd');
    const hex = Buffer.from(smf).toString('hex');
    expect(hex).toContain('ff580407031808');
  });

  it('matches native tymp2musicxml.exe & tymp2svp.exe on full 《天堂漫游舞》 and survives 20x 3.1MB 《如梦人生》 with 0 leak', async () => {
    const m = await loadWasm();
    const tiantang = findCorpusFile(/^天堂漫游舞.*\.txt$|^天堂漫游舞.*\.tymp$/);
    if (tiantang && fs.existsSync(nativeXmlExe) && fs.existsSync(nativeSvpExe)) {
      const txt = fs.readFileSync(tiantang, 'utf8');
      const wasmAst = wasmParseAst(m, txt);
      const nativeAstRaw = execFileSync(nativeXmlExe, ['-json-ast', tiantang, '-'], { maxBuffer: 64 * 1024 * 1024 });
      const nativeAst = JSON.parse(nativeAstRaw.toString('utf8')) as AstResponse;

      expect(wasmAst.works.length).toBe(nativeAst.works.length);
      expect(wasmAst.works[0].maxMeasure).toBe(nativeAst.works[0].maxMeasure);
      expect(wasmAst.timeSegs).toEqual(nativeAst.timeSegs);
      expect(wasmAst.voices.length).toBe(nativeAst.voices.length);

      // Pure C99 .svp v196 byte-exact parity with --seed 12345
      const outLen = m._malloc(4);
      const inp = allocStr(m, txt);
      const opts = allocStr(m, JSON.stringify({ vocalsOnly: true, uuidSeed: 12345, language: 'mandarin' }));
      try {
        const sp = m._tymp_wasm_export_svp(inp.ptr, inp.len, opts.ptr, outLen);
        const wasmSvp = dec.decode(takeBuf(m, sp, outLen));
        const nativeSvp = execFileSync(nativeSvpExe, [tiantang, '-', '--vocals-only', '--seed', '12345'], {
          maxBuffer: 32 * 1024 * 1024,
        }).toString('utf8');
        expect(wasmSvp).toBe(nativeSvp);
      } finally {
        m._free(inp.ptr);
        m._free(opts.ptr);
        m._free(outLen);
      }
    }

    const rumeng = findCorpusFile(/如梦人生.*最后第零个愿望\.txt$/);
    if (rumeng) {
      const txt = fs.readFileSync(rumeng, 'utf8');
      expect(Buffer.byteLength(txt, 'utf8')).toBeGreaterThan(3_000_000);
      // Warmup 2 runs
      wasmParseAst(m, txt);
      wasmParseAst(m, txt);
      const heapAfterWarmup = m.HEAPU8.byteLength;

      const times: number[] = [];
      for (let i = 0; i < 20; i++) {
        const t0 = performance.now();
        const a = wasmParseAst(m, txt);
        times.push(performance.now() - t0);
        expect(a.voices.length).toBeGreaterThan(0);
      }
      const heapAfter20 = m.HEAPU8.byteLength;
      const avgMs = times.reduce((s, v) => s + v, 0) / times.length;
      const maxMs = Math.max(...times);
      console.log(
        `[WASM BENCH 3.1MB 如梦人生 x20] avg=${avgMs.toFixed(2)}ms max=${maxMs.toFixed(2)}ms heap=${(heapAfter20 / (1024 * 1024)).toFixed(1)}MB`
      );
      expect(heapAfter20).toBe(heapAfterWarmup); // ZERO linear memory leak across 20 runs!
      expect(heapAfter20).toBeLessThanOrEqual(64 * 1024 * 1024); // <= 64 MB ceiling!
      expect(avgMs).toBeLessThan(120);
    }
  }, 30_000);

  it('parses tymp://pair URIs, JSON blobs, and bare LAN/HTTPS URLs cleanly', () => {
    expect(parsePairingString('tymp://pair?url=https://studio.example.com:8765/&token=abc123&name=Home')).toEqual({
      url: 'https://studio.example.com:8765',
      token: 'abc123',
      name: 'Home',
    });
    expect(parsePairingString('{"url":"192.168.1.25:8765","token":"tok","name":"LAN"}')).toEqual({
      url: 'http://192.168.1.25:8765',
      token: 'tok',
      name: 'LAN',
    });
    expect(parsePairingString('music.example.com')).toEqual({
      url: 'https://music.example.com',
    });
  });

  it('round-trips full 100-measure 《天堂漫游舞_人声总谱.musicxml》 (M5/M38/M63 7/8) inside WASM', async () => {
    const vocalXml = path.resolve('d:/Datastruct/luoguc/The100daysFinale/曲/gemini辅助下编曲/天堂漫游舞_人声总谱.musicxml');
    if (!fs.existsSync(vocalXml)) return;
    const m = await loadWasm();
    const xmlStr = fs.readFileSync(vocalXml, 'utf8');
    const outLen = m._malloc(4);
    const xinp = allocStr(m, xmlStr);
    const empty = allocStr(m, '');
    try {
      const ip = m._tymp_wasm_import_musicxml(xinp.ptr, xinp.len, empty.ptr, outLen);
      const tymp = dec.decode(takeBuf(m, ip, outLen));
      const ast = wasmParseAst(m, tymp);
      expect(ast.works[0].maxMeasure).toBe(100);
      const segs78 = ast.timeSegs.filter((s) => s.beats === 7 && s.beatType === 8).map((s) => s.measureBase);
      expect(segs78).toEqual([4, 37, 62]); // 0-based M5, M38, M63!

      const tinp = allocStr(m, tymp);
      const sopts = allocStr(m, JSON.stringify({ vocalsOnly: true, uuidSeed: 7, language: 'mandarin' }));
      try {
        const sp = m._tymp_wasm_export_svp(tinp.ptr, tinp.len, sopts.ptr, outLen);
        const svp = JSON.parse(dec.decode(takeBuf(m, sp, outLen))) as {
          version: number;
          time: { meter: Array<{ index: number; numerator: number; denominator: number }> };
        };
        expect(svp.version).toBe(196);
        expect(svp.time.meter.filter((mt) => mt.numerator === 7 && mt.denominator === 8).map((mt) => mt.index)).toEqual([
          4, 37, 62,
        ]);
      } finally {
        m._free(tinp.ptr);
        m._free(sopts.ptr);
      }

      const jp = renderJianpuSVG(ast, { workIdx: 0, measuresPerRow: 4, showChords: true, showLyrics: true });
      expect(jp.pages.join('')).toContain('>7/8<');
      const smf = buildSmfFromAst(ast, 0);
      expect(Buffer.from(smf).toString('hex')).toContain('ff580407031808');
    } finally {
      m._free(xinp.ptr);
      m._free(empty.ptr);
      m._free(outLen);
    }
  }, 30_000);

  it('prunes local snapshots to 30 and coalesces syncOutbox preserving earliest baseSha256', async () => {
    const store = new LocalWorkspaceStore();
    for (let i = 0; i < 35; i++) {
      await store.writeFile('prune_test.tymp', `score v${i}`, 'edit', true);
    }
    const snaps = await store.listSnapshots('prune_test.tymp');
    expect(snaps.length).toBe(30);

    await store.enqueueOutbox({ path: 'sync_test.tymp', content: 'v1', baseSha256: 'sha-base-0', reason: 'offline-1' });
    await store.enqueueOutbox({ path: 'sync_test.tymp', content: 'v2', baseSha256: 'sha-mid-1', reason: 'offline-2' });
    const box = await store.getOutbox();
    const hit = box.find((b) => b.path === 'sync_test.tymp');
    expect(hit?.content).toBe('v2');
    expect(hit?.baseSha256).toBe('sha-base-0');
    await store.removeOutbox('sync_test.tymp');
  });

  it('matches native C core on strict 8-slot tuplet cutoff, srcCol, aux "-", and renders spaced Jianpu tuplet brackets with movable-do ♭', async () => {
    const m = await loadWasm();
    const score = [
      'Tuplet Parity by Test',
      '{ |4/4 |=A |vb120 }||',
      '  || -                  -           ',
      '>4||%6543           %17-6-543-      ',
      '}||',
      '',
    ].join('\n');

    const wasmAst = wasmParseAst(m, score);
    const notes = wasmAst.voices[0].notes;
    // First beat: %654 with aux '-' at col 1 -> F natural (alter=0, srcCol=1)
    expect(notes[0].srcCol).toBe(1);
    expect(notes[0].step).toBe('F');
    expect(notes[0].alter).toBe(0);
    expect(notes[0].tmActual).toBe(3);
    expect(notes[1].srcCol).toBe(2);
    expect(notes[2].srcCol).toBe(3);
    expect(notes[3].col).toBe(4);
    expect(notes[3].tmActual).toBe(0);

    // Measure 2 (col 16): %17-6-543- -> 5-tuplet in [16, 24) + detached 3- at col 24
    const m2Notes = notes.filter((n) => n.col >= 16);
    expect(m2Notes.length).toBe(6);
    for (let i = 0; i < 5; i++) {
      expect(m2Notes[i].tmActual).toBe(5);
      expect(m2Notes[i].tmNormal).toBe(4);
    }
    expect(m2Notes[5].col).toBe(24);
    expect(m2Notes[5].srcCol).toBe(24);
    expect(m2Notes[5].tmActual).toBe(0);

    // Verify exact parity with native tymp2musicxml.exe if present
    if (fs.existsSync(nativeXmlExe)) {
      const tmp = path.join(repoRoot, 'frontend', '.tmp_tuplet_parity.tymp');
      fs.writeFileSync(tmp, score, 'utf8');
      try {
        const nativeRaw = execFileSync(nativeXmlExe, ['-json-ast', tmp, '-'], { maxBuffer: 8 * 1024 * 1024 });
        const nativeAst = JSON.parse(nativeRaw.toString('utf8')) as AstResponse;
        expect(wasmAst.voices[0].notes).toEqual(nativeAst.voices[0].notes);
      } finally {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      }
    }

    // TS Jianpu SVG renders movable-do '♭' (not '♮'), brackets for 3 and 5, and non-overlapping triplet X coords
    const jp = renderJianpuSVG(wasmAst, { workIdx: 0, measuresPerRow: 4, showChords: false, showLyrics: false });
    const svg = jp.pages[0];
    expect(svg).toContain('♭');
    expect(svg).not.toContain('♮');
    expect(svg).toContain('>3</text>');
    expect(svg).toContain('>5</text>');
    const xs = [...svg.matchAll(/<text x="([\d.]+)" y="[\d.]+" text-anchor="middle" font-size="14\.5" class="jp-num">/g)].map(
      (mt) => Number(mt[1])
    );
    expect(xs.length).toBeGreaterThanOrEqual(9);
    // First 3 notes (%654) must be strictly increasing in X (not stacked at same coordinate!)
    expect(xs[1]).toBeGreaterThan(xs[0] + 4);
    expect(xs[2]).toBeGreaterThan(xs[1] + 4);
    // Next 5 notes (%17-6-54) must also be strictly increasing in X
    for (let i = 4; i < 8; i++) {
      expect(xs[i + 1]).toBeGreaterThan(xs[i] + 4);
    }
  });

  it('matches native C core on 4-row vocal dual-aux (octave↑ + accidental↓ + lyrics) and @lN copy inside WASM', async () => {
    const m = await loadWasm();
    const score = [
      'Dual Aux WASM Parity by Test',
      '{ |4/4 |=A |vb120 }||',
      "                  ||'               ",
      '>4                ||6   5   4       ',
      '                  ||-               ',
      '/*lyrics*/        ||啊  哦  额      ',
      '                  ||                ',
      '[/*Harmony*/ >4   ||@l4             ',
      '                  ||                ',
      '/*lyrics*/        ||                ',
      '}||',
      '',
    ].join('\n');

    const wasmAst = wasmParseAst(m, score);
    expect(wasmAst.voices.length).toBe(2);
    expect(wasmAst.voices[0].auxAboveLines).toEqual([3]);
    expect(wasmAst.voices[0].auxBelowLines).toEqual([5]);
    expect(wasmAst.voices[0].lyricLines).toEqual([6]);
    // A major: 6 = F#4; above "'" -> F#5; below "-" -> F natural 5 (alter=0, octave=5)
    expect(wasmAst.voices[0].notes[0].step).toBe('F');
    expect(wasmAst.voices[0].notes[0].alter).toBe(0);
    expect(wasmAst.voices[0].notes[0].octave).toBe(5);
    expect(wasmAst.voices[0].notes[0].lyric).toBe('啊');
    // @l4 harmony inherits both above "'" and bare below "-"
    expect(wasmAst.voices[1].auxBelowLines).toEqual([9]);
    expect(wasmAst.voices[1].notes[0].step).toBe('F');
    expect(wasmAst.voices[1].notes[0].alter).toBe(0);
    expect(wasmAst.voices[1].notes[0].octave).toBe(5);

    if (fs.existsSync(nativeXmlExe)) {
      const tmp = path.join(repoRoot, 'frontend', '.tmp_dual_aux_parity.tymp');
      fs.writeFileSync(tmp, score, 'utf8');
      try {
        const nativeRaw = execFileSync(nativeXmlExe, ['-json-ast', tmp, '-'], { maxBuffer: 8 * 1024 * 1024 });
        const nativeAst = JSON.parse(nativeRaw.toString('utf8')) as AstResponse;
        expect(wasmAst.voices).toEqual(nativeAst.voices);
      } finally {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      }
    }

    const jp = renderJianpuSVG(wasmAst, { workIdx: 0, measuresPerRow: 4, showChords: false, showLyrics: true });
    expect(jp.pages[0]).toContain('♭');
    expect(jp.pages[0]).not.toContain('♮');
    expect(jp.pages[0]).toContain('啊');
  });

  it('preserves |vb tempo across mid-score meter changes in WASM AST, TS SMF, SVP, and matches native core', async () => {
    const m = await loadWasm();
    // Place directives at exact music columns:
    // L2 head: C0 |vb60, C12 |vb80, C24 |4/4, C40 |3/4, C52 |6/8, C64 |8/8, C80 |vb60, C96 |4/4
    // L4 bare below-aux row: C52 |vb90 (out-of-order vs L2 C80 and has no voice below!)
    const padTo = (base: string, items: Array<[number, string]>): string => {
      let s = '';
      for (const [col, tok] of items) {
        if (s.length < col) s += ' '.repeat(col - s.length);
        s += tok;
      }
      return base + s;
    };
    const score = [
      'Vb After Meter by Test',
      padTo('{ |3/4 |=C |vb112 }||', [
        [0, '|vb60'],
        [12, '|vb80'],
        [24, '|4/4'],
        [40, '|3/4'],
        [52, '|6/8'],
        [64, '|8/8'],
        [80, '|vb60'],
        [96, '|4/4'],
      ]),
      padTo('>4                 ||', [
        [0, '1   2   3'],
        [12, '4   5   6'],
        [24, '1   2   3   4'],
        [40, '5   6   7'],
        [52, '1 2 3 4 5 6'],
        [64, '1 2 3 4 5 6 7 1'],
        [80, '6 5 4 3 2 1 2 3'],
        [96, '1   3   5   1'],
      ]),
      padTo('                   ||', [[52, '|vb90']]),
      '}||',
      '',
    ].join('\n');

    const wasmAst = wasmParseAst(m, score);
    expect(wasmAst.timeSegs.map((s) => [s.startCol, s.beats, s.beatType, s.tempo, s.tempoValid])).toEqual([
      [0, 3, 4, 60, true],
      [24, 4, 4, 80, false],
      [40, 3, 4, 80, false],
      [52, 6, 8, 90, false],
      [64, 8, 8, 90, false],
      [96, 4, 4, 60, false],
    ]);
    expect(wasmAst.directions.some((d) => d.kind === 'tempo' && d.col === 52 && d.tempo === 90)).toBe(true);

    // Verify native C core exact parity
    if (fs.existsSync(nativeXmlExe)) {
      const tmp = path.join(repoRoot, 'frontend', '.tmp_vb_meter_parity.tymp');
      fs.writeFileSync(tmp, score, 'utf8');
      try {
        const nativeRaw = execFileSync(nativeXmlExe, ['-json-ast', tmp, '-'], { maxBuffer: 8 * 1024 * 1024 });
        const nativeAst = JSON.parse(nativeRaw.toString('utf8')) as AstResponse;
        expect(wasmAst.timeSegs).toEqual(nativeAst.timeSegs);
        expect(wasmAst.directions).toEqual(nativeAst.directions);
      } finally {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      }
    }

    // Parse Track 0 of TS SMF and assert exact tempo meta events (0xFF 0x51 0x03) without bogus meter-change resets
    const smf = buildSmfFromAst(wasmAst, 0);
    const readVLQ = (buf: Uint8Array, pos: { i: number }): number => {
      let v = 0;
      while (pos.i < buf.length) {
        const b = buf[pos.i++];
        v = (v << 7) | (b & 0x7f);
        if ((b & 0x80) === 0) break;
      }
      return v;
    };
    expect(dec.decode(smf.subarray(14, 18))).toBe('MTrk');
    const trkLen =
      ((smf[18] << 24) | (smf[19] << 16) | (smf[20] << 8) | smf[21]) >>> 0;
    const pos = { i: 22 };
    const end = 22 + trkLen;
    let tick = 0;
    const smfTempos: Array<[number, number]> = [];
    while (pos.i < end) {
      tick += readVLQ(smf, pos);
      const st = smf[pos.i++];
      if (st === 0xff) {
        const mtype = smf[pos.i++];
        const mlen = readVLQ(smf, pos);
        if (mtype === 0x51 && mlen === 3) {
          const uspq = (smf[pos.i] << 16) | (smf[pos.i + 1] << 8) | smf[pos.i + 2];
          smfTempos.push([tick, Math.round(60_000_000 / uspq)]);
        }
        pos.i += mlen;
      } else {
        break;
      }
    }
    expect(smfTempos).toEqual([
      [0, 60],
      [12 * 120, 80],
      [52 * 120, 90],
      [80 * 120, 60],
    ]);

    // Verify pure C99 WASM SVP tempo curve has chronological sorted tempo changes
    const outLen = m._malloc(4);
    const inp = allocStr(m, score);
    const opts = allocStr(m, JSON.stringify({ vocalsOnly: true, uuidSeed: 7, language: 'mandarin' }));
    try {
      const sp = m._tymp_wasm_export_svp(inp.ptr, inp.len, opts.ptr, outLen);
      const svp = JSON.parse(dec.decode(takeBuf(m, sp, outLen))) as {
        time: { tempo: Array<{ position: number; bpm: number }> };
      };
      const COL_BLICKS = 176400000;
      expect(svp.time.tempo.map((t) => [t.position, Math.round(t.bpm)])).toEqual([
        [0, 60],
        [12 * COL_BLICKS, 80],
        [52 * COL_BLICKS, 90],
        [80 * COL_BLICKS, 60],
      ]);
    } finally {
      m._free(inp.ptr);
      m._free(opts.ptr);
      m._free(outLen);
    }
  });

  it('preserves all bare /*lyrics*/ syllables when hyphen "-" is added and never leaks flat accidental onto below voice in WASM', async () => {
    const m = await loadWasm();
    const score = [
      'Lyric Dash Safety by Test',
      '{ |4/4 |=C |vb100 }||',
      '>4                 ||1   2   3   4   5   6   ',
      '/*lyrics*/         ||「听 说 - 你 今 天」       ',
      '[/*Harmony*/ >4    ||3   4   5   6   7   1   ',
      '/*lyrics*/         ||听 - 说 你 今 天         ',
      '}||',
      '',
    ].join('\n');

    const wasmAst = wasmParseAst(m, score);
    expect(wasmAst.voices.length).toBe(2);
    expect(wasmAst.voices[0].lyricLines).toEqual([4]);
    expect(wasmAst.voices[1].lyricLines).toEqual([6]);
    expect(wasmAst.voices[0].notes.map((n) => n.lyric)).toEqual(['「听', '说', null, '你', '今', '天」']);
    expect(wasmAst.voices[0].notes[2].tieLyric).toBe(true);
    // Harmony voice MUST NOT receive a leaked flat accidental from melody lyric '-'!
    expect(wasmAst.voices[1].notes.every((n) => n.alter === 0)).toBe(true);
    expect(wasmAst.voices[1].notes.map((n) => n.lyric)).toEqual(['听', null, '说', '你', '今', '天']);
    expect(wasmAst.voices[1].notes[1].tieLyric).toBe(true);

    if (fs.existsSync(nativeXmlExe)) {
      const tmp = path.join(repoRoot, 'frontend', '.tmp_lyric_dash_parity.tymp');
      fs.writeFileSync(tmp, score, 'utf8');
      try {
        const nativeRaw = execFileSync(nativeXmlExe, ['-json-ast', tmp, '-'], { maxBuffer: 8 * 1024 * 1024 });
        const nativeAst = JSON.parse(nativeRaw.toString('utf8')) as AstResponse;
        expect(wasmAst.voices).toEqual(nativeAst.voices);
      } finally {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      }
    }
  });

  it('v1.4.0: keeps |vb quarter-fixed, resolves |vbr compound 3/8 dotted-quarter + A2 re-interpretation, and |vsA-B ratios across WASM/native/MusicXML/SVP/SMF/Jianpu', async () => {
    const m = await loadWasm();
    const padTo = (base: string, items: Array<[number, string]>): string => {
      const arr = base.split('');
      for (const [col, tok] of items) {
        while (arr.length < col + tok.length) arr.push(' ');
        for (let i = 0; i < tok.length; i++) arr[col + i] = tok[i];
      }
      return arr.join('');
    };

    // Part 1: 6/8 |vbr100 (qBPM=150, ♩.=100)
    //  -> C12 plain |4/4 (A2: ♩=100, qBPM=100, tempoValid=true)
    //  -> C28 |vs6-4 (qBPM=100*4/6=66.667, ♩=66.7)
    //  -> C44 |vs3-2 (qBPM=66.667*2/3? No: 3 before = 2 after -> *2/3 = 44.444; test |vs2-3 -> *3/2 = 100!)
    //  -> C60 plain |6/8 (A2: still in vbr mode -> ♩.=100, qBPM=150, tempoValid=true)
    //  -> C72 contiguous |4/4|vs6-4 (explicit |vs6-4 suppresses A2 -> 150*4/6 = 100 at col 72!)
    //  -> C88 |vb120 then C104 |6/8 (legacy |vb mode stays qBPM=120, tempoUnit='quarter', tempoValid=false!)
    //  -> C116 invalid |vs0-4 (emits TEMPO_RATIO_INVALID diagnostic)
    const headMusic = padTo('', [
      [12, '|4/4'],
      [28, '|vs6-4'],
      [44, '|vs2-3'],
      [60, '|6/8'],
      [72, '|4/4|vs6-4'],
      [88, '|vb120'],
      [104, '|6/8'],
      [116, '|vs0-4'],
    ]);
    const voiceMusic = padTo('', [
      [0, '1   2   3   '],
      [12, '4   5   6   7   '],
      [28, '1   2   3   4   '],
      [44, '5   6   7   1   '],
      [60, '2   3   4   '],
      [72, '5   6   7   1   '],
      [88, '2   3   4   5   '],
      [104, '6   7   1   '],
      [116, '2   3   4   '],
    ]);

    const score = [
      'V14 Tempo Spec by Tester',
      `{ |6/8 |=C |vbr100 }||${headMusic}`,
      `>4                  ||${voiceMusic}`,
      '}||',
      '',
    ].join('\n');

    const wasmAst = wasmParseAst(m, score);
    expect(wasmAst.timeSegs.map((s) => [s.startCol, s.beats, s.beatType, Math.round(s.tempo * 100) / 100, Math.round((s.displayTempo ?? s.tempo) * 100) / 100, s.tempoUnit, s.tempoValid])).toEqual([
      [0, 6, 8, 150, 100, 'dotted-quarter', true],
      [12, 4, 4, 100, 100, 'quarter', true],
      [60, 6, 8, 150, 100, 'dotted-quarter', true],
      [72, 4, 4, 100, 100, 'quarter', false],
      [104, 6, 8, 120, 120, 'quarter', false],
    ]);

    // Verify |vs6-4@28, |vs2-3@44, |vs6-4@72, |vb120@88 directions
    const tempoDirs = wasmAst.directions.filter((d) => d.kind === 'tempo');
    const at28 = tempoDirs.find((d) => d.col === 28);
    const at44 = tempoDirs.find((d) => d.col === 44);
    const at72 = tempoDirs.find((d) => d.col === 72);
    const at88 = tempoDirs.find((d) => d.col === 88);
    expect(at28?.tempo).toBeCloseTo(66.667, 2);
    expect(at28?.ratioFrom).toBe(6);
    expect(at28?.ratioTo).toBe(4);
    expect(at44?.tempo).toBeCloseTo(100, 2);
    expect(at72?.tempo).toBeCloseTo(100, 2); // contiguous |4/4|vs6-4 anchored at col 72!
    expect(at88?.tempo).toBe(120);
    expect(at88?.tempoUnit).toBe('quarter');
    expect(wasmAst.diagnostics.some((d) => d.code === 'TEMPO_RATIO_INVALID')).toBe(true);

    // Verify AudioEngine & Jianpu display helpers
    expect(getActiveTempoInfoAt(wasmAst, 0, 0).label).toBe('♩.=100');
    expect(getActiveTempoInfoAt(wasmAst, 0, 12).label).toBe('♩=100');
    expect(getActiveTempoInfoAt(wasmAst, 0, 28).quarterBpm).toBeCloseTo(66.667, 2);
    expect(getActiveTempoInfoAt(wasmAst, 0, 104).label).toBe('♩=120');
    const tl = buildTimeline(wasmAst, 0);
    // Cols 0..12 (3 quarters) at 150 qBPM = 1.2s; Cols 12..28 (4 quarters) at 100 qBPM = 2.4s -> col 28 = 3.6s!
    expect(tl.colToSec(12)).toBeCloseTo(1.2, 4);
    expect(tl.colToSec(28)).toBeCloseTo(3.6, 4);

    const jp = renderJianpuSVG(wasmAst, { workIdx: 0, measuresPerRow: 4, showChords: false, showLyrics: false });
    expect(jp.pages.length).toBeGreaterThanOrEqual(1);
    expect(jp.pages[0]).toContain('♩.=100');

    // Verify MusicXML dotted-quarter <beat-unit-dot/> + <sound tempo="150"/> AND lossless MusicXML -> .tymp |vbr roundtrip!
    const outLen = m._malloc(4);
    const inp = allocStr(m, score);
    try {
      const xp = m._tymp_wasm_export_musicxml(inp.ptr, inp.len, 0, 0, 0, outLen);
      const xml = dec.decode(takeBuf(m, xp, outLen));
      expect(xml).toContain('<beat-unit>quarter</beat-unit><beat-unit-dot/><per-minute>100</per-minute>');
      expect(xml).toContain('<sound tempo="150"/>');
      expect(xml).toContain('<words>vs6-4</words>');

      // Roundtrip MusicXML import preserves |vbr100 on compound 6/8 dotted-quarter metronome
      const xmlInp = allocStr(m, xml);
      const emptyParts = allocStr(m, '');
      try {
        const ip = m._tymp_wasm_import_musicxml(xmlInp.ptr, xmlInp.len, emptyParts.ptr, outLen);
        const reTymp = dec.decode(takeBuf(m, ip, outLen));
        expect(reTymp).toContain('|vbr100.000');
      } finally {
        m._free(xmlInp.ptr);
        m._free(emptyParts.ptr);
      }
    } finally {
      m._free(inp.ptr);
      m._free(outLen);
    }

    // Verify native C core exact parity
    if (fs.existsSync(nativeXmlExe)) {
      const tmp = path.join(repoRoot, 'frontend', '.tmp_v14_tempo_parity.tymp');
      fs.writeFileSync(tmp, score, 'utf8');
      try {
        const nativeRaw = execFileSync(nativeXmlExe, ['-json-ast', tmp, '-'], { maxBuffer: 8 * 1024 * 1024 });
        const nativeAst = JSON.parse(nativeRaw.toString('utf8')) as AstResponse;
        expect(wasmAst.timeSegs).toEqual(nativeAst.timeSegs);
        expect(wasmAst.directions).toEqual(nativeAst.directions);
      } finally {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      }
    }
  });
});

describe('v1.4.1 sustain, accidental reset and export parity', () => {
  const song = (body: string, aux = '', fixed = '') => [
    'Hold by Tester', '{ |4/4 |=C ' + fixed + ' }||', '            ||' + aux,
    '>4          ||' + body, '/*lyrics*/  ||一二三四五', '}           ||', ''
  ].join('\n');

  it.each([
    ['7 %_65', [7,6,5]], ['7_65',[7,6,5]], ['%6_5',[6,5]],
    ['7 %%_654',[7,6,5,4]], ['7 %__5',[7,5]], ['7__65',[7,6,5]],
    ['7               _65',[7,6,5]], ['7 %_65432',[7,6,5,4,3,2]]
  ] as const)('holds %s with no additional attack or lyric', async (body, degrees) => {
    const m = await loadWasm();
    const score = song(body, '+');
    const ast = wasmParseAst(m, score);
    const notes = ast.voices[0].notes;
    const attacks = notes.filter(n => !n.isRest && !n.tieStop);
    expect(attacks.map(n => n.degree)).toEqual(degrees);
    expect(attacks.map(n => n.lyricSlot)).toEqual(degrees.map((_, i) => i));
    for (let i = 0; i < notes.length; i++) if (notes[i].tieStop) {
      expect(notes[i].lyricSlot).toBe(-1);
      expect(notes[i].midi).toBe(notes[i-1].midi);
    }
    expect(extractNotes(ast, x => x)).toHaveLength(degrees.length);
    if (fs.existsSync(nativeXmlExe)) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(),'tymp-hold-'));
      const tmp = path.join(dir, 'hold.tymp');
      try {
        fs.writeFileSync(tmp, score);
        const native = JSON.parse(execFileSync(nativeXmlExe, ['-json-ast', tmp, '-']).toString());
        expect(native.voices).toEqual(ast.voices);
      } finally {
        fs.unlinkSync(tmp);
        fs.rmdirSync(dir);
      }
    }
  });
  it.each(['_65','0_65','%%_654','7 - _65'])('diagnoses an orphan %s while retaining following digits', async body => {
    const ast = wasmParseAst(await loadWasm(), song(body));
    expect(ast.diagnostics.some(d => d.code === 'HOLD_NO_SOURCE')).toBe(true);
    expect(ast.voices[0].notes.filter(n => !n.isRest).map(n=>n.degree)).toContain(6);
  });
  it('preserves inversions, mark repeats, subdivision and the single-percent hard window', async () => {
    const m = await loadWasm();
    const marks = wasmParseAst(m, song('H_6   X _46', '', 'H&r"1_3_" X&r"1_3_"'));
    expect(marks.diagnostics.some(d => d.code === 'HOLD_NO_SOURCE')).toBe(false);
    expect(marks.voices[0].notes.slice(0,5).map(n=>n.midi)).toEqual([64,67,64,60,67]);
    expect(wasmParseAst(m,song('1|__1234  6')).voices[0].notes.map(n=>n.degree)).toEqual([1,6]);
    const notes = wasmParseAst(m,song('%17-6-543-')).voices[0].notes;
    expect(notes.map(n => n.tmActual)).toEqual([5,5,5,5,5,0]);
  });
  it('enforces the two-bar limit through repeated holds', async () => {
    const ast = wasmParseAst(await loadWasm(), song('7' + '_'.repeat(35) + '6'));
    expect(extractNotes(ast, x => x)[0].endSec).toBe(32);
  });
  it('splits the last held member at two bars without advancing the next attack', async () => {
    const ast = wasmParseAst(await loadWasm(), song('7' + ' '.repeat(30) + '%__5'));
    const sounding = extractNotes(ast, x => x);
    expect(sounding).toHaveLength(2);
    expect(sounding[0].endSec).toBe(32);
    expect(sounding[1].startSec).toBeCloseTo(31 + 8/3);
  });
  it('keeps 7 through the first third and merges the chain for audio, MIDI and SVP', async () => {
    const m = await loadWasm();
    const score = song('7 %_65');
    const ast = wasmParseAst(m, score);
    const notes = extractNotes(ast, x=>x);
    expect(notes[0].endSec).toBeCloseTo(2+4/3);
    expect(notes[1].startSec).toBeCloseTo(notes[0].endSec);
    expect(notes[2].startSec).toBeCloseTo(2+8/3);
    const smf = buildSmfFromAst(ast, 0);
    expect(Array.from(smf).filter((b,i) => (b & 0xf0) === 0x90 && smf[i+2] === 92)).toHaveLength(3);
    expect(renderJianpuSVG(ast, { workIdx: 0 }).pages[0]).toContain('>—</text>');
    const len = m._malloc(4), inp = allocStr(m,score), opts = allocStr(m,'{"vocalsOnly":true}');
    try {
      const xml = dec.decode(takeBuf(m,m._tymp_wasm_export_musicxml(inp.ptr,inp.len,0,0,0,len),len));
      expect(xml).toContain('<tie type="start"/>');
      expect(xml).toContain('<tie type="stop"/>');
      expect(xml).toContain('<actual-notes>3</actual-notes>');
      const svp = JSON.parse(dec.decode(takeBuf(m,m._tymp_wasm_export_svp(inp.ptr,inp.len,opts.ptr,len),len)));
      expect(svp.tracks[0].mainGroup.notes).toHaveLength(3);
    } finally { m._free(inp.ptr); m._free(opts.ptr); m._free(len); }
  });
  it('resets inline and stacked accidentals, retains octaves and limits natural to one note', async () => {
    const m = await loadWasm();
    const ranges = [{line:4, colStart:0,colEnd:1}];
    const reset = (s: string) => applyTransactionText(s,naturalize(s,wasmParseAst(m,s),{line:4,col:0},ranges).ops);
    const clean = reset(song("7++'  7", '-'));
    expect(clean).toContain("||7'    7");
    expect(reset(clean)).toBe(clean);
    const fixed = reset(song('7   7','+','|@[7-]'));
    expect(wasmParseAst(m,fixed).voices[0].notes.map(n=>n.midi)).toEqual([71,70]);
    expect(reset(fixed)).toBe(fixed);
  });
});

describe('same-voice lyric repair using real WASM slots', () => {
  async function score(body = '1 2 3 4', lyric = '春风又来') {
    const m = await loadWasm();
    let content = ['Repair by Tester','{ |4/4 |=C }||','>4          ||'+body,
      '/*lyrics*/  ||'+lyric,'}           ||',''].join('\n');
    let previous: AppliedUndo | undefined;
    const ast = () => wasmParseAst(m, content);
    function apply(tx: Transaction) {
      const beforeText = content;
      content = applyTransactionText(content,tx.ops);
      previous = {label:tx.label,prevCaret:tx.prevCaret!,nextCaret:tx.nextCaret!,beforeText,
        afterText:content,lyricRepair:tx.lyricRepair};
    }
    function clear(cols:number[], ripple=false) {
      apply(buildGridDeleteTx(content,ast(),{
        kind:ripple?'ripple-backspace':'delete',previous,cascadeDelete:true,
        prevCaret:{line:3,col:cols[0]},nextCaret:{line:3,col:cols[0]},
        ranges:cols.map(c=>({line:3,colStart:c,colEnd:c+1})),
      }).tx);
    }
    function type(col:number, char:string) {
      apply(buildNoteInputTx(content,ast(),{line:3,col},char,12,true,[],previous));
    }
    const lyrics = () => ast().voices[0].notes.filter(n=>n.lyricSlot>=0).map(n=>n.lyric).join('');
    return {clear,type,lyrics,text:()=>content};
  }
  it('preserves replacement and restores the missing word on a different pitch', async () => {
    const s = await score();
    s.type(2,'7');
    expect(s.lyrics()).toBe('春风又来');
    s.clear([2]);
    expect(s.lyrics()).toBe('春又来');
    s.type(2,'6');
    expect(s.lyrics()).toBe('春风又来');
    expect(s.text()).toContain('1 6 3 4');
  });
  it.each(['0','_'])('keeps later words attached through a temporary %s', async ch => {
    const s = await score();
    s.type(2,ch);
    expect(s.lyrics()).toBe('春又来');
    s.type(2,'5');
    expect(s.lyrics()).toBe('春风又来');
  });
  it('restores a batch in reverse order and keeps control syntax byte-exact', async () => {
    const s = await score('1 2 3 4','*l|"春 风 又 来"|mf');
    const original = s.text();
    s.clear([2,4]);
    expect(s.lyrics()).toBe('春来');
    s.type(4,'7');
    expect(s.lyrics()).toBe('春又来');
    s.type(2,'6');
    expect(s.text()).toBe(original.replace('1 2 3 4','1 6 7 4'));
  });
  it('preserves the original slots across consecutive clears', async () => {
    const s = await score();
    s.clear([2]); s.clear([4]); s.type(2,'6');
    expect(s.lyrics()).toBe('春风来');
    s.type(4,'7');
    expect(s.lyrics()).toBe('春风又来');
  });
  it('never revives a lyric after a structural delete or insertion elsewhere', async () => {
    const s = await score();
    s.clear([2], true); s.type(2,'6');
    expect(s.text()).not.toContain('风');
    const t = await score();
    t.clear([2]); t.type(1,'7'); t.type(2,'5');
    expect(t.text()).not.toContain('风');
  });
});

describe('v1.4.4 review regressions: C99 WASM core, AudioEngine, Jianpu SVG & SMF parity', () => {
  it('P0-6: truncated UTF-8 lyric byte never causes WASM OOB trap or invalid JSON', async () => {
    const m = await loadWasm();
    const prefix = enc.encode('UTF8Wasm\n{ |4/4 |=C |vb120 }||\n>4||1   2   3   4   |\n/*lyrics*/ ||');
    const suffix = enc.encode('\n}||\n');
    const badBytes = new Uint8Array(prefix.length + 1 + suffix.length);
    badBytes.set(prefix, 0);
    badBytes[prefix.length] = 0xe4; // truncated 3-byte UTF-8 sequence directly before newline
    badBytes.set(suffix, prefix.length + 1);
    const outLen = m._malloc(4);
    const ptr = m._malloc(badBytes.length + 1);
    m.HEAPU8.set(badBytes, ptr);
    m.HEAPU8[ptr + badBytes.length] = 0;
    try {
      const resPtr = m._tymp_wasm_parse_ast(ptr, badBytes.length, 0, outLen);
      const parsed = JSON.parse(dec.decode(takeBuf(m, resPtr, outLen))) as AstResponse;
      expect(parsed.voices.length).toBe(1);
    } finally {
      m._free(ptr);
      m._free(outLen);
    }
  });

  it('P1-8: G major ~ resets both k=0 and k>=1 uniformly to key-diatonic F# and inline 7~ cancels |@[7-]', async () => {
    const m = await loadWasm();
    const gScore = 'GKey\n{ |4/4 |=G |vb120 }||\n  ||~   ~           |\n>4||7   7           |\n}||\n';
    const gAst = wasmParseAst(m, gScore);
    expect(gAst.voices[0].notes.slice(0, 2).map((n) => n.midi)).toEqual([66, 66]);

    const fixScore = 'FixCancel\n{ |4/4 |=C |vb120 }||\n  |||@[7-]          |\n>4||7   7~  7       |\n}||\n';
    const fixAst = wasmParseAst(m, fixScore);
    expect(fixAst.voices[0].notes.slice(0, 3).map((n) => n.midi)).toEqual([70, 71, 70]);
  });

  it('P1-9 & P1-10 & P1-11 & P1-12: empty continuation group, cross-barline tuplet, prime LCM & extreme tempo', async () => {
    const m = await loadWasm();
    const exportXml = (src: string, dumpExpanded = 0) => {
      const outLen = m._malloc(4);
      const inp = allocStr(m, src);
      try {
        const p = m._tymp_wasm_export_musicxml(inp.ptr, inp.len, 0, dumpExpanded, 0, outLen);
        return dec.decode(takeBuf(m, p, outLen));
      } finally {
        m._free(inp.ptr);
        m._free(outLen);
      }
    };

    // P1-9: Empty continuation group must not clobber Group 0 meter/tempo
    const emptyCont = 'EmptyCont\n{ |4/4 |=C |vb120 }||\n>4||1   2   3   4   |\n}||\n{ |3/4 |vb90 }||\n>4||                |\n}||\n';
    const ecAst = wasmParseAst(m, emptyCont);
    const seg0 = ecAst.timeSegs.filter((s) => s.startCol === 0);
    expect(seg0.every((s) => s.beats === 4 && Math.abs(s.tempo - 120) < 0.1)).toBe(true);

    // P1-10: Cross-barline %123 emits 5 pitched non-tie-stop onsets (C, D, C, D, E), not 8!
    const crossBar = 'CrossBar\n{ |4/4 |=C |vb120 }||\n>4||1           2 %123  |\n}||\n';
    const crossXml = exportXml(crossBar);
    expect(crossXml).not.toContain('<duration>0</duration>');
    const noteBlocks = crossXml.match(/<note>[\s\S]*?<\/note>/g) ?? [];
    const onsets = noteBlocks
      .filter((b) => !b.includes('<rest') && !b.includes('<tie type="stop"'))
      .map((b) => b.match(/<step>([A-G])<\/step>/)?.[1] ?? '');
    expect(onsets).toEqual(['C', 'D', 'C', 'D', 'E']);

    // P1-11: Prime brackets never overflow int32 divisions into negative/zero duration
    const primes = 'Primes\n{ |4/4 |=C |vb120 }||\n>4||[1234567]       [12345671234]   [1234567123456] [12345671234567123] [1234567123456712345] [12345671234567123456712] |\n}||\n';
    const primeXml = exportXml(primes);
    expect(primeXml).not.toContain('<duration>-');
    expect(primeXml).not.toContain('<duration>0<');

    // P1-12: Extreme tempo / ratio stays finite JSON
    const extTempo = 'ExtTempo\n{ |4/4 |=C |vb1e309 }||\n  |||vs1e-308-1000 |vb0x1p7 |\n>4||1   2   3   4           |\n}||\n';
    const extAst = wasmParseAst(m, extTempo);
    expect(extAst.timeSegs.every((s) => Number.isFinite(s.tempo) && s.tempo > 0)).toBe(true);
    expect(extAst.directions.every((d) => Number.isFinite(d.tempo))).toBe(true);
  });

  it('P1-14, P1-15, P2-8, P2-9: chord hold _, SVP rit. after meter switch, contiguous |vs and UTF-8 cols', async () => {
    const m = await loadWasm();
    // P1-14: {135}   _ sustains all 3 tones & %123-   0   _ does not tie across rest
    const holdChord = 'HoldChord\n{ |4/4 |=C |vb120 }||\n>4||{135}   _       |\n}||\n';
    const hcAst = wasmParseAst(m, holdChord);
    const heldMidis = hcAst.voices[0].notes.filter((n) => n.tieStop).map((n) => n.midi).sort((a, b) => a - b);
    expect(heldMidis).toEqual([60, 64, 67]);

    const holdGap = 'HoldGap\n{ |4/4 |=C |vb120 }||\n>4||%123-   0   _   |\n}||\n';
    const hgAst = wasmParseAst(m, holdGap);
    expect(hgAst.voices[0].notes.some((n) => n.col >= 12 && n.tieStop)).toBe(false);

    // P1-15: SVP rit. after 6/8 |vbr100 -> |4/4 ramps DOWN from 100 (never jumps up to 141.75)
    const ritScore = 'SVPRit\n{ |6/8 |=C |vbr100 |4/4             }||\n  ||                |rit.           |\n>4||1 2 3 4 5 6     1   2   3   4   |\n}||\n';
    const outLen = m._malloc(4);
    const inp = allocStr(m, ritScore);
    const opts = allocStr(m, JSON.stringify({ vocalsOnly: true, workIdx: 0 }));
    let svpJson: { time: { tempo: { position: number; bpm: number }[] } };
    try {
      const p = m._tymp_wasm_export_svp(inp.ptr, inp.len, opts.ptr, outLen);
      svpJson = JSON.parse(dec.decode(takeBuf(m, p, outLen)));
    } finally {
      m._free(inp.ptr);
      m._free(opts.ptr);
      m._free(outLen);
    }
    const bar2Pos = 3 * 705600000;
    const afterTempos = svpJson.time.tempo.filter((t) => t.position >= bar2Pos);
    expect(afterTempos.length).toBeGreaterThan(0);
    expect(afterTempos.every((t) => t.bpm <= 100.5)).toBe(true);

    // P2-8: Contiguous |4/4|vs6-4 does not double-modulate
    const contigVs = 'ContigVS\n{ |6/8 |=C |vbr100  |4/4|vs6-4      }||\n>4||1 2 3 4 5 6     1   2   3   4   |\n}||\n';
    const cvAst = wasmParseAst(m, contigVs);
    expect(cvAst.directions.filter((d) => d.kind === 'tempo').every((d) => d.tempo >= 80)).toBe(true);

    // P2-9: UTF-8 chord symbol Cø7 preserves char column 8 for Am7
    const utf8Chord = 'UTF8Cols\n{ |4/4 |=C |vb120 }||\nchords:||Cø7     Am7     |\n>4||1   2   3   4   |\n}||\n';
    const ucAst = wasmParseAst(m, utf8Chord);
    expect(ucAst.chords.length).toBeGreaterThanOrEqual(2);
    expect(ucAst.chords[1].col).toBe(8);
  });

  it('P2-7 TS, P2-10, P2-11 TS, P3-2 TS: Jianpu barline beams, AudioEngine dynamics, mixed grpId & SMF clamp', async () => {
    const { computeVoiceNoteSpans, extractNotes } = await import('../../audio/AudioEngine');

    // P2-11 TS: computeVoiceNoteSpans re-anchors on dden !== grpDen
    const mixedNotes = [
      { col: 0, dur: 1, durNum: 15, durDen: 1, grpId: 1, grpOrd: 0, midi: 60, step: 'C', octave: 4, alter: 0, degree: 1, isRest: false, isChord: false, tieStart: false, tieStop: false, lyricSlot: -1, lyric: null, tieLyric: false, originKind: 0, tmActual: 0, tmNormal: 0 },
      { col: 0, dur: 1, durNum: 10, durDen: 3, grpId: 1, grpOrd: 1, midi: 62, step: 'D', octave: 4, alter: 0, degree: 2, isRest: false, isChord: false, tieStart: false, tieStop: false, lyricSlot: -1, lyric: null, tieLyric: false, originKind: 0, tmActual: 3, tmNormal: 2 },
      { col: 0, dur: 1, durNum: 10, durDen: 3, grpId: 1, grpOrd: 2, midi: 64, step: 'E', octave: 4, alter: 0, degree: 3, isRest: false, isChord: false, tieStart: false, tieStop: false, lyricSlot: -1, lyric: null, tieLyric: false, originKind: 0, tmActual: 3, tmNormal: 2 },
      { col: 0, dur: 1, durNum: 10, durDen: 3, grpId: 1, grpOrd: 3, midi: 65, step: 'F', octave: 4, alter: 0, degree: 4, isRest: false, isChord: false, tieStart: false, tieStop: false, lyricSlot: -1, lyric: null, tieLyric: false, originKind: 0, tmActual: 3, tmNormal: 2 },
      { col: 0, dur: 1, durNum: 15, durDen: 1, grpId: 1, grpOrd: 4, midi: 67, step: 'G', octave: 4, alter: 0, degree: 5, isRest: false, isChord: false, tieStart: false, tieStop: false, lyricSlot: -1, lyric: null, tieLyric: false, originKind: 0, tmActual: 0, tmNormal: 0 },
    ] as unknown as AstResponse['voices'][0]['notes'];
    const spans = computeVoiceNoteSpans(mixedNotes);
    for (let i = 1; i < spans.length; i++) {
      expect(spans[i].startTick60).toBeGreaterThanOrEqual(spans[i - 1].endTick60 - 1e-6);
    }
    expect(spans[4].endTick60).toBeCloseTo(40, 4);

    // P2-10: AudioEngine getDynamicVel filters by workIdx, scope (0/1/2), partRow === voice.line, and max d.col <= col
    const dynAst: AstResponse = {
      version: 1, parseMs: 0, headWidth: 10,
      works: [{ index: 0, title: 'D', author: '', maxCol: 32, maxMeasure: 2 }],
      groups: [], rows: [], chords: [], marks: [], diagnostics: [],
      timeSegs: [{ work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 120 }],
      directions: [
        { work: 1, col: 0, kind: 'dynamic', scope: 0, partRow: -1, level: 10, text: 'fff', tempo: 0 }, // other work -> ignore!
        { work: 0, col: 16, kind: 'dynamic', scope: 1, partRow: -1, level: 9, text: 'ff', tempo: 0 }, // vocal-only at col 16
        { work: 0, col: 4, kind: 'dynamic', scope: 0, partRow: -1, level: 2, text: 'pp', tempo: 0 }, // earlier col listed later in array -> must NOT overwrite col 16!
      ],
      voices: [
        { index: 0, id: 'V1', protoId: '', nameEn: 'V', nameZh: '人声', line: 5, groupIdx: 0, workIdx: 0, isMelody: true, isHarmony: false, isAccomp: false, program: 1, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4, auxAboveLines: [], auxBelowLines: [], lyricLines: [], notes: [{ ...mixedNotes[0], col: 20, grpId: 0, durNum: 0, durDen: 0 }] },
        { index: 1, id: 'P1', protoId: '', nameEn: 'P', nameZh: '伴奏', line: 8, groupIdx: 0, workIdx: 0, isMelody: false, isHarmony: false, isAccomp: true, program: 1, kind: 0, unpitched: 0, clef: 'G', transpose: 0, octaveBase: 4, auxAboveLines: [], auxBelowLines: [], lyricLines: [], notes: [{ ...mixedNotes[0], col: 20, grpId: 0, durNum: 0, durDen: 0 }] },
      ],
    };
    const sched = extractNotes(dynAst, (c) => c * 0.125, 0);
    const vocalNote = sched.find((n) => n.voiceIdx === 0)!;
    const accompNote = sched.find((n) => n.voiceIdx === 1)!;
    // Vocal gets scope=1 level=9 (ff -> vel ~105), Accomp ignores scope=1 and uses scope=0 level=2 (pp -> vel ~45)!
    expect(vocalNote.vel).toBeGreaterThan(95);
    expect(accompNote.vel).toBeLessThan(55);

    // P2-7 TS: 3/8 Jianpu SVG emits 2 measure-scoped underline beams (never crossing middle barline)
    const ast38: AstResponse = {
      ...dynAst,
      works: [{ index: 0, title: 'T38', author: '', maxCol: 12, maxMeasure: 2 }],
      timeSegs: [{ work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 6, beats: 3, beatType: 8, accu: 4, fifths: 0, isMinor: false, tempo: 120 }],
      directions: [],
      voices: [{
        ...dynAst.voices[0],
        notes: [0, 2, 4, 6, 8, 10].map((col) => ({ ...mixedNotes[0], col, dur: 2, grpId: 0, durNum: 0, durDen: 0 })),
      }],
    };
    const jp = renderJianpuSVG(ast38, { measuresPerRow: 4 });
    const ulMatches = [...jp.pages[0].matchAll(/<line x1="([0-9.]+)"[^>]*x2="([0-9.]+)"[^>]*class="jp-ul"/g)];
    expect(ulMatches.length).toBe(2);

    // P3-2 TS & P2-11 TS: SMF builder clamps 2.0 BPM to 0xFFFFFF and keeps mixed-denom grpId monotonic
    const lowBpmAst: AstResponse = {
      ...dynAst,
      timeSegs: [{ work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 2.0, tempoValid: true }],
      directions: [],
      voices: [{ ...dynAst.voices[0], notes: mixedNotes }],
    };
    const smf = buildSmfFromAst(lowBpmAst, 0);
    // Find FF 51 03 FF FF FF
    let foundClamped = false;
    for (let i = 0; i + 5 < smf.length; i++) {
      if (smf[i] === 0xff && smf[i + 1] === 0x51 && smf[i + 2] === 0x03 && smf[i + 3] === 0xff && smf[i + 4] === 0xff && smf[i + 5] === 0xff) {
        foundClamped = true;
        break;
      }
    }
    expect(foundClamped).toBe(true);
  });
});
