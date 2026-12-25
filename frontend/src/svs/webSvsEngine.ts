/**
 * High-level Web / PWA / iOS client-side SVS controller backed by OPFS + lazy Web Worker ONNX.
 * Zero remote server requests; works identically in Offline, Hybrid, and Remote Direct modes.
 */
import type {
  SvsExpressionParams,
  SvsInstallProgress,
  SvsPhraseNote,
  SvsStatus,
  SvsVoicebankInfo,
} from '../api/types';
import {
  curatedSvsPresets,
  MAX_ZIP_EXTRACT_BYTES,
  sanitizeVoicebankId,
  validateSvsNotes,
} from './hanziPinyin';
import {
  clearOpfsCache,
  deleteOpfsVoicebank,
  extractZipBytesToOpfs,
  getOpfsCacheStats,
  getOpfsFreeStorageBytes,
  getOpfsVoicebankHandle,
  inspectOpfsVoicebank,
  isOpfsSvsSupported,
  listOpfsVoicebanks,
  readOpfsBytes,
  readOpfsCachedWav,
  writeOpfsCachedWav,
} from './opfsVoicebankStore';

type ProgressListener = (prog: SvsInstallProgress) => void;

const progressListeners = new Set<ProgressListener>();
let currentProgress: SvsInstallProgress | undefined;
let activeAbort: AbortController | null = null;
let worker: Worker | null = null;
let workerSeq = 0;
let loadedWorkerKey = '';
let renderChain: Promise<unknown> = Promise.resolve();
let hanziBinCache: ArrayBuffer | null = null;
let jyutpingBinCache: ArrayBuffer | null = null;

function emitProgress(p: SvsInstallProgress): void {
  currentProgress = p;
  progressListeners.forEach((fn) => fn(p));
}

function getWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL('./svsOnnx.worker.ts', import.meta.url), { type: 'module' });
    worker.addEventListener('message', (ev: MessageEvent<{ cmd?: string }>) => {
      if (ev.data?.cmd === 'unloaded') {
        loadedWorkerKey = '';
      }
    });
  }
  return worker;
}

