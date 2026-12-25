/**
 * Pure Client-Side Offline Audio Mixdown Engine (Apache-2.0).
 * Renders full 48 kHz / 24-bit stereo WAV mixes and multi-track Stem ZIP archives
 * directly inside the browser / Desktop WebView / Android APK with ZERO MuseScore 4
 * dependency, combining:
 *   - `spessasynth_core` SpessaSynthProcessor (when SF3 SoundFont is cached locally) OR
 *     deterministic polyphonic fallback synthesizer (when no SF3 is loaded),
 *   - Client-rendered DiffSinger ONNX vocal WAV phrases (resampling cleanly to 48 kHz),
 *   - Offline 3-formant vocal synthesis (for voices set to Formant),
 *   - Optional `chords:` chord-track accompaniment (`block` / `arpeggio`),
 *   - Stereo Schroeder algorithmic reverb send (`off` / `studio` / `hall`),
 *   - Per-track gain, pan, high-pass warmth filter, and -1.0 dBTP true-peak soft limiter.
 */
import { zipSync } from 'fflate';
import type {
  AstResponse,
  ChordAccompMode,
  LyricPronunciation,
  MixerChannel,
  ReverbPreset,
  SvsExpressionParams,
  SvsLanguage,
  SvsPhraseNote,
} from '../api/types';
import { parseChordToMidi } from '../editor/chordCatalog';
import { buildTimeline, extractNotes, type ScheduledNote } from './AudioEngine';
import { detectVowelFromLyric, type SingingVowel } from './FormantVocalSynth';

export interface OfflineMixdownOptions {
  ast: AstResponse;
  workIdx?: number;
  sampleRate?: number; // default 48000
  bitDepth?: 16 | 24;  // default 24
  mixer?: Record<string, MixerChannel>;
  vocalEngines?: Record<string, 'instrument' | 'diffsinger' | 'formant'>;
  vocalSingers?: Record<string, string>;
  vocalLangs?: Record<string, SvsLanguage>;
  vocalExpression?: SvsExpressionParams;
  pronunciations?: readonly LyricPronunciation[];
  reverbPreset?: ReverbPreset;
  chordAccompMode?: ChordAccompMode;
  sf3Bytes?: ArrayBuffer | null;
  svsFetcher?: (req: {
    voicebankId: string;
    lang?: string;
    notes: SvsPhraseNote[];
    expression?: SvsExpressionParams;
  }) => Promise<{ wav: ArrayBuffer }>;
  onProgress?: (percent: number, stage: string) => void;
  signal?: AbortSignal;
}

export interface MixdownResult {
  fullMixWav: Uint8Array;
  durationSec: number;
  sampleRate: number;
  peakDb: number;
}

export interface StemZipResult {
  zipBytes: Uint8Array;
  fileNames: string[];
  durationSec: number;
}

function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** Parses a mono or stereo PCM16/PCM24/Float32 WAV ArrayBuffer into mono/stereo Float32Arrays + sampleRate. */
export function decodePcmWav(ab: ArrayBuffer): { sampleRate: number; left: Float32Array; right: Float32Array } {
  const dv = new DataView(ab);
  if (ab.byteLength < 44) throw new Error('WAV too short');
  let off = 12;
  let channels = 1;
  let sampleRate = 44100;
  let bitsPerSample = 16;
  let audioFmt = 1;
  let dataOff = -1;
  let dataLen = 0;

  while (off + 8 <= ab.byteLength) {
    const id =
      String.fromCharCode(dv.getUint8(off), dv.getUint8(off + 1), dv.getUint8(off + 2), dv.getUint8(off + 3));
    const sz = dv.getUint32(off + 4, true);
    off += 8;
    if (id === 'fmt ') {
      audioFmt = dv.getUint16(off, true);
      channels = dv.getUint16(off + 2, true);
      sampleRate = dv.getUint32(off + 4, true);
      bitsPerSample = dv.getUint16(off + 14, true);
    } else if (id === 'data') {
      dataOff = off;
      dataLen = Math.min(sz, ab.byteLength - off);
      break;
    }
    off += sz + (sz & 1);
  }
  if (dataOff < 0 || channels <= 0) throw new Error('Invalid WAV data chunk');

  const bytesPerSample = Math.max(1, bitsPerSample >> 3);
  const frameCount = Math.floor(dataLen / (bytesPerSample * channels));
  const left = new Float32Array(frameCount);
  const right = new Float32Array(frameCount);

  for (let i = 0; i < frameCount; i++) {
    for (let ch = 0; ch < Math.min(2, channels); ch++) {
      const pos = dataOff + (i * channels + ch) * bytesPerSample;
      let val = 0;
      if (audioFmt === 3 && bitsPerSample === 32) {
        val = dv.getFloat32(pos, true);
      } else if (bitsPerSample === 16) {
        val = dv.getInt16(pos, true) / 32768;
      } else if (bitsPerSample === 24) {
        const b0 = dv.getUint8(pos);
        const b1 = dv.getUint8(pos + 1);
        const b2 = dv.getUint8(pos + 2);
        let s = b0 | (b1 << 8) | (b2 << 16);
        if (s & 0x800000) s |= ~0xffffff;
        val = s / 8388608;
      }
      if (ch === 0) left[i] = val;
      else right[i] = val;
    }
    if (channels === 1) right[i] = left[i];
  }
  return { sampleRate, left, right };
}

