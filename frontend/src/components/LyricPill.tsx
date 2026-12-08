import React, { useEffect, useRef, useState } from 'react';
import { getVisualViewportBounds } from '../hooks/useViewportMode';

export interface LyricPillState {
  voiceLine: number;
  targetSlot: number;
  targetCol: number;
  initialText: string;
  x: number;
  y: number;
  hasLeadingGap: boolean;
  isDraft: boolean;
}

interface Props {
  pill: LyricPillState;
  gapStrategy: 'draft-sidecar' | 'extend-dash';
  onChangeGapStrategy: (s: 'draft-sidecar' | 'extend-dash') => void;
  onCommit: (input: string, mode: 'overwrite' | 'ripple-insert' | 'delete', advance: -1 | 0 | 1) => void;
  onClose: () => void;
}

export const LyricPill: React.FC<Props> = ({
  pill,
  gapStrategy,
  onChangeGapStrategy,
  onCommit,
  onClose,
}) => {
  const [val, setVal] = useState(pill.initialText);
  const composingRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setVal(pill.initialText);
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(id);
  }, [pill.voiceLine, pill.targetSlot, pill.initialText]);

  const vv = getVisualViewportBounds();
  const isPhone = vv.width < 768;
  const left = isPhone ? 8 : Math.max(12, Math.min(vv.width - 310, pill.x - 24));
  const top = isPhone
    ? Math.max(vv.offsetTop + 52, vv.offsetTop + vv.height - 62)
    : Math.max(vv.offsetTop + 54, Math.min(vv.offsetTop + vv.height - 72, pill.y + 6));

  return (
    <div
      className="lyric-pill"
      style={{
        left,
        top,
        ...(isPhone ? { right: 8, maxWidth: 'calc(100vw - 16px)' } : {}),
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      title="Enter 确认 | Space/Tab 跳下一音 | Shift+Tab 上一音 | Shift+Enter 顺延插入 | Del 清空 | Esc 取消"
    >
      <span className="lyric-pill-tag">词 #{pill.targetSlot + 1}{pill.isDraft ? '·草稿' : ''}</span>
      <input
        ref={inputRef}
        value={val}
        placeholder="输入歌词 / -"
        onChange={(e) => setVal(e.target.value)}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
        }}
        onKeyDown={(e) => {
          if (composingRef.current || e.nativeEvent.isComposing) return;
          if (e.key === 'Escape') {
            e.preventDefault();
            onClose();
            return;
          }
          if (e.key === 'Enter') {
            e.preventDefault();
            onCommit(val, e.shiftKey ? 'ripple-insert' : 'overwrite', 0);
            return;
          }
          if (e.key === 'Tab') {
            e.preventDefault();
            onCommit(val, 'overwrite', e.shiftKey ? -1 : 1);
            return;
          }
          if (e.key === ' ' && val.trim().length > 0) {
            e.preventDefault();
            onCommit(val.trim(), 'overwrite', 1);
            return;
          }
          if (e.key === 'Delete' && val === '') {
            e.preventDefault();
            onCommit('', 'delete', 0);
          }
        }}
      />
      {pill.hasLeadingGap && (
        <button
          type="button"
          className="btn btn-sm btn-ghost-border"
          style={{ height: 22, padding: '0 6px', fontSize: 10.5 }}
          title="前置音符尚无歌词时的写入策略"
          onClick={() =>
            onChangeGapStrategy(gapStrategy === 'draft-sidecar' ? 'extend-dash' : 'draft-sidecar')
          }
        >
          {gapStrategy === 'draft-sidecar' ? '草稿暂存' : "补 '-' 延音"}
        </button>
      )}
      <button
        type="button"
        className="btn btn-sm btn-primary"
        style={{ height: 22, padding: '0 7px', fontSize: 11 }}
        onClick={() => onCommit(val, 'overwrite', 0)}
      >
        ✓
      </button>
    </div>
  );
};
