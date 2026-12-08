/// <reference lib="webworker" />
/**
 * Dedicated single-threaded Web Worker running the pure ISO C99 `tymp-core.wasm` module.
 * - Serialized queue prevents concurrent access to C global state.
 * - Stale `parse_ast` requests queued behind a newer one are automatically coalesced!
 */

interface WasmModule {
  _malloc: (n: number) => number;
  _free: (p: number) => void;
  _tymp_wasm_free: (p: number) => void;
  _tymp_wasm_last_error: () => number;
  _tymp_wasm_parse_ast: (txtPtr: number, len: number, nolyrics: number, outLenPtr: number) => number;
  _tymp_wasm_list_instruments: (outLenPtr: number) => number;
  _tymp_wasm_export_musicxml: (
    txtPtr: number,
    len: number,
    nolyrics: number,
    dumpExpanded: number,
    workIdx: number,
    outLenPtr: number
  ) => number;
  _tymp_wasm_export_svp: (txtPtr: number, len: number, optsPtr: number, outLenPtr: number) => number;
  _tymp_wasm_import_musicxml: (xmlPtr: number, len: number, partsPtr: number, outLenPtr: number) => number;
  _tymp_wasm_run_tool: (
    txtPtr: number,
    len: number,
    subcmdPtr: number,
    argsPtr: number,
    outLenPtr: number
  ) => number;
  _tymp_wasm_new_score: (
    titlePtr: number,
    authorPtr: number,
    keyPtr: number,
    num: number,
    den: number,
    speed: number,
    numHarm: number,
    numAcco: number,
    numLines: number,
    accuracy: number,
    outLenPtr: number
  ) => number;
  UTF8ToString: (ptr: number) => string;
  getValue: (ptr: number, type: string) => number;
  HEAPU8: Uint8Array;
}

export type WorkerReq =
  | { id: number; op: 'parse_ast'; text: string; noLyrics?: boolean }
  | { id: number; op: 'list_instruments' }
  | { id: number; op: 'export_musicxml'; text: string; noLyrics?: boolean; dumpExpanded?: boolean; workIdx?: number }
  | { id: number; op: 'export_svp'; text: string; opts?: Record<string, unknown> }
  | { id: number; op: 'import_musicxml'; xml: string; parts?: string }
  | { id: number; op: 'run_tool'; text: string; subcmd: string; args?: string[] }
  | {
      id: number;
      op: 'new_score';
      title: string;
      author: string;
      keyroot: string;
      num: number;
      den: number;
      speed: number;
      numHarm: number;
      numAcco: number;
      numLines: number;
      accuracy: number;
    };

export type WorkerResp =
  | { id: number; ok: true; text?: string; bytes?: Uint8Array; coalesced?: boolean }
  | { id: number; ok: false; error: string };

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8');

let modPromise: Promise<WasmModule> | null = null;

async function getModule(): Promise<WasmModule> {
  if (!modPromise) {
    modPromise = (async () => {
      const base = self.location?.origin && self.location.origin !== 'null' ? self.location.origin : '';
      const jsUrl = `${base}/wasm/tymp-core.js`;
      const wasmUrl = `${base}/wasm/tymp-core.wasm`;
      const factoryMod = (await import(/* @vite-ignore */ jsUrl)) as {
        default: (opts: { locateFile: (p: string) => string }) => Promise<WasmModule>;
      };
      return factoryMod.default({
        locateFile: (p: string) => (p.endsWith('.wasm') ? wasmUrl : `${base}/wasm/${p}`),
      });
    })();
  }
  return modPromise;
}

function allocBytes(mod: WasmModule, bytes: Uint8Array): { ptr: number; len: number } {
  const ptr = mod._malloc(bytes.byteLength + 1);
  if (!ptr) throw new Error('WASM OOM allocating input buffer');
  mod.HEAPU8.set(bytes, ptr);
  mod.HEAPU8[ptr + bytes.byteLength] = 0;
  return { ptr, len: bytes.byteLength };
}

function allocStr(mod: WasmModule, s: string): { ptr: number; len: number } {
  return allocBytes(mod, enc.encode(s));
}

function readAndFree(mod: WasmModule, ptr: number, outLenPtr: number): Uint8Array {
  if (!ptr) {
    const errPtr = mod._tymp_wasm_last_error();
    const msg = errPtr ? mod.UTF8ToString(errPtr) : 'WASM call returned null';
    throw new Error(msg || 'WASM call failed');
  }
  const len = mod.getValue(outLenPtr, 'i32');
  const copy = new Uint8Array(Math.max(0, len));
  if (len > 0) {
    copy.set(mod.HEAPU8.subarray(ptr, ptr + len));
  }
  mod._tymp_wasm_free(ptr);
  return copy;
}

const queue: WorkerReq[] = [];
let busy = false;

