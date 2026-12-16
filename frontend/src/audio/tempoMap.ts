import type { AstResponse, AstTimeSeg } from '../api/types';

export const COLS_PER_QUARTER = 4; // 1 grid column is always a 1/16 note
const SEC_NUMERATOR = 60 / COLS_PER_QUARTER; // 15 seconds * BPM per col

export type TempoRampState = 'steady' | 'rit' | 'rall' | 'accel' | 've' | 'fermata';

export interface TempoSegment {
  startCol: number;
  endCol: number; // Infinity for the final tail segment
  startSec: number;
  endSec: number; // Infinity for the final tail segment
  startBpm: number;
  endBpm: number;
  tempoUnit: 'quarter' | 'dotted-quarter';
  state: TempoRampState;
  stateLabel: string;
}

export interface TempoTimeline {
  segments: TempoSegment[];
  colToSec: (col: number) => number;
  secToCol: (sec: number) => number;
  bpmAtCol: (col: number) => number;
  segmentAtCol: (col: number) => TempoSegment;
}

export interface ActiveTempoInfo {
  quarterBpm: number;
  displayBpm: number;
  tempoUnit: 'quarter' | 'dotted-quarter';
  glyph: '♩' | '♩.';
  label: string;
  rampState: TempoRampState;
  rampLabel: string;
}

export interface ActiveKeyInfo {
  fifths: number;
  isMinor: boolean;
  keyRoot: string;
  keyAlter: number;
  display: string; // e.g. "1=♭A" or "1=C" or "1=Fm"
  shortName: string; // e.g. "♭A" or "C" or "Fm"
  tympDirective: string; // e.g. "|=bA"
}

export function isCompoundThreeEighth(beats: number, beatType: number): boolean {
  return beatType === 8 && beats >= 3 && beats % 3 === 0;
}