/** Linear-interpolated resampler to target sampleRate (clean and zero-allocation overhead). */
function resampleMono(src: Float32Array, srcRate: number, dstRate: number): Float32Array {
  if (srcRate === dstRate || src.length === 0) return src;
  const ratio = srcRate / dstRate;
  const outLen = Math.max(1, Math.round(src.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = src[Math.min(idx, src.length - 1)];
    const b = src[Math.min(idx + 1, src.length - 1)];
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/** Encodes stereo Float32Arrays [-1, 1] into PCM 16-bit or 24-bit WAV bytes. */
export function encodeStereoWav(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  bitDepth: 16 | 24 = 24
): Uint8Array {
  const frames = Math.min(left.length, right.length);
  const bps = bitDepth >> 3;
  const dataBytes = frames * 2 * bps;
  const out = new Uint8Array(44 + dataBytes);
  const dv = new DataView(out.buffer);
  const wrStr = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[o + i] = s.charCodeAt(i);
  };
  wrStr(0, 'RIFF');
  dv.setUint32(4, 36 + dataBytes, true);
  wrStr(8, 'WAVE');
  wrStr(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, 2, true); // Stereo
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2 * bps, true);
  dv.setUint16(32, 2 * bps, true);
  dv.setUint16(34, bitDepth, true);
  wrStr(36, 'data');
  dv.setUint32(40, dataBytes, true);

  let pos = 44;
  if (bitDepth === 16) {
    for (let i = 0; i < frames; i++) {
      const l = Math.max(-1, Math.min(1, left[i]));
      const r = Math.max(-1, Math.min(1, right[i]));
      dv.setInt16(pos, Math.round(l * 32767), true);
      dv.setInt16(pos + 2, Math.round(r * 32767), true);
      pos += 4;
    }
  } else {
    for (let i = 0; i < frames; i++) {
      const l = Math.max(-1, Math.min(1, left[i]));
      const r = Math.max(-1, Math.min(1, right[i]));
      const li = Math.round(l * 8388607);
      const ri = Math.round(r * 8388607);
      out[pos] = li & 0xff;
      out[pos + 1] = (li >> 8) & 0xff;
      out[pos + 2] = (li >> 16) & 0xff;
      out[pos + 3] = ri & 0xff;
      out[pos + 4] = (ri >> 8) & 0xff;
      out[pos + 5] = (ri >> 16) & 0xff;
      pos += 6;
    }
  }
  return out;
}

/** Deterministic offline polyphonic synth note writer (fallback when SF3 is not loaded). */
function renderFallbackInstrumentNote(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  n: ScheduledNote,
  gain: number,
  pan: number
): void {
  const startIdx = Math.max(0, Math.floor(n.startSec * sampleRate));
  const durSec = Math.max(0.05, n.endSec - n.startSec);
  const relSec = n.isPerc ? 0.14 : Math.min(0.28, durSec * 0.4 + 0.08);
  const totalSamples = Math.floor((durSec + relSec) * sampleRate);
  const endIdx = Math.min(left.length, startIdx + totalSamples);
  const amp = (n.vel / 127) * 0.22 * gain;
  const panRad = ((Math.max(-1, Math.min(1, pan)) + 1) * Math.PI) / 4;
  const gL = Math.cos(panRad) * amp;
  const gR = Math.sin(panRad) * amp;

  if (n.isPerc) {
    let seed = (n.midi * 1103515245 + startIdx) >>> 0;
    for (let i = startIdx; i < endIdx; i++) {
      const t = (i - startIdx) / sampleRate;
      const env = Math.exp(-t * (n.midi <= 38 ? 18 : 34));
      let s = 0;
      if (n.midi === 35 || n.midi === 36) {
        s = Math.sin(2 * Math.PI * (45 + 100 * Math.exp(-t * 25)) * t) * 1.4;
      } else {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const noise = ((seed & 0xffff) / 32768) - 1;
        s = noise * 0.6 + Math.sin(2 * Math.PI * 190 * t) * 0.35;
      }
      left[i] += s * env * gL;
      right[i] += s * env * gR;
    }
    return;
  }

  const freq = midiToFreq(n.midi);
  const isStrings = n.program >= 40 && n.program <= 55;
  const attack = isStrings ? Math.min(0.08, durSec * 0.3) : 0.008;
  const decayRate = isStrings ? 0.8 : 2.8;

  for (let i = startIdx; i < endIdx; i++) {
    const t = (i - startIdx) / sampleRate;
    let env = 1.0;
    if (t < attack) env = t / Math.max(0.001, attack);
    else if (t < durSec) env = Math.exp(-(t - attack) * decayRate) * 0.72 + 0.28;
    else env = (Math.exp(-(durSec - attack) * decayRate) * 0.72 + 0.28) * Math.max(0, 1 - (t - durSec) / relSec);

    const ph = 2 * Math.PI * freq * t;
    const sample =
      0.62 * Math.sin(ph) +
      0.24 * Math.sin(2 * ph) +
      0.10 * Math.sin(3 * ph) +
      0.04 * Math.sin(4 * ph);
    left[i] += sample * env * gL;
    right[i] += sample * env * gR;
  }
}

const OFFLINE_VOWEL_HARM: Record<SingingVowel, [number, number, number]> = {
  a: [730, 1120, 2520],
  e: [520, 1860, 2560],
  i: [300, 2280, 3020],
  o: [540, 860, 2420],
  u: [320, 880, 2260],
  v: [330, 1920, 2400],
};

/** Pure deterministic offline formant vocal renderer (for formant tracks or DiffSinger fallback). */
function renderOfflineFormantNote(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  n: ScheduledNote,
  gain: number,
  pan: number,
  lang?: string,
  vibratoDepth = 1
): void {
  const startIdx = Math.max(0, Math.floor(n.startSec * sampleRate));
  const durSec = Math.max(0.05, n.endSec - n.startSec);
  const relSec = 0.07;
  const endIdx = Math.min(left.length, startIdx + Math.floor((durSec + relSec) * sampleRate));
  const vowel = detectVowelFromLyric(n.lyric, n.lyricRuby, lang);
  const [f1, f2, f3] = OFFLINE_VOWEL_HARM[vowel];
  const baseHz = midiToFreq(n.midi);
  const amp = (n.vel / 127) * 0.26 * gain;
  const panRad = ((Math.max(-1, Math.min(1, pan)) + 1) * Math.PI) / 4;
  const gL = Math.cos(panRad) * amp;
  const gR = Math.sin(panRad) * amp;
  const vibScale = Math.max(0, Math.min(2, Number.isFinite(vibratoDepth) ? vibratoDepth : 1));

  let phase = 0;
  for (let i = startIdx; i < endIdx; i++) {
    const t = (i - startIdx) / sampleRate;
    const vib = vibScale > 0 && durSec >= 0.3 && t > 0.12
      ? 1 + 0.008 * vibScale * Math.min(1, (t - 0.12) / 0.18) * Math.sin(2 * Math.PI * 5.4 * t)
      : 1;
    const hz = baseHz * vib;
    phase += (2 * Math.PI * hz) / sampleRate;

    // Synthesize harmonic series weighted by Gaussian formant peaks around F1/F2/F3
    let s = 0;
    const maxK = Math.min(16, Math.floor((sampleRate * 0.4) / Math.max(40, hz)));
    for (let k = 1; k <= maxK; k++) {
      const fk = k * hz;
      const w1 = Math.exp(-Math.pow((fk - f1) / 140, 2));
      const w2 = 0.65 * Math.exp(-Math.pow((fk - f2) / 220, 2));
      const w3 = 0.28 * Math.exp(-Math.pow((fk - f3) / 300, 2));
      const w = 0.15 / k + w1 + w2 + w3;
      s += (w / Math.sqrt(k)) * Math.sin(k * phase);
    }

    const attack = Math.min(0.04, durSec * 0.25);
    let env = 1.0;
    if (t < attack) env = t / Math.max(0.001, attack);
    else if (t > durSec) env = Math.max(0, 1 - (t - durSec) / relSec);

    left[i] += s * 0.35 * env * gL;
    right[i] += s * 0.35 * env * gR;
  }
}

/** Lightweight stereo Schroeder comb+allpass reverb applied in-place with wet mix. */
function applyStereoReverb(left: Float32Array, right: Float32Array, sampleRate: number, preset: ReverbPreset): void {
  if (preset === 'off') return;
  const wet = preset === 'hall' ? 0.24 : 0.13;
  const decay = preset === 'hall' ? 0.62 : 0.42;
  const delaysL = [0.0297, 0.0371, 0.0411, 0.0437].map((s) => Math.max(16, Math.round(s * sampleRate)));
  const delaysR = [0.0313, 0.0389, 0.0427, 0.0461].map((s) => Math.max(16, Math.round(s * sampleRate)));
  const n = left.length;

  const processChan = (buf: Float32Array, delays: number[]) => {
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(buf[i])) buf[i] = 0;
    }
    const wetBuf = new Float32Array(n);
    for (const d of delays) {
      const line = new Float32Array(d);
      let idx = 0;
      let lp = 0;
      for (let i = 0; i < n; i++) {
        const y = line[idx];
        lp = lp * 0.28 + y * 0.72; // gentle high-frequency damping
        line[idx] = buf[i] + lp * decay;
        wetBuf[i] += y * 0.25;
        idx = (idx + 1) % d;
      }
    }
    for (let i = 0; i < n; i++) {
      const v = buf[i] * (1 - wet * 0.35) + wetBuf[i] * wet;
      buf[i] = Number.isFinite(v) ? v : 0;
    }
  };
  processChan(left, delaysL);
  processChan(right, delaysR);
}

