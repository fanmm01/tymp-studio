/**
 * Automatic BPM, Time Signature (Meter), Key/Scale Detection,
 * Tap Tempo & Accent-Meter Tracker, and BPM <-> Delay/Reverb Time Calculator.
 * 100% pure TypeScript, zero external dependencies, runs offline in browser/worker.
 */
import { fftInPlace, makeHannWindow, resampleMonoLinear } from './dspAudioTools';

export interface BpmCandidate {
  bpm: number;
  confidence: number;
}

export interface MeterCandidate {
  beats: number;
  beatType: number;
  label: string;
  confidence: number;
}

export interface KeyCandidate {
  keyLabel: string;   // e.g. "C 大调" / "A 小调"
  tympKey: string;    // e.g. "C", "bA", "Am", "#Fm"
  fifths: number;
  isMinor: boolean;
  confidence: number;
}

export interface TempoMeterKeyResult {
  bpm: number;
  bpmConfidence: number;
  bpmCandidates: BpmCandidate[];
  phaseSec: number;
  beats: number;
  beatType: number;
  meterLabel: string;
  meterConfidence: number;
  meterCandidates: MeterCandidate[];
  key: KeyCandidate;
  keyCandidates: KeyCandidate[];
  durationSec: number;
}

// Krumhansl-Schmuckler major & minor pitch-class profiles (C = index 0)
const KS_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KS_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

const PC_MAJOR_META: ReadonlyArray<{ label: string; tymp: string; fifths: number }> = [
  { label: 'C 大调', tymp: 'C', fifths: 0 },
  { label: 'Db 大调', tymp: 'bD', fifths: -5 },
  { label: 'D 大调', tymp: 'D', fifths: 2 },
  { label: 'Eb 大调', tymp: 'bE', fifths: -3 },
  { label: 'E 大调', tymp: 'E', fifths: 4 },
  { label: 'F 大调', tymp: 'F', fifths: -1 },
  { label: 'F# 大调', tymp: '#F', fifths: 6 },
  { label: 'G 大调', tymp: 'G', fifths: 1 },
  { label: 'Ab 大调', tymp: 'bA', fifths: -4 },
  { label: 'A 大调', tymp: 'A', fifths: 3 },
  { label: 'Bb 大调', tymp: 'bB', fifths: -2 },
  { label: 'B 大调', tymp: 'B', fifths: 5 },
];

const PC_MINOR_META: ReadonlyArray<{ label: string; tymp: string; fifths: number }> = [
  { label: 'C 小调', tymp: 'Cm', fifths: -3 },
  { label: 'C# 小调', tymp: '#Cm', fifths: 4 },
  { label: 'D 小调', tymp: 'Dm', fifths: -1 },
  { label: 'Eb 小调', tymp: 'bEm', fifths: -6 },
  { label: 'E 小调', tymp: 'Em', fifths: 1 },
  { label: 'F 小调', tymp: 'Fm', fifths: -4 },
  { label: 'F# 小调', tymp: '#Fm', fifths: 3 },
  { label: 'G 小调', tymp: 'Gm', fifths: -2 },
  { label: 'G# 小调', tymp: '#Gm', fifths: 5 },
  { label: 'A 小调', tymp: 'Am', fifths: 0 },
  { label: 'Bb 小调', tymp: 'bBm', fifths: -5 },
  { label: 'B 小调', tymp: 'Bm', fifths: 2 },
];

function pearsonCorr(a: number[], b: number[]): number {
  const n = a.length;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    const xa = a[i] - ma;
    const xb = b[i] - mb;
    num += xa * xb;
    da += xa * xa;
    db += xb * xb;
  }
  const den = Math.sqrt(da * db);
  return den > 1e-12 ? num / den : 0;
}

/**
 * Analyzes mono audio to automatically detect BPM, first downbeat phase,
 * Time Signature (4/4, 3/4, 6/8, 2/4, 5/4, 7/8), and Key/Scale (Major/Minor).
 */
