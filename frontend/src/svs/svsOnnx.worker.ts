/// <reference lib="webworker" />
/**
 * Dedicated Web Worker for client-side DiffSinger ONNX inference in Web/PWA browsers.
 * Lazily imports `onnxruntime-web/wasm` ONLY when a user actually renders DiffSinger audio
 * (zero startup overhead, excluded from Android APK and SW precache).
 */
import type { SvsExpressionParams, SvsPhraseNote } from '../api/types';
import {
  allocatePhoneDurations,
  buildPcm16MonoWav,
  ClientPhonemizer,
  MAX_PHRASE_FRAMES,
  parseDsDictYaml,
  parseHanziPinyinBin,
  parseOnnxInputSpecs,
  parseTxtDict,
  validateSvsNotes,
  type HanziPinyinTable,
  type OnnxInputSpec,
} from './hanziPinyin';
import {
  buildExpressiveProsodyCurves,
  parseHanziJyutpingBin,
  type HanziJyutpingTable,
} from './multiLangPhonemizer';

interface OrtTensor {
  readonly data: Float32Array | BigInt64Array | Int32Array | Uint8Array;
  readonly dims: readonly number[];
}

interface OrtSession {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  readonly inputMetadata?: Array<{ name: string; type?: string; shape?: Array<number | string> }>;
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
  release(): Promise<void>;
}

interface OrtModule {
  env: {
    wasm: {
      wasmPaths?: string | Record<string, string>;
      numThreads?: number;
    };
  };
  InferenceSession: {
    create(buffer: Uint8Array, options?: { executionProviders?: readonly string[] }): Promise<OrtSession>;
  };
  Tensor: new (type: 'float32' | 'int64' | 'int32', data: Float32Array | BigInt64Array | Int32Array, dims: readonly number[]) => OrtTensor;
}

interface LoadedVb {
  key: string;
  sampleRate: number;
  hopSize: number;
  acousticMelBase: 'e' | '10';
  vocoderMelBase: 'e' | '10';
  maxDepth: number;
  phonemizer: ClientPhonemizer;
  spkEmbed: Float32Array | null;
  acousticSpecs: Map<string, OnnxInputSpec>;
  acoustic: OrtSession;
  vocoder: OrtSession;
  durSession: OrtSession | null;
  pitchSession: OrtSession | null;
  varianceSession: OrtSession | null;
}

interface RenderMsg {
  id: number;
  cmd: 'render';
  vbKey: string;
  lang: string;
  notes: SvsPhraseNote[];
  expression?: SvsExpressionParams;
  meta: {
    sampleRate: number;
    hopSize: number;
    acousticMelBase: 'e' | '10';
    vocoderMelBase: 'e' | '10';
    maxDepth: number;
  };
  assets?: {
    acousticBytes: ArrayBuffer;
    vocoderBytes: ArrayBuffer;
    durBytes?: ArrayBuffer | null;
    pitchBytes?: ArrayBuffer | null;
    varianceBytes?: ArrayBuffer | null;
    phonemesText: string;
    phonemesIsJson: boolean;
    languagesText: string;
    dictYamls: string[];
    dictTxts: string[];
    spkEmbBytes: ArrayBuffer | null;
    hanziBin: ArrayBuffer | null;
    jyutpingBin?: ArrayBuffer | null;
  };
}

interface UnloadMsg {
  id: number;
  cmd: 'unload';
}

interface StatusMsg {
  id: number;
  cmd: 'status';
}

type WorkerReq = RenderMsg | UnloadMsg | StatusMsg;

let ortMod: OrtModule | null = null;
let activeVb: LoadedVb | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let hanziTable: HanziPinyinTable | null = null;
let jyutpingTable: HanziJyutpingTable | null = null;

async function ensureOrt(): Promise<OrtModule> {
  if (ortMod) return ortMod;
  const raw = (await import('onnxruntime-web/wasm')) as unknown as { default?: OrtModule } & Partial<OrtModule>;
  const mod = (raw.InferenceSession ? raw : raw.default) as OrtModule;
  mod.env.wasm.wasmPaths = '/ort-wasm/';
  mod.env.wasm.numThreads =
    typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated
      ? Math.max(1, Math.min(4, navigator.hardwareConcurrency || 2))
      : 1;
  ortMod = mod;
  return mod;
}

