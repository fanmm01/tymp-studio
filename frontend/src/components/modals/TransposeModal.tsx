import React, { useMemo, useState } from 'react';
import { ArrowUpDown, Layers, Repeat } from 'lucide-react';
import { getActiveKeyAtCol } from '../../audio/tempoMap';
import { colToMeasureBeat } from '../../editor/beatNavigation';
import {
  buildMeasureBatchTransaction,
  measureToColRange,
  type MeasureBatchAction,
} from '../../editor/measureOps';
import {
  buildTransposeTransaction,
  keyNameToPitchClass,
  TARGET_KEY_OPTIONS,
  type TransposeScope,
} from '../../editor/transposeTransaction';
import { useStudioStore } from '../../store/studioStore';
import { ModalShell } from './ModalShell';

export const TransposeModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const ast = useStudioStore((s) => s.ast);
  const content = useStudioStore((s) => s.content);
  const caret = useStudioStore((s) => s.caret);
  const selection = useStudioStore((s) => s.selection);
  const commitTransaction = useStudioStore((s) => s.commitTransaction);
  const setCaret = useStudioStore((s) => s.setCaret);
  const showToast = useStudioStore((s) => s.showToast);

  const curRow = ast?.rows?.find((r) => r.line === caret.line);
  const curVoice = ast?.voices?.find((v) => v.line === caret.line);
  const curGrp = curRow ? ast?.groups?.find((g) => g.index === curRow.groupIdx) : undefined;
  const workIdx = curVoice?.workIdx ?? curGrp?.work ?? 0;
  const activeKey = useMemo(() => getActiveKeyAtCol(ast, workIdx, caret.col), [ast, workIdx, caret.col]);
  const curMb = useMemo(() => colToMeasureBeat(ast, workIdx, caret.col), [ast, workIdx, caret.col]);

  const [tab, setTab] = useState<'transpose' | 'measures'>('transpose');
  const [scope, setScope] = useState<TransposeScope>(selection ? 'selection' : 'work');
  const [semitones, setSemitones] = useState(2);
  const [shiftKeySignature, setShiftKeySignature] = useState(true);
  const [transposeChords, setTransposeChords] = useState(true);
  const [preferFlat, setPreferFlat] = useState(activeKey.fifths < 0);

  const [startMeasure, setStartMeasure] = useState(Math.max(1, curMb.measure));
  const [endMeasure, setEndMeasure] = useState(Math.max(1, curMb.measure));
  const [measureAction, setMeasureAction] = useState<MeasureBatchAction>('duplicate');

  const handleTargetKeyPick = (targetKey: string) => {
    const curKeyAscii = `${activeKey.keyRoot}${activeKey.keyAlter < 0 ? 'b' : activeKey.keyAlter > 0 ? '#' : ''}`;
    const curPc = keyNameToPitchClass(curKeyAscii);
    const dstPc = keyNameToPitchClass(targetKey);
    if (curPc === null || dstPc === null) return;
    let diff = ((dstPc - curPc) % 12 + 12) % 12;
    if (diff > 6) diff -= 12;
    setSemitones(diff);
    setPreferFlat(targetKey.includes('b'));
  };

  const applyTranspose = () => {
    const res = buildTransposeTransaction(content, ast, caret, selection, {
      scope,
      semitones,
      shiftKeySignature: scope === 'work' ? shiftKeySignature : false,
      transposeChords,
      preferFlat,
    });
    if (!res.transaction) {
      showToast(res.reason || '未执行移调', 'warn');
      return;
    }
    void commitTransaction(res.transaction);
    onClose();
  };

  const applyMeasureBatch = () => {
    const tx = buildMeasureBatchTransaction(content, ast, workIdx, startMeasure, endMeasure, measureAction, caret);
    if (!tx) {
      showToast('无法对所选小节执行批量操作', 'warn');
      return;
    }
    void commitTransaction(tx);
    onClose();
  };

  const jumpOnly = () => {
    const rng = measureToColRange(ast, workIdx, startMeasure);
    if (!rng) return;
    setCaret({ line: caret.line, col: rng.startCol });
    showToast(`已跳转到第 ${rng.measure} 小节`, 'info');
    onClose();
  };

  return (
    <ModalShell
      title={
        <>
          <ArrowUpDown size={15} /> 移调与小节批量编辑
        </>
      }
      onClose={onClose}
      width={540}
      footer={
        tab === 'transpose' ? (
          <>
            <button className="btn btn-sm" onClick={onClose}>取消</button>
            <button className="btn btn-sm btn-primary" onClick={applyTranspose} disabled={semitones === 0}>
              执行移调 ({semitones > 0 ? `+${semitones}` : semitones} 半音)
            </button>
          </>
        ) : (
          <>
            <button className="btn btn-sm" onClick={jumpOnly}>仅跳转至第 {startMeasure} 小节</button>
            <button className="btn btn-sm btn-primary" onClick={applyMeasureBatch}>
              执行小节操作
            </button>
          </>
        )
      }
    >
      <div style={{ display: 'flex', gap: 6, marginBottom: 12 }}>
        <button
          className={`btn btn-sm ${tab === 'transpose' ? 'btn-active' : 'btn-ghost-border'}`}
          onClick={() => setTab('transpose')}
        >
          <ArrowUpDown size={12} /> 原子移调
        </button>
        <button
          className={`btn btn-sm ${tab === 'measures' ? 'btn-active' : 'btn-ghost-border'}`}
          onClick={() => setTab('measures')}
        >
          <Layers size={12} /> 小节批量操作
        </button>
      </div>

      {tab === 'transpose' ? (
        <div style={{ display: 'grid', gap: 12 }}>
          <div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 4 }}>
              作用范围（当前调号：<strong>{activeKey.display}</strong>）
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              {(['selection', 'voice', 'work'] as TransposeScope[]).map((sc) => (
                <button
                  key={sc}
                  className={`btn btn-sm ${scope === sc ? 'btn-active' : 'btn-ghost-border'}`}
                  disabled={sc === 'selection' && !selection}
                  onClick={() => setScope(sc)}
                >
                  {sc === 'selection' ? '当前选区' : sc === 'voice' ? '当前声部' : '整首乐曲'}
                </button>
              ))}
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <label style={{ display: 'grid', gap: 4, fontSize: 12 }}>
              <span>半音偏移 (-24 ~ +24)</span>
              <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                <button className="btn btn-sm" onClick={() => setSemitones((s) => Math.max(-24, s - 12))}>-8度</button>
                <button className="btn btn-sm" onClick={() => setSemitones((s) => Math.max(-24, s - 1))}>-1</button>
                <input
                  type="number"
                  className="input-sm"
                  style={{ width: 64, textAlign: 'center' }}
                  min={-24}
                  max={24}
                  value={semitones}
                  onChange={(e) => setSemitones(Math.max(-24, Math.min(24, Number(e.target.value) || 0)))}
                />
                <button className="btn btn-sm" onClick={() => setSemitones((s) => Math.min(24, s + 1))}>+1</button>
                <button className="btn btn-sm" onClick={() => setSemitones((s) => Math.min(24, s + 12))}>+8度</button>
              </div>
            </label>

            <label style={{ display: 'grid', gap: 4, fontSize: 12 }}>
              <span>或直接选目标调性</span>
              <select
                className="sel-compact"
                defaultValue=""
                onChange={(e) => {
                  if (e.target.value) handleTargetKeyPick(e.target.value);
                }}
              >
                <option value="">— 快速按目标调计算 —</option>
                {TARGET_KEY_OPTIONS.map((k) => (
                  <option key={k} value={k}>1={k} 调</option>
                ))}
              </select>
            </label>
          </div>

          <div style={{ display: 'grid', gap: 6, fontSize: 12.5 }}>
            {scope === 'work' && (
              <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <input
                  type="checkbox"
                  checked={shiftKeySignature}
                  onChange={(e) => setShiftKeySignature(e.target.checked)}
                />
                <span>优先移调 <code>|=Key</code> 调号（保持简谱首调数字清晰可读）</span>
              </label>
            )}
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input
                type="checkbox"
                checked={transposeChords}
                onChange={(e) => setTransposeChords(e.target.checked)}
              />
              <span>同步移调 <code>chords:</code> 和弦轨（如 C → D、Am7/G → Bm7/A）</span>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input
                type="checkbox"
                checked={preferFlat}
                onChange={(e) => setPreferFlat(e.target.checked)}
              />
              <span>升降记号优先使用降号（♭）拼写</span>
            </label>
          </div>
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 12 }}>
          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            当前光标位于第 <strong>{curMb.measure}</strong> 小节第 {curMb.beat} 拍（所有操作支持一键 <code>Ctrl+Z</code> 撤销）。
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <label style={{ display: 'grid', gap: 4, fontSize: 12 }}>
              <span>起始小节</span>
              <input
                type="number"
                className="input-sm"
                min={1}
                value={startMeasure}
                onChange={(e) => {
                  const v = Math.max(1, Number(e.target.value) || 1);
                  setStartMeasure(v);
                  if (v > endMeasure) setEndMeasure(v);
                }}
              />
            </label>
            <label style={{ display: 'grid', gap: 4, fontSize: 12 }}>
              <span>结束小节</span>
              <input
                type="number"
                className="input-sm"
                min={startMeasure}
                value={endMeasure}
                onChange={(e) => setEndMeasure(Math.max(startMeasure, Number(e.target.value) || startMeasure))}
              />
            </label>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              className={`btn btn-sm ${measureAction === 'duplicate' ? 'btn-active' : 'btn-ghost-border'}`}
              onClick={() => setMeasureAction('duplicate')}
            >
              <Repeat size={12} /> 复制并紧接插入
            </button>
            <button
              className={`btn btn-sm ${measureAction === 'insert-empty' ? 'btn-active' : 'btn-ghost-border'}`}
              onClick={() => setMeasureAction('insert-empty')}
            >
              前插空小节
            </button>
            <button
              className={`btn btn-sm ${measureAction === 'delete' ? 'btn-active' : 'btn-ghost-border'}`}
              onClick={() => setMeasureAction('delete')}
            >
              整列删除小节
            </button>
          </div>
        </div>
      )}
    </ModalShell>
  );
};

export default TransposeModal;