export function formatTempoNumber(bpm: number): string {
  if (!Number.isFinite(bpm) || bpm <= 0) return '120';
  const rounded = Math.round(bpm * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function clampBpm(bpm: number): number {
  if (!Number.isFinite(bpm) || bpm <= 0) return 120;
  return Math.max(1, Math.min(960, bpm));
}

function segDurationSec(startCol: number, endCol: number, startBpm: number, endBpm: number): number {
  const dc = endCol - startCol;
  if (dc <= 0) return 0;
  if (!Number.isFinite(endCol)) return Infinity;
  const b0 = clampBpm(startBpm);
  const b1 = clampBpm(endBpm);
  const db = b1 - b0;
  if (Math.abs(db) < 1e-6) {
    return (SEC_NUMERATOR * dc) / b0;
  }
  return ((SEC_NUMERATOR * dc) / db) * Math.log(b1 / b0);
}

function colToSecInSeg(seg: TempoSegment, col: number): number {
  const x = Math.max(0, col - seg.startCol);
  if (x === 0) return seg.startSec;
  const b0 = seg.startBpm;
  const b1 = seg.endBpm;
  if (!Number.isFinite(seg.endCol) || Math.abs(b1 - b0) < 1e-6) {
    return seg.startSec + (SEC_NUMERATOR * x) / b0;
  }
  const L = seg.endCol - seg.startCol;
  const clampedX = Math.min(x, L);
  const k = (b1 - b0) / L;
  const bx = Math.max(1, b0 + k * clampedX);
  return seg.startSec + (SEC_NUMERATOR / k) * Math.log(bx / b0);
}

function secToColInSeg(seg: TempoSegment, sec: number): number {
  const dt = Math.max(0, sec - seg.startSec);
  if (dt === 0) return seg.startCol;
  const b0 = seg.startBpm;
  const b1 = seg.endBpm;
  if (!Number.isFinite(seg.endCol) || Math.abs(b1 - b0) < 1e-6) {
    return seg.startCol + (dt * b0) / SEC_NUMERATOR;
  }
  const L = seg.endCol - seg.startCol;
  const k = (b1 - b0) / L;
  const x = (b0 * (Math.exp((k * dt) / SEC_NUMERATOR) - 1)) / k;
  return seg.startCol + Math.max(0, Math.min(L, x));
}

function bpmInSeg(seg: TempoSegment, col: number): number {
  if (!Number.isFinite(seg.endCol) || seg.endCol <= seg.startCol || Math.abs(seg.endBpm - seg.startBpm) < 1e-6) {
    return seg.startBpm;
  }
  const t = Math.max(0, Math.min(1, (col - seg.startCol) / (seg.endCol - seg.startCol)));
  return seg.startBpm + (seg.endBpm - seg.startBpm) * t;
}

type RawTempoEvKind = 'exact' | 'rit' | 'rall' | 'accel' | 've' | 'vr' | 'fermata';

interface RawTempoEv {
  col: number;
  prio: number; // 0 = timeSeg, 1 = direction
  seq: number;
  kind: RawTempoEvKind;
  bpm: number;
  tempoUnit?: 'quarter' | 'dotted-quarter';
  label: string;
}

function classifyDirectionKind(
  kind: string,
  tempoKind?: string,
  text?: string,
  tempo?: number
): { evKind: RawTempoEvKind; label: string } | null {
  if (kind === 'fermata') {
    return { evKind: 'fermata', label: '𝄐' };
  }
  const tk = (tempoKind || '').trim().toLowerCase();
  const tx = (text || '').trim().toLowerCase();
  // C99 core emits rit./rall./accel./ve/vr with kind="words" + tempoKind!
  if (kind !== 'tempo' && !(kind === 'words' && (tk !== '' || /^\|?(rit\.?|rall\.?|accel\.?|vi[-+]|ve|vr|a\s*tempo|atempo)\b/.test(tx)))) {
    return null;
  }
  if (tk === 'rit' || tk === 'vi-') return { evKind: 'rit', label: 'rit.' };
  if (tk === 'rall') return { evKind: 'rall', label: 'rall.' };
  if (tk === 'accel' || tk === 'vi+') return { evKind: 'accel', label: 'accel.' };
  if (tk === 've') return { evKind: 've', label: 've' };
  if (tk === 'vr' || tk === 'atempo') return { evKind: 'vr', label: 'A tempo' };
  if (tk === 'exact' || tk === 'vb' || tk === 'vs' || tk === 'vbr') return { evKind: 'exact', label: '' };

  // Fallback heuristics for older AST payloads without `tempoKind`
  if (/^\|?(rit\.?|ritard|vi-)\b/.test(tx)) return { evKind: 'rit', label: 'rit.' };
  if (/^\|?rall/.test(tx)) return { evKind: 'rall', label: 'rall.' };
  if (/^\|?(accel\.?|accelerando|vi\+)\b/.test(tx)) return { evKind: 'accel', label: 'accel.' };
  if (/^\|?ve\b/.test(tx)) return { evKind: 've', label: 've' };
  if (/^\|?(vr|a\s*tempo|atempo)\b/.test(tx)) return { evKind: 'vr', label: 'A tempo' };
  if (tempo && tempo > 0) return { evKind: 'exact', label: '' };
  return null;
}

function getWorkSegs(ast: AstResponse | null | undefined, workIdx: number): AstTimeSeg[] {
  if (!ast) return [];
  const ws = (ast.timeSegs ?? []).filter((s) => s.work === workIdx);
  return [...(ws.length ? ws : (ast.timeSegs ?? []))].sort((a, b) => a.startCol - b.startCol);
}

function measureColsAt(segs: AstTimeSeg[], col: number): { measureCols: number; beatCols: number } {
  let active = segs[0];
  for (const s of segs) {
    if (s.startCol <= col) active = s;
    else break;
  }
  const beats = active?.beats > 0 ? active.beats : 4;
  const beatType = active?.beatType > 0 ? active.beatType : 4;
  const beatCols = Math.max(1, Math.round(16 / beatType));
  const measureCols = Math.max(4, Math.round((beats * 16) / beatType));
  return { measureCols, beatCols };
}

/**
 * Builds an exact piecewise-linear-BPM tempo map for a work, honoring:
 *  - `|vbN`, `|vbrN`, `|vsA-B` exact tempos (without pure meter changes clobbering earlier `|vbN`)
 *  - `|rit` / `|vi-` / `|rall` decelerations and `|accel` / `|vi+` accelerations
 *  - `|ve` (freeze ramped tempo) & `|vr` / `|a tempo` (restore pre-ramp tempo)
 *  - `|。` / `|vt` fermata beat stretch (1.65× duration on that beat)
 */
export function buildTempoTimeline(ast: AstResponse | null | undefined, workIdx = 0): TempoTimeline {
  const segs = getWorkSegs(ast, workIdx);
  const initialBpm = clampBpm(segs[0]?.tempo > 0 ? segs[0].tempo : 120);
  const initialUnit: 'quarter' | 'dotted-quarter' =
    segs[0]?.tempoUnit === 'dotted-quarter' ? 'dotted-quarter' : 'quarter';

  const events: RawTempoEv[] = [];
  let seq = 0;

  let prevSegTempo = -1;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const explicitTempo =
      i === 0 ||
      s.tempoValid === true ||
      (s.tempoValid === undefined && s.tempo !== prevSegTempo);
    if (s.tempo > 0 && explicitTempo) {
      events.push({
        col: Math.max(0, s.startCol),
        prio: 0,
        seq: seq++,
        kind: 'exact',
        bpm: clampBpm(s.tempo),
        tempoUnit: s.tempoUnit === 'dotted-quarter' ? 'dotted-quarter' : 'quarter',
        label: '',
      });
    }
    if (s.tempo > 0) prevSegTempo = s.tempo;
  }

  for (const d of ast?.directions ?? []) {
    if (d.work !== workIdx) continue;
    const cls = classifyDirectionKind(d.kind, d.tempoKind, d.text, d.tempo);
    if (!cls) continue;
    events.push({
      col: Math.max(0, d.col),
      prio: 1,
      seq: seq++,
      kind: cls.evKind,
      bpm: d.tempo > 0 ? clampBpm(d.tempo) : 0,
      tempoUnit: d.tempoUnit === 'dotted-quarter' ? 'dotted-quarter' : d.tempoUnit === 'quarter' ? 'quarter' : undefined,
      label: cls.label,
    });
  }

  events.sort((a, b) => a.col - b.col || a.prio - b.prio || a.seq - b.seq);

  // Deduplicate same-column exact events (later/higher-prio wins), preserving ramp/fermata triggers
  const cleaned: RawTempoEv[] = [];
  for (const ev of events) {
    const prev = cleaned[cleaned.length - 1];
    if (prev && prev.col === ev.col && prev.kind === 'exact' && ev.kind === 'exact') {
      cleaned[cleaned.length - 1] = ev;
    } else {
      cleaned.push(ev);
    }
  }

  const outSegs: TempoSegment[] = [];
  let curCol = 0;
  let curSec = 0;
  let curBpm = initialBpm;
  let preRampBpm = initialBpm;
  let curUnit: 'quarter' | 'dotted-quarter' = initialUnit;
  let curState: TempoRampState = 'steady';
  let curStateLabel = '';

  let activeRamp: {
    startCol: number;
    endCol: number; // default auto-end if no terminator arrives before it
    startBpm: number;
    targetBpm: number;
    state: 'rit' | 'rall' | 'accel';
    label: string;
  } | null = null;

  const pushSeg = (endCol: number, startBpm: number, endBpm: number, state: TempoRampState, stateLabel: string) => {
    if (endCol <= curCol && Number.isFinite(endCol)) return;
    const dur = segDurationSec(curCol, endCol, startBpm, endBpm);
    outSegs.push({
      startCol: curCol,
      endCol,
      startSec: curSec,
      endSec: curSec + dur,
      startBpm,
      endBpm,
      tempoUnit: curUnit,
      state,
      stateLabel,
    });
    curCol = endCol;
    curSec += dur;
    curBpm = endBpm;
  };

  const advanceTo = (targetCol: number, terminateRampAtTarget: boolean) => {
    if (targetCol <= curCol) return;
    if (activeRamp) {
      if (terminateRampAtTarget) {
        // Stretch or end the ramp cleanly right at `targetCol`
        const rampEndBpm = activeRamp.targetBpm;
        pushSeg(targetCol, curBpm, rampEndBpm, activeRamp.state, activeRamp.label);
        activeRamp = null;
        return;
      }
      if (targetCol >= activeRamp.endCol) {
        pushSeg(activeRamp.endCol, curBpm, activeRamp.targetBpm, activeRamp.state, activeRamp.label);
        activeRamp = null;
        curState = 've';
        curStateLabel = 've';
        if (targetCol > curCol) {
          pushSeg(targetCol, curBpm, curBpm, curState, curStateLabel);
        }
        return;
      }
      // Mid-ramp interruption (e.g., fermata inside a ramp)
      const total = Math.max(1, activeRamp.endCol - activeRamp.startCol);
      const frac = Math.max(0, Math.min(1, (targetCol - activeRamp.startCol) / total));
      const midBpm = activeRamp.startBpm + (activeRamp.targetBpm - activeRamp.startBpm) * frac;
      pushSeg(targetCol, curBpm, midBpm, activeRamp.state, activeRamp.label);
      return;
    }
    pushSeg(targetCol, curBpm, curBpm, curState, curStateLabel);
  };

  for (let i = 0; i < cleaned.length; i++) {
    const ev = cleaned[i];
    if (ev.col > curCol) {
      const terminatesRamp =
        ev.kind === 've' ||
        ev.kind === 'vr' ||
        ev.kind === 'exact' ||
        ev.kind === 'rit' ||
        ev.kind === 'rall' ||
        ev.kind === 'accel';
      advanceTo(ev.col, terminatesRamp);
    }

    if (ev.kind === 'exact') {
      activeRamp = null;
      curBpm = ev.bpm > 0 ? ev.bpm : curBpm;
      preRampBpm = curBpm;
      if (ev.tempoUnit) curUnit = ev.tempoUnit;
      curState = 'steady';
      curStateLabel = '';
    } else if (ev.kind === 'rit' || ev.kind === 'rall' || ev.kind === 'accel') {
      if (!activeRamp && curState !== 've') {
        preRampBpm = curBpm;
      }
      const factor = ev.kind === 'accel' ? 1.18 : ev.kind === 'rall' ? 0.76 : 0.78;
      let target = clampBpm(curBpm * factor);
      if (ev.bpm > 0) {
        if ((ev.kind === 'accel' && ev.bpm > curBpm) || (ev.kind !== 'accel' && ev.bpm < curBpm)) {
          target = ev.bpm;
        }
      }
      // Look ahead for explicit terminator; if same-direction exact BPM exists, ramp cleanly to it (docs_rule §2.3)
      const { measureCols } = measureColsAt(segs, ev.col);
      let nextStopCol = ev.col + measureCols;
      for (let j = i + 1; j < cleaned.length; j++) {
        if (cleaned[j].col > ev.col && cleaned[j].kind !== 'fermata') {
          nextStopCol = cleaned[j].col;
          const term = cleaned[j];
          if (term.kind === 'exact' && term.bpm > 0) {
            if ((ev.kind === 'accel' && term.bpm > curBpm) || (ev.kind !== 'accel' && term.bpm < curBpm)) {
              target = clampBpm(term.bpm);
            }
          }
          break;
        }
      }
      activeRamp = {
        startCol: ev.col,
        endCol: Math.max(ev.col + 2, nextStopCol),
        startBpm: curBpm,
        targetBpm: target,
        state: ev.kind,
        label: ev.label,
      };
      curState = ev.kind;
      curStateLabel = ev.label;
    } else if (ev.kind === 've') {
      activeRamp = null;
      if (ev.bpm > 0) curBpm = ev.bpm;
      curState = 've';
      curStateLabel = 've';
    } else if (ev.kind === 'vr') {
      activeRamp = null;
      curBpm = ev.bpm > 0 ? ev.bpm : preRampBpm;
      preRampBpm = curBpm;
      if (ev.tempoUnit) curUnit = ev.tempoUnit;
      curState = 'steady';
      curStateLabel = '';
    } else if (ev.kind === 'fermata') {
      const { beatCols } = measureColsAt(segs, ev.col);
      const savedBpm = curBpm;
      const fermataBpm = clampBpm(savedBpm / 1.65);
      const endFermata = ev.col + beatCols;
      pushSeg(endFermata, fermataBpm, fermataBpm, 'fermata', '𝄐');
      curBpm = savedBpm;
      if (activeRamp && activeRamp.endCol <= endFermata) {
        activeRamp.endCol = endFermata + beatCols;
      }
    }
  }

  // Finish any unterminated ramp gracefully over its default span
  if (activeRamp && activeRamp.endCol > curCol) {
    pushSeg(activeRamp.endCol, curBpm, activeRamp.targetBpm, activeRamp.state, activeRamp.label);
    curState = 've';
    curStateLabel = 've';
  }

  // Infinite steady tail segment
  pushSeg(Infinity, curBpm, curBpm, curState, curStateLabel);

  const segmentAtCol = (col: number): TempoSegment => {
    const c = Math.max(0, col);
    for (let i = 0; i < outSegs.length; i++) {
      if (c < outSegs[i].endCol || i === outSegs.length - 1) return outSegs[i];
    }
    return outSegs[outSegs.length - 1];
  };

  const colToSec = (col: number): number => {
    if (col <= 0) return 0;
    return colToSecInSeg(segmentAtCol(col), col);
  };

  const secToCol = (sec: number): number => {
    if (sec <= 0) return 0;
    for (let i = 0; i < outSegs.length; i++) {
      if (sec < outSegs[i].endSec || i === outSegs.length - 1) {
        return secToColInSeg(outSegs[i], sec);
      }
    }
    return secToColInSeg(outSegs[outSegs.length - 1], sec);
  };

  const bpmAtCol = (col: number): number => bpmInSeg(segmentAtCol(col), Math.max(0, col));

  return { segments: outSegs, colToSec, secToCol, bpmAtCol, segmentAtCol };
}

/**
 * Returns live cursor-position tempo readout including ramp/fermata indicators
 * for the bottom status bar and canvas HUD.
 */
export function getTempoInfoAtCol(
  ast: AstResponse | null | undefined,
  workIdx = 0,
  col = 0
): ActiveTempoInfo {
  if (!ast) {
    return {
      quarterBpm: 120,
      displayBpm: 120,
      tempoUnit: 'quarter',
      glyph: '♩',
      label: '♩=120',
      rampState: 'steady',
      rampLabel: '',
    };
  }
  const tl = buildTempoTimeline(ast, workIdx);
  const seg = tl.segmentAtCol(col);
  const quarterBpm = tl.bpmAtCol(col);
  const tempoUnit = seg.tempoUnit;
  const displayBpm = tempoUnit === 'dotted-quarter' ? quarterBpm / 1.5 : quarterBpm;
  const glyph = tempoUnit === 'dotted-quarter' ? '♩.' : '♩';
  const numStr = formatTempoNumber(displayBpm);

  let label = `${glyph}=${numStr}`;
  if (seg.state === 'rit' || seg.state === 'rall' || seg.state === 'accel') {
    label = `${glyph}≈${numStr} (${seg.stateLabel})`;
  } else if (seg.state === 'fermata') {
    label = `${glyph}≈${numStr} (𝄐)`;
  } else if (seg.state === 've') {
    label = `${glyph}=${numStr} (ve)`;
  }

  return {
    quarterBpm,
    displayBpm,
    tempoUnit,
    glyph,
    label,
    rampState: seg.state,
    rampLabel: seg.stateLabel,
  };
}

/**
 * Samples discrete `(tick480, bpm)` tempo meta events from `buildTempoTimeline` for SMF MIDI export,
 * emitting smooth 1/8-note (`stepCols = 2`) stepped tempo changes across ramps and fermatas.
 */
export function sampleSmfTempoEvents(
  ast: AstResponse,
  workIdx = 0,
  stepCols = 2
): Array<{ tick: number; bpm: number }> {
  const tl = buildTempoTimeline(ast, workIdx);
  const out: Array<{ tick: number; bpm: number }> = [];
  const push = (col: number, bpm: number) => {
    const tick = Math.max(0, Math.round(col * 120));
    const cleanBpm = clampBpm(bpm);
    const prev = out[out.length - 1];
    if (prev && prev.tick === tick) {
      out[out.length - 1] = { tick, bpm: cleanBpm };
    } else if (!prev || Math.abs(prev.bpm - cleanBpm) >= 0.05) {
      out.push({ tick, bpm: cleanBpm });
    }
  };

  for (const seg of tl.segments) {
    if (!Number.isFinite(seg.endCol) || Math.abs(seg.endBpm - seg.startBpm) < 0.05) {
      push(seg.startCol, seg.startBpm);
    } else {
      const span = seg.endCol - seg.startCol;
      const steps = Math.max(2, Math.ceil(span / Math.max(1, stepCols)));
      for (let i = 0; i < steps; i++) {
        const c = seg.startCol + (span * i) / steps;
        push(c, bpmInSeg(seg, c));
      }
      push(seg.endCol, seg.endBpm);
    }
  }
  if (out.length === 0) out.push({ tick: 0, bpm: 120 });
  return out;
}

const MAJOR_KEY_BY_FIFTHS: Record<number, { root: string; alter: number; disp: string; dir: string }> = {
  [-7]: { root: 'C', alter: -1, disp: '♭C', dir: '|=bC' },
  [-6]: { root: 'G', alter: -1, disp: '♭G', dir: '|=bG' },
  [-5]: { root: 'D', alter: -1, disp: '♭D', dir: '|=bD' },
  [-4]: { root: 'A', alter: -1, disp: '♭A', dir: '|=bA' },
  [-3]: { root: 'E', alter: -1, disp: '♭E', dir: '|=bE' },
  [-2]: { root: 'B', alter: -1, disp: '♭B', dir: '|=bB' },
  [-1]: { root: 'F', alter: 0, disp: 'F', dir: '|=F' },
  [0]: { root: 'C', alter: 0, disp: 'C', dir: '|=C' },
  [1]: { root: 'G', alter: 0, disp: 'G', dir: '|=G' },
  [2]: { root: 'D', alter: 0, disp: 'D', dir: '|=D' },
  [3]: { root: 'A', alter: 0, disp: 'A', dir: '|=A' },
  [4]: { root: 'E', alter: 0, disp: 'E', dir: '|=E' },
  [5]: { root: 'B', alter: 0, disp: 'B', dir: '|=B' },
  [6]: { root: 'F', alter: 1, disp: '#F', dir: '|=#F' },
  [7]: { root: 'C', alter: 1, disp: '#C', dir: '|=#C' },
};

const MINOR_KEY_BY_FIFTHS: Record<number, { root: string; alter: number; disp: string; dir: string }> = {
  [-7]: { root: 'A', alter: -1, disp: '♭Am', dir: '|=bAm' },
  [-6]: { root: 'E', alter: -1, disp: '♭Em', dir: '|=bEm' },
  [-5]: { root: 'B', alter: -1, disp: '♭Bm', dir: '|=bBm' },
  [-4]: { root: 'F', alter: 0, disp: 'Fm', dir: '|=Fm' },
  [-3]: { root: 'C', alter: 0, disp: 'Cm', dir: '|=Cm' },
  [-2]: { root: 'G', alter: 0, disp: 'Gm', dir: '|=Gm' },
  [-1]: { root: 'D', alter: 0, disp: 'Dm', dir: '|=Dm' },
  [0]: { root: 'A', alter: 0, disp: 'Am', dir: '|=Am' },
  [1]: { root: 'E', alter: 0, disp: 'Em', dir: '|=Em' },
  [2]: { root: 'B', alter: 0, disp: 'Bm', dir: '|=Bm' },
  [3]: { root: 'F', alter: 1, disp: '#Fm', dir: '|=#Fm' },
  [4]: { root: 'C', alter: 1, disp: '#Cm', dir: '|=#Cm' },
  [5]: { root: 'G', alter: 1, disp: '#Gm', dir: '|=#Gm' },
  [6]: { root: 'D', alter: 1, disp: '#Dm', dir: '|=#Dm' },
  [7]: { root: 'A', alter: 1, disp: '#Am', dir: '|=#Am' },
};

export const ALL_MAJOR_KEYS: Array<{ fifths: number; label: string; value: string; directive: string; hint: string }> = [
  { fifths: 0, label: 'C 大调 (0)', value: 'C', directive: '|=C', hint: '无升降号' },
  { fifths: 1, label: 'G 大调 (1♯)', value: 'G', directive: '|=G', hint: '♯F' },
  { fifths: 2, label: 'D 大调 (2♯)', value: 'D', directive: '|=D', hint: '♯F ♯C' },
  { fifths: 3, label: 'A 大调 (3♯)', value: 'A', directive: '|=A', hint: '♯F ♯C ♯G' },
  { fifths: 4, label: 'E 大调 (4♯)', value: 'E', directive: '|=E', hint: '4 升' },
  { fifths: 5, label: 'B 大调 (5♯)', value: 'B', directive: '|=B', hint: '5 升' },
  { fifths: 6, label: '♯F 大调 (6♯)', value: '#F', directive: '|=#F', hint: '6 升' },
  { fifths: -1, label: 'F 大调 (1♭)', value: 'F', directive: '|=F', hint: '♭B' },
  { fifths: -2, label: '♭B 大调 (2♭)', value: 'bB', directive: '|=bB', hint: '♭B ♭E' },
  { fifths: -3, label: '♭E 大调 (3♭)', value: 'bE', directive: '|=bE', hint: '♭B ♭E ♭A' },
  { fifths: -4, label: '♭A 大调 (4♭)', value: 'bA', directive: '|=bA', hint: '也支持 |=Ab / |=-A' },
  { fifths: -5, label: '♭D 大调 (5♭)', value: 'bD', directive: '|=bD', hint: '也支持 |=Db' },
  { fifths: -6, label: '♭G 大调 (6♭)', value: 'bG', directive: '|=bG', hint: '也支持 |=Gb' },
];

export const ALL_MINOR_KEYS: Array<{ fifths: number; label: string; value: string; directive: string; hint: string }> = [
  { fifths: 0, label: 'a 小调 (0)', value: 'Am', directive: '|=Am', hint: '关系大调 C' },
  { fifths: 1, label: 'e 小调 (1♯)', value: 'Em', directive: '|=Em', hint: '关系大调 G' },
  { fifths: 2, label: 'b 小调 (2♯)', value: 'Bm', directive: '|=Bm', hint: '关系大调 D' },
  { fifths: 3, label: '♯f 小调 (3♯)', value: '#Fm', directive: '|=#Fm', hint: '关系大调 A' },
  { fifths: 4, label: '♯c 小调 (4♯)', value: '#Cm', directive: '|=#Cm', hint: '关系大调 E' },
  { fifths: 5, label: '♯g 小调 (5♯)', value: '#Gm', directive: '|=#Gm', hint: '关系大调 B' },
  { fifths: 6, label: '♯d 小调 (6♯)', value: '#Dm', directive: '|=#Dm', hint: '关系大调 ♯F' },
  { fifths: -1, label: 'd 小调 (1♭)', value: 'Dm', directive: '|=Dm', hint: '关系大调 F' },
  { fifths: -2, label: 'g 小调 (2♭)', value: 'Gm', directive: '|=Gm', hint: '关系大调 ♭B' },
  { fifths: -3, label: 'c 小调 (3♭)', value: 'Cm', directive: '|=Cm', hint: '关系大调 ♭E' },
  { fifths: -4, label: 'f 小调 (4♭)', value: 'Fm', directive: '|=Fm', hint: '关系大调 ♭A' },
  { fifths: -5, label: '♭b 小调 (5♭)', value: 'bBm', directive: '|=bBm', hint: '关系大调 ♭D' },
  { fifths: -6, label: '♭e 小调 (6♭)', value: 'bEm', directive: '|=bEm', hint: '关系大调 ♭G' },
];

export function formatKeyFromSeg(seg: Pick<AstTimeSeg, 'fifths' | 'isMinor' | 'keyRoot' | 'keyAlter'>): ActiveKeyInfo {
  const f = Math.max(-7, Math.min(7, Math.round(seg.fifths || 0)));
  const isMinor = Boolean(seg.isMinor);
  const table = isMinor ? MINOR_KEY_BY_FIFTHS : MAJOR_KEY_BY_FIFTHS;
  const fallback = table[f] ?? table[0];
  let shortName = fallback.disp;
  let keyRoot = fallback.root;
  let keyAlter = fallback.alter;
  let dir = fallback.dir;

  if (seg.keyRoot && /^[A-G]$/i.test(seg.keyRoot)) {
    const r = seg.keyRoot.toUpperCase();
    const alt = seg.keyAlter ?? 0;
    const prefix = alt < 0 ? '♭' : alt > 0 ? '#' : '';
    const dPref = alt < 0 ? 'b' : alt > 0 ? '#' : '';
    keyRoot = r;
    keyAlter = alt;
    shortName = `${prefix}${r}${isMinor ? 'm' : ''}`;
    dir = `|=${dPref}${r}${isMinor ? 'm' : ''}`;
  }
  return {
    fifths: f,
    isMinor,
    keyRoot,
    keyAlter,
    display: `1=${shortName}`,
    shortName,
    tympDirective: dir,
  };
}

export function getActiveKeyAtCol(
  ast: AstResponse | null | undefined,
  workIdx = 0,
  col = 0
): ActiveKeyInfo {
  const segs = getWorkSegs(ast, workIdx);
  if (segs.length === 0) {
    return formatKeyFromSeg({ fifths: 0, isMinor: false });
  }
  let active = segs[0];
  for (const s of segs) {
    if (s.startCol <= col) active = s;
    else break;
  }
  return formatKeyFromSeg(active);
}