async function unloadActive(): Promise<void> {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (activeVb) {
    const prev = activeVb;
    activeVb = null;
    try { await prev.acoustic.release(); } catch { /* ignore */ }
    try { await prev.vocoder.release(); } catch { /* ignore */ }
    try { if (prev.durSession) await prev.durSession.release(); } catch { /* ignore */ }
    try { if (prev.pitchSession) await prev.pitchSession.release(); } catch { /* ignore */ }
    try { if (prev.varianceSession) await prev.varianceSession.release(); } catch { /* ignore */ }
  }
}

function resetIdleTimer(): void {
  if (idleTimer !== null) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    void unloadActive().then(() => {
      try { (self as unknown as Worker).postMessage({ cmd: 'unloaded' }); } catch { /* ignore */ }
    });
  }, 90_000);
}

function interpolateF0(f0: Float32Array): void {
  const n = f0.length;
  let firstV = -1;
  let lastV = -1;
  for (let i = 0; i < n; i++) {
    if (f0[i] > 1.0) {
      if (firstV < 0) firstV = i;
      lastV = i;
    }
  }
  if (firstV < 0) {
    f0.fill(261.63);
    return;
  }
  for (let i = 0; i < firstV; i++) f0[i] = f0[firstV];
  for (let i = lastV + 1; i < n; i++) f0[i] = f0[lastV];
  let prev = firstV;
  for (let i = firstV + 1; i <= lastV; i++) {
    if (f0[i] > 1.0) {
      const gap = i - prev;
      if (gap > 1) {
        const v0 = f0[prev];
        const v1 = f0[i];
        for (let k = 1; k < gap; k++) {
          f0[prev + k] = v0 + ((v1 - v0) * k) / gap;
        }
      }
      prev = i;
    }
  }
}

