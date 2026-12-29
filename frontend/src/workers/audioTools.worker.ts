/// <reference lib="webworker" />
/**
 * Dedicated Web Worker for heavy offline client-side DSP audio arranging tasks:
 *   - Stem separation (Vocal / Harmony / 4-Stem HPSS)
 *   - Automatic BPM, Time Signature (Meter) & Key/Scale detection
 *   - Vocal monophonic (YIN) & Piano polyphonic (Harmonic-Sum + Chord) transcription
 * Keeps the main UI thread 60fps responsive across Desktop, Web/PWA, and Android.
 */
import {
  mixToMono,
  separateStemsDsp,
  type DspSeparationMode,
} from '../audio/dspAudioTools';
import {
  transcribePianoPolyphonic,
  transcribeVocalMonophonic,
  type TranscriptionResult,
} from '../audio/pitchTranscription';
import {
  detectTempoMeterKey,
  type TempoMeterKeyResult,
} from '../audio/tempoMeterDetect';

export type AudioToolsWorkerReq =
  | {
      id: number;
      op: 'separate_dsp';
      left: Float32Array;
      right: Float32Array;
      sampleRate: number;
      mode: DspSeparationMode;
    }
  | {
      id: number;
      op: 'detect_tempo_meter_key';
      left: Float32Array;
      right?: Float32Array;
      sampleRate: number;
    }
  | {
      id: number;
      op: 'transcribe_vocal';
      left: Float32Array;
      right?: Float32Array;
      sampleRate: number;
      minNoteMs?: number;
      rmsThreshold?: number;
    }
  | {
      id: number;
      op: 'transcribe_piano';
      left: Float32Array;
      right?: Float32Array;
      sampleRate: number;
      minNoteMs?: number;
      sensitivity?: number;
      maxPolyphony?: number;
      chordWindowSec?: number;
      preferFlat?: boolean;
    };

export type AudioToolsWorkerResp =
  | { id: number; type: 'progress'; percent: number; stage: string }
  | {
      id: number;
      type: 'result';
      ok: true;
      stems?: Array<{ id: string; label: string; left: Float32Array; right: Float32Array }>;
      sampleRate?: number;
      durationSec?: number;
      tempoResult?: TempoMeterKeyResult;
      transcription?: TranscriptionResult;
    }
  | { id: number; type: 'result'; ok: false; error: string };

self.onmessage = (ev: MessageEvent<AudioToolsWorkerReq>) => {
  const req = ev.data;
  const onProgress = (percent: number, stage: string) => {
    const msg: AudioToolsWorkerResp = { id: req.id, type: 'progress', percent, stage };
    self.postMessage(msg);
  };

  try {
    if (req.op === 'separate_dsp') {
      const res = separateStemsDsp(req.left, req.right, req.sampleRate, req.mode, onProgress);
      const transfers: Transferable[] = [];
      for (const st of res.stems) {
        transfers.push(st.left.buffer, st.right.buffer);
      }
      const out: AudioToolsWorkerResp = {
        id: req.id,
        type: 'result',
        ok: true,
        stems: res.stems,
        sampleRate: res.sampleRate,
        durationSec: res.durationSec,
      };
      self.postMessage(out, transfers);
      return;
    }

    if (req.op === 'detect_tempo_meter_key') {
      const mono = mixToMono(req.left, req.right);
      const res = detectTempoMeterKey(mono, req.sampleRate, onProgress);
      const out: AudioToolsWorkerResp = {
        id: req.id,
        type: 'result',
        ok: true,
        tempoResult: res,
      };
      self.postMessage(out);
      return;
    }

    if (req.op === 'transcribe_vocal') {
      const mono = mixToMono(req.left, req.right);
      const res = transcribeVocalMonophonic(mono, req.sampleRate, {
        minNoteMs: req.minNoteMs,
        rmsThreshold: req.rmsThreshold,
        onProgress,
      });
      const out: AudioToolsWorkerResp = {
        id: req.id,
        type: 'result',
        ok: true,
        transcription: res,
      };
      self.postMessage(out);
      return;
    }

    if (req.op === 'transcribe_piano') {
      const mono = mixToMono(req.left, req.right);
      const res = transcribePianoPolyphonic(mono, req.sampleRate, {
        minNoteMs: req.minNoteMs,
        sensitivity: req.sensitivity,
        maxPolyphony: req.maxPolyphony,
        chordWindowSec: req.chordWindowSec,
        preferFlat: req.preferFlat,
        onProgress,
      });
      const out: AudioToolsWorkerResp = {
        id: req.id,
        type: 'result',
        ok: true,
        transcription: res,
      };
      self.postMessage(out);
      return;
    }

    self.postMessage({ id: (req as { id: number }).id, type: 'result', ok: false, error: '未知音频工具指令' });
  } catch (err) {
    const out: AudioToolsWorkerResp = {
      id: req.id,
      type: 'result',
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(out);
  }
};
