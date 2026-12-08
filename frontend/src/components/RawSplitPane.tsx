import React, { useEffect, useRef } from 'react';
import { Code2, X } from 'lucide-react';
import { useStudioStore } from '../store/studioStore';

export const RawSplitPane: React.FC = () => {
  const content = useStudioStore((s) => s.content);
  const caret = useStudioStore((s) => s.caret);
  const setContentRaw = useStudioStore((s) => s.setContentRaw);
  const setCaret = useStudioStore((s) => s.setCaret);
  const toggleRawSplit = useStudioStore((s) => s.toggleRawSplit);

  const areaRef = useRef<HTMLTextAreaElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const lineCount = content ? content.split('\n').length : 1;

  // Scroll gutter in sync with textarea
  const handleScroll = () => {
    if (areaRef.current && gutterRef.current) {
      gutterRef.current.scrollTop = areaRef.current.scrollTop;
    }
  };

  // Gently scroll active line into view when caret changes from Canvas
  useEffect(() => {
    const el = areaRef.current;
    if (!el || document.activeElement === el) return;
    const lh = 18.6;
    const targetY = Math.max(0, (caret.line - 4) * lh);
    if (Math.abs(el.scrollTop - targetY) > el.clientHeight * 0.45) {
      el.scrollTop = targetY;
      if (gutterRef.current) gutterRef.current.scrollTop = targetY;
    }
  }, [caret.line]);

  const syncCaretFromTextarea = () => {
    const el = areaRef.current;
    if (!el) return;
    const pos = el.selectionStart;
    const before = el.value.slice(0, pos);
    const lines = before.split('\n');
    const lineNo = lines.length;
    const curLine = lines[lines.length - 1];
    const barIdx = el.value.split('\n')[lineNo - 1]?.indexOf('||') ?? -1;
    const col = barIdx >= 0 ? Math.max(0, curLine.length - barIdx - 2) : curLine.length;
    setCaret({ line: lineNo, col });
  };

  return (
    <div className="raw-pane">
      <div
        style={{
          height: 30,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '0 10px',
          borderBottom: '1px solid var(--border-subtle)',
          background: 'var(--bg-panel)',
          fontSize: 11.5,
          color: 'var(--text-secondary)',
          flexShrink: 0,
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 600 }}>
          <Code2 size={13} /> 源码对照 (.tymp · 无损直写)
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className="badge badge-info">L{caret.line} : C{caret.col}</span>
          <button className="btn btn-icon btn-sm" onClick={toggleRawSplit} title="关闭分屏 (Ctrl+\)">
            <X size={13} />
          </button>
        </div>
      </div>
      <div style={{ flex: 1, display: 'flex', minHeight: 0, overflow: 'hidden' }}>
        <div
          ref={gutterRef}
          style={{
            width: 44,
            padding: '10px 6px 10px 0',
            textAlign: 'right',
            fontFamily: 'var(--font-mono)',
            fontSize: 11.5,
            lineHeight: '18.6px',
            color: 'var(--text-muted)',
            background: 'var(--bg-panel)',
            borderRight: '1px solid var(--border-subtle)',
            overflow: 'hidden',
            userSelect: 'none',
            flexShrink: 0,
          }}
        >
          {Array.from({ length: lineCount }, (_, i) => (
            <div
              key={i}
              style={{
                color: i + 1 === caret.line ? 'var(--accent)' : undefined,
                fontWeight: i + 1 === caret.line ? 700 : undefined,
              }}
            >
              {i + 1}
            </div>
          ))}
        </div>
        <textarea
          ref={areaRef}
          spellCheck={false}
          value={content}
          style={{ lineHeight: '18.6px' }}
          onScroll={handleScroll}
          onClick={syncCaretFromTextarea}
          onKeyUp={syncCaretFromTextarea}
          onChange={(e) => setContentRaw(e.target.value, '源码编辑')}
        />
      </div>
    </div>
  );
};
