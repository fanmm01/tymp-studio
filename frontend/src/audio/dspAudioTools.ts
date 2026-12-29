/**
 * Pure Client-Side DSP Stem Separation & Audio Processing Toolkit (Apache-2.0).
 * Runs 100% offline in Web Workers across Desktop, Web/PWA, and Android with ZERO model downloads:
 *   - Iterative Radix-2 Cooley-Tukey FFT / IFFT
 *   - Hann-windowed STFT / Overlap-Add ISTFT
 *   - Stereo Mid-Side phase-coherent Lead Vocal extraction
 *   - HPSS (Harmonic-Percussive Source Separation) + Side-Harmony isolation
 *   - Strict energy-conserving 2-stem, 3-stem (Lead + Harmony + Inst), and 4-stem partitions
 *   - PCM16 Stereo WAV encoder for immediate download & ONNX backend upload
 */

export type DspSeparationMode = 'vocal' | 'vocal_harmony' | '4stem';

export interface DspStemOutput {
  id: string;
  label: string;
  left: Float32Array;
  right: Float32Array;
}

export interface DspSeparationResult {
  stems: DspStemOutput[];
  sampleRate: number;
  durationSec: number;
}

/** In-place iterative Radix-2 Cooley-Tukey FFT (inverse = true computes unscaled IFFT divided by N). */
export function fftInPlace(re: Float32Array, im: Float32Array, inverse = false): void {
  const n = re.length;
  if (n <= 1) return;
  if (im.length !== n || (n & (n - 1)) !== 0) {
    throw new Error(`fftInPlace requires equal-length power-of-two arrays (got ${n} and ${im.length})`);
  }
  // Bit-reversal permutation
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (sign * 2 * Math.PI) / len;
    const wStepR = Math.cos(ang);
    const wStepI = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wr = 1;
      let wi = 0;
      for (let j = 0; j < half; j++) {
        const uIdx = i + j;
        const vIdx = uIdx + half;
        const vr = re[vIdx] * wr - im[vIdx] * wi;
        const vi = re[vIdx] * wi + im[vIdx] * wr;
        re[vIdx] = re[uIdx] - vr;
        im[vIdx] = im[uIdx] - vi;
        re[uIdx] += vr;
        im[uIdx] += vi;
        const nextWr = wr * wStepR - wi * wStepI;
        wi = wr * wStepI + wi * wStepR;
        wr = nextWr;
      }
    }
  }
  if (inverse) {
    const invN = 1 / n;
    for (let i = 0; i < n; i++) {
      re[i] *= invN;
      im[i] *= invN;
    }
  }
}

export function makeHannWindow(n: number): Float32Array {
  const w = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / n));
  }
  return w;
}

