/**
 * Main-thread client wrapper for `audioTools.worker.ts` with progress callbacks,
 * cancellation (terminates & cleanly respawns worker), and zero-copy buffer transfers.
 */
import type { DspSeparationMode, DspSeparationResult } from '../audio/dspAudioTools';
import type { TranscriptionResult } from '../audio/pitchTranscription';
import type { TempoMeterKeyResult } from '../audio/tempoMeterDetect';
import type { AudioToolsWorkerReq, AudioToolsWorkerResp } from './audioTools.worker';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type ReqPayload = DistributiveOmit<AudioToolsWorkerReq, 'id'>;

interface PendingJob {
  resolve: (resp: Extract<AudioToolsWorkerResp, { type: 'result' }>) => void;
  reject: (err: Error) => void;
  onProgress?: (pct: number, stage: string) => void;
}

class AudioToolsWorkerClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingJob>();

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(new URL('./audioTools.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (ev: MessageEvent<AudioToolsWorkerResp>) => {
      const msg = ev.data;
      const p = this.pending.get(msg.id);
      if (!p) return;
      if (msg.type === 'progress') {
        p.onProgress?.(msg.percent, msg.stage);
        return;
      }
      this.pending.delete(msg.id);
      p.resolve(msg);
    };
    w.onerror = (ev) => {
      this.cancelAll(new Error(`音频分析 Worker 异常: ${ev.message || 'unknown'}`));
    };
    this.worker = w;
    return w;
  }

  public cancelAll(reason?: Error): void {
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        /* ignore */
      }
      this.worker = null;
    }
    const err = reason ?? new Error('任务已取消');
    for (const [id, p] of this.pending) {
      p.reject(err);
      this.pending.delete(id);
    }
  }

  private run(
    payload: ReqPayload,
    transfers: Transferable[],
    onProgress?: (pct: number, stage: string) => void
  ): Promise<Extract<AudioToolsWorkerResp, { type: 'result' }>> {
    if (typeof Worker === 'undefined') {
      return Promise.reject(new Error('当前环境不支持 Web Worker'));
    }
    const w = this.ensureWorker();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onProgress });
      w.postMessage({ ...payload, id }, transfers);
    });
  }

  public async separateDsp(
    left: Float32Array,
    right: Float32Array,
    sampleRate: number,
    mode: DspSeparationMode,
    onProgress?: (pct: number, stage: string) => void
  ): Promise<DspSeparationResult> {
    // Copy buffers so caller retains original audio for replay/re-runs
    const lCopy = new Float32Array(left);
    const rCopy = new Float32Array(right);
    const resp = await this.run(
      { op: 'separate_dsp', left: lCopy, right: rCopy, sampleRate, mode },
      [lCopy.buffer, rCopy.buffer],
      onProgress
    );
    if (!resp.ok || !resp.stems) throw new Error(resp.ok ? '分轨返回为空' : resp.error);
    return {
      stems: resp.stems,
      sampleRate: resp.sampleRate ?? sampleRate,
      durationSec: resp.durationSec ?? left.length / Math.max(1, sampleRate),
    };
  }

  public async detectTempoMeterKey(
    left: Float32Array,
    right: Float32Array | undefined,
    sampleRate: number,
    onProgress?: (pct: number, stage: string) => void
  ): Promise<TempoMeterKeyResult> {
    const lCopy = new Float32Array(left);
    const rCopy = right ? new Float32Array(right) : undefined;
    const transfers: Transferable[] = [lCopy.buffer];
    if (rCopy) transfers.push(rCopy.buffer);
    const resp = await this.run(
      { op: 'detect_tempo_meter_key', left: lCopy, right: rCopy, sampleRate },
      transfers,
      onProgress
    );
    if (!resp.ok || !resp.tempoResult) throw new Error(resp.ok ? '曲速检测返回为空' : resp.error);
    return resp.tempoResult;
  }

  public async transcribeVocal(
    left: Float32Array,
    right: Float32Array | undefined,
    sampleRate: number,
    opts?: { minNoteMs?: number; rmsThreshold?: number },
    onProgress?: (pct: number, stage: string) => void
  ): Promise<TranscriptionResult> {
    const lCopy = new Float32Array(left);
    const rCopy = right ? new Float32Array(right) : undefined;
    const transfers: Transferable[] = [lCopy.buffer];
    if (rCopy) transfers.push(rCopy.buffer);
    const resp = await this.run(
      { op: 'transcribe_vocal', left: lCopy, right: rCopy, sampleRate, ...opts },
      transfers,
      onProgress
    );
    if (!resp.ok || !resp.transcription) throw new Error(resp.ok ? '人声转谱返回为空' : resp.error);
    return resp.transcription;
  }

  public async transcribePiano(
    left: Float32Array,
    right: Float32Array | undefined,
    sampleRate: number,
    opts?: {
      minNoteMs?: number;
      sensitivity?: number;
      maxPolyphony?: number;
      chordWindowSec?: number;
      preferFlat?: boolean;
    },
    onProgress?: (pct: number, stage: string) => void
  ): Promise<TranscriptionResult> {
    const lCopy = new Float32Array(left);
    const rCopy = right ? new Float32Array(right) : undefined;
    const transfers: Transferable[] = [lCopy.buffer];
    if (rCopy) transfers.push(rCopy.buffer);
    const resp = await this.run(
      { op: 'transcribe_piano', left: lCopy, right: rCopy, sampleRate, ...opts },
      transfers,
      onProgress
    );
    if (!resp.ok || !resp.transcription) throw new Error(resp.ok ? '钢琴转谱返回为空' : resp.error);
    return resp.transcription;
  }
}

export const audioToolsWorker = new AudioToolsWorkerClient();
