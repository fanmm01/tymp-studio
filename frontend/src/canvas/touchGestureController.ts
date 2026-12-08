export type TouchSelectMode = 'normal' | 'add' | 'range';

export interface ActiveTouchPoint {
  id: number;
  x: number;
  y: number;
  startX: number;
  startY: number;
  t0: number;
  lastT: number;
}

export interface PinchTransformInput {
  initialDist: number;
  currentDist: number;
  initialColWidth: number;
  anchorCol: number;
  midX: number;
  gutterWidth: number;
  minColWidth?: number;
  maxColWidth?: number;
  maxScrollX?: number;
}

export interface PinchTransformResult {
  colWidth: number;
  scrollX: number;
}

/**
 * Pure pinch-zoom math that preserves the exact logical column `anchorCol`
 * under the two-finger midpoint `midX` while scaling `colWidth` smoothly.
 */
export function computePinchTransform(input: PinchTransformInput): PinchTransformResult {
  const minW = input.minColWidth ?? 10;
  const maxW = input.maxColWidth ?? 34;
  const safeInitDist = Math.max(12, input.initialDist);
  const ratio = Math.max(0.25, Math.min(4, input.currentDist / safeInitDist));
  const rawW = input.initialColWidth * ratio;
  const colWidth = Math.max(minW, Math.min(maxW, Math.round(rawW * 10) / 10));
  const rawScrollX = input.anchorCol * colWidth - (input.midX - input.gutterWidth);
  const maxSX = input.maxScrollX ?? Number.POSITIVE_INFINITY;
  const scrollX = Math.max(0, Math.min(maxSX, rawScrollX));
  return { colWidth, scrollX };
}

export interface MomentumState {
  vx: number; // px per 16.6ms frame
  vy: number;
}

export function stepMomentum(
  scrollX: number,
  scrollY: number,
  vel: MomentumState,
  bounds: { maxX: number; maxY: number },
  friction = 0.92,
  minSpeed = 0.12
): { scrollX: number; scrollY: number; vx: number; vy: number; active: boolean } {
  let nextX = scrollX + vel.vx;
  let nextY = scrollY + vel.vy;
  let vx = vel.vx * friction;
  let vy = vel.vy * friction;

  // Damped clamp at edges
  if (nextX < 0) {
    nextX = 0;
    vx = 0;
  } else if (nextX > bounds.maxX) {
    nextX = bounds.maxX;
    vx = 0;
  }
  if (nextY < 0) {
    nextY = 0;
    vy = 0;
  } else if (nextY > bounds.maxY) {
    nextY = bounds.maxY;
    vy = 0;
  }

  const active = Math.abs(vx) >= minSpeed || Math.abs(vy) >= minSpeed;
  if (!active) {
    vx = 0;
    vy = 0;
  }
  return { scrollX: nextX, scrollY: nextY, vx, vy, active };
}

export interface TouchGestureCallbacks {
  getMode: () => TouchSelectMode;
  getViewportState: () => {
    scrollX: number;
    scrollY: number;
    colWidth: number;
    gutterWidth: number;
    maxScrollX: number;
    maxScrollY: number;
  };
  onTap: (clientX: number, clientY: number, mode: TouchSelectMode) => void;
  onLongPress: (clientX: number, clientY: number) => void;
  onPan: (dx: number, dy: number) => void;
  onMomentumStart: (vx: number, vy: number) => void;
  onMomentumStop: () => void;
  onPinch: (colWidth: number, scrollX: number, dy: number) => void;
  onRangeStart: (clientX: number, clientY: number) => void;
  onRangeMove: (clientX: number, clientY: number) => void;
  onRangeEnd: (clientX: number, clientY: number) => void;
}

export interface TouchGestureOptions {
  tapMoveThresholdPx?: number;
  longPressMs?: number;
  minColWidth?: number;
  maxColWidth?: number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

function pairMetrics(a: ActiveTouchPoint, b: ActiveTouchPoint) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  return {
    dist: Math.hypot(dx, dy),
    midX: (a.x + b.x) * 0.5,
    midY: (a.y + b.y) * 0.5,
  };
}

