import React, { useEffect, useRef } from 'react';
import {
  Check,
  Code2,
  Eye,
  Ghost,
  Layers,
  Lock,
  Play,
  Volume2,
  VolumeX,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { api, subscribeEvents } from './api/client';
import { OctaveGridEditor } from './canvas/OctaveGridEditor';
import { AiDrawer } from './components/AiDrawer';
import { BottomDrawer } from './components/BottomDrawer';
import { LeftSidebar } from './components/LeftSidebar';
import { LoginScreen, StudioModals } from './components/Modals';
import { RawSplitPane } from './components/RawSplitPane';
import { TopBar } from './components/TopBar';
import { colToMeasureBeat } from './editor/beatNavigation';
import { useStudioStore } from './store/studioStore';

export const App: React.FC = () => {
  const booted = useStudioStore((s) => s.booted);
  const auth = useStudioStore((s) => s.auth);
  const ast = useStudioStore((s) => s.ast);
  const caret = useStudioStore((s) => s.caret);
  const editMode = useStudioStore((s) => s.editMode);
  const pitchMode = useStudioStore((s) => s.pitchMode);
  const auxMode = useStudioStore((s) => s.auxMode);
  const shiftTabPreset = useStudioStore((s) => s.shiftTabPreset);
  const globalOctaveLock = useStudioStore((s) => s.globalOctaveLock);
  const showGhostNotes = useStudioStore((s) => s.showGhostNotes);
  const showRawSplit = useStudioStore((s) => s.showRawSplit);
  const typingAudition = useStudioStore((s) => s.typingAudition);
  const colWidth = useStudioStore((s) => s.colWidth);
  const showLeft = useStudioStore((s) => s.showLeft);
  const parseError = useStudioStore((s) => s.parseError);
  const toast = useStudioStore((s) => s.toast);
  const proposals = useStudioStore((s) => s.proposals);
  const activeDiffProposalId = useStudioStore((s) => s.activeDiffProposalId);

  const boot = useStudioStore((s) => s.boot);
  const handleAiEvent = useStudioStore((s) => s.handleAiEvent);
  const applyExternalReload = useStudioStore((s) => s.applyExternalReload);
  const toggleEditMode = useStudioStore((s) => s.toggleEditMode);
  const setPitchMode = useStudioStore((s) => s.setPitchMode);
  const setAuxMode = useStudioStore((s) => s.setAuxMode);
  const setShiftTabPreset = useStudioStore((s) => s.setShiftTabPreset);
  const toggleGlobalOctaveLock = useStudioStore((s) => s.toggleGlobalOctaveLock);
  const toggleGhostNotes = useStudioStore((s) => s.toggleGhostNotes);
  const toggleRawSplit = useStudioStore((s) => s.toggleRawSplit);
  const toggleTypingAudition = useStudioStore((s) => s.toggleTypingAudition);
  const setColWidth = useStudioStore((s) => s.setColWidth);
  const setBottomTab = useStudioStore((s) => s.setBottomTab);
  const refreshFiles = useStudioStore((s) => s.refreshFiles);
  const openFile = useStudioStore((s) => s.openFile);
  const showToast = useStudioStore((s) => s.showToast);
  const acceptProposal = useStudioStore((s) => s.acceptProposal);
  const rejectProposal = useStudioStore((s) => s.rejectProposal);
  const auditionDiff = useStudioStore((s) => s.auditionDiff);

  const importInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void boot();
  }, [boot]);

  useEffect(() => {
    if (!booted) return;
    if (auth?.authEnabled && !auth.authenticated) return;
    return subscribeEvents({
      onAi: (ev) => handleAiEvent(ev),
      onFileChanged: (info) => void applyExternalReload(info.path, info.source),
    });
  }, [booted, auth?.authEnabled, auth?.authenticated, handleAiEvent, applyExternalReload]);

  // Global Ctrl+K shortcut even when canvas isn't focused
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        useStudioStore.getState().setModal('palette');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (!booted) {
    return (
      <div style={{ width: '100%', height: '100%', display: 'grid', placeItems: 'center', color: 'var(--text-muted)' }}>
        正在连接 Tymp Studio 引擎…
      </div>
    );
  }

  if (auth?.authEnabled && !auth.authenticated) {
    return <LoginScreen />;
  }

  const activeProposal = proposals.find((p) => p.id === activeDiffProposalId && p.status === 'pending');
  const mb = colToMeasureBeat(ast, 0, caret.col);
  const curVoice = ast?.voices.find((v) => v.line === caret.line);
  const curNote = curVoice?.notes.find((n) => n.col === caret.col && !n.isRest);
  const diagCount = ast?.diagnostics.length ?? 0;

  return (
    <div className="studio-shell">
      <TopBar onPickImport={() => importInputRef.current?.click()} />

      <input
        ref={importInputRef}
        type="file"
        accept=".tymp,.txt,.musicxml,.xml,.mxl,.mid,.midi,.mscz,.mscx"
        style={{ display: 'none' }}
        onChange={async (e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          try {
            showToast(`正在导入 ${f.name}…`, 'info');
            const res = await api.importUpload(f);
            await refreshFiles();
            await openFile(res.file.path);
            showToast(`导入成功: ${res.file.path}`, 'success');
          } catch (ex) {
            showToast(`导入失败: ${ex instanceof Error ? ex.message : String(ex)}`, 'danger');
          }
        }}
      />

      {/* Editor Sub-toolbar */}
      <div className="editor-toolbar">
        <div className="topbar-group">
          <button
            className={`btn btn-sm ${editMode === 'aux-ins' ? 'btn-aux-active' : 'btn-active'}`}
            onClick={toggleEditMode}
            title="按 Insert 键切换：EDIT 记谱 / AUX-INS 机动行与单音歌词插入"
          >
            {editMode === 'aux-ins' ? '● AUX-INS 机动/歌词模式' : '● EDIT 记谱模式'}
          </button>
          <div className="divider-v" />
          <Eye size={13} color="var(--text-muted)" />
          <select
            className="sel-compact"
            value={pitchMode}
            onChange={(e) => setPitchMode(e.target.value as typeof pitchMode)}
            title="垂直音高视图 (Ctrl+Shift+O)"
          >
            <option value="octave-band">八度阶梯 (绝对八度)</option>
            <option value="diatonic-roll">七声音阶轮廓</option>
            <option value="chromatic-roll">十二半音轮廓</option>
          </select>
          <Layers size={13} color="var(--text-muted)" style={{ marginLeft: 4 }} />
          <select
            className="sel-compact"
            value={auxMode}
            onChange={(e) => setAuxMode(e.target.value as typeof auxMode)}
            title="多附加行智能显示 (Alt+A)"
          >
            <option value="auto">附加行: 自动折叠</option>
            <option value="expanded">附加行: 全部展开</option>
            <option value="compact">附加行: 紧凑角标</option>
          </select>
          <select
            className="sel-compact"
            value={shiftTabPreset}
            onChange={(e) => setShiftTabPreset(e.target.value as typeof shiftTabPreset)}
            title="Shift+Tab 行为预设"
          >
            <option value="half-beat">Shift+Tab: 跳半拍</option>
            <option value="back-tab">Shift+Tab: 退一整拍</option>
          </select>
        </div>

        <div className="topbar-group">
          <button
            className={`btn btn-sm ${globalOctaveLock ? 'btn-active' : ''}`}
            onClick={toggleGlobalOctaveLock}
            title="全局统一八度标尺（所有声部共享相同 O 刻度）"
          >
            <Lock size={12} /> 锁八度
          </button>
          <button
            className={`btn btn-sm ${showGhostNotes ? 'btn-active' : ''}`}
            onClick={toggleGhostNotes}
            title="显示/隐藏标记与 @lN 展开的半透明虚影音符"
          >
            <Ghost size={12} /> 虚影
          </button>
          <button
            className={`btn btn-icon btn-sm ${typingAudition ? 'btn-active' : ''}`}
            onClick={toggleTypingAudition}
            title={typingAudition ? '键入即时发声：开' : '键入即时发声：关'}
          >
            {typingAudition ? <Volume2 size={13} /> : <VolumeX size={13} />}
          </button>
          <div className="divider-v" />
          <button className="btn btn-icon btn-sm" onClick={() => setColWidth(colWidth - 2)} title="横向缩小">
            <ZoomOut size={13} />
          </button>
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5, color: 'var(--text-muted)', minWidth: 28, textAlign: 'center' }}>
            {colWidth}px
          </span>
          <button className="btn btn-icon btn-sm" onClick={() => setColWidth(colWidth + 2)} title="横向放大">
            <ZoomIn size={13} />
          </button>
          <div className="divider-v" />
          <button
            className={`btn btn-sm ${showRawSplit ? 'btn-active' : 'btn-ghost-border'}`}
            onClick={toggleRawSplit}
            title="切换原始 .tymp 源码对照分屏 (Ctrl+\)"
          >
            <Code2 size={12} /> 源码对照
          </button>
        </div>
      </div>

      {/* Main 3-Column Workbench */}
      <div className="workbench-body">
        {showLeft && <LeftSidebar onPickImport={() => importInputRef.current?.click()} />}

        <main className="center-stage">
          {activeProposal && (
            <div className="diff-banner">
              <span>
                <strong>AI 补丁对比中：</strong> {activeProposal.explanation}（绿=新增 · 琥珀=改高/时值 · 红虚线=移除）
              </span>
              <div style={{ display: 'flex', gap: 5 }}>
                <button className="btn btn-sm btn-ghost-border" onClick={() => auditionDiff('A', activeProposal.originalAst, activeProposal.previewAst)}>
                  <Play size={11} /> 原版 A
                </button>
                <button className="btn btn-sm btn-ghost-border" onClick={() => auditionDiff('B', activeProposal.originalAst, activeProposal.previewAst)}>
                  <Play size={11} /> AI 版 B
                </button>
                <button className="btn btn-sm btn-success" onClick={() => void acceptProposal(activeProposal.id)}>
                  <Check size={11} /> 接受
                </button>
                <button className="btn btn-sm btn-danger" onClick={() => void rejectProposal(activeProposal.id)}>
                  <X size={11} /> 拒绝
                </button>
              </div>
            </div>
          )}

          <div className="editor-split">
            <OctaveGridEditor />
            {showRawSplit && <RawSplitPane />}
          </div>

          <BottomDrawer />
        </main>

        <AiDrawer />
      </div>

      {/* Bottom Statusbar */}
      <footer className="statusbar">
        <div className="topbar-group" style={{ gap: 12 }}>
          <span className={`mode-pill ${editMode === 'aux-ins' ? 'aux' : 'edit'}`}>
            {editMode === 'aux-ins' ? 'AUX-INS' : 'EDIT'}
          </span>
          <span className="status-item">
            L{caret.line} : C{caret.col} · M{mb.measure}.{mb.beat}.{mb.sub}
          </span>
          {curNote && (
            <span className="status-item" style={{ color: 'var(--text-primary)' }}>
              {curNote.step}
              {curNote.alter === 1 ? '♯' : curNote.alter === -1 ? '♭' : ''}
              {curNote.octave} (MIDI {curNote.midi}
              {curNote.lyric ? ` · 「${curNote.lyric}」` : ''})
            </span>
          )}
          {editMode === 'aux-ins' && (
            <span style={{ color: 'var(--mode-aux)' }}>
              键入 . &apos; * + - ~ 改机动行 | &quot; / L / 中文 填单音歌词 | Backspace 弹出
            </span>
          )}
        </div>
        <div className="topbar-group" style={{ gap: 12 }}>
          {parseError && <span style={{ color: 'var(--danger)' }}>解析错误: {parseError}</span>}
          <button
            className="btn btn-sm"
            style={{ height: 20, padding: '0 6px', fontSize: 11, color: diagCount > 0 ? 'var(--warn)' : 'var(--success)' }}
            onClick={() => setBottomTab('problems')}
          >
            {diagCount > 0 ? `⚠ ${diagCount} 诊断` : '✓ 0 诊断'}
          </button>
          {ast && (
            <span className="status-item" title="原生 C 核心 -daemon 增量解析耗时">
              AST {ast.parseMs.toFixed(1)} ms · {ast.voices.length} 轨
            </span>
          )}
          <span className="status-item">UTF-8 · .tymp</span>
        </div>
      </footer>

      <StudioModals />

      {toast && (
        <div
          className="toast-banner"
          style={{
            borderColor:
              toast.kind === 'danger'
                ? 'var(--danger)'
                : toast.kind === 'warn'
                ? 'var(--warn)'
                : toast.kind === 'success'
                ? 'var(--success)'
                : 'var(--border-strong)',
          }}
        >
          {toast.text}
        </div>
      )}
    </div>
  );
};
