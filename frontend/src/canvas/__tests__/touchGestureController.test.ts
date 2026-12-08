import { describe, expect, it, vi } from 'vitest';
import {
  computePinchTransform,
  stepMomentum,
  TouchGestureController,
  type TouchSelectMode,
} from '../touchGestureController';

describe('TouchGestureController & pinch/momentum math', () => {
  it('conserves exact anchor column under two-finger pinch midpoint', () => {
    const gutterWidth = 84;
    const initColW = 16;
    const initScrollX = 240;
    const midX = 260;
    const anchorCol = (midX - gutterWidth + initScrollX) / initColW;

    const zoomedIn = computePinchTransform({
      initialDist: 100,
      currentDist: 175,
      initialColWidth: initColW,
      anchorCol,
      midX,
      gutterWidth,
    });
    expect(zoomedIn.colWidth).toBe(28);
    const actualAnchorAfter = (midX - gutterWidth + zoomedIn.scrollX) / zoomedIn.colWidth;
    expect(actualAnchorAfter).toBeCloseTo(anchorCol, 5);

    // Clamps to [10, 34] bounds
    const clampedHi = computePinchTransform({
      initialDist: 50,
      currentDist: 500,
      initialColWidth: 20,
      anchorCol,
      midX,
      gutterWidth,
    });
    expect(clampedHi.colWidth).toBe(34);
    const clampedLo = computePinchTransform({
      initialDist: 400,
      currentDist: 40,
      initialColWidth: 20,
      anchorCol,
      midX,
      gutterWidth,
    });
    expect(clampedLo.colWidth).toBe(10);
  });

  it('decays momentum exponentially and clamps at boundaries', () => {
    const s1 = stepMomentum(100, 50, { vx: 20, vy: -10 }, { maxX: 500, maxY: 500 });
    expect(s1.scrollX).toBe(120);
    expect(s1.scrollY).toBe(40);
    expect(s1.active).toBe(true);
    expect(s1.vx).toBeCloseTo(18.4, 5);

    const hitZero = stepMomentum(5, 5, { vx: -30, vy: -30 }, { maxX: 500, maxY: 500 });
    expect(hitZero.scrollX).toBe(0);
    expect(hitZero.scrollY).toBe(0);
    expect(hitZero.vx).toBe(0);
    expect(hitZero.vy).toBe(0);
    expect(hitZero.active).toBe(false);
  });

  it('recognizes tap, add-mode tap, long press (420ms), pan + momentum, range drag, and pinch', () => {
    vi.useFakeTimers();
    let mode: TouchSelectMode = 'normal';
    const onTap = vi.fn();
    const onLongPress = vi.fn();
    const onPan = vi.fn();
    const onMomentumStart = vi.fn();
    const onMomentumStop = vi.fn();
    const onPinch = vi.fn();
    const onRangeStart = vi.fn();
    const onRangeMove = vi.fn();
    const onRangeEnd = vi.fn();

    const ctrl = new TouchGestureController({
      getMode: () => mode,
      getViewportState: () => ({
        scrollX: 160,
        scrollY: 40,
        colWidth: 16,
        gutterWidth: 84,
        maxScrollX: 4000,
        maxScrollY: 2000,
      }),
      onTap,
      onLongPress,
      onPan,
      onMomentumStart,
      onMomentumStop,
      onPinch,
      onRangeStart,
      onRangeMove,
      onRangeEnd,
    });

    // 1. Short tap in normal mode
    ctrl.pointerDown(1, 200, 180, 0, 1000);
    ctrl.pointerUp(1, 202, 181, false, 1120);
    expect(onTap).toHaveBeenCalledWith(202, 181, 'normal');

    // 2. Tap in add mode
    mode = 'add';
    ctrl.pointerDown(2, 220, 180, 0, 2000);
    ctrl.pointerUp(2, 220, 180, false, 2080);
    expect(onTap).toHaveBeenLastCalledWith(220, 180, 'add');

    // 3. Long press at 420ms suppresses tap
    mode = 'normal';
    ctrl.pointerDown(3, 180, 200, 0, 3000);
    vi.advanceTimersByTime(420);
    expect(onLongPress).toHaveBeenCalledWith(180, 200);
    ctrl.pointerUp(3, 180, 200, false, 3500);
    expect(onTap).toHaveBeenCalledTimes(2);

    // 4. 1-finger pan triggers momentum on fast flick
    ctrl.pointerDown(4, 300, 200, 0, 4000);
    ctrl.pointerMove(4, 260, 200, 0, 4016);
    ctrl.pointerMove(4, 210, 200, 0, 4032);
    ctrl.pointerUp(4, 210, 200, false, 4040);
    expect(onPan).toHaveBeenCalled();
    expect(onMomentumStart).toHaveBeenCalled();

    // 5. 1-finger drag in range mode draws block selection (not pan!)
    mode = 'range';
    onPan.mockClear();
    ctrl.pointerDown(5, 150, 150, 0, 5000);
    ctrl.pointerMove(5, 220, 190, 0, 5030);
    ctrl.pointerUp(5, 220, 190, false, 5060);
    expect(onRangeStart).toHaveBeenCalledWith(150, 150);
    expect(onRangeMove).toHaveBeenCalledWith(220, 190);
    expect(onRangeEnd).toHaveBeenCalled();
    expect(onPan).not.toHaveBeenCalled();

    // 6. 2-finger pinch preserves anchor column
    mode = 'normal';
    ctrl.pointerDown(6, 150, 200, 0, 6000);
    ctrl.pointerDown(7, 250, 200, 0, 6005); // dist = 100, midX = 200
    ctrl.pointerMove(6, 100, 200, 0, 6025);
    ctrl.pointerMove(7, 300, 200, 0, 6025); // dist = 200, midX = 200 -> colWidth = 32
    expect(onPinch).toHaveBeenCalled();
    const lastCall = onPinch.mock.calls[onPinch.mock.calls.length - 1];
    expect(lastCall[0]).toBe(32);
    const origAnchor = (200 - 84 + 160) / 16;
    const newAnchor = (200 - 84 + lastCall[1]) / lastCall[0];
    expect(newAnchor).toBeCloseTo(origAnchor, 4);
    ctrl.pointerUp(6, 100, 200, false, 6050);
    ctrl.pointerUp(7, 300, 200, false, 6060);

    vi.useRealTimers();
  });
});