function callWorker<T>(payload: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> {
  const w = getWorker();
  const id = ++workerSeq;
  return new Promise<T>((resolve, reject) => {
    const onMsg = (ev: MessageEvent<{ id: number; ok: boolean; error?: string } & T>) => {
      if (ev.data?.id !== id) return;
      w.removeEventListener('message', onMsg);
      w.removeEventListener('error', onErr);
      if (ev.data.ok) resolve(ev.data);
      else reject(new Error(ev.data.error || 'Web ONNX 推理失败'));
    };
    const onErr = (ev: ErrorEvent) => {
      w.removeEventListener('message', onMsg);
      w.removeEventListener('error', onErr);
      reject(new Error(ev.message || 'Web ONNX Worker 异常'));
    };
    w.addEventListener('message', onMsg);
    w.addEventListener('error', onErr);
    w.postMessage({ ...payload, id }, transfer);
  });
}

async function computeCacheKey(
  vbId: string,
  stamp: string,
  lang: string,
  notes: SvsPhraseNote[],
  expression?: SvsExpressionParams
): Promise<string> {
  const exprSig = expression
    ? `${expression.breathiness ?? 0},${expression.tension ?? 0},${expression.gender ?? 0},${expression.velocity ?? 1},${expression.vibratoDepth ?? 1},${expression.autoBreath !== false ? 1 : 0}`
    : 'def';
  const raw = `v160|${vbId}|${stamp}|${lang}|${exprSig}|${notes.map((n) => `${n.midi},${Math.round(n.startSec * 1000)},${Math.round(n.durSec * 1000)},${n.lyric},${n.ruby || ''},${n.velocity ?? 88},${n.isGliss ? 1 : 0},${n.breathBefore ? 1 : 0}`).join(';')}`;
  const bytes = new TextEncoder().encode(raw);
  if (typeof crypto !== 'undefined' && crypto.subtle?.digest) {
    const dig = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(dig))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  let h = 2166136261;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

async function fetchZipWithProgress(
  urls: string[],
  vbId: string,
  vbName: string,
  signal: AbortSignal
): Promise<Uint8Array> {
  let lastErr: unknown = null;
  for (let i = 0; i < urls.length; i++) {
    const u = urls[i];
    emitProgress({
      voicebankId: vbId,
      state: 'downloading',
      percent: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      message: i === 0 ? `正在浏览器端直连下载 ${vbName}…` : `主源不可达，正在尝试镜像下载 ${vbName}…`,
    });
    try {
      const res = await fetch(u, { signal, mode: 'cors' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const total = Number(res.headers.get('Content-Length') || 0);
      if (total > MAX_ZIP_EXTRACT_BYTES) throw new Error('声库压缩包超过 1.6 GiB 安全上限');
      const reader = res.body?.getReader();
      if (!reader) {
        const ab = await res.arrayBuffer();
        return new Uint8Array(ab);
      }
      const chunks: Uint8Array[] = [];
      let dl = 0;
      let lastReport = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        dl += value.byteLength;
        if (dl > MAX_ZIP_EXTRACT_BYTES) throw new Error('下载体积超过 1.6 GiB 安全上限');
        chunks.push(value);
        const now = Date.now();
        if (now - lastReport >= 200) {
          lastReport = now;
          const pct = total > 0 ? Math.min(82, Math.round((dl * 82) / total)) : 12;
          emitProgress({
            voicebankId: vbId,
            state: 'downloading',
            percent: pct,
            downloadedBytes: dl,
            totalBytes: total,
            message: total > 0
              ? `已下载 ${(dl / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB`
              : `已下载 ${(dl / 1048576).toFixed(1)} MB`,
          });
        }
      }
      const merged = new Uint8Array(dl);
      let off = 0;
      for (const c of chunks) {
        merged.set(c, off);
        off += c.byteLength;
      }
      return merged;
    } catch (err) {
      if (signal.aborted) throw new Error('ERR_CANCELLED');
      lastErr = err;
    }
  }
  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new Error(
    `浏览器直连下载失败（常见原因：上游托管站未开放浏览器 CORS 跨域头，${msg}）。请点击「仓库」手动下载 .zip 后点「导入本地 .zip」写入本机浏览器存储，或使用 Android APK / 桌面端一键直下。`
  );
}

export const webSvsEngine = {
  onProgress(cb: ProgressListener): () => void {
    progressListeners.add(cb);
    return () => progressListeners.delete(cb);
  },

  async status(): Promise<SvsStatus> {
    const opfsOk = await isOpfsSvsSupported();
    const wasmOk = typeof WebAssembly !== 'undefined' && typeof Worker !== 'undefined';
    const voicebanks = await listOpfsVoicebanks();
    const cache = await getOpfsCacheStats();
    const freeStorageBytes = await getOpfsFreeStorageBytes();
    let workerLoaded = false;
    if (worker) {
      try {
        const st = await callWorker<{ loaded: boolean; activeKey: string }>({ cmd: 'status' });
        workerLoaded = Boolean(st.loaded);
      } catch {
        workerLoaded = false;
      }
    }
    return {
      available: opfsOk && wasmOk,
      deploymentScope: 'web-opfs',
      hasOnnxRuntime: wasmOk,
      hasPyPinyin: true,
      providers: wasmOk ? ['WebAssembly (onnxruntime-web · 按需懒加载)'] : [],
      workerLoaded,
      voicebanksDir: opfsOk ? 'opfs://tymp-svs/voicebanks' : '',
      voicebanks,
      cacheCount: cache.count,
      cacheBytes: cache.bytes,
      maxCacheBytes: cache.maxBytes,
      freeStorageBytes,
      installProgress: currentProgress,
      runtimeHint: !opfsOk
        ? '当前浏览器环境不支持 OPFS 本地持久化存储，请使用桌面端、Android APK 或现代 Chrome/Edge/Safari。'
        : '',
    };
  },

  async installPreset(presetId: string): Promise<{ ok: boolean; started?: boolean }> {
    const preset = curatedSvsPresets().find((p) => p.id === presetId);
    if (!preset) throw new Error(`未知预置声库: ${presetId}`);
    if (activeAbort) throw new Error('已有声库正在下载或解压，请稍候完成或先取消');
    const urls = [preset.downloadUrl, ...(preset.mirrorUrls ?? [])].filter((x): x is string => Boolean(x));
    const ctrl = new AbortController();
    activeAbort = ctrl;

    void (async () => {
      try {
        const zipBytes = await fetchZipWithProgress(urls, preset.id, preset.name, ctrl.signal);
        await this.unloadEngine();
        await extractZipBytesToOpfs(zipBytes, preset.id, preset, (pct, msg) => {
          emitProgress({
            voicebankId: preset.id,
            state: 'extracting',
            percent: pct,
            downloadedBytes: zipBytes.byteLength,
            totalBytes: zipBytes.byteLength,
            message: msg,
          });
        });
        await clearOpfsCache();
        emitProgress({
          voicebankId: preset.id,
          state: 'done',
          percent: 100,
          downloadedBytes: zipBytes.byteLength,
          totalBytes: zipBytes.byteLength,
          message: `${preset.name} 已部署至本机浏览器 OPFS（可离线试唱）`,
        });
      } catch (err) {
        const cancelled = ctrl.signal.aborted || (err instanceof Error && err.message === 'ERR_CANCELLED');
        emitProgress({
          voicebankId: preset.id,
          state: cancelled ? 'idle' : 'error',
          percent: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          message: cancelled ? '已取消下载' : err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (activeAbort === ctrl) activeAbort = null;
      }
    })();

    return { ok: true, started: true };
  },

  async installFromUrl(rawUrl: string, customName = ''): Promise<{ ok: boolean; started?: boolean; voicebankId?: string }> {
    const uStr = rawUrl.trim();
    if (!/^https?:\/\//i.test(uStr)) {
      throw new Error('请输入合法的声库 .zip 下载链接');
    }
    if (activeAbort) throw new Error('已有声库正在下载或解压，请稍候完成或先取消');
    const guess =
      customName.trim() ||
      uStr.split('?')[0].split('/').pop()?.replace(/\.zip$/i, '') ||
      'voicebank';
    const vbId = sanitizeVoicebankId(guess);
    const ctrl = new AbortController();
    activeAbort = ctrl;

    void (async () => {
      try {
        const zipBytes = await fetchZipWithProgress([uStr], vbId, guess, ctrl.signal);
        await this.unloadEngine();
        await extractZipBytesToOpfs(zipBytes, vbId, { name: guess }, (pct, msg) => {
          emitProgress({
            voicebankId: vbId,
            state: 'extracting',
            percent: pct,
            downloadedBytes: zipBytes.byteLength,
            totalBytes: zipBytes.byteLength,
            message: msg,
          });
        });
        await clearOpfsCache();
        emitProgress({
          voicebankId: vbId,
          state: 'done',
          percent: 100,
          downloadedBytes: zipBytes.byteLength,
          totalBytes: zipBytes.byteLength,
          message: `${guess} 已部署至本机浏览器 OPFS`,
        });
      } catch (err) {
        const cancelled = ctrl.signal.aborted || (err instanceof Error && err.message === 'ERR_CANCELLED');
        emitProgress({
          voicebankId: vbId,
          state: cancelled ? 'idle' : 'error',
          percent: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          message: cancelled ? '已取消下载' : err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (activeAbort === ctrl) activeAbort = null;
      }
    })();

    return { ok: true, started: true, voicebankId: vbId };
  },

  async cancelInstall(): Promise<{ cancelled: boolean }> {
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
      return { cancelled: true };
    }
    return { cancelled: false };
  },

  async importZip(file: File): Promise<{ ok: boolean; voicebank: SvsVoicebankInfo }> {
    const baseName = file.name.replace(/\.zip$/i, '').trim() || 'voicebank';
    const vbId = sanitizeVoicebankId(baseName);
    emitProgress({
      voicebankId: vbId,
      state: 'extracting',
      percent: 25,
      downloadedBytes: file.size,
      totalBytes: file.size,
      message: `正在读入本地声库 ${file.name}…`,
    });
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      await this.unloadEngine();
      const vb = await extractZipBytesToOpfs(bytes, vbId, { name: baseName }, (pct, msg) => {
        emitProgress({
          voicebankId: vbId,
          state: 'extracting',
          percent: pct,
          downloadedBytes: bytes.byteLength,
          totalBytes: bytes.byteLength,
          message: msg,
        });
      });
      await clearOpfsCache();
      emitProgress({
        voicebankId: vbId,
        state: 'done',
        percent: 100,
        downloadedBytes: bytes.byteLength,
        totalBytes: bytes.byteLength,
        message: `${vb.name} 导入完成（已保存在浏览器本地）`,
      });
      return { ok: true, voicebank: vb };
    } catch (err) {
      emitProgress({
        voicebankId: vbId,
        state: 'error',
        percent: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        message: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  },

  async deleteVoicebank(id: string): Promise<void> {
    await this.unloadEngine();
    await deleteOpfsVoicebank(id);
  },

  async clearCache(): Promise<void> {
    await clearOpfsCache();
  },

  async unloadEngine(): Promise<void> {
    loadedWorkerKey = '';
    if (worker) {
      try {
        await callWorker({ cmd: 'unload' });
      } catch {
        /* ignore */
      }
    }
  },

  renderPhrase(req: {
    voicebankId: string;
    lang?: string;
    notes: SvsPhraseNote[];
    expression?: SvsExpressionParams;
  }): Promise<{ wav: ArrayBuffer; cacheHit: boolean; singer: string }> {
    const task = renderChain.then(async () => {
      validateSvsNotes(req.notes);
      const list = await listOpfsVoicebanks();
      const want = (req.voicebankId || '').trim();
      const target = list.find((v) => v.installed && (want === '' ? v.ready : v.id === want));
      if (!target) {
        throw new Error(`未安装本地 DiffSinger 声库 ${want || ''}，请先在「歌声合成」面板下载或导入声库`);
      }
      if (!target.ready) {
        throw new Error(`声库 ${target.name} 未就绪：${target.missingReason || '缺少模型文件'}`);
      }
      const lang = (req.lang || 'auto').trim().toLowerCase();
      const stamp = `${target.installedAt || ''}|${target.sizeBytes || 0}`;
      const cacheKey = await computeCacheKey(target.id, stamp, lang, req.notes, req.expression);
      const cached = await readOpfsCachedWav(cacheKey);
      if (cached) {
        return { wav: cached, cacheHit: true, singer: target.name };
      }

      const dir = await getOpfsVoicebankHandle(target.id);
      if (!dir) throw new Error(`无法读取本地声库目录: ${target.id}`);
      const ins = await inspectOpfsVoicebank(dir);
      if (!ins.ready) throw new Error(`声库 ${target.name} 缺少模型：${ins.missingReason}`);

      const vbKey = `${target.id}|${stamp}`;
      const buildAssetsPayload = async () => {
        const transfer: Transferable[] = [];
        const acBytes = await readOpfsBytes(dir, ins.acousticRel);
        const vocBytes = await readOpfsBytes(dir, ins.vocoderRel);
        if (!acBytes || !vocBytes) throw new Error('无法从 OPFS 读取 ONNX 模型权重');
        const acCopy = new Uint8Array(acBytes.byteLength);
        acCopy.set(acBytes);
        const vocCopy = new Uint8Array(vocBytes.byteLength);
        vocCopy.set(vocBytes);
        const acAb: ArrayBuffer = acCopy.buffer;
        const vocAb: ArrayBuffer = vocCopy.buffer;
        transfer.push(acAb, vocAb);

        const loadOptOnnx = async (rel: string): Promise<ArrayBuffer | null> => {
          if (!rel) return null;
          const b = await readOpfsBytes(dir, rel);
          if (!b) return null;
          const cp = new Uint8Array(b.byteLength);
          cp.set(b);
          transfer.push(cp.buffer);
          return cp.buffer;
        };
        // Skip unused dur/pitch models to avoid wasting WASM heap
        const varianceAb = await loadOptOnnx(ins.varianceRel);

        const dec = new TextDecoder('utf-8');
        const phBytes = ins.phonemesRel ? await readOpfsBytes(dir, ins.phonemesRel) : null;
        const langBytes = ins.languagesRel ? await readOpfsBytes(dir, ins.languagesRel) : null;
        const dictYamls: string[] = [];
        const dictTxts: string[] = [];
        for (const dr of ins.dictRels) {
          const b = await readOpfsBytes(dir, dr);
          if (!b) continue;
          const txt = dec.decode(b);
          if (dr.toLowerCase().endsWith('.txt')) dictTxts.push(txt);
          else dictYamls.push(txt);
        }
        let spkEmbBytes: ArrayBuffer | null = null;
        if (ins.embRels.length > 0) {
          const eb = await readOpfsBytes(dir, ins.embRels[0]);
          if (eb) {
            const embCopy = new Uint8Array(eb.byteLength);
            embCopy.set(eb);
            spkEmbBytes = embCopy.buffer;
            transfer.push(spkEmbBytes);
          }
        }
        if (!hanziBinCache) {
          try {
            const hr = await fetch('/svs/hanzi_pinyin.bin');
            if (hr.ok) hanziBinCache = await hr.arrayBuffer();
          } catch {
            /* ignore */
          }
        }
        if (!jyutpingBinCache) {
          try {
            const jr = await fetch('/svs/hanzi_jyutping.bin');
            if (jr.ok) jyutpingBinCache = await jr.arrayBuffer();
          } catch {
            /* ignore */
          }
        }
        const hanziCopy = hanziBinCache ? hanziBinCache.slice(0) : null;
        if (hanziCopy) transfer.push(hanziCopy);
        const jyutpingCopy = jyutpingBinCache ? jyutpingBinCache.slice(0) : null;
        if (jyutpingCopy) transfer.push(jyutpingCopy);

        const assets: Record<string, unknown> = {
          acousticBytes: acAb,
          vocoderBytes: vocAb,
          durBytes: null,
          pitchBytes: null,
          varianceBytes: varianceAb,
          phonemesText: phBytes ? dec.decode(phBytes) : '',
          phonemesIsJson: ins.phonemesRel.toLowerCase().endsWith('.json'),
          languagesText: langBytes ? dec.decode(langBytes) : '',
          dictYamls,
          dictTxts,
          spkEmbBytes,
          hanziBin: hanziCopy,
          jyutpingBin: jyutpingCopy,
        };
        return { assets, transfer };
      };

      const dispatchRender = async (withAssets: boolean) => {
        const pack = withAssets ? await buildAssetsPayload() : { assets: undefined, transfer: [] as Transferable[] };
        return callWorker<{ wav: ArrayBuffer }>(
          {
            cmd: 'render',
            vbKey,
            lang,
            notes: req.notes,
            expression: req.expression,
            meta: {
              sampleRate: ins.sampleRate,
              hopSize: ins.hopSize,
              acousticMelBase: ins.acousticMelBase,
              vocoderMelBase: ins.vocoderMelBase,
              maxDepth: ins.maxDepth,
            },
            assets: pack.assets,
          },
          pack.transfer
        );
      };

      let res: { wav: ArrayBuffer };
      const needAssets = loadedWorkerKey !== vbKey;
      try {
        res = await dispatchRender(needAssets);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!needAssets && msg.includes('WORKER_NEED_ASSETS')) {
          loadedWorkerKey = '';
          res = await dispatchRender(true);
        } else {
          throw err;
        }
      }
      loadedWorkerKey = vbKey;
      await writeOpfsCachedWav(cacheKey, res.wav);
      return { wav: res.wav, cacheHit: false, singer: target.name };
    });
    renderChain = task.catch(() => undefined);
    return task;
  },
};