export function detectTempoMeterKey(
  monoIn: Float32Array,
  srcSampleRate: number,
  onProgress?: (pct: number, stage: string) => void
): TempoMeterKeyResult {
  const durationSec = monoIn.length / Math.max(1, srcSampleRate);
  // Analyze up to the first 90 seconds (plenty for stable tempo/meter/key and super fast)
  const maxSrcSamples = Math.min(monoIn.length, Math.floor(srcSampleRate * 90));
  const slice = maxSrcSamples < monoIn.length ? monoIn.subarray(0, maxSrcSamples) : monoIn;
  const sr = 22050;
  const mono = resampleMonoLinear(slice, srcSampleRate, sr);

  const fftSize = 1024;
  const hop = 256; // 86.1328 frames/sec (~11.6 ms resolution)
  const frameRate = sr / hop;
  const nBins = (fftSize >> 1) + 1;
  const nFrames = Math.max(1, Math.floor((mono.length - fftSize) / hop) + 1);
  const win = makeHannWindow(fftSize);

  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);
  const prevMag = new Float32Array(nBins);
  const flux = new Float32Array(nFrames);
  const lowFlux = new Float32Array(nFrames);
  const chroma = new Array<number>(12).fill(0);

  const binHz = sr / fftSize;
  const lowCutBin = Math.max(2, Math.floor(240 / binHz));
  const hiCutBin = Math.min(nBins - 1, Math.floor(6500 / binHz));

  // Precompute bin -> pitch class map for Chromagram (65 Hz C2 .. 2200 Hz C#7)
  const binPc = new Int8Array(nBins).fill(-1);
  for (let k = 1; k < nBins; k++) {
    const hz = k * binHz;
    if (hz >= 65 && hz <= 2200) {
      const midi = Math.round(69 + 12 * Math.log2(hz / 440));
      binPc[k] = ((midi % 12) + 12) % 12;
    }
  }

  onProgress?.(15, '提取起音包络与色度谱…');

  for (let f = 0; f < nFrames; f++) {
    const base = f * hop;
    for (let i = 0; i < fftSize; i++) {
      re[i] = (mono[base + i] ?? 0) * win[i];
      im[i] = 0;
    }
    fftInPlace(re, im, false);
    let fl = 0;
    let lfl = 0;
    for (let k = 1; k <= hiCutBin; k++) {
      const mag = Math.log1p(Math.hypot(re[k], im[k]) * 10);
      const diff = mag - prevMag[k];
      if (diff > 0) {
        fl += diff;
        if (k <= lowCutBin) lfl += diff;
      }
      prevMag[k] = mag;
      const pc = binPc[k];
      if (pc >= 0) {
        const pwr = re[k] * re[k] + im[k] * im[k];
        chroma[pc] += pwr;
      }
    }
    flux[f] = fl + 1.4 * lfl;
    lowFlux[f] = lfl;
  }

  // Adaptive local-mean subtraction so sustained noise doesn't bias autocorrelation
  const env = new Float32Array(nFrames);
  const halfWin = 12;
  for (let f = 0; f < nFrames; f++) {
    let sum = 0;
    const f0 = Math.max(0, f - halfWin);
    const f1 = Math.min(nFrames - 1, f + halfWin);
    for (let j = f0; j <= f1; j++) sum += flux[j];
    const avg = sum / (f1 - f0 + 1);
    env[f] = Math.max(0, flux[f] - avg);
  }

  onProgress?.(55, '计算曲速自相关周期…');

  // Autocorrelation over lag corresponding to 55..210 BPM
  const minLag = Math.max(4, Math.floor((60 / 210) * frameRate));
  const maxLag = Math.min(nFrames - 2, Math.ceil((60 / 55) * frameRate));
  const acf = new Float32Array(maxLag + 1);
  let maxAcf = 1e-9;

  for (let lag = minLag; lag <= maxLag; lag++) {
    let s = 0;
    const lim = nFrames - lag;
    for (let i = 0; i < lim; i++) {
      s += env[i] * env[i + lag];
    }
    const normS = lim > 0 ? s / lim : 0;
    acf[lag] = normS;
    if (normS > maxAcf) maxAcf = normS;
  }

  // Score candidate BPMs in [60, 196] with gentle perceptual prior around 115 BPM + harmonic reinforcement
  const bpmMin = 60;
  const bpmMax = 196;
  const bpmScores = new Float32Array(bpmMax - bpmMin + 1);

  const sampleAcf = (lagF: number): number => {
    if (lagF < minLag || lagF > maxLag) return 0;
    const i0 = Math.floor(lagF);
    const i1 = Math.min(maxLag, i0 + 1);
    const frac = lagF - i0;
    return acf[i0] * (1 - frac) + acf[i1] * frac;
  };

  let bestScore = 0;
  for (let bpm = bpmMin; bpm <= bpmMax; bpm++) {
    const lag = (60 / bpm) * frameRate;
    const base = sampleAcf(lag);
    // Reinforce integer multiples (2 beats, 3 beats, 4 beats) + half-beat subdivision
    const h2 = sampleAcf(lag * 2);
    const h3 = sampleAcf(lag * 3);
    const h05 = sampleAcf(lag * 0.5);
    // Gentle Gaussian log-tempo prior centered at 116 BPM (avoids extreme 60/195 octave errors)
    const octDist = Math.log2(bpm / 116);
    const prior = Math.exp(-0.5 * (octDist / 0.85) * (octDist / 0.85));
    const sc = (base * 1.0 + h2 * 0.45 + h3 * 0.18 + h05 * 0.2) * (0.7 + 0.3 * prior);
    bpmScores[bpm - bpmMin] = sc;
    if (sc > bestScore) bestScore = sc;
  }

  // Pick top local maxima separated by at least 4 BPM
  const peaks: BpmCandidate[] = [];
  for (let i = 1; i < bpmScores.length - 1; i++) {
    if (bpmScores[i] >= bpmScores[i - 1] && bpmScores[i] >= bpmScores[i + 1] && bpmScores[i] > 0) {
      // Parabolic refinement around integer BPM
      const y0 = bpmScores[i - 1];
      const y1 = bpmScores[i];
      const y2 = bpmScores[i + 1];
      const denom = y0 - 2 * y1 + y2;
      const delta = Math.abs(denom) > 1e-12 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom)) : 0;
      const refined = Math.round((bpmMin + i + delta) * 10) / 10;
      peaks.push({ bpm: refined, confidence: bestScore > 1e-9 ? Math.min(1, y1 / bestScore) : 0 });
    }
  }
  peaks.sort((a, b) => b.confidence - a.confidence);
  const topBpm: BpmCandidate[] = [];
  for (const p of peaks) {
    if (topBpm.every((q) => Math.abs(q.bpm - p.bpm) >= 4)) {
      topBpm.push(p);
      if (topBpm.length >= 3) break;
    }
  }
  if (topBpm.length === 0) {
    topBpm.push({ bpm: 120, confidence: 0 });
  }
  const detectedBpm = topBpm[0].bpm;

  // Estimate first beat phase (0 .. beatPeriod) maximizing comb energy on onset envelope
  const beatFrames = (60 / detectedBpm) * frameRate;
  const phaseSteps = Math.max(8, Math.round(beatFrames));
  let bestPhase = 0;
  let bestPhaseScore = -1;
  for (let ps = 0; ps < phaseSteps; ps++) {
    const pOff = (ps / phaseSteps) * beatFrames;
    let sum = 0;
    let cnt = 0;
    for (let b = 0; ; b++) {
      const idx = Math.round(pOff + b * beatFrames);
      if (idx >= nFrames) break;
      const v = Math.max(
        env[idx],
        idx > 0 ? env[idx - 1] * 0.7 : 0,
        idx + 1 < nFrames ? env[idx + 1] * 0.7 : 0
      );
      sum += v;
      cnt++;
    }
    const avg = cnt > 0 ? sum / cnt : 0;
    if (avg > bestPhaseScore) {
      bestPhaseScore = avg;
      bestPhase = pOff;
    }
  }

  onProgress?.(78, '推断拍号与调号…');

  // Extract beat-synchronous DUAL-BAND features (full-band onset + low-band kick/bass)
  // using a fractional-frame-invariant weighted sum over [-2..+2] frames (~58 ms).
  // Scoring each band's autocorrelation independently prevents opposing spectral shapes
  // (e.g. deep kick on beat 1 vs bright hi-hat on beats 2-4) from cancelling each other out!
  const beatFull: number[] = [];
  const beatLow: number[] = [];
  const subDupleEnergies: number[] = [];
  const subTripleEnergies: number[] = [];
  const winW = [0.45, 0.85, 1.0, 0.85, 0.45];
  for (let b = 0; ; b++) {
    const center = bestPhase + b * beatFrames;
    const idx = Math.round(center);
    if (idx >= nFrames) break;
    let fSum = 0;
    let lSum = 0;
    for (let d = -2; d <= 2; d++) {
      const k = idx + d;
      if (k >= 0 && k < nFrames) {
        fSum += env[k] * winW[d + 2];
        lSum += lowFlux[k] * winW[d + 2];
      }
    }
    beatFull.push(fSum);
    beatLow.push(lSum);

    // Measure duple (1/2 beat) vs triplet (1/3 & 2/3 beat) subdivision energy to distinguish 6/8 vs 3/4
    const halfIdx = Math.round(center + 0.5 * beatFrames);
    const t1Idx = Math.round(center + (1 / 3) * beatFrames);
    const t2Idx = Math.round(center + (2 / 3) * beatFrames);
    if (halfIdx < nFrames) subDupleEnergies.push(env[halfIdx]);
    if (t2Idx < nFrames) subTripleEnergies.push(0.5 * (env[t1Idx] + env[t2Idx]));
  }

  const avgArr = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
  const dupleAvg = avgArr(subDupleEnergies);
  const tripleAvg = avgArr(subTripleEnergies);
  const tripletRatio = tripleAvg / (dupleAvg + tripleAvg + 1e-9);
  const fullMean = avgArr(beatFull);

  const zScore = (arr: number[]): { z: number[]; valid: boolean } => {
    const m = avgArr(arr);
    let v = 0;
    for (const x of arr) v += (x - m) * (x - m);
    const sd = Math.sqrt(v / Math.max(1, arr.length));
    if (sd < 1e-6) return { z: arr.map(() => 0), valid: false };
    return { z: arr.map((x) => (x - m) / sd), valid: true };
  };
  const zFull = zScore(beatFull);
  const zLow = zScore(beatLow);

  const autocorrAt = (z: number[], k: number): number => {
    let s = 0;
    let c = 0;
    for (let i = 0; i + k < z.length; i++) {
      s += z[i] * z[i + k];
      c++;
    }
    return c > 0 ? Math.max(0, s / c) : 0;
  };

  const phaseProfile = (arr: number[], k: number): { avgs: number[]; bestOff: number; contrast: number } => {
    const sums = new Array<number>(k).fill(0);
    const cnts = new Array<number>(k).fill(0);
    for (let i = 0; i < arr.length; i++) {
      const ph = i % k;
      sums[ph] += arr[i];
      cnts[ph]++;
    }
    const avgs = sums.map((s, idx) => (cnts[idx] > 0 ? s / cnts[idx] : 0));
    let maxPh = 0;
    let minPh = Infinity;
    let bestOff = 0;
    for (let ph = 0; ph < k; ph++) {
      if (avgs[ph] > maxPh) {
        maxPh = avgs[ph];
        bestOff = ph;
      }
      if (avgs[ph] < minPh) minPh = avgs[ph];
    }
    const contrast = maxPh > 1e-9 ? (maxPh - minPh) / maxPh : 0;
    return { avgs, bestOff, contrast };
  };

  // Compute bar-periodicity score for k in {2, 3, 4, 5, 6, 7}
  const meterOptions: Array<{ beats: number; beatType: number; k: number; label: string; prior: number }> = [
    { beats: 4, beatType: 4, k: 4, label: '4/4', prior: 1.08 },
    { beats: 3, beatType: 4, k: 3, label: '3/4', prior: 1.02 },
    { beats: 6, beatType: 8, k: 6, label: '6/8', prior: 0.96 },
    { beats: 2, beatType: 4, k: 2, label: '2/4', prior: 0.88 },
    { beats: 5, beatType: 4, k: 5, label: '5/4', prior: 0.82 },
    { beats: 7, beatType: 8, k: 7, label: '7/8', prior: 0.80 },
  ];

  // Raw autocorrelation at fundamental periods 2 and 3 to prevent double-period harmonics (2->4 or 3->6)
  // from stealing credit when beats 1 & 3 (or 1 & 4) are actually identical.
  const hasRealSubdivision = tripleAvg > fullMean * 0.08 && tripleAvg > dupleAvg * 1.25;

  const meterScores: Array<{ opt: (typeof meterOptions)[number]; score: number; bestDownbeatOffset: number }> = [];
  for (const opt of meterOptions) {
    // 1. Dual-band z-scored autocorrelation (bass kick carries higher weight for musical downbeats)
    let rK = 0;
    if (zLow.valid && zFull.valid) {
      rK = 0.65 * autocorrAt(zLow.z, opt.k) + 0.35 * autocorrAt(zFull.z, opt.k);
    } else if (zLow.valid) {
      rK = autocorrAt(zLow.z, opt.k);
    } else if (zFull.valid) {
      rK = autocorrAt(zFull.z, opt.k);
    }

    // 2. Phase contrast across beat positions mod k (prefer low-band kick downbeat profile when valid)
    const lowProf = phaseProfile(beatLow, opt.k);
    const fullProf = phaseProfile(beatFull, opt.k);
    const prof = zLow.valid ? lowProf : fullProf;
    const contrast = zLow.valid ? 0.65 * lowProf.contrast + 0.35 * fullProf.contrast : fullProf.contrast;

    let score = (0.62 * rK + 0.38 * contrast) * opt.prior;

    // Disambiguate 6/8 vs 3/4: if beat 1 and beat 4 have nearly equal downbeat strength without triplet feel,
    // the true bar period is 3 (3/4), NOT 6 (6/8)!
    if (opt.label === '6/8') {
      const b1 = prof.avgs[prof.bestOff] ?? 0;
      const b4 = prof.avgs[(prof.bestOff + 3) % 6] ?? 0;
      const ratio = b1 > 1e-9 ? b4 / b1 : 0;
      if (!hasRealSubdivision && ratio >= 0.78) {
        score *= 0.68;
      } else if (hasRealSubdivision) {
        score += 0.24 * (tripletRatio - 0.5);
      } else if (b4 > avgArr(prof.avgs) && ratio >= 0.4 && ratio <= 0.78) {
        score += 0.08;
      }
    } else if (opt.label === '3/4' && hasRealSubdivision) {
      score *= 0.85;
    }

    // Disambiguate 4/4 vs 2/4: if beat 1 is clearly stronger than beat 3 (b1 > b3 * 1.15), prefer 4/4!
    if (opt.label === '4/4' && beatLow.length >= 8) {
      const b1 = prof.avgs[prof.bestOff] ?? 0;
      const b3 = prof.avgs[(prof.bestOff + 2) % 4] ?? 0;
      if (b1 > b3 * 1.15) score += 0.1;
    }
    if (opt.label === '2/4' && beatLow.length >= 8) {
      const p4 = zLow.valid ? phaseProfile(beatLow, 4) : phaseProfile(beatFull, 4);
      const b1 = p4.avgs[p4.bestOff] ?? 0;
      const b3 = p4.avgs[(p4.bestOff + 2) % 4] ?? 0;
      if (b1 > b3 * 1.15) score *= 0.78;
    }

    meterScores.push({ opt, score, bestDownbeatOffset: prof.bestOff });
  }

  meterScores.sort((a, b) => b.score - a.score);
  const topMeterScore = Math.max(1e-6, meterScores[0]?.score ?? 1);
  const meterCandidates: MeterCandidate[] = meterScores.slice(0, 4).map((m) => ({
    beats: m.opt.beats,
    beatType: m.opt.beatType,
    label: m.opt.label,
    confidence: Math.min(1, Math.max(0.05, m.score / topMeterScore)),
  }));
  const bestMeter = meterScores[0];
  const downbeatPhaseSec =
    ((bestPhase + (bestMeter?.bestDownbeatOffset ?? 0) * beatFrames) % (beatFrames * (bestMeter?.opt.k ?? 4))) /
    frameRate;

  // Key / Scale detection via Krumhansl-Schmuckler correlation on 12-bin chroma
  const keyCands: KeyCandidate[] = [];
  const chromaSum = chroma.reduce((a, b) => a + b, 0);
  if (chromaSum > 1e-9) {
    const normChroma = chroma.map((v) => v / chromaSum);
    for (let root = 0; root < 12; root++) {
      const rot = new Array<number>(12);
      for (let i = 0; i < 12; i++) rot[i] = normChroma[(root + i) % 12];
      const majCorr = pearsonCorr(rot, KS_MAJOR);
      const minCorr = pearsonCorr(rot, KS_MINOR);
      const mm = PC_MAJOR_META[root];
      const mn = PC_MINOR_META[root];
      keyCands.push({
        keyLabel: mm.label,
        tympKey: mm.tymp,
        fifths: mm.fifths,
        isMinor: false,
        confidence: Math.max(0, (majCorr + 1) * 0.5),
      });
      keyCands.push({
        keyLabel: mn.label,
        tympKey: mn.tymp,
        fifths: mn.fifths,
        isMinor: true,
        confidence: Math.max(0, (minCorr + 1) * 0.5),
      });
    }
  }
  keyCands.sort((a, b) => b.confidence - a.confidence);
  if (keyCands.length === 0) {
    keyCands.push({ keyLabel: 'C 大调', tympKey: 'C', fifths: 0, isMinor: false, confidence: 0 });
  }

  onProgress?.(100, '分析完成');

  return {
    bpm: detectedBpm,
    bpmConfidence: Math.round((topBpm[0]?.confidence ?? 0) * 100) / 100,
    bpmCandidates: topBpm,
    phaseSec: Math.round(Math.max(0, downbeatPhaseSec) * 1000) / 1000,
    beats: bestMeter?.opt.beats ?? 4,
    beatType: bestMeter?.opt.beatType ?? 4,
    meterLabel: bestMeter?.opt.label ?? '4/4',
    meterConfidence: Math.round(Math.min(1, topMeterScore) * 100) / 100,
    meterCandidates,
    key: keyCands[0],
    keyCandidates: keyCands.slice(0, 4),
    durationSec,
  };
}

