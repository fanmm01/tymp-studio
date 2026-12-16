import { describeKey } from '../editor/gridKeys';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  Delete,
  Keyboard,
  Volume2,
} from 'lucide-react';
import { audioEngine } from '../audio/AudioEngine';
import { dispatchGridAction, dispatchLyricAction } from '../canvas/gridActionBus';
import type { TouchSelectMode } from '../canvas/touchGestureController';
import type { AuxSym } from '../editor/auxTransaction';
import { getActiveTimeSeg } from '../editor/beatNavigation';
import { parseChordToMidi } from '../editor/chordCatalog';
import { selectionStats } from '../editor/selectionModel';
import { diatonicChordsForKey } from '../intellisense/providers';
import { hapticTap } from '../platform/mobileBridge';
import { useStudioStore } from '../store/studioStore';

export const SWIPE_OCT_THRESHOLD_PX = 24;

export const METER_PRESETS = [
  '2/4', '3/4', '4/4', '6/4', '3/8', '5/8', '6/8', '7/8', '9/8', '12/8',
] as const;

export const KEY_PRESETS = [
  '|=C', '|=G', '|=D', '|=A', '|=F', '|=bB', '|=bE', '|=bA', '|=bD', '|=Am', '|=Em', '|=Dm', '|=Fm',
] as const;

export const ORNAMENT_PRESETS = [
  '|g3', '|ga3', '|tr', '|mord', '|turn', '|arp', '|stac', '|。',
] as const;

export const DYN_PRESETS = [
  '|s1', '|s3', '|s5', '|s6', '|s7', '|s8', '|s10', '|si+', '|si-', '|sr',
] as const;

export const VS_PRESETS = [
  '|vs1-2', '|vs2-1', '|vs2-3', '|vs3-2',
] as const;

export const TEMPO_EXPR_PRESETS = [
  '|rit.', '|accel.', '|ve', '|vr',
] as const;

export const CHORD_SUFFIXES = [
  'maj7', 'm7', '7', 'mM7', 'dim7', 'm7b5', 'aug7', 'sus4', 'sus2', '7sus4',
  'add9', 'madd9', '6', 'm6', '6/9', '9', 'maj9', 'm9', '11', 'm11', '13',
  '7b9', '7#9', 'maj7#11', '5', '/', '_6', '_46', '_56', 'N.C.',
] as const;

const SEMI_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const SEMI_FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const ROMAN_MAJ = ['I', 'ii', 'iii', 'IV', 'V', 'vi', 'vii°'];
const ROMAN_MIN = ['i', 'ii°', 'III', 'iv', 'v', 'VI', 'VII'];

export interface ChordPadItem {
  roman: string;
  triad: string;
  seventh: string;
  midi: number[];
}

/**
 * Pure helper computing vertical swipe octave modifier on digits 1..7:
 * swipe up (>= 24px) => high octave `'`, swipe down (>= 24px) => low octave `.`.
 */
export function resolveSwipeOctave(deltaY: number, threshold = SWIPE_OCT_THRESHOLD_PX): "'" | '.' | undefined {
  if (deltaY <= -threshold) return "'";
  if (deltaY >= threshold) return '.';
  return undefined;
}

/**
 * Builds the 7 ordered diatonic chord buttons (triad + 7th + preview MIDI) for the given key,
 * verified against `diatonicChordsForKey`.
 */
export function buildDiatonicChordPad(fifths: number, isMinor: boolean): ChordPadItem[] {
  const valid = diatonicChordsForKey(fifths, isMinor);
  const names = fifths < 0 ? SEMI_FLAT : SEMI_SHARP;
  const rootSemi = (((fifths * 7) % 12) + 12) % 12;
  const scale = isMinor ? [0, 2, 3, 5, 7, 8, 10] : [0, 2, 4, 5, 7, 9, 11];
  const quals = isMinor
    ? ['m', 'min', '', 'm', 'm', '', '']
    : ['', 'm', 'm', '', '', 'm', 'min'];
  const q7 = isMinor
    ? ['m7', 'min7', 'maj7', 'm7', '7', 'maj7', '7']
    : ['maj7', 'm7', 'm7', 'maj7', '7', 'm7', 'min7'];
  const romans = isMinor ? ROMAN_MIN : ROMAN_MAJ;

  const out: ChordPadItem[] = [];
  for (let i = 0; i < 7; i++) {
    const semi = (rootSemi + scale[i]) % 12;
    const r = names[semi];
    const triad = r + quals[i];
    const seventh = r + q7[i];
    const baseMidi = 48 + semi;
    const third = quals[i] === '' ? 4 : 3;
    const fifth = quals[i] === 'min' ? 6 : 7;
    out.push({
      roman: romans[i],
      triad: valid.has(triad) ? triad : r,
      seventh: valid.has(seventh) ? seventh : `${r}7`,
      midi: [baseMidi, baseMidi + third, baseMidi + fifth],
    });
  }
  return out;
}

