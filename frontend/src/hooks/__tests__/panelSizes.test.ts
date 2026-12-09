import { describe, expect, it } from 'vitest';
import { clampPanelSizes, defaultPanelSizes, PANEL_LIMITS } from '../usePanelSizes';
import { computeTopBarTier, shouldShowVirtualKeypad, shouldUseTouchUi } from '../useViewportMode';

describe('computeTopBarTier', () => {
  it('classifies responsive desktop, tablet, and phone topbar tiers accurately', () => {
    expect(computeTopBarTier(1920)).toBe('full');
    expect(computeTopBarTier(1440)).toBe('full');
    expect(computeTopBarTier(1401)).toBe('full');
    expect(computeTopBarTier(1400)).toBe('compact');
    expect(computeTopBarTier(1366)).toBe('compact');
    expect(computeTopBarTier(1280)).toBe('compact');
    expect(computeTopBarTier(1241)).toBe('compact');
    expect(computeTopBarTier(1240)).toBe('tight');
    expect(computeTopBarTier(1120)).toBe('tight');
    expect(computeTopBarTier(961)).toBe('tight');
    expect(computeTopBarTier(960)).toBe('narrow');
    expect(computeTopBarTier(768)).toBe('narrow');
    expect(computeTopBarTier(767)).toBe('phone');
    expect(computeTopBarTier(640)).toBe('phone');
    expect(computeTopBarTier(480)).toBe('phone');
  });
});

describe('desktop narrow window touch gating', () => {
  it('suppresses virtual keypad and touch UI on fine-pointer Wails desktop half-screen', () => {
    expect(shouldUseTouchUi('phone', false, true)).toBe(false);
    expect(shouldShowVirtualKeypad('phone', false, true, 0, false)).toBe(false);
  });

  it('keeps touch UI enabled on coarse-pointer desktop tablets (e.g. Surface touch)', () => {
    expect(shouldUseTouchUi('phone', true, true)).toBe(true);
    expect(shouldUseTouchUi('desktop', true, true)).toBe(true);
    expect(shouldShowVirtualKeypad('phone', true, true, 0, false)).toBe(true);
  });

  it('preserves phone virtual keypad on mobile/web/PWA viewports', () => {
    expect(shouldUseTouchUi('phone', false, false)).toBe(true);
    expect(shouldShowVirtualKeypad('phone', false, false, 0, false)).toBe(true);
    expect(shouldShowVirtualKeypad('phone', false, false, 280, false)).toBe(false);
    expect(shouldShowVirtualKeypad('phone', false, false, 0, true)).toBe(false);
  });
});

describe('clampPanelSizes', () => {
  it('uses spacious defaults on wide screens and tighter defaults on compact desktops', () => {
    const wide = defaultPanelSizes(1440, 900);
    expect(wide.leftWidth).toBe(248);
    expect(wide.rightWidth).toBe(356);
    expect(wide.bottomHeight).toBe(210);
    expect(wide.jianpuHeight).toBe(300);

    const compact = defaultPanelSizes(1280, 672);
    expect(compact.leftWidth).toBe(228);
    expect(compact.rightWidth).toBe(296);
  });

  it('guarantees at least 340px center stage when shrinking window with huge saved sidebars', () => {
    const clamped = clampPanelSizes(
      { leftWidth: 420, rightWidth: 520 },
      1140,
      620,
      { left: true, right: true },
    );
    expect(1140 - clamped.leftWidth - clamped.rightWidth).toBeGreaterThanOrEqual(PANEL_LIMITS.minCenter);
    expect(clamped.leftWidth).toBeGreaterThanOrEqual(PANEL_LIMITS.minLeft);
    expect(clamped.rightWidth).toBeGreaterThanOrEqual(PANEL_LIMITS.minRight);
  });

  it('clamps bottom drawer heights cleanly on short viewports (570px, 480px, 360px)', () => {
    for (const vh of [570, 480, 360]) {
      const clamped = clampPanelSizes({ bottomHeight: 450, jianpuHeight: 520 }, 1024, vh, { left: false, right: false });
      expect(clamped.bottomHeight).toBeLessThanOrEqual(Math.floor(vh * 0.52));
      expect(clamped.jianpuHeight).toBeLessThanOrEqual(Math.floor(vh * 0.56));
      expect(vh - clamped.bottomHeight).toBeGreaterThanOrEqual(PANEL_LIMITS.chromeReserveH);
      expect(vh - clamped.jianpuHeight).toBeGreaterThanOrEqual(PANEL_LIMITS.chromeReserveH);
    }
  });

  it('clamps raw split ratio strictly inside [0.24, 0.65]', () => {
    expect(clampPanelSizes({ rawRatio: 0.05 }, 1280, 720, { left: false, right: false }).rawRatio).toBe(0.24);
    expect(clampPanelSizes({ rawRatio: 0.95 }, 1280, 720, { left: false, right: false }).rawRatio).toBe(0.65);
  });
});
