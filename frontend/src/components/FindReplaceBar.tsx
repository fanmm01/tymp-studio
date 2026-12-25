import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Hash, Replace, Search, X } from 'lucide-react';
import { measureToColRange } from '../editor/measureOps';
import {
  buildReplaceMatchesTransaction,
  searchScore,
  type ScoreSearchScope,
} from '../editor/searchScore';
import { useStudioStore } from '../store/studioStore';

export const FindReplaceBar: React.FC = () => {
  const mode = useStudioStore((s) => s.findBarMode);
  const setFindBarMode = useStudioStore((s) => s.setFindBarMode);
  const content = useStudioStore((s) => s.content);
  const ast = useStudioStore((s) => s.ast);
  const caret = useStudioStore((s) => s.caret);
  const setCaret = useStudioStore((s) => s.setCaret);
  const commitTransaction = useStudioStore((s) => s.commitTransaction);
  const showToast = useStudioStore((s) => s.showToast);

  const [query, setQuery] = useState('');
  const [replacement, setReplacement] = useState('');
  const [scope, setScope] = useState<ScoreSearchScope>('all');
  const [matchIdx, setMatchIdx] = useState(0);
  const [gotoMeasure, setGotoMeasure] = useState('1');
  const inputRef = useRef<HTMLInputElement>(null);
  const hasJumpedRef = useRef(false);

  useEffect(() => {
    if (mode) {
      window.setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [mode]);

  useEffect(() => {
    hasJumpedRef.current = false;
  }, [query, scope, mode]);

  const matches = useMemo(
    () => (mode && mode !== 'goto' && query ? searchScore(content, ast, query, scope) : []),
    [mode, content, ast, query, scope]
  );

  useEffect(() => {
    if (matchIdx >= matches.length) setMatchIdx(0);
  }, [matches.length, matchIdx]);

  if (!mode) return null;

  const jumpTo = (idx: number) => {
    if (matches.length === 0) return;
    const wrapped = ((idx % matches.length) + matches.length) % matches.length;
    hasJumpedRef.current = true;
    setMatchIdx(wrapped);
    const m = matches[wrapped];
    setCaret({ line: m.line, col: m.col });
  };

  const replaceCurrent = () => {
    if (matches.length === 0) return;
    const cur = matches[matchIdx] ?? matches[0];
    const tx = buildReplaceMatchesTransaction(content, [cur], replacement, caret);
    if (tx) void commitTransaction(tx);
  };

  const replaceAll = () => {
    if (matches.length === 0) return;
    const tx = buildReplaceMatchesTransaction(content, matches, replacement, caret);
    if (tx) void commitTransaction(tx);
  };

  const doGotoMeasure = () => {
    const n = parseInt(gotoMeasure, 10);
    if (!Number.isFinite(n) || n < 1) {
      showToast('请输入有效的小节号（≥1）', 'warn');
      return;
    }
    const curRow = ast?.rows?.find((r) => r.line === caret.line);
    const curVoice =
      ast?.voices?.find((v) => v.line === caret.line) ??
      (curRow && curRow.ownerVoiceIdx >= 0 ? ast?.voices?.[curRow.ownerVoiceIdx] : undefined);
    const curGrp = curRow ? ast?.groups?.find((g) => g.index === curRow.groupIdx) : undefined;
    const workIdx = curVoice?.workIdx ?? curGrp?.work ?? 0;
    const rng = measureToColRange(ast, workIdx, n);
    if (rng) {
      setCaret({ line: caret.line, col: rng.startCol });
      showToast(`已跳转到第 ${rng.measure} 小节`, 'info');
      setFindBarMode(null);
    }
  };

  return (
    <div
      className="find-replace-bar"
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 6,
        padding: '6px 10px',
        background: 'var(--bg-elevated)',
        borderBottom: '1px solid var(--border-subtle)',
        fontSize: 12,
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          setFindBarMode(null);
        }
      }}
    >
      {mode === 'goto' ? (
        <>
          <Hash size={13} color="var(--text-muted)" />
          <span>跳转到小节：</span>
          <input
            ref={inputRef}
            type="number"
            min={1}
            className="input-sm"
            style={{ width: 84 }}
            value={gotoMeasure}
            onChange={(e) => setGotoMeasure(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') doGotoMeasure();
            }}
          />
          <button className="btn btn-sm btn-primary" onClick={doGotoMeasure}>跳转</button>
        </>
      ) : (
        <>
          <Search size={13} color="var(--text-muted)" />
          <select
            className="sel-compact"
            value={scope}
            onChange={(e) => setScope(e.target.value as ScoreSearchScope)}
            title="查找范围"
          >
            <option value="all">全谱</option>
            <option value="lyrics">歌词</option>
            <option value="chords">和弦</option>
            <option value="directives">记号</option>
            <option value="notes">音符</option>
          </select>
          <input
            ref={inputRef}
            type="text"
            className="input-sm"
            style={{ width: 170 }}
            placeholder="查找歌词 / 和弦 / 记号…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setMatchIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                if (!hasJumpedRef.current && !e.shiftKey) jumpTo(0);
                else jumpTo(e.shiftKey ? matchIdx - 1 : matchIdx + 1);
              }
            }}
          />
          <span style={{ color: 'var(--text-muted)', minWidth: 52, textAlign: 'center', fontFamily: 'var(--font-mono)' }}>
            {matches.length > 0 ? `${matchIdx + 1}/${matches.length}` : '0/0'}
          </span>
          <button className="btn btn-icon btn-sm" onClick={() => jumpTo(matchIdx - 1)} title="上一个 (Shift+Enter)">
            <ChevronUp size={13} />
          </button>
          <button className="btn btn-icon btn-sm" onClick={() => jumpTo(matchIdx + 1)} title="下一个 (Enter)">
            <ChevronDown size={13} />
          </button>
          {mode === 'replace' && (
            <>
              <Replace size={13} color="var(--text-muted)" style={{ marginLeft: 4 }} />
              <input
                type="text"
                className="input-sm"
                style={{ width: 150 }}
                placeholder="替换为…"
                value={replacement}
                onChange={(e) => setReplacement(e.target.value)}
              />
              <button className="btn btn-sm btn-ghost-border" onClick={replaceCurrent} disabled={matches.length === 0}>
                替换
              </button>
              <button className="btn btn-sm btn-ghost-border" onClick={replaceAll} disabled={matches.length === 0}>
                全部替换
              </button>
            </>
          )}
          <button
            className="btn btn-sm btn-ghost-border"
            onClick={() => setFindBarMode(mode === 'find' ? 'replace' : 'find')}
          >
            {mode === 'find' ? '展开替换' : '仅查找'}
          </button>
        </>
      )}
      <button
        className="btn btn-icon btn-sm"
        style={{ marginLeft: 'auto' }}
        onClick={() => setFindBarMode(null)}
        title="关闭 (Esc)"
      >
        <X size={13} />
      </button>
    </div>
  );
};