/* ── Manual Tap Tempo & Accent-Meter Tracker ─────────────────────────────── */

export interface TapTempoSnapshot {
  bpm: number | null;
  tapCount: number;
  stabilityPct: number;
  inferredBeats: number | null;
  inferredBeatType: number | null;
  inferredMeterLabel: string | null;
}

export class TapTempoTracker {
  private taps: Array<{ t: number; accent: boolean }> = [];
  private readonly resetGapMs = 2500;
  private readonly maxWindow = 16;

  public reset(): void {
    this.taps = [];
  }

  public tap(nowMs: number, isAccent = false): TapTempoSnapshot {
    if (this.taps.length > 0 && nowMs - this.taps[this.taps.length - 1].t > this.resetGapMs) {
      this.taps = [];
    }
    // Debounce accidental double-fires (< 90 ms)
    if (this.taps.length > 0 && nowMs - this.taps[this.taps.length - 1].t < 90) {
      return this.snapshot();
    }
    this.taps.push({ t: nowMs, accent: isAccent });
    if (this.taps.length > this.maxWindow) {
      this.taps.shift();
    }
    return this.snapshot();
  }

  public snapshot(): TapTempoSnapshot {
    const count = this.taps.length;
    if (count < 2) {
      return {
        bpm: null,
        tapCount: count,
        stabilityPct: 0,
        inferredBeats: null,
        inferredBeatType: null,
        inferredMeterLabel: null,
      };
    }

    const intervals: number[] = [];
    for (let i = 1; i < count; i++) {
      intervals.push(this.taps[i].t - this.taps[i - 1].t);
    }

    // Trimmed mean when >= 5 intervals to suppress single outlier mis-taps
    const sorted = [...intervals].sort((a, b) => a - b);
    const trim = sorted.length >= 5 ? 1 : 0;
    const core = sorted.slice(trim, sorted.length - trim);
    const meanMs = core.reduce((a, b) => a + b, 0) / core.length;
    const bpm = Math.round((60000 / Math.max(1, meanMs)) * 10) / 10;

    let varSum = 0;
    for (const iv of core) {
      const d = iv - meanMs;
      varSum += d * d;
    }
    const sd = Math.sqrt(varSum / core.length);
    const cv = sd / Math.max(1, meanMs);
    const stabilityPct = Math.round(Math.max(0, Math.min(100, (1 - cv * 4) * 100)));

    // Infer meter from spacing between consecutive accent taps
    const accentIndices: number[] = [];
    for (let i = 0; i < count; i++) {
      if (this.taps[i].accent) accentIndices.push(i);
    }
    let inferredBeats: number | null = null;
    let inferredBeatType: number | null = null;
    let inferredMeterLabel: string | null = null;
    if (accentIndices.length >= 2) {
      const spans: number[] = [];
      for (let i = 1; i < accentIndices.length; i++) {
        spans.push(accentIndices[i] - accentIndices[i - 1]);
      }
      // Mode of recent accent spans
      const freq = new Map<number, number>();
      for (const sp of spans) freq.set(sp, (freq.get(sp) ?? 0) + 1);
      let bestSpan = spans[spans.length - 1];
      let bestCnt = 0;
      for (const [sp, c] of freq) {
        if (c >= bestCnt) {
          bestCnt = c;
          bestSpan = sp;
        }
      }
      if (bestSpan === 6) {
        inferredBeats = 6;
        inferredBeatType = 8;
        inferredMeterLabel = '6/8';
      } else if (bestSpan === 7) {
        inferredBeats = 7;
        inferredBeatType = 8;
        inferredMeterLabel = '7/8';
      } else if (bestSpan >= 2 && bestSpan <= 12) {
        inferredBeats = bestSpan;
        inferredBeatType = 4;
        inferredMeterLabel = `${bestSpan}/4`;
      }
    }

    return {
      bpm,
      tapCount: count,
      stabilityPct,
      inferredBeats,
      inferredBeatType,
      inferredMeterLabel,
    };
  }
}