/** Soft-knee -1.0 dBTP limiter preventing harsh digital clipping; returns peak dBFS. */
export function applyMasterLimiter(left: Float32Array, right: Float32Array): number {
  const ceiling = 0.89125; // -1.0 dBTP
  const knee = 0.78;
  let peak = 0;
  const n = Math.min(left.length, right.length);
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(left[i])) left[i] = 0;
    if (!Number.isFinite(right[i])) right[i] = 0;
    const a = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    if (a > knee) {
      const excess = (a - knee) / Math.max(1e-6, ceiling - knee);
      const shaped = knee + (ceiling - knee) * Math.tanh(excess);
      const scale = shaped / a;
      left[i] *= scale;
      right[i] *= scale;
    }
    const p = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    if (p > peak) peak = p;
  }
  return peak > 1e-6 ? 20 * Math.log10(peak) : -120;
}

/** Builds optional chord-track accompaniment notes from AST `chords:` rows. */
export function buildChordAccompNotes(
  ast: AstResponse,
  workIdx: number,
  mode: ChordAccompMode
): ScheduledNote[] {
  if (mode === 'off') return [];
  const tl = buildTimeline(ast, workIdx);
  const workChords = [...(ast.chords ?? [])]
    .filter((c) => {
      const grp = ast.groups?.find((g) => g.headLine <= c.line && c.line <= g.tailLine);
      return !grp || grp.work === workIdx;
    })
    .sort((a, b) => a.col - b.col);
  if (workChords.length === 0) return [];

  const out: ScheduledNote[] = [];
  for (let i = 0; i < workChords.length; i++) {
    const ch = workChords[i];
    if (ch.isNone || !ch.raw) continue;
    const startSec = tl.colToSec(ch.col);
    const nextCol = i + 1 < workChords.length ? workChords[i + 1].col : ch.col + 16;
    const endSec = Math.min(tl.totalSec, Math.max(startSec + 0.35, tl.colToSec(nextCol)));
    const midis = parseChordToMidi(ch.raw, 48);
    if (!midis || midis.length === 0) continue;

    if (mode === 'block') {
      for (const m of midis) {
        out.push({
          voiceIdx: -10,
          program: 0,
          isPerc: false,
          midi: m,
          vel: 62,
          startSec,
          endSec: Math.max(startSec + 0.25, endSec - 0.03),
          col: ch.col,
        });
      }
    } else {
      // Flowing arpeggio pattern across chord duration
      const stepSec = Math.max(0.14, Math.min(0.28, (endSec - startSec) / Math.max(4, midis.length)));
      let t = startSec;
      let idx = 0;
      while (t < endSec - 0.05) {
        const m = midis[idx % midis.length];
        out.push({
          voiceIdx: -10,
          program: 24, // acoustic guitar
          isPerc: false,
          midi: m,
          vel: idx === 0 ? 68 : 56,
          startSec: t,
          endSec: Math.min(endSec, t + stepSec * 1.45),
          col: ch.col,
        });
        t += stepSec;
        idx++;
      }
    }
  }
  return out;
}

