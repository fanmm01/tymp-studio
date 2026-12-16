import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { LyricAction } from '../canvas/gridActionBus';
import { getVisualViewportBounds } from '../hooks/useViewportMode';

export interface LyricPillState {
  voiceLine: number;
  targetSlot: number;
  targetCol: number;
  initialText: string;
  initialRuby?: string;
  initialRubyStorage?: 'inline' | 'sidecar';
  x: number;
  y: number;
  hasLeadingGap: boolean;
  isDraft: boolean;
}

const POLYPHONE_CANDIDATES: Record<string, string[]> = {
  '长': ['cháng', 'zhǎng'],
  '行': ['xíng', 'háng'],
  '重': ['chóng', 'zhòng'],
  '乐': ['yuè', 'lè'],
  '朝': ['cháo', 'zhāo'],
  '还': ['hái', 'huán'],
  '调': ['diào', 'tiáo'],
  '发': ['fā', 'fà'],
  '着': ['zhe', 'zháo', 'zhuó'],
  '觉': ['jué', 'jiào'],
  '弹': ['tán', 'dàn'],
  '数': ['shǔ', 'shù'],
  '露': ['lù', 'lòu'],
  '血': ['xuè', 'xiě'],
  '落': ['luò', 'là'],
  '没': ['méi', 'mò'],
  '看': ['kàn', 'kān'],
  '给': ['gěi', 'jǐ'],
  '难': ['nán', 'nàn'],
  '少': ['shǎo', 'shào'],
  '空': ['kōng', 'kòng'],
  '散': ['sàn', 'sǎn'],
  '藏': ['cáng', 'zàng'],
  '处': ['chù', 'chǔ'],
  '背': ['bèi', 'bēi'],
  '应': ['yīng', 'yìng'],
  '相': ['xiāng', 'xiàng'],
  '分': ['fēn', 'fèn'],
  '好': ['hǎo', 'hào'],
  '为': ['wèi', 'wéi'],
  '得': ['dé', 'děi', 'de'],
  '地': ['dì', 'de'],
  '了': ['le', 'liǎo'],
  '的': ['de', 'dí', 'dì'],
  '传': ['chuán', 'zhuàn'],
  '转': ['zhuǎn', 'zhuàn'],
  '倒': ['dǎo', 'dào'],
  '量': ['liàng', 'liáng'],
  '省': ['shěng', 'xǐng'],
  '宿': ['sù', 'xiǔ'],
  '曲': ['qǔ', 'qū'],
  '解': ['jiě', 'xiè'],
  '和': ['hé', 'hè', 'huò'],
  '曾': ['céng', 'zēng'],
  '似': ['sì', 'shì'],
  '间': ['jiān', 'jiàn'],
  '更': ['gèng', 'gēng'],
  '当': ['dāng', 'dàng'],
  '只': ['zhǐ', 'zhī'],
  '载': ['zài', 'zǎi'],
};

function stripInlineRuby(raw: string): { base: string; ruby: string } {
  const m = raw.match(/^(.*?)\[([^\]]+)\](.*)$/);
  if (!m) return { base: raw, ruby: '' };
  return { base: `${m[1]}${m[3]}`, ruby: m[2].trim() };
}

function combineLyricWithRuby(base: string, ruby: string): string {
  const cleanBase = base.trim();
  const cleanRuby = ruby.trim();
  if (!cleanBase || !cleanRuby || cleanBase === '-') return cleanBase;
  // Insert `[ruby]` before trailing closing punctuation so `长，` + `cháng` -> `长[cháng]，`
  const trail = cleanBase.match(/([,.;:!?)\]}/~'"、。〉》」』】〕〗—―’”…·•！），．：；？］｝～]+)$/);
  if (trail && trail.index !== undefined && trail.index > 0) {
    return `${cleanBase.slice(0, trail.index)}[${cleanRuby}]${trail[1]}`;
  }
  return `${cleanBase}[${cleanRuby}]`;
}

interface Props {
  pill: LyricPillState;
  livePos?: { x: number; y: number };
  gapStrategy: 'draft-sidecar' | 'extend-dash';
  onChangeGapStrategy: (s: 'draft-sidecar' | 'extend-dash') => void;
  onCommit: (
    input: string,
    mode: 'overwrite' | 'ripple-insert' | 'delete',
    advance: -1 | 0 | 1,
    rubyInfo?: { ruby: string; storage: 'inline' | 'sidecar' }
  ) => void;
  onClose: () => void;
  actionRef?: React.MutableRefObject<((action: LyricAction) => void) | null>;
}

