import React, { useEffect, useState } from 'react';
import {
  Command,
  Download,
  FilePlus2,
  HelpCircle,
  LogOut,
  Mic2,
  Moon,
  Pause,
  Play,
  Redo2,
  Repeat,
  Save,
  SkipBack,
  Sliders,
  Sparkles,
  Square,
  Sun,
  Timer,
  Undo2,
  Upload,
  Volume2,
  PanelLeft,
} from 'lucide-react';
import { api } from '../api/client';
import { audioEngine } from '../audio/AudioEngine';
import { colToMeasureBeat } from '../editor/beatNavigation';
import { useStudioStore } from '../store/studioStore';

function formatSec(sec: number): string {
  const s = Math.max(0, sec);
  const mm = Math.floor(s / 60);
  const ss = Math.floor(s % 60);
  const tenths = Math.floor((s - Math.floor(s)) * 10);
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${tenths}`;
}

export const TopBar: React.FC<{ onPickImport: () => void }> = ({ onPickImport }) => {
  const filePath = useStudioStore((s) => s.filePath);
  const dirty = useStudioStore((s) => s.dirty);
  const ast = useStudioStore((s) => s.ast);
  const auth = useStudioStore((s) => s.auth);
  const system = useStudioStore((s) => s.system);
  const undoLen = useStudioStore((s) => s.undoStack.length);
  const redoLen = useStudioStore((s) => s.redoStack.length);
  const playing = useStudioStore((s) => s.playing);
  const playCol = useStudioStore((s) => s.playCol);
  const playSec = useStudioStore((s) => s.playSec);
  const tempoScale = useStudioStore((s) => s.tempoScale);
  const loopEnabled = useStudioStore((s) => s.loopEnabled);
  const metronome = useStudioStore((s) => s.metronome);
  const theme = useStudioStore((s) => s.theme);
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
  const setRightTab = useStudioStore((s) => s.setRightTab);
  const setBottomTab = useStudioStore((s) => s.setBottomTab);
  const refreshAuth = useStudioStore((s) => s.refreshAuth);
  const showToast = useStudioStore((s) => s.showToast);

  const [sfState, setSfState] = useState(() => audioEngine.getStatus());
  useEffect(() => audioEngine.onStatus(() => setSfState(audioEngine.getStatus())), []);

  const mb = colToMeasureBeat(ast, 0, Math.floor(playCol));
  const title = ast?.works?.[0]?.title;

  return (
    <header className="topbar">
      {/* Left: Brand & File Actions */}
      <div className="topbar-group">
        <button className="btn btn-icon" onClick={toggleLeft} title="折叠/展开左侧边栏">
          <PanelLeft size={15} />
        </button>
        <div className="brand-pill">
          <span className="brand-dot">T</span>
          <span>Tymp Studio</span>
        </div>
        <div className="file-badge" title={filePath || '未打开文件'}>
          {dirty && <span className="dirty-dot" title="有未保存改动" />}
          <span>{filePath ? filePath.split('/').pop() : '未打开'}</span>
          {title && <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>· {title}</span>}
        </div>
        <button className="btn btn-icon" onClick={() => setModal('new-score')} title="新建乐谱向导">
          <FilePlus2 size={15} />
        </button>
        <button className="btn btn-icon" onClick={onPickImport} title="导入 MusicXML / MXL / MID / MSCZ">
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
        <div className="divider-v" />
        <button className="btn btn-icon" onClick={undo} disabled={undoLen === 0} title="撤销 (Ctrl+Z)">
          <Undo2 size={15} />
        </button>
        <button className="btn btn-icon" onClick={redo} disabled={redoLen === 0} title="重做 (Ctrl+Y)">
          <Redo2 size={15} />
        </button>
      </div>

      {/* Center: Transport Cluster */}
      <div className="transport-cluster">
        <button className="btn btn-icon btn-sm" onClick={() => seekPlay(0)} title="回到开头">
          <SkipBack size={13} />
        </button>
        <button
          className={`btn btn-icon btn-sm ${playing ? 'btn-play-active' : ''}`}
          onClick={() => togglePlay()}
          disabled={!ast}
          title={playing ? '暂停试听' : '实时试听'}
        >
          {playing ? <Pause size={14} /> : <Play size={14} />}
        </button>
        <button className="btn btn-icon btn-sm" onClick={stopPlay} disabled={!playing && playCol === 0} title="停止">
          <Square size={12} />
        </button>
        <button
          className={`btn btn-icon btn-sm ${loopEnabled ? 'btn-active' : ''}`}
          onClick={toggleLoop}
          title="区间循环 (右键网格可设区间)"
        >
          <Repeat size={13} />
        </button>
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
        <button
          className={`btn btn-icon btn-sm ${metronome ? 'btn-active' : ''}`}
          onClick={toggleMetronome}
          title="节拍器"
        >
          <Timer size={13} />
        </button>
        {system?.soundFont.found && (
          <button
            className={`btn btn-sm ${sfState.backend === 'spessasynth' ? 'btn-success' : ''}`}
            style={{ height: 22, fontSize: 10.5, padding: '0 6px' }}
            onClick={() => {
              if (sfState.backend === 'spessasynth') {
                showToast('MS Basic.sf3 高品质音色库已就绪', 'success');
              } else {
                showToast('正在后台流式加载 MS Basic.sf3（加载期间内置合成器可用）', 'info');
                void audioEngine.loadSoundFont('/api/v1/audio/soundfont');
              }
            }}
            title={
              sfState.backend === 'spessasynth'
                ? '正在使用 SpessaSynth + MS Basic.sf3'
                : sfState.error || '点击加载 MS Basic.sf3（51 MB，自动浏览器缓存）'
            }
          >
            <Volume2 size={11} />
            {sfState.backend === 'spessasynth'
              ? 'SF3'
              : sfState.backend === 'loading-sf3'
              ? `SF3 ${sfState.progress}%`
              : '加载SF3'}
          </button>
        )}
      </div>

      {/* Right: Export, SV2, Mixer, AI, Theme, Palette */}
      <div className="topbar-group">
        <button
          className="btn btn-ghost-border"
          onClick={() => setModal('export')}
          disabled={!filePath}
          title="导出 11 种格式（含纯 C99 SV2 .svp / MusicXML / PDF / 简谱 / MIDI / WAV）"
        >
          <Download size={13} /> 导出
        </button>
        <button
          className="btn btn-ghost-border"
          onClick={() => setModal('sv2-push')}
          disabled={!filePath}
          title="实时推送主唱/和声至 Synthesizer V Studio 2 Pro"
        >
          <Mic2 size={13} /> SV2
        </button>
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
        <button className="btn btn-icon" onClick={() => setModal('palette')} title="命令面板 (Ctrl+K)">
          <Command size={14} />
        </button>
        <button className="btn btn-icon" onClick={toggleTheme} title="切换 Dark Studio / Light Engraving 主题">
          {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
        </button>
        <button className="btn btn-icon" onClick={() => setModal('keymap')} title="快捷键指南">
          <HelpCircle size={14} />
        </button>
        {auth?.authEnabled && auth.authenticated && (
          <button
            className="btn btn-icon"
            onClick={async () => {
              await api.logout();
              await refreshAuth();
            }}
            title="退出登录"
          >
            <LogOut size={14} />
          </button>
        )}
      </div>
    </header>
  );
};