/** Renders MIDI note events offline through `spessasynth_core` SpessaSynthProcessor (when SF3 available). */
async function tryRenderWithSpessaSynth(
  sf3Bytes: ArrayBuffer,
  notes: readonly ScheduledNote[],
  sampleRate: number,
  totalSamples: number,
  getMix: (voiceIdx: number) => { gain: number; pan: number },
  onProgress?: (frac: number) => void,
  signal?: AbortSignal
): Promise<{ left: Float32Array; right: Float32Array } | null> {
  if (notes.length === 0) {
    return { left: new Float32Array(totalSamples), right: new Float32Array(totalSamples) };
  }
  let proc: import('spessasynth_core').SpessaSynthProcessor | null = null;
  try {
    const core = await import('spessasynth_core');
    const chunk = 128;
    proc = new core.SpessaSynthProcessor(sampleRate, { maxBufferSize: chunk });
    await proc.ready;
    const bank = core.SoundBankLoader.fromArrayBuffer(sf3Bytes.slice(0));
    proc.soundBankManager.addSoundBank(bank, 'main');

    // Assign dedicated MIDI channels per voiceIdx (expand beyond 16 via createMIDIChannel if needed)
    const chMap = new Map<number, number>();
    let nextCh = 0;
    const channelFor = (vIdx: number, isPerc: boolean): number => {
      if (isPerc) return 9;
      let ch = chMap.get(vIdx);
      if (ch === undefined) {
        if (nextCh === 9) nextCh = 10;
        while (proc!.midiChannels.length <= nextCh) {
          proc!.createMIDIChannel();
        }
        ch = nextCh++;
        chMap.set(vIdx, ch);
      }
      return ch;
    };

    interface Ev {
      sample: number;
      kind: 'on' | 'off';
      ch: number;
      midi: number;
      vel: number;
      prog: number;
      gain: number;
      pan: number;
    }
    const events: Ev[] = [];
    const progSet = new Set<string>();
    for (const n of notes) {
      const ch = channelFor(n.voiceIdx, n.isPerc);
      const m = getMix(n.voiceIdx);
      const s0 = Math.max(0, Math.floor(n.startSec * sampleRate));
      const s1 = Math.min(totalSamples - 1, Math.max(s0 + 1, Math.floor(n.endSec * sampleRate)));
      const pk = `${ch}:${n.program}`;
      if (!n.isPerc && !progSet.has(pk)) {
        progSet.add(pk);
        proc.programChange(ch, Math.max(0, Math.min(127, n.program)));
      }
      proc.controllerChange(ch, 7, Math.max(0, Math.min(127, Math.round(m.gain * 110))));
      proc.controllerChange(ch, 10, Math.max(0, Math.min(127, Math.round((m.pan + 1) * 63.5))));
      events.push({ sample: s0, kind: 'on', ch, midi: n.midi, vel: Math.max(1, Math.min(127, Math.round(n.vel))), prog: n.program, gain: m.gain, pan: m.pan });
      events.push({ sample: s1, kind: 'off', ch, midi: n.midi, vel: 0, prog: n.program, gain: m.gain, pan: m.pan });
    }
    events.sort((a, b) => a.sample - b.sample || (a.kind === 'off' ? -1 : 1));

    const left = new Float32Array(totalSamples);
    const right = new Float32Array(totalSamples);
    const tmpL = new Float32Array(chunk);
    const tmpR = new Float32Array(chunk);

    let evIdx = 0;
    for (let pos = 0; pos < totalSamples; pos += chunk) {
      if (signal?.aborted) throw new Error('已取消混音导出');
      const len = Math.min(chunk, totalSamples - pos);
      while (evIdx < events.length && events[evIdx].sample < pos + len) {
        const e = events[evIdx++];
        if (e.kind === 'on') proc.noteOn(e.ch, e.midi, e.vel);
        else proc.noteOff(e.ch, e.midi);
      }
      tmpL.fill(0);
      tmpR.fill(0);
      proc.process(tmpL, tmpR, 0, len);
      for (let i = 0; i < len; i++) {
        left[pos + i] = tmpL[i];
        right[pos + i] = tmpR[i];
      }
      if ((pos & 0x3fff) === 0) {
        onProgress?.(pos / totalSamples);
      }
    }
    return { left, right };
  } catch (err) {
    if (signal?.aborted) throw err;
    return null;
  } finally {
    try { proc?.destroy(); } catch { /* ignore */ }
  }
}

