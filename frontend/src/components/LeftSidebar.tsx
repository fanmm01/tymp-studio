import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  FileMusic,
  Folder,
  FolderOpen,
  Hash,
  History,
  Layers,
  Moon,
  Music2,
  Palette,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sun,
  Trash2,
  Upload,
  Volume2,
} from 'lucide-react';
import { api, engineController, isWailsDesktop } from '../api/client';
import { canUseAndroidSafWorkspace } from '../platform/mobileBridge';
import type { SnapshotInfo } from '../api/types';
import { audioEngine } from '../audio/AudioEngine';
import {
  CHORD_CATALOG,
  CHORD_CATEGORY_META,
  CHORD_ROOTS_FLAT,
  CHORD_ROOTS_SHARP,
  COMMON_GUITAR_VOICINGS,
  parseChordToMidi,
  type ChordCategory,
} from '../editor/chordCatalog';
import { detectHeadWidth, splitDocLines } from '../editor/documentModel';
import { diatonicChordsForKey } from '../intellisense/providers';
import { getPresetMeta, themeModeLabel } from '../themes/themeCatalog';
import { useStudioStore } from '../store/studioStore';
import { FretboardSvg } from './AutocompletePopup';

export const LeftSidebar: React.FC<{ onPickImport: () => void; width?: number }> = ({
  onPickImport,
  width,
}) => {
  const leftTab = useStudioStore((s) => s.leftTab);
  const files = useStudioStore((s) => s.files);
  const filePath = useStudioStore((s) => s.filePath);
  const content = useStudioStore((s) => s.content);
  const ast = useStudioStore((s) => s.ast);
  const system = useStudioStore((s) => s.system);
  const caret = useStudioStore((s) => s.caret);

  const setLeftTab = useStudioStore((s) => s.setLeftTab);
  const refreshFiles = useStudioStore((s) => s.refreshFiles);
  const openFile = useStudioStore((s) => s.openFile);
  const guardUnsavedChanges = useStudioStore((s) => s.guardUnsavedChanges);
  const clearActiveDocument = useStudioStore((s) => s.clearActiveDocument);
  const switchWorkspaceDesktop = useStudioStore((s) => s.switchWorkspaceDesktop);
  const openExternalTympDesktop = useStudioStore((s) => s.openExternalTympDesktop);
  const recentExternalFiles = useStudioStore((s) => s.recentExternalFiles);
  const pickMobileWorkspace = useStudioStore((s) => s.pickMobileWorkspace);
  const clearMobileWorkspace = useStudioStore((s) => s.clearMobileWorkspace);
  const setCaret = useStudioStore((s) => s.setCaret);
  const expandGroup = useStudioStore((s) => s.expandGroup);
  const requestGridFocus = useStudioStore((s) => s.requestGridFocus);
  const setModal = useStudioStore((s) => s.setModal);
  const theme = useStudioStore((s) => s.theme);
  const themeMode = useStudioStore((s) => s.themeMode);
  const themePreset = useStudioStore((s) => s.themePreset);
  const toggleTheme = useStudioStore((s) => s.toggleTheme);
  const commitTransaction = useStudioStore((s) => s.commitTransaction);
  const showToast = useStudioStore((s) => s.showToast);

  const [snaps, setSnaps] = useState<SnapshotInfo[]>([]);
  const [showSnaps, setShowSnaps] = useState(false);
  const [fileQuery, setFileQuery] = useState('');
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});
  const [chordRoot, setChordRoot] = useState('C');
  const [chordCat, setChordCat] = useState<ChordCategory>('seventh');
  const [chordSlashBass, setChordSlashBass] = useState('');

  const visibleFileGroups = useMemo(() => {
    const q = fileQuery.trim().toLowerCase();
    const matched = files.filter((f) => {
      if (f.isDir) return false;
      if (!q) return true;
      return f.path.toLowerCase().includes(q) || f.name.toLowerCase().includes(q);
    });
    const rootFiles: typeof matched = [];
    const folders = new Map<string, typeof matched>();
    for (const f of matched) {
      const norm = f.path.replace(/\\/g, '/');
      const slash = norm.lastIndexOf('/');
      if (slash > 0) {
        const dir = norm.slice(0, slash);
        const arr = folders.get(dir) ?? [];
        arr.push(f);
        folders.set(dir, arr);
      } else {
        rootFiles.push(f);
      }
    }
    return {
      rootFiles,
      folders: [...folders.entries()].sort((a, b) => a[0].localeCompare(b[0])),
    };
  }, [files, fileQuery]);

  useEffect(() => {
    if (!showSnaps || !filePath) return;
    let alive = true;
    void api
      .listSnapshots(filePath)
      .then((list) => {
        if (alive) setSnaps(list);
      })
      .catch(() => {
        if (alive) setSnaps([]);
      });
    return () => {
      alive = false;
    };
  }, [showSnaps, filePath]);

  const insertAtCaret = async (text: string, targetLine?: number) => {
    const lines = splitDocLines(content).lines;
    const hw = ast && ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);
    const ln = targetLine ?? caret.line;
    await commitTransaction({
      label: `插入 ${text}`,
      ops: [{ kind: 'splice_music', line: ln, start: caret.col, deleteCount: 0, insert: text, headWidth: hw }],
      prevCaret: caret,
      nextCaret: { line: ln, col: caret.col + text.length },
    });
  };

  const seg0 = ast?.timeSegs?.[0];
  const diatList = [...diatonicChordsForKey(seg0?.fifths ?? 0, seg0?.isMinor ?? false)];
  const chordLine = ast?.rows.find((r) => r.role === 'chord')?.line;

  return (
    <aside className="sidebar" style={width ? { width } : undefined}>
      <div className="tab-strip">
        <button className={`tab-btn ${leftTab === 'files' ? 'active' : ''}`} onClick={() => setLeftTab('files')}>
          <Folder size={12} /> 文件
        </button>
        <button className={`tab-btn ${leftTab === 'outline' ? 'active' : ''}`} onClick={() => setLeftTab('outline')}>
          <Layers size={12} /> 大纲
        </button>
        <button className={`tab-btn ${leftTab === 'marks' ? 'active' : ''}`} onClick={() => setLeftTab('marks')}>
          <Hash size={12} /> 标记
        </button>
        <button className={`tab-btn ${leftTab === 'chords' ? 'active' : ''}`} onClick={() => setLeftTab('chords')}>
          <Music2 size={12} /> 和弦
        </button>
      </div>

      <div className="panel-scroll">
        {leftTab === 'files' && (
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
              <span
                style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                title={system?.workspaceRoot || 'Workspace'}
              >
                {system?.workspaceRoot ? system.workspaceRoot.split(/[/\\]/).pop() || 'Workspace' : 'Workspace'}
              </span>
              <div style={{ display: 'flex', gap: 2 }}>
                {isWailsDesktop() && (
                  <>
                    <button
                      className="btn btn-icon btn-sm"
                      onClick={() => void openExternalTympDesktop()}
                      title="打开任意本地 .tymp 文件（原地编辑，不复制到工作区 · Ctrl+O）"
                    >
                      <FileCode2 size={12} />
                    </button>
                    <button
                      className="btn btn-icon btn-sm"
                      onClick={() => void switchWorkspaceDesktop()}
                      title="打开本地文件夹（切换工作区根目录，原地编辑无需复制）"
                    >
                      <FolderOpen size={12} />
                    </button>
                  </>
                )}
                {!isWailsDesktop() && canUseAndroidSafWorkspace() && engineController.getMode() === 'offline' && (
                  <>
                    <button
                      className="btn btn-icon btn-sm"
                      onClick={() => void pickMobileWorkspace()}
                      title="选择自定义本地工作区文件夹（Android SAF 持久化读写）"
                    >
                      <FolderOpen size={12} />
                    </button>
                    {system?.workspaceRoot?.startsWith('saf://') && (
                      <button
                        className="btn btn-icon btn-sm"
                        onClick={() => void clearMobileWorkspace()}
                        title="恢复默认内置工作区目录"
                      >
                        <RotateCcw size={11} />
                      </button>
                    )}
                  </>
                )}
                <button className="btn btn-icon btn-sm" onClick={() => setModal('new-score')} title="新建乐谱">
                  <Plus size={12} />
                </button>
                <button className="btn btn-icon btn-sm" onClick={onPickImport} title="导入文件到当前工作区">
                  <Upload size={12} />
                </button>
                <button className="btn btn-icon btn-sm" onClick={() => void refreshFiles()} title="刷新">
                  <RefreshCw size={12} />
                </button>
              </div>
            </div>

            <div style={{ position: 'relative', marginBottom: 6 }}>
              <Search
                size={12}
                style={{
                  position: 'absolute',
                  left: 7,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--text-muted)',
                  pointerEvents: 'none',
                }}
              />
              <input
                value={fileQuery}
                onChange={(e) => setFileQuery(e.target.value)}
                placeholder="筛选工作区乐谱 / 子目录…"
                style={{ width: '100%', paddingLeft: 24, fontSize: 11.5, height: 26 }}
              />
            </div>

            {visibleFileGroups.folders.map(([dir, items]) => {
              const isCol = Boolean(collapsedDirs[dir]) && !fileQuery.trim();
              return (
                <div key={dir} style={{ marginBottom: 4 }}>
                  <div
                    className="tree-item"
                    onClick={() => setCollapsedDirs((prev) => ({ ...prev, [dir]: !prev[dir] }))}
                    style={{ fontWeight: 600, fontSize: 11.5, color: 'var(--text-secondary)' }}
                  >
                    {isCol ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                    <Folder size={12} color="var(--accent-2)" />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{dir}</span>
                    <span className="badge badge-info" style={{ marginLeft: 'auto', fontSize: 9.5 }}>
                      {items.length}
                    </span>
                  </div>
                  {!isCol && (
                    <div style={{ paddingLeft: 14 }}>
                      {items.map((f) => (
                        <div
                          key={f.path}
                          className={`tree-item ${f.path === filePath ? 'active' : ''}`}
                          onClick={() => void openFile(f.path)}
                          style={{ justifyContent: 'space-between' }}
                        >
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                            <FileMusic size={13} color={f.isScore ? 'var(--accent)' : undefined} />
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
                            {f.size === 0 && <span className="badge badge-warn" style={{ fontSize: 9, padding: '0 3px' }}>空</span>}
                          </span>
                          <button
                            className="btn btn-icon btn-sm"
                            style={{ width: 20, height: 20, opacity: 0.55 }}
                            title="删除文件"
                            onClick={async (e) => {
                              e.stopPropagation();
                              if (!confirm(`确定删除 ${f.name}？`)) return;
                              await api.deleteFile(f.path);
                              if (f.path === filePath) clearActiveDocument();
                              await refreshFiles();
                              showToast(`已删除 ${f.name}`, 'info');
                            }}
                          >
                            <Trash2 size={11} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}

            {visibleFileGroups.rootFiles.map((f) => (
              <div
                key={f.path}
                className={`tree-item ${f.path === filePath ? 'active' : ''}`}
                onClick={() => !f.isDir && void openFile(f.path)}
                style={{ justifyContent: 'space-between' }}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  {f.isDir ? <Folder size={13} /> : <FileMusic size={13} color={f.isScore ? 'var(--accent)' : undefined} />}
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
                  {!f.isDir && f.size === 0 && (
                    <span className="badge badge-warn" style={{ fontSize: 9, padding: '0 3px' }}>空</span>
                  )}
                </span>
                {!f.isDir && (
                  <button
                    className="btn btn-icon btn-sm"
                    style={{ width: 20, height: 20, opacity: 0.55 }}
                    title="删除文件"
                    onClick={async (e) => {
                      e.stopPropagation();
                      if (!confirm(`确定删除 ${f.name}？`)) return;
                      await api.deleteFile(f.path);
                      if (f.path === filePath) clearActiveDocument();
                      await refreshFiles();
                      showToast(`已删除 ${f.name}`, 'info');
                    }}
                  >
                    <Trash2 size={11} />
                  </button>
                )}
              </div>
            ))}

            {isWailsDesktop() && recentExternalFiles.length > 0 && (
              <div style={{ marginTop: 10, borderTop: '1px solid var(--border-subtle)', paddingTop: 8 }}>
                <div style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 4, textTransform: 'uppercase' }}>
                  外部 .tymp（原地编辑）
                </div>
                {recentExternalFiles.slice(0, 8).map((ext) => (
                  <div
                    key={ext.handle}
                    className={`tree-item ${ext.handle === filePath ? 'active' : ''}`}
                    onClick={() => void openFile(ext.handle)}
                    title={ext.absPath}
                    style={{ justifyContent: 'space-between', opacity: ext.exists ? 1 : 0.5 }}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                      <FileCode2 size={12} color="var(--accent-2)" />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{ext.name}</span>
                    </span>
                    <span className="badge badge-info" style={{ fontSize: 9, padding: '0 4px' }}>外部</span>
                  </div>
                ))}
              </div>
            )}

            {filePath && (
              <div style={{ marginTop: 14, borderTop: '1px solid var(--border-subtle)', paddingTop: 8 }}>
                <div style={{ display: 'flex', gap: 4 }}>
                  <button
                    className="btn btn-sm"
                    style={{ flex: 1, justifyContent: 'space-between' }}
                    onClick={() => setShowSnaps((v) => !v)}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <History size={12} /> 历史快照
                    </span>
                    <span style={{ fontSize: 10 }}>{showSnaps ? '▾' : '▸'}</span>
                  </button>
                  <button
                    className="btn btn-sm btn-ghost-border"
                    onClick={() => setModal('snapshots')}
                    title="打开可视化版本历史时间线与逐行差异对比"
                  >
                    Diff
                  </button>
                </div>
                {showSnaps && (
                  <div style={{ marginTop: 4, display: 'flex', flexDirection: 'column', gap: 3 }}>
                    {snaps.length === 0 && (
                      <div style={{ fontSize: 11, color: 'var(--text-muted)', padding: '4px 8px' }}>暂无历史快照</div>
                    )}
                    {snaps.slice(0, 12).map((sp) => (
                      <div
                        key={sp.id}
                        className="tree-item"
                        style={{ justifyContent: 'space-between', fontSize: 11 }}
                        onClick={async () => {
                          if (useStudioStore.getState().dirty) {
                            const ok = await guardUnsavedChanges(`恢复快照 ${sp.id}`);
                            if (!ok) return;
                          } else if (!confirm(`确定恢复快照 ${sp.id}？`)) {
                            return;
                          }
                          await api.restoreSnapshot(filePath, sp.id);
                          await openFile(filePath, { force: true });
                          showToast('已恢复历史快照', 'success');
                        }}
                      >
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {sp.reason || 'save'} · {sp.created.slice(11, 19)}
                        </span>
                        <span className="badge badge-info">恢复</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {leftTab === 'outline' && (
          <div>
            <div style={{ display: 'flex', gap: 4, marginBottom: 8 }}>
              <button className="btn btn-sm btn-ghost-border" style={{ flex: 1 }} onClick={() => setModal('add-track')}>
                + 声部/段落
              </button>
              <button className="btn btn-sm btn-ghost-border" style={{ flex: 1 }} onClick={() => setModal('remeter')}>
                重排拍号
              </button>
            </div>
            {ast?.works.map((w) => (
              <div key={w.index} style={{ marginBottom: 10 }}>
                <div style={{ fontSize: 11.5, fontWeight: 700, padding: '2px 4px', color: 'var(--text-primary)' }}>
                  {w.title || `Work #${w.index + 1}`}{' '}
                  <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>({w.maxMeasure} 小节)</span>
                </div>
                {[...ast.voices]
                  .filter((v) => v.workIdx === w.index)
                  .sort((a, b) => a.line - b.line)
                  .map((v) => (
                    <div
                      key={`${v.index}-${v.line}`}
                      className={`tree-item ${caret.line === v.line ? 'active' : ''}`}
                      style={{ justifyContent: 'space-between', opacity: v.isEmpty ? 0.72 : 1 }}
                      onClick={() => {
                        expandGroup(v.groupIdx);
                        setCaret({ line: v.line, col: caret.col });
                        requestGridFocus();
                      }}
                    >
                      <span>{v.isMelody ? '主唱' : v.isHarmony ? `和声 ${v.id}` : v.nameZh || v.nameEn || v.id}</span>
                      <span className={`badge ${v.isEmpty ? 'badge-warn' : 'badge-info'}`}>
                        L{v.line} · {v.isEmpty ? '空' : v.notes.filter((n) => !n.isRest).length}
                      </span>
                    </div>
                  ))}
              </div>
            ))}
          </div>
        )}

        {leftTab === 'marks' && (
          <div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 6 }}>
              已定义标记 ({ast?.marks.length ?? 0}) · 点击插入光标处
            </div>
            {(!ast || ast.marks.length === 0) && (
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)', padding: 6 }}>
                当前段落暂无标记。可在组头按 <kbd>Ctrl+Space</kbd> 插入 <code>X&amp;r&quot;...&quot;</code> 模板。
              </div>
            )}
            {ast?.marks.map((m, i) => (
              <div
                key={`${m.name}-${m.scopeId}-${i}`}
                className="tree-item"
                style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 2 }}
                onClick={() => void insertAtCaret(m.param ? `${m.name}(1)` : m.name)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, width: '100%', justifyContent: 'space-between' }}>
                  <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 700, color: 'var(--text-primary)' }}>
                    {m.name}
                    {m.param ? `(${m.param})` : ''}
                  </span>
                  <span className={`badge ${m.scopeId ? 'badge-warn' : 'badge-accent'}`}>
                    {m.scopeId ? m.scopeId : '全局'}
                  </span>
                </div>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5, color: 'var(--text-muted)', wordBreak: 'break-all' }}>
                  {m.chordRelative ? '&r ' : m.voicingG ? '&g ' : ''}&quot;{m.content}&quot;
                </span>
              </div>
            ))}
          </div>
        )}

        {leftTab === 'chords' && (
          <div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 6 }}>
              当前调顺阶和弦（点击写入和弦行并试听）
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 5, marginBottom: 12 }}>
              {diatList.map((ch) => {
                const midi = parseChordToMidi(ch);
                return (
                  <div
                    key={ch}
                    className="btn btn-ghost-border btn-sm"
                    style={{ justifyContent: 'space-between', padding: '0 6px', fontFamily: 'var(--font-mono)' }}
                    onClick={() => {
                      audioEngine.auditionChord(midi);
                      if (chordLine) void insertAtCaret(ch + ' ', chordLine);
                      else showToast('当前段落未检测到和弦行', 'warn');
                    }}
                  >
                    <span>{ch}</span>
                    <Volume2 size={11} style={{ opacity: 0.6 }} />
                  </div>
                );
              })}
            </div>

            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 5 }}>
              完整和弦词库（{CHORD_CATALOG.length} 品质 + 斜杠低音）
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(6, 1fr)', gap: 3, marginBottom: 6 }}>
              {((seg0?.fifths ?? 0) < 0 ? CHORD_ROOTS_FLAT : CHORD_ROOTS_SHARP).map((r) => (
                <button
                  key={r}
                  type="button"
                  className={`btn btn-sm ${chordRoot === r ? 'btn-primary' : 'btn-ghost-border'}`}
                  style={{ justifyContent: 'center', padding: '2px 0', fontSize: 11, fontFamily: 'var(--font-mono)' }}
                  onClick={() => setChordRoot(r)}
                >
                  {r}
                </button>
              ))}
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3, marginBottom: 6 }}>
              {CHORD_CATEGORY_META.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  className={`btn btn-sm ${chordCat === cat.id ? 'btn-primary' : 'btn-ghost-border'}`}
                  style={{ padding: '2px 6px', fontSize: 10.5 }}
                  onClick={() => setChordCat(cat.id)}
                >
                  {cat.label}
                </button>
              ))}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: 6 }}>
              <span style={{ fontSize: 10.5, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>低音:</span>
              <select
                value={chordSlashBass}
                onChange={(e) => setChordSlashBass(e.target.value)}
                style={{ flex: 1, fontSize: 11, padding: '2px 4px', height: 24 }}
                aria-label="斜杠低音"
              >
                <option value="">原位（无斜杠低音）</option>
                {((seg0?.fifths ?? 0) < 0 ? CHORD_ROOTS_FLAT : CHORD_ROOTS_SHARP).map((b) => (
                  <option key={b} value={b}>/{b}（{b} 作低音）</option>
                ))}
              </select>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4, marginBottom: 14 }}>
              {CHORD_CATALOG.filter((spec) => spec.category === chordCat).map((spec) => {
                const tok = `${chordRoot}${spec.suffix}${chordSlashBass ? `/${chordSlashBass}` : ''}`;
                const midi = parseChordToMidi(tok);
                return (
                  <div
                    key={spec.suffix || 'maj-triad'}
                    className="btn btn-ghost-border btn-sm"
                    style={{ justifyContent: 'space-between', padding: '0 6px', fontFamily: 'var(--font-mono)', minHeight: 26 }}
                    title={`${spec.label} · ${spec.desc}`}
                    onClick={() => {
                      audioEngine.auditionChord(midi);
                      if (chordLine) void insertAtCaret(tok + ' ', chordLine);
                      else showToast('当前段落未检测到和弦行', 'warn');
                    }}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{tok}</span>
                    <span style={{ fontSize: 9.5, color: 'var(--text-muted)', fontFamily: 'var(--font-sans)', flexShrink: 0 }}>
                      {spec.label}
                    </span>
                  </div>
                );
              })}
            </div>

            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 6 }}>常用吉他把位（点击插入）</div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
              {COMMON_GUITAR_VOICINGS.slice(0, 12).map((v) => (
                <div
                  key={v.name}
                  style={{
                    background: 'var(--bg-panel-alt)',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: 7,
                    padding: 6,
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    cursor: 'pointer',
                  }}
                  onClick={() => void insertAtCaret(`{${v.name}/${v.frets}}`)}
                >
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, fontWeight: 700 }}>{v.name}</span>
                  <FretboardSvg frets={v.frets} width={66} />
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: 9.5, color: 'var(--text-muted)' }}>
                    {v.frets}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
      <div className="sidebar-theme-footer">
        <button
          type="button"
          className="btn btn-sm"
          style={{ flex: 1, justifyContent: 'flex-start', gap: 6, minHeight: 32, padding: '0 8px' }}
          onClick={() => setModal('theme')}
          title="打开主题与日间模式设置"
        >
          <Palette size={13} color="var(--accent)" />
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 11.5 }}>
            {themeModeLabel(themeMode)} · {getPresetMeta(themePreset).name}
          </span>
        </button>
        <button
          type="button"
          className="btn btn-icon btn-sm btn-ghost-border"
          style={{ minWidth: 32, minHeight: 32 }}
          onClick={toggleTheme}
          title={theme === 'dark' ? '切至日间模式' : '切至夜间模式'}
          aria-label={theme === 'dark' ? '切至日间模式' : '切至夜间模式'}
        >
          {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
        </button>
      </div>
    </aside>
  );
};
