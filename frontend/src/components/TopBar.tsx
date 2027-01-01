import React, { useEffect, useRef, useState } from 'react';
import {
  Cloud,
  CloudOff,
  Command,
  Download,
  FilePlus2,
  Globe,
  HelpCircle,
  LogOut,
  Menu,
  Mic2,
  Moon,
  MoreHorizontal,
  Palette,
  PanelLeft,
  Pause,
  Play,
  Redo2,
  Repeat,
  Save,
  Settings,
  SkipBack,
  Sliders,
  Smartphone,
  Sparkles,
  Square,
  Sun,
  Timer,
  Undo2,
  Upload,
  Volume2,
  Wand2,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import { audioEngine, isCellularConnection } from '../audio/AudioEngine';
import { colToMeasureBeat } from '../editor/beatNavigation';
import { computeTopBarTier, useViewportMode } from '../hooks/useViewportMode';
export { computeTopBarTier };
import { lockLandscape } from '../platform/mobileBridge';
import { getPresetMeta } from '../themes/themeCatalog';
import { useStudioStore } from '../store/studioStore';
import { ThemeSwitcherPanel } from './ThemeSwitcher';

function formatSec(sec: number): string {
  const s = Math.max(0, sec);
  const mm = Math.floor(s / 60);
  const ss = Math.floor(s % 60);
  const tenths = Math.floor((s - Math.floor(s)) * 10);
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${tenths}`;
}

export interface TopBarProps {
  onPickImport: () => void;
  engineMode?: 'hybrid' | 'remote' | 'offline';
  pendingSyncCount?: number;
  onOpenServerPair?: () => void;
  desktopCloud?: {
    connected: boolean;
    enabled: boolean;
    username?: string;
    conflictCount: number;
    serverUrl?: string;
    sessionExpired?: boolean;
  } | null;
  onOpenDesktopCloud?: () => void;
}

export const TopBar: React.FC<TopBarProps> = ({
  onPickImport,
  engineMode,
  pendingSyncCount = 0,
  onOpenServerPair,
  desktopCloud,
  onOpenDesktopCloud,
}) => {
  const viewport = useViewportMode();
  const topBarTier = viewport.layoutTier === 'phone' ? 'phone' : computeTopBarTier(viewport.width);
  const isPhone = topBarTier === 'phone';
  const isTight = topBarTier === 'tight' || topBarTier === 'narrow';
  const isNarrow = topBarTier === 'narrow';
  const isIconOnlyAction = viewport.width <= 1080;
  const isCompactMeta = topBarTier !== 'full';

  const filePath = useStudioStore((s) => s.filePath);
  const fileDisplayPath = useStudioStore((s) => s.fileDisplayPath);
  const fileIsExternal = useStudioStore((s) => s.fileIsExternal);
  const meta = useStudioStore((s) => s.meta);
  const dirty = useStudioStore((s) => s.dirty);
  const saveState = useStudioStore(s => s.saveState);
  const saveBadge = filePath && <small className="save-state" role="status">
    {dirty && (saveState === '已保存' || saveState === '已本地保存，等待同步') ? '未保存' : saveState}
  </small>;
  const ast = useStudioStore((s) => s.ast);
  const auth = useStudioStore((s) => s.auth);
  const system = useStudioStore((s) => s.system);
  const undoLen = useStudioStore((s) => s.undoStack.length);
  const redoLen = useStudioStore((s) => s.redoStack.length);
  const playing = useStudioStore((s) => s.playing);
  const playCol = useStudioStore((s) => s.playCol);
  const playSec = useStudioStore((s) => s.playSec);
  const moveCursorOnStop = useStudioStore((s) => s.moveCursorOnStop);
  const tempoScale = useStudioStore((s) => s.tempoScale);
  const loopEnabled = useStudioStore((s) => s.loopEnabled);
  const metronome = useStudioStore((s) => s.metronome);
  const theme = useStudioStore((s) => s.theme);
  const themePreset = useStudioStore((s) => s.themePreset);
  const rightTab = useStudioStore((s) => s.rightTab);
  const bottomTab = useStudioStore((s) => s.bottomTab);

  const toggleLeft = useStudioStore((s) => s.toggleLeft);
  const saveCurrentFile = useStudioStore((s) => s.saveCurrentFile);
  const undo = useStudioStore((s) => s.undo);
  const redo = useStudioStore((s) => s.redo);
  const togglePlay = useStudioStore((s) => s.togglePlay);
  const stopPlay = useStudioStore((s) => s.stopPlay);
  const seekPlay = useStudioStore((s) => s.seekPlay);
  const setTempoScale = useStudioStore((s) => s.setTempoScale);
  const toggleLoop = useStudioStore((s) => s.toggleLoop);
  const toggleMetronome = useStudioStore((s) => s.toggleMetronome);
  const toggleTheme = useStudioStore((s) => s.toggleTheme);
  const setModal = useStudioStore((s) => s.setModal);
  const appUpdateResult = useStudioStore((s) => s.appUpdateResult);
  const appUpdateDownload = useStudioStore((s) => s.appUpdateDownload);
  const checkAppUpdate = useStudioStore((s) => s.checkAppUpdate);
  const hasAppUpdate = appUpdateResult?.status === 'update-available';
  const updateDownloading = appUpdateDownload.active;
  const updateReady =
    !appUpdateDownload.active &&
    (appUpdateDownload.phase === 'ready' || appUpdateDownload.phase === 'need_permission');
  const updateBadgeLabel = (() => {
    if (updateDownloading) {
      if (appUpdateDownload.phase === 'patching') return `合成 ${Math.max(0, appUpdateDownload.percent)}%`;
      if (appUpdateDownload.phase === 'verifying') return '校验中';
      return appUpdateDownload.percent >= 0 ? `${appUpdateDownload.percent}%` : '下载中';
    }
    if (updateReady) {
      const v = appUpdateDownload.version || appUpdateResult?.latestVersion || '';
      return v ? `v${v} 就绪` : '更新就绪';
    }
    return hasAppUpdate ? `v${appUpdateResult?.latestVersion}` : '';
  })();
  const setRightTab = useStudioStore((s) => s.setRightTab);
  const setBottomTab = useStudioStore((s) => s.setBottomTab);
  const logoutAccount = useStudioStore((s) => s.logoutAccount);
  const showToast = useStudioStore((s) => s.showToast);

  const [sfState, setSfState] = useState(() => audioEngine.getStatus());
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [desktopOverflowOpen, setDesktopOverflowOpen] = useState(false);
  const [landscapeLocked, setLandscapeLocked] = useState(false);
  const desktopMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => audioEngine.onStatus(() => setSfState(audioEngine.getStatus())), []);

  useEffect(() => {
    if (!isTight && desktopOverflowOpen) {
      setDesktopOverflowOpen(false);
    }
  }, [isTight, desktopOverflowOpen]);

  useEffect(() => {
    if (!desktopOverflowOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (desktopMenuRef.current && !desktopMenuRef.current.contains(e.target as Node)) {
        setDesktopOverflowOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDesktopOverflowOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [desktopOverflowOpen]);

  const mb = colToMeasureBeat(ast, 0, Math.floor(playCol));
  const title = ast?.works?.[0]?.title;

  const handleLoadSf = () => {
    if (sfState.backend === 'spessasynth') {
      showToast('MS Basic.sf3 高品质音色库已就绪（再次切换可在移动端菜单退回合成器）', 'success');
      return;
    }
    if (isPhone && isCellularConnection()) {
      const ok = window.confirm('当前处于蜂窝/省流量网络，MS Basic.sf3 约 51 MB，是否继续下载？');
      if (!ok) return;
    }
    showToast('正在后台流式加载 MS Basic.sf3（加载期间内置合成器可用）', 'info');
    void api.soundFontRequest().then(({ url, headers }) => audioEngine.loadSoundFont(url, headers, 'full'));
  };

  const handleToggleLandscape = async () => {
    const next = !landscapeLocked;
    const ok = await lockLandscape(next);
    setLandscapeLocked(ok ? next : false);
    if (ok) showToast(next ? '已锁定横屏模式' : '已恢复自动旋转', 'info');
    else showToast('当前浏览器不支持直接锁屏旋转，请使用系统旋转开关', 'info');
  };

  const modeLabel =
    engineMode === 'hybrid'
      ? '在线同步'
      : engineMode === 'remote'
      ? '远端直连'
      : engineMode === 'offline'
      ? '离线单机'
      : null;

  if (isPhone) {
    return (
      <>
        <header className="topbar" data-testid="mobile-topbar">
          <button
            className="btn btn-icon"
            onClick={toggleLeft}
            aria-label="打开文件与大纲抽屉"
            data-testid="mobile-menu-left"
          >
            <Menu size={20} />
          </button>

          <button
            type="button"
            className="topbar-file-compact"
            onClick={() => (onOpenServerPair ? onOpenServerPair() : toggleLeft())}
            title={filePath || '未打开文件'}
          >
            {saveBadge}{dirty && <span className="dirty-dot" title="有未保存改动" />}
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {filePath ? filePath.split('/').pop() : 'Tymp Studio'}
            </span>
            {engineMode && (
              <span
                className={`badge ${
                  engineMode === 'hybrid'
                    ? 'badge-success'
                    : engineMode === 'remote'
                    ? 'badge-info'
                    : 'badge-warn'
                }`}
                style={{ marginLeft: 'auto', flexShrink: 0 }}
              >
                {engineMode === 'hybrid' ? '同步' : engineMode === 'remote' ? '直连' : '离线'}
                {pendingSyncCount > 0 ? `·${pendingSyncCount}` : ''}
              </span>
            )}
            {!engineMode && onOpenDesktopCloud && (desktopCloud?.connected || desktopCloud?.sessionExpired) && (
              <span
                className={`badge ${desktopCloud.sessionExpired && !desktopCloud.connected ? 'badge-warn' : desktopCloud.conflictCount > 0 ? 'badge-warn' : desktopCloud.enabled ? 'badge-success' : 'badge-info'}`}
                style={{ marginLeft: 'auto', flexShrink: 0 }}
                title={
                  desktopCloud.sessionExpired && !desktopCloud.connected
                    ? '云端登录已过期，请重新登录'
                    : `云同步${desktopCloud.enabled ? '已启用' : '已暂停'}${desktopCloud.username ? ` · @${desktopCloud.username}` : ''}`
                }
              >
                {desktopCloud.sessionExpired && !desktopCloud.connected
                  ? '已过期'
                  : desktopCloud.conflictCount > 0
                  ? `冲突·${desktopCloud.conflictCount}`
                  : desktopCloud.enabled
                  ? '云端'
                  : '暂停'}
              </span>
            )}
          </button>

          <button
            className={`btn btn-icon ${playing ? 'btn-play-active' : ''}`}
            onClick={() => {
              audioEngine.unlockFromGesture();
              togglePlay();
            }}
            disabled={!ast}
            aria-label={playing ? '暂停试听' : '播放试听'}
            data-testid="mobile-play-btn"
          >
            {playing ? <Pause size={19} /> : <Play size={19} />}
          </button>

          <button
            className="btn btn-icon"
            onClick={undo}
            disabled={undoLen === 0}
            aria-label="撤销"
          >
            <Undo2 size={18} />
          </button>

          <button
            className="btn btn-icon"
            onClick={redo}
            disabled={redoLen === 0}
            aria-label="重做"
          >
            <Redo2 size={18} />
          </button>

          {(updateDownloading || updateReady) && (
            <button
              className={`btn btn-sm ${updateReady ? 'btn-success' : 'btn-primary'}`}
              style={{ padding: '3px 7px', fontSize: 11, gap: 4, flexShrink: 0 }}
              onClick={() => setModal('app-update')}
              title={updateDownloading ? '正在后台下载更新，点击查看进度' : '更新包已就绪，点击安装'}
              data-testid="mobile-bg-update-pill"
            >
              <Download size={13} />
              <span>{updateBadgeLabel}</span>
            </button>
          )}

          <button
            className="btn btn-icon"
            onClick={() => setOverflowOpen(true)}
            aria-label="更多操作"
            data-testid="mobile-overflow-btn"
          >
            <MoreHorizontal size={20} />
          </button>
        </header>

        {overflowOpen && (
          <>
            <div className="mobile-sheet-backdrop" onClick={() => setOverflowOpen(false)} />
            <div className="floating-pop mobile-ctx-sheet" data-testid="mobile-overflow-sheet">
              <div className="sheet-grabber" />
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '2px 8px 8px' }}>
                <span style={{ fontWeight: 700, fontSize: 13.5 }}>
                  {title || filePath?.split('/').pop() || 'Tymp Studio'}
                </span>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--playhead)' }}>
                  M{String(mb.measure).padStart(2, '0')}.{mb.beat} / {formatSec(playSec)}
                </span>
                <button className="btn btn-icon" onClick={() => setOverflowOpen(false)} aria-label="关闭菜单">
                  <X size={18} />
                </button>
              </div>

              <div className="mobile-menu-grid">
                <button
                  className={`mobile-menu-tile ${dirty ? 'active' : ''}`}
                  disabled={!filePath}
                  onClick={() => { setOverflowOpen(false); void saveCurrentFile('manual'); }}
                >
                  <Save size={18} /> 保存
                </button>
                <button
                  className="mobile-menu-tile"
                  onClick={() => { setOverflowOpen(false); setModal('new-score'); }}
                >
                  <FilePlus2 size={18} /> 新建乐谱
                </button>
                <button
                  className="mobile-menu-tile"
                  onClick={() => { setOverflowOpen(false); onPickImport(); }}
                >
                  <Upload size={18} /> 导入
                </button>
                <button
                  className="mobile-menu-tile"
                  disabled={!filePath}
                  onClick={() => { setOverflowOpen(false); setModal('export'); }}
                >
                  <Download size={18} /> 导出/分享
                </button>
                <button
                  className="mobile-menu-tile"
                  disabled={!filePath}
                  onClick={() => { setOverflowOpen(false); setModal('sv2-push'); }}
                >
                  <Mic2 size={18} /> SV2 推轨
                </button>
                <button
                  className={`mobile-menu-tile ${rightTab === 'ai' ? 'active' : ''}`}
                  onClick={() => { setOverflowOpen(false); setRightTab('ai'); }}
                >
                  <Sparkles size={18} /> AI 编曲
                </button>
                <button
                  className={`mobile-menu-tile ${bottomTab === 'mixer' ? 'active' : ''}`}
                  onClick={() => { setOverflowOpen(false); setBottomTab('mixer'); }}
                >
                  <Sliders size={18} /> 混音/简谱
                </button>
                {onOpenServerPair && (
                  <button
                    className={`mobile-menu-tile ${engineMode === 'hybrid' || engineMode === 'remote' ? 'active' : ''}`}
                    onClick={() => { setOverflowOpen(false); onOpenServerPair(); }}
                  >
                    {engineMode === 'offline' ? <CloudOff size={18} /> : engineMode === 'remote' ? <Globe size={18} /> : <Cloud size={18} />}
                    {modeLabel || '联网配对'}
                  </button>
                )}
                {onOpenDesktopCloud && (
                  <button
                    className={`mobile-menu-tile ${desktopCloud?.connected && desktopCloud.enabled ? 'active' : ''}`}
                    onClick={() => { setOverflowOpen(false); onOpenDesktopCloud(); }}
                    data-testid="mobile-desktop-cloud-tile"
                  >
                    {desktopCloud?.connected && desktopCloud.enabled ? (
                      <Cloud size={18} color="var(--success)" />
                    ) : (
                      <CloudOff size={18} />
                    )}
                    <span style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {desktopCloud?.connected
                        ? desktopCloud.username
                          ? `@${desktopCloud.username}`
                          : '云同步'
                        : '云同步'}
                      {desktopCloud && desktopCloud.conflictCount > 0 ? ` (${desktopCloud.conflictCount})` : ''}
                    </span>
                  </button>
                )}
                {!onOpenDesktopCloud && (
                  <button
                    className={`mobile-menu-tile ${landscapeLocked ? 'active' : ''}`}
                    onClick={() => { void handleToggleLandscape(); }}
                  >
                    <Smartphone size={18} /> {landscapeLocked ? '解锁旋转' : '锁定横屏'}
                  </button>
                )}
                <button
                  className="mobile-menu-tile"
                  onClick={() => { setOverflowOpen(false); setModal('theme'); }}
                  data-testid="mobile-theme-modal-tile"
                >
                  <Palette size={18} />
                  {getPresetMeta(themePreset).name}
                </button>
                <button
                  className={`mobile-menu-tile ${hasAppUpdate || updateDownloading || updateReady ? 'active' : ''}`}
                  onClick={() => {
                    setOverflowOpen(false);
                    setModal('app-update');
                    if (!updateDownloading && !updateReady) {
                      void checkAppUpdate({ manual: true, openModalOnUpdate: false });
                    }
                  }}
                  data-testid="mobile-check-update-tile"
                >
                  <Download size={18} />
                  {updateDownloading
                    ? `后台下载 ${updateBadgeLabel}`
                    : updateReady
                      ? updateBadgeLabel
                      : hasAppUpdate
                        ? `新版本 v${appUpdateResult?.latestVersion}`
                        : '检查更新'}
                </button>
                <button
                  className="mobile-menu-tile"
                  onClick={() => { setOverflowOpen(false); setModal('settings'); }}
                  data-testid="mobile-settings-tile"
                >
                  <Settings size={18} /> 编辑器设置
                </button>
                <button
                  className="mobile-menu-tile"
                  onClick={() => { setOverflowOpen(false); setModal('palette'); }}
                >
                  <Command size={18} /> 命令面板
                </button>
                <button
                  className="mobile-menu-tile"
                  onClick={() => { setOverflowOpen(false); setModal('keymap'); }}
                >
                  <HelpCircle size={18} /> 快捷键
                </button>
              </div>

              <div style={{ padding: '0 4px 8px' }}>
                <ThemeSwitcherPanel compact />
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 4px', borderTop: '1px solid var(--border-subtle)', flexWrap: 'wrap' }}>
                <button className="btn btn-ghost-border" style={{ minHeight: 40 }} onClick={() => seekPlay(0)}>
                  <SkipBack size={14} /> 开头
                </button>
                <button className="btn btn-ghost-border" style={{ minHeight: 40 }} onClick={stopPlay} disabled={!playing && playCol === 0}>
                  <Square size={13} /> 停止
                </button>
                <button className={`btn ${loopEnabled ? 'btn-active' : 'btn-ghost-border'}`} style={{ minHeight: 40 }} onClick={toggleLoop}>
                  <Repeat size={14} /> 循环
                </button>
                <button className={`btn ${metronome ? 'btn-active' : 'btn-ghost-border'}`} style={{ minHeight: 40 }} onClick={toggleMetronome}>
                  <Timer size={14} /> 节拍器
                </button>
                <select
                  className="sel-compact"
                  style={{ height: 40, fontFamily: 'var(--font-mono)' }}
                  value={tempoScale}
                  onChange={(e) => setTempoScale(parseFloat(e.target.value))}
                >
                  {[0.5, 0.75, 0.9, 1.0, 1.15, 1.25, 1.5].map((v) => (
                    <option key={v} value={v}>
                      {v.toFixed(2).replace(/\.00$/, '')}×
                    </option>
                  ))}
                </select>
                {system?.soundFont.found && (
                  <button
                    className={`btn ${sfState.backend === 'spessasynth' ? 'btn-success' : 'btn-ghost-border'}`}
                    style={{ minHeight: 40 }}
                    onClick={() => {
                      if (sfState.backend === 'spessasynth') {
                        audioEngine.switchToWebAudio();
                        showToast('已切回零内存内置 WebAudio 合成器', 'info');
                      } else {
                        handleLoadSf();
                      }
                    }}
                  >
                    <Volume2 size={14} />
                    {sfState.backend === 'spessasynth'
                      ? 'SF3 (切回合成器)'
                      : sfState.backend === 'loading-sf3'
                      ? `加载 ${sfState.progress}%`
                      : '下载 Full SF3 (51MB)'}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-ghost-border"
                  style={{ minHeight: 40 }}
                  onClick={() => { setOverflowOpen(false); useStudioStore.getState().openArrangingTools('stems'); }}
                >
                  <Wand2 size={14} /> 编曲工具箱（分轨 / 扒谱 / 测速 / 调音器）
                </button>
                <button
                  type="button"
                  className="btn btn-ghost-border"
                  style={{ minHeight: 40 }}
                  onClick={() => { setOverflowOpen(false); setModal('vocal-synth'); }}
                >
                  <Mic2 size={14} /> 开源歌声合成 (DiffSinger)
                </button>
                {auth?.authEnabled && auth.authenticated && (
                  <button
                    className="btn btn-danger"
                    style={{ minHeight: 40, marginLeft: 'auto' }}
                    onClick={async () => {
                      setOverflowOpen(false);
                      await logoutAccount();
                    }}
                  >
                    <LogOut size={14} /> 退出
                  </button>
                )}
              </div>
            </div>
          </>
        )}
      </>
    );
  }

  return (
    <header className="topbar" data-topbar-tier={topBarTier}>
      {/* Left: Brand & File Actions */}
      <div className="topbar-group">
        <button className="btn btn-icon" onClick={toggleLeft} title="折叠/展开左侧边栏">
          <PanelLeft size={15} />
        </button>
        {!isNarrow && (
          <div className="brand-pill">
            <span className="brand-dot">T</span>
            <span>Tymp Studio</span>
          </div>
        )}
        <div className="file-badge" title={fileDisplayPath || filePath || '未打开文件'}>
          {saveBadge}{dirty && <span className="dirty-dot" title="有未保存改动" />}
          {fileIsExternal && <span className="badge badge-info" style={{ fontSize: 9, padding: '0 4px' }}>外部</span>}
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {filePath ? filePath.split('/').pop() : '未打开'}
          </span>
          {title && !isCompactMeta && (
            <span className="file-title-sub" style={{ color: 'var(--text-muted)', fontSize: 11 }}>· {title}</span>
          )}
        </div>
        <button className="btn btn-icon" onClick={() => setModal('new-score')} title="新建乐谱向导">
          <FilePlus2 size={15} />
        </button>
        <button className="btn btn-icon" onClick={onPickImport} title="导入 .tymp / .svp / MusicXML / MXL / MID / MSCZ">
          <Upload size={15} />
        </button>
        <button
          className={`btn btn-icon ${dirty ? 'btn-active' : ''}`}
          onClick={() => void saveCurrentFile('manual')}
          disabled={!filePath}
          title="保存 (Ctrl+S · 无损 .tymp)"
        >
          <Save size={15} />
        </button>
        {!isNarrow && <div className="divider-v" />}
        <button className="btn btn-icon" onClick={undo} disabled={undoLen === 0} title="撤销 (Ctrl+Z)">
          <Undo2 size={15} />
        </button>
        <button className="btn btn-icon" onClick={redo} disabled={redoLen === 0} title="重做 (Ctrl+Y)">
          <Redo2 size={15} />
        </button>
      </div>

      {/* Center: Transport Cluster */}
      <div className="transport-cluster">
        {!isNarrow && (
          <button className="btn btn-icon btn-sm" onClick={() => seekPlay(0)} title="回到开头">
            <SkipBack size={13} />
          </button>
        )}
        <button
          className={`btn btn-icon btn-sm ${playing ? 'btn-play-active' : ''}`}
          onClick={(e) => { (e.currentTarget as HTMLButtonElement).blur(); audioEngine.unlockFromGesture(); togglePlay(); useStudioStore.getState().requestGridFocus(); }}
          disabled={!ast}
          title={playing ? '暂停试听 (Alt+Space / F5)' : '实时试听 (Alt+Space / F5)'}
        >
          {playing ? <Pause size={14} /> : <Play size={14} />}
        </button>
        <button
          className="btn btn-icon btn-sm"
          onClick={stopPlay}
          disabled={!playing && playCol === 0}
          title={
            moveCursorOnStop
              ? playing
                ? '停止播放并将播放/编辑光标移至停止位置（再次点击归零）'
                : '回到第 1 小节起点'
              : '停止并回到起点'
          }
        >
          <Square size={12} />
        </button>
        {!isNarrow && (
          <button
            className={`btn btn-icon btn-sm ${loopEnabled ? 'btn-active' : ''}`}
            onClick={toggleLoop}
            title="区间循环 (右键网格可设区间)"
          >
            <Repeat size={13} />
          </button>
        )}
        <span className="transport-readout">
          M{String(mb.measure).padStart(2, '0')}.{mb.beat} / {formatSec(playSec)}
        </span>
        <select
          className="sel-compact"
          style={{ height: 22, border: 'none', background: 'transparent', padding: '0 4px', fontFamily: 'var(--font-mono)' }}
          value={tempoScale}
          onChange={(e) => setTempoScale(parseFloat(e.target.value))}
          title="播放倍速"
        >
          {[0.5, 0.75, 0.9, 1.0, 1.15, 1.25, 1.5].map((v) => (
            <option key={v} value={v}>
              {v.toFixed(2).replace(/\.00$/, '')}×
            </option>
          ))}
        </select>
        {!isNarrow && (
          <button
            className={`btn btn-icon btn-sm ${metronome ? 'btn-active' : ''}`}
            onClick={toggleMetronome}
            title="节拍器"
          >
            <Timer size={13} />
          </button>
        )}
        {!isNarrow && system?.soundFont.found && (
          <button
            className={`btn btn-sm ${sfState.backend === 'spessasynth' ? 'btn-success' : ''}`}
            style={{ height: 22, fontSize: 10.5, padding: '0 6px' }}
            onClick={handleLoadSf}
            title={
              sfState.backend === 'spessasynth'
                ? '正在使用 SpessaSynth + MS Basic.sf3'
                : sfState.error || '点击加载 MS Basic.sf3（51 MB，自动浏览器持久化缓存）'
            }
          >
            <Volume2 size={11} />
            {sfState.backend === 'spessasynth'
              ? 'SF3'
              : sfState.backend === 'loading-sf3'
              ? `SF3 ${sfState.progress}%`
              : isCompactMeta
              ? 'SF3'
              : '加载SF3'}
          </button>
        )}
      </div>

      {/* Right: Mode capsule / Desktop Cloud, Export, SV2, Mixer, AI, overflow menu */}
      <div className="topbar-group">
        {engineMode && onOpenServerPair && (
          <button
            type="button"
            className={`mode-capsule ${engineMode}`}
            onClick={onOpenServerPair}
            title="切换运行模式（Hybrid 在线同步 / Remote 远端直连 / Offline 纯离线）与管理服务器节点"
            data-testid="mode-capsule-btn"
          >
            {engineMode === 'hybrid' ? '🟢' : engineMode === 'remote' ? '🌐' : '✈️'}
            {!isIconOnlyAction && <span>{modeLabel}</span>}
            {pendingSyncCount > 0 && <span className="mode-capsule-badge">{pendingSyncCount}</span>}
          </button>
        )}
        {onOpenDesktopCloud && (
          <button
            type="button"
            className={`btn btn-ghost-border ${isIconOnlyAction && !(desktopCloud && desktopCloud.conflictCount > 0) ? 'btn-icon' : ''} ${desktopCloud?.connected && desktopCloud.enabled ? 'btn-active' : ''}`}
            onClick={onOpenDesktopCloud}
            title={
              desktopCloud?.sessionExpired && !desktopCloud.connected
                ? '云端登录已过期，已自动退出，点击重新登录'
                : desktopCloud?.connected
                ? `云同步${desktopCloud.enabled ? '已启用' : '已暂停'} · @${desktopCloud.username || 'admin'} · ${desktopCloud.serverUrl || ''}`
                : '桌面端可选云同步：连接 https://xingxu-fz.fun 与手机端双向同步乐谱'
            }
            data-testid="desktop-cloud-btn"
            style={{ gap: 5 }}
          >
            {desktopCloud?.connected && desktopCloud.enabled ? (
              <Cloud size={13} color="var(--success)" />
            ) : (
              <CloudOff size={13} color={desktopCloud?.sessionExpired && !desktopCloud.connected ? 'var(--warn)' : undefined} />
            )}
            {!isIconOnlyAction && (
              <span style={{ maxWidth: 88, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {desktopCloud?.sessionExpired && !desktopCloud.connected
                  ? '登录过期'
                  : desktopCloud?.connected
                  ? desktopCloud.username
                    ? `@${desktopCloud.username}`
                    : '云端'
                  : '云同步'}
              </span>
            )}
            {desktopCloud && desktopCloud.conflictCount > 0 && (
              <span className="mode-capsule-badge" style={{ background: 'var(--warn)', color: '#111' }}>
                {desktopCloud.conflictCount}
              </span>
            )}
          </button>
        )}
        <button
          className={`btn btn-ghost-border ${isIconOnlyAction ? 'btn-icon' : ''}`}
          onClick={() => setModal('export')}
          disabled={!filePath}
          title="导出 11 种格式（含纯 C99 SV2 .svp / MusicXML / PDF / 简谱 / MIDI / WAV）"
        >
          <Download size={13} />
          {!isIconOnlyAction && <span>导出</span>}
        </button>
        {!isTight && (
          <button
            className="btn btn-ghost-border"
            onClick={() => setModal('sv2-push')}
            disabled={!filePath}
            title="实时推送主唱/和声至 Synthesizer V Studio 2 Pro"
          >
            <Mic2 size={13} /> SV2
          </button>
        )}
        {!isTight && (
          <button
            className="btn"
            onClick={() => useStudioStore.getState().openArrangingTools('stems')}
            title="编曲小工具箱（提取主唱/和声/分轨 · 音频转音符组 · 拍号曲速测速 · 实时调音器）"
            data-testid="topbar-arranging-tools-btn"
          >
            <Wand2 size={13} /> 工具箱
          </button>
        )}
        {!isTight && (
          <button
            className="btn"
            onClick={() => setModal('vocal-synth')}
            title="开源歌声合成试听 (DiffSinger ONNX / 离线共振峰) 与声库管理"
          >
            <Mic2 size={13} />{' '}
            {(() => {
              const vals = Object.entries(meta.vocalEngineByVoice ?? {});
              const ds = vals.find(([, v]) => v === 'diffsinger');
              if (ds) {
                const sid = meta.vocalSingerByVoice?.[ds[0]] || 'CHiAKi';
                return sid.includes('qixuan') ? '绮萱' : sid.includes('chiaki') ? 'CHiAKi' : 'DiffSinger';
              }
              if (vals.some(([, v]) => v === 'formant')) return '离线人声';
              return '歌声';
            })()}
          </button>
        )}
        <button
          className={`btn btn-icon ${bottomTab ? 'btn-active' : ''}`}
          onClick={() => setBottomTab(bottomTab ?? 'mixer')}
          title="混音台 / 简谱 / 五线谱 / 诊断"
        >
          <Sliders size={14} />
        </button>
        <button
          className={`btn ${rightTab === 'ai' ? 'btn-active' : ''}`}
          onClick={() => setRightTab('ai')}
          title="Antigravity AI 编曲助手"
        >
          <Sparkles size={13} /> AI
        </button>
        {!isTight && (
          <>
            <button className="btn btn-icon" onClick={() => setModal('palette')} title="命令面板 (Ctrl+K)">
              <Command size={14} />
            </button>
            <button
              className="btn btn-icon"
              onClick={toggleTheme}
              title={theme === 'dark' ? '一键切至日间模式' : '一键切至夜间模式'}
            >
              {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
            </button>
            <button
              className="btn btn-icon"
              onClick={() => setModal('theme')}
              title={`外观主题（当前：${getPresetMeta(themePreset).name}）`}
            >
              <Palette size={14} />
            </button>
            <button
              className="btn btn-icon"
              onClick={() => setModal('settings')}
              title="编辑器设置（删音联动、跳拍预设等）"
              data-testid="topbar-settings-btn"
            >
              <Settings size={14} />
            </button>
            <button
              className={`btn ${updateReady ? 'btn-success btn-sm' : hasAppUpdate || updateDownloading ? 'btn-primary btn-sm' : 'btn-icon'}`}
              onClick={() => {
                setModal('app-update');
                if (!updateDownloading && !updateReady) {
                  void checkAppUpdate({ manual: true, openModalOnUpdate: false });
                }
              }}
              title={
                updateDownloading
                  ? `后台更新下载中 (${updateBadgeLabel})，点击查看`
                  : updateReady
                    ? `新版本 ${updateBadgeLabel}，点击安装`
                    : hasAppUpdate
                      ? `发现新版本 v${appUpdateResult?.latestVersion}，点击查看更新`
                      : '检查应用更新'
              }
              data-testid="topbar-check-update-btn"
            >
              <Download size={14} />
              {(updateDownloading || updateReady || hasAppUpdate) && <span>{updateBadgeLabel}</span>}
            </button>
            <button className="btn btn-icon" onClick={() => setModal('keymap')} title="快捷键指南">
              <HelpCircle size={14} />
            </button>
            {auth?.authEnabled && auth.authenticated && (
              <button
                className="btn btn-icon"
                onClick={async () => {
                  await logoutAccount();
                }}
                title="退出登录"
              >
                <LogOut size={14} />
              </button>
            )}
          </>
        )}
        {isTight && (
          <div ref={desktopMenuRef} style={{ position: 'relative', flexShrink: 0 }}>
            <button
              type="button"
              className={`btn btn-icon ${desktopOverflowOpen ? 'btn-active' : ''}`}
              onClick={() => setDesktopOverflowOpen((v) => !v)}
              title="更多操作（SV2 / 主题 / 命令面板 / 快捷键）"
              aria-label="更多操作"
              aria-expanded={desktopOverflowOpen}
              data-testid="desktop-overflow-btn"
            >
              <MoreHorizontal size={15} />
            </button>
            {desktopOverflowOpen && (
              <div
                className="floating-pop desktop-overflow-pop"
                role="menu"
                data-testid="desktop-overflow-menu"
              >
                {isNarrow && (
                  <>
                    <div className="desktop-overflow-section">播放控制</div>
                    <button
                      type="button"
                      className="desktop-overflow-item"
                      onClick={() => { seekPlay(0); setDesktopOverflowOpen(false); }}
                    >
                      <SkipBack size={13} /> <span>回到开头</span>
                    </button>
                    <button
                      type="button"
                      className={`desktop-overflow-item ${loopEnabled ? 'active' : ''}`}
                      onClick={() => { toggleLoop(); }}
                    >
                      <Repeat size={13} /> <span>区间循环</span>
                      <span className="desktop-overflow-hint">{loopEnabled ? '开' : '关'}</span>
                    </button>
                    <button
                      type="button"
                      className={`desktop-overflow-item ${metronome ? 'active' : ''}`}
                      onClick={() => { toggleMetronome(); }}
                    >
                      <Timer size={13} /> <span>节拍器</span>
                      <span className="desktop-overflow-hint">{metronome ? '开' : '关'}</span>
                    </button>
                    {system?.soundFont.found && (
                      <button
                        type="button"
                        className={`desktop-overflow-item ${sfState.backend === 'spessasynth' ? 'active' : ''}`}
                        onClick={() => { handleLoadSf(); setDesktopOverflowOpen(false); }}
                      >
                        <Volume2 size={13} />
                        <span>
                          {sfState.backend === 'spessasynth'
                            ? 'SF3 音色库已就绪'
                            : sfState.backend === 'loading-sf3'
                            ? `加载 SF3 ${sfState.progress}%`
                            : '加载 MS Basic.sf3'}
                        </span>
                      </button>
                    )}
                    <div className="desktop-overflow-sep" />
                  </>
                )}
                <button
                  type="button"
                  className="desktop-overflow-item"
                  disabled={!filePath}
                  onClick={() => { setDesktopOverflowOpen(false); setModal('sv2-push'); }}
                >
                  <Mic2 size={13} /> <span>SV2 实时推轨</span>
                </button>
                <button
                  type="button"
                  className="desktop-overflow-item"
                  onClick={() => { setDesktopOverflowOpen(false); setModal('palette'); }}
                >
                  <Command size={13} /> <span>命令面板</span>
                  <span className="desktop-overflow-hint">Ctrl+K</span>
                </button>
                <button
                  type="button"
                  className="desktop-overflow-item"
                  onClick={() => { toggleTheme(); setDesktopOverflowOpen(false); }}
                >
                  {theme === 'dark' ? <Sun size={13} /> : <Moon size={13} />}
                  <span>{theme === 'dark' ? '切至日间模式' : '切至夜间模式'}</span>
                </button>
                <button
                  type="button"
                  className="desktop-overflow-item"
                  onClick={() => { setDesktopOverflowOpen(false); setModal('theme'); }}
                >
                  <Palette size={13} /> <span>外观主题</span>
                  <span className="desktop-overflow-hint">{getPresetMeta(themePreset).name}</span>
                </button>
                <button
                  type="button"
                  className="desktop-overflow-item"
                  onClick={() => { setDesktopOverflowOpen(false); setModal('settings'); }}
                  data-testid="desktop-overflow-settings"
                >
                  <Settings size={13} /> <span>编辑器设置</span>
                </button>
                <button
                  type="button"
                  className={`desktop-overflow-item ${hasAppUpdate || updateDownloading || updateReady ? 'active' : ''}`}
                  onClick={() => {
                    setDesktopOverflowOpen(false);
                    setModal('app-update');
                    if (!updateDownloading && !updateReady) {
                      void checkAppUpdate({ manual: true, openModalOnUpdate: false });
                    }
                  }}
                  data-testid="desktop-overflow-update"
                >
                  <Download size={13} /> <span>{updateDownloading ? '后台下载中' : updateReady ? '安装更新' : '检查更新'}</span>
                  {(updateDownloading || updateReady || hasAppUpdate) && (
                    <span className="desktop-overflow-hint">{updateBadgeLabel}</span>
                  )}
                </button>
                <button
                  type="button"
                  className="desktop-overflow-item"
                  onClick={() => { setDesktopOverflowOpen(false); setModal('keymap'); }}
                >
                  <HelpCircle size={13} /> <span>快捷键指南</span>
                </button>
                  <button
                    type="button"
                    className="desktop-overflow-item"
                    onClick={() => { setDesktopOverflowOpen(false); useStudioStore.getState().openArrangingTools('stems'); }}
                  >
                    <Wand2 size={13} /> <span>编曲工具箱（分轨/扒谱/测速/调音器）</span>
                  </button>
                  <button
                    type="button"
                    className="desktop-overflow-item"
                    onClick={() => { setDesktopOverflowOpen(false); setModal('vocal-synth'); }}
                  >
                    <Mic2 size={13} /> <span>开源歌声合成 (DiffSinger)</span>
                  </button>
                  {auth?.authEnabled && auth.authenticated && (
                  <>
                    <div className="desktop-overflow-sep" />
                    <button
                      type="button"
                      className="desktop-overflow-item danger"
                      onClick={async () => {
                        setDesktopOverflowOpen(false);
                        await logoutAccount();
                      }}
                    >
                      <LogOut size={13} /> <span>退出登录</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </header>
  );
};
