import React, { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Cpu,
  Download,
  ExternalLink,
  HardDrive,
  Link2,
  Mic2,
  Play,
  RefreshCw,
  Square,
  Trash2,
  Upload,
  Volume2,
  X,
} from 'lucide-react';
import { svsApi } from '../api/client';
import { audioEngine } from '../audio/AudioEngine';
import type { SvsExpressionParams, SvsInstallProgress, SvsLanguage, SvsStatus } from '../api/types';
import { SVS_LANGUAGE_OPTIONS } from '../svs/multiLangPhonemizer';
import { useStudioStore } from '../store/studioStore';

function formatBytes(n: number): string {
  if (!n || n <= 0) return '0 B';
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function scopeLabel(scope?: SvsStatus['deploymentScope']): string {
  if (scope === 'android-native') return '本机端侧 · Android 原生 ONNX';
  if (scope === 'desktop-local') return '本机端侧 · 桌面端本地 ONNX';
  return '浏览器本地 · OPFS + Web ONNX';
}

export const VocalSynthModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const ast = useStudioStore((s) => s.ast);
  const meta = useStudioStore((s) => s.meta);
  const caretLine = useStudioStore((s) => s.caret.line);
  const updateVoiceVocalConfig = useStudioStore((s) => s.updateVoiceVocalConfig);
  const updateVocalExpression = useStudioStore((s) => s.updateVocalExpression);
  const showToast = useStudioStore((s) => s.showToast);
  const activeWorkIdx =
    ast?.voices?.find((v) => v.line === caretLine)?.workIdx ??
    ast?.groups?.find((g) => caretLine >= g.headLine && caretLine <= g.tailLine)?.work ??
    ast?.works?.[0]?.index ??
    0;

  const [status, setStatus] = useState<SvsStatus | null>(null);
  const [liveProgress, setLiveProgress] = useState<SvsInstallProgress | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState('');
  const [err, setErr] = useState('');
  const [showUrlForm, setShowUrlForm] = useState(false);
  const [customUrl, setCustomUrl] = useState('');
  const [customName, setCustomName] = useState('');
  const [preRenderProg, setPreRenderProg] = useState<{ done: number; total: number } | null>(null);
  const preRenderAbortRef = useRef<AbortController | null>(null);
  const zipInputRef = useRef<HTMLInputElement>(null);

  const refresh = async (force = false) => {
    setLoading(true);
    setErr('');
    try {
      const st = await svsApi.status(force);
      setStatus(st);
      if (st.installProgress) setLiveProgress(st.installProgress);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh(false);
    const unsub = svsApi.onInstallProgress((prog) => {
      setLiveProgress(prog);
      if (prog.state === 'done' || prog.state === 'error' || prog.state === 'idle') {
        void svsApi.status(false).then(setStatus).catch(() => {});
        if (prog.state === 'done') {
          audioEngine.clearSvsCache();
          showToast(prog.message || '声库已部署至本机', 'success');
        }
      }
    });
    return () => {
      unsub();
      preRenderAbortRef.current?.abort();
    };
  }, []);

  const effectiveProg = liveProgress ?? status?.installProgress ?? null;
  const isInstalling = effectiveProg?.state === 'downloading' || effectiveProg?.state === 'extracting';

  // Poll install progress for Desktop local Go backend (Android & Web push live events directly)
  useEffect(() => {
    if (!isInstalling || status?.deploymentScope !== 'desktop-local') return;
    const t = window.setInterval(() => {
      void svsApi.status(false).then((st) => {
        setStatus(st);
        if (st.installProgress) setLiveProgress(st.installProgress);
      }).catch(() => {});
    }, 1000);
    return () => window.clearInterval(t);
  }, [isInstalling, status?.deploymentScope]);

  const vocalVoices = (ast?.voices ?? []).filter((v) => !v.isEmpty && (v.isMelody || v.isHarmony || v.lyricLines.length > 0));
  const installedVbs = (status?.voicebanks ?? []).filter((vb) => vb.installed && vb.ready);
  const hasAnyDiffSingerVoice = vocalVoices.some((v) => meta.vocalEngineByVoice?.[String(v.index)] === 'diffsinger');

  const handleInstallPreset = async (id: string, name: string) => {
    setBusyId(id);
    setErr('');
    try {
      await svsApi.installPreset(id);
      showToast(`已开始向本机下载 ${name}（完成后全离线可用）`, 'info');
      await refresh(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId('');
    }
  };

  const handleInstallFromUrl = async () => {
    const u = customUrl.trim();
    if (!u) {
      setErr('请输入声库 .zip 下载链接');
      return;
    }
    setBusyId('url');
    setErr('');
    try {
      await svsApi.installFromUrl(u, customName.trim());
      showToast('已开始从自定义链接下载声库至本机', 'info');
      setShowUrlForm(false);
      setCustomUrl('');
      setCustomName('');
      await refresh(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId('');
    }
  };

  const handleCancelInstall = async () => {
    try {
      await svsApi.cancelInstall();
      showToast('已取消声库下载', 'info');
      await refresh(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const handlePickImportClick = async () => {
    if (svsApi.canPickNativeZip()) {
      setBusyId('import');
      setErr('');
      try {
        const res = await svsApi.pickAndImportNativeZip();
        if (!res.cancelled && res.voicebank) {
          audioEngine.clearSvsCache();
          showToast(`已将声库导入本机: ${res.voicebank.name}`, 'success');
          await refresh(true);
        }
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      } finally {
        setBusyId('');
      }
      return;
    }
    zipInputRef.current?.click();
  };

  const handleImportZipFile = async (file: File) => {
    setBusyId('import');
    setErr('');
    try {
      const res = await svsApi.importZip(file);
      audioEngine.clearSvsCache();
      showToast(`已将声库导入本机: ${res.voicebank.name}`, 'success');
      await refresh(true);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId('');
    }
  };

  const handleDeleteVb = async (id: string, name: string) => {
    if (!confirm(`确定删除本机已安装的声库「${name}」？`)) return;
    setBusyId(id);
    setErr('');
    try {
      await svsApi.deleteVoicebank(id);
      audioEngine.clearSvsCache();
      showToast(`已从本机移除声库 ${name}`, 'info');
      await refresh(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId('');
    }
  };

  const handlePreRender = async () => {
    if (!ast) return;
    if (preRenderProg) {
      preRenderAbortRef.current?.abort();
      setPreRenderProg(null);
      return;
    }
    const ctrl = new AbortController();
    preRenderAbortRef.current = ctrl;
    setErr('');
    setPreRenderProg({ done: 0, total: 1 });
    try {
      const res = await audioEngine.preRenderDiffSingerPhrases(
        ast,
        activeWorkIdx,
        (done, total) => setPreRenderProg({ done, total }),
        ctrl.signal
      );
      if (!ctrl.signal.aborted) {
        showToast(
          res.total > 0
            ? `已完成 ${res.rendered}/${res.total} 句人声本地预渲染，现在点击播放即可丝滑试唱`
            : '当前乐谱尚未将任何声部设为 DiffSinger 神经人声',
          res.total > 0 ? 'success' : 'info'
        );
        await refresh(false);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setPreRenderProg(null);
      preRenderAbortRef.current = null;
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal-card"
        style={{ width: 'min(660px, 96vw)', maxHeight: '88vh', display: 'flex', flexDirection: 'column' }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <Mic2 size={15} color="var(--accent)" /> 端侧开源歌声合成 (DiffSinger ONNX + 离线共振峰)
          </span>
          <button className="btn btn-icon btn-sm" onClick={onClose}><X size={15} /></button>
        </div>

        <div className="modal-body" style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 12 }}>
          {/* Runtime Status Banner */}
          <div
            style={{
              padding: '9px 12px',
              borderRadius: 8,
              background: 'var(--bg-panel-alt)',
              border: '1px solid var(--border-subtle)',
              fontSize: 12,
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <Volume2 size={14} color="var(--accent)" />
                引擎状态：
                {loading ? (
                  <span className="badge badge-info">探测中…</span>
                ) : status?.available ? (
                  <span className="badge badge-success">DiffSinger ONNX 本机就绪</span>
                ) : (
                  <span className="badge badge-warn">仅离线共振峰就绪</span>
                )}
                <span className="badge badge-info" style={{ fontSize: 10 }}>
                  {scopeLabel(status?.deploymentScope ?? svsApi.deploymentScope())}
                </span>
              </span>
              <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                <button className="btn btn-sm btn-ghost-border" onClick={() => void refresh(true)}>
                  <RefreshCw size={12} /> 刷新
                </button>
                <button
                  className="btn btn-sm btn-ghost-border"
                  disabled={busyId === 'import' || isInstalling}
                  onClick={() => void handlePickImportClick()}
                  title="从本机导入任意 OpenUtau DiffSinger .zip 声库（离线可用、不上传服务器）"
                >
                  <Upload size={12} /> 导入本地 .zip
                </button>
                <button
                  className="btn btn-sm btn-ghost-border"
                  disabled={busyId === 'url' || isInstalling}
                  onClick={() => setShowUrlForm((v) => !v)}
                  title="粘贴任意 HTTPS 声库 .zip 链接直接下载至本机"
                >
                  <Link2 size={12} /> 链接下载
                </button>
                <input
                  ref={zipInputRef}
                  type="file"
                  accept=".zip,application/zip"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleImportZipFile(f);
                    e.target.value = '';
                  }}
                />
              </div>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
              <strong>全部声库均保存在当前设备本地</strong>，不依赖远端服务器权限、部署后<strong>飞行模式亦可离线试唱</strong>（支持行内 <code>字[读音]</code> 注音与零下载 Formant 共振峰回退）。
            </div>
            {status?.runtimeHint && (
              <div style={{ fontSize: 11, color: 'var(--warn)' }}>{status.runtimeHint}</div>
            )}
            {status && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11, color: 'var(--text-muted)', flexWrap: 'wrap', gap: 6 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span>
                    本机乐句缓存：{status.cacheCount} 条（{formatBytes(status.cacheBytes)} / {formatBytes(status.maxCacheBytes)}）
                  </span>
                  {typeof status.freeStorageBytes === 'number' && status.freeStorageBytes >= 0 && (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                      <HardDrive size={11} /> 可用空间：{formatBytes(status.freeStorageBytes)}
                    </span>
                  )}
                </span>
                <div style={{ display: 'flex', gap: 5 }}>
                  {status.workerLoaded && (
                    <button
                      className="btn btn-sm btn-ghost-border"
                      style={{ height: 22, fontSize: 10.5 }}
                      onClick={async () => {
                        try {
                          await svsApi.unloadEngine();
                          showToast('已卸载驻留的 ONNX 声库模型释放内存', 'info');
                          await refresh(false);
                        } catch (e) {
                          setErr(e instanceof Error ? e.message : String(e));
                        }
                      }}
                    >
                      <Cpu size={11} /> 释放内存
                    </button>
                  )}
                  {status.cacheCount > 0 && (
                    <button
                      className="btn btn-sm btn-ghost-border"
                      style={{ height: 22, fontSize: 10.5 }}
                      onClick={async () => {
                        setErr('');
                        try {
                          await svsApi.clearCache();
                          audioEngine.clearSvsCache();
                          showToast('已清空本机歌声乐句 WAV 缓存', 'info');
                          await refresh(false);
                        } catch (e) {
                          setErr(e instanceof Error ? e.message : String(e));
                        }
                      }}
                    >
                      清空缓存
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Custom URL Download Form */}
          {showUrlForm && (
            <div
              style={{
                padding: '9px 12px',
                borderRadius: 8,
                background: 'var(--bg-input)',
                border: '1px solid var(--border-subtle)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                fontSize: 12,
              }}
            >
              <div style={{ fontWeight: 600 }}>通过自定义 HTTPS 链接下载 OpenUtau DiffSinger 声库 (.zip)</div>
              <input
                type="url"
                value={customUrl}
                onChange={(e) => setCustomUrl(e.target.value)}
                placeholder="https://example.com/MySinger_DiffSinger.zip"
                style={{ width: '100%', padding: '5px 8px', fontSize: 12 }}
              />
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <input
                  type="text"
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                  placeholder="可选：自定义声库名称（默认读取 character.txt）"
                  style={{ flex: 1, padding: '5px 8px', fontSize: 12 }}
                />
                <button
                  className="btn btn-sm btn-primary"
                  disabled={busyId === 'url' || isInstalling}
                  onClick={() => void handleInstallFromUrl()}
                >
                  <Download size={12} /> 开始下载
                </button>
              </div>
            </div>
          )}

          {err && (
            <div style={{ padding: '7px 10px', borderRadius: 6, background: 'rgba(239,68,68,0.12)', border: '1px solid var(--danger)', color: 'var(--danger)', fontSize: 12 }}>
              {err}
            </div>
          )}

          {/* Install Progress */}
          {effectiveProg && effectiveProg.state !== 'idle' && (
            <div
              style={{
                padding: '8px 10px',
                borderRadius: 8,
                background: effectiveProg.state === 'error' ? 'rgba(239,68,68,0.10)' : 'var(--accent-soft)',
                border: `1px solid ${effectiveProg.state === 'error' ? 'var(--danger)' : 'var(--accent)'}`,
                fontSize: 12,
                display: 'flex',
                flexDirection: 'column',
                gap: 5,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontWeight: 600, gap: 8 }}>
                <span>声库部署 ({effectiveProg.voicebankId})：{effectiveProg.state}</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span>{effectiveProg.percent}%</span>
                  {isInstalling && (
                    <button className="btn btn-sm btn-ghost-border" style={{ height: 22, fontSize: 11 }} onClick={() => void handleCancelInstall()}>
                      取消
                    </button>
                  )}
                </div>
              </div>
              {isInstalling && (
                <div style={{ height: 5, borderRadius: 3, background: 'rgba(255,255,255,0.12)', overflow: 'hidden' }}>
                  <div
                    style={{
                      width: `${Math.max(2, Math.min(100, effectiveProg.percent))}%`,
                      height: '100%',
                      background: 'var(--accent)',
                      transition: 'width 0.2s ease',
                    }}
                  />
                </div>
              )}
              {effectiveProg.message && (
                <div style={{ fontSize: 11, color: effectiveProg.state === 'error' ? 'var(--danger)' : 'var(--text-secondary)' }}>
                  {effectiveProg.message}
                </div>
              )}
            </div>
          )}

          {/* Per-Voice Vocal Assignment */}
          {vocalVoices.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ fontSize: 12, fontWeight: 700 }}>当前乐谱人声轨合成设置</span>
                {hasAnyDiffSingerVoice && installedVbs.length > 0 && (
                  <button
                    className="btn btn-sm btn-ghost-border"
                    onClick={() => void handlePreRender()}
                    title="提前将当前乐谱全部人声乐句离线合成并缓存至本机，首次播放即零等待"
                  >
                    {preRenderProg ? (
                      <>
                        <Square size={11} /> 停止预渲染 ({preRenderProg.done}/{preRenderProg.total})
                      </>
                    ) : (
                      <>
                        <Play size={11} /> 预渲染当前乐谱人声
                      </>
                    )}
                  </button>
                )}
              </div>
              {vocalVoices.map((v) => {
                const key = String(v.index);
                const eng = meta.vocalEngineByVoice?.[key] ?? 'instrument';
                const singer = meta.vocalSingerByVoice?.[key] ?? (installedVbs[0]?.id ?? status?.voicebanks?.[0]?.id ?? '');
                const vLang: SvsLanguage = meta.vocalLangByVoice?.[key] ?? 'auto';
                const vLabel = v.isMelody ? '主唱 Melody' : v.isHarmony ? `和声 ${v.id}` : v.nameZh || v.id;
                return (
                  <div
                    key={v.index}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '6px 10px',
                      borderRadius: 6,
                      background: 'var(--bg-input)',
                      border: '1px solid var(--border-subtle)',
                      flexWrap: 'wrap',
                    }}
                  >
                    <span style={{ fontSize: 12, fontWeight: 600 }}>{vLabel} (L{v.line})</span>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                      <select
                        value={eng}
                        style={{ height: 26, fontSize: 11.5 }}
                        onChange={(e) =>
                          updateVoiceVocalConfig(
                            v.index,
                            e.target.value as 'instrument' | 'diffsinger' | 'formant',
                            singer,
                            vLang
                          )
                        }
                      >
                        <option value="instrument">GM 乐器试听</option>
                        <option value="formant">离线人声 (Formant · 零下载)</option>
                        <option value="diffsinger">DiffSinger 神经人声（本机离线）</option>
                      </select>
                      {eng !== 'instrument' && (
                        <select
                          value={vLang}
                          style={{ height: 26, fontSize: 11.5 }}
                          title="切换该声部演唱语种（支持中文普通话/粤语/日语/英语/韩语/自动识别）"
                          onChange={(e) =>
                            updateVoiceVocalConfig(v.index, eng, singer, e.target.value as SvsLanguage)
                          }
                        >
                          {SVS_LANGUAGE_OPTIONS.map((opt) => (
                            <option key={opt.code} value={opt.code}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      )}
                      {eng === 'diffsinger' && (
                        <select
                          value={singer}
                          style={{ height: 26, fontSize: 11.5 }}
                          onChange={(e) => updateVoiceVocalConfig(v.index, 'diffsinger', e.target.value, vLang)}
                        >
                          {(status?.voicebanks ?? []).map((vb) => (
                            <option key={vb.id} value={vb.id}>
                              {vb.name}{vb.installed && vb.ready ? ' ✓ 本机就绪' : ' (未下载)'}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                  </div>
                );
              })}

              {/* Global Expressiveness Controls (Breathiness, Tension, Gender, Velocity, Vibrato, AP Breath) */}
              {(() => {
                const ex: SvsExpressionParams = meta.vocalExpression ?? {};
                const setEx = (patch: Partial<SvsExpressionParams>) => updateVocalExpression(patch);
                return (
                  <div
                    style={{
                      padding: '8px 10px',
                      borderRadius: 7,
                      background: 'var(--bg-panel-alt)',
                      border: '1px solid var(--border-subtle)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11.5 }}>
                      <strong>歌声表现力微调（实时生效于 DiffSinger / 共振峰与离线混音）</strong>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11 }}>
                          <input
                            type="checkbox"
                            checked={ex.autoBreath !== false}
                            onChange={(e) => setEx({ autoBreath: e.target.checked })}
                          />
                          乐句自动换气 (AP)
                        </label>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost-border"
                          onClick={() =>
                            setEx({ breathiness: 0, tension: 0, gender: 0, velocity: 1, vibratoDepth: 1, autoBreath: true })
                          }
                        >
                          重置
                        </button>
                      </div>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: 8, fontSize: 11 }}>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                        <span>气声 Breathiness ({Math.round((ex.breathiness ?? 0) * 100)}%)</span>
                        <input type="range" min={-1} max={1} step={0.05} value={ex.breathiness ?? 0} onChange={(e) => setEx({ breathiness: parseFloat(e.target.value) })} />
                      </label>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                        <span>张力 Tension ({Math.round((ex.tension ?? 0) * 100)}%)</span>
                        <input type="range" min={-1} max={1} step={0.05} value={ex.tension ?? 0} onChange={(e) => setEx({ tension: parseFloat(e.target.value) })} />
                      </label>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                        <span>性别音色 Gender ({Math.round((ex.gender ?? 0) * 100)}%)</span>
                        <input type="range" min={-1} max={1} step={0.05} value={ex.gender ?? 0} onChange={(e) => setEx({ gender: parseFloat(e.target.value) })} />
                      </label>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                        <span>咬字速度 Velocity ({(ex.velocity ?? 1).toFixed(2)}×)</span>
                        <input type="range" min={0.5} max={1.5} step={0.05} value={ex.velocity ?? 1} onChange={(e) => setEx({ velocity: parseFloat(e.target.value) })} />
                      </label>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                        <span>颤音幅度 Vibrato ({Math.round((ex.vibratoDepth ?? 1) * 100)}%)</span>
                        <input type="range" min={0} max={2} step={0.1} value={ex.vibratoDepth ?? 1} onChange={(e) => setEx({ vibratoDepth: parseFloat(e.target.value) })} />
                      </label>
                    </div>
                  </div>
                );
              })()}
            </div>
          )}

          {/* Voicebank Catalog (CHiAKi + Qixuan + Custom Imports) */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: 12, fontWeight: 700 }}>
              本机端侧开源声库（按需部署至当前设备 · 离线可用 · 发布试唱请保留署名）
            </div>
            {(status?.voicebanks ?? []).map((vb) => (
              <div
                key={vb.id}
                style={{
                  padding: '9px 12px',
                  borderRadius: 8,
                  background: 'var(--bg-panel-alt)',
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 5,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 13 }}>{vb.name}</strong>
                    {vb.languages.map((l) => (
                      <span key={l} className="badge badge-info" style={{ fontSize: 10 }}>{l}</span>
                    ))}
                    {vb.installed && vb.ready && (
                      <span className="badge badge-success" style={{ fontSize: 10, display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                        <CheckCircle2 size={10} /> 已装于本机 ({formatBytes(vb.sizeBytes || 0)})
                      </span>
                    )}
                    {vb.installed && !vb.ready && (
                      <span className="badge badge-warn" style={{ fontSize: 10 }}>{vb.missingReason || '模型不完整'}</span>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 5, flexShrink: 0 }}>
                    {vb.homepage && (
                      <a
                        href={vb.homepage}
                        target="_blank"
                        rel="noreferrer"
                        className="btn btn-sm btn-ghost-border"
                        title="查看上游仓库与完整声库许可条款"
                      >
                        <ExternalLink size={12} /> 仓库
                      </a>
                    )}
                    {!vb.installed && vb.preset && (
                      <button
                        className="btn btn-sm btn-primary"
                        disabled={busyId === vb.id || isInstalling}
                        onClick={() => void handleInstallPreset(vb.id, vb.name)}
                      >
                        <Download size={12} /> 下载至本机 (~{vb.approxSizeMb || 250} MB)
                      </button>
                    )}
                    {vb.installed && (
                      <button
                        className="btn btn-sm btn-ghost-border"
                        style={{ color: 'var(--danger)' }}
                        disabled={busyId === vb.id || isInstalling}
                        onClick={() => void handleDeleteVb(vb.id, vb.name)}
                      >
                        <Trash2 size={12} /> 删除
                      </button>
                    )}
                  </div>
                </div>
                {vb.description && (
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{vb.description}</div>
                )}
                <div style={{ fontSize: 10.5, color: 'var(--text-muted)', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 4 }}>
                  <span>许可：{vb.license}</span>
                  <span>署名：<code>{vb.attribution}</code></span>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="modal-footer">
          <span style={{ fontSize: 11, color: 'var(--text-muted)', marginRight: 'auto' }}>
            Tymp Studio · Apache License 2.0 · 端侧本地部署
          </span>
          <button className="btn btn-primary" onClick={onClose}>完成</button>
        </div>
      </div>
    </div>
  );
};
