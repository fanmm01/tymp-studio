/**
 * Compact score overview minimap & rehearsal-mark bookmark strip.
 * Renders a lightweight canvas overview of all notes across all voices, loop range,
 * current playhead, and visible viewport box; supports click/drag horizontal navigation
 * and 1-click jumps to rehearsal marks (`&r"Verse"`, `&r"Chorus"`, etc.).
 */
import React, { useEffect, useMemo, useRef } from 'react';
import type { AstResponse } from '../api/types';

export interface RehearsalBookmark {
  label: string;
  col: number;
  line: number;
}

export interface ScoreMinimapProps {
  ast: AstResponse | null;
  totalCols: number;
  scrollX: number;
  viewportCols: number;
  playheadCol: number;
  playing: boolean;
  loopEnabled: boolean;
  loopRange: [number, number];
  onJumpCol: (col: number, line?: number) => void;
}

export function extractRehearsalBookmarks(ast: AstResponse | null): RehearsalBookmark[] {
  if (!ast) return [];
  const out: RehearsalBookmark[] = [];
  const seen = new Set<string>();
  for (const d of ast.directions ?? []) {
    if (d.kind === 'words' && d.text?.trim()) {
      const txt = d.text.trim();
      if (txt.length <= 24 && !/^(rit|rall|accel|a tempo|cresc|dim)/i.test(txt)) {
        const key = `${d.col}:${txt}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({ label: txt, col: d.col, line: 1 });
        }
      }
    }
  }
  for (const w of ast.works ?? []) {
    if (ast.works.length > 1) {
      const grp = ast.groups?.find((g) => g.work === w.index);
      if (grp) {
        out.push({ label: `作品${w.index + 1}: ${w.title || '未命名'}`, col: 0, line: grp.headLine });
      }
    }
  }
  out.sort((a, b) => a.col - b.col || a.line - b.line);
  return out.slice(0, 16);
}

export const ScoreMinimap: React.FC<ScoreMinimapProps> = ({
  ast,
  totalCols,
  scrollX,
  viewportCols,
  playheadCol,
  playing,
  loopEnabled,
  loopRange,
  onJumpCol,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const draggingRef = useRef(false);

  const bookmarks = useMemo(() => extractRehearsalBookmarks(ast), [ast]);
  const effectiveCols = Math.max(32, totalCols);

  useEffect(() => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    const rect = cvs.getBoundingClientRect();
    const w = Math.max(120, Math.floor(rect.width));
    const h = 24;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (cvs.width !== Math.floor(w * dpr) || cvs.height !== Math.floor(h * dpr)) {
      cvs.width = Math.floor(w * dpr);
      cvs.height = Math.floor(h * dpr);
    }
    const ctx = cvs.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const style = getComputedStyle(document.documentElement);
    const bg = style.getPropertyValue('--bg-panel-alt').trim() || '#141824';
    const accent = style.getPropertyValue('--accent').trim() || '#f59e0b';
    const accent2 = style.getPropertyValue('--accent-2').trim() || '#38bdf8';
    const border = style.getPropertyValue('--border-subtle').trim() || 'rgba(148,163,184,0.22)';

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    const voices = (ast?.voices ?? []).filter((v) => !v.isEmpty && (v.notes?.length ?? 0) > 0);
    const laneCount = Math.max(1, Math.min(voices.length, 8));
    const laneH = (h - 4) / laneCount;

    for (let vi = 0; vi < Math.min(voices.length, 8); vi++) {
      const v = voices[vi];
      const ly = 2 + vi * laneH;
      ctx.fillStyle = v.isMelody ? accent : v.isHarmony ? accent2 : 'rgba(148,163,184,0.6)';
      for (const n of v.notes ?? []) {
        if (n.isRest) continue;
        const nx = (n.col / effectiveCols) * w;
        const spanCols = Math.max(1, n.dur || 1);
        const nw = Math.max(1.5, (spanCols / effectiveCols) * w);
        ctx.fillRect(nx, ly, nw, Math.max(1.5, laneH - 1));
      }
    }

    // Rehearsal bookmark ticks
    ctx.fillStyle = '#34d399';
    for (const bm of bookmarks) {
      const bx = (bm.col / effectiveCols) * w;
      ctx.fillRect(bx, 0, 1.5, h);
    }

    // Loop range overlay
    if (loopEnabled && loopRange[1] > loopRange[0]) {
      const lx1 = (loopRange[0] / effectiveCols) * w;
      const lx2 = (loopRange[1] / effectiveCols) * w;
      ctx.fillStyle = 'rgba(245, 158, 11, 0.22)';
      ctx.fillRect(lx1, 0, Math.max(2, lx2 - lx1), h);
    }

    // Viewport highlight box
    const vx1 = Math.max(0, Math.min(w, (scrollX / effectiveCols) * w));
    const vw = Math.max(14, Math.min(w - vx1, (viewportCols / effectiveCols) * w));
    ctx.fillStyle = 'rgba(255, 255, 255, 0.11)';
    ctx.fillRect(vx1, 1, vw, h - 2);
    ctx.strokeStyle = border;
    ctx.lineWidth = 1;
    ctx.strokeRect(vx1 + 0.5, 1.5, Math.max(2, vw - 1), h - 3);

    // Playhead indicator
    if (playing || playheadCol > 0) {
      const px = Math.max(0, Math.min(w - 1, (playheadCol / effectiveCols) * w));
      ctx.fillStyle = '#ef4444';
      ctx.fillRect(px, 0, 1.5, h);
    }
  }, [ast, effectiveCols, scrollX, viewportCols, playheadCol, playing, loopEnabled, loopRange, bookmarks]);

  const jumpFromClientX = (clientX: number) => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    const rect = cvs.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    onJumpCol(Math.floor(ratio * effectiveCols));
  };

  if (!ast || (ast.voices?.length ?? 0) === 0) return null;

  return (
    <div
      data-testid="score-minimap"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        padding: '3px 8px',
        background: 'var(--bg-panel)',
        borderBottom: '1px solid var(--border-subtle)',
        flexShrink: 0,
      }}
    >
      {bookmarks.length > 0 && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            maxWidth: '42%',
            overflowX: 'auto',
            flexShrink: 0,
          }}
        >
          {bookmarks.map((bm, i) => (
            <button
              key={`${bm.label}-${bm.col}-${i}`}
              type="button"
              className="btn btn-sm btn-ghost-border"
              style={{ fontSize: 10.5, padding: '1px 6px', whiteSpace: 'nowrap' }}
              onClick={() => onJumpCol(bm.col, bm.line > 1 ? bm.line : undefined)}
              title={`跳至排练标记「${bm.label}」(列 ${bm.col})`}
            >
              {bm.label}
            </button>
          ))}
        </div>
      )}
      <canvas
        ref={canvasRef}
        style={{
          flex: 1,
          height: 24,
          cursor: 'pointer',
          borderRadius: 4,
          border: '1px solid var(--border-subtle)',
          display: 'block',
        }}
        title="总谱缩略导航：点击或拖动快速定位"
        onMouseDown={(e) => {
          draggingRef.current = true;
          jumpFromClientX(e.clientX);
        }}
        onMouseMove={(e) => {
          if (draggingRef.current) jumpFromClientX(e.clientX);
        }}
        onMouseUp={() => {
          draggingRef.current = false;
        }}
        onMouseLeave={() => {
          draggingRef.current = false;
        }}
      />
    </div>
  );
};
