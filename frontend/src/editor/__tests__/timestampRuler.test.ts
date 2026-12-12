import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AstResponse, AstTimeSeg } from '../../api/types';
import { buildTimestampRulerBody, syncTimestampRulers } from '../timestampRuler';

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

function wasmParseAst(m: WasmMod, text: string): AstResponse {
  const b = enc.encode(text);
  const ptr = m._malloc(b.byteLength + 1);
  const outLenPtr = m._malloc(4);
  m.HEAPU8.set(b, ptr);
  m.HEAPU8[ptr + b.byteLength] = 0;
  try {
    const resPtr = m._tymp_wasm_parse_ast(ptr, b.byteLength, 0, outLenPtr);
    if (!resPtr) throw new Error(m.UTF8ToString(m._tymp_wasm_last_error()) || 'WASM parse error');
    const len = m.getValue(outLenPtr, 'i32');
    const out = new Uint8Array(len);
    out.set(m.HEAPU8.subarray(resPtr, resPtr + len));
    m._tymp_wasm_free(resPtr);
    return JSON.parse(dec.decode(out)) as AstResponse;
  } finally {
    m._free(ptr);
    m._free(outLenPtr);
  }
}

describe('timestampRuler auto-sync & multi-meter alignment', () => {
  it('builds exact multi-meter ruler bodies across 3/4 -> 4/4 -> 6/8 -> 16/16 and is idempotent', () => {
    const segs: AstTimeSeg[] = [
      { work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 12, beats: 3, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 120 },
      { work: 0, group: 0, startCol: 12, measureBase: 1, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 120 },
      { work: 0, group: 0, startCol: 28, measureBase: 2, mcols: 12, beats: 6, beatType: 8, accu: 2, fifths: 0, isMinor: false, tempo: 120 },
      { work: 0, group: 0, startCol: 40, measureBase: 3, mcols: 16, beats: 16, beatType: 16, accu: 1, fifths: 0, isMinor: false, tempo: 120 },
    ];
    const r = buildTimestampRulerBody(segs, 45);
    // 12 (3/4) + 16 (4/4) + 12 (6/8) + 16 (16/16) = 56 cols exact!
    expect(r.body.length).toBe(56);
    expect(r.measureCount).toBe(4);
    expect(r.body.slice(0, 12)).toBe('|   .   .   ');
    expect(r.body.slice(12, 28)).toBe('|   .   .   .   ');
    expect(r.body.slice(28, 40)).toBe('| . . . . . ');
    expect(r.body.slice(40, 56)).toBe('|...............');
    // Idempotent when re-run on its own length
    expect(buildTimestampRulerBody(segs, r.body.length).body).toBe(r.body);
  });

  it('excludes CJK lyric row width, never shrinks empty templates, and never inserts lines in auto mode', async () => {
    const m = await loadWasm();
    const score = [
      'Lyric Test by Tester',
      'instruments: PNO',
      '#timestamp:     |||   .   .   .   |   .   .   .   ',
      '{ |4/4 |=C |vb120 }||',
      '/*LV*/ >4       ||1   2   3   4   ',
      '/*lyrics*/      ||' + '超长中文歌词不应该撑宽节拍指示行'.repeat(12),
      '}               ||',
      '',
    ].join('\n');

    const ast = wasmParseAst(m, score);
    const res = syncTimestampRulers(score, ast, { insertMissing: false });
    // Existing #timestamp: is 2 bars (32 cols), melody is 1 bar (16 cols), lyrics are huge -> MUST stay 32 cols!
    expect(res.changed).toBe(false);
    expect(res.text).toBe(score);

    // Score with NO #timestamp: line: auto mode does NOT insert, manual mode inserts & shifts @lN refs!
    const noTs = [
      'Legacy by Tester',
      'instruments: PNO',
      '{ |4/4 |=C |vb120 }||',
      'melody >4       ||1   2   3   4   5   6   7   1   ',
      'harmony >4      ||@l4',
      '}               ||',
      '',
    ].join('\n');
    const astNoTs = wasmParseAst(m, noTs);
    const autoRes = syncTimestampRulers(noTs, astNoTs, { insertMissing: false });
    expect(autoRes.changed).toBe(false);
    expect(autoRes.text.split('\n').length).toBe(noTs.split('\n').length);

    const manualRes = syncTimestampRulers(noTs, astNoTs, { insertMissing: true });
    expect(manualRes.changed).toBe(true);
    expect(manualRes.insertedLines).toBe(1);
    expect(manualRes.insertedAt1Based).toEqual([3]);
    expect(manualRes.text).toContain('#timestamp:        |||   .   .   .   |   .   .   .   ');
    // Line 4 melody moved to line 5 -> `@l4` MUST be shifted to `@l5`!
    expect(manualRes.text).toContain('harmony >4      ||@l5');
  });

  it('auto-completes a deterministic truncated multi-meter fixture without new diagnostics', async () => {
    const raw = [
      'Ruler by Tester', 'instruments: PNO', '#timestamp:     |||   .   .   ',
      '{ |3/4 |=C }    ||            |16/16          |6/8',
      '>4              ||' + '1   2   3   '.repeat(160),
      '#timestamp:     |||   .   .   ', '}               ||', ''
    ].join('\n');
    const m = await loadWasm();
    const beforeAst = wasmParseAst(m, raw);
    const beforeLines = raw.replace(/\r\n/g, '\n').split('\n');
    const origL3Music = beforeLines[2].slice(beforeLines[2].indexOf('||') + 2);
    expect(origL3Music.length).toBeLessThan(300); // originally truncated at 16 bars (192 cols)

    const synced = syncTimestampRulers(raw, beforeAst, { insertMissing: false });
    expect(synced.changed).toBe(true);
    expect(synced.updatedLines).toBe(2); // L3 & L6
    expect(synced.insertedLines).toBe(0);

    const afterLines = synced.text.replace(/\r\n/g, '\n').split('\n');
    expect(afterLines.length).toBe(beforeLines.length); // ZERO line count shift!
    const l3Music = afterLines[2].slice(afterLines[2].indexOf('||') + 2);
    const l6Music = afterLines[5].slice(afterLines[5].indexOf('||') + 2);
    expect(l3Music).toBe(l6Music);
    expect(l3Music.length).toBeGreaterThan(1800);
    // Verify mid-score meter change markers (e.g. 16/16 `|...............` and 6/8 `| . . . . . `)
    expect(l3Music).toContain('|...............');
    expect(l3Music).toContain('| . . . . . ');

    // Re-parse synced file in real WASM: ZERO new diagnostics & identical note/timeSeg counts!
    const afterAst = wasmParseAst(m, synced.text);
    expect(afterAst.diagnostics.length).toBe(beforeAst.diagnostics.length);
    expect(afterAst.timeSegs.length).toBe(beforeAst.timeSegs.length);

    // Strictly idempotent on second run
    const second = syncTimestampRulers(synced.text, afterAst, { insertMissing: false });
    expect(second.changed).toBe(false);
    expect(second.text).toBe(synced.text);
  });
});
