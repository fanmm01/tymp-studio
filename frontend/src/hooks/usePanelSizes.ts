import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';

export interface PanelSizes {
  leftWidth: number;
  rightWidth: number;
  bottomHeight: number;
  jianpuHeight: number;
  rawRatio: number;
}

export type PanelSizeOverrides = Partial<PanelSizes>;

export const PANEL_LIMITS = {
  minLeft: 176,
  maxLeft: 420,
  minRight: 248,
  maxRight: 520,
  minCenter: 340,
  minBottom: 120,
  maxBottom: 480,
  minJianpu: 140,
  maxJianpu: 560,
  minRawRatio: 0.24,
  maxRawRatio: 0.65,
  chromeReserveH: 180,
} as const;

const STORAGE_KEY = 'tymp-panel-sizes-v1';

function clampNum(v: number, lo: number, hi: number): number {
  if (hi < lo) return lo;
  return Math.max(lo, Math.min(hi, v));
}

export function defaultPanelSizes(viewportW: number, viewportH: number): PanelSizes {
  const isWide = viewportW > 1360;
  const safeH = Math.max(240, viewportH || 800);
  return {
    leftWidth: isWide ? 248 : 228,
    rightWidth: isWide ? 356 : 296,
    bottomHeight: Math.min(210, Math.max(110, Math.floor(safeH * 0.36))),
    jianpuHeight: Math.min(300, Math.max(128, Math.floor(safeH * 0.45))),
    rawRatio: 0.42,
  };
}

export function clampPanelSizes(
  overrides: PanelSizeOverrides,
  viewportW: number,
  viewportH: number,
  open: { left: boolean; right: boolean },
): PanelSizes {
  const vw = Math.max(240, Math.floor(viewportW || 1280));
  const vh = Math.max(240, Math.floor(viewportH || 800));
  const defaults = defaultPanelSizes(vw, vh);

  let leftWidth = Math.round(
    clampNum(
      typeof overrides.leftWidth === 'number' && Number.isFinite(overrides.leftWidth)
        ? overrides.leftWidth
        : defaults.leftWidth,
      PANEL_LIMITS.minLeft,
      PANEL_LIMITS.maxLeft,
    ),
  );
  let rightWidth = Math.round(
    clampNum(
      typeof overrides.rightWidth === 'number' && Number.isFinite(overrides.rightWidth)
        ? overrides.rightWidth
        : defaults.rightWidth,
      PANEL_LIMITS.minRight,
      PANEL_LIMITS.maxRight,
    ),
  );

  const budget = Math.max(0, vw - PANEL_LIMITS.minCenter);
  if (open.left && open.right) {
    if (leftWidth + rightWidth > budget) {
      if (budget <= 0) {
        leftWidth = PANEL_LIMITS.minLeft;
        rightWidth = PANEL_LIMITS.minRight;
      } else {
        const minSum = PANEL_LIMITS.minLeft + PANEL_LIMITS.minRight;
        if (budget >= minSum) {
          const scale = budget / (leftWidth + rightWidth);
          leftWidth = Math.max(PANEL_LIMITS.minLeft, Math.floor(leftWidth * scale));
          rightWidth = Math.max(PANEL_LIMITS.minRight, Math.floor(rightWidth * scale));
          let overflow = leftWidth + rightWidth - budget;
          if (overflow > 0) {
            const takeR = Math.min(overflow, rightWidth - PANEL_LIMITS.minRight);
            rightWidth -= takeR;
            overflow -= takeR;
          }
          if (overflow > 0) {
            const takeL = Math.min(overflow, leftWidth - PANEL_LIMITS.minLeft);
            leftWidth -= takeL;
          }
        } else {
          // Extremely narrow hypothetical docked viewport: split proportionally inside budget.
          const ratio = PANEL_LIMITS.minLeft / minSum;
          leftWidth = Math.max(120, Math.floor(budget * ratio));
          rightWidth = Math.max(120, budget - leftWidth);
        }
      }
    }
  } else if (open.left && budget > 0) {
    leftWidth = Math.min(leftWidth, Math.max(140, budget));
  } else if (open.right && budget > 0) {
    rightWidth = Math.min(rightWidth, Math.max(180, budget));
  }

  const availH = Math.max(88, vh - PANEL_LIMITS.chromeReserveH);
  const maxBottom = Math.min(
    PANEL_LIMITS.maxBottom,
    availH,
    Math.max(88, Math.floor(vh * 0.52)),
  );
  const minBottom = Math.min(PANEL_LIMITS.minBottom, maxBottom);
  const bottomHeight = Math.round(
    clampNum(
      typeof overrides.bottomHeight === 'number' && Number.isFinite(overrides.bottomHeight)
        ? overrides.bottomHeight
        : defaults.bottomHeight,
      minBottom,
      maxBottom,
    ),
  );

  const maxJianpu = Math.min(
    PANEL_LIMITS.maxJianpu,
    availH,
    Math.max(100, Math.floor(vh * 0.56)),
  );
  const minJianpu = Math.min(PANEL_LIMITS.minJianpu, maxJianpu);
  const jianpuHeight = Math.round(
    clampNum(
      typeof overrides.jianpuHeight === 'number' && Number.isFinite(overrides.jianpuHeight)
        ? overrides.jianpuHeight
        : defaults.jianpuHeight,
      minJianpu,
      maxJianpu,
    ),
  );

  const rawRatio = Number(
    clampNum(
      typeof overrides.rawRatio === 'number' && Number.isFinite(overrides.rawRatio)
        ? overrides.rawRatio
        : defaults.rawRatio,
      PANEL_LIMITS.minRawRatio,
      PANEL_LIMITS.maxRawRatio,
    ).toFixed(4),
  );

  return { leftWidth, rightWidth, bottomHeight, jianpuHeight, rawRatio };
}

