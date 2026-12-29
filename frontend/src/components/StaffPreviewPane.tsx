import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Maximize2, Minimize2, RefreshCw, ZoomIn, ZoomOut } from 'lucide-react';
import { api } from '../api/client';
import { audioEngine } from '../audio/AudioEngine';
import { colToMeasureBeat } from '../editor/beatNavigation';
import { measureToColRange } from '../editor/measureOps';
import { useStudioStore } from '../store/studioStore';

export interface MusicXmlPartInfo {
  id: string;
  name: string;
  isVocal: boolean;
}

function unescapeXmlText(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/**
 * Extracts `<score-part id="...">` descriptors from a MusicXML partwise document.
 * Uses DOMParser when available (handles quotes, entities, nested markup) with a safe regex fallback.
 */
export function listMusicXmlParts(xmlText: string): MusicXmlPartInfo[] {
  const out: MusicXmlPartInfo[] = [];
  if (!xmlText.trim()) return out;

  const pushPart = (id: string, rawName: string) => {
    const name = rawName.trim() || id;
    const low = `${id} ${name}`.toLowerCase();
    const isVocal =
      id === 'P0' ||
      /^h\d+$/i.test(id) ||
      low.includes('melody') ||
      low.includes('harmony') ||
      low.includes('vocal') ||
      low.includes('主唱') ||
      low.includes('人声') ||
      low.includes('和声');
    out.push({ id, name, isVocal });
  };

  if (typeof DOMParser !== 'undefined') {
    try {
      const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
      if (doc.getElementsByTagName('parsererror').length === 0) {
        const spNodes = doc.getElementsByTagName('score-part');
        for (let i = 0; i < spNodes.length; i++) {
          const el = spNodes[i];
          const id = el.getAttribute('id') || '';
          if (!id) continue;
          const nmEl = el.getElementsByTagName('part-name')[0];
          pushPart(id, nmEl?.textContent || id);
        }
        if (out.length > 0) return out;
      }
    } catch {
      /* fallback to regex below */
    }
  }

  const listMatch = xmlText.match(/<part-list\b[^>]*>([\s\S]*?)<\/part-list>/i);
  if (!listMatch) return out;
  const re = /<score-part\b[^>]*\sid=(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\/score-part>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(listMatch[1])) !== null) {
    const id = m[1] || m[2] || '';
    const body = m[3] || '';
    const nm = body.match(/<part-name\b[^>]*>([\s\S]*?)<\/part-name>/i);
    const name = unescapeXmlText((nm ? nm[1].replace(/<[^>]+>/g, '').trim() : id) || id);
    if (id) pushPart(id, name);
  }
  return out;
}

/**
 * Filters a MusicXML partwise string down to the selected part IDs while preserving
 * XML declaration, DOCTYPE, headers, and `<part-list>` integrity (handles self-closing `<part/>`,
 * single/double quotes, and prunes orphaned `<part-group>` wrappers).
 */
export function filterMusicXmlParts(xmlText: string, keepIds: ReadonlySet<string>): string {
  if (keepIds.size === 0 || !xmlText.trim()) return xmlText;

  let out = xmlText.replace(
    /<score-part\b[^>]*\sid=(?:"([^"]+)"|'([^']+)')[^>]*(?:\/>|>[\s\S]*?<\/score-part>)\s*/gi,
    (full, id1: string, id2: string) => (keepIds.has(id1 || id2) ? full : '')
  );
  out = out.replace(
    /<part\b[^>]*\sid=(?:"([^"]+)"|'([^']+)')[^>]*(?:\/>|>[\s\S]*?<\/part>)\s*/gi,
    (full, id1: string, id2: string) => (keepIds.has(id1 || id2) ? full : '')
  );
  // Strip empty <part-group type="start">...<part-group type="stop"> pairs that no longer wrap any <score-part>
  out = out.replace(
    /<part-group\b[^>]*type=(?:"start"|'start')[^>]*(?:\/>|>[\s\S]*?<\/part-group>)\s*<part-group\b[^>]*type=(?:"stop"|'stop')[^>]*(?:\/>|>[\s\S]*?<\/part-group>)\s*/gi,
    ''
  );
  return out;
}

