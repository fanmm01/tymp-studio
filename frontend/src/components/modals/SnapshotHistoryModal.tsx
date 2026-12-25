/**
 * Visual timeline snapshot history modal with line-level diff preview and 1-click restore.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { History, RotateCcw } from 'lucide-react';
import { api } from '../../api/client';
import type { SnapshotInfo } from '../../api/types';
import { extractDiffHunks } from '../../editor/hunkDiff';
import { useStudioStore } from '../../store/studioStore';
import { ModalShell } from './ModalShell';

interface DiffLine {
  kind: 'same' | 'add' | 'del';
  lineNo: number;
  text: string;
}

export function computeSimpleLineDiff(oldText: string, newText: string): DiffLine[] {
  const a = oldText.replace(/\r\n/g, '\n').split('\n');
  const hunks = extractDiffHunks(oldText, newText);
  const out: DiffLine[] = [];
  let cursor = 0;
  for (const h of hunks) {
    while (cursor < h.origStart && cursor < a.length) {
      out.push({ kind: 'same', lineNo: cursor + 1, text: a[cursor] });
      cursor++;
    }
    for (let i = 0; i < h.origLines.length; i++) {
      out.push({ kind: 'del', lineNo: h.origStart + i + 1, text: h.origLines[i] });
    }
    for (let j = 0; j < h.propLines.length; j++) {
      out.push({ kind: 'add', lineNo: h.propStart + j + 1, text: h.propLines[j] });
    }
    cursor = h.origStart + h.origCount;
  }
  while (cursor < a.length) {
    out.push({ kind: 'same', lineNo: cursor + 1, text: a[cursor] });
    cursor++;
  }
  return out;
}

export const SnapshotHistoryModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const filePath = useStudioStore((s) => s.filePath);
  const content = useStudioStore((s) => s.content);
  const dirty = useStudioStore((s) => s.dirty);
  const guardUnsavedChanges = useStudioStore((s) => s.guardUnsavedChanges);
  const openFile = useStudioStore((s) => s.openFile);
  const showToast = useStudioStore((s) => s.showToast);

  const [snaps, setSnaps] = useState<SnapshotInfo[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [snapContent, setSnapContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [onlyChanged, setOnlyChanged] = useState(true);

  useEffect(() => {
    if (!filePath) return;
    let alive = true;
    void api
      .listSnapshots(filePath)
      .then((list) => {
        if (!alive) return;
        setSnaps(list);
        if (list.length > 0) setSelectedId(list[0].id);
      })
      .catch(() => {
        if (alive) setSnaps([]);
      });
    return () => {
      alive = false;
    };
  }, [filePath]);

  useEffect(() => {
    if (!filePath || !selectedId) {
      setSnapContent(null);
      return;
    }
    let alive = true;
    setLoading(true);
    void api
      .readSnapshot(filePath, selectedId)
      .then((res) => {
        if (alive) setSnapContent(res.content);
      })
      .catch(() => {
        if (alive) setSnapContent(null);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [filePath, selectedId]);

  const diffLines = useMemo(() => {
    if (snapContent === null) return [];
    const all = computeSimpleLineDiff(snapContent, content);
    return onlyChanged ? all.filter((l) => l.kind !== 'same') : all;
  }, [snapContent, content, onlyChanged]);

  const handleRestore = async () => {
    if (!filePath || !selectedId) return;
    if (dirty) {
      const ok = await guardUnsavedChanges(`恢复历史快照 ${selectedId}`);
      if (!ok) return;
    }
    setRestoring(true);
    try {
      await api.restoreSnapshot(filePath, selectedId);
      await openFile(filePath, { force: true });
      showToast(`已恢复快照 ${selectedId}`, 'success');
      onClose();
    } catch (e) {
      showToast(`恢复失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
    } finally {
      setRestoring(false);
    }
  };

  return (
    <ModalShell
      title={
        <>
          <History size={15} /> 可视化版本历史与差异对比
        </>
      }
      onClose={onClose}
      width={780}
      footer={
        <>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, marginRight: 'auto' }}>
            <input type="checkbox" checked={onlyChanged} onChange={(e) => setOnlyChanged(e.target.checked)} />
            仅显示差异行
          </label>
          <button className="btn" onClick={onClose}>
            关闭
          </button>
          <button
            className="btn btn-primary"
            disabled={!selectedId || restoring}
            onClick={() => void handleRestore()}
          >
            <RotateCcw size={13} /> {restoring ? '恢复中…' : '恢复选中快照'}
          </button>
        </>
      }
    >
      {!filePath ? (
        <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>当前未打开乐谱文件。</div>
      ) : snaps.length === 0 ? (
        <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
          当前文件暂无历史快照。保存或执行 AI 编曲时会自动留存快照。
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: '220px 1fr', gap: 10, minHeight: 340 }}>
          <div
            style={{
              border: '1px solid var(--border-subtle)',
              borderRadius: 6,
              overflowY: 'auto',
              maxHeight: 380,
              padding: 4,
              background: 'var(--bg-panel-alt)',
            }}
          >
            {snaps.map((sp) => (
              <div
                key={sp.id}
                className={`tree-item ${selectedId === sp.id ? 'active' : ''}`}
                onClick={() => setSelectedId(sp.id)}
                style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 2, padding: '6px 8px' }}
              >
                <div style={{ fontSize: 11.5, fontWeight: 600 }}>{sp.reason || 'save'}</div>
                <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                  {sp.created.replace('T', ' ').slice(0, 19)} · {(sp.size / 1024).toFixed(1)} KB
                </div>
              </div>
            ))}
          </div>

          <div
            style={{
              border: '1px solid var(--border-subtle)',
              borderRadius: 6,
              overflow: 'auto',
              maxHeight: 380,
              background: 'var(--bg-canvas)',
              fontFamily: 'var(--font-mono)',
              fontSize: 11.5,
              padding: 8,
            }}
          >
            {loading ? (
              <div style={{ color: 'var(--text-muted)' }}>正在加载快照内容对比…</div>
            ) : snapContent === null ? (
              <div style={{ color: 'var(--text-muted)' }}>该运行模式暂不支持在线读取快照预览，可直接点击右下角恢复。</div>
            ) : diffLines.length === 0 ? (
              <div style={{ color: 'var(--success)' }}>选中快照与当前编辑区内容完全一致。</div>
            ) : (
              diffLines.slice(0, 400).map((d, idx) => (
                <div
                  key={`${d.kind}-${d.lineNo}-${idx}`}
                  style={{
                    whiteSpace: 'pre',
                    padding: '1px 6px',
                    borderRadius: 3,
                    background:
                      d.kind === 'add'
                        ? 'rgba(34, 197, 94, 0.14)'
                        : d.kind === 'del'
                          ? 'rgba(239, 68, 68, 0.16)'
                          : 'transparent',
                    color:
                      d.kind === 'add'
                        ? 'var(--success)'
                        : d.kind === 'del'
                          ? 'var(--danger)'
                          : 'var(--text-secondary)',
                  }}
                >
                  {d.kind === 'add' ? '+ ' : d.kind === 'del' ? '- ' : '  '}
                  <span style={{ opacity: 0.55, marginRight: 6 }}>{String(d.lineNo).padStart(3, ' ')}</span>
                  {d.text}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </ModalShell>
  );
};
export default SnapshotHistoryModal;
