import React, { useMemo, useState } from 'react';
import { AlertTriangle, ArrowUpToLine, Check, FileAudio, Music2, Sparkles, Upload } from 'lucide-react';
import {
  SVP_KEY_OPTIONS,
  type SvpImportOptions,
  type SvpInspectResult,
} from '../../import/svpToTymp';
import { ModalShell } from './ModalShell';

const SVP_PREFS_KEY = 'tymp.svpImportPrefs.v1';

interface StoredSvpPrefs {
  grid?: 16 | 8;
  detectTriplets?: boolean;
  skipBreathNotes?: boolean;
  preservePhonemes?: boolean;
  snapMicroGaps?: boolean;
}

function loadPrefs(): StoredSvpPrefs {
  try {
    const raw = localStorage.getItem(SVP_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as StoredSvpPrefs;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function savePrefs(p: StoredSvpPrefs): void {
  try {
    localStorage.setItem(SVP_PREFS_KEY, JSON.stringify(p));
  } catch {
    /* ignore quota errors */
  }
}

function defaultTargetFilename(fileName: string): string {
  const base = (fileName || 'imported.svp').replace(/^.*[\\/]/, '');
  const stem = base.replace(/\.[^.]+$/, '') || 'imported';
  return `${stem}.tymp`;
}

export interface SvpImportModalProps {
  inspect: SvpInspectResult;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (opts: SvpImportOptions) => void;
}

const SvpImportModal: React.FC<SvpImportModalProps> = ({ inspect, busy = false, onCancel, onConfirm }) => {
  const saved = useMemo(() => loadPrefs(), []);

  // Ordered list of selected vocal track indices (index 0 = Lead Vocal LV, rest = Harmony)
  const [selectedOrder, setSelectedOrder] = useState<number[]>(() => {
    const rec = inspect.tracks.filter((t) => t.recommendedUse).map((t) => t.index);
    if (rec.length > 0) return rec;
    const nonEmpty = inspect.tracks.filter((t) => t.noteCount > 0 || t.rawNoteCount > 0).map((t) => t.index);
    return nonEmpty.length > 0 ? nonEmpty : inspect.tracks.slice(0, 1).map((t) => t.index);
  });

  const [selectedKey, setSelectedKey] = useState<string>(() => inspect.recommendedKey.key || 'C');
  const [preferFlatMode, setPreferFlatMode] = useState<'auto' | 'flat' | 'sharp'>('auto');
  const [grid, setGrid] = useState<16 | 8>(saved.grid === 8 ? 8 : 16);
  const [detectTriplets, setDetectTriplets] = useState<boolean>(saved.detectTriplets ?? true);
  const [skipBreathNotes, setSkipBreathNotes] = useState<boolean>(saved.skipBreathNotes ?? true);
  const [preservePhonemes, setPreservePhonemes] = useState<boolean>(saved.preservePhonemes ?? true);
  const [snapMicroGaps, setSnapMicroGaps] = useState<boolean>(saved.snapMicroGaps ?? true);
  const [targetPath, setTargetPath] = useState<string>(() => defaultTargetFilename(inspect.fileName));
  const [rememberPrefs, setRememberPrefs] = useState<boolean>(true);

  const selectedSet = useMemo(() => new Set(selectedOrder), [selectedOrder]);

  const toggleTrack = (idx: number) => {
    setSelectedOrder((prev) => {
      if (prev.includes(idx)) return prev.filter((x) => x !== idx);
      return [...prev, idx];
    });
  };

  const promoteToLead = (idx: number) => {
    setSelectedOrder((prev) => [idx, ...prev.filter((x) => x !== idx)]);
  };

  const selectAllValid = () => {
    const rec = inspect.tracks.filter((t) => t.noteCount > 0 || t.rawNoteCount > 0).map((t) => t.index);
    setSelectedOrder(rec.length > 0 ? rec : inspect.tracks.map((t) => t.index));
  };

  const selectLeadOnly = () => {
    const first = selectedOrder[0] ?? inspect.tracks[0]?.index;
    if (first !== undefined) setSelectedOrder([first]);
  };

  const totalSelectedNotes = useMemo(() => {
    return inspect.tracks
      .filter((t) => selectedSet.has(t.index))
      .reduce((acc, t) => acc + (skipBreathNotes ? t.noteCount : t.noteCount + t.breathCount), 0);
  }, [inspect.tracks, selectedSet, skipBreathNotes]);

  const meterSummary = useMemo(() => {
    if (!inspect.meters.length) return '4/4';
    const uniq = inspect.meters.map((m) => `${m.numerator}/${m.denominator}`);
    return uniq.length <= 3 ? uniq.join(' → ') : `${uniq[0]} … (${uniq.length} 段变拍)`;
  }, [inspect.meters]);

  const tempoSummary = useMemo(() => {
    if (!inspect.tempos.length) return '120 BPM';
    const bpms = inspect.tempos.map((t) => Math.round(t.bpm * 10) / 10);
    const min = Math.min(...bpms);
    const max = Math.max(...bpms);
    return min === max ? `${min} BPM` : `${min}–${max} BPM (${bpms.length} 处)`;
  }, [inspect.tempos]);

  const svVersionLabel = inspect.version >= 150 ? `SV2 v${inspect.version}` : inspect.version > 0 ? `SV1 v${inspect.version}` : 'SVP';

  const handleConfirm = () => {
    if (selectedOrder.length === 0 || busy) return;
    if (rememberPrefs) {
      savePrefs({ grid, detectTriplets, skipBreathNotes, preservePhonemes, snapMicroGaps });
    }
    const cleanTarget = targetPath.trim() || defaultTargetFilename(inspect.fileName);
    const opts: SvpImportOptions = {
      trackIndices: selectedOrder,
      includeMutedTracks: true,
      keyMode: 'manual',
      manualKey: selectedKey,
      preferFlat: preferFlatMode === 'auto' ? undefined : preferFlatMode === 'flat',
      grid,
      detectTriplets: grid === 16 ? detectTriplets : false,
      skipBreathNotes,
      preservePhonemes,
      snapMicroGaps,
      targetPath: cleanTarget.toLowerCase().endsWith('.tymp') ? cleanTarget : `${cleanTarget}.tymp`,
    };
    onConfirm(opts);
  };

  return (
    <ModalShell
      title={
        <>
          <Upload size={15} />
          <span>导入 Synthesizer V 工程 (.svp)</span>
        </>
      }
      onClose={busy ? () => {} : onCancel}
      width={680}
      footer={
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', gap: 10, flexWrap: 'wrap' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-muted)', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={rememberPrefs}
              onChange={(e) => setRememberPrefs(e.target.checked)}
              disabled={busy}
            />
            记住量化与歌词偏好
          </label>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button type="button" className="btn btn-sm" onClick={onCancel} disabled={busy}>
              取消
            </button>
            <button
              type="button"
              className="btn btn-sm btn-active"
              onClick={handleConfirm}
              disabled={busy || selectedOrder.length === 0}
            >
              <Check size={13} />
              {busy
                ? '正在导入…'
                : `确认导入（${selectedOrder.length} 轨 · ${totalSelectedNotes} 音符）`}
            </button>
          </div>
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, maxHeight: '72vh', overflowY: 'auto', paddingRight: 2 }}>
        {/* Project Overview Banner */}
        <div
          style={{
            background: 'var(--bg-elevated)',
            border: '1px solid var(--border-subtle)',
            borderRadius: 8,
            padding: '10px 12px',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ fontWeight: 600, fontSize: 14, color: 'var(--text-primary)', display: 'flex', alignItems: 'center', gap: 6 }}>
              <Music2 size={14} />
              <span>{inspect.title}</span>
              <span className="badge badge-info" style={{ fontSize: 10 }}>{svVersionLabel}</span>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', fontSize: 11, color: 'var(--text-muted)' }}>
              <span>{inspect.totalBars} 小节</span>
              <span>·</span>
              <span>拍号 {meterSummary}</span>
              <span>·</span>
              <span>{tempoSummary}</span>
            </div>
          </div>
          {inspect.skippedAudioTracks > 0 && (
            <div style={{ fontSize: 11, color: 'var(--text-muted)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <FileAudio size={12} />
              已自动识别并跳过 {inspect.skippedAudioTracks} 条伴奏音频轨（isInstrumental / 参考音频）
            </div>
          )}
        </div>

        {/* Track Selection */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' }}>
              选择导入轨道（第 1 轨作为主旋律 LV，其余作为和声）
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button type="button" className="btn btn-sm" onClick={selectAllValid} disabled={busy}>
                全选有效轨
              </button>
              <button type="button" className="btn btn-sm" onClick={selectLeadOnly} disabled={busy}>
                仅选主旋律
              </button>
            </div>
          </div>

          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              maxHeight: 220,
              overflowY: 'auto',
              border: '1px solid var(--border-subtle)',
              borderRadius: 8,
              padding: 6,
              background: 'var(--bg-surface)',
            }}
          >
            {inspect.tracks.map((tr) => {
              const orderIdx = selectedOrder.indexOf(tr.index);
              const checked = orderIdx >= 0;
              const isLead = orderIdx === 0;
              return (
                <div
                  key={tr.index}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '7px 8px',
                    borderRadius: 6,
                    border: `1px solid ${checked ? 'var(--accent)' : 'var(--border-subtle)'}`,
                    background: checked ? 'color-mix(in srgb, var(--accent) 8%, transparent)' : 'transparent',
                  }}
                >
                  <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, cursor: 'pointer', flex: 1, minWidth: 0 }}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleTrack(tr.index)}
                      disabled={busy}
                      style={{ marginTop: 3 }}
                    />
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span style={{ fontWeight: 600, fontSize: 13, color: 'var(--text-primary)' }}>{tr.name}</span>
                        {isLead && <span className="badge badge-success" style={{ fontSize: 10 }}>主旋律 LV</span>}
                        {checked && !isLead && (
                          <span className="badge badge-info" style={{ fontSize: 10 }}>和声 #{orderIdx}</span>
                        )}
                        {tr.muted && <span className="badge badge-warn" style={{ fontSize: 10 }}>已静音</span>}
                        {tr.language && (
                          <span className="badge" style={{ fontSize: 10 }}>{tr.language}</span>
                        )}
                        {tr.hasPhonemes && (
                          <span className="badge" style={{ fontSize: 10 }}>含音素覆盖</span>
                        )}
                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {tr.noteCount} 音符{tr.breathCount > 0 ? ` (+${tr.breathCount} 呼吸)` : ''}
                        </span>
                      </div>
                      {tr.lyricPreview && (
                        <div
                          style={{
                            fontSize: 11,
                            color: 'var(--text-muted)',
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                          title={tr.lyricPreview}
                        >
                          词：{tr.lyricPreview}
                        </div>
                      )}
                    </div>
                  </label>
                  {checked && !isLead && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ fontSize: 11, flexShrink: 0 }}
                      onClick={() => promoteToLead(tr.index)}
                      disabled={busy}
                      title="将此轨设为第一主旋律轨 (LV)"
                    >
                      <ArrowUpToLine size={11} /> 设为主旋律
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Key Signature Section */}
        <div
          style={{
            border: '1px solid var(--border-subtle)',
            borderRadius: 8,
            padding: '10px 12px',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' }}>简谱首调调号 (|=Key)</span>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {inspect.declaredKey && (
                <button
                  type="button"
                  className={`btn btn-sm ${selectedKey === inspect.declaredKey.key ? 'btn-active' : ''}`}
                  style={{ fontSize: 11 }}
                  onClick={() => setSelectedKey(inspect.declaredKey!.key)}
                  disabled={busy}
                >
                  工程声明：{inspect.declaredKey.key}
                </button>
              )}
              {inspect.detectedKey.confidence > 0 && (
                <button
                  type="button"
                  className={`btn btn-sm ${selectedKey === inspect.detectedKey.key ? 'btn-active' : ''}`}
                  style={{ fontSize: 11 }}
                  onClick={() => setSelectedKey(inspect.detectedKey.key)}
                  disabled={busy}
                  title="基于音符时值加权的 Krumhansl-Schmuckler 调性分布估算"
                >
                  <Sparkles size={11} /> 自动测调：{inspect.detectedKey.key}（{Math.round(inspect.detectedKey.confidence * 100)}%）
                </button>
              )}
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11, color: 'var(--text-muted)' }}>
              目标调号
              <select
                value={selectedKey}
                onChange={(e) => setSelectedKey(e.target.value)}
                disabled={busy}
                style={{
                  background: 'var(--bg-input)',
                  color: 'var(--text-primary)',
                  border: '1px solid var(--border-strong)',
                  borderRadius: 6,
                  padding: '5px 8px',
                  fontSize: 12,
                }}
              >
                {SVP_KEY_OPTIONS.map((k) => (
                  <option key={k.key} value={k.key}>
                    {k.label}
                  </option>
                ))}
              </select>
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11, color: 'var(--text-muted)' }}>
              调外变音记法
              <select
                value={preferFlatMode}
                onChange={(e) => setPreferFlatMode(e.target.value as 'auto' | 'flat' | 'sharp')}
                disabled={busy}
                style={{
                  background: 'var(--bg-input)',
                  color: 'var(--text-primary)',
                  border: '1px solid var(--border-strong)',
                  borderRadius: 6,
                  padding: '5px 8px',
                  fontSize: 12,
                }}
              >
                <option value="auto">随调号自动（降号调/小调用 -，升号调用 +）</option>
                <option value="flat">优先降号（-）</option>
                <option value="sharp">优先升号（+）</option>
              </select>
            </label>
          </div>
        </div>

        {/* Quantization & Lyrics Options */}
        <div
          style={{
            border: '1px solid var(--border-subtle)',
            borderRadius: 8,
            padding: '10px 12px',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' }}>节奏量化与歌词选项</span>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11, color: 'var(--text-muted)' }}>
              量化网格精度
              <select
                value={grid}
                onChange={(e) => setGrid(Number(e.target.value) === 8 ? 8 : 16)}
                disabled={busy}
                style={{
                  background: 'var(--bg-input)',
                  color: 'var(--text-primary)',
                  border: '1px solid var(--border-strong)',
                  borderRadius: 6,
                  padding: '5px 8px',
                  fontSize: 12,
                }}
              >
                <option value={16}>1/16 音符（标准 .tymp 网格，推荐）</option>
                <option value={8}>1/8 音符（简化节奏网格）</option>
              </select>
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11, color: 'var(--text-muted)' }}>
              保存至工作区文件名
              <input
                type="text"
                value={targetPath}
                onChange={(e) => setTargetPath(e.target.value)}
                disabled={busy}
                placeholder="song.tymp"
                style={{
                  background: 'var(--bg-input)',
                  color: 'var(--text-primary)',
                  border: '1px solid var(--border-strong)',
                  borderRadius: 6,
                  padding: '5px 8px',
                  fontSize: 12,
                }}
              />
            </label>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, fontSize: 12 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: grid === 16 ? 'pointer' : 'not-allowed', opacity: grid === 16 ? 1 : 0.55 }}>
              <input
                type="checkbox"
                checked={detectTriplets && grid === 16}
                onChange={(e) => setDetectTriplets(e.target.checked)}
                disabled={busy || grid !== 16}
              />
              自动识别三连音（% / %%）
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={skipBreathNotes}
                onChange={(e) => setSkipBreathNotes(e.target.checked)}
                disabled={busy}
              />
              过滤呼吸占位（br / sil / sp / AP）
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={preservePhonemes}
                onChange={(e) => setPreservePhonemes(e.target.checked)}
                disabled={busy}
              />
              保留自定义音素为 [p:...] 读音注释
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={snapMicroGaps}
                onChange={(e) => setSnapMicroGaps(e.target.checked)}
                disabled={busy}
              />
              吸附微小连奏空隙（&lt; 1/32 拍）
            </label>
          </div>
        </div>

        {/* Warnings if any */}
        {inspect.warnings.length > 0 && (
          <div
            style={{
              background: 'color-mix(in srgb, var(--warn) 12%, transparent)',
              border: '1px solid var(--warn)',
              borderRadius: 8,
              padding: '8px 10px',
              fontSize: 11,
              color: 'var(--text-primary)',
              display: 'flex',
              flexDirection: 'column',
              gap: 3,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontWeight: 600 }}>
              <AlertTriangle size={12} /> 工程兼容性提示
            </div>
            {inspect.warnings.map((w, i) => (
              <div key={i}>· {w}</div>
            ))}
          </div>
        )}
      </div>
    </ModalShell>
  );
};

export default SvpImportModal;
