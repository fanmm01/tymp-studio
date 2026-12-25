import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, ZoomIn, ZoomOut } from 'lucide-react';
import { api } from '../api/client';
import { audioEngine } from '../audio/AudioEngine';
import { colToMeasureBeat } from '../editor/beatNavigation';
import { measureToColRange } from '../editor/measureOps';
import { useStudioStore } from '../store/studioStore';

/**
 * In-app zero-dependency live 5-line Staff Notation preview powered by
 * lazily-loaded `opensheetmusicdisplay` (BSD-3-Clause), consuming live MusicXML 4.0
 * directly from WASM or Go C99 core without MuseScore 4.
 * Supports multi-work selection, playback cursor sync, and click-to-jump back to the grid editor caret.
 */
export const StaffPreviewPane: React.FC = () => {
  const content = useStudioStore((s) => s.content);
  const ast = useStudioStore((s) => s.ast);
  const caret = useStudioStore((s) => s.caret);
  const playing = useStudioStore((s) => s.playing);
  const playCol = useStudioStore((s) => s.playCol);
  const setCaret = useStudioStore((s) => s.setCaret);
  const seekPlay = useStudioStore((s) => s.seekPlay);

  const hostRef = useRef<HTMLDivElement>(null);
  const osmdRef = useRef<import('opensheetmusicdisplay').OpenSheetMusicDisplay | null>(null);
  const lastCursorMeasureRef = useRef(-1);

  const [zoom, setZoom] = useState(0.85);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;

  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [renderSeq, setRenderSeq] = useState(0);

  const workIdx = useMemo(() => {
    if (!ast) return 0;
    const curRow = ast.rows?.find((r) => r.line === caret.line);
    const curVoice =
      ast.voices?.find((v) => v.line === caret.line) ??
      (curRow && curRow.ownerVoiceIdx >= 0 ? ast.voices?.[curRow.ownerVoiceIdx] : undefined);
    const curGrp = curRow ? ast.groups?.find((g) => g.index === curRow.groupIdx) : undefined;
    return curVoice?.workIdx ?? curGrp?.work ?? 0;
  }, [ast, caret.line]);

  // Dispose OSMD instance cleanly on unmount (removes window resize listeners & DOM nodes)
  useEffect(() => {
    return () => {
      const inst = osmdRef.current as (import('opensheetmusicdisplay').OpenSheetMusicDisplay & { destroy?: () => void }) | null;
      osmdRef.current = null;
      if (inst) {
        try {
          if (typeof inst.destroy === 'function') inst.destroy();
          else inst.clear();
        } catch {
          /* ignore cleanup errors */
        }
      }
    };
  }, []);

  // Lazy-load OSMD & render live MusicXML whenever score text, workIdx, or refreshNonce changes
  useEffect(() => {
    if (!hostRef.current) return;
    if (!content.trim()) {
      try { osmdRef.current?.clear(); } catch { /* ignore */ }
      if (hostRef.current) hostRef.current.innerHTML = '';
      lastCursorMeasureRef.current = -1;
      setErr('');
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setErr('');
      try {
        const xmlText = await api.exportMusicXMLText(content, workIdx);
        if (cancelled || !hostRef.current) return;
        const { OpenSheetMusicDisplay } = await import('opensheetmusicdisplay');
        if (cancelled || !hostRef.current) return;

        if (!osmdRef.current) {
          osmdRef.current = new OpenSheetMusicDisplay(hostRef.current, {
            autoResize: true,
            backend: 'svg',
            drawTitle: true,
            drawComposer: true,
            drawPartNames: true,
            drawCredits: false,
            followCursor: true,
            disableCursor: false,
          });
        }
        osmdRef.current.zoom = zoomRef.current;
        await osmdRef.current.load(xmlText);
        if (cancelled) return;
        osmdRef.current.zoom = zoomRef.current;
        osmdRef.current.render();
        lastCursorMeasureRef.current = -1;
        setRenderSeq((s) => s + 1);
      } catch (ex) {
        if (!cancelled) {
          setErr(ex instanceof Error ? ex.message : String(ex));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 220);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [content, workIdx, refreshNonce]);

  // Apply zoom updates without re-fetching MusicXML, and re-sync cursor after render
  useEffect(() => {
    const osmd = osmdRef.current;
    if (!osmd || !osmd.IsReadyToRender()) return;
    try {
      osmd.zoom = zoom;
      osmd.render();
      lastCursorMeasureRef.current = -1;
      setRenderSeq((s) => s + 1);
    } catch {
      /* ignore resize race */
    }
  }, [zoom]);

  // Real-time playback cursor sync (advance OSMD cursor by measure index)
  useEffect(() => {
    const osmd = osmdRef.current;
    const cursor = osmd?.cursor;
    if (!osmd || !cursor || !ast || !osmd.IsReadyToRender()) return;
    const targetCol = playing ? playCol : caret.col;
    const mb = colToMeasureBeat(ast, workIdx, targetCol);
    if (mb.measure === lastCursorMeasureRef.current) return;
    try {
      cursor.show();
      if (mb.measure < lastCursorMeasureRef.current || lastCursorMeasureRef.current <= 0) {
        cursor.reset();
        lastCursorMeasureRef.current = 1;
      }
      let guard = 0;
      while (!cursor.iterator.EndReached && guard < 2000) {
        const curM = (cursor.iterator.CurrentMeasureIndex ?? 0) + 1;
        if (curM >= mb.measure) break;
        cursor.next();
        guard++;
      }
      lastCursorMeasureRef.current = mb.measure;
    } catch {
      /* ignore out-of-bounds cursor step */
    }
  }, [playing, playCol, caret.col, ast, workIdx, renderSeq]);

  // Click-to-jump from OSMD SVG measure back to grid editor caret
  const handleContainerClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const osmd = osmdRef.current;
    if (!osmd || !ast || !hostRef.current) return;
    const target = e.target as HTMLElement | null;
    const measEl = target?.closest?.('[id^="vf-"]') as HTMLElement | null;
    const totalMeasures = Math.max(1, ast.works?.[workIdx]?.maxMeasure ?? ast.works?.[0]?.maxMeasure ?? 1);
    let targetMeasure = 1;

    const svg = hostRef.current.querySelector('svg');
    if (svg) {
      const rect = svg.getBoundingClientRect();
      const relY = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
      const relX = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
      const gMeasures = osmd.GraphicSheet?.MeasureList;
      if (gMeasures && gMeasures.length > 0) {
        const unitPx = 10 * zoom;
        const clickX = (e.clientX - rect.left) / Math.max(1e-3, unitPx);
        const clickY = (e.clientY - rect.top) / Math.max(1e-3, unitPx);
        let bestDist = Infinity;
        let bestIdx = 0;
        for (let i = 0; i < gMeasures.length; i++) {
          const gm = gMeasures[i]?.[0];
          const pos = gm?.PositionAndShape?.AbsolutePosition;
          const sz = gm?.PositionAndShape?.Size;
          if (!pos || !sz) continue;
          const cx = pos.x + sz.width * 0.5;
          const cy = pos.y + sz.height * 0.5;
          const dist = Math.hypot(clickX - cx, (clickY - cy) * 2.5);
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = i;
          }
        }
        targetMeasure = bestIdx + 1;
      } else {
        targetMeasure = Math.max(1, Math.min(totalMeasures, Math.round((relY * 0.7 + relX * 0.3) * totalMeasures)));
      }
    } else if (measEl) {
      targetMeasure = 1;
    }

    const rng = measureToColRange(ast, workIdx, targetMeasure);
    if (rng) {
      setCaret({ line: caret.line, col: rng.startCol });
      if (playing) {
        seekPlay(rng.startCol);
        audioEngine.unlockFromGesture();
      }
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: '5px 10px',
          borderBottom: '1px solid var(--border-subtle)',
          fontSize: 11.5,
          flexWrap: 'wrap',
        }}
      >
        <span style={{ fontWeight: 600 }}>
          实时五线谱 (OSMD · 零依赖){(ast?.works?.length ?? 0) > 1 ? ` · 作品 #${workIdx + 1}` : ''}
        </span>
        <button className="btn btn-icon btn-sm" onClick={() => setZoom((z) => Math.max(0.5, +(z - 0.1).toFixed(2)))} title="缩小五线谱">
          <ZoomOut size={12} />
        </button>
        <span style={{ fontFamily: 'var(--font-mono)', minWidth: 36, textAlign: 'center' }}>
          {Math.round(zoom * 100)}%
        </span>
        <button className="btn btn-icon btn-sm" onClick={() => setZoom((z) => Math.min(1.6, +(z + 0.1).toFixed(2)))} title="放大五线谱">
          <ZoomIn size={12} />
        </button>
        <button className="btn btn-sm btn-ghost-border" onClick={() => setRefreshNonce((n) => n + 1)} disabled={loading}>
          <RefreshCw size={11} /> {loading ? '渲染中…' : '刷新'}
        </button>
        <span style={{ color: 'var(--text-muted)', fontSize: 11, marginLeft: 'auto' }}>
          点击五线谱小节可跳回画布光标
        </span>
      </div>

      {err && (
        <div style={{ padding: 10, color: 'var(--danger)', fontSize: 12 }}>
          五线谱实时渲染失败：{err}
        </div>
      )}

      <div
        onClick={handleContainerClick}
        style={{
          flex: 1,
          overflow: 'auto',
          background: '#ffffff',
          padding: '8px 12px',
          cursor: 'pointer',
          minHeight: 160,
        }}
      >
        <div ref={hostRef} />
      </div>
    </div>
  );
};

export default StaffPreviewPane;
