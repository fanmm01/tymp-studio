import React from 'react';
import { Volume2 } from 'lucide-react';
import { getVisualViewportBounds } from '../hooks/useViewportMode';
import { buildFretboardSvgData, type CompletionItem } from '../intellisense/providers';

interface Props {
  items: CompletionItem[];
  selectedIndex: number;
  x: number;
  y: number;
  onSelect: (item: CompletionItem) => void;
  onHover: (idx: number) => void;
  onAudition?: (midi: number[]) => void;
}

export const FretboardSvg: React.FC<{ frets: string; width?: number }> = ({ frets, width = 74 }) => {
  const { strings, baseFret } = buildFretboardSvgData(frets);
  const h = Math.round(width * 1.12);
  const padX = 11;
  const padTop = 16;
  const gridW = width - padX * 2;
  const gridH = h - padTop - 8;
  const sx = gridW / 5;
  const fy = gridH / 4;

  return (
    <svg width={width} height={h} viewBox={`0 0 ${width} ${h}`} style={{ display: 'block', flexShrink: 0 }}>
      {baseFret === 1 ? (
        <line x1={padX} y1={padTop} x2={padX + gridW} y2={padTop} stroke="currentColor" strokeWidth={2.4} />
      ) : (
        <text x={2} y={padTop + fy * 0.75} fontSize={8} fill="var(--text-muted)" fontFamily="var(--font-mono)">
          {baseFret}
        </text>
      )}
      {[0, 1, 2, 3, 4].map((f) => (
        <line
          key={f}
          x1={padX}
          y1={padTop + f * fy}
          x2={padX + gridW}
          y2={padTop + f * fy}
          stroke="var(--border-strong)"
          strokeWidth={1}
        />
      ))}
      {[0, 1, 2, 3, 4, 5].map((s) => (
        <line
          key={s}
          x1={padX + s * sx}
          y1={padTop}
          x2={padX + s * sx}
          y2={padTop + gridH}
          stroke="var(--text-muted)"
          strokeWidth={s < 2 ? 1.3 : 0.9}
        />
      ))}
      {strings.map((v, s) => {
        const cx = padX + s * sx;
        if (v === 'x') {
          return (
            <text key={s} x={cx} y={padTop - 4} fontSize={8} textAnchor="middle" fill="var(--danger)">
              ×
            </text>
          );
        }
        if (v === 0) {
          return (
            <circle key={s} cx={cx} cy={padTop - 6.5} r={2.4} fill="none" stroke="var(--playhead)" strokeWidth={1.1} />
          );
        }
        const rel = v - baseFret + 1;
        if (rel >= 1 && rel <= 4) {
          return <circle key={s} cx={cx} cy={padTop + (rel - 0.5) * fy} r={3.3} fill="var(--accent)" />;
        }
        return null;
      })}
    </svg>
  );
};

export const AutocompletePopup: React.FC<Props> = ({
  items,
  selectedIndex,
  x,
  y,
  onSelect,
  onHover,
  onAudition,
}) => {
  if (!items.length) return null;
  const active = items[selectedIndex] ?? items[0];
  const vv = getVisualViewportBounds();
  const isPhone = vv.width < 768;
  const desiredW = active?.fretboard ? 360 : 300;
  const popW = isPhone
    ? Math.max(200, Math.min(480, vv.width - 16))
    : Math.min(desiredW, Math.max(200, vv.width - 16));
  const left = isPhone ? 8 : Math.max(8, Math.min(vv.width - popW - 8, x));
  const topFloor = vv.offsetTop + Math.min(48, Math.max(8, vv.height * 0.12));
  const top = isPhone
    ? Math.max(topFloor, vv.offsetTop + vv.height - Math.min(236, Math.floor(vv.height * 0.6)))
    : Math.max(topFloor, Math.min(vv.offsetTop + vv.height - Math.min(280, Math.floor(vv.height * 0.65)), y));
  const listMaxH = Math.max(96, Math.min(248, vv.offsetTop + vv.height - top - 16));

  return (
    <div
      className="floating-pop"
      style={{ left, top, width: popW, maxWidth: 'calc(100vw - 16px)', display: 'flex' }}
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div style={{ flex: 1, maxHeight: listMaxH, overflowY: 'auto', padding: '4px 0' }}>
        {items.map((it, idx) => (
          <div
            key={it.id}
            className={`ac-item ${idx === selectedIndex ? 'selected' : ''}`}
            onMouseEnter={() => onHover(idx)}
            onClick={() => onSelect(it)}
          >
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span className="ac-label">{it.label}</span>
                {it.badge && (
                  <span className={`badge ${it.badge === '顺阶' ? 'badge-success' : 'badge-accent'}`}>
                    {it.badge}
                  </span>
                )}
              </div>
              <div className="ac-detail">{it.detail}</div>
            </div>
            {it.previewMidi && onAudition && (
              <button
                type="button"
                className="btn btn-icon btn-sm"
                title="试听和弦 (Alt+P)"
                onClick={(e) => {
                  e.stopPropagation();
                  onAudition(it.previewMidi!);
                }}
              >
                <Volume2 size={12} />
              </button>
            )}
          </div>
        ))}
        <div
          style={{
            padding: '4px 10px 2px',
            borderTop: '1px solid var(--border-subtle)',
            fontSize: 10,
            color: 'var(--text-muted)',
            display: 'flex',
            justifyContent: 'space-between',
          }}
        >
          <span>↑↓ 选择 · Enter/Tab 插入</span>
          {active?.previewMidi ? <span>Alt+P 试听</span> : <span>Esc 关闭</span>}
        </div>
      </div>
      {active?.fretboard && (
        <div
          style={{
            width: 92,
            borderLeft: '1px solid var(--border-subtle)',
            padding: 8,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 4,
            background: 'var(--bg-panel)',
          }}
        >
          <span style={{ fontSize: 11, fontWeight: 700, fontFamily: 'var(--font-mono)' }}>
            {active.label.replace(/[{}]/g, '').split('/')[0]}
          </span>
          <FretboardSvg frets={active.fretboard} width={74} />
          <span style={{ fontSize: 9.5, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
            {active.fretboard}
          </span>
        </div>
      )}
    </div>
  );
};
