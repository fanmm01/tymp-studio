import { useEffect, useState } from 'react';

export type LayoutTier = 'phone' | 'tablet' | 'desktop';
export type TopBarTier = 'phone' | 'narrow' | 'tight' | 'compact' | 'full';
export type OrientationMode = 'portrait' | 'landscape';

export interface ViewportMode {
  width: number;
  height: number;
  visualHeight: number;
  visualOffsetTop: number;
  keyboardInset: number;
  layoutTier: LayoutTier;
  isCoarsePointer: boolean;
  orientation: OrientationMode;
  hasHardwareKeyboard: boolean;
  gutterWidth: number;
}

export const PHONE_MAX_W = 767;
export const TABLET_MAX_W = 1120;

export function classifyLayoutTier(width: number): LayoutTier {
  if (width < 768) return 'phone';
  if (width <= 1120) return 'tablet';
  return 'desktop';
}

export function gutterWidthForTier(tier: LayoutTier): number {
  if (tier === 'phone') return 84;
  if (tier === 'tablet') return 118;
  return 154;
}

export function computeTopBarTier(width: number): TopBarTier {
  if (width < 768) return 'phone';
  if (width <= 960) return 'narrow';
  if (width <= 1240) return 'tight';
  if (width <= 1400) return 'compact';
  return 'full';
}

export function shouldUseTouchUi(
  layoutTier: LayoutTier,
  isCoarsePointer: boolean,
  isDesktopApp: boolean,
): boolean {
  if (isCoarsePointer) return true;
  return layoutTier === 'phone' && !isDesktopApp;
}

export function shouldShowVirtualKeypad(
  layoutTier: LayoutTier,
  isCoarsePointer: boolean,
  isDesktopApp: boolean,
  keyboardInset: number,
  showRawSplit: boolean,
): boolean {
  if (keyboardInset > 0 || showRawSplit) return false;
  return shouldUseTouchUi(layoutTier, isCoarsePointer, isDesktopApp);
}

export function computeKeyboardInset(layoutHeight: number, visualHeight: number, visualOffsetTop = 0): number {
  const diff = layoutHeight - (visualHeight + visualOffsetTop);
  // Ignore tiny browser toolbar resizes (< 90px)
  return diff >= 90 ? Math.round(diff) : 0;
}

export function isHardwareKeyEvent(ev: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'isComposing'>): boolean {
  if (ev.isComposing) return false;
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return true;
  return (
    ev.key === 'Tab' ||
    ev.key === 'Insert' ||
    ev.key === 'Escape' ||
    ev.key === 'F5' ||
    ev.key === 'ArrowLeft' ||
    ev.key === 'ArrowRight' ||
    ev.key === 'ArrowUp' ||
    ev.key === 'ArrowDown' ||
    ev.key === 'Home' ||
    ev.key === 'End' ||
    ev.key === 'PageUp' ||
    ev.key === 'PageDown'
  );
}

function readSnapshot(prevHwKb: boolean): ViewportMode {
  if (typeof window === 'undefined') {
    return {
      width: 1280,
      height: 800,
      visualHeight: 800,
      visualOffsetTop: 0,
      keyboardInset: 0,
      layoutTier: 'desktop',
      isCoarsePointer: false,
      orientation: 'landscape',
      hasHardwareKeyboard: true,
      gutterWidth: 154,
    };
  }
  const w = window.innerWidth || 1280;
  const h = window.innerHeight || 800;
  const vv = window.visualViewport;
  const vh = vv ? vv.height : h;
  const vTop = vv ? vv.offsetTop : 0;
  const isCoarse =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(pointer: coarse)').matches || window.matchMedia('(hover: none)').matches
      : false;
  // Compact phone in landscape (e.g. 844x390) still has narrow height -> keep compact mobile chrome
  const compactLandscapePhone = isCoarse && h <= 460 && w <= 960;
  const layoutTier: LayoutTier = compactLandscapePhone ? 'phone' : classifyLayoutTier(w);
  const orientation: OrientationMode = w >= h ? 'landscape' : 'portrait';
  return {
    width: w,
    height: h,
    visualHeight: Math.round(vh),
    visualOffsetTop: Math.round(vTop),
    keyboardInset: computeKeyboardInset(h, vh, vTop),
    layoutTier,
    isCoarsePointer: isCoarse,
    orientation,
    hasHardwareKeyboard: prevHwKb,
    gutterWidth: gutterWidthForTier(layoutTier),
  };
}

let sharedHwKeyboard = false;
const hwListeners = new Set<(v: boolean) => void>();

export function markHardwareKeyboard(detected: boolean): void {
  if (sharedHwKeyboard === detected) return;
  sharedHwKeyboard = detected;
  hwListeners.forEach((fn) => fn(detected));
}

export function getVisualViewportBounds(): {
  width: number;
  height: number;
  offsetTop: number;
  offsetLeft: number;
} {
  if (typeof window === 'undefined') {
    return { width: 1280, height: 800, offsetTop: 0, offsetLeft: 0 };
  }
  const vv = window.visualViewport;
  if (vv) {
    return {
      width: vv.width,
      height: vv.height,
      offsetTop: vv.offsetTop,
      offsetLeft: vv.offsetLeft,
    };
  }
  return {
    width: window.innerWidth,
    height: window.innerHeight,
    offsetTop: 0,
    offsetLeft: 0,
  };
}

export function useViewportMode(): ViewportMode {
  const [state, setState] = useState<ViewportMode>(() => readSnapshot(sharedHwKeyboard));

  useEffect(() => {
    const sync = () => {
      const next = readSnapshot(sharedHwKeyboard);
      // Expose keyboard inset as CSS custom property for floating sheets/toolbars
      document.documentElement.style.setProperty('--kb-inset', `${next.keyboardInset}px`);
      document.documentElement.style.setProperty('--vv-height', `${next.visualHeight}px`);
      document.documentElement.dataset.layoutTier = next.layoutTier;
      document.documentElement.dataset.pointer = next.isCoarsePointer ? 'coarse' : 'fine';
      document.documentElement.dataset.orientation = next.orientation;
      setState((prev) =>
        prev.width === next.width &&
        prev.height === next.height &&
        prev.visualHeight === next.visualHeight &&
        prev.visualOffsetTop === next.visualOffsetTop &&
        prev.keyboardInset === next.keyboardInset &&
        prev.layoutTier === next.layoutTier &&
        prev.isCoarsePointer === next.isCoarsePointer &&
        prev.orientation === next.orientation &&
        prev.hasHardwareKeyboard === next.hasHardwareKeyboard
          ? prev
          : next
      );
    };

    const onHw = () => sync();
    hwListeners.add(onHw);

    const onKeyDown = (ev: KeyboardEvent) => {
      if (isHardwareKeyEvent(ev)) {
        markHardwareKeyboard(true);
      }
    };

    sync();
    window.addEventListener('resize', sync);
    window.addEventListener('orientationchange', sync);
    window.addEventListener('keydown', onKeyDown, true);
    const vv = window.visualViewport;
    vv?.addEventListener('resize', sync);
    vv?.addEventListener('scroll', sync);

    const mq = typeof window.matchMedia === 'function' ? window.matchMedia('(pointer: coarse)') : null;
    mq?.addEventListener?.('change', sync);

    return () => {
      hwListeners.delete(onHw);
      window.removeEventListener('resize', sync);
      window.removeEventListener('orientationchange', sync);
      window.removeEventListener('keydown', onKeyDown, true);
      vv?.removeEventListener('resize', sync);
      vv?.removeEventListener('scroll', sync);
      mq?.removeEventListener?.('change', sync);
    };
  }, []);

  return state;
}
