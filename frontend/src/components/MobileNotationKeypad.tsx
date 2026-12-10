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
import { dispatchGridAction } from '../canvas/gridActionBus';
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
  '|=C', '|=G', '|=D', '|=A', '|=F', '|=bB', '|=bE', '|=Am', '|=Em', '|=Dm',
] as const;

export const DYN_PRESETS = [
  '|s1', '|s3', '|s5', '|s6', '|s7', '|s8', '|s10', '|si+', '|si-', '|sr',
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

  useEffect(() => () => stop(), [stop]);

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
}

export const MobileNotationKeypad: React.FC<Props> = ({
  touchSelectMode,
  onChangeTouchSelectMode,
  collapsed,
  onToggleCollapsed,
  compact = false,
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
  const bsHold = useHoldRepeat(() => {
    if (editMode === 'aux-ins') dispatchGridAction({ kind: 'aux_pop' });
    else dispatchGridAction({ kind: 'backspace' });
  });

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

  const panelKind: 'aux' | 'chord' | 'group_head' | 'edit' =
    editMode === 'aux-ins'
      ? 'aux'
      : curRowRole === 'chord'
      ? 'chord'
      : curRowRole === 'group_head'
      ? 'group_head'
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
          data-testid="mk-space"
          onClick={() => {
            hapticTap('light');
            dispatchGridAction({ kind: 'space' });
          }}
        >
          ␣空格
        </button>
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
        <button type="button" className="mk-util-btn mk-icon mk-hold-key" {...bsHold} aria-label="退格 / 弹出" data-testid="mk-backspace">
          <Delete size={16} />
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
              { lbl: '-', sub: '延', txt: '-' },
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
              |7/8 改拍号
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

      {panelKind === 'group_head' && (
        <div className="mk-body">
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
            <button
              type="button"
              className="mk-tray-chip highlight"
              onClick={() => dispatchGridAction({ kind: 'insert_directive', token: '|vb120' })}
            >
              |vb120
            </button>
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
          </div>
        </div>
      )}
    </section>
  );
};