/** Fast median of a small scratch buffer (length <= 31). */
function medianOf(arr: Float32Array, len: number): number {
  // Insertion sort on tiny window is allocation-free and faster than Array.sort
  for (let i = 1; i < len; i++) {
    const key = arr[i];
    let j = i - 1;
    while (j >= 0 && arr[j] > key) {
      arr[j + 1] = arr[j];
      j--;
    }
    arr[j + 1] = key;
  }
  return arr[len >> 1];
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Smooth band weight in [0, 1] with cosine skirts outside [loHz, hiHz]. */
function vocalBandWeight(freqHz: number, loHz: number, hiHz: number): number {
  if (freqHz < loHz * 0.6 || freqHz > hiHz * 1.4) return 0;
  if (freqHz >= loHz && freqHz <= hiHz) return 1;
  if (freqHz < loHz) {
    const t = (freqHz - loHz * 0.6) / (loHz * 0.4);
    return 0.5 * (1 - Math.cos(Math.PI * clamp01(t)));
  }
  const t = (hiHz * 1.4 - freqHz) / (hiHz * 0.4);
  return 0.5 * (1 - Math.cos(Math.PI * clamp01(t)));
}

/**
 * Pure client-side DSP Stem Separation (energy-conserving soft STFT masking).
 * Supports:
 *   - 'vocal': Lead Vocal vs Instrumental
 *   - 'vocal_harmony': Lead Vocal + Stereo Harmony/Backing + Instrumental
 *   - '4stem': Vocals + Harmony/Side + Drums (Percussive) + Bass + Other
 */
export function separateStemsDsp(
  leftIn: Float32Array,
  rightIn: Float32Array,
  sampleRate: number,
  mode: DspSeparationMode,
  onProgress?: (pct: number, stage: string) => void
): DspSeparationResult {
  const rawSamples = Math.min(leftIn.length, rightIn.length);
  if (rawSamples === 0 || sampleRate <= 0) {
    return { stems: [], sampleRate: Math.max(8000, sampleRate || 44100), durationSec: 0 };
  }
  const origDurSec = rawSamples / sampleRate;
  if (origDurSec > 600) {
    throw new Error('端侧 DSP 分轨单次支持最长 10 分钟音频，请先裁剪或改用桌面 ONNX 引擎');
  }
  // Downsample high-SR (> 44.1 kHz) inputs to 44.1 kHz for bounded Worker RAM (~2x smaller on 96 kHz!)
  let workSr = sampleRate;
  let workL = leftIn.subarray(0, rawSamples);
  let workR = rightIn.subarray(0, rawSamples);
  if (sampleRate > 44100) {
    workSr = 44100;
    workL = resampleMonoLinear(workL, sampleRate, workSr);
    workR = resampleMonoLinear(workR, sampleRate, workSr);
  }
  const nSamples = Math.min(workL.length, workR.length);
  const fftSize = 2048;
  const hop = 512;
  const nBins = (fftSize >> 1) + 1;
  const win = makeHannWindow(fftSize);
  const pad = fftSize >> 1;
  const paddedLen = nSamples + pad * 2;
  const nFrames = Math.max(1, Math.floor((paddedLen - fftSize) / hop) + 1);

  onProgress?.(5, '计算立体声 STFT 频谱…');

  // Store positive-frequency complex spectra [nFrames * nBins]
  const lRe = new Float32Array(nFrames * nBins);
  const lIm = new Float32Array(nFrames * nBins);
  const rRe = new Float32Array(nFrames * nBins);
  const rIm = new Float32Array(nFrames * nBins);
  const midMag = new Float32Array(nFrames * nBins);

  const bufRe = new Float32Array(fftSize);
  const bufIm = new Float32Array(fftSize);

  const sampleAt = (arr: Float32Array, idx: number): number => {
    const src = idx - pad;
    if (src < 0 || src >= nSamples) return 0;
    return arr[src];
  };

  for (let f = 0; f < nFrames; f++) {
    const base = f * hop;
    const off = f * nBins;
    // Left channel FFT
    for (let i = 0; i < fftSize; i++) {
      bufRe[i] = sampleAt(workL, base + i) * win[i];
      bufIm[i] = 0;
    }
    fftInPlace(bufRe, bufIm, false);
    for (let k = 0; k < nBins; k++) {
      lRe[off + k] = bufRe[k];
      lIm[off + k] = bufIm[k];
    }
    // Right channel FFT
    for (let i = 0; i < fftSize; i++) {
      bufRe[i] = sampleAt(workR, base + i) * win[i];
      bufIm[i] = 0;
    }
    fftInPlace(bufRe, bufIm, false);
    for (let k = 0; k < nBins; k++) {
      const rr = bufRe[k];
      const ri = bufIm[k];
      rRe[off + k] = rr;
      rIm[off + k] = ri;
      // Use stereo RMS magnitude so hard-panned/anti-phase harmonies retain full HPSS harmonic mask
      const lPwr = lRe[off + k] * lRe[off + k] + lIm[off + k] * lIm[off + k];
      const rPwr = rr * rr + ri * ri;
      midMag[off + k] = Math.sqrt(0.5 * (lPwr + rPwr));
    }
    if ((f & 63) === 0) {
      onProgress?.(5 + Math.round((f / nFrames) * 30), '计算立体声 STFT 频谱…');
    }
  }

  // Compute HPSS harmonic & percussive soft masks when needed (vocal_harmony / 4stem)
  const needHpss = mode !== 'vocal';
  let harmMask: Float32Array | null = null;
  let percMask: Float32Array | null = null;
  if (needHpss) {
    onProgress?.(38, '执行谐波-冲击分离 (HPSS)…');
    harmMask = new Float32Array(nFrames * nBins);
    percMask = new Float32Array(nFrames * nBins);
    const timeHalf = 6; // 13-frame median (~150 ms)
    const freqHalf = 6; // 13-bin median (~280 Hz)
    const scratch = new Float32Array(16);

    for (let f = 0; f < nFrames; f++) {
      const off = f * nBins;
      for (let k = 0; k < nBins; k++) {
        // Time median -> harmonic estimate
        let tLen = 0;
        const f0 = Math.max(0, f - timeHalf);
        const f1 = Math.min(nFrames - 1, f + timeHalf);
        for (let fi = f0; fi <= f1; fi++) {
          scratch[tLen++] = midMag[fi * nBins + k];
        }
        const hEst = medianOf(scratch, tLen);

        // Freq median -> percussive estimate
        let kLen = 0;
        const k0 = Math.max(0, k - freqHalf);
        const k1 = Math.min(nBins - 1, k + freqHalf);
        for (let ki = k0; ki <= k1; ki++) {
          scratch[kLen++] = midMag[off + ki];
        }
        const pEst = medianOf(scratch, kLen);

        const h2 = hEst * hEst;
        const p2 = pEst * pEst;
        const denom = h2 + p2 + 1e-12;
        harmMask[off + k] = h2 / denom;
        percMask[off + k] = p2 / denom;
      }
      if ((f & 63) === 0) {
        onProgress?.(38 + Math.round((f / nFrames) * 24), '执行谐波-冲击分离 (HPSS)…');
      }
    }
  }

  // Precompute frequency weights
  const freqPerBin = workSr / fftSize;
  const wVocalBand = new Float32Array(nBins);
  const wHarmBand = new Float32Array(nBins);
  const wBassBand = new Float32Array(nBins);
  for (let k = 0; k < nBins; k++) {
    const hz = k * freqPerBin;
    wVocalBand[k] = vocalBandWeight(hz, 125, 7600);
    wHarmBand[k] = vocalBandWeight(hz, 160, 6200);
    wBassBand[k] = hz <= 210 ? 1 : hz >= 320 ? 0 : 0.5 * (1 + Math.cos(Math.PI * ((hz - 210) / 110)));
  }

  type StemDef = { id: string; label: string; lOut: Float32Array; rOut: Float32Array };
  const makeOut = () => new Float32Array(paddedLen);
  let defs: StemDef[];
  if (mode === 'vocal') {
    defs = [
      { id: 'vocals', label: '主唱 / 居中人声 (Lead Vocal)', lOut: makeOut(), rOut: makeOut() },
      { id: 'instrumental', label: '伴奏 (Instrumental)', lOut: makeOut(), rOut: makeOut() },
    ];
  } else if (mode === 'vocal_harmony') {
    defs = [
      { id: 'lead_vocal', label: '主唱 (Lead Vocal)', lOut: makeOut(), rOut: makeOut() },
      { id: 'harmony', label: '和声 / 立体声伴唱 (Harmony)', lOut: makeOut(), rOut: makeOut() },
      { id: 'instrumental', label: '纯伴奏 (Instrumental)', lOut: makeOut(), rOut: makeOut() },
    ];
  } else {
    defs = [
      { id: 'vocals', label: '主唱人声 (Vocals)', lOut: makeOut(), rOut: makeOut() },
      { id: 'harmony', label: '和声 / 侧轨 (Harmony & Side)', lOut: makeOut(), rOut: makeOut() },
      { id: 'drums', label: '鼓点 / 打击乐 (Drums)', lOut: makeOut(), rOut: makeOut() },
      { id: 'bass', label: '贝斯 / 低音 (Bass)', lOut: makeOut(), rOut: makeOut() },
      { id: 'other', label: '其他器乐伴奏 (Other)', lOut: makeOut(), rOut: makeOut() },
    ];
  }

  const norm = new Float32Array(paddedLen);
  for (let f = 0; f < nFrames; f++) {
    const base = f * hop;
    for (let i = 0; i < fftSize; i++) {
      norm[base + i] += win[i] * win[i];
    }
  }

  onProgress?.(64, '合成各分轨波形…');

  const nStems = defs.length;
  const stemMasks = Array.from({ length: nStems }, () => new Float32Array(nBins));
  const synthRe = new Float32Array(fftSize);
  const synthIm = new Float32Array(fftSize);

  const overlapAddChannel = (
    srcRe: Float32Array,
    srcIm: Float32Array,
    off: number,
    mask: Float32Array,
    dst: Float32Array,
    base: number
  ) => {
    for (let k = 0; k < nBins; k++) {
      const m = mask[k];
      const sr = srcRe[off + k] * m;
      const si = srcIm[off + k] * m;
      synthRe[k] = sr;
      synthIm[k] = si;
      if (k > 0 && k < nBins - 1) {
        synthRe[fftSize - k] = sr;
        synthIm[fftSize - k] = -si;
      }
    }
    fftInPlace(synthRe, synthIm, true);
    for (let i = 0; i < fftSize; i++) {
      dst[base + i] += synthRe[i] * win[i];
    }
  };

  for (let f = 0; f < nFrames; f++) {
    const off = f * nBins;
    const base = f * hop;

    for (let k = 0; k < nBins; k++) {
      const lr = lRe[off + k];
      const li = lIm[off + k];
      const rr = rRe[off + k];
      const ri = rIm[off + k];
      const lPow = lr * lr + li * li;
      const rPow = rr * rr + ri * ri;
      const denom = lPow + rPow + 1e-12;
      // Phase-coherent center similarity in [0, 1] (1 = exact mono center, 0 = uncorrelated or inverted)
      const dot = lr * rr + li * ri;
      const sim = clamp01((2 * dot) / denom);
      // Center mask raised to sharp exponent isolates lead vocal cleanly from panned instruments/harmonies
      const centerSharp = sim * sim;
      const sideRatio = clamp01(1 - sim);

      const hM = harmMask ? harmMask[off + k] : 1.0;
      const pM = percMask ? percMask[off + k] : 0.0;

      if (mode === 'vocal') {
        const vMask = clamp01(centerSharp * wVocalBand[k]);
        stemMasks[0][k] = vMask;
        stemMasks[1][k] = 1 - vMask;
      } else if (mode === 'vocal_harmony') {
        const leadM = clamp01(centerSharp * hM * wVocalBand[k]);
        const sideHarmM = clamp01(sideRatio * hM * wHarmBand[k] * (1 - leadM));
        const instM = clamp01(1 - leadM - sideHarmM);
        const sum = leadM + sideHarmM + instM + 1e-12;
        stemMasks[0][k] = leadM / sum;
        stemMasks[1][k] = sideHarmM / sum;
        stemMasks[2][k] = instM / sum;
      } else {
        // 5-way energy-conserving partition: vocals, harmony/side, drums, bass, other
        const drumsM = clamp01(pM * (1 - 0.35 * wBassBand[k]));
        const remAfterDrums = 1 - drumsM;
        const bassM = clamp01(remAfterDrums * hM * wBassBand[k]);
        const remMid = remAfterDrums - bassM;
        const vocalM = clamp01(remMid * centerSharp * wVocalBand[k]);
        const harmM = clamp01((remMid - vocalM) * sideRatio * wHarmBand[k]);
        const otherM = Math.max(0, 1 - drumsM - bassM - vocalM - harmM);
        const sum = vocalM + harmM + drumsM + bassM + otherM + 1e-12;
        stemMasks[0][k] = vocalM / sum;
        stemMasks[1][k] = harmM / sum;
        stemMasks[2][k] = drumsM / sum;
        stemMasks[3][k] = bassM / sum;
        stemMasks[4][k] = otherM / sum;
      }
    }

    for (let s = 0; s < nStems; s++) {
      overlapAddChannel(lRe, lIm, off, stemMasks[s], defs[s].lOut, base);
      overlapAddChannel(rRe, rIm, off, stemMasks[s], defs[s].rOut, base);
    }

    if ((f & 63) === 0) {
      onProgress?.(64 + Math.round((f / nFrames) * 32), '合成各分轨波形…');
    }
  }

  // Normalize OLA window and trim padding back to exact input length
  const stems: DspStemOutput[] = defs.map((d) => {
    const left = new Float32Array(nSamples);
    const right = new Float32Array(nSamples);
    for (let i = 0; i < nSamples; i++) {
      const nv = norm[i + pad] > 1e-6 ? 1 / norm[i + pad] : 1;
      left[i] = Math.max(-1, Math.min(1, d.lOut[i + pad] * nv));
      right[i] = Math.max(-1, Math.min(1, d.rOut[i + pad] * nv));
    }
    return { id: d.id, label: d.label, left, right };
  });

  onProgress?.(100, '分轨完成');
  return {
    stems,
    sampleRate: workSr,
    durationSec: nSamples / Math.max(1, workSr),
  };
}

/** Encodes mono Float32Array buffer to standard 16-bit PCM WAV Uint8Array (ideal for 22.05 kHz Basic Pitch upload). */
export function encodeMonoWav16(mono: Float32Array, sampleRate: number): Uint8Array {
  const n = mono.length;
  const dataBytes = n * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const dv = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  dv.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  writeStr(36, 'data');
  dv.setUint32(40, dataBytes, true);
  let pos = 44;
  for (let i = 0; i < n; i++) {
    const s = Math.max(-1, Math.min(1, mono[i]));
    dv.setInt16(pos, Math.round(s * 32767), true);
    pos += 2;
  }
  return new Uint8Array(buf);
}

/** Resamples stereo buffers linearly to target sampleRate (caps ONNX uploads to <= 44.1 kHz). */
export function resampleStereoLinear(
  left: Float32Array,
  right: Float32Array,
  srcSr: number,
  dstSr: number
): { left: Float32Array; right: Float32Array; sampleRate: number } {
  if (srcSr <= 0 || dstSr <= 0 || srcSr === dstSr) {
    return { left, right, sampleRate: srcSr };
  }
  return {
    left: resampleMonoLinear(left, srcSr, dstSr),
    right: resampleMonoLinear(right, srcSr, dstSr),
    sampleRate: dstSr,
  };
}

/** Encodes stereo Float32Array buffers to a standard 16-bit PCM WAV Uint8Array. */
export function encodeStereoWav16(left: Float32Array, right: Float32Array, sampleRate: number): Uint8Array {
  const n = Math.min(left.length, right.length);
  const dataBytes = n * 4;
  const buf = new ArrayBuffer(44 + dataBytes);
  const dv = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  dv.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, 2, true); // stereo
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 4, true);
  dv.setUint16(32, 4, true);
  dv.setUint16(34, 16, true);
  writeStr(36, 'data');
  dv.setUint32(40, dataBytes, true);
  let pos = 44;
  for (let i = 0; i < n; i++) {
    const sl = Math.max(-1, Math.min(1, left[i]));
    const sr = Math.max(-1, Math.min(1, right[i]));
    dv.setInt16(pos, Math.round(sl * 32767), true);
    dv.setInt16(pos + 2, Math.round(sr * 32767), true);
    pos += 4;
  }
  return new Uint8Array(buf);
}

/** Downmixes stereo audio to mono Float32Array. */
export function mixToMono(left: Float32Array, right?: Float32Array | null): Float32Array {
  if (!right || right.length === 0) return left;
  const n = Math.min(left.length, right.length);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = 0.5 * (left[i] + right[i]);
  }
  return out;
}

/** Linear-interpolated mono resampler (fast and clean for MIR pitch/onset analysis). */
export function resampleMonoLinear(input: Float32Array, srcSr: number, dstSr: number): Float32Array {
  if (srcSr <= 0 || dstSr <= 0 || srcSr === dstSr || input.length === 0) return input;
  const ratio = srcSr / dstSr;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLen);
  const maxIdx = input.length - 1;
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(maxIdx, i0 + 1);
    const frac = pos - i0;
    out[i] = input[i0] * (1 - frac) + input[i1] * frac;
  }
  return out;
}