/** Group vocal notes of one voice into DiffSinger-safe <= 18s phrases. */
function splitVoiceIntoPhrases(notes: readonly ScheduledNote[]): SvsPhraseNote[][] {
  const sorted = [...notes].sort((a, b) => a.startSec - b.startSec);
  const phrases: SvsPhraseNote[][] = [];
  let cur: SvsPhraseNote[] = [];
  let pStart = 0;
  let lastEnd = 0;

  for (const n of sorted) {
    const gap = cur.length > 0 ? n.startSec - lastEnd : 1.0;
    const span = cur.length > 0 ? n.endSec - pStart : 0;
    if (cur.length > 0 && (gap > 1.2 || span > 16 || cur.length >= 48)) {
      phrases.push(cur);
      cur = [];
    }
    if (cur.length === 0) pStart = n.startSec;
    cur.push({
      midi: n.midi,
      startSec: n.startSec,
      durSec: Math.max(0.05, n.endSec - n.startSec),
      lyric: n.lyric || '',
      ruby: n.lyricRuby || '',
      velocity: n.vel,
      breathBefore: gap >= 0.35,
    });
    lastEnd = Math.max(lastEnd, n.endSec);
  }
  if (cur.length > 0) phrases.push(cur);
  return phrases;
}

/**
 * Renders full stereo mix AND optionally separate per-voice/instrumental/vocal stems.
 */