function useHoldRepeat(fn: () => void, initialDelayMs = 300, intervalMs = 65) {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const delayRef = useRef<number | null>(null);
  const ivRef = useRef<number | null>(null);
  const activePointerRef = useRef<number | null>(null);

  const stop = useCallback((e?: React.PointerEvent) => {
    if (e && activePointerRef.current !== null && e.pointerId !== activePointerRef.current) {
      return;
    }
    if (e && activePointerRef.current !== null) {
      try {
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch { /* ignore */ }
    }
    activePointerRef.current = null;
    if (delayRef.current !== null) {
      window.clearTimeout(delayRef.current);
      delayRef.current = null;
    }
    if (ivRef.current !== null) {
      window.clearInterval(ivRef.current);
      ivRef.current = null;
    }
  }, []);

  useEffect(() => {
    const cancel = () => stop();
    window.addEventListener('blur', cancel);
    document.addEventListener('visibilitychange', cancel);
    return () => {
      cancel();
      window.removeEventListener('blur', cancel);
      document.removeEventListener('visibilitychange', cancel);
    };
  }, [stop]);

  const start = useCallback((e: React.PointerEvent) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    stop();
    activePointerRef.current = e.pointerId;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch { /* ignore synthetic/unsupported environments */ }
    hapticTap('light');
    fnRef.current();
    delayRef.current = window.setTimeout(() => {
      ivRef.current = window.setInterval(() => {
        fnRef.current();
      }, intervalMs);
    }, initialDelayMs);
  }, [initialDelayMs, intervalMs, stop]);

  return {
    onPointerDown: start,
    onPointerUp: stop,
    onPointerCancel: stop,
    onLostPointerCapture: stop,
    onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
  };
}

interface DigitKeyProps {
  digit: string;
  compact?: boolean;
  onCommit: (digit: string, octSym?: "'" | '.') => void;
}

const SwipeDigitKey: React.FC<DigitKeyProps> = ({ digit, compact, onCommit }) => {
  const startYRef = useRef<number | null>(null);
  const [hint, setHint] = useState<"'" | '.' | undefined>(undefined);

  return (
    <button
      type="button"
      className={`mk-key mk-digit ${compact ? 'compact' : ''} ${hint === "'" ? 'swipe-up' : hint === '.' ? 'swipe-down' : ''}`}
      data-testid={`mk-digit-${digit}`}
      onPointerDown={(e) => {
        e.preventDefault();
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        startYRef.current = e.clientY;
        setHint(undefined);
      }}
      onPointerMove={(e) => {
        if (startYRef.current === null) return;
        const next = resolveSwipeOctave(e.clientY - startYRef.current);
        if (next !== hint) {
          setHint(next);
          if (next) hapticTap('light');
        }
      }}
      onPointerUp={(e) => {
        if (startYRef.current === null) return;
        const oct = resolveSwipeOctave(e.clientY - startYRef.current);
        startYRef.current = null;
        setHint(undefined);
        hapticTap('light');
        onCommit(digit, oct);
      }}
      onPointerCancel={() => {
        startYRef.current = null;
        setHint(undefined);
      }}
    >
      <span className="mk-digit-hint-top">&apos;</span>
      <span className="mk-digit-main">
        {digit}
        {hint && <sup className="mk-digit-badge">{hint}</sup>}
      </span>
      <span className="mk-digit-hint-bot">.</span>
    </button>
  );
};

interface Props {
  touchSelectMode: TouchSelectMode;
  onChangeTouchSelectMode: (m: TouchSelectMode) => void;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  compact?: boolean;
  lyricMode?: boolean;
}