/**
 * Unified Pointer/Touch state machine for OctaveGridEditor.
 * Supports: 1-finger tap, 420ms long-press, 1-finger momentum pan,
 * 1-finger range block select (when `mode === 'range'`), and 2-finger midpoint-anchored pinch zoom.
 */
export class TouchGestureController {
  private pointers = new Map<number, ActiveTouchPoint>();
  private longPressTimer: ReturnType<typeof setTimeout> | null = null;
  private phase: 'idle' | 'pending' | 'pan' | 'range' | 'pinch' | 'longpress' = 'idle';
  private pinchBase: {
    initialDist: number;
    initialColWidth: number;
    anchorCol: number;
    lastMidY: number;
  } | null = null;
  private vx = 0;
  private vy = 0;
  private readonly tapThresh: number;
  private readonly longPressMs: number;
  private readonly minColW: number;
  private readonly maxColW: number;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (id: ReturnType<typeof setTimeout>) => void;

  constructor(private readonly cb: TouchGestureCallbacks, opts: TouchGestureOptions = {}) {
    this.tapThresh = opts.tapMoveThresholdPx ?? 8;
    this.longPressMs = opts.longPressMs ?? 420;
    this.minColW = opts.minColWidth ?? 10;
    this.maxColW = opts.maxColWidth ?? 34;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((id) => clearTimeout(id));
  }

  public activeCount(): number {
    return this.pointers.size;
  }

  public getPhase(): string {
    return this.phase;
  }

  private cancelLongPress(): void {
    if (this.longPressTimer !== null) {
      this.clearTimer(this.longPressTimer);
      this.longPressTimer = null;
    }
  }

  public pointerDown(id: number, clientX: number, clientY: number, hostLeft: number, now = Date.now()): void {
    this.cb.onMomentumStop();
    this.pointers.set(id, {
      id,
      x: clientX,
      y: clientY,
      startX: clientX,
      startY: clientY,
      t0: now,
      lastT: now,
    });

    if (this.pointers.size === 1) {
      this.vx = 0;
      this.vy = 0;
      this.phase = 'pending';
      this.cancelLongPress();
      const startX = clientX;
      const startY = clientY;
      this.longPressTimer = this.setTimer(() => {
        this.longPressTimer = null;
        if (this.phase === 'pending' && this.pointers.size === 1) {
          this.phase = 'longpress';
          this.cb.onLongPress(startX, startY);
        }
      }, this.longPressMs);
    } else if (this.pointers.size === 2) {
      this.cancelLongPress();
      if (this.phase === 'range') {
        this.cb.onRangeEnd(clientX, clientY);
      }
      this.phase = 'pinch';
      const [a, b] = [...this.pointers.values()];
      const pm = pairMetrics(a, b);
      const vs = this.cb.getViewportState();
      const localMidX = pm.midX - hostLeft;
      const anchorCol = Math.max(0, (localMidX - vs.gutterWidth + vs.scrollX) / Math.max(1, vs.colWidth));
      this.pinchBase = {
        initialDist: Math.max(12, pm.dist),
        initialColWidth: vs.colWidth,
        anchorCol,
        lastMidY: pm.midY,
      };
    } else {
      this.cancelLongPress();
    }
  }

