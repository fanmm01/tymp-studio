import React, { useEffect, useRef } from 'react';
import { Code2, X } from 'lucide-react';
import { useStudioStore } from '../store/studioStore';

export interface RawSplitPaneProps {
  widthRatio?: number;
  resizing?: boolean;
  onResizeStart?: (e: React.PointerEvent<HTMLDivElement>) => void;
  onResizeReset?: () => void;
}

export const RawSplitPane: React.FC<RawSplitPaneProps> = ({
  widthRatio = 0.42,
  resizing = false,
  onResizeStart,
  onResizeReset,
}) => {
  const content = useStudioStore((s) => s.content);
  const caret = useStudioStore((s) => s.caret);
  const setContentRaw = useStudioStore((s) => s.setContentRaw);
  const setCaret = useStudioStore((s) => s.setCaret);
  const toggleRawSplit = useStudioStore((s) => s.toggleRawSplit);

  const areaRef = useRef<HTMLTextAreaElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const lineCount = content ? content.split('\n').length : 1;
  const rawLines = content ? content.split('\n') : [''];

  const toggleLineComment = () => {
    const el = areaRef.current;
    if (!el) return;
    const val = el.value;
    const selStart = el.selectionStart;
    const selEnd = el.selectionEnd;
    const lineStart = selStart === 0 ? 0 : val.lastIndexOf('\n', selStart - 1) + 1;
    const endNl = val.indexOf('\n', selEnd);
    const lineEnd = endNl < 0 ? val.length : endNl;
    const block = val.slice(lineStart, lineEnd).split('\n');
    const allCommented = block.every((l) => /^\s*\/\//.test(l));
    const toggled = block.map((l) =>
      allCommented ? l.replace(/^(\s*)\/\/\s?/, '$1') : `// ${l}`
    );
    const nextBlock = toggled.join('\n');
    const nextVal = val.slice(0, lineStart) + nextBlock + val.slice(lineEnd);
    setContentRaw(nextVal, allCommented ? '取消注释' : '添加注释');
    window.requestAnimationFrame(() => {
      if (areaRef.current) {
        areaRef.current.selectionStart = lineStart;
        areaRef.current.selectionEnd = lineStart + nextBlock.length;
      }
    });
  };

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
    <>
      {onResizeStart && (
        <div
          className={`pane-resizer raw-pane-resizer ${resizing ? 'dragging' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="调整源码分屏宽度"
          title="拖拽调整源码分屏宽度 · 双击恢复默认"
          onPointerDown={onResizeStart}
          onDoubleClick={onResizeReset}
        />
      )}
      <div
        className="raw-pane"
        style={{ ['--raw-pane-w' as string]: `${(widthRatio * 100).toFixed(2)}%` }}
      >
        <div
          style={{
            height: 30,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '0 10px',
            gap: 6,
            borderBottom: '1px solid var(--border-subtle)',
            background: 'var(--bg-panel)',
            fontSize: 11.5,
            color: 'var(--text-secondary)',
            flexShrink: 0,
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 600, minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap' }}>
            <Code2 size={13} style={{ flexShrink: 0 }} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>源码对照 (.tymp · 无损直写)</span>
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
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
            {Array.from({ length: lineCount }, (_, i) => {
              const trimmed = (rawLines[i] ?? '').trim();
              const isCmt = trimmed.startsWith('//') || (trimmed.startsWith('/*') && trimmed.endsWith('*/') && !trimmed.includes('||'));
              return (
                <div
                  key={i}
                  style={{
                    color: i + 1 === caret.line ? 'var(--accent)' : isCmt ? 'var(--success)' : undefined,
                    fontWeight: i + 1 === caret.line ? 700 : undefined,
                    opacity: isCmt && i + 1 !== caret.line ? 0.72 : undefined,
                  }}
                  title={isCmt ? '注释行（C99 引擎自动跳过，保持列宽）' : undefined}
                >
                  {isCmt ? '//' : i + 1}
                </div>
              );
            })}
          </div>
          <textarea
            ref={areaRef}
            spellCheck={false}
            value={content}
            style={{ lineHeight: '18.6px' }}
            onScroll={handleScroll}
            onClick={syncCaretFromTextarea}
            onKeyUp={syncCaretFromTextarea}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === '/') {
                e.preventDefault();
                toggleLineComment();
              }
            }}
            onChange={(e) => setContentRaw(e.target.value, '源码编辑')}
          />
        </div>
      </div>
    </>
  );
};