export const MobileNotationKeypad: React.FC<Props> = ({
  touchSelectMode,
  onChangeTouchSelectMode,
  collapsed,
  onToggleCollapsed,
  compact = false,
  lyricMode = false,
}) => {
  const ast = useStudioStore((s) => s.ast);
  const caret = useStudioStore((s) => s.caret);
  const editMode = useStudioStore((s) => s.editMode);
  const selections = useStudioStore((s) => s.selections);
  const toggleEditMode = useStudioStore((s) => s.toggleEditMode);

  const [showMeterTray, setShowMeterTray] = useState(false);
  const [chordUse7th, setChordUse7th] = useState(false);

  const curRowRole = useMemo(() => {
    const r = ast?.rows?.find((row) => row.line === caret.line);
    return r?.role ?? 'numeric';
  }, [ast, caret.line]);

  const activeSeg = useMemo(() => {
    const curVoice = ast?.voices?.find((v) => v.line === caret.line);
    return getActiveTimeSeg(ast, curVoice?.workIdx ?? 0, caret.col);
  }, [ast, caret.line, caret.col]);

  const chordPad = useMemo(
    () => buildDiatonicChordPad(activeSeg?.fifths ?? 0, Boolean(activeSeg?.isMinor)),
    [activeSeg?.fifths, activeSeg?.isMinor]
  );

  const selCount = selections.length > 0 ? selectionStats(selections).cols : 0;

  const leftHold = useHoldRepeat(() => dispatchGridAction({ kind: 'arrow', dir: 'left' }));
  const rightHold = useHoldRepeat(() => dispatchGridAction({ kind: 'arrow', dir: 'right' }));
  const upHold = useHoldRepeat(() => dispatchGridAction({ kind: 'arrow', dir: 'up' }));
  const downHold = useHoldRepeat(() => dispatchGridAction({ kind: 'arrow', dir: 'down' }));
  const keys = useStudioStore(s => s.gridKeys);
  const spaceHold = useHoldRepeat(() => dispatchGridAction({ kind: 'space' }));
  const shiftSpaceHold = useHoldRepeat(() => dispatchGridAction({ kind: 'space', shift: true }));
  const bsHold = useHoldRepeat(() => {
    if (editMode === 'aux-ins') dispatchGridAction({ kind: 'aux_pop' });
    else dispatchGridAction({ kind: 'backspace' });
  });
  const shiftBsHold = useHoldRepeat(() => {
    dispatchGridAction({ kind: 'backspace', shift: true });
  });

  // Pillar 2b: While editing lyrics on mobile, NEVER keep note/aux keypad active (prevents stray `-` flattening off-screen notes!).
  // Render a compact Lyric Symbol Accessory Strip whose buttons use onPointerDown(preventDefault) to preserve IME focus.
  if (lyricMode) {
    const lyricSymbols: Array<{ label: string; text: string; title: string; accent?: boolean }> = [
      { label: '-', text: '-', title: '延音 / 拖腔 (-)', accent: true },
      { label: '+', text: '+', title: '连唱/加号 (+)' },
      { label: '，', text: '，', title: '中文逗号（不占音符格）' },
      { label: '。', text: '。', title: '中文句号（不占音符格）' },
      { label: '、', text: '、', title: '顿号（不占音符格）' },
      { label: '？', text: '？', title: '问号（不占音符格）' },
      { label: '！', text: '！', title: '感叹号（不占音符格）' },
      { label: '……', text: '……', title: '省略号（不占音符格）' },
    ];
    return (
      <section
        className="mobile-keypad compact"
        data-testid="mobile-lyric-strip"
        aria-label="歌词符号辅助条"
        onMouseDown={(e) => e.preventDefault()}
        onPointerDown={(e) => e.preventDefault()}
        style={{ padding: '5px 6px', gap: 4 }}
      >
        <div className="mk-util-row" style={{ gap: 4, flexWrap: 'nowrap', overflowX: 'auto' }}>
          <span
            className="badge badge-accent"
            style={{ fontSize: 10, padding: '2px 6px', flexShrink: 0 }}
          >
            歌词模式
          </span>
          {lyricSymbols.map((sym) => (
            <button
              key={sym.label}
              type="button"
              className={`mk-util-btn ${sym.accent ? 'active' : ''}`}
              data-testid={`ml-sym-${sym.label}`}
              title={sym.title}
              style={{ minWidth: 34, padding: '0 8px', fontWeight: 700 }}
              onPointerDown={(e) => {
                e.preventDefault();
                hapticTap('light');
                dispatchLyricAction({ kind: 'insert_text', text: sym.text });
              }}
            >
              {sym.label}
            </button>
          ))}
          <button
            type="button"
            className="mk-util-btn aux"
            data-testid="ml-sym-ruby"
            title="插入读音注音括号 []（如 长[cháng]）"
            style={{ padding: '0 8px', flexShrink: 0 }}
            onPointerDown={(e) => {
              e.preventDefault();
              hapticTap('light');
              dispatchLyricAction({ kind: 'insert_ruby' });
            }}
          >
            [注音]
          </button>
        </div>
        <div className="mk-util-row" style={{ gap: 4, justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', gap: 4 }}>
            <button
              type="button"
              className="mk-util-btn"
              data-testid="ml-space"
              onPointerDown={(e) => {
                e.preventDefault();
                hapticTap('light');
                dispatchLyricAction({ kind: 'insert_text', text: ' ' });
              }}
            >
              空格
            </button>
            <button
              type="button"
              className="mk-util-btn mk-icon"
              aria-label="光标左移"
              onPointerDown={(e) => {
                e.preventDefault();
                hapticTap('light');
                dispatchLyricAction({ kind: 'move_caret', delta: -1 });
              }}
            >
              <ArrowLeft size={15} />
            </button>
            <button
              type="button"
              className="mk-util-btn mk-icon"
              aria-label="光标右移"
              onPointerDown={(e) => {
                e.preventDefault();
                hapticTap('light');
                dispatchLyricAction({ kind: 'move_caret', delta: 1 });
              }}
            >
              <ArrowRight size={15} />
            </button>
            <button
              type="button"
              className="mk-util-btn mk-icon"
              aria-label="退格删除"
              onPointerDown={(e) => {
                e.preventDefault();
                hapticTap('light');
                dispatchLyricAction({ kind: 'backspace' });
              }}
            >
              <Delete size={15} />
            </button>
          </div>
          <div style={{ display: 'flex', gap: 4 }}>
            <button
              type="button"
              className="mk-util-btn"
              data-testid="ml-cancel"
              onPointerDown={(e) => {
                e.preventDefault();
                hapticTap('light');
                dispatchLyricAction({ kind: 'cancel' });
              }}
            >
              ✕ 取消
            </button>
            <button
              type="button"
              className="mk-util-btn active"
              data-testid="ml-commit"
              style={{ padding: '0 12px', fontWeight: 700 }}
              onPointerDown={(e) => {
                e.preventDefault();
                hapticTap('medium');
                dispatchLyricAction({ kind: 'commit' });
              }}
            >
              ✓ 确认
            </button>
          </div>
        </div>
      </section>
    );
  }

  if (collapsed) {
    return (
      <div className="mk-collapsed-bar">
        <button
          type="button"
          className="mk-pill-btn mk-pill-accent"
          data-testid="mk-expand-btn"
          onClick={onToggleCollapsed}
        >
          <Keyboard size={15} />
          <span>简谱键盘 ({editMode === 'aux-ins' ? 'AUX' : 'EDIT'})</span>
          <ChevronUp size={15} />
        </button>
        <button
          type="button"
          className="mk-pill-btn"
          data-testid="mk-collapsed-syskb-btn"
          onClick={() => {
            hapticTap('light');
            dispatchGridAction({ kind: 'open_text_edit' });
          }}
        >
          <Keyboard size={14} />
          <span>唤起键盘</span>
        </button>
      </div>
    );
  }

  const auxSyms: { sym: AuxSym; label: string; sub: string }[] = [
    { sym: "'", label: "'", sub: '高八度' },
    { sym: '.', label: '.', sub: '低八度' },
    { sym: '*', label: '*', sub: '还原高' },
    { sym: '+', label: '+', sub: '升半音' },
    { sym: '-', label: '-', sub: '降半音' },
    { sym: '~', label: '~', sub: '还原号' },
  ];

  const panelKind: 'aux' | 'aux_row' | 'chord' | 'group_head' | 'edit' =
    editMode === 'aux-ins'
      ? 'aux'
      : curRowRole === 'chord'
      ? 'chord'
      : curRowRole === 'group_head'
      ? 'group_head'
      : curRowRole === 'aux'
      ? 'aux_row'
      : 'edit';

  return (
    <section
      className={`mobile-keypad ${compact ? 'compact' : ''}`}
      data-testid="mobile-notation-keypad"
      aria-label="移动端简谱输入板"
      onMouseDown={(e) => e.preventDefault()}
    >
      {/* Top horizontal utility strip: mode, select modes, arrows, Space, Tab, Shift+Tab, Backspace, Del, collapse */}
      <div className="mk-util-row">
        <button
          type="button"
          className={`mk-util-btn ${editMode === 'aux-ins' ? 'aux' : 'active'}`}
          data-testid="mk-mode-toggle"
          onClick={() => {
            hapticTap('medium');
            toggleEditMode();
          }}
        >
          {editMode === 'aux-ins' ? 'AUX' : 'EDIT'}
        </button>

        <div className="mk-seg-group" role="group" aria-label="选区模式">
          <button
            type="button"
            className={`mk-seg-btn ${touchSelectMode === 'normal' ? 'active' : ''}`}
            onClick={() => onChangeTouchSelectMode('normal')}
            title="单选 / 单指平移"
          >
            单选
          </button>
          <button
            type="button"
            className={`mk-seg-btn ${touchSelectMode === 'add' ? 'active' : ''}`}
            onClick={() => onChangeTouchSelectMode(touchSelectMode === 'add' ? 'normal' : 'add')}
            title="离散加选 (等价 Ctrl+单击)"
          >
            +加选
          </button>
          <button
            type="button"
            className={`mk-seg-btn ${touchSelectMode === 'range' ? 'active' : ''}`}
            onClick={() => onChangeTouchSelectMode(touchSelectMode === 'range' ? 'normal' : 'range')}
            title="单指拖拽框选 (等价 Shift+拖拽)"
          >
            ▢框选
          </button>
          <button
            type="button"
            className="mk-seg-btn"
            onClick={() => {
              hapticTap('light');
              dispatchGridAction({ kind: 'select_all' });
            }}
            title="全选当前行 (Ctrl+A)"
          >
            全选
          </button>
        </div>

        <button type="button" className="mk-util-btn mk-icon mk-hold-key" {...leftHold} aria-label="左移一列">
          <ArrowLeft size={16} />
        </button>
        <button type="button" className="mk-util-btn mk-icon mk-hold-key" {...rightHold} aria-label="右移一列">
          <ArrowRight size={16} />
        </button>
        <button type="button" className="mk-util-btn mk-icon mk-hold-key" {...upHold} aria-label="上一行">
          <ArrowUp size={16} />
        </button>
        <button type="button" className="mk-util-btn mk-icon mk-hold-key" {...downHold} aria-label="下一行">
          <ArrowDown size={16} />
        </button>

        <button
          type="button"
          className="mk-util-btn"
          data-testid="mk-space" {...spaceHold}
          title={describeKey(keys, 'space')}
        >␣空格</button>
        <button type="button" className="mk-util-btn mk-hold-key" data-testid="mk-shift-space"
          {...shiftSpaceHold} title={describeKey(keys, 'shiftSpace')} aria-label={'Shift+Space ' + describeKey(keys, 'shiftSpace')}
        >⇧␣</button>
        <button
          type="button"
          className="mk-util-btn"
          data-testid="mk-tab"
          onClick={() => {
            hapticTap('light');
            dispatchGridAction({ kind: 'tab', shift: false });
          }}
        >
          Tab 1拍
        </button>
        <button
          type="button"
          className="mk-util-btn"
          data-testid="mk-shift-tab"
          onClick={() => {
            hapticTap('light');
            dispatchGridAction({ kind: 'tab', shift: true });
          }}
        >
          ⇧Tab
        </button>
        <button type="button" className="mk-util-btn mk-icon mk-hold-key" {...bsHold} aria-label={editMode === 'aux-ins' ? '弹出' : describeKey(keys, 'backspace')} data-testid="mk-backspace">
          <Delete size={16} />
        </button>
        <button
          type="button"
          className="mk-util-btn mk-hold-key"
          {...shiftBsHold}
          aria-label={'Shift+Backspace ' + describeKey(keys, 'shiftBackspace')}
          title={editMode === 'aux-ins' ? '弹出' : describeKey(keys, 'shiftBackspace')}
          data-testid="mk-shift-backspace"
        >
          ⇧⌫
        </button>
        <button
          type="button"
          className="mk-util-btn"
          data-testid="mk-del"
          onClick={() => {
            hapticTap('light');
            dispatchGridAction({ kind: 'delete' });
          }}
        >
          Del
        </button>
        <button
          type="button"
          className="mk-util-btn mk-icon"
          data-testid="mk-syskb-btn"
          aria-label="唤起系统键盘自定义编辑"
          title="唤起系统键盘，自由编辑当前行/附加行/指令"
          onClick={() => {
            hapticTap('light');
            dispatchGridAction({ kind: 'open_text_edit' });
          }}
        >
          <Keyboard size={16} />
        </button>
        <button
          type="button"
          className="mk-util-btn mk-icon"
          data-testid="mk-collapse-btn"
          onClick={onToggleCollapsed}
          aria-label="收起简谱键盘"
        >
          <ChevronDown size={16} />
        </button>
      </div>

      {/* Quick Meter Picker Tray */}
      {showMeterTray && (
        <div className="mk-meter-tray" data-testid="mk-meter-tray">
          {METER_PRESETS.map((m) => (
            <button
              key={m}
              type="button"
              className={`mk-tray-chip ${m === '7/8' ? 'highlight' : ''}`}
              onClick={() => {
                hapticTap('medium');
                setShowMeterTray(false);
                dispatchGridAction({ kind: 'insert_meter', token: `|${m}` });
              }}
            >
              |{m}
            </button>
          ))}
          <button
            type="button"
            className="mk-tray-chip"
            onClick={() => {
              setShowMeterTray(false);
              dispatchGridAction({ kind: 'open_meter_pop', preset: '|7/8' });
            }}
          >
            自定义…
          </button>
        </div>
      )}

      {/* Main Pad Body: switches automatically by mode & active row role */}
      {panelKind === 'edit' && (
        <div className="mk-body">
          <div className="mk-row mk-row-digits">
            {['1', '2', '3', '4', '5', '6', '7'].map((d) => (
              <SwipeDigitKey
                key={d}
                digit={d}
                compact={compact}
                onCommit={(digit, octSym) => dispatchGridAction({ kind: 'note_with_oct', digit, octSym })}
              />
            ))}
          </div>
          <div className="mk-row mk-row-symbols">
            {[
              { lbl: '0', sub: '休', txt: '0' },
              { lbl: '-', sub: '降', txt: '-' },
              { lbl: '_', sub: '延', txt: '_' },
              { lbl: '+', sub: '升', txt: '+' },
              { lbl: "'", sub: '高', txt: "'" },
              { lbl: '.', sub: '低', txt: '.' },
              { lbl: '*', sub: '中', txt: '*' },
              { lbl: '%', sub: '连', txt: '%' },
              { lbl: '[', sub: '分', txt: '[' },
              { lbl: ']', sub: '分', txt: ']' },
              { lbl: '=', sub: '替', txt: '=' },
            ].map((it) => (
              <button
                key={it.lbl}
                type="button"
                className="mk-key mk-sym"
                title={it.txt === '_' ? '延续前音' : it.sub}
                data-testid={'mk-symbol-' + it.txt}
                onClick={() => {
                  hapticTap('light');
                  dispatchGridAction({ kind: 'type', text: it.txt });
                }}
              >
                <span>{it.lbl}</span>
                {!compact && <small>{it.sub}</small>}
              </button>
            ))}
          </div>
          <div className="mk-row mk-row-actions">
            <button
              type="button"
              className={`mk-key mk-act ${showMeterTray ? 'active' : ''}`}
              data-testid="mk-meter-btn"
              onClick={() => setShowMeterTray((v) => !v)}
            >
              |7/8 拍号
            </button>
            <button
              type="button"
              className="mk-key mk-act"
              data-testid="mk-tempo-btn"
              onClick={() => {
                hapticTap('light');
                dispatchGridAction({ kind: 'open_text_edit', initial: '|vb', preferAux: true, title: '插入变速 (|vb / |vbr / |vs)' });
              }}
            >
              |vb 变速
            </button>
            <button
              type="button"
              className="mk-key mk-act"
              onClick={() => {
                hapticTap('light');
                dispatchGridAction({ kind: 'type', text: '~' });
              }}
            >
              ~ 还原
            </button>
            <button
              type="button"
              className="mk-key mk-act"
              onClick={() => {
                hapticTap('light');
                dispatchGridAction({ kind: 'octave_shift', dir: 1 });
              }}
            >
              Alt↑ 升八度
            </button>
            <button
              type="button"
              className="mk-key mk-act"
              onClick={() => {
                hapticTap('light');
                dispatchGridAction({ kind: 'octave_shift', dir: -1 });
              }}
            >
              Alt↓ 降八度
            </button>
            <button
              type="button"
              className="mk-key mk-act mk-lyric-btn"
              data-testid="mk-lyric-btn"
              onClick={() => {
                hapticTap('light');
                dispatchGridAction({ kind: 'open_inline_lyric' });
              }}
            >
              词 · 填词
            </button>
          </div>
        </div>
      )}

      {panelKind === 'aux' && (
        <div className="mk-body mk-aux-body">
          <div className="mk-row mk-row-aux">
            {auxSyms.map((it) => (
              <button
                key={it.sym}
                type="button"
                className="mk-key mk-aux-key"
                data-testid={`mk-aux-${it.sym}`}
                onClick={() => {
                  hapticTap('light');
                  dispatchGridAction({ kind: 'aux_sym', sym: it.sym });
                }}
              >
                <span className="mk-aux-sym">{it.label}</span>
                <small>{selCount > 1 ? `×${selCount}` : it.sub}</small>
              </button>
            ))}
          </div>
          <div className="mk-row mk-row-actions">
            <button
              type="button"
              className="mk-key mk-act"
              data-testid="mk-aux-oct-up"
              onClick={() => {
                hapticTap('medium');
                dispatchGridAction({ kind: 'octave_shift', dir: 1 });
              }}
            >
              Alt↑ {selCount > 1 ? `×${selCount}` : '升八'}
            </button>
            <button
              type="button"
              className="mk-key mk-act"
              data-testid="mk-aux-oct-down"
              onClick={() => {
                hapticTap('medium');
                dispatchGridAction({ kind: 'octave_shift', dir: -1 });
              }}
            >
              Alt↓ {selCount > 1 ? `×${selCount}` : '降八'}
            </button>
            <button
              type="button"
              className="mk-key mk-act mk-hold-key"
              {...bsHold}
            >
              弹出 ⌫
            </button>
            <button
              type="button"
              className="mk-key mk-act"
              onClick={() => dispatchGridAction({ kind: 'open_seg_pop', initial: '|@[]' })}
            >
              |@[…]
            </button>
            <button
              type="button"
              className="mk-key mk-act"
              onClick={() => dispatchGridAction({ kind: 'open_seg_pop', initial: '|>' })}
            >
              |&gt;…|
            </button>
            <button
              type="button"
              className="mk-key mk-act"
              onClick={() => dispatchGridAction({ kind: 'open_seg_pop', initial: '|__' })}
            >
              |__
            </button>
            <button
              type="button"
              className="mk-key mk-act mk-lyric-btn"
              onClick={() => dispatchGridAction({ kind: 'open_lyric_pill' })}
            >
              &quot; 气泡词
            </button>
          </div>
        </div>
      )}

      {panelKind === 'chord' && (
        <div className="mk-body">
          <div className="mk-row mk-row-chords">
            {chordPad.map((ch) => {
              const tok = chordUse7th ? ch.seventh : ch.triad;
              const audMidi = chordUse7th ? parseChordToMidi(tok) : ch.midi;
              return (
                <div key={ch.roman} className="mk-chord-cell">
                  <button
                    type="button"
                    className="mk-key mk-chord-btn"
                    onClick={() => {
                      hapticTap('light');
                      audioEngine.auditionChord(audMidi);
                      dispatchGridAction({ kind: 'insert_chord', token: tok });
                    }}
                  >
                    <span className="mk-chord-roman">{ch.roman}</span>
                    <span className="mk-chord-name">{tok}</span>
                  </button>
                  <button
                    type="button"
                    className="mk-chord-aud"
                    aria-label={`试听 ${tok}`}
                    onClick={() => audioEngine.auditionChord(audMidi)}
                  >
                    <Volume2 size={11} />
                  </button>
                </div>
              );
            })}
          </div>
          <div className="mk-row mk-row-scroll">
            <button
              type="button"
              className={`mk-tray-chip ${chordUse7th ? 'highlight' : ''}`}
              onClick={() => setChordUse7th((v) => !v)}
            >
              {chordUse7th ? '七和弦' : '三和弦'}
            </button>
            {CHORD_SUFFIXES.map((sfx) => (
              <button
                key={sfx}
                type="button"
                className="mk-tray-chip"
                onClick={() => {
                  hapticTap('light');
                  dispatchGridAction({ kind: 'type', text: sfx === 'N.C.' ? '- ' : sfx });
                }}
              >
                {sfx}
              </button>
            ))}
          </div>
        </div>
      )}

      {panelKind === 'aux_row' && (
        <div className="mk-body" data-testid="mk-aux-row-panel">
          <div className="mk-row mk-row-scroll">
            <button
              type="button"
              className="mk-tray-chip highlight"
              data-testid="mk-aux-vb-btn"
              onClick={() => {
                hapticTap('light');
                dispatchGridAction({ kind: 'open_text_edit', initial: '|vb', title: '附加行速度 (|vb四分)' });
              }}
            >
              |vb…
            </button>
            <button
              type="button"
              className="mk-tray-chip highlight"
              data-testid="mk-aux-vbr-btn"
              onClick={() => {
                hapticTap('light');
                dispatchGridAction({ kind: 'open_text_edit', initial: '|vbr', title: '附加行联动速度 (|vbr)' });
              }}
            >
              |vbr…
            </button>
            {VS_PRESETS.map((vs) => (
              <button
                key={vs}
                type="button"
                className="mk-tray-chip"
                onClick={() => {
                  hapticTap('light');
                  dispatchGridAction({ kind: 'insert_directive', token: vs });
                }}
              >
                {vs}
              </button>
            ))}
            <button
              type="button"
              className="mk-tray-chip"
              onClick={() => {
                hapticTap('light');
                dispatchGridAction({ kind: 'open_text_edit', initial: '|vs6-4', title: '比例变速 (|vsA-B)' });
              }}
            >
              |vs…
            </button>
            {TEMPO_EXPR_PRESETS.map((t) => (
              <button
                key={t}
                type="button"
                className="mk-tray-chip"
                onClick={() => {
                  hapticTap('light');
                  dispatchGridAction({ kind: 'insert_directive', token: t });
                }}
              >
                {t}
              </button>
            ))}
          </div>
          <div className="mk-row mk-row-scroll">
            {DYN_PRESETS.map((d) => (
              <button
                key={d}
                type="button"
                className="mk-tray-chip"
                onClick={() => {
                  hapticTap('light');
                  dispatchGridAction({ kind: 'insert_directive', token: d });
                }}
              >
                {d}
              </button>
            ))}
            <button
              type="button"
              className="mk-tray-chip"
              onClick={() => dispatchGridAction({ kind: 'open_text_edit', initial: '|@[]', title: '固定变音段' })}
            >
              |@[…]
            </button>
            <button
              type="button"
              className="mk-tray-chip"
              onClick={() => dispatchGridAction({ kind: 'open_text_edit', initial: '|>', title: '音区段' })}
            >
              |&gt;…|
            </button>
            <button
              type="button"
              className="mk-tray-chip"
              onClick={() => dispatchGridAction({ kind: 'insert_directive', token: '|vt' })}
            >
              |vt
            </button>
          </div>
          <div className="mk-row mk-row-aux">
            {auxSyms.map((it) => (
              <button
                key={it.sym}
                type="button"
                className="mk-key mk-aux-key"
                onClick={() => {
                  hapticTap('light');
                  dispatchGridAction({ kind: 'type', text: it.sym });
                }}
              >
                <span className="mk-aux-sym">{it.label}</span>
                <small>{it.sub}</small>
              </button>
            ))}
          </div>
        </div>
      )}

      {panelKind === 'group_head' && (
        <div className="mk-body" data-testid="mk-group-head-panel">
          <div className="mk-row mk-row-scroll">
            {METER_PRESETS.map((m) => (
              <button
                key={m}
                type="button"
                className={`mk-tray-chip ${m === '7/8' ? 'highlight' : ''}`}
                onClick={() => {
                  hapticTap('medium');
                  dispatchGridAction({ kind: 'insert_directive', token: `|${m}` });
                }}
              >
                |{m}
              </button>
            ))}
          </div>
          <div className="mk-row mk-row-scroll">
            {VS_PRESETS.map((vs) => (
              <button
                key={vs}
                type="button"
                className="mk-tray-chip highlight"
                data-testid={`mk-gh-${vs.slice(1)}`}
                onClick={() => {
                  hapticTap('medium');
                  dispatchGridAction({ kind: 'insert_directive', token: vs });
                }}
              >
                {vs}
              </button>
            ))}
            <button
              type="button"
              className="mk-tray-chip highlight"
              data-testid="mk-gh-vb-custom"
              onClick={() => {
                hapticTap('light');
                dispatchGridAction({ kind: 'open_text_edit', initial: '|vb', title: '组头速度 (|vb四分)' });
              }}
            >
              |vb…
            </button>
            <button
              type="button"
              className="mk-tray-chip highlight"
              data-testid="mk-gh-vbr-custom"
              onClick={() => {
                hapticTap('light');
                dispatchGridAction({ kind: 'open_text_edit', initial: '|vbr', title: '组头联动速度 (|vbr)' });
              }}
            >
              |vbr…
            </button>
            <button
              type="button"
              className="mk-tray-chip"
              data-testid="mk-gh-vs-custom"
              onClick={() => {
                hapticTap('light');
                dispatchGridAction({ kind: 'open_text_edit', initial: '|vs6-4', title: '比例变速 (|vsA-B)' });
              }}
            >
              |vs…
            </button>
            {TEMPO_EXPR_PRESETS.map((t) => (
              <button
                key={t}
                type="button"
                className="mk-tray-chip"
                onClick={() => {
                  hapticTap('light');
                  dispatchGridAction({ kind: 'insert_directive', token: t });
                }}
              >
                {t}
              </button>
            ))}
          </div>
          <div className="mk-row mk-row-scroll">
            {KEY_PRESETS.map((k) => (
              <button
                key={k}
                type="button"
                className="mk-tray-chip"
                onClick={() => {
                  hapticTap('light');
                  dispatchGridAction({ kind: 'insert_directive', token: k });
                }}
              >
                {k}
              </button>
            ))}
            {DYN_PRESETS.map((d) => (
              <button
                key={d}
                type="button"
                className="mk-tray-chip"
                onClick={() => {
                  hapticTap('light');
                  dispatchGridAction({ kind: 'insert_directive', token: d });
                }}
              >
                {d}
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
};