async function execOne(req: WorkerReq): Promise<void> {
  try {
    const mod = await getModule();
    const outLenPtr = mod._malloc(4);
    try {
      switch (req.op) {
        case 'parse_ast': {
          const inp = allocStr(mod, req.text);
          try {
            const p = mod._tymp_wasm_parse_ast(inp.ptr, inp.len, req.noLyrics ? 1 : 0, outLenPtr);
            const bytes = readAndFree(mod, p, outLenPtr);
            self.postMessage({ id: req.id, ok: true, text: dec.decode(bytes) } satisfies WorkerResp);
          } finally {
            mod._free(inp.ptr);
          }
          break;
        }
        case 'list_instruments': {
          const p = mod._tymp_wasm_list_instruments(outLenPtr);
          const bytes = readAndFree(mod, p, outLenPtr);
          self.postMessage({ id: req.id, ok: true, text: dec.decode(bytes) } satisfies WorkerResp);
          break;
        }
        case 'export_musicxml': {
          const inp = allocStr(mod, req.text);
          try {
            const p = mod._tymp_wasm_export_musicxml(
              inp.ptr,
              inp.len,
              req.noLyrics ? 1 : 0,
              req.dumpExpanded ? 1 : 0,
              req.workIdx ?? 0,
              outLenPtr
            );
            const bytes = readAndFree(mod, p, outLenPtr);
            self.postMessage({ id: req.id, ok: true, bytes } satisfies WorkerResp, [bytes.buffer]);
          } finally {
            mod._free(inp.ptr);
          }
          break;
        }
        case 'export_svp': {
          const inp = allocStr(mod, req.text);
          const op = allocStr(mod, JSON.stringify(req.opts ?? {}));
          try {
            const p = mod._tymp_wasm_export_svp(inp.ptr, inp.len, op.ptr, outLenPtr);
            const bytes = readAndFree(mod, p, outLenPtr);
            self.postMessage({ id: req.id, ok: true, bytes } satisfies WorkerResp, [bytes.buffer]);
          } finally {
            mod._free(inp.ptr);
            mod._free(op.ptr);
          }
          break;
        }
        case 'import_musicxml': {
          const inp = allocStr(mod, req.xml);
          const pp = allocStr(mod, req.parts ?? '');
          try {
            const p = mod._tymp_wasm_import_musicxml(inp.ptr, inp.len, pp.ptr, outLenPtr);
            const bytes = readAndFree(mod, p, outLenPtr);
            self.postMessage({ id: req.id, ok: true, text: dec.decode(bytes) } satisfies WorkerResp);
          } finally {
            mod._free(inp.ptr);
            mod._free(pp.ptr);
          }
          break;
        }
        case 'run_tool': {
          const inp = allocStr(mod, req.text);
          const sp = allocStr(mod, req.subcmd);
          const ap = allocStr(mod, JSON.stringify(req.args ?? []));
          try {
            const p = mod._tymp_wasm_run_tool(inp.ptr, inp.len, sp.ptr, ap.ptr, outLenPtr);
            const bytes = readAndFree(mod, p, outLenPtr);
            self.postMessage({ id: req.id, ok: true, text: dec.decode(bytes) } satisfies WorkerResp);
          } finally {
            mod._free(inp.ptr);
            mod._free(sp.ptr);
            mod._free(ap.ptr);
          }
          break;
        }
        case 'new_score': {
          const tp = allocStr(mod, req.title);
          const ap = allocStr(mod, req.author);
          const kp = allocStr(mod, req.keyroot);
          try {
            const p = mod._tymp_wasm_new_score(
              tp.ptr,
              ap.ptr,
              kp.ptr,
              req.num,
              req.den,
              req.speed,
              req.numHarm,
              req.numAcco,
              req.numLines,
              req.accuracy,
              outLenPtr
            );
            const bytes = readAndFree(mod, p, outLenPtr);
            self.postMessage({ id: req.id, ok: true, text: dec.decode(bytes) } satisfies WorkerResp);
          } finally {
            mod._free(tp.ptr);
            mod._free(ap.ptr);
            mod._free(kp.ptr);
          }
          break;
        }
      }
    } finally {
      mod._free(outLenPtr);
    }
  } catch (e) {
    self.postMessage({
      id: req.id,
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    } satisfies WorkerResp);
  }
}

async function pump(): Promise<void> {
  if (busy) return;
  busy = true;
  while (queue.length > 0) {
    const req = queue.shift()!;
    await execOne(req);
  }
  busy = false;
}

self.addEventListener('message', (ev: MessageEvent<WorkerReq>) => {
  const req = ev.data;
  if (!req || typeof req.id !== 'number') return;

  // Coalesce stale queued parse_ast requests so rapid typing stays 0-lag
  if (req.op === 'parse_ast') {
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].op === 'parse_ast') {
        const dropped = queue.splice(i, 1)[0];
        self.postMessage({ id: dropped.id, ok: true, coalesced: true } satisfies WorkerResp);
      }
    }
  }
  queue.push(req);
  void pump();
});
