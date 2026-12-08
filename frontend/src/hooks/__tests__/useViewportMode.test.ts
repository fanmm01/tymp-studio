import { describe, expect, it } from 'vitest';
import {
  classifyLayoutTier,
  computeKeyboardInset,
  gutterWidthForTier,
  isHardwareKeyEvent,
} from '../useViewportMode';

describe('useViewportMode helpers', () => {
  it('classifies phone / tablet / desktop tiers at exact breakpoints', () => {
    expect(classifyLayoutTier(390)).toBe('phone');
    expect(classifyLayoutTier(767)).toBe('phone');
    expect(classifyLayoutTier(768)).toBe('tablet');
    expect(classifyLayoutTier(1024)).toBe('tablet');
    expect(classifyLayoutTier(1120)).toBe('tablet');
    expect(classifyLayoutTier(1121)).toBe('desktop');
    expect(classifyLayoutTier(1360)).toBe('desktop');
  });

  it('returns responsive gutter widths keeping desktop at exact 154px', () => {
    expect(gutterWidthForTier('phone')).toBe(84);
    expect(gutterWidthForTier('tablet')).toBe(118);
    expect(gutterWidthForTier('desktop')).toBe(154);
  });

  it('ignores minor browser bar resizes and reports real soft-keyboard insets', () => {
    expect(computeKeyboardInset(844, 800, 0)).toBe(0);
    expect(computeKeyboardInset(844, 520, 0)).toBe(324);
    expect(computeKeyboardInset(844, 500, 20)).toBe(324);
  });

  it('detects physical hardware keyboard keys while ignoring IME composition', () => {
    expect(isHardwareKeyEvent({ key: 'Tab', ctrlKey: false, metaKey: false, altKey: false, isComposing: false })).toBe(true);
    expect(isHardwareKeyEvent({ key: 'a', ctrlKey: true, metaKey: false, altKey: false, isComposing: false })).toBe(true);
    expect(isHardwareKeyEvent({ key: 'ArrowRight', ctrlKey: false, metaKey: false, altKey: false, isComposing: false })).toBe(true);
    expect(isHardwareKeyEvent({ key: '1', ctrlKey: false, metaKey: false, altKey: false, isComposing: false })).toBe(false);
    expect(isHardwareKeyEvent({ key: 'Tab', ctrlKey: false, metaKey: false, altKey: false, isComposing: true })).toBe(false);
  });
});
