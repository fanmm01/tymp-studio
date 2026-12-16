import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Download, ExternalLink, Mic2, RefreshCw, Trash2, Upload, Volume2, X } from 'lucide-react';
import { engineController, isWailsDesktop, svsApi } from '../api/client';
import { audioEngine } from '../audio/AudioEngine';
import type { SvsStatus } from '../api/types';
import { useStudioStore } from '../store/studioStore';

function formatBytes(n: number): string {
  if (!n || n <= 0) return '0 B';
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export const VocalSynthModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const ast = useStudioStore((s) => s.ast);
  const meta = useStudioStore((s) => s.meta);
  const updateVoiceVocalConfig = useStudioStore((s) => s.updateVoiceVocalConfig);
  const showToast = useStudioStore((s) => s.showToast);

  const [status, setStatus] = useState<SvsStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState('');
  const [err, setErr] = useState('');
  const zipInputRef = useRef<HTMLInputElement>(null);

  const refresh = async (force = false) => {
    setLoading(true);
    setErr('');
    try {
      const st = await svsApi.status(force);
      setStatus(st);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh(false);
  }, []);

  // Poll install progress while downloading/extracting
  useEffect(() => {
    const st = status?.installProgress?.state;
    if (st !== 'downloading' && st !== 'extracting') return;
    const t = window.setInterval(() => {
      void svsApi.status(false).then(setStatus).catch(() => {});
    }, 1200);
    return () => window.clearInterval(t);
  }, [status?.installProgress?.state]);

  const vocalVoices = (ast?.voices ?? []).filter((v) => !v.isEmpty && (v.isMelody || v.isHarmony || v.lyricLines.length > 0));
  const installedVbs = (status?.voicebanks ?? []).filter((vb) => vb.installed && vb.ready);
  const isOfflineMode = !isWailsDesktop() && engineController.getMode() === 'offline';

  const handleInstallPreset = async (id: string, name: string) => {
    setBusyId(id);
    setErr('');
    try {
      await svsApi.installPreset(id);
      showToast(`已开始后台下载 ${name}（按需下载，不内置安装包）`, 'info');
      await refresh(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId('');
    }
  };

  const handleImportZip = async (file: File) => {
    setBusyId('import');
    setErr('');
    try {
      const res = await svsApi.importZip(file);
      audioEngine.clearSvsCache();
      showToast(`已导入声库: ${res.voicebank.name}`, 'success');
      await refresh(true);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId('');
    }
  };

  const handleDeleteVb = async (id: string, name: string) => {
    if (!confirm(`确定删除已下载的声库「${name}」？`)) return;
    setBusyId(id);
    setErr('');
    try {
      await svsApi.deleteVoicebank(id);
      audioEngine.clearSvsCache();
      showToast(`已删除声库 ${name}`, 'info');
      await refresh(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId('');
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal-card"
        style={{ width: 'min(640px, 96vw)', maxHeight: '88vh', display: 'flex', flexDirection: 'column' }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <Mic2 size={15} color="var(--accent)" /> 开源歌声合成试听 (DiffSinger ONNX + 离线共振峰)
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
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Volume2 size={14} color="var(--accent)" />
                引擎状态：
                {loading ? (
                  <span className="badge badge-info">探测中…</span>
                ) : status?.available ? (
                  <span className="badge badge-success">DiffSinger ONNX 就绪</span>
                ) : (
                  <span className="badge badge-warn">仅离线共振峰就绪</span>
                )}
              </span>
              <div style={{ display: 'flex', gap: 5 }}>
                <button className="btn btn-sm btn-ghost-border" onClick={() => void refresh(true)}>
                  <RefreshCw size={12} /> 刷新探测
                </button>
                <button
                  className="btn btn-sm btn-ghost-border"
                  disabled={busyId === 'import' || isOfflineMode}
                  onClick={() => zipInputRef.current?.click()}
                  title={isOfflineMode ? '纯离线模式不可上传声库，请先连接桌面/远程服务端' : '导入任意 OpenUtau DiffSinger .zip 声库'}
                >
                  <Upload size={12} /> 导入本地 .zip
                </button>
                <input
                  ref={zipInputRef}
                  type="file"
                  accept=".zip"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleImportZip(f);
                    e.target.value = '';
                  }}
                />
              </div>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
              <strong>零下载离线人声（Formant）</strong>已内置，随时可在任意设备离线试唱元音；
              安装 <code>onnxruntime</code> + 下载开源 DiffSinger 声库后可切换神经真声试唱（支持行内 <code>字[读音]</code> 注音）。
            </div>
            {status?.runtimeHint && (
              <div style={{ fontSize: 11, color: 'var(--warn)' }}>{status.runtimeHint}</div>
            )}
            {status && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11, color: 'var(--text-muted)' }}>
                <span>
                  乐句缓存：{status.cacheCount} 条（{formatBytes(status.cacheBytes)} / {formatBytes(status.maxCacheBytes)}）
                </span>
                {status.cacheCount > 0 && !isOfflineMode && (
                  <button
                    className="btn btn-sm btn-ghost-border"
                    style={{ height: 22, fontSize: 10.5 }}
                    onClick={async () => {
                      setErr('');
                      try {
                        await svsApi.clearCache();
                        audioEngine.clearSvsCache();
                        showToast('已清空歌声乐句 WAV 缓存', 'info');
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
            )}
          </div>

          {err && (
            <div style={{ padding: '7px 10px', borderRadius: 6, background: 'rgba(239,68,68,0.12)', border: '1px solid var(--danger)', color: 'var(--danger)', fontSize: 12 }}>
              {err}
            </div>
          )}

          {/* Install Progress */}
          {status?.installProgress && status.installProgress.state !== 'idle' && (
            <div style={{ padding: '8px 10px', borderRadius: 8, background: 'var(--accent-soft)', border: '1px solid var(--accent)', fontSize: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 600 }}>
                <span>声库安装 ({status.installProgress.voicebankId})：{status.installProgress.state}</span>
                <span>{status.installProgress.percent}%</span>
              </div>
              {status.installProgress.message && (
                <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 3 }}>{status.installProgress.message}</div>
              )}
            </div>
          )}

          {/* Per-Voice Vocal Assignment */}
          {vocalVoices.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ fontSize: 12, fontWeight: 700 }}>当前乐谱人声轨合成设置</div>
              {vocalVoices.map((v) => {
                const key = String(v.index);
                const eng = meta.vocalEngineByVoice?.[key] ?? 'instrument';
                const singer = meta.vocalSingerByVoice?.[key] ?? (installedVbs[0]?.id ?? status?.voicebanks?.[0]?.id ?? '');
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
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      <select
                        value={eng}
                        style={{ height: 26, fontSize: 11.5 }}
                        onChange={(e) =>
                          updateVoiceVocalConfig(
                            v.index,
                            e.target.value as 'instrument' | 'diffsinger' | 'formant',
                            singer
                          )
                        }
                      >
                        <option value="instrument">GM 乐器试听</option>
                        <option value="formant">离线人声 (Formant · 零下载)</option>
                        <option value="diffsinger">DiffSinger 神经人声</option>
                      </select>
                      {eng === 'diffsinger' && (
                        <select
                          value={singer}
                          style={{ height: 26, fontSize: 11.5 }}
                          onChange={(e) => updateVoiceVocalConfig(v.index, 'diffsinger', e.target.value)}
                        >
                          {(status?.voicebanks ?? []).map((vb) => (
                            <option key={vb.id} value={vb.id}>
                              {vb.name}{vb.installed && vb.ready ? ' ✓' : ' (未下载)'}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Voicebank Catalog (CHiAKi + Qixuan + Custom Imports) */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: 12, fontWeight: 700 }}>
              开源 / 免费预置与本地声库（Apache-2.0 项目 · 按需下载，发布试唱请保留署名）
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
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 13 }}>{vb.name}</strong>
                    {vb.languages.map((l) => (
                      <span key={l} className="badge badge-info" style={{ fontSize: 10 }}>{l}</span>
                    ))}
                    {vb.installed && vb.ready && (
                      <span className="badge badge-success" style={{ fontSize: 10, display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                        <CheckCircle2 size={10} /> 已安装 ({formatBytes(vb.sizeBytes || 0)})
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
                        disabled={busyId === vb.id || isOfflineMode}
                        onClick={() => void handleInstallPreset(vb.id, vb.name)}
                      >
                        <Download size={12} /> 下载 (~{vb.approxSizeMb || 250} MB)
                      </button>
                    )}
                    {vb.installed && (
                      <button
                        className="btn btn-sm btn-ghost-border"
                        style={{ color: 'var(--danger)' }}
                        disabled={busyId === vb.id || isOfflineMode}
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
            Tymp Studio · Apache License 2.0
          </span>
          <button className="btn btn-primary" onClick={onClose}>完成</button>
        </div>
      </div>
    </div>
  );
};
