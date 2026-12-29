import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Cpu,
  Download,
  FolderArchive,
  Play,
  RefreshCw,
  Square,
  Trash2,
  Upload,
  Waves,
} from 'lucide-react';
import { unzipSync, zipSync } from 'fflate';
import { audioToolsApi } from '../../../api/client';
import type { AudioToolsStatus } from '../../../api/types';
import { encodeStereoWav16, resampleStereoLinear, type DspSeparationMode } from '../../../audio/dspAudioTools';
import { decodePcmWav } from '../../../audio/offlineMixdown';
import { audioToolsWorker } from '../../../workers/audioToolsClient';
import { useStudioStore } from '../../../store/studioStore';
import {
  downloadBinaryFile,
  downloadStemWav,
  formatTimeMMSS,
  stemToLoadedAudio,
  type LoadedAudioAsset,
  type SeparatedStemAsset,
} from './sharedAudio';

interface StemsTabProps {
  audio: LoadedAudioAsset | null;
  onSendToTranscribe: (asset: LoadedAudioAsset, suggestedMode: 'vocal' | 'piano') => void;
}

export const StemsTab: React.FC<StemsTabProps> = ({ audio, onSendToTranscribe }) => {
  const showToast = useStudioStore((s) => s.showToast);

  const [engine, setEngine] = useState<'dsp' | 'onnx'>('dsp');
  const [dspMode, setDspMode] = useState<DspSeparationMode>('vocal_harmony');
  const [onnxMode, setOnnxMode] = useState<'vocal' | 'vocal_harmony' | 'karaoke' | 'instrumental'>('vocal');

  const [busy, setBusy] = useState(false);
  const [progressPct, setProgressPct] = useState(0);
  const [progressStage, setProgressStage] = useState('');
  const [err, setErr] = useState('');
  const [stems, setStems] = useState<SeparatedStemAsset[]>([]);

  // ONNX backend status & model manager
  const [onnxStatus, setOnnxStatus] = useState<AudioToolsStatus | null>(null);
  const [showModels, setShowModels] = useState(false);
  const [customUrl, setCustomUrl] = useState('');
  const onnxAbortRef = useRef<AbortController | null>(null);
  const activeJobEngineRef = useRef<'dsp' | 'onnx' | null>(null);
  const mountedRef = useRef(true);
  const importInputRef = useRef<HTMLInputElement>(null);

  // Synced multi-stem playback state
  const [playing, setPlaying] = useState(false);
  const [playTime, setPlayTime] = useState(0);
  const playCtxRef = useRef<AudioContext | null>(null);
  const gainNodesRef = useRef<Map<string, GainNode>>(new Map());
  const rafRef = useRef<number | null>(null);
  const playStartWallRef = useRef(0);

  const refreshOnnxStatus = async (force = false) => {
    try {
      const st = await audioToolsApi.status(force);
      setOnnxStatus(st);
    } catch {
      setOnnxStatus(null);
    }
  };

  useEffect(() => {
    void refreshOnnxStatus(false);
  }, []);

  // Poll install progress while a model is downloading
  useEffect(() => {
    if (onnxStatus?.installProgress?.state !== 'downloading') return;
    const id = window.setInterval(() => {
      void refreshOnnxStatus(false);
    }, 800);
    return () => window.clearInterval(id);
  }, [onnxStatus?.installProgress?.state]);

  const stopPlayback = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    gainNodesRef.current.clear();
    if (playCtxRef.current) {
      try {
        void playCtxRef.current.close();
      } catch {
        /* ignore */
      }
      playCtxRef.current = null;
    }
    setPlaying(false);
    setPlayTime(0);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopPlayback();
      onnxAbortRef.current?.abort();
      if (activeJobEngineRef.current === 'dsp') {
        audioToolsWorker.cancelAll();
      }
    };
  }, []);

  // Live gain/mute/solo update while stems are playing
  useEffect(() => {
    const anySolo = stems.some((s) => s.solo);
    for (const s of stems) {
      const gn = gainNodesRef.current.get(s.id);
      if (!gn) continue;
      const audible = anySolo ? s.solo : !s.mute;
      gn.gain.value = audible ? s.volume : 0;
    }
  }, [stems]);

  const togglePlayStems = () => {
    if (playing) {
      stopPlayback();
      return;
    }
    if (stems.length === 0 || stems[0].left.length === 0) return;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    playCtxRef.current = ctx;
    gainNodesRef.current.clear();
    const anySolo = stems.some((s) => s.solo);
    const startAt = ctx.currentTime + 0.04;
    const totalDur = stems[0].left.length / Math.max(1, stems[0].sampleRate);

    for (const st of stems) {
      const buf = ctx.createBuffer(2, st.left.length, st.sampleRate);
      buf.copyToChannel(new Float32Array(st.left), 0);
      buf.copyToChannel(new Float32Array(st.right), 1);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const gain = ctx.createGain();
      const audible = anySolo ? st.solo : !st.mute;
      gain.gain.value = audible ? st.volume : 0;
      src.connect(gain);
      gain.connect(ctx.destination);
      src.start(startAt);
      gainNodesRef.current.set(st.id, gain);
    }

    playStartWallRef.current = performance.now() + 40;
    setPlaying(true);

    const tick = () => {
      const elapsed = Math.max(0, (performance.now() - playStartWallRef.current) / 1000);
      if (elapsed >= totalDur) {
        stopPlayback();
        return;
      }
      setPlayTime(elapsed);
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  };

  const runSeparation = async () => {
    if (!audio) {
      showToast('请先在顶部拖入或选择一段音频文件', 'warn');
      return;
    }
    stopPlayback();
    activeJobEngineRef.current = engine;
    setBusy(true);
    setErr('');
    setProgressPct(5);
    setProgressStage(engine === 'dsp' ? '启动端侧 DSP 分轨…' : '编码 WAV 并送入 ONNX 神经引擎…');

    try {
      if (engine === 'dsp') {
        const res = await audioToolsWorker.separateDsp(
          audio.left,
          audio.right,
          audio.sampleRate,
          dspMode,
          (pct, stage) => {
            if (mountedRef.current) {
              setProgressPct(pct);
              setProgressStage(stage);
            }
          }
        );
        if (!mountedRef.current) return;
        setStems(
          res.stems.map((s) => ({
            id: s.id,
            label: s.label,
            sampleRate: res.sampleRate,
            left: s.left,
            right: s.right,
            volume: 1,
            mute: false,
            solo: false,
          }))
        );
        // Inform user politely if mono audio was separated in DSP mode (Side/Harmony will be quiet)
        let isMono = true;
        const step = Math.max(1, Math.floor(audio.left.length / 2000));
        for (let i = 0; i < audio.left.length; i += step) {
          if (Math.abs(audio.left[i] - audio.right[i]) > 1e-4) {
            isMono = false;
            break;
          }
        }
        showToast(
          isMono && dspMode !== 'vocal'
            ? `DSP 分轨完成（共 ${res.stems.length} 轨；检测到单声道音频，立体声和声轨能量较低，建议使用 ONNX 神经模型）`
            : `DSP 分轨完成（共 ${res.stems.length} 轨）`,
          'success'
        );
      } else {
        const ac = new AbortController();
        onnxAbortRef.current = ac;
        // Downsample > 44.1 kHz audio to 44.1 kHz stereo before upload & preflight 64 MiB limit
        const upAudio =
          audio.sampleRate > 44100
            ? resampleStereoLinear(audio.left, audio.right, audio.sampleRate, 44100)
            : { left: audio.left, right: audio.right, sampleRate: audio.sampleRate };
        const estBytes = 44 + upAudio.left.length * 4;
        if (estBytes > 64 * 1024 * 1024) {
          throw new Error(
            `待上传 WAV 约 ${(estBytes / (1024 * 1024)).toFixed(1)} MiB，超过 64 MiB 上限（44.1 kHz 立体声约支持 6 分钟以内），请先裁剪或改用端侧 DSP 模式`
          );
        }
        const wavBytes = encodeStereoWav16(upAudio.left, upAudio.right, upAudio.sampleRate);
        setProgressPct(25);
        setProgressStage('ONNX 神经模型推理中（取决于时长与 CPU/GPU，约 10–60 秒）…');
        const zipBytes = await audioToolsApi.separateOnnx(wavBytes, onnxMode, undefined, ac.signal);
        if (!mountedRef.current) return;
        setProgressPct(90);
        setProgressStage('正在解压分离出的无损 WAV 音轨…');
        const unzipped = unzipSync(zipBytes);
        const manifestRaw = unzipped['manifest.json'];
        const manifest = manifestRaw
          ? (JSON.parse(new TextDecoder().decode(manifestRaw)) as {
              stems: Array<{ id: string; label: string; file: string }>;
            })
          : { stems: [] };
        const loaded: SeparatedStemAsset[] = [];
        for (const meta of manifest.stems) {
          const rawWav = unzipped[meta.file];
          if (!rawWav) continue;
          const copy = new Uint8Array(rawWav.byteLength);
          copy.set(rawWav);
          const dec = decodePcmWav(copy.buffer);
          loaded.push({
            id: meta.id,
            label: meta.label || meta.id,
            sampleRate: dec.sampleRate,
            left: dec.left,
            right: dec.right,
            volume: 1,
            mute: false,
            solo: false,
          });
        }
        setStems(loaded);
        setProgressPct(100);
        showToast(`ONNX 神经分轨完成（共 ${loaded.length} 轨）`, 'success');
      }
    } catch (e) {
      if (!mountedRef.current) return;
      const msg = e instanceof Error ? e.message : String(e);
      setErr(msg);
    } finally {
      onnxAbortRef.current = null;
      activeJobEngineRef.current = null;
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleCancel = () => {
    const running = activeJobEngineRef.current ?? engine;
    if (running === 'dsp') {
      audioToolsWorker.cancelAll(new Error('已取消分轨'));
    } else {
      onnxAbortRef.current?.abort();
    }
    activeJobEngineRef.current = null;
    setBusy(false);
    setProgressStage('');
  };

  const exportAllZip = async () => {
    if (stems.length === 0 || stems[0].left.length === 0) return;
    const base = (audio?.name || 'stems').replace(/\.[^.]+$/, '');
    const entries: Record<string, Uint8Array> = {};
    for (const s of stems) {
      entries[`${base}_${s.id}.wav`] = encodeStereoWav16(s.left, s.right, s.sampleRate);
    }
    const zipped = zipSync(entries, { level: 0 });
    await downloadBinaryFile(zipped, `${base}_stems.zip`, 'application/zip');
    showToast('已打包导出全部分轨 WAV ZIP', 'success');
  };

  const updateStem = (id: string, patch: Partial<SeparatedStemAsset>) => {
    setStems((prev) => prev.map((s) => (s.id === id ? { ...s, ...patch } : s)));
  };

  const hasVocalModel = Boolean(onnxStatus?.models?.some((m) => (m.id === 'uvr-mdx-vocal' || m.category === 'vocal') && m.installed));
  const hasKaraokeModel = Boolean(onnxStatus?.models?.some((m) => (m.id === 'uvr-mdx-karaoke' || m.category === 'karaoke') && m.installed));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* Engine & Mode Selection */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
          gap: 10,
          padding: 10,
          borderRadius: 8,
          background: 'var(--bg-panel-alt)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)' }}>分离引擎</div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              className={`btn btn-sm ${engine === 'dsp' ? 'btn-primary' : 'btn-ghost-border'}`}
              disabled={busy}
              onClick={() => setEngine('dsp')}
            >
              <Waves size={12} /> 端侧 DSP（零下载·秒开）
            </button>
            <button
              type="button"
              className={`btn btn-sm ${engine === 'onnx' ? 'btn-primary' : 'btn-ghost-border'}`}
              disabled={busy}
              onClick={() => {
                setEngine('onnx');
                if (!hasVocalModel && !hasKaraokeModel) setShowModels(true);
              }}
            >
              <Cpu size={12} /> ONNX 神经模型（高精度）
            </button>
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            {engine === 'dsp'
              ? '纯前端 STFT + 中置相干 + HPSS 能量守恒分轨，桌面/网页/手机全离线可用（依赖立体声声像特征）。'
              : onnxStatus?.available
              ? `桌面/服务端 onnxruntime 已就绪 (${onnxStatus.providers?.join(', ') || 'CPU'})，免 PyTorch。`
              : onnxStatus?.runtimeHint || '未检测到服务端 ONNX 环境，可直接使用端侧 DSP 模式。'}
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)' }}>提取模式</div>
          {engine === 'dsp' ? (
            <select
              className="sel-compact"
              style={{ height: 30 }}
              value={dspMode}
              onChange={(e) => setDspMode(e.target.value as DspSeparationMode)}
            >
              <option value="vocal">主唱 / 伴奏（2 轨快速提取）</option>
              <option value="vocal_harmony">主唱 + 和声/伴唱 + 纯伴奏（3 轨）</option>
              <option value="4stem">主唱 + 和声 + 鼓点 + 贝斯 + 其他伴奏（5 轨全分轨）</option>
            </select>
          ) : (
            <select
              className="sel-compact"
              style={{ height: 30 }}
              value={onnxMode}
              onChange={(e) => setOnnxMode(e.target.value as typeof onnxMode)}
            >
              <option value="vocal">主唱 / 伴奏 (Kim Vocal 2 ONNX)</option>
              <option value="vocal_harmony">主唱 + 和声 + 纯伴奏 三轨串联 (Vocal + Karaoke)</option>
              <option value="karaoke">直接拆分 主唱 vs 和声伴唱 (Karaoke 2 ONNX)</option>
              <option value="instrumental">高保真伴奏 / 人声 (Inst HQ 3 ONNX)</option>
            </select>
          )}
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 2 }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!audio || busy}
              onClick={() => void runSeparation()}
              data-testid="stems-run-btn"
            >
              {busy ? `处理中 ${progressPct}%…` : '开始提取分轨'}
            </button>
            {busy && (
              <button type="button" className="btn btn-sm btn-danger" onClick={handleCancel}>
                取消
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm btn-ghost-border"
              style={{ marginLeft: 'auto' }}
              onClick={() => {
                setShowModels((v) => !v);
                void refreshOnnxStatus(true);
              }}
            >
              <Cpu size={11} /> {showModels ? '收起 ONNX 模型管理' : 'ONNX 模型管理'}
            </button>
          </div>
        </div>
      </div>

      {busy && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', display: 'flex', justifyContent: 'space-between' }}>
            <span>{progressStage}</span>
            <span style={{ fontFamily: 'var(--font-mono)' }}>{progressPct}%</span>
          </div>
          <div style={{ height: 6, borderRadius: 4, background: 'var(--bg-input)', overflow: 'hidden' }}>
            <div style={{ width: `${progressPct}%`, height: '100%', background: 'var(--accent)', transition: 'width 0.15s' }} />
          </div>
        </div>
      )}

      {err && (
        <div style={{ padding: '8px 10px', borderRadius: 6, background: 'var(--danger-soft)', color: 'var(--danger)', fontSize: 12 }}>
          {err}
        </div>
      )}

      {/* Optional ONNX Model Manager */}
      {showModels && (
        <div
          style={{
            padding: 10,
            borderRadius: 8,
            border: '1px solid var(--border-subtle)',
            background: 'var(--bg-input)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12, fontWeight: 600 }}>
              开源 ONNX 神经模型按需管理（MIT / Apache-2.0 · 不占安装包体积）
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button type="button" className="btn btn-sm btn-ghost-border" onClick={() => void refreshOnnxStatus(true)}>
                <RefreshCw size={11} /> 刷新状态
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost-border"
                disabled={!onnxStatus?.available}
                onClick={() => importInputRef.current?.click()}
              >
                <Upload size={11} /> 导入本地 .onnx
              </button>
              <input
                ref={importInputRef}
                type="file"
                accept=".onnx"
                style={{ display: 'none' }}
                onChange={async (e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (!f) return;
                  try {
                    await audioToolsApi.importOnnxFile(f, 'vocal');
                    showToast(`已导入本地模型 ${f.name}`, 'success');
                    await refreshOnnxStatus(false);
                  } catch (ex) {
                    showToast(String(ex), 'danger');
                  }
                }}
              />
            </div>
          </div>

          {onnxStatus?.installProgress && onnxStatus.installProgress.state === 'downloading' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11.5 }}>
              <span>下载 {onnxStatus.installProgress.modelId}: {onnxStatus.installProgress.percent}% ({onnxStatus.installProgress.message})</span>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                onClick={() => void audioToolsApi.cancelInstall().then(() => refreshOnnxStatus(false))}
              >
                取消下载
              </button>
            </div>
          )}
          {onnxStatus?.installProgress && onnxStatus.installProgress.state === 'error' && (
            <div style={{ fontSize: 11.5, color: 'var(--danger)', background: 'var(--danger-soft)', padding: '6px 8px', borderRadius: 6 }}>
              模型 {onnxStatus.installProgress.modelId} 安装失败：{onnxStatus.installProgress.message}
            </div>
          )}

          {onnxStatus?.models?.length ? (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 8 }}>
              {onnxStatus.models.map((m) => (
                <div
                  key={m.id}
                  style={{
                    padding: 8,
                    borderRadius: 6,
                    border: '1px solid var(--border-subtle)',
                    background: 'var(--bg-panel)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                    fontSize: 11.5,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                    <strong style={{ fontSize: 12 }}>{m.name}</strong>
                    <span className={`badge ${m.installed ? 'badge-info' : ''}`}>
                      {m.installed ? `已装 (${((m.sizeBytes || 0) / (1024 * 1024)).toFixed(1)} MB)` : `~${m.approxSizeMb} MB`}
                    </span>
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{m.description}</div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 2 }}>
                    <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>{m.license}</span>
                    {m.installed ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost-border"
                        onClick={async () => {
                          try {
                            await audioToolsApi.deleteModel(m.id);
                            showToast(`已移除模型 ${m.name}`, 'info');
                            await refreshOnnxStatus(false);
                          } catch (ex) {
                            showToast(String(ex), 'danger');
                          }
                        }}
                      >
                        <Trash2 size={11} /> 卸载
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={!onnxStatus.available || onnxStatus.installProgress?.state === 'downloading'}
                        onClick={async () => {
                          try {
                            await audioToolsApi.installPreset(m.id);
                            showToast(`开始下载 ${m.name}…`, 'info');
                            await refreshOnnxStatus(false);
                          } catch (ex) {
                            showToast(String(ex), 'danger');
                          }
                        }}
                      >
                        <Download size={11} /> 下载安装
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              {onnxStatus?.runtimeHint || '未连接到支持 ONNX 的桌面端/服务端，可继续免费离线使用端侧 DSP 引擎。'}
            </div>
          )}

          {onnxStatus?.available && (
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                type="url"
                value={customUrl}
                onChange={(e) => setCustomUrl(e.target.value)}
                placeholder="或输入公开 HTTPS .onnx 模型链接直接安装…"
                style={{ flex: 1, height: 28, fontSize: 11.5 }}
              />
              <button
                type="button"
                className="btn btn-sm btn-ghost-border"
                disabled={!customUrl.trim()}
                onClick={async () => {
                  try {
                    await audioToolsApi.installFromUrl(customUrl.trim());
                    setCustomUrl('');
                    showToast('已开始下载自定义 ONNX 模型', 'info');
                    await refreshOnnxStatus(false);
                  } catch (ex) {
                    showToast(String(ex), 'danger');
                  }
                }}
              >
                从 URL 下载
              </button>
            </div>
          )}
        </div>
      )}

      {/* Separated Stems Mixer & Actions */}
      {stems.length > 0 && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            padding: 10,
            borderRadius: 8,
            border: '1px solid var(--border-subtle)',
            background: 'var(--bg-panel-alt)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-sm btn-primary" onClick={togglePlayStems}>
              {playing ? <Square size={11} /> : <Play size={11} />} {playing ? '停止混听' : '同步混音试听'}
            </button>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5, color: 'var(--text-muted)' }}>
              {formatTimeMMSS(playTime)} / {formatTimeMMSS(stems[0].left.length / Math.max(1, stems[0].sampleRate))}
            </span>
            <button
              type="button"
              className="btn btn-sm btn-ghost-border"
              style={{ marginLeft: 'auto' }}
              onClick={() => void exportAllZip()}
            >
              <FolderArchive size={12} /> 打包下载全轨 ZIP
            </button>
          </div>

          {stems.map((s) => (
            <div
              key={s.id}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap',
                padding: '7px 9px',
                borderRadius: 6,
                background: 'var(--bg-panel)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <span style={{ minWidth: 168, fontWeight: 600, fontSize: 12 }}>{s.label}</span>
              <button
                type="button"
                className={`btn btn-sm ${s.solo ? 'btn-aux-active' : 'btn-ghost-border'}`}
                onClick={() => updateStem(s.id, { solo: !s.solo })}
                title="独奏此轨"
              >
                S
              </button>
              <button
                type="button"
                className={`btn btn-sm ${s.mute ? 'btn-danger' : 'btn-ghost-border'}`}
                onClick={() => updateStem(s.id, { mute: !s.mute })}
                title="静音此轨"
              >
                M
              </button>
              <input
                type="range"
                min={0}
                max={1.5}
                step={0.05}
                value={s.volume}
                onChange={(e) => updateStem(s.id, { volume: parseFloat(e.target.value) })}
                style={{ width: 96 }}
                title="分轨试听音量"
              />
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, minWidth: 36 }}>
                {Math.round(s.volume * 100)}%
              </span>
              <div style={{ display: 'flex', gap: 6, marginLeft: 'auto' }}>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost-border"
                  onClick={() => void downloadStemWav(s, audio?.name || 'stem')}
                >
                  <Download size={11} /> WAV
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => {
                    stopPlayback();
                    const modeHint = s.id.includes('vocal') || s.id.includes('harmony') ? 'vocal' : 'piano';
                    onSendToTranscribe(stemToLoadedAudio(s), modeHint);
                  }}
                  title="将此音轨直接送去「音频转 .tymp 音符组」扒谱"
                >
                  送去转音符 <ArrowRight size={11} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
