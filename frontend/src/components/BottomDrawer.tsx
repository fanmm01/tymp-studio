import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Download,
  FileText,
  Music,
  RefreshCw,
  Sliders,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import { useStudioStore } from '../store/studioStore';

export interface BottomDrawerProps {
  height?: number;
  resizing?: boolean;
  onResizeStart?: (e: React.PointerEvent<HTMLDivElement>) => void;
  onResizeReset?: () => void;
}

export const BottomDrawer: React.FC<BottomDrawerProps> = ({
  height,
  resizing = false,
  onResizeStart,
  onResizeReset,
}) => {
  const bottomTab = useStudioStore((s) => s.bottomTab);
  const setBottomTab = useStudioStore((s) => s.setBottomTab);
  const ast = useStudioStore((s) => s.ast);
  const content = useStudioStore((s) => s.content);
  const filePath = useStudioStore((s) => s.filePath);
  const meta = useStudioStore((s) => s.meta);
  const system = useStudioStore((s) => s.system);
  const updateMixerChannel = useStudioStore((s) => s.updateMixerChannel);
  const updateVoiceVocalConfig = useStudioStore((s) => s.updateVoiceVocalConfig);
  const setModal = useStudioStore((s) => s.setModal);
  const setCaret = useStudioStore((s) => s.setCaret);
  const showToast = useStudioStore((s) => s.showToast);

  const [jianpuPages, setJianpuPages] = useState<string[]>([]);
  const [jianpuLoading, setJianpuLoading] = useState(false);
  const [mpr, setMpr] = useState(4);
  const [showChords, setShowChords] = useState(true);
  const [showLyrics, setShowLyrics] = useState(true);

  const loadJianpu = async () => {
    if (!content) return;
    setJianpuLoading(true);
    try {
      const res = await api.renderJianpu(content, {
        workIdx: 0,
        measuresPerRow: mpr,
        showChords,
        showLyrics,
      });
      setJianpuPages(res.pages ?? []);
    } catch (e) {
      showToast(`简谱渲染失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
    } finally {
      setJianpuLoading(false);
    }
  };

  useEffect(() => {
    if (bottomTab === 'jianpu' && content) {
      void loadJianpu();
    }
  }, [bottomTab, mpr, showChords, showLyrics]);

  if (!bottomTab) return null;
  const diags = ast?.diagnostics ?? [];

  const resolvedHeight = height ?? (bottomTab === 'jianpu' ? 'min(300px, 45dvh)' : 'min(210px, 36dvh)');

  return (
    <section className="bottom-drawer" style={{ height: resolvedHeight }}>
      {onResizeStart && (
        <div
          className={`pane-resizer-h ${resizing ? 'dragging' : ''}`}
          role="separator"
          aria-orientation="horizontal"
          aria-label="调整底栏高度"
          title="拖拽调整底栏高度 · 双击恢复默认"
          onPointerDown={onResizeStart}
          onDoubleClick={onResizeReset}
        />
      )}
      <div className="tab-strip" style={{ justifyContent: 'space-between', paddingRight: 8, gap: 6 }}>
        <div style={{ display: 'flex', gap: 2, minWidth: 0, overflowX: 'auto', scrollbarWidth: 'none' }}>
          <button
            className={`tab-btn ${bottomTab === 'mixer' ? 'active' : ''}`}
            style={{ flex: 'none', padding: '0 10px', whiteSpace: 'nowrap' }}
            onClick={() => setBottomTab('mixer')}
          >
            <Sliders size={12} /> 混音台
          </button>
          <button
            className={`tab-btn ${bottomTab === 'jianpu' ? 'active' : ''}`}
            style={{ flex: 'none', padding: '0 10px', whiteSpace: 'nowrap' }}
            onClick={() => setBottomTab('jianpu')}
          >
            <FileText size={12} /> 简谱矢量预览
          </button>
          <button
            className={`tab-btn ${bottomTab === 'staff' ? 'active' : ''}`}
            style={{ flex: 'none', padding: '0 10px', whiteSpace: 'nowrap' }}
            onClick={() => setBottomTab('staff')}
          >
            <Music size={12} /> 五线谱 / MusicXML
          </button>
          <button
            className={`tab-btn ${bottomTab === 'problems' ? 'active' : ''}`}
            style={{ flex: 'none', padding: '0 10px', whiteSpace: 'nowrap' }}
            onClick={() => setBottomTab('problems')}
          >
            <AlertTriangle size={12} /> 诊断
            {diags.length > 0 && <span className="badge badge-warn">{diags.length}</span>}
          </button>
        </div>
        <button className="btn btn-icon btn-sm" style={{ flexShrink: 0 }} onClick={() => setBottomTab(null)} title="关闭底栏">
          <X size={13} />
        </button>
      </div>

      {/* 1. MIXER */}
      {bottomTab === 'mixer' && (
        <div className="mixer-grid">
          {(ast?.voices ?? []).filter((v) => !v.isEmpty && v.index >= 0).map((v) => {
            const ch = meta.mixer?.[String(v.index)] ?? { volume: 0.85, pan: 0, mute: false, solo: false };
            const label = v.isMelody ? '主唱 Melody' : v.isHarmony ? `和声 ${v.id}` : v.nameZh || v.nameEn || v.id;
            return (
              <div key={v.index} className="mixer-strip">
                <div>
                  <div style={{ fontWeight: 700, fontSize: 11.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {label}
                  </div>
                  <div style={{ fontSize: 9.5, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                    GM {v.program || 1} · L{v.line}
                  </div>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <label style={{ fontSize: 10, color: 'var(--text-muted)', display: 'flex', justifyContent: 'space-between' }}>
                    <span>VOL</span>
                    <span style={{ fontFamily: 'var(--font-mono)' }}>{Math.round(ch.volume * 100)}%</span>
                  </label>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.02}
                    value={ch.volume}
                    onChange={(e) => updateMixerChannel(v.index, { volume: parseFloat(e.target.value) })}
                  />
                  <label style={{ fontSize: 10, color: 'var(--text-muted)', display: 'flex', justifyContent: 'space-between' }}>
                    <span>PAN</span>
                    <span style={{ fontFamily: 'var(--font-mono)' }}>
                      {ch.pan === 0 ? 'C' : ch.pan < 0 ? `L${Math.round(-ch.pan * 100)}` : `R${Math.round(ch.pan * 100)}`}
                    </span>
                  </label>
                  <input
                    type="range"
                    min={-1}
                    max={1}
                    step={0.05}
                    value={ch.pan}
                    onChange={(e) => updateMixerChannel(v.index, { pan: parseFloat(e.target.value) })}
                  />
                </div>
                <div style={{ display: 'flex', gap: 4 }}>
                  <button
                    className={`btn btn-sm ${ch.mute ? 'btn-danger' : 'btn-ghost-border'}`}
                    style={{ flex: 1, height: 22, fontSize: 10.5 }}
                    onClick={() => updateMixerChannel(v.index, { mute: !ch.mute })}
                  >
                    M
                  </button>
                  <button
                    className={`btn btn-sm ${ch.solo ? 'btn-aux-active' : 'btn-ghost-border'}`}
                    style={{ flex: 1, height: 22, fontSize: 10.5 }}
                    onClick={() => updateMixerChannel(v.index, { solo: !ch.solo })}
                  >
                    S
                  </button>
                </div>
                {(v.isMelody || v.isHarmony || v.lyricLines.length > 0) && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 3, marginTop: 3, borderTop: '1px solid var(--border-subtle)', paddingTop: 4 }}>
                    <select
                      value={meta.vocalEngineByVoice?.[String(v.index)] ?? 'instrument'}
                      style={{ height: 22, fontSize: 10, padding: '0 4px' }}
                      title="切换该人声轨试听引擎（GM 乐器 / 零下载离线共振峰 / DiffSinger 开源神经声库）"
                      onChange={(e) =>
                        updateVoiceVocalConfig(
                          v.index,
                          e.target.value as 'instrument' | 'diffsinger' | 'formant'
                        )
                      }
                    >
                      <option value="instrument">🎹 乐器音色</option>
                      <option value="formant">🎤 离线人声</option>
                      <option value="diffsinger">✨ DiffSinger</option>
                    </select>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost-border"
                      style={{ height: 20, fontSize: 10 }}
                      onClick={() => setModal('vocal-synth')}
                    >
                      声库管理…
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* 2. JIANPU VECTOR SVG */}
      {bottomTab === 'jianpu' && (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, padding: '6px 10px', borderBottom: '1px solid var(--border-subtle)', fontSize: 11.5 }}>
            <span>每行小节:</span>
            <select className="sel-compact" value={mpr} onChange={(e) => setMpr(parseInt(e.target.value, 10))}>
              {[2, 4, 6, 8].map((n) => (
                <option key={n} value={n}>{n} 小节</option>
              ))}
            </select>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input type="checkbox" checked={showChords} onChange={(e) => setShowChords(e.target.checked)} /> 和弦
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input type="checkbox" checked={showLyrics} onChange={(e) => setShowLyrics(e.target.checked)} /> 歌词
            </label>
            <button className="btn btn-sm btn-ghost-border" onClick={() => void loadJianpu()} disabled={jianpuLoading}>
              <RefreshCw size={11} /> {jianpuLoading ? '渲染中…' : '刷新简谱'}
            </button>
            <button
              className="btn btn-sm btn-primary"
              onClick={() =>
                void api.exportDownload(
                  filePath,
                  content,
                  {
                    format: system?.capabilities.hasJianpuPdf ? 'jianpu-pdf' : 'jianpu-svg',
                    jianpuOpts: { workIdx: 0, measuresPerRow: mpr, showChords, showLyrics },
                  },
                  (filePath.split('/').pop()?.replace(/\.[^.]+$/, '') || 'score') +
                    (system?.capabilities.hasJianpuPdf ? '.jianpu.pdf' : '.jianpu.html')
                )
              }
            >
              <Download size={11} /> {system?.capabilities.hasJianpuPdf ? '导出简谱 PDF' : '导出简谱 SVG/HTML'}
            </button>
            <span style={{ color: 'var(--text-muted)', marginLeft: 'auto' }}>共 {jianpuPages.length} 页 A4</span>
          </div>
          <div style={{ flex: 1, overflow: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'center', background: 'var(--bg-input)' }}>
            {jianpuPages.map((svg, idx) => (
              <div
                key={idx}
                style={{ background: '#ffffff', borderRadius: 4, boxShadow: '0 4px 18px rgba(0,0,0,0.35)', width: 'min(760px, 100%)', overflow: 'hidden' }}
                dangerouslySetInnerHTML={{ __html: svg }}
              />
            ))}
          </div>
        </div>
      )}

      {/* 3. FIVE-LINE STAFF / MUSICXML */}
      {bottomTab === 'staff' && (
        <div className="panel-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            通过原生 C 核心 <code>tymp2musicxml.exe</code> 实时生成 MusicXML 4.0，并调用本机 MuseScore 4 进行出版级五线谱 PDF / MSCZ 排版渲染。
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              className="btn btn-primary"
              disabled={!filePath}
              onClick={() =>
                void api
                  .exportDownload(
                    filePath,
                    content,
                    { format: 'musicxml' },
                    (filePath.split('/').pop()?.replace(/\.[^.]+$/, '') || 'score') + '.musicxml'
                  )
                  .then((actual) => { if (actual) showToast('已下载 MusicXML 4.0', 'success'); })
                  .catch((e) => showToast(String(e), 'danger'))
              }
            >
              <Download size={13} /> 下载 MusicXML 4.0
            </button>
            <button
              className="btn btn-ghost-border"
              disabled={!filePath || !system?.capabilities.hasMuseScore4}
              onClick={() => {
                showToast('正在调用 MuseScore 4 渲染五线谱 PDF…', 'info');
                void api
                  .exportDownload(
                    filePath,
                    content,
                    { format: 'pdf' },
                    (filePath.split('/').pop()?.replace(/\.[^.]+$/, '') || 'score') + '.pdf'
                  )
                  .then((actual) => { if (actual) showToast('五线谱 PDF 导出完成', 'success'); })
                  .catch((e) => showToast(String(e), 'danger'));
              }}
            >
              <Download size={13} /> MuseScore 4 五线谱 PDF
            </button>
            <button
              className="btn btn-ghost-border"
              disabled={!filePath || !system?.capabilities.hasMuseScore4}
              onClick={() => {
                showToast('正在生成 .mscz（含分谱 <Dynamic> 镜像）…', 'info');
                void api
                  .exportDownload(
                    filePath,
                    content,
                    { format: 'mscz', mirrorDynamics: true },
                    (filePath.split('/').pop()?.replace(/\.[^.]+$/, '') || 'score') + '.mscz'
                  )
                  .then((actual) => { if (actual) showToast('.mscz 导出完成', 'success'); })
                  .catch((e) => showToast(String(e), 'danger'));
              }}
            >
              <Download size={13} /> 导出 MuseScore 4 (.mscz)
            </button>
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
            MuseScore 4: {system?.capabilities.hasMuseScore4 ? system.capabilities.museScore4Path : '未检测到（仅 MusicXML/MIDI/简谱/SVP 可用）'}
          </div>
        </div>
      )}

      {/* 4. PROBLEMS / DIAGNOSTICS */}
      {bottomTab === 'problems' && (
        <div className="panel-scroll">
          {diags.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--success)', padding: 8 }}>
              ✓ 零诊断告警 — 标记定义、歌词顺序与音域检查全部通过。
            </div>
          ) : (
            diags.map((d, i) => (
              <div
                key={i}
                className="tree-item"
                style={{ justifyContent: 'space-between', padding: '6px 8px' }}
                onClick={() => setCaret({ line: Math.max(1, d.line), col: Math.max(0, d.col) })}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span
                    className={`badge ${
                      d.severity === 'error' ? 'badge-danger' : d.severity === 'warning' ? 'badge-warn' : 'badge-info'
                    }`}
                  >
                    {d.code}
                  </span>
                  <span style={{ color: 'var(--text-primary)' }}>{d.message}</span>
                </div>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)' }}>
                  L{d.line}:C{d.col}
                </span>
              </div>
            ))
          )}
        </div>
      )}
    </section>
  );
};