  public pointerMove(id: number, clientX: number, clientY: number, hostLeft: number, now = Date.now()): void {
    const pt = this.pointers.get(id);
    if (!pt) return;
    const prevX = pt.x;
    const prevY = pt.y;
    const dt = Math.max(1, now - pt.lastT);
    pt.x = clientX;
    pt.y = clientY;
    pt.lastT = now;

    if (this.pointers.size >= 2 && this.phase === 'pinch' && this.pinchBase) {
      const [a, b] = [...this.pointers.values()];
      const pm = pairMetrics(a, b);
      const vs = this.cb.getViewportState();
      const localMidX = pm.midX - hostLeft;
      const res = computePinchTransform({
        initialDist: this.pinchBase.initialDist,
        currentDist: pm.dist,
        initialColWidth: this.pinchBase.initialColWidth,
        anchorCol: this.pinchBase.anchorCol,
        midX: localMidX,
        gutterWidth: vs.gutterWidth,
        minColWidth: this.minColW,
        maxColWidth: this.maxColW,
        maxScrollX: vs.maxScrollX,
      });
      const dy = this.pinchBase.lastMidY - pm.midY;
      this.pinchBase.lastMidY = pm.midY;
      this.cb.onPinch(res.colWidth, res.scrollX, dy);
      return;
    }

    if (this.pointers.size !== 1) return;
    if (this.phase === 'longpress') return;

    const totalDist = Math.hypot(clientX - pt.startX, clientY - pt.startY);
    if (this.phase === 'pending' && totalDist >= this.tapThresh) {
      this.cancelLongPress();
      const mode = this.cb.getMode();
      if (mode === 'range') {
        this.phase = 'range';
        this.cb.onRangeStart(pt.startX, pt.startY);
        this.cb.onRangeMove(clientX, clientY);
      } else {
        this.phase = 'pan';
        const dx = pt.startX - clientX;
        const dy = pt.startY - clientY;
        this.cb.onPan(dx, dy);
        const frameScale = 16.6 / Math.max(8, now - pt.t0);
        this.vx = dx * frameScale * 0.5;
        this.vy = dy * frameScale * 0.5;
      }
      return;
    }

    if (this.phase === 'range') {
      this.cb.onRangeMove(clientX, clientY);
      return;
    }

    if (this.phase === 'pan') {
      const dx = prevX - clientX;
      const dy = prevY - clientY;
      this.cb.onPan(dx, dy);
      const norm = 16.6 / Math.max(4, dt);
      const instVx = Math.max(-65, Math.min(65, dx * norm));
      const instVy = Math.max(-65, Math.min(65, dy * norm));
      this.vx = this.vx * 0.55 + instVx * 0.45;
      this.vy = this.vy * 0.55 + instVy * 0.45;
    }
  }

  public pointerUp(id: number, clientX: number, clientY: number, cancelled = false, now = Date.now()): void {
    const pt = this.pointers.get(id);
    if (!pt) return;
    this.pointers.delete(id);
    this.cancelLongPress();

    if (this.phase === 'pinch') {
      if (this.pointers.size < 2) {
        this.pinchBase = null;
        if (this.pointers.size === 0) {
          this.phase = 'idle';
        } else {
          // Avoid accidental tap/jump when lifting one finger after pinch
          const rem = [...this.pointers.values()][0];
          rem.startX = rem.x;
          rem.startY = rem.y;
          rem.t0 = now;
          this.phase = 'pan';
          this.vx = 0;
          this.vy = 0;
        }
      }
      return;
    }

    if (this.pointers.size === 0) {
      if (!cancelled) {
        if (this.phase === 'pending') {
          const dist = Math.hypot(clientX - pt.startX, clientY - pt.startY);
          const dt = now - pt.t0;
          if (dist < this.tapThresh && dt < this.longPressMs) {
            this.cb.onTap(clientX, clientY, this.cb.getMode());
          }
        } else if (this.phase === 'range') {
          this.cb.onRangeEnd(clientX, clientY);
        } else if (this.phase === 'pan') {
          const stale = now - pt.lastT > 90;
          if (!stale && (Math.abs(this.vx) >= 0.8 || Math.abs(this.vy) >= 0.8)) {
            this.cb.onMomentumStart(this.vx, this.vy);
          }
        }
      }
      this.phase = 'idle';
      this.vx = 0;
      this.vy = 0;
    }
  }

  public reset(): void {
    this.cancelLongPress();
    this.pointers.clear();
    this.pinchBase = null;
    this.phase = 'idle';
    this.vx = 0;
    this.vy = 0;
  }
}