export const LyricPill: React.FC<Props> = ({
  pill,
  livePos,
  gapStrategy,
  onChangeGapStrategy,
  onCommit,
  onClose,
  actionRef,
}) => {
  const parsedInit = useMemo(() => stripInlineRuby(pill.initialText), [pill.initialText]);
  const [val, setVal] = useState(parsedInit.base);
  const [ruby, setRuby] = useState(pill.initialRuby ?? parsedInit.ruby);
  const [rubyStorage, setRubyStorage] = useState<'inline' | 'sidecar'>(pill.initialRubyStorage ?? 'inline');
  const [showRubyRow, setShowRubyRow] = useState(Boolean(pill.initialRuby || parsedInit.ruby));
  const composingRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const rubyInputRef = useRef<HTMLInputElement>(null);
  const activeFieldRef = useRef<'lyric' | 'ruby'>('lyric');

  useEffect(() => {
    const p = stripInlineRuby(pill.initialText);
    setVal(p.base);
    setRuby(pill.initialRuby ?? p.ruby);
    setRubyStorage(pill.initialRubyStorage ?? 'inline');
    setShowRubyRow(Boolean(pill.initialRuby || p.ruby));
    activeFieldRef.current = 'lyric';
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(id);
  }, [pill.voiceLine, pill.targetSlot, pill.initialText, pill.initialRuby, pill.initialRubyStorage]);

  const firstHanzi = useMemo(() => {
    for (const ch of val) {
      if (POLYPHONE_CANDIDATES[ch]) return ch;
    }
    return '';
  }, [val]);
  const polyChips = firstHanzi ? POLYPHONE_CANDIDATES[firstHanzi] : [];

  const doCommit = (mode: 'overwrite' | 'ripple-insert' | 'delete', advance: -1 | 0 | 1) => {
    if (mode === 'delete') {
      onCommit('', 'delete', advance, { ruby: '', storage: rubyStorage });
      return;
    }
    const trimmed = val.trim();
    const cleanRuby = ruby.trim();
    const outText = rubyStorage === 'inline' && cleanRuby ? combineLyricWithRuby(trimmed, cleanRuby) : trimmed;
    onCommit(outText, mode, advance, { ruby: cleanRuby, storage: rubyStorage });
  };

  useEffect(() => {
    if (!actionRef) return;
    actionRef.current = (action: LyricAction) => {
      if (action.kind === 'commit') {
        doCommit('overwrite', 0);
        return;
      }
      if (action.kind === 'cancel') {
        onClose();
        return;
      }
      if (action.kind === 'insert_ruby') {
        setShowRubyRow(true);
        activeFieldRef.current = 'ruby';
        requestAnimationFrame(() => {
          const el = rubyInputRef.current;
          if (el) {
            el.focus();
            const len = el.value.length;
            try { el.setSelectionRange(len, len); } catch { /* ignore */ }
          }
        });
        return;
      }
      const isRuby = activeFieldRef.current === 'ruby' && showRubyRow;
      const el = isRuby ? rubyInputRef.current : inputRef.current;
      const curStr = el ? el.value : isRuby ? ruby : val;
      const start = el?.selectionStart ?? curStr.length;
      const end = el?.selectionEnd ?? start;
      let nextStr = curStr;
      let nextPos = start;
      if (action.kind === 'insert_text') {
        nextStr = curStr.slice(0, start) + action.text + curStr.slice(end);
        nextPos = start + action.text.length;
      } else if (action.kind === 'backspace') {
        if (end > start) {
          nextStr = curStr.slice(0, start) + curStr.slice(end);
          nextPos = start;
        } else if (start > 0) {
          nextStr = curStr.slice(0, start - 1) + curStr.slice(end);
          nextPos = start - 1;
        }
      } else if (action.kind === 'move_caret') {
        nextPos = Math.max(0, Math.min(curStr.length, start + action.delta));
      }
      if (isRuby) setRuby(nextStr);
      else setVal(nextStr);
      requestAnimationFrame(() => {
        const target = isRuby ? rubyInputRef.current : inputRef.current;
        if (target) {
          target.focus();
          try { target.setSelectionRange(nextPos, nextPos); } catch { /* ignore */ }
        }
      });
    };
    return () => {
      if (actionRef) actionRef.current = null;
    };
  });

  const posX = livePos ? livePos.x : pill.x;
  const posY = livePos ? livePos.y : pill.y;
  const vv = getVisualViewportBounds();
  const isPhone = vv.width < 768;
  const left = isPhone ? 8 : Math.max(12, Math.min(vv.width - 340, posX - 24));
  const top = isPhone
    ? Math.max(vv.offsetTop + 52, vv.offsetTop + vv.height - (showRubyRow || polyChips.length ? 98 : 66))
    : Math.max(vv.offsetTop + 54, Math.min(vv.offsetTop + vv.height - 110, posY + 6));

  return (
    <div
      className="lyric-pill"
      data-tymp-overlay="1"
      style={{
        left,
        top,
        flexDirection: 'column',
        alignItems: 'stretch',
        gap: 5,
        padding: '6px 8px',
        ...(isPhone ? { right: 8, maxWidth: 'calc(100vw - 16px)' } : { minWidth: 280 }),
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      title="Enter 确认 | Space/Tab 跳下一音 | Shift+Tab 上一音 | Shift+Enter 顺延插入 | Del 清空 | Esc 取消"
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
        <span className="lyric-pill-tag">词 #{pill.targetSlot + 1}{pill.isDraft ? '·草稿' : ''}</span>
        <input
          ref={inputRef}
          value={val}
          placeholder="输入歌词 / -"
          style={{ flex: 1, minWidth: 90 }}
          onFocus={() => { activeFieldRef.current = 'lyric'; }}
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
              doCommit(e.shiftKey ? 'ripple-insert' : 'overwrite', 0);
              return;
            }
            if (e.key === 'Tab') {
              e.preventDefault();
              doCommit('overwrite', e.shiftKey ? -1 : 1);
              return;
            }
            if (e.key === ' ' && val.trim().length > 0) {
              e.preventDefault();
              doCommit('overwrite', 1);
              return;
            }
            if (e.key === 'Delete' && val === '') {
              e.preventDefault();
              doCommit('delete', 0);
            }
          }}
        />
        <button
          type="button"
          className={`btn btn-sm ${showRubyRow || ruby ? 'btn-active' : 'btn-ghost-border'}`}
          style={{ height: 22, padding: '0 6px', fontSize: 10.5 }}
          title="展开/折叠读音注音（支持拼音、粤拼 yue:、音素 p:）"
          onClick={() => setShowRubyRow((v) => !v)}
        >
          注音
        </button>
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
            {gapStrategy === 'draft-sidecar' ? '草稿' : "补'-'"}
          </button>
        )}
        <button
          type="button"
          className="btn btn-sm btn-primary"
          style={{ height: 22, padding: '0 7px', fontSize: 11 }}
          onClick={() => doCommit('overwrite', 0)}
        >
          ✓
        </button>
      </div>

      {(showRubyRow || polyChips.length > 0) && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, borderTop: '1px solid var(--border-subtle)', paddingTop: 4 }}>
          {polyChips.length > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', fontSize: 10.5 }}>
              <span style={{ color: 'var(--text-muted)' }}>多音字「{firstHanzi}」:</span>
              {polyChips.map((cand) => (
                <button
                  key={cand}
                  type="button"
                  className={`btn btn-sm ${ruby === cand ? 'btn-primary' : 'btn-ghost-border'}`}
                  style={{ height: 20, padding: '0 6px', fontSize: 10.5 }}
                  onClick={() => {
                    setRuby(cand);
                    setShowRubyRow(true);
                  }}
                >
                  {cand}
                </button>
              ))}
            </div>
          )}
          {showRubyRow && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <span style={{ fontSize: 10.5, color: 'var(--text-muted)', flexShrink: 0 }}>读音</span>
              <input
                ref={rubyInputRef}
                value={ruby}
                placeholder="如 cháng / hang2 / yue:fut3 / p:t u i"
                style={{ flex: 1, fontSize: 11, height: 22, fontFamily: 'var(--font-mono)' }}
                onFocus={() => { activeFieldRef.current = 'ruby'; }}
                onChange={(e) => setRuby(e.target.value)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Escape') { e.preventDefault(); onClose(); }
                  else if (e.key === 'Enter') { e.preventDefault(); doCommit('overwrite', 0); }
                  else if (e.key === 'Tab') { e.preventDefault(); doCommit('overwrite', e.shiftKey ? -1 : 1); }
                }}
              />
              <button
                type="button"
                className="btn btn-sm btn-ghost-border"
                style={{ height: 22, padding: '0 5px', fontSize: 10 }}
                title="inline: 写入 .tymp（字[读音]）；sidecar: 仅写入 .tympproj.json"
                onClick={() => setRubyStorage((s) => (s === 'inline' ? 'sidecar' : 'inline'))}
              >
                {rubyStorage === 'inline' ? '内联' : '侧车'}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
