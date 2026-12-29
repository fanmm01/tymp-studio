/**
 * Monophonic Vocal (YIN) & Polyphonic Piano (Harmonic-Sum Multi-Pitch + Chord Matcher)
 * Audio-to-Notes Transcription Engine (Apache-2.0, 100% pure TypeScript, offline-first).
 * Also exports `detectPitchYin` & `midiToNoteLabel` for the Live Microphone Tuner.
 */
import { CHORD_CATALOG, SEMI_SHARP, SEMI_FLAT } from '../editor/chordCatalog';
import { fftInPlace, makeHannWindow, resampleMonoLinear } from './dspAudioTools';

export interface TranscribedNote {
  startSec: number;
  endSec: number;
  midi: number;
  confidence: number;
}

export interface DetectedChordEvent {
  startSec: number;
  endSec: number;
  symbol: string;
  confidence: number;
}

export interface TranscriptionResult {
  notes: TranscribedNote[];
  chords: DetectedChordEvent[];
  tuningOffsetCents: number;
  durationSec: number;
}

export interface YinPitchResult {
  freqHz: number;
  midiFloat: number;
  midi: number;
  cents: number;
  clarity: number; // 0..1 (higher = cleaner periodic pitch)
  rms: number;
}

/**
 * YIN Cumulative Mean Normalized Difference Function (CMNDF) pitch estimator
 * with parabolic sub-sample interpolation.
 * Used by BOTH Vocal Transcription and the Live Microphone Chromatic Tuner.
 */
export function detectPitchYin(
  frame: Float32Array,
  sampleRate: number,
  opts?: { minHz?: number; maxHz?: number; threshold?: number; a4Hz?: number; minRms?: number }
): YinPitchResult | null {
  const minHz = opts?.minHz ?? 65;
  const maxHz = opts?.maxHz ?? 1200;
  const threshold = opts?.threshold ?? 0.16;
  const a4Hz = opts?.a4Hz ?? 440;
  const minRms = opts?.minRms ?? 0.008;

  const n = frame.length;
  const half = n >> 1;
  if (half < 32) return null;

  let energy = 0;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += frame[i];
  mean /= n;
  for (let i = 0; i < n; i++) {
    const v = frame[i] - mean;
    energy += v * v;
  }
  const rms = Math.sqrt(energy / n);
  if (rms < minRms) return null;

  const tauMin = Math.max(2, Math.floor(sampleRate / maxHz));
  const tauMax = Math.min(half - 2, Math.ceil(sampleRate / minHz));
  if (tauMax <= tauMin) return null;

  const diff = new Float32Array(tauMax + 1);
  for (let tau = 1; tau <= tauMax; tau++) {
    let s = 0;
    for (let j = 0; j < half; j++) {
      const d = frame[j] - frame[j + tau];
      s += d * d;
    }
    diff[tau] = s;
  }

  const cmndf = new Float32Array(tauMax + 1);
  cmndf[0] = 1;
  let running = 0;
  for (let tau = 1; tau <= tauMax; tau++) {
    running += diff[tau];
    cmndf[tau] = running > 1e-12 ? (diff[tau] * tau) / running : 1;
  }

  let bestTau = -1;
  let bestVal = 1;
  for (let tau = tauMin; tau <= tauMax; tau++) {
    if (cmndf[tau] < threshold) {
      while (tau + 1 <= tauMax && cmndf[tau + 1] < cmndf[tau]) {
        tau++;
      }
      bestTau = tau;
      bestVal = cmndf[tau];
      break;
    }
  }

  // Fallback to global minimum if slightly above threshold (helpful on breathy voices)
  if (bestTau < 0) {
    let minV = 1;
    let minT = -1;
    for (let tau = tauMin; tau <= tauMax; tau++) {
      if (cmndf[tau] < minV) {
        minV = cmndf[tau];
        minT = tau;
      }
    }
    if (minT < 0 || minV > Math.min(0.38, threshold + 0.16)) return null;
    bestTau = minT;
    bestVal = minV;
  }

  // Parabolic interpolation around bestTau
  let refinedTau = bestTau;
  if (bestTau > 1 && bestTau < tauMax) {
    const s0 = cmndf[bestTau - 1];
    const s1 = cmndf[bestTau];
    const s2 = cmndf[bestTau + 1];
    const denom = 2 * (2 * s1 - s2 - s0);
    if (Math.abs(denom) > 1e-12) {
      const delta = (s2 - s0) / denom;
      if (Math.abs(delta) <= 1) refinedTau = bestTau + delta;
    }
  }

  const freqHz = sampleRate / Math.max(1e-6, refinedTau);
  if (freqHz < minHz * 0.9 || freqHz > maxHz * 1.1) return null;

  const midiFloat = 69 + 12 * Math.log2(freqHz / a4Hz);
  const midi = Math.round(midiFloat);
  const cents = Math.round((midiFloat - midi) * 100);
  return {
    freqHz,
    midiFloat,
    midi,
    cents,
    clarity: Math.max(0, Math.min(1, 1 - bestVal)),
    rms,
  };
}

