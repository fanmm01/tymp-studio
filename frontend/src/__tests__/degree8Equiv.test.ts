import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { AstResponse } from '../api/types';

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

let cached: WasmMod | null = null;
async function loadWasm(): Promise<WasmMod> {
  if (cached) return cached;
  const mod = (await import(pathToFileURL(wasmJsPath).href)) as {
    default: (opts: { locateFile: (p: string) => string }) => Promise<WasmMod>;
  };
  cached = await mod.default({
    locateFile: (p) => (p.endsWith('.wasm') ? wasmBinPath : path.join(path.dirname(wasmJsPath), p)),
  });
  return cached;
}

async function parseMidis(score: string): Promise<number[]> {
  const m = await loadWasm();
  const b = enc.encode(score);
  const inPtr = m._malloc(b.byteLength + 1);
  const outLen = m._malloc(4);
  m.HEAPU8.set(b, inPtr);
  m.HEAPU8[inPtr + b.byteLength] = 0;
  try {
    const p = m._tymp_wasm_parse_ast(inPtr, b.byteLength, 1, outLen);
    if (!p) throw new Error(m.UTF8ToString(m._tymp_wasm_last_error()));
    const len = m.getValue(outLen, 'i32');
    const copy = new Uint8Array(len);
    copy.set(m.HEAPU8.subarray(p, p + len));
    m._tymp_wasm_free(p);
    const ast = JSON.parse(dec.decode(copy)) as AstResponse;
    return (ast.voices[0]?.notes ?? []).filter((n) => !n.isRest).map((n) => n.midi);
  } finally {
    m._free(inPtr);
    m._free(outLen);
  }
}

const makeScore = (aux: string, music: string, key = 'C') =>
  `Test by U\ninstruments: PNO\n#timestamp:     |||   .   .   .   |   .   .   .   |\n{ |4/4 |=${key} |vb120 }||\n                ||${aux}\n/*LV*/ >4       ||${music}\n}               ||\n`;

describe("C99 WASM degree 8 === 1' equivalence regression", () => {
  it("resolves 8 identically to 1' across all 7 predecessors (fixing prev 4/5/6 double-octave bug)", async () => {
    for (let prev = 1; prev <= 7; prev++) {
      expect(await parseMidis(makeScore('', `${prev}   8   `))).toEqual(
        await parseMidis(makeScore('', `${prev}   1'  `))
      );
      expect(await parseMidis(makeScore('', `${prev}   8'  `))).toEqual(
        await parseMidis(makeScore('', `${prev}   1'' `))
      );
      expect(await parseMidis(makeScore('', `${prev}   8.  `))).toEqual(
        await parseMidis(makeScore('', `${prev}   1   `))
      );
      expect(await parseMidis(makeScore('', `${prev}   8.. `))).toEqual(
        await parseMidis(makeScore('', `${prev}   1.  `))
      );
      expect(await parseMidis(makeScore("    '", `${prev}   8   `))).toEqual(
        await parseMidis(makeScore('', `${prev}   1'' `))
      );
      expect(await parseMidis(makeScore('    .', `${prev}   8   `))).toEqual(
        await parseMidis(makeScore('', `${prev}   1   `))
      );
    }
    // Concrete regression check: 4->8, 5->8, 6->8 must all land on C5 (72), NOT C6 (84)!
    expect(await parseMidis(makeScore('', '4   8   '))).toEqual([65, 72]);
    expect(await parseMidis(makeScore('', '5   8   '))).toEqual([67, 72]);
    expect(await parseMidis(makeScore('', '6   8   '))).toEqual([69, 72]);
    expect(await parseMidis(makeScore('', '7   8   '))).toEqual([71, 84]);
    // First note without anchor: 8 === 1'
    expect(await parseMidis(makeScore('', '8   5   '))).toEqual(
      await parseMidis(makeScore('', "1'  5   "))
    );
    // Fixed accidental |@[1+] applies identically to 8 and 1'
    expect(await parseMidis(makeScore('|@[1+]', '5   8   '))).toEqual([67, 73]);
  });
});