async function runRender(msg: RenderMsg): Promise<ArrayBuffer> {
  validateSvsNotes(msg.notes);
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const ort = await ensureOrt();

  if (!activeVb || activeVb.key !== msg.vbKey) {
    if (!msg.assets) {
      throw new Error('WORKER_NEED_ASSETS');
    }
    await unloadActive();
    if (!hanziTable && msg.assets.hanziBin) {
      try {
        hanziTable = parseHanziPinyinBin(msg.assets.hanziBin);
      } catch {
        hanziTable = null;
      }
    }
    if (!jyutpingTable && msg.assets.jyutpingBin) {
      try {
        jyutpingTable = parseHanziJyutpingBin(msg.assets.jyutpingBin);
      } catch {
        jyutpingTable = null;
      }
    }
    const phonemizer = new ClientPhonemizer(hanziTable, jyutpingTable);
    if (msg.assets.phonemesText) {
      phonemizer.loadPhonemes(msg.assets.phonemesText, msg.assets.phonemesIsJson);
    } else {
      phonemizer.loadPhonemes('', false);
    }
    if (msg.assets.languagesText) phonemizer.loadLanguages(msg.assets.languagesText);
    for (const dy of msg.assets.dictYamls) parseDsDictYaml(dy, phonemizer.wordDict);
    for (const dt of msg.assets.dictTxts) parseTxtDict(dt, phonemizer.wordDict);

    let spkEmbed: Float32Array | null = null;
    if (msg.assets.spkEmbBytes && msg.assets.spkEmbBytes.byteLength >= 16 && msg.assets.spkEmbBytes.byteLength % 4 === 0) {
      spkEmbed = new Float32Array(msg.assets.spkEmbBytes.slice(0));
    }

    const opts = { executionProviders: ['wasm'] as const };
    const acU8 = new Uint8Array(msg.assets.acousticBytes);
    const acousticSpecs = parseOnnxInputSpecs(acU8);
    const acoustic = await ort.InferenceSession.create(acU8, opts);
    let vocoder: OrtSession;
    try {
      vocoder = await ort.InferenceSession.create(new Uint8Array(msg.assets.vocoderBytes), opts);
    } catch (err) {
      try { await acoustic.release(); } catch { /* ignore */ }
      throw err;
    }
    let durSession: OrtSession | null = null;
    let pitchSession: OrtSession | null = null;
    let varianceSession: OrtSession | null = null;
    // Only instantiate varianceSession if present & used (avoid wasting WASM heap on unused dur/pitch sessions)
    if (msg.assets.varianceBytes && msg.assets.varianceBytes.byteLength > 64) {
      try { varianceSession = await ort.InferenceSession.create(new Uint8Array(msg.assets.varianceBytes), opts); } catch { varianceSession = null; }
    }
    activeVb = {
      key: msg.vbKey,
      sampleRate: msg.meta.sampleRate,
      hopSize: msg.meta.hopSize,
      acousticMelBase: msg.meta.acousticMelBase,
      vocoderMelBase: msg.meta.vocoderMelBase,
      maxDepth: msg.meta.maxDepth,
      phonemizer,
      spkEmbed,
      acousticSpecs,
      acoustic,
      vocoder,
      durSession,
      pitchSession,
      varianceSession,
    };
  }

  const rt = activeVb;
  const frameSec = rt.hopSize / rt.sampleRate;
  let t0 = Infinity;
  let tEnd = -Infinity;
  for (const n of msg.notes) {
    if (n.startSec < t0) t0 = n.startSec;
    const e = n.startSec + Math.max(0.05, n.durSec);
    if (e > tEnd) tEnd = e;
  }
  const padPre = 0.06;
  const padPost = 0.14;
  const totalSec = Math.max(0.25, tEnd - t0 + padPre + padPost);
  const totalFrames = Math.max(8, Math.round(totalSec / frameSec));
  if (totalFrames > MAX_PHRASE_FRAMES) {
    throw new Error(`乐句帧数超过安全上限 (${totalFrames} > ${MAX_PHRASE_FRAMES})`);
  }

  const tokensList: bigint[] = [];
  const langsList: bigint[] = [];
  const dursList: bigint[] = [];

  const [spId, spLang] = rt.phonemizer.lookupPhoneme('SP', msg.lang);
  const [apId, apLang] = rt.phonemizer.lookupPhoneme('AP', msg.lang);
  const canAutoBreath = msg.expression?.autoBreath !== false && rt.phonemizer.hasAP();
  let [lastVowelId, lastVowelLang] = rt.phonemizer.lookupPhoneme('a', msg.lang);
  let cursorFrame = 0;

  const ordered = [...msg.notes].sort((a, b) => a.startSec - b.startSec || b.midi - a.midi);
  const acceptedNotes: SvsPhraseNote[] = [];
  const noteFrameSpans: Array<{ fStart: number; fEnd: number }> = [];

  for (const n of ordered) {
    if (cursorFrame >= totalFrames) break;
    const sSec = n.startSec - t0 + padPre;
    const dSec = Math.max(0.05, n.durSec);
    const rawStart = Math.round(sSec / frameSec);
    const rawEnd = Math.round((sSec + dSec) / frameSec);
    if (rawStart < cursorFrame && rawEnd <= cursorFrame) continue;
    const fStart = Math.max(cursorFrame, Math.min(totalFrames - 1, rawStart));
    const fEnd = Math.max(fStart + 1, Math.min(totalFrames, rawEnd));
    if (fEnd <= fStart || fStart >= totalFrames) continue;

    if (fStart > cursorFrame) {
      const gapFrames = fStart - cursorFrame;
      const wantBreath = canAutoBreath && gapFrames >= 2 && (n.breathBefore || gapFrames * frameSec >= 0.35);
      const breathFrames = wantBreath ? Math.min(gapFrames, Math.min(Math.round(0.16 / frameSec), Math.max(1, Math.floor(gapFrames * 0.55)))) : 0;
      const spFrames = gapFrames - breathFrames;
      if (spFrames > 0) {
        tokensList.push(BigInt(spId));
        langsList.push(BigInt(spLang));
        dursList.push(BigInt(spFrames));
      }
      if (breathFrames > 0) {
        tokensList.push(BigInt(apId));
        langsList.push(BigInt(apLang));
        dursList.push(BigInt(breathFrames));
      }
    }

    const nFrames = fEnd - fStart;
    acceptedNotes.push(n);
    noteFrameSpans.push({ fStart, fEnd });

    const { phones, effLang } = rt.phonemizer.noteToPhones(n.lyric, n.ruby || '', msg.lang);
    if (phones.length === 0) {
      tokensList.push(BigInt(lastVowelId));
      langsList.push(BigInt(lastVowelLang));
      dursList.push(BigInt(nFrames));
    } else {
      const phDurs = allocatePhoneDurations(phones, nFrames, frameSec);
      for (let pi = 0; pi < phDurs.length && pi < phones.length; pi++) {
        const [pid, lid] = rt.phonemizer.lookupPhoneme(phones[pi], effLang);
        tokensList.push(BigInt(pid));
        langsList.push(BigInt(lid));
        dursList.push(BigInt(phDurs[pi]));
        lastVowelId = pid;
        lastVowelLang = lid;
      }
    }
    cursorFrame = fEnd;
  }

  if (cursorFrame < totalFrames) {
    tokensList.push(BigInt(spId));
    langsList.push(BigInt(spLang));
    dursList.push(BigInt(totalFrames - cursorFrame));
  }

  const durSum = dursList.reduce((a, b) => a + b, 0n);
  const diff = BigInt(totalFrames) - durSum;
  if (diff !== 0n && dursList.length > 0) {
    const last = dursList[dursList.length - 1] + diff;
    dursList[dursList.length - 1] = last > 1n ? last : 1n;
  }

  const curves = buildExpressiveProsodyCurves(acceptedNotes, noteFrameSpans, totalFrames, frameSec, msg.expression);
  const f0 = curves.f0;
  interpolateF0(f0);

  // Optional multi-stage DiffSinger variance predictor (when bundled with voicebank & direct-token compatible)
  if (rt.varianceSession) {
    try {
      const varFeeds: Record<string, OrtTensor> = {};
      for (const vn of rt.varianceSession.inputNames) {
        if (vn === 'tokens') varFeeds[vn] = new ort.Tensor('int64', BigInt64Array.from(tokensList), [1, tokensList.length]);
        else if (vn === 'languages') varFeeds[vn] = new ort.Tensor('int64', BigInt64Array.from(langsList), [1, langsList.length]);
        else if (vn === 'durations' || vn === 'ph_dur') varFeeds[vn] = new ort.Tensor('int64', BigInt64Array.from(dursList), [1, dursList.length]);
        else if (vn === 'f0' || vn === 'pitch') varFeeds[vn] = new ort.Tensor('float32', f0, [1, totalFrames]);
      }
      if (Object.keys(varFeeds).length === rt.varianceSession.inputNames.length) {
        const varOut = await rt.varianceSession.run(varFeeds);
        const blend = (outKey: string, dst: Float32Array, bias: number) => {
          const t = varOut[outKey];
          if (!t) return;
          const d = t.data as Float32Array;
          const len = Math.min(dst.length, d.length);
          for (let i = 0; i < len; i++) dst[i] = d[i] + bias;
        };
        blend('breathiness_pred', curves.breathiness, (msg.expression?.breathiness ?? 0) * 14.0);
        blend('energy_pred', curves.energy, 0);
        blend('tension_pred', curves.tension, (msg.expression?.tension ?? 0) * 0.45);
        blend('voicing_pred', curves.voicing, 0);
      }
    } catch {
      /* graceful fallback to rule-based expressive curves */
    }
  }

  const seqLen = tokensList.length;
  const acFeeds: Record<string, OrtTensor> = {};
  const maxDepth = rt.maxDepth > 0 ? rt.maxDepth : 1.0;

  const makeScalarOr1d = (name: string, val: number, defaultInt: boolean): OrtTensor => {
    const spec = rt.acousticSpecs.get(name);
    const isInt = spec ? (spec.elemType === 7 || spec.elemType === 6) : defaultInt;
    const is1d = spec ? spec.dims.length >= 1 : false;
    const dims = is1d ? [1] : [];
    if (isInt) {
      if (spec?.elemType === 6) {
        return new ort.Tensor('int32', new Int32Array([Math.round(val)]), dims);
      }
      return new ort.Tensor('int64', BigInt64Array.from([BigInt(Math.round(val))]), dims);
    }
    return new ort.Tensor('float32', new Float32Array([val]), dims);
  };

  for (const name of rt.acoustic.inputNames) {
    if (name === 'tokens') {
      acFeeds[name] = new ort.Tensor('int64', BigInt64Array.from(tokensList), [1, seqLen]);
    } else if (name === 'languages') {
      acFeeds[name] = new ort.Tensor('int64', BigInt64Array.from(langsList), [1, seqLen]);
    } else if (name === 'durations') {
      acFeeds[name] = new ort.Tensor('int64', BigInt64Array.from(dursList), [1, seqLen]);
    } else if (name === 'f0') {
      acFeeds[name] = new ort.Tensor('float32', f0, [1, totalFrames]);
    } else if (name === 'speedup' || name === 'steps') {
      acFeeds[name] = makeScalarOr1d(name, 10, true);
    } else if (name === 'depth') {
      const spec = rt.acousticSpecs.get(name);
      const isInt = spec ? (spec.elemType === 7 || spec.elemType === 6) : false;
      if (isInt) {
        const dInt = Math.max(10, Math.floor(Math.round(Math.min(1, maxDepth) * 1000) / 10) * 10);
        acFeeds[name] = makeScalarOr1d(name, dInt, true);
      } else {
        acFeeds[name] = makeScalarOr1d(name, Math.min(1, maxDepth), false);
      }
    } else if (name === 'velocity') {
      acFeeds[name] = new ort.Tensor('float32', curves.velocity, [1, totalFrames]);
    } else if (name === 'breathiness') {
      acFeeds[name] = new ort.Tensor('float32', curves.breathiness, [1, totalFrames]);
    } else if (name === 'energy') {
      acFeeds[name] = new ort.Tensor('float32', curves.energy, [1, totalFrames]);
    } else if (name === 'voicing') {
      acFeeds[name] = new ort.Tensor('float32', curves.voicing, [1, totalFrames]);
    } else if (name === 'gender') {
      acFeeds[name] = new ort.Tensor('float32', curves.gender, [1, totalFrames]);
    } else if (name === 'tension') {
      acFeeds[name] = new ort.Tensor('float32', curves.tension, [1, totalFrames]);
    } else if (name === 'mouth_opening') {
      acFeeds[name] = new ort.Tensor('float32', new Float32Array(totalFrames), [1, totalFrames]);
    } else if (name === 'spk_embed') {
      const spec = rt.acousticSpecs.get(name);
      const rawDim = spec && spec.dims.length > 0 ? spec.dims[spec.dims.length - 1] : 256;
      const dim = typeof rawDim === 'number' && rawDim > 0 ? rawDim : 256;
      const buf = new Float32Array(totalFrames * dim);
      if (rt.spkEmbed && rt.spkEmbed.length === dim) {
        for (let f = 0; f < totalFrames; f++) buf.set(rt.spkEmbed, f * dim);
      }
      acFeeds[name] = new ort.Tensor('float32', buf, [1, totalFrames, dim]);
    }
  }

  const acOut = await rt.acoustic.run(acFeeds);
  const melTensor = acOut[rt.acoustic.outputNames[0]];
  const melRaw = melTensor.data as Float32Array;
  const melData = new Float32Array(melRaw.length);
  if (rt.acousticMelBase === 'e' && rt.vocoderMelBase === '10') {
    for (let i = 0; i < melRaw.length; i++) melData[i] = melRaw[i] * 0.4342944819;
  } else if (rt.acousticMelBase === '10' && rt.vocoderMelBase === 'e') {
    for (let i = 0; i < melRaw.length; i++) melData[i] = melRaw[i] * 2.302585093;
  } else {
    melData.set(melRaw);
  }
  const melDims = melTensor.dims;
  const melFrames = melDims.length === 2 ? melDims[0] : melDims[1];
  const melBins = melDims.length === 2 ? melDims[1] : melDims[2];

  const f0Voc = new Float32Array(melFrames);
  if (f0.length >= melFrames) {
    f0Voc.set(f0.subarray(0, melFrames));
  } else {
    f0Voc.set(f0);
    f0Voc.fill(f0.length > 0 ? f0[f0.length - 1] : 261.63, f0.length);
  }

  const vocFeeds: Record<string, OrtTensor> = {};
  for (const vn of rt.vocoder.inputNames) {
    if (vn === 'mel') vocFeeds[vn] = new ort.Tensor('float32', melData, [1, melFrames, melBins]);
    else if (vn === 'f0') vocFeeds[vn] = new ort.Tensor('float32', f0Voc, [1, melFrames]);
  }

  const vocOut = await rt.vocoder.run(vocFeeds);
  const wavTensor = vocOut[rt.vocoder.outputNames[0]];
  const pcm = wavTensor.data as Float32Array;
  const wavAb = buildPcm16MonoWav(pcm, rt.sampleRate);
  resetIdleTimer();
  return wavAb;
}

self.onmessage = async (ev: MessageEvent<WorkerReq>) => {
  const msg = ev.data;
  try {
    if (msg.cmd === 'status') {
      self.postMessage({ id: msg.id, ok: true, loaded: activeVb !== null, activeKey: activeVb?.key ?? '' });
      return;
    }
    if (msg.cmd === 'unload') {
      await unloadActive();
      self.postMessage({ id: msg.id, ok: true });
      return;
    }
    if (msg.cmd === 'render') {
      const wav = await runRender(msg);
      self.postMessage({ id: msg.id, ok: true, wav }, [wav]);
      return;
    }
  } catch (err) {
    self.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