export function midiToNoteLabel(midi: number, preferFlat = false): string {
  const m = Math.round(midi);
  const names = preferFlat ? SEMI_FLAT : SEMI_SHARP;
  const pc = ((m % 12) + 12) % 12;
  const oct = Math.floor(m / 12) - 1;
  return `${names[pc]}${oct}`;
}

function medianNumber(arr: number[]): number {
  if (arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[s.length >> 1];
}

/**
 * Monophonic Vocal Pitch-to-Notes Transcription:
 *   1. Resamples to 22050 Hz mono
 *   2. Frame-wise YIN F0 tracking (80 Hz .. 1100 Hz)
 *   3. Automatic global tuning calibration (±40 cents)
 *   4. 5-frame median smoothing + RMS onset/pitch-step note segmentation
 */
export function transcribeVocalMonophonic(
  monoIn: Float32Array,
  srcSampleRate: number,
  opts?: {
    minNoteMs?: number;
    rmsThreshold?: number;
    yinThreshold?: number;
    maxDurationSec?: number;
    onProgress?: (pct: number, stage: string) => void;
  }
): TranscriptionResult {
  const maxSec = opts?.maxDurationSec ?? 120;
  const maxSamples = Math.min(monoIn.length, Math.floor(srcSampleRate * maxSec));
  const slice = maxSamples < monoIn.length ? monoIn.subarray(0, maxSamples) : monoIn;
  const durationSec = slice.length / Math.max(1, srcSampleRate);

  const sr = 22050;
  const mono = resampleMonoLinear(slice, srcSampleRate, sr);
  const frameSize = 2048;
  const hop = 256; // 11.61 ms
  const frameSec = hop / sr;
  const nFrames = Math.max(1, Math.floor((mono.length - frameSize) / hop) + 1);
  const minNoteMs = opts?.minNoteMs ?? 70;
  const rmsThreshold = opts?.rmsThreshold ?? 0.015;
  const yinThreshold = opts?.yinThreshold ?? 0.17;

  // Compute global RMS peak to make silence gate adaptive for quiet recordings
  let maxFrameRms = 0;
  const frameRms = new Float32Array(nFrames);
  for (let f = 0; f < nFrames; f++) {
    const base = f * hop;
    let e = 0;
    for (let i = 0; i < frameSize; i++) {
      const v = mono[base + i] ?? 0;
      e += v * v;
    }
    const r = Math.sqrt(e / frameSize);
    frameRms[f] = r;
    if (r > maxFrameRms) maxFrameRms = r;
  }
  const adaptiveGate = Math.max(0.004, Math.min(rmsThreshold, maxFrameRms * 0.08));

  opts?.onProgress?.(10, '执行人声 YIN 基频追踪…');

  const rawMidi = new Float32Array(nFrames).fill(-1);
  const rawClarity = new Float32Array(nFrames);
  const centOffsets: number[] = [];

  for (let f = 0; f < nFrames; f++) {
    if (frameRms[f] >= adaptiveGate) {
      const sub = mono.subarray(f * hop, f * hop + frameSize);
      const res = detectPitchYin(sub, sr, {
        minHz: 75,
        maxHz: 1150,
        threshold: yinThreshold,
        minRms: adaptiveGate,
      });
      if (res && res.clarity >= 0.62) {
        rawMidi[f] = res.midiFloat;
        rawClarity[f] = res.clarity;
        const frac = res.midiFloat - Math.round(res.midiFloat);
        if (Math.abs(frac) <= 0.4) centOffsets.push(frac * 100);
      }
    }
    if ((f & 127) === 0) {
      opts?.onProgress?.(10 + Math.round((f / nFrames) * 60), '执行人声 YIN 基频追踪…');
    }
  }

  // Global tuning offset compensation (clamped to ±40 cents)
  const tuningOffsetCents =
    centOffsets.length >= 10
      ? Math.max(-40, Math.min(40, Math.round(medianNumber(centOffsets))))
      : 0;
  const tuningShiftSemis = tuningOffsetCents / 100;

  // 5-frame median smoothing over voiced pitch frames
  const smoothMidi = new Float32Array(nFrames).fill(-1);
  for (let f = 0; f < nFrames; f++) {
    if (rawMidi[f] < 0) continue;
    const winVals: number[] = [];
    for (let d = -2; d <= 2; d++) {
      const k = f + d;
      if (k >= 0 && k < nFrames && rawMidi[k] > 0) {
        winVals.push(rawMidi[k] - tuningShiftSemis);
      }
    }
    if (winVals.length >= 2) {
      smoothMidi[f] = medianNumber(winVals);
    }
  }

  opts?.onProgress?.(80, '切分旋律音符与起音点…');

  // Segment contiguous frames into discrete MIDI notes, breaking on pitch step (>= 0.72 st) or RMS re-articulation
  const notes: TranscribedNote[] = [];
  const minFrames = Math.max(2, Math.round((minNoteMs / 1000) / frameSec));
  let curStart = -1;
  let curPitches: number[] = [];
  let curClaritySum = 0;

  const flush = (endFrame: number) => {
    if (curStart < 0) return;
    const len = endFrame - curStart;
    if (len >= minFrames && curPitches.length > 0) {
      const midi = Math.round(medianNumber(curPitches));
      if (midi >= 36 && midi <= 96) {
        notes.push({
          startSec: +(curStart * frameSec).toFixed(4),
          endSec: +(endFrame * frameSec).toFixed(4),
          midi,
          confidence: +(Math.min(1, curClaritySum / curPitches.length)).toFixed(3),
        });
      }
    }
    curStart = -1;
    curPitches = [];
    curClaritySum = 0;
  };

  for (let f = 0; f < nFrames; f++) {
    const p = smoothMidi[f];
    if (p < 0) {
      flush(f);
      continue;
    }
    if (curStart < 0) {
      curStart = f;
      curPitches = [p];
      curClaritySum = rawClarity[f];
      continue;
    }
    const curMed = medianNumber(curPitches.slice(-8));
    const pitchJump = Math.abs(p - curMed) >= 0.72;
    // Detect same-pitch re-articulation via clear RMS valley followed by sharp rise
    const reAttack =
      f >= 3 &&
      f - curStart >= minFrames &&
      frameRms[f - 1] < frameRms[f - 2] * 0.65 &&
      frameRms[f] > frameRms[f - 1] * 1.45;
    if (pitchJump || reAttack) {
      flush(f);
      curStart = f;
      curPitches = [p];
      curClaritySum = rawClarity[f];
    } else {
      curPitches.push(p);
      curClaritySum += rawClarity[f];
    }
  }
  flush(nFrames);

  opts?.onProgress?.(100, '人声转音符完成');
  return { notes, chords: [], tuningOffsetCents, durationSec };
}

/* ── Polyphonic Piano / Multi-Pitch Transcription + Chord Matching ────────── */

const COMMON_CHORD_TEMPLATES = CHORD_CATALOG.filter((c) =>
  ['', 'm', '7', 'maj7', 'm7', 'sus4', 'sus2', 'dim', 'aug', 'add9', '6'].includes(c.suffix)
);

function matchChordFromPcWeights(pcWeights: Float32Array, preferFlat: boolean): { symbol: string; score: number } | null {
  let total = 0;
  for (let i = 0; i < 12; i++) total += pcWeights[i];
  if (total <= 1e-6) return null;

  const norm = new Float32Array(12);
  for (let i = 0; i < 12; i++) norm[i] = pcWeights[i] / total;

  const rootNames = preferFlat ? SEMI_FLAT : SEMI_SHARP;
  let bestSym = '';
  let bestScore = -1;

  for (let root = 0; root < 12; root++) {
    for (const tpl of COMMON_CHORD_TEMPLATES) {
      const toneSet = new Set(tpl.intervals.map((iv) => (root + iv) % 12));
      let inSum = 0;
      let outSum = 0;
      let hitTones = 0;
      for (let pc = 0; pc < 12; pc++) {
        if (toneSet.has(pc)) {
          inSum += norm[pc];
          if (norm[pc] >= 0.08) hitTones++;
        } else {
          outSum += norm[pc];
        }
      }
      // Require root presence and at least 2 chord tones present
      if (norm[root] < 0.09 || hitTones < 2) continue;
      const simplicityBonus = tpl.suffix === '' || tpl.suffix === 'm' ? 0.05 : 0;
      const coverage = hitTones / toneSet.size;
      const score = inSum - 0.85 * outSum + 0.18 * coverage + simplicityBonus;
      if (score > bestScore) {
        bestScore = score;
        bestSym = `${rootNames[root]}${tpl.suffix}`;
      }
    }
  }
  if (!bestSym || bestScore < 0.35) return null;
  return { symbol: bestSym, score: Math.min(1, Math.max(0, bestScore)) };
}

/**
 * Polyphonic Piano Audio-to-Notes & Chord Transcription:
 *   - 4096-pt Hann STFT at 22050 Hz (5.38 Hz bin resolution — resolves C2 = 65.4 Hz cleanly!)
 *   - 5-harmonic weighted log-frequency salience spectrum (MIDI 36 C2 .. MIDI 96 C7)
 *   - Iterative harmonic cancellation (prevents 2x/3x octave/fifth overtone ghosts)
 *   - Spectral-flux onset segmentation + per-window chord symbol estimation
 */
export function transcribePianoPolyphonic(
  monoIn: Float32Array,
  srcSampleRate: number,
  opts?: {
    minNoteMs?: number;
    maxPolyphony?: number;
    sensitivity?: number; // 0.2..0.9, default 0.5
    chordWindowSec?: number; // default ~1.0s (half-bar/bar)
    preferFlat?: boolean;
    maxDurationSec?: number;
    onProgress?: (pct: number, stage: string) => void;
  }
): TranscriptionResult {
  const maxSec = opts?.maxDurationSec ?? 120;
  const maxSamples = Math.min(monoIn.length, Math.floor(srcSampleRate * maxSec));
  const slice = maxSamples < monoIn.length ? monoIn.subarray(0, maxSamples) : monoIn;
  const durationSec = slice.length / Math.max(1, srcSampleRate);

  const sr = 22050;
  const mono = resampleMonoLinear(slice, srcSampleRate, sr);
  const fftSize = 4096;
  const hop = 512; // 23.22 ms
  const frameSec = hop / sr;
  const nBins = (fftSize >> 1) + 1;
  const nFrames = Math.max(1, Math.floor((mono.length - fftSize) / hop) + 1);
  const win = makeHannWindow(fftSize);
  const binHz = sr / fftSize;

  const midiLo = 36; // C2
  const midiHi = 96; // C7
  const nPitches = midiHi - midiLo + 1;
  const maxPoly = Math.max(1, Math.min(6, opts?.maxPolyphony ?? 4));
  const sens = Math.max(0.15, Math.min(0.95, opts?.sensitivity ?? 0.5));
  const minNoteMs = opts?.minNoteMs ?? 75;
  const minFrames = Math.max(2, Math.round((minNoteMs / 1000) / frameSec));

  // Precompute harmonic bin indices for each MIDI note (harmonics 1..5)
  const harmWeights = [1.0, 0.55, 0.32, 0.2, 0.12];
  const pitchHarmBins: Int32Array[] = [];
  for (let p = 0; p < nPitches; p++) {
    const f0 = 440 * Math.pow(2, (midiLo + p - 69) / 12);
    const bins = new Int32Array(harmWeights.length);
    for (let h = 0; h < harmWeights.length; h++) {
      const k = Math.round((f0 * (h + 1)) / binHz);
      bins[h] = k >= 1 && k < nBins - 1 ? k : -1;
    }
    pitchHarmBins.push(bins);
  }

  opts?.onProgress?.(10, '计算钢琴复音谐波显著性谱…');

  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);
  const mag = new Float32Array(nBins);
  const prevMag = new Float32Array(nBins);
  const flux = new Float32Array(nFrames);
  const pitchAct = new Float32Array(nFrames * nPitches);
  const frameChroma = new Float32Array(nFrames * 12);

  let globalMaxAct = 1e-6;

  for (let f = 0; f < nFrames; f++) {
    const base = f * hop;
    for (let i = 0; i < fftSize; i++) {
      re[i] = (mono[base + i] ?? 0) * win[i];
      im[i] = 0;
    }
    fftInPlace(re, im, false);

    let fl = 0;
    let frameMaxMag = 1e-6;
    for (let k = 1; k < nBins; k++) {
      const m = Math.hypot(re[k], im[k]);
      mag[k] = m;
      if (m > frameMaxMag) frameMaxMag = m;
      const lm = Math.log1p(m * 6);
      const d = lm - prevMag[k];
      if (d > 0) fl += d;
      prevMag[k] = lm;
    }
    flux[f] = fl;

    // Iterative harmonic-cancellation peak picker (up to maxPoly simultaneous notes)
    const resid = new Float32Array(mag);
    const fOff = f * nPitches;
    const cOff = f * 12;
    const minF0Peak = Math.max(1e-3, frameMaxMag * 0.14);

    for (let pick = 0; pick < maxPoly; pick++) {
      let bestP = -1;
      let bestScore = 0;
      let bestF0Peak = 0;
      for (let p = 0; p < nPitches; p++) {
        const bins = pitchHarmBins[p];
        const k0 = bins[0];
        if (k0 < 1) continue;
        // Fundamental peak must carry substantial real energy (rejects sub-harmonic spectral-leakage ghosts)
        const f0Peak = Math.max(resid[k0 - 1], resid[k0], resid[k0 + 1]);
        if (f0Peak < minF0Peak) continue;
        let sc = f0Peak;
        for (let h = 1; h < bins.length; h++) {
          const kb = bins[h];
          if (kb < 1) continue;
          const pk = Math.max(resid[kb - 1], resid[kb], resid[kb + 1]);
          // Cap each overtone contribution relative to fundamental so chords aren't hijacked by sub-harmonics
          sc += Math.min(pk, f0Peak * 1.1) * harmWeights[h];
        }
        if (sc > bestScore) {
          bestScore = sc;
          bestP = p;
          bestF0Peak = f0Peak;
        }
      }
      if (bestP < 0 || bestScore <= minF0Peak) break;
      pitchAct[fOff + bestP] = bestScore;
      if (bestScore > globalMaxAct) globalMaxAct = bestScore;

      const pc = (midiLo + bestP) % 12;
      frameChroma[cOff + pc] += bestScore;

      // Subtract fundamental fully, and subtract upper harmonics proportionally so true octave/fifth chord tones survive!
      const bins = pitchHarmBins[bestP];
      for (let h = 0; h < bins.length; h++) {
        const kb = bins[h];
        if (kb < 1) continue;
        for (let dk = -2; dk <= 2; dk++) {
          const idx = kb + dk;
          if (idx < 1 || idx >= nBins) continue;
          if (h === 0) {
            resid[idx] *= 0.05;
          } else {
            const sub = bestF0Peak * harmWeights[h] * 0.55;
            resid[idx] = Math.max(0, resid[idx] - sub);
          }
        }
      }
    }

    if ((f & 63) === 0) {
      opts?.onProgress?.(10 + Math.round((f / nFrames) * 65), '计算钢琴复音谐波显著性谱…');
    }
  }

  opts?.onProgress?.(78, '提取钢琴音符事件与和弦…');

  // Normalize activations and track onset spikes for clean re-articulation
  const actThresh = (0.34 - 0.22 * sens) * globalMaxAct;
  let maxFlux = 1e-6;
  for (let f = 0; f < nFrames; f++) if (flux[f] > maxFlux) maxFlux = flux[f];
  const onsetThresh = maxFlux * 0.22;

  const notes: TranscribedNote[] = [];
  for (let p = 0; p < nPitches; p++) {
    const midi = midiLo + p;
    let active = false;
    let startF = 0;
    let peak = 0;
    let gap = 0;
    for (let f = 0; f < nFrames; f++) {
      const v = pitchAct[f * nPitches + p];
      const isOnset =
        f >= 2 &&
        flux[f] >= onsetThresh &&
        flux[f] >= flux[f - 1] &&
        flux[f] > flux[f - 2] * 1.35 &&
        v > (pitchAct[(f - 1) * nPitches + p] || 0) * 1.25;

      if (!active) {
        if (v >= actThresh) {
          active = true;
          startF = f;
          peak = v;
          gap = 0;
        }
      } else {
        if (isOnset && f - startF >= minFrames) {
          notes.push({
            startSec: +(startF * frameSec).toFixed(4),
            endSec: +(f * frameSec).toFixed(4),
            midi,
            confidence: +Math.min(1, peak / globalMaxAct).toFixed(3),
          });
          startF = f;
          peak = v;
          gap = 0;
        } else if (v >= actThresh * 0.55) {
          if (v > peak) peak = v;
          gap = 0;
        } else {
          gap++;
          if (gap > 2) {
            const endF = f - gap + 1;
            if (endF - startF >= minFrames) {
              notes.push({
                startSec: +(startF * frameSec).toFixed(4),
                endSec: +(endF * frameSec).toFixed(4),
                midi,
                confidence: +Math.min(1, peak / globalMaxAct).toFixed(3),
              });
            }
            active = false;
            peak = 0;
            gap = 0;
          }
        }
      }
    }
    if (active && nFrames - startF >= minFrames) {
      notes.push({
        startSec: +(startF * frameSec).toFixed(4),
        endSec: +(nFrames * frameSec).toFixed(4),
        midi,
        confidence: +Math.min(1, peak / globalMaxAct).toFixed(3),
      });
    }
  }
  notes.sort((a, b) => a.startSec - b.startSec || b.midi - a.midi);

  // Detect per-window chord progression
  const chords: DetectedChordEvent[] = [];
  const winSec = Math.max(0.4, opts?.chordWindowSec ?? 1.0);
  const winFrames = Math.max(4, Math.round(winSec / frameSec));
  for (let f0 = 0; f0 < nFrames; f0 += winFrames) {
    const f1 = Math.min(nFrames, f0 + winFrames);
    const acc = new Float32Array(12);
    for (let f = f0; f < f1; f++) {
      const off = f * 12;
      for (let pc = 0; pc < 12; pc++) acc[pc] += frameChroma[off + pc];
    }
    const matched = matchChordFromPcWeights(acc, Boolean(opts?.preferFlat));
    if (matched) {
      const prev = chords[chords.length - 1];
      if (prev && prev.symbol === matched.symbol && Math.abs(prev.endSec - f0 * frameSec) < 0.05) {
        prev.endSec = +(f1 * frameSec).toFixed(3);
      } else {
        chords.push({
          startSec: +(f0 * frameSec).toFixed(3),
          endSec: +(f1 * frameSec).toFixed(3),
          symbol: matched.symbol,
          confidence: +matched.score.toFixed(3),
        });
      }
    }
  }

  opts?.onProgress?.(100, '钢琴转音符完成');
  return { notes, chords, tuningOffsetCents: 0, durationSec };
}