/* ── BPM <-> Delay / Reverb Time Calculator ─────────────────────────────── */

export interface DelayTimeRow {
  note: string;
  normalMs: number;
  dottedMs: number;
  tripletMs: number;
  lfoHz: number;
}

export function computeDelayTable(bpm: number): DelayTimeRow[] {
  const safeBpm = Math.max(20, Math.min(400, Number.isFinite(bpm) ? bpm : 120));
  const quarterMs = 60000 / safeBpm;
  const defs: Array<{ note: string; mult: number }> = [
    { note: '1/1 全音符', mult: 4 },
    { note: '1/2 二分音符', mult: 2 },
    { note: '1/4 四分音符', mult: 1 },
    { note: '1/8 八分音符', mult: 0.5 },
    { note: '1/16 十六分音符', mult: 0.25 },
    { note: '1/32 三十二分音符', mult: 0.125 },
  ];
  return defs.map((d) => {
    const normalMs = +(quarterMs * d.mult).toFixed(1);
    const dottedMs = +(normalMs * 1.5).toFixed(1);
    const tripletMs = +(normalMs * (2 / 3)).toFixed(1);
    const lfoHz = +(1000 / Math.max(0.1, normalMs)).toFixed(2);
    return { note: d.note, normalMs, dottedMs, tripletMs, lfoHz };
  });
}