async function renderMixInternal(opts: OfflineMixdownOptions, wantStems: boolean): Promise<{
  fullL: Float32Array;
  fullR: Float32Array;
  instL: Float32Array;
  instR: Float32Array;
  voxL: Float32Array;
  voxR: Float32Array;
  voiceStems: Map<string, { left: Float32Array; right: Float32Array }>;
  sampleRate: number;
  durationSec: number;
}> {
  const workIdx = opts.workIdx ?? 0;
  const sampleRate = opts.sampleRate ?? 48000;
  const tl = buildTimeline(opts.ast, workIdx);
  const allNotes = extractNotes(opts.ast, tl.colToSec, workIdx, opts.pronunciations);
  const chordNotes = buildChordAccompNotes(opts.ast, workIdx, opts.chordAccompMode ?? 'off');

  const durationSec = Math.max(1.0, tl.totalSec + 1.4);
  const totalSamples = Math.ceil(durationSec * sampleRate);

  const mixer = opts.mixer ?? {};
  const anySolo = Object.values(mixer).some((m) => m?.solo);
  const getMix = (vIdx: number) => {
    if (vIdx === -10) return { gain: 0.55, pan: 0, audible: true };
    const ch = mixer[String(vIdx)];
    if (!ch) return { gain: anySolo ? 0 : 0.85, pan: 0, audible: !anySolo };
    const audible = anySolo ? Boolean(ch.solo) : !ch.mute;
    return { gain: audible ? ch.volume : 0, pan: ch.pan, audible };
  };

  const instNotes: ScheduledNote[] = [];
  const formantNotesByVoice = new Map<number, ScheduledNote[]>();
  const diffNotesByVoice = new Map<number, ScheduledNote[]>();

  for (const n of allNotes) {
    if (!getMix(n.voiceIdx).audible) continue;
    const eng = !n.isPerc ? (opts.vocalEngines?.[String(n.voiceIdx)] ?? 'instrument') : 'instrument';
    if (eng === 'diffsinger' && opts.svsFetcher) {
      const arr = diffNotesByVoice.get(n.voiceIdx) ?? [];
      arr.push(n);
      diffNotesByVoice.set(n.voiceIdx, arr);
    } else if (eng === 'formant' || eng === 'diffsinger') {
      const arr = formantNotesByVoice.get(n.voiceIdx) ?? [];
      arr.push(n);
      formantNotesByVoice.set(n.voiceIdx, arr);
    } else {
      instNotes.push(n);
    }
  }
  for (const cn of chordNotes) instNotes.push(cn);

  opts.onProgress?.(8, '正在离线渲染伴奏器乐轨…');

  let instL: Float32Array = new Float32Array(totalSamples);
  let instR: Float32Array = new Float32Array(totalSamples);
  if (opts.sf3Bytes && opts.sf3Bytes.byteLength > 1024) {
    const sfRes = await tryRenderWithSpessaSynth(
      opts.sf3Bytes,
      instNotes,
      sampleRate,
      totalSamples,
      getMix,
      (f) => opts.onProgress?.(8 + Math.round(f * 36), '正在用 SF3 音色库离线渲染器乐…'),
      opts.signal
    );
    if (sfRes) {
      instL = sfRes.left;
      instR = sfRes.right;
    } else {
      for (const n of instNotes) {
        const m = getMix(n.voiceIdx);
        renderFallbackInstrumentNote(instL, instR, sampleRate, n, m.gain, m.pan);
      }
    }
  } else {
    for (const n of instNotes) {
      const m = getMix(n.voiceIdx);
      renderFallbackInstrumentNote(instL, instR, sampleRate, n, m.gain, m.pan);
    }
  }

  const voxL = new Float32Array(totalSamples);
  const voxR = new Float32Array(totalSamples);
  const voiceStems = new Map<string, { left: Float32Array; right: Float32Array }>();

  const ensureStem = (vIdx: number) => {
    const v = opts.ast.voices?.find((x) => x.index === vIdx);
    const label = v ? `${v.isMelody ? 'LeadVocal' : v.id || `Voice${vIdx}`}_${vIdx}` : `Voice_${vIdx}`;
    let st = voiceStems.get(label);
    if (!st) {
      st = { left: new Float32Array(totalSamples), right: new Float32Array(totalSamples) };
      voiceStems.set(label, st);
    }
    return st;
  };

  // Render Formant vocal voices
  const vibDepth = opts.vocalExpression?.vibratoDepth ?? 1;
  for (const [vIdx, vNotes] of formantNotesByVoice.entries()) {
    const m = getMix(vIdx);
    const lang = opts.vocalLangs?.[String(vIdx)] ?? 'auto';
    const stem = wantStems ? ensureStem(vIdx) : null;
    for (const n of vNotes) {
      renderOfflineFormantNote(voxL, voxR, sampleRate, n, m.gain, m.pan, lang, vibDepth);
      if (stem) renderOfflineFormantNote(stem.left, stem.right, sampleRate, n, m.gain, m.pan, lang, vibDepth);
    }
  }

  // Render DiffSinger vocal voices phrase-by-phrase via client-side SVS
  const diffEntries = [...diffNotesByVoice.entries()];
  let totalPhrases = 0;
  const plan: Array<{ vIdx: number; vbId: string; lang: SvsLanguage; phrases: SvsPhraseNote[][] }> = [];
  for (const [vIdx, vNotes] of diffEntries) {
    const vbId = opts.vocalSingers?.[String(vIdx)] ?? '';
    const phrases = splitVoiceIntoPhrases(vNotes);
    totalPhrases += phrases.length;
    plan.push({ vIdx, vbId, lang: opts.vocalLangs?.[String(vIdx)] ?? 'auto', phrases });
  }

  let donePhrases = 0;
  for (const item of plan) {
    const m = getMix(item.vIdx);
    const panRad = ((Math.max(-1, Math.min(1, m.pan)) + 1) * Math.PI) / 4;
    const gL = Math.cos(panRad) * m.gain * 1.12;
    const gR = Math.sin(panRad) * m.gain * 1.12;
    const stem = wantStems ? ensureStem(item.vIdx) : null;

    for (const phrase of item.phrases) {
      if (opts.signal?.aborted) throw new Error('已取消混音导出');
      donePhrases++;
      opts.onProgress?.(
        48 + Math.round((donePhrases / Math.max(1, totalPhrases)) * 38),
        `正在离线渲染 DiffSinger 人声乐句 (${donePhrases}/${totalPhrases})…`
      );
      try {
        const res = await opts.svsFetcher!({
          voicebankId: item.vbId,
          lang: item.lang,
          notes: phrase,
          expression: opts.vocalExpression,
        });
        const dec = decodePcmWav(res.wav);
        const mono = resampleMono(dec.left, dec.sampleRate, sampleRate);
        // SVS engines prepend 0.06s padPre before phrase[0].startSec; trim leading padPre when startSec < 0.06
        const desiredStart = phrase[0].startSec - 0.06;
        const trimSec = desiredStart < 0 ? -desiredStart : 0;
        const srcStart = Math.min(mono.length, Math.floor(trimSec * sampleRate));
        const offset = Math.max(0, Math.floor(desiredStart * sampleRate));
        for (let i = srcStart; i < mono.length && offset + (i - srcStart) < totalSamples; i++) {
          const s = Number.isFinite(mono[i]) ? mono[i] : 0;
          const dstIdx = offset + (i - srcStart);
          voxL[dstIdx] += s * gL;
          voxR[dstIdx] += s * gR;
          if (stem) {
            stem.left[dstIdx] += s * gL;
            stem.right[dstIdx] += s * gR;
          }
        }
      } catch {
        // Fallback smoothly to offline formant for this failed phrase so mixdown never leaves silence
        for (const pn of phrase) {
          const fallbackNote: ScheduledNote = {
            voiceIdx: item.vIdx,
            program: 52,
            isPerc: false,
            midi: pn.midi,
            vel: pn.velocity ?? 88,
            startSec: pn.startSec,
            endSec: pn.startSec + pn.durSec,
            col: 0,
            lyric: pn.lyric,
            lyricRuby: pn.ruby,
          };
          renderOfflineFormantNote(voxL, voxR, sampleRate, fallbackNote, m.gain, m.pan, item.lang, vibDepth);
          if (stem) renderOfflineFormantNote(stem.left, stem.right, sampleRate, fallbackNote, m.gain, m.pan, item.lang, vibDepth);
        }
      }
    }
  }

  opts.onProgress?.(90, '正在混音、叠加空间混响与真峰值限幅…');
  const fullL = new Float32Array(totalSamples);
  const fullR = new Float32Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    fullL[i] = instL[i] + voxL[i];
    fullR[i] = instR[i] + voxR[i];
  }
  applyStereoReverb(fullL, fullR, sampleRate, opts.reverbPreset ?? 'studio');

  return { fullL, fullR, instL, instR, voxL, voxR, voiceStems, sampleRate, durationSec };
}

