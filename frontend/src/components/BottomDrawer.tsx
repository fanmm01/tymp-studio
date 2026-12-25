import React, { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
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
import type { ChordAccompMode, ReverbPreset, SvsLanguage } from '../api/types';
import {
  ensureCantoneseLintTableLoaded,
  getLoadedCantoneseLintTable,
  lintCantoneseScore,
} from '../editor/cantoneseToneLint';
import { SVS_LANGUAGE_OPTIONS } from '../svs/multiLangPhonemizer';
import { useStudioStore } from '../store/studioStore';

const LazyStaffPreviewPane = lazy(() => import('./StaffPreviewPane'));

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
  const updateAudioExtras = useStudioStore((s) => s.updateAudioExtras);
  const countIn = useStudioStore((s) => s.countIn);
  const cantoneseToneLint = useStudioStore((s) => s.cantoneseToneLint);
  const toggleCantoneseToneLint = useStudioStore((s) => s.toggleCantoneseToneLint);
  const setModal = useStudioStore((s) => s.setModal);
  const setCaret = useStudioStore((s) => s.setCaret);
  const playing = useStudioStore((s) => s.playing);
  const playCol = useStudioStore((s) => s.playCol);
  const seekPlay = useStudioStore((s) => s.seekPlay);
  const showToast = useStudioStore((s) => s.showToast);

  const [yueTableRev, setYueTableRev] = useState(0);
  useEffect(() => {
    if (!cantoneseToneLint || getLoadedCantoneseLintTable()) return;
    void ensureCantoneseLintTableLoaded().then((tbl) => {
      if (tbl) setYueTableRev((r) => r + 1);
    });
  }, [cantoneseToneLint]);

  const yueIssues = useMemo(() => {
    if (!cantoneseToneLint) return [];
    return lintCantoneseScore(ast, getLoadedCantoneseLintTable(), {
      pronunciations: meta.lyricPronunciations,
    });
  }, [cantoneseToneLint, ast, meta.lyricPronunciations, yueTableRev]);

  const [jianpuPages, setJianpuPages] = useState<string[]>([]);
  const [jianpuLoading, setJianpuLoading] = useState(false);
  const [mpr, setMpr] = useState(4);
  const [showChords, setShowChords] = useState(true);
  const [showLyrics, setShowLyrics] = useState(true);
  const [showFretboards, setShowFretboards] = useState(false);
  const [partVoiceIdx, setPartVoiceIdx] = useState<number>(-1);
  const jianpuScrollRef = useRef<HTMLDivElement>(null);
  const jianpuReqSeqRef = useRef(0);

  // Reset part filter when switching scores so stale voice index never hides the newly opened score
  useEffect(() => {
    setPartVoiceIdx(-1);
  }, [filePath]);

  const loadJianpu = async (overridePartIdx?: number) => {
    if (!content) {
      setJianpuPages([]);
      return;
    }
    const reqId = ++jianpuReqSeqRef.current;
    const effectivePart = overridePartIdx !== undefined ? overridePartIdx : partVoiceIdx;
    setJianpuLoading(true);
    try {
      const res = await api.renderJianpu(content, {
        workIdx: 0,
        voiceIndices: effectivePart >= 0 ? [effectivePart] : undefined,
        measuresPerRow: mpr,
        showChords,
        showLyrics,
        showFretboards,
      });
      if (reqId === jianpuReqSeqRef.current) {
        setJianpuPages(res.pages ?? []);
      }
    } catch (e) {
      if (reqId === jianpuReqSeqRef.current) {
        showToast(`简谱渲染失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
      }
    } finally {
      if (reqId === jianpuReqSeqRef.current) {
        setJianpuLoading(false);
      }
    }
  };

  useEffect(() => {
    if (bottomTab !== 'jianpu') return;
    if (!content) {
      setJianpuPages([]);
      return;
    }
    const timer = window.setTimeout(() => {
      void loadJianpu();
    }, 180);
    return () => window.clearTimeout(timer);
  }, [bottomTab, filePath, content, mpr, showChords, showLyrics, showFretboards, partVoiceIdx]);

  // Real-time Jianpu SVG playback note highlighting + auto-scroll
  useEffect(() => {
    if (bottomTab !== 'jianpu' || !jianpuScrollRef.current) return;
    const root = jianpuScrollRef.current;
    const prevActives = root.querySelectorAll('.jp-note.jp-active');
    prevActives.forEach((el) => el.classList.remove('jp-active'));
    if (!playing) return;
    const nodes = root.querySelectorAll<SVGGElement>('.jp-note[data-col]');
    let firstActive: SVGGElement | null = null;
    nodes.forEach((el) => {
      const c0 = Number(el.dataset.col);
      const c1 = Number(el.dataset.endCol || c0 + 1);
      if (playCol >= c0 && playCol < c1) {
        el.classList.add('jp-active');
        if (!firstActive) firstActive = el;
      }
    });
    if (firstActive && typeof (firstActive as Element).scrollIntoView === 'function') {
      (firstActive as Element).scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
    }
  }, [bottomTab, playing, playCol, jianpuPages]);

  const handleJianpuClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = (e.target as Element | null)?.closest?.('.jp-note') as HTMLElement | null;
    if (!target) return;
    const line = Number(target.dataset.line || 0);
    const col = Number(target.dataset.srcCol ?? target.dataset.col ?? 0);
    if (line >= 1 && Number.isFinite(col)) {
      setCaret({ line, col: Math.max(0, col) });
      if (playing) seekPlay(Math.max(0, col));
    }
  };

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
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              flexWrap: 'wrap',
              padding: '5px 10px',
              borderBottom: '1px solid var(--border-subtle)',
              fontSize: 11,
              background: 'var(--bg-panel-alt)',
            }}
          >
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span>空间混响:</span>
              <select
                className="sel-compact"
                value={meta.reverbPreset ?? 'off'}
                onChange={(e) => updateAudioExtras({ reverbPreset: e.target.value as ReverbPreset })}
              >
                <option value="off">干声 (关)</option>
                <option value="studio">录音棚 (Studio)</option>
                <option value="hall">音乐厅 (Hall)</option>
              </select>
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span>和弦轨伴奏:</span>
              <select
                className="sel-compact"
                value={meta.chordAccompMode ?? 'off'}
                onChange={(e) => updateAudioExtras({ chordAccompMode: e.target.value as ChordAccompMode })}
              >
                <option value="off">静音</option>
                <option value="block">柱式钢琴</option>
                <option value="arpeggio">分解吉他</option>
              </select>
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input
                type="checkbox"
                checked={countIn}
                onChange={(e) => updateAudioExtras({ countIn: e.target.checked })}
              />
              <span>1 小节预备拍</span>
            </label>
          </div>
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
                    {(meta.vocalEngineByVoice?.[String(v.index)] ?? 'instrument') !== 'instrument' && (
                      <select
                        value={meta.vocalLangByVoice?.[String(v.index)] ?? 'auto'}
                        style={{ height: 22, fontSize: 10, padding: '0 4px' }}
                        title="切换该声部演唱语言（中/粤/日/英/韩/自动）"
                        onChange={(e) =>
                          updateVoiceVocalConfig(
                            v.index,
                            (meta.vocalEngineByVoice?.[String(v.index)] ?? 'formant') as 'instrument' | 'diffsinger' | 'formant',
                            meta.vocalSingerByVoice?.[String(v.index)],
                            e.target.value as SvsLanguage
                          )
                        }
                      >
                        {SVS_LANGUAGE_OPTIONS.map((opt) => (
                          <option key={opt.code} value={opt.code}>
                            🌐 {opt.shortLabel}
                          </option>
                        ))}
                      </select>
                    )}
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
            <span>分谱:</span>
            <select
              className="sel-compact"
              value={partVoiceIdx}
              onChange={(e) => setPartVoiceIdx(parseInt(e.target.value, 10))}
              title="切换总谱预览或单声部分谱提取"
            >
              <option value={-1}>默认人声总谱</option>
              {(ast?.voices ?? []).filter((v) => !v.isEmpty).map((v) => (
                <option key={v.index} value={v.index}>
                  {v.nameZh || v.nameEn || v.id} (L{v.line})
                </option>
              ))}
            </select>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input type="checkbox" checked={showChords} onChange={(e) => setShowChords(e.target.checked)} /> 和弦
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input type="checkbox" checked={showFretboards} onChange={(e) => setShowFretboards(e.target.checked)} /> 吉他指板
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
                    jianpuOpts: {
                      workIdx: 0,
                      measuresPerRow: mpr,
                      showChords,
                      showLyrics,
                      showFretboards,
                      voiceIndices: partVoiceIdx >= 0 ? [partVoiceIdx] : undefined,
                    },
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
          <div
            ref={jianpuScrollRef}
            onClick={handleJianpuClick}
            style={{ flex: 1, overflow: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'center', background: 'var(--bg-input)' }}
          >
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

      {/* 3. FIVE-LINE STAFF (IN-APP OSMD + MUSICXML / MUSESCORE EXPORT) */}
      {bottomTab === 'staff' && (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', padding: '6px 10px', borderBottom: '1px solid var(--border-subtle)', fontSize: 11.5 }}>
            <button
              className="btn btn-sm btn-primary"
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
              <Download size={11} /> MusicXML 4.0
            </button>
            <button
              className="btn btn-sm btn-ghost-border"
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
              <Download size={11} /> MS4 PDF
            </button>
            <button
              className="btn btn-sm btn-ghost-border"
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
              <Download size={11} /> .mscz
            </button>
            <span style={{ fontSize: 10.5, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', marginLeft: 'auto' }}>
              MuseScore 4: {system?.capabilities.hasMuseScore4 ? '已就绪' : '未安装（已启用端侧 OSMD 实时渲染）'}
            </span>
          </div>
          <Suspense
            fallback={
              <div style={{ padding: 24, textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
                正在按需加载五线谱渲染引擎 (OpenSheetMusicDisplay)…
              </div>
            }
          >
            <LazyStaffPreviewPane />
          </Suspense>
        </div>
      )}

      {/* 4. PROBLEMS / DIAGNOSTICS + CANTONESE 0243 LINT */}
      {bottomTab === 'problems' && (
        <div className="panel-scroll">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '4px 8px 8px', borderBottom: '1px solid var(--border-subtle)', marginBottom: 6, fontSize: 12 }}>
            <span>
              解析诊断 {diags.length} 项
              {cantoneseToneLint && ` · 粤语 0243 协音提示 ${yueIssues.length} 项`}
            </span>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={cantoneseToneLint}
                onChange={toggleCantoneseToneLint}
              />
              <span>启用粤语 0243 协音/倒字实时检查</span>
            </label>
          </div>
          {diags.length === 0 && yueIssues.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--success)', padding: 8 }}>
              ✓ 零诊断告警 — 标记定义、歌词顺序与音域检查全部通过{cantoneseToneLint ? '（粤语 0243 零倒字）' : ''}。
            </div>
          ) : (
            <>
              {diags.map((d, i) => (
                <div
                  key={`diag-${i}`}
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
              ))}
              {yueIssues.map((y) => (
                <div
                  key={y.id}
                  className="tree-item"
                  style={{ justifyContent: 'space-between', padding: '6px 8px' }}
                  title={y.suggestion}
                  onClick={() => setCaret({ line: Math.max(1, y.line), col: Math.max(0, y.col) })}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <span className={`badge ${y.severity === 'error' ? 'badge-danger' : 'badge-warn'}`}>
                      {y.code === 'YUE_CONFLICT' ? '倒字' : y.code === 'YUE_CHECKED_LONG' ? '入声长' : '协音'}
                    </span>
                    <span style={{ color: 'var(--text-primary)' }}>
                      {y.message}
                      <span style={{ color: 'var(--text-muted)', marginLeft: 6, fontSize: 11 }}>({y.suggestion})</span>
                    </span>
                  </div>
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)', flexShrink: 0 }}>
                    M{y.measure}.{y.beat}
                  </span>
                </div>
              ))}
            </>
          )}
        </div>
      )}
    </section>
  );
};