function loadOverrides(): PanelSizeOverrides {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: PanelSizeOverrides = {};
    for (const k of ['leftWidth', 'rightWidth', 'bottomHeight', 'jianpuHeight', 'rawRatio'] as const) {
      const v = parsed[k];
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveOverrides(next: PanelSizeOverrides): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (Object.keys(next).length === 0) {
      localStorage.removeItem(STORAGE_KEY);
    } else {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // ignore storage quota errors
  }
}

export function usePanelSizes(
  viewportW: number,
  viewportH: number,
  open: { left: boolean; right: boolean },
) {
  const [overrides, setOverrides] = useState<PanelSizeOverrides>(() => loadOverrides());
  const [draggingKey, setDraggingKey] = useState<keyof PanelSizes | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    cleanupRef.current?.();
  }, []);

  const sizes = useMemo(
    () => clampPanelSizes(overrides, viewportW, viewportH, open),
    [overrides, viewportW, viewportH, open.left, open.right],
  );

  const updateKey = useCallback((key: keyof PanelSizes, value: number) => {
    setOverrides((prev) => {
      const next = { ...prev, [key]: value };
      saveOverrides(next);
      return next;
    });
  }, []);

  const resetPanel = useCallback((key: keyof PanelSizes) => {
    setOverrides((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      saveOverrides(next);
      return next;
    });
  }, []);

  const beginDrag = useCallback(
    (
      key: keyof PanelSizes,
      axis: 'x' | 'y',
      cursor: 'col-resize' | 'row-resize',
      onDelta: (delta: number) => void,
    ) =>
      (e: React.PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        cleanupRef.current?.();

        const target = e.currentTarget;
        const pointerId = e.pointerId;
        const startPos = axis === 'x' ? e.clientX : e.clientY;
        const prevCursor = document.body.style.cursor;
        const prevSelect = document.body.style.userSelect;
        document.body.style.cursor = cursor;
        document.body.style.userSelect = 'none';
        setDraggingKey(key);
        try {
          target.setPointerCapture(pointerId);
        } catch {
          // ignore synthetic pointer events without capture
        }

        const onMove = (ev: PointerEvent) => {
          const cur = axis === 'x' ? ev.clientX : ev.clientY;
          onDelta(cur - startPos);
        };
        const finish = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', finish);
          window.removeEventListener('pointercancel', finish);
          document.body.style.cursor = prevCursor;
          document.body.style.userSelect = prevSelect;
          try {
            if (target.hasPointerCapture(pointerId)) {
              target.releasePointerCapture(pointerId);
            }
          } catch {
            // ignore
          }
          setDraggingKey(null);
          cleanupRef.current = null;
        };

        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', finish);
        window.addEventListener('pointercancel', finish);
        cleanupRef.current = finish;
      },
    [],
  );

  const startLeftResize = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const startW = sizes.leftWidth;
      beginDrag('leftWidth', 'x', 'col-resize', (dx) => {
        updateKey('leftWidth', clampNum(startW + dx, PANEL_LIMITS.minLeft, PANEL_LIMITS.maxLeft));
      })(e);
    },
    [beginDrag, sizes.leftWidth, updateKey],
  );

  const startRightResize = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const startW = sizes.rightWidth;
      beginDrag('rightWidth', 'x', 'col-resize', (dx) => {
        updateKey('rightWidth', clampNum(startW - dx, PANEL_LIMITS.minRight, PANEL_LIMITS.maxRight));
      })(e);
    },
    [beginDrag, sizes.rightWidth, updateKey],
  );

  const startBottomResize = useCallback(
    (isJianpu: boolean) => (e: React.PointerEvent<HTMLDivElement>) => {
      const key = isJianpu ? 'jianpuHeight' : 'bottomHeight';
      const startH = isJianpu ? sizes.jianpuHeight : sizes.bottomHeight;
      const minH = isJianpu ? PANEL_LIMITS.minJianpu : PANEL_LIMITS.minBottom;
      const maxH = isJianpu ? PANEL_LIMITS.maxJianpu : PANEL_LIMITS.maxBottom;
      beginDrag(key, 'y', 'row-resize', (dy) => {
        updateKey(key, clampNum(startH - dy, minH, maxH));
      })(e);
    },
    [beginDrag, sizes.bottomHeight, sizes.jianpuHeight, updateKey],
  );

  const startRawResize = useCallback(
    (containerWidth: number) => (e: React.PointerEvent<HTMLDivElement>) => {
      const cw = Math.max(320, containerWidth);
      const startRatio = sizes.rawRatio;
      beginDrag('rawRatio', 'x', 'col-resize', (dx) => {
        const next = startRatio - dx / cw;
        updateKey('rawRatio', clampNum(next, PANEL_LIMITS.minRawRatio, PANEL_LIMITS.maxRawRatio));
      })(e);
    },
    [beginDrag, sizes.rawRatio, updateKey],
  );

  return {
    sizes,
    draggingKey,
    resetPanel,
    startLeftResize,
    startRightResize,
    startBottomResize,
    startRawResize,
  };
}