export async function renderOfflineMixdownWav(opts: OfflineMixdownOptions): Promise<MixdownResult> {
  const res = await renderMixInternal(opts, false);
  const peakDb = applyMasterLimiter(res.fullL, res.fullR);
  opts.onProgress?.(98, '正在编码 48 kHz WAV…');
  const fullMixWav = encodeStereoWav(res.fullL, res.fullR, res.sampleRate, opts.bitDepth ?? 24);
  opts.onProgress?.(100, '离线混音完成');
  return { fullMixWav, durationSec: res.durationSec, sampleRate: res.sampleRate, peakDb };
}

export async function renderOfflineStemsZip(opts: OfflineMixdownOptions): Promise<StemZipResult> {
  const res = await renderMixInternal(opts, true);
  applyMasterLimiter(res.fullL, res.fullR);
  applyMasterLimiter(res.instL, res.instR);
  applyMasterLimiter(res.voxL, res.voxR);

  opts.onProgress?.(95, '正在打包分轨 Stem ZIP…');
  const bitDepth = opts.bitDepth ?? 16;
  const entries: Record<string, Uint8Array> = {
    '01_FullMix.wav': encodeStereoWav(res.fullL, res.fullR, res.sampleRate, bitDepth),
    '02_Instrumental.wav': encodeStereoWav(res.instL, res.instR, res.sampleRate, bitDepth),
    '03_Vocals_Dry.wav': encodeStereoWav(res.voxL, res.voxR, res.sampleRate, bitDepth),
  };
  let idx = 4;
  for (const [name, stem] of res.voiceStems.entries()) {
    applyMasterLimiter(stem.left, stem.right);
    const safe = name.replace(/[^0-9A-Za-z._-]+/g, '_');
    entries[`${String(idx++).padStart(2, '0')}_${safe}.wav`] = encodeStereoWav(stem.left, stem.right, res.sampleRate, bitDepth);
  }
  const zipBytes = zipSync(entries, { level: 1 });
  opts.onProgress?.(100, '分轨 Stem ZIP 打包完成');
  return { zipBytes, fileNames: Object.keys(entries), durationSec: res.durationSec };
}