function setOsmdZoom(osmd: import('opensheetmusicdisplay').OpenSheetMusicDisplay, value: number): void {
  const anyOsmd = osmd as unknown as { Zoom?: number; zoom: number };
  if ('Zoom' in anyOsmd) {
    anyOsmd.Zoom = value;
  }
  anyOsmd.zoom = value;
}

export interface StaffPreviewPaneProps {
  expanded?: boolean;
  onToggleExpand?: () => void;
  exportActions?: React.ReactNode;
}

/**
 * In-app zero-dependency live 5-line Staff Notation preview powered by
 * lazily-loaded `opensheetmusicdisplay` (BSD-3-Clause), consuming live MusicXML 4.0
 * directly from native C99 (Desktop) or WASM/Server without MuseScore 4.
 * Supports multi-work selection, part filtering (fast rendering for large orchestral scores),
 * playback cursor sync (contained strictly inside its own scroll stage), click-to-jump,
 * ResizeObserver reflow, and pop-out fullscreen mode.
 */
export const StaffPreviewPane: React.FC<StaffPreviewPaneProps> = ({
  expanded = false,
  onToggleExpand,
  exportActions,
}) => {
  const content = useStudioStore((s) => s.content);
  const ast = useStudioStore((s) => s.ast);
  const caret = useStudioStore((s) => s.caret);
  const playing = useStudioStore((s) => s.playing);
  const playCol = useStudioStore((s) => s.playCol);
  const setCaret = useStudioStore((s) => s.setCaret);
  const seekPlay = useStudioStore((s) => s.seekPlay);

  const scrollStageRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const osmdRef = useRef<import('opensheetmusicdisplay').OpenSheetMusicDisplay | null>(null);
  const lastCursorMeasureRef = useRef(-1);
  const lastLayoutWidthRef = useRef(0);
  const osmdQueueRef = useRef<Promise<void>>(Promise.resolve());
  const osmdSeqRef = useRef(0);
  const isLoadingOsmdRef = useRef(false);

  const [zoom, setZoom] = useState(expanded ? 0.95 : 0.8);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;

  // 'auto': all parts for <= 6 parts, vocal/lead parts for huge orchestral scores (> 6 parts)
  // 'all': force all parts; 'vocals': vocal parts only; or a specific `<score-part id>`
  const [partFilter, setPartFilter] = useState<string>('auto');
  const [rawXml, setRawXml] = useState('');
  const [loading, setLoading] = useState(false);
  const [rendering, setRendering] = useState(false);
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

  const xmlParts = useMemo(() => listMusicXmlParts(rawXml), [rawXml]);

  // Reset invalid part ID when switching files/works
  useEffect(() => {
    if (partFilter !== 'auto' && partFilter !== 'all' && partFilter !== 'vocals') {
      if (xmlParts.length > 0 && !xmlParts.some((p) => p.id === partFilter)) {
        setPartFilter('auto');
      }
    }
  }, [xmlParts, partFilter]);

  const effectiveFilteredXml = useMemo(() => {
    if (!rawXml) return '';
    if (xmlParts.length <= 1 || partFilter === 'all') return rawXml;
    if (partFilter === 'vocals') {
      const vIds = xmlParts.filter((p) => p.isVocal).map((p) => p.id);
      return vIds.length > 0 ? filterMusicXmlParts(rawXml, new Set(vIds)) : rawXml;
    }
    if (partFilter === 'auto') {
      if (xmlParts.length <= 6) return rawXml;
      const vIds = xmlParts.filter((p) => p.isVocal).map((p) => p.id);
      const keep = vIds.length > 0 ? vIds.slice(0, 4) : xmlParts.slice(0, 4).map((p) => p.id);
      return filterMusicXmlParts(rawXml, new Set(keep));
    }
    if (xmlParts.some((p) => p.id === partFilter)) {
      return filterMusicXmlParts(rawXml, new Set([partFilter]));
    }
    return rawXml;
  }, [rawXml, xmlParts, partFilter]);

  const shownPartCount = useMemo(() => {
    if (xmlParts.length === 0) return 0;
    if (partFilter === 'all') return xmlParts.length;
    if (partFilter === 'vocals') {
      const n = xmlParts.filter((p) => p.isVocal).length;
      return n > 0 ? n : xmlParts.length;
    }
    if (partFilter === 'auto') {
      if (xmlParts.length <= 6) return xmlParts.length;
      const n = xmlParts.filter((p) => p.isVocal).length;
      return n > 0 ? Math.min(4, n) : Math.min(4, xmlParts.length);
    }
    return xmlParts.some((p) => p.id === partFilter) ? 1 : xmlParts.length;
  }, [xmlParts, partFilter]);

  // Dispose OSMD instance cleanly on unmount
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

  // Step 1: Fetch live MusicXML 4.0 whenever score text, workIdx, or refreshNonce changes
  useEffect(() => {
    if (!content.trim()) {
      setRawXml('');
      setErr('');
      setLoading(false);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setErr('');
      try {
        const xmlText = await api.exportMusicXMLText(content, workIdx);
        if (!cancelled) {
          setRawXml(xmlText);
        }
      } catch (ex) {
        if (!cancelled) {
          setErr(ex instanceof Error ? ex.message : String(ex));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [content, workIdx, refreshNonce]);

  // Step 2: Load & render filtered MusicXML in OSMD (strictly serialized to avoid concurrent osmd.load() races)
  useEffect(() => {
    const seq = ++osmdSeqRef.current;
    if (!hostRef.current) return;
    if (!effectiveFilteredXml.trim()) {
      isLoadingOsmdRef.current = false;
      setRendering(false);
      try { osmdRef.current?.clear(); } catch { /* ignore */ }
      if (hostRef.current) hostRef.current.innerHTML = '';
      lastCursorMeasureRef.current = -1;
      return;
    }
    let cancelled = false;
    setRendering(true);
    setErr('');

    osmdQueueRef.current = osmdQueueRef.current
      .catch(() => {})
      .then(async () => {
        if (cancelled || seq !== osmdSeqRef.current || !hostRef.current) return;
        isLoadingOsmdRef.current = true;
        try {
          const { OpenSheetMusicDisplay } = await import('opensheetmusicdisplay');
          if (cancelled || seq !== osmdSeqRef.current || !hostRef.current) return;

          if (!osmdRef.current) {
            osmdRef.current = new OpenSheetMusicDisplay(hostRef.current, {
              autoResize: false,
              backend: 'svg',
              drawTitle: true,
              drawComposer: true,
              drawPartNames: true,
              drawCredits: false,
              followCursor: false,
              disableCursor: false,
            });
          }
          setOsmdZoom(osmdRef.current, zoomRef.current);
          await osmdRef.current.load(effectiveFilteredXml);
          if (cancelled || seq !== osmdSeqRef.current) return;
          setOsmdZoom(osmdRef.current, zoomRef.current);
          osmdRef.current.render();
          if (scrollStageRef.current) {
            lastLayoutWidthRef.current = scrollStageRef.current.clientWidth;
          }
          lastCursorMeasureRef.current = -1;
          setRenderSeq((s) => s + 1);
        } catch (ex) {
          if (!cancelled && seq === osmdSeqRef.current) {
            setErr(ex instanceof Error ? ex.message : String(ex));
          }
        } finally {
          isLoadingOsmdRef.current = false;
          if (!cancelled && seq === osmdSeqRef.current) setRendering(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [effectiveFilteredXml]);

  // Apply zoom updates cleanly via OSMD 3.0 Zoom setter without refetching MusicXML
  useEffect(() => {
    const osmd = osmdRef.current;
    if (!osmd || isLoadingOsmdRef.current || !osmd.IsReadyToRender()) return;
    try {
      setOsmdZoom(osmd, zoom);
      osmd.render();
      lastCursorMeasureRef.current = -1;
      setRenderSeq((s) => s + 1);
    } catch {
      /* ignore resize race */
    }
  }, [zoom]);

  // Reflow OSMD cleanly when drawer or pop-out window width changes
  useEffect(() => {
    const el = scrollStageRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let timer: number | null = null;
    const ro = new ResizeObserver((entries) => {
      const w = Math.round(entries[0]?.contentRect.width ?? el.clientWidth);
      if (w < 120 || Math.abs(w - lastLayoutWidthRef.current) < 28) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const osmd = osmdRef.current;
        if (!osmd || isLoadingOsmdRef.current || !osmd.IsReadyToRender()) return;
        lastLayoutWidthRef.current = w;
        try {
          setOsmdZoom(osmd, zoomRef.current);
          osmd.render();
          lastCursorMeasureRef.current = -1;
          setRenderSeq((s) => s + 1);
        } catch {
          /* ignore */
        }
      }, 200);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, []);

  // Real-time playback cursor sync (contained inside scrollStageRef — never scrolls outer viewport!)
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

      // Safely keep cursor visible INSIDE scrollStageRef only while playing
      if (playing && scrollStageRef.current && cursor.cursorElement) {
        const stage = scrollStageRef.current;
        const cRect = cursor.cursorElement.getBoundingClientRect();
        const sRect = stage.getBoundingClientRect();
        if (cRect.height > 0 && (cRect.top < sRect.top + 16 || cRect.bottom > sRect.bottom - 16)) {
          const targetTop = stage.scrollTop + (cRect.top - sRect.top) - stage.clientHeight * 0.3;
          stage.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
        }
      }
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

  const busy = loading || rendering;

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
          flexShrink: 0,
        }}
      >
        <span style={{ fontWeight: 600 }}>
          五线谱{(ast?.works?.length ?? 0) > 1 ? ` · 作品 #${workIdx + 1}` : ''}
        </span>
        {xmlParts.length > 1 && (
          <select
            className="sel-compact"
            value={partFilter}
            onChange={(e) => setPartFilter(e.target.value)}
            title="筛选五线谱显示声部（大型多轨总谱默认精简人声以提速，可随时切回全部声部）"
            data-testid="staff-part-filter"
          >
            <option value="auto">
              智能精简 ({shownPartCount}/{xmlParts.length} 轨)
            </option>
            <option value="all">全部声部 ({xmlParts.length} 轨)</option>
            {xmlParts.some((p) => p.isVocal) && <option value="vocals">仅人声部</option>}
            {xmlParts.map((p) => (
              <option key={p.id} value={p.id}>
                分谱：{p.name}
              </option>
            ))}
          </select>
        )}
        <button
          className="btn btn-icon btn-sm"
          onClick={() => setZoom((z) => Math.max(0.45, +(z - 0.1).toFixed(2)))}
          title="缩小五线谱"
        >
          <ZoomOut size={12} />
        </button>
        <span style={{ fontFamily: 'var(--font-mono)', minWidth: 36, textAlign: 'center' }}>
          {Math.round(zoom * 100)}%
        </span>
        <button
          className="btn btn-icon btn-sm"
          onClick={() => setZoom((z) => Math.min(1.6, +(z + 0.1).toFixed(2)))}
          title="放大五线谱"
        >
          <ZoomIn size={12} />
        </button>
        <button className="btn btn-sm btn-ghost-border" onClick={() => setRefreshNonce((n) => n + 1)} disabled={busy}>
          <RefreshCw size={11} /> {busy ? '渲染中…' : '刷新'}
        </button>
        {exportActions}
        {onToggleExpand && (
          <button
            className="btn btn-sm btn-ghost-border"
            onClick={onToggleExpand}
            title={expanded ? '退出大窗预览 (Esc)' : '独立大窗预览五线谱'}
            style={{ marginLeft: 'auto' }}
            data-testid="staff-expand-btn"
          >
            {expanded ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
            {expanded ? '收起大窗' : '大窗预览'}
          </button>
        )}
      </div>

      {err && (
        <div
          style={{
            padding: '8px 12px',
            color: 'var(--danger)',
            background: 'var(--danger-soft)',
            fontSize: 12,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexShrink: 0,
          }}
        >
          <span>五线谱实时渲染失败：{err}</span>
          <button className="btn btn-sm btn-ghost-border" onClick={() => setRefreshNonce((n) => n + 1)}>
            重试
          </button>
        </div>
      )}

      <div
        ref={scrollStageRef}
        onClick={handleContainerClick}
        className="staff-scroll-stage"
        data-testid="staff-scroll-stage"
      >
        {!content.trim() && (
          <div style={{ padding: 24, textAlign: 'center', fontSize: 12, color: '#6b7280' }}>
            当前乐谱为空，打开或新建 `.tymp` 乐谱即可实时预览五线谱。
          </div>
        )}
        <div ref={hostRef} />
      </div>
    </div>
  );
};

export default StaffPreviewPane;
