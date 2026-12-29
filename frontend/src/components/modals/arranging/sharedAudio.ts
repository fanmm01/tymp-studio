/**
 * Shared client-side audio buffer utilities for the Arranging Tools Suite.
 */
import { encodeStereoWav16 } from '../../../audio/dspAudioTools';
import { exportNativeFile, isCapacitorNative } from '../../../platform/mobileBridge';

export interface LoadedAudioAsset {
  name: string;
  sampleRate: number;
  durationSec: number;
  left: Float32Array;
  right: Float32Array;
  peaks: number[]; // ~120 normalized visual waveform peaks
}

export interface SeparatedStemAsset {
  id: string;
  label: string;
  sampleRate: number;
  left: Float32Array;
  right: Float32Array;
  volume: number;
  mute: boolean;
  solo: boolean;
}

export type ArrangingToolTab = 'stems' | 'transcribe' | 'tempo' | 'utilities';

export function computeWaveformPeaks(left: Float32Array, right: Float32Array, buckets = 120): number[] {
  const n = Math.min(left.length, right.length);
  if (n === 0) return [];
  const step = Math.max(1, Math.floor(n / buckets));
  const out: number[] = [];
  let maxPeak = 1e-6;
  for (let b = 0; b < buckets; b++) {
    const start = b * step;
    if (start >= n) break;
    const end = Math.min(n, start + step);
    let p = 0;
    for (let i = start; i < end; i += Math.max(1, Math.floor((end - start) / 64))) {
      const v = Math.max(Math.abs(left[i]), Math.abs(right[i]));
      if (v > p) p = v;
    }
    out.push(p);
    if (p > maxPeak) maxPeak = p;
  }
  return out.map((v) => Math.max(0.04, Math.min(1, v / maxPeak)));
}

/**
 * Decodes any browser-supported audio file (.mp3 / .wav / .flac / .ogg / .m4a / .aac)
 * into stereo Float32Array buffers using WebAudio `decodeAudioData`.
 */
export async function decodeAudioFileToStereo(file: File): Promise<LoadedAudioAsset> {
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) throw new Error('当前环境不支持 WebAudio 解码');
  const ab = await file.arrayBuffer();
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(ab.slice(0));
    const left = new Float32Array(decoded.getChannelData(0));
    const right = decoded.numberOfChannels >= 2 ? new Float32Array(decoded.getChannelData(1)) : new Float32Array(left);
    return {
      name: file.name,
      sampleRate: decoded.sampleRate,
      durationSec: decoded.duration,
      left,
      right,
      peaks: computeWaveformPeaks(left, right, 120),
    };
  } finally {
    try {
      await ctx.close();
    } catch {
      /* ignore */
    }
  }
}

export function stemToLoadedAudio(stem: SeparatedStemAsset): LoadedAudioAsset {
  return {
    name: `${stem.label}.wav`,
    sampleRate: stem.sampleRate,
    durationSec: stem.left.length / Math.max(1, stem.sampleRate),
    left: stem.left,
    right: stem.right,
    peaks: computeWaveformPeaks(stem.left, stem.right, 120),
  };
}

export function formatTimeMMSS(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export async function downloadBinaryFile(bytes: Uint8Array, filename: string, mime: string): Promise<void> {
  if (isCapacitorNative()) {
    await exportNativeFile(filename, bytes, mime);
    return;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: mime });
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  }
}

export async function downloadStemWav(stem: SeparatedStemAsset, baseName: string): Promise<void> {
  const cleanBase = baseName.replace(/\.[^.]+$/, '') || 'audio';
  const wav = encodeStereoWav16(stem.left, stem.right, stem.sampleRate);
  await downloadBinaryFile(wav, `${cleanBase}_${stem.id}.wav`, 'audio/wav');
}

export const KEY_PRESET_LIST: ReadonlyArray<{ label: string; tympKey: string; fifths: number; isMinor: boolean }> = [
  { label: 'C 大调 (1=C)', tympKey: 'C', fifths: 0, isMinor: false },
  { label: 'G 大调 (1=G)', tympKey: 'G', fifths: 1, isMinor: false },
  { label: 'D 大调 (1=D)', tympKey: 'D', fifths: 2, isMinor: false },
  { label: 'A 大调 (1=A)', tympKey: 'A', fifths: 3, isMinor: false },
  { label: 'E 大调 (1=E)', tympKey: 'E', fifths: 4, isMinor: false },
  { label: 'B 大调 (1=B)', tympKey: 'B', fifths: 5, isMinor: false },
  { label: 'F# 大调 (1=#F)', tympKey: '#F', fifths: 6, isMinor: false },
  { label: 'F 大调 (1=F)', tympKey: 'F', fifths: -1, isMinor: false },
  { label: 'Bb 大调 (1=bB)', tympKey: 'bB', fifths: -2, isMinor: false },
  { label: 'Eb 大调 (1=bE)', tympKey: 'bE', fifths: -3, isMinor: false },
  { label: 'Ab 大调 (1=bA)', tympKey: 'bA', fifths: -4, isMinor: false },
  { label: 'Db 大调 (1=bD)', tympKey: 'bD', fifths: -5, isMinor: false },
  { label: 'A 小调 (1=C 小调)', tympKey: 'Am', fifths: 0, isMinor: true },
  { label: 'E 小调 (1=G 小调)', tympKey: 'Em', fifths: 1, isMinor: true },
  { label: 'B 小调 (1=D 小调)', tympKey: 'Bm', fifths: 2, isMinor: true },
  { label: 'F# 小调 (1=A 小调)', tympKey: '#Fm', fifths: 3, isMinor: true },
  { label: 'C# 小调 (1=E 小调)', tympKey: '#Cm', fifths: 4, isMinor: true },
  { label: 'G# 小调 (1=B 小调)', tympKey: '#Gm', fifths: 5, isMinor: true },
  { label: 'D 小调 (1=F 小调)', tympKey: 'Dm', fifths: -1, isMinor: true },
  { label: 'G 小调 (1=bB 小调)', tympKey: 'Gm', fifths: -2, isMinor: true },
  { label: 'C 小调 (1=bE 小调)', tympKey: 'Cm', fifths: -3, isMinor: true },
  { label: 'F 小调 (1=bA 小调)', tympKey: 'Fm', fifths: -4, isMinor: true },
  { label: 'Bb 小调 (1=bD 小调)', tympKey: 'bBm', fifths: -5, isMinor: true },
  { label: 'Eb 小调 (1=bG 小调)', tympKey: 'bEm', fifths: -6, isMinor: true },
];

export function keyMetaFromFifths(fifths: number, isMinor = false): { tympKey: string; fifths: number } {
  const f = Math.max(-6, Math.min(6, Math.trunc(fifths || 0)));
  const hit =
    KEY_PRESET_LIST.find((k) => k.fifths === f && k.isMinor === Boolean(isMinor)) ??
    KEY_PRESET_LIST.find((k) => k.fifths === f && !k.isMinor) ??
    KEY_PRESET_LIST[0];
  return { tympKey: hit.tympKey, fifths: hit.fifths };
}
