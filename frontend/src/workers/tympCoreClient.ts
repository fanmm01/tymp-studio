/**
 * Main-thread client wrapper for `tympCore.worker.ts` (pure ISO C99 WASM core).
 * Includes a 15-second watchdog mirroring Go `internal/engine/engine.go`.
 */
import type { AstResponse, InstrumentCatalog } from '../api/types';
import type { WorkerReq, WorkerResp } from './tympCore.worker';

const WATCHDOG_MS = 15_000;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type WorkerReqPayload = DistributiveOmit<WorkerReq, 'id'>;

interface Pending {
  resolve: (resp: WorkerResp) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  op: WorkerReq['op'];
}

class TympCoreWasmClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private cachedInstruments: InstrumentCatalog | null = null;
  private lastAst: AstResponse | null = null;

  public isSupported(): boolean {
    return typeof Worker !== 'undefined' && typeof WebAssembly !== 'undefined';
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(new URL('./tympCore.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (ev: MessageEvent<WorkerResp>) => {
      const msg = ev.data;
      const p = this.pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(msg.id);
      p.resolve(msg);
    };
    w.onerror = (ev) => {
      this.restart(new Error(`WASM Worker error: ${ev.message || 'unknown'}`));
    };
    this.worker = w;
    return w;
  }

  public restart(reason?: Error): void {
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch { /* ignore */ }
      this.worker = null;
    }
    const err = reason ?? new Error('WASM Worker restarted');
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  private call(req: WorkerReqPayload): Promise<WorkerResp> {
    if (!this.isSupported()) {
      return Promise.reject(new Error('当前环境不支持 Web Worker / WebAssembly'));
    }
    const w = this.ensureWorker();
    const id = this.nextId++;
    return new Promise<WorkerResp>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.restart(new Error(`WASM ${req.op} 执行超时（> 15s），已自动重启核心 Worker`));
        reject(new Error(`WASM ${req.op} timed out after 15s`));
      }, WATCHDOG_MS);
      this.pending.set(id, { resolve, reject, timer, op: req.op });
      w.postMessage({ ...req, id });
    });
  }

  public async parseAST(text: string, noLyrics = false): Promise<AstResponse> {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const resp = await this.call({ op: 'parse_ast', text, noLyrics });
    if (!resp.ok) throw new Error(resp.error);
    if (resp.coalesced && this.lastAst) return this.lastAst;
    if (!resp.text) throw new Error('WASM parse_ast returned empty output');
    const ast = JSON.parse(resp.text) as AstResponse;
    if (!ast.parseMs || ast.parseMs <= 0) {
      ast.parseMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    }
    this.lastAst = ast;
    return ast;
  }

  public async listInstruments(): Promise<InstrumentCatalog> {
    if (this.cachedInstruments) return this.cachedInstruments;
    const resp = await this.call({ op: 'list_instruments' });
    if (!resp.ok || !resp.text) throw new Error(resp.ok ? 'empty instruments json' : resp.error);
    this.cachedInstruments = JSON.parse(resp.text) as InstrumentCatalog;
    return this.cachedInstruments;
  }

  public async exportMusicXML(
    text: string,
    opts?: { noLyrics?: boolean; dumpExpanded?: boolean; workIdx?: number }
  ): Promise<Uint8Array> {
    const resp = await this.call({
      op: 'export_musicxml',
      text,
      noLyrics: opts?.noLyrics,
      dumpExpanded: opts?.dumpExpanded,
      workIdx: opts?.workIdx ?? 0,
    });
    if (!resp.ok || !resp.bytes) throw new Error(resp.ok ? 'empty MusicXML' : resp.error);
    return resp.bytes;
  }

  public async exportSVP(text: string, opts?: Record<string, unknown>): Promise<Uint8Array> {
    const resp = await this.call({ op: 'export_svp', text, opts });
    if (!resp.ok || !resp.bytes) throw new Error(resp.ok ? 'empty .svp' : resp.error);
    return resp.bytes;
  }

  public async importMusicXML(xml: string, parts = ''): Promise<string> {
    const resp = await this.call({ op: 'import_musicxml', xml, parts });
    if (!resp.ok || resp.text === undefined) throw new Error(resp.ok ? 'empty .tymp' : resp.error);
    return resp.text;
  }

  public async runTool(text: string, subcmd: string, args: string[] = []): Promise<string> {
    const resp = await this.call({ op: 'run_tool', text, subcmd, args });
    if (!resp.ok || resp.text === undefined) throw new Error(resp.ok ? 'empty tool output' : resp.error);
    return resp.text;
  }
}

export const wasmCore = new TympCoreWasmClient();
