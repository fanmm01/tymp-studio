import type {
  AstNote,
  AstResponse,
  AstVoice,
  ChordAccompMode,
  LyricPronunciation,
  MixerChannel,
  ReverbPreset,
  SvsExpressionParams,
  SvsLanguage,
  SvsPhraseNote,
} from '../api/types';
import { getBeatMetrics } from '../editor/beatNavigation';
import { parseChordToMidi } from '../editor/chordCatalog';
import { scheduleFormantVocalNote } from './FormantVocalSynth';
import {
  buildTempoTimeline,
  formatTempoNumber,
  getTempoInfoAtCol,
  isCompoundThreeEighth,
  type ActiveTempoInfo,
} from './tempoMap';

export { formatTempoNumber, isCompoundThreeEighth, type ActiveTempoInfo };

export type SynthBackend = 'webaudio' | 'loading-sf3' | 'spessasynth';
export type SoundFontTier = 'synth' | 'lite' | 'full';

const SF_IDB_NAME = 'tymp-studio-sf-db';
const SF_IDB_STORE = 'soundfonts';

async function readPersistentSf(key: string): Promise<ArrayBuffer | null> {
  // 1. Prefer OPFS (Origin Private File System) for large binary durability on mobile Safari/Chrome
  try {
    const stor = (navigator as unknown as { storage?: { getDirectory?: () => Promise<FileSystemDirectoryHandle> } }).storage;
    if (stor?.getDirectory) {
      const root = await stor.getDirectory();
      const safe = key.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
      const fh = await root.getFileHandle(`sf_${safe}`);
      const file = await fh.getFile();
      if (file.size > 0) return await file.arrayBuffer();
    }
  } catch { /* fall through to IndexedDB */ }

  // 2. IndexedDB fallback
  if (typeof indexedDB !== 'undefined') {
    try {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(SF_IDB_NAME, 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains(SF_IDB_STORE)) {
            req.result.createObjectStore(SF_IDB_STORE);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const val = await new Promise<ArrayBuffer | null>((resolve) => {
        const tx = db.transaction(SF_IDB_STORE, 'readonly');
        const req = tx.objectStore(SF_IDB_STORE).get(key);
        req.onsuccess = () => {
          const r = req.result;
          if (r instanceof ArrayBuffer) resolve(r);
          else if (r instanceof Uint8Array) resolve(r.buffer.slice(r.byteOffset, r.byteOffset + r.byteLength) as ArrayBuffer);
          else resolve(null);
        };
        req.onerror = () => resolve(null);
      });
      db.close();
      if (val && val.byteLength > 0) return val;
    } catch { /* ignore */ }
  }
  return null;
}

async function writePersistentSf(key: string, data: Uint8Array): Promise<void> {
  try {
    const stor = (navigator as unknown as { storage?: { getDirectory?: () => Promise<FileSystemDirectoryHandle> } }).storage;
    if (stor?.getDirectory) {
      const root = await stor.getDirectory();
      const safe = key.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
      const fh = await root.getFileHandle(`sf_${safe}`, { create: true });
      const writable = await (fh as unknown as { createWritable?: () => Promise<{ write: (b: Uint8Array) => Promise<void>; close: () => Promise<void> }> }).createWritable?.();
      if (writable) {
        await writable.write(data);
        await writable.close();
        return;
      }
    }
  } catch { /* fallback to IDB */ }

  if (typeof indexedDB !== 'undefined') {
    try {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(SF_IDB_NAME, 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains(SF_IDB_STORE)) {
            req.result.createObjectStore(SF_IDB_STORE);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise<void>((resolve) => {
        const tx = db.transaction(SF_IDB_STORE, 'readwrite');
        tx.objectStore(SF_IDB_STORE).put(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength), key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
      db.close();
    } catch { /* ignore */ }
  }
}

export function isCellularConnection(): boolean {
  if (typeof navigator === 'undefined') return false;
  const conn = (navigator as unknown as { connection?: { type?: string; saveData?: boolean } }).connection;
  return Boolean(conn?.type === 'cellular' || conn?.saveData);
}

export interface ScheduledNote {
  startSec: number;
  endSec: number;
  col: number;
  midi: number;
  vel: number;
  voiceIdx: number;
  program: number;
  isPerc: boolean;
  lyric?: string;
  lyricRuby?: string;
}

interface TempoPoint {
  col: number;
  sec: number;
  bpm: number;
  accu: number;
}

interface ActiveVoiceNode {
  stop: (when?: number) => void;
}

function voiceColorChannel(voiceIdx: number, isPerc: boolean): number {
  if (isPerc) return 9; // GM MIDI drum channel (0-indexed 9 = ch 10)
  if (voiceIdx === -10) return 15; // dedicated non-drum channel for chord-track accompaniment
  let ch = ((voiceIdx % 15) + 15) % 15;
  if (ch >= 9) ch += 1;
  return ch;
}

function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

const COLS_PER_QUARTER = 4; // 1 grid column is always a 1/16 note
const TICK60_PER_COL = 15;  // 60 tick60 per quarter note = 15 tick60 per 1/16 column

/**
 * Inaudible (~-87 dB) TPDF keep-alive dither parameters.
 * Prevents Windows WASAPI, USB DACs, and Bluetooth A2DP stacks from suspending
 * the output stream during pure-zero silence and clipping the next note onset.
 */
export const KEEP_ALIVE_GAIN = 0.000045; // ≈ -86.9 dB (~1.5 LSB of 16-bit PCM, zero DC offset)
const KEEP_ALIVE_FADE_SEC = 0.01;
const KEEP_ALIVE_AUDITION_HOLD_MS = 6000;
const FRESH_WAKE_PREROLL_SEC = 0.035;

export interface NoteTickSpan {
  note: AstNote;
  startTick60: number;
  endTick60: number;
}

/**
 * Computes exact fractional tick60 `[startTick60, endTick60)` spans for a single voice,
 * matching `core/tymp2svp.c` Stage 2 (cumulative numerator differencing per `grpId` tuplet group,
 * chord notes sharing the preceding anchor onset/duration, and exact `durNum / durDen` fractions).
 */
export function computeVoiceNoteSpans(notes: readonly AstNote[]): NoteTickSpan[] {
  const ordered = notes.map((note, idx) => ({ note, idx }));
  ordered.sort((a, b) => {
    if (a.note.col !== b.note.col) return a.note.col - b.note.col;
    if (a.note.grpId !== b.note.grpId && a.note.grpId > 0 && b.note.grpId > 0) {
      return a.note.grpId - b.note.grpId;
    }
    if (a.note.grpId === b.note.grpId && a.note.grpId > 0 && a.note.grpOrd !== b.note.grpOrd) {
      return a.note.grpOrd - b.note.grpOrd;
    }
    return a.idx - b.idx;
  });

  const out: NoteTickSpan[] = [];
  let curGid = 0;
  let grpBase = 0;
  let grpAccNum = 0;
  let grpDen = 1;
  let grpPrevEnd = 0;
  let anchorStart = 0;
  let anchorEnd = TICK60_PER_COL;
  let hasAnchor = false;

  for (const { note: n } of ordered) {
    let startTick60: number;
    let endTick60: number;
    if (n.isChord && hasAnchor) {
      startTick60 = anchorStart;
      endTick60 = anchorEnd;
    } else {
      const hasFrac = n.durNum > 0 && n.durDen > 0;
      const dnum = hasFrac ? n.durNum : Math.max(1, n.dur) * TICK60_PER_COL;
      const dden = hasFrac ? n.durDen : 1;
      if (n.grpId > 0) {
        if (n.grpId !== curGid) {
          curGid = n.grpId;
          grpBase = n.col * TICK60_PER_COL;
          grpAccNum = 0;
          grpDen = dden;
          grpPrevEnd = grpBase;
        }
        if (dden === grpDen) {
          grpAccNum += dnum;
          const newEnd = grpBase + grpAccNum / grpDen;
          startTick60 = grpPrevEnd;
          endTick60 = newEnd;
          grpPrevEnd = newEnd;
        } else {
          grpBase = grpPrevEnd;
          grpDen = dden;
          grpAccNum = dnum;
          startTick60 = grpBase;
          endTick60 = grpBase + grpAccNum / grpDen;
          grpPrevEnd = endTick60;
        }
      } else {
        curGid = 0;
        startTick60 = n.col * TICK60_PER_COL;
        endTick60 = startTick60 + dnum / dden;
      }
      if (endTick60 <= startTick60) endTick60 = startTick60 + 1;
      anchorStart = startTick60;
      anchorEnd = endTick60;
      hasAnchor = true;
    }
    out.push({ note: n, startTick60, endTick60 });
  }
  return out;
}

/**
 * Resolves the active quarter-note BPM, display metronome unit (`♩` vs `♩.`),
 * and ramp/fermata state at a given column.
 */
export function getActiveTempoInfoAt(
  ast: AstResponse | null | undefined,
  workIdx = 0,
  col = 0
): ActiveTempoInfo {
  return getTempoInfoAtCol(ast, workIdx, col);
}

/**
 * Resolves the active canonical quarter-note BPM at a given column for a work.
 */
export function getActiveTempoAt(ast: AstResponse | null | undefined, workIdx = 0, col = 0): number {
  return getTempoInfoAtCol(ast, workIdx, col).quarterBpm;
}

/**
 * Builds a piecewise column -> seconds map respecting timeSegs, tempo directions,
 * linear BPM ramps (`|rit`/`|rall`/`|accel`/`|vi-`/`|vi+`/`|ve`/`|vr`/`|a tempo`),
 * and fermatas (`|。`/`|vt`) using exact analytical log-integrals.
 */
export function buildTimeline(ast: AstResponse, workIdx = 0): {
  points: TempoPoint[];
  colToSec: (col: number) => number;
  secToCol: (sec: number) => number;
  totalCols: number;
  totalSec: number;
} {
  const tl = buildTempoTimeline(ast, workIdx);
  const points: TempoPoint[] = tl.segments.map((seg) => ({
    col: seg.startCol,
    sec: seg.startSec,
    bpm: seg.startBpm,
    accu: COLS_PER_QUARTER,
  }));

  let maxCol = 0;
  for (const w of ast.works ?? []) {
    if (w.index === workIdx && w.maxCol > maxCol) maxCol = w.maxCol;
  }
  for (const v of ast.voices ?? []) {
    if (v.workIdx !== workIdx || v.isEmpty) continue;
    for (const sp of computeVoiceNoteSpans(v.notes ?? [])) {
      const endC = sp.endTick60 / TICK60_PER_COL;
      if (endC > maxCol) maxCol = Math.ceil(endC);
    }
  }
  if (maxCol < 16) maxCol = 16;

  return {
    points,
    colToSec: tl.colToSec,
    secToCol: tl.secToCol,
    totalCols: maxCol,
    totalSec: tl.colToSec(maxCol),
  };
}

function getDynamicVel(ast: AstResponse, voice: AstVoice, col: number): number {
  let lvl = 6; // mf default
  let bestCol = -1;
  const appliesToVoice = (d: { work: number; scope: number; partRow: number }) =>
    d.work === voice.workIdx &&
    (d.scope === 0 || (d.scope === 1 && !voice.isAccomp) || (d.scope === 2 && d.partRow === voice.line));

  for (const d of ast.directions ?? []) {
    if (d.kind !== 'dynamic' || d.col > col) continue;
    if (appliesToVoice(d) && d.level >= 1 && d.level <= 10 && d.col >= bestCol) {
      bestCol = d.col;
      lvl = d.level;
    }
  }
  let base = Math.round(28 + (lvl / 10) * 86);

  // Smooth linear velocity interpolation across crescendo / diminuendo wedges (`|si+`, `|si-`, `<`, `>`)
  let activeWedge: { col: number; dir: 1 | -1; endCol: number } | null = null;
  const dynDirs = (ast.directions ?? [])
    .filter((d) => (d.kind === 'wedge' || d.kind === 'dynamic') && appliesToVoice(d))
    .sort((a, b) => a.col - b.col);
  for (let i = 0; i < dynDirs.length; i++) {
    const d = dynDirs[i];
    if (d.col > col) break;
    if (d.kind === 'dynamic') {
      activeWedge = null;
    } else if (d.kind === 'wedge') {
      const tx = (d.text || '').toLowerCase();
      if (tx.includes('stop') || tx === 'sr' || tx === 'se') {
        activeWedge = null;
      } else {
        const isDim = tx.includes('dim') || tx.includes('decresc') || tx.includes('si-') || tx === '>';
        let endCol = d.col + 16;
        for (let j = i + 1; j < dynDirs.length; j++) {
          if (dynDirs[j].col > d.col) {
            endCol = dynDirs[j].col;
            break;
          }
        }
        activeWedge = { col: d.col, dir: isDim ? -1 : 1, endCol: Math.max(d.col + 4, endCol) };
      }
    }
  }
  if (activeWedge && col >= activeWedge.col && col <= activeWedge.endCol) {
    const frac = (col - activeWedge.col) / Math.max(1, activeWedge.endCol - activeWedge.col);
    base += Math.round(activeWedge.dir * 18 * frac);
  }
  return Math.max(20, Math.min(122, base));
}

const STEP_NAMES = ['C', 'D', 'E', 'F', 'G', 'A', 'B'] as const;
const STEP_SEMITONES: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const SHARP_ORDER = 'FCGDAEB';
const FLAT_ORDER = 'BEADGCF';

function getActiveKeyFifths(ast: AstResponse, workIdx: number, col: number): number {
  let fifths = 0;
  for (const seg of ast.timeSegs ?? []) {
    if (seg.work !== workIdx) continue;
    if (seg.startCol <= col) fifths = seg.fifths ?? 0;
  }
  return fifths;
}

function diatonicAlterForStep(fifths: number, step: string): number {
  if (fifths > 0) {
    for (let i = 0; i < fifths && i < 7; i++) {
      if (SHARP_ORDER[i] === step) return 1;
    }
  } else if (fifths < 0) {
    for (let i = 0; i < -fifths && i < 7; i++) {
      if (FLAT_ORDER[i] === step) return -1;
    }
  }
  return 0;
}

function computeDiatonicNeighborSemi(
  midi: number,
  step: string | undefined,
  fifths: number,
  dir: 1 | -1,
  trillAlter?: number
): number {
  const s = (step ?? '').toUpperCase();
  const curIdx = STEP_NAMES.indexOf(s as (typeof STEP_NAMES)[number]);
  if (curIdx < 0) {
    if (dir > 0 && trillAlter === 1) return 2;
    if (dir > 0 && trillAlter === -1) return 1;
    return 2;
  }
  const nxtIdx = (curIdx + dir + 7) % 7;
  const nxtStep = STEP_NAMES[nxtIdx];
  const curBase = STEP_SEMITONES[s];
  const nxtBase = STEP_SEMITONES[nxtStep];
  const rawDelta = dir > 0 ? (nxtBase - curBase + 12) % 12 : (curBase - nxtBase + 12) % 12;
  const curAlter = (((midi % 12) - curBase + 18) % 12) - 6;
  let nxtAlter = diatonicAlterForStep(fifths, nxtStep);
  if (dir > 0 && trillAlter !== undefined && trillAlter !== 0) {
    nxtAlter = trillAlter === 2 ? 0 : trillAlter; // 2 = explicit natural (`|tr~`)
  }
  const semi = dir > 0 ? rawDelta + nxtAlter - curAlter : rawDelta + curAlter - nxtAlter;
  return Math.max(1, Math.min(3, semi));
}

export function extractNotes(
  ast: AstResponse,
  colToSec: (col: number) => number,
  workIdx = 0,
  pronunciations?: readonly LyricPronunciation[]
): ScheduledNote[] {
  const out: ScheduledNote[] = [];
  const rubyByLineSlot = new Map<string, string>();
  if (pronunciations) {
    for (const p of pronunciations) {
      if (p.ruby && p.ruby.trim()) {
        rubyByLineSlot.set(`${p.voiceLine}:${p.slot}`, p.ruby.trim());
      }
    }
  }

  for (const v of ast.voices ?? []) {
    if (v.isEmpty || v.workIdx !== workIdx) continue;
    const isPerc = v.kind === 1 || v.kind === 2 || v.unpitched > 0 || v.clef === 'percussion';
    const prog = Math.max(0, Math.min(127, (v.program > 0 ? v.program - 1 : 0)));
    const spans = computeVoiceNoteSpans(v.notes ?? []);

    // Merge contiguous tied continuations (`tieStart` -> `tieStop`) using exact fractional tick60 ends
    interface MergedSpan {
      col: number;
      startTick60: number;
      endTick60: number;
      midi: number;
      tieStart: boolean;
      graceKind?: AstNote['graceKind'];
      graces?: AstNote['graces'];
      ornaments?: string[];
      trillAlter?: number;
      step?: string;
      lyric?: string;
      lyricRuby?: string;
    }
    const merged: MergedSpan[] = [];
    for (const sp of spans) {
      const n = sp.note;
      if (n.isRest) continue;
      const midi = isPerc ? (n.midi >= 27 && n.midi <= 87 ? n.midi : 38) : n.midi;
      if (!isPerc && (midi < 12 || midi > 115)) continue;

      let combined = false;
      if (n.tieStop) {
        for (let k = merged.length - 1; k >= 0; k--) {
          const prev = merged[k];
          if (prev.midi === midi && prev.tieStart && Math.abs(sp.startTick60 - prev.endTick60) <= 0.25) {
            prev.endTick60 = sp.endTick60;
            prev.tieStart = n.tieStart;
            if (n.graceKind === 'after' && n.graces?.length) {
              prev.graceKind = n.graceKind;
              prev.graces = n.graces;
            }
            combined = true;
            break;
          }
        }
      }
      if (!combined) {
        const resolvedRuby =
          (n.lyricRuby && n.lyricRuby.trim()) ||
          (n.lyricSlot >= 0 ? rubyByLineSlot.get(`${v.line}:${n.lyricSlot}`) : undefined) ||
          undefined;
        merged.push({
          col: n.col,
          startTick60: sp.startTick60,
          endTick60: sp.endTick60,
          midi,
          tieStart: n.tieStart,
          graceKind: n.graceKind,
          graces: n.graces,
          ornaments: n.ornaments,
          trillAlter: n.trillAlter,
          step: n.step,
          lyric: n.lyric ?? undefined,
          lyricRuby: resolvedRuby,
        });
      }
    }

    // Group simultaneous chord notes by startTick60 for arpeggio stagger (`|arp` / `|arpv`)
    const arpGroups = new Map<number, MergedSpan[]>();
    for (const ms of merged) {
      const tk = Math.round(ms.startTick60);
      const arr = arpGroups.get(tk);
      if (arr) arr.push(ms);
      else arpGroups.set(tk, [ms]);
    }
    const arpOffsetMap = new Map<MergedSpan, number>();
    for (const grp of arpGroups.values()) {
      if (grp.length <= 1) continue;
      const hasUp = grp.some((x) => x.ornaments?.includes('arpeggio') || x.ornaments?.includes('arpeggio-up'));
      const hasDown = grp.some((x) => x.ornaments?.includes('arpeggio-down'));
      if (hasUp || hasDown) {
        const sorted = [...grp].sort((a, b) => (hasDown ? b.midi - a.midi : a.midi - b.midi));
        sorted.forEach((item, idx) => arpOffsetMap.set(item, idx * 0.032));
      }
    }

    const pushNote = (s: number, e: number, col: number, midi: number, vel: number, lyric?: string, lyricRuby?: string) => {
      const clampedMidi = Math.max(12, Math.min(115, Math.round(midi)));
      out.push({
        startSec: Math.max(0, s),
        endSec: Math.max(Math.max(0, s) + 0.02, e),
        col,
        midi: isPerc ? midi : clampedMidi,
        vel: Math.max(16, Math.min(125, Math.round(vel))),
        voiceIdx: v.index,
        program: prog,
        isPerc,
        lyric,
        lyricRuby,
      });
    };

    for (let mi = 0; mi < merged.length; mi++) {
      const ms = merged[mi];
      const startCol = ms.startTick60 / TICK60_PER_COL;
      const endCol = ms.endTick60 / TICK60_PER_COL;
      let startSec = colToSec(startCol) + (arpOffsetMap.get(ms) ?? 0);
      let endSec = Math.max(startSec + 0.025, colToSec(endCol));
      let vel = getDynamicVel(ast, v, ms.col);
      const orns = ms.ornaments ?? [];

      // Articulation velocity & gate adjustments
      if (orns.includes('accent')) vel += 16;
      if (orns.includes('marcato')) vel += 24;
      if (orns.includes('staccato')) {
        endSec = startSec + Math.max(0.035, (endSec - startSec) * 0.48);
      } else if (orns.includes('tenuto')) {
        endSec = startSec + Math.max(0.04, (endSec - startSec) * 0.98);
      }

      // 1. Grace notes (acciaccatura / appoggiatura / after-grace)
      const graces = ms.graces ?? [];
      if (!isPerc && graces.length > 0) {
        const mainDur = Math.max(0.04, endSec - startSec);
        if (ms.graceKind === 'appoggiatura') {
          const totalG = Math.min(mainDur * 0.5, 0.35 * graces.length);
          const each = totalG / graces.length;
          for (let gi = 0; gi < graces.length; gi++) {
            const gStart = startSec + gi * each;
            pushNote(gStart, gStart + each * 0.96, ms.col, graces[gi].midi, vel * 0.92);
          }
          startSec += totalG;
          endSec = Math.max(startSec + 0.03, endSec);
        } else if (ms.graceKind === 'after') {
          const totalG = Math.min(mainDur * 0.32, 0.075 * graces.length);
          const each = totalG / graces.length;
          const gBase = Math.max(startSec + 0.03, endSec - totalG);
          endSec = gBase;
          for (let gi = 0; gi < graces.length; gi++) {
            const gStart = gBase + gi * each;
            pushNote(gStart, gStart + each * 0.94, ms.col, graces[gi].midi, vel * 0.85);
          }
        } else {
          // Acciaccatura (slashed crisp short grace right before/at onset)
          const each = Math.min(0.055, (mainDur * 0.25) / graces.length);
          const totalG = each * graces.length;
          const gBase = startSec >= totalG ? startSec - totalG : startSec;
          if (startSec < totalG) startSec += totalG;
          for (let gi = 0; gi < graces.length; gi++) {
            const gStart = gBase + gi * each;
            pushNote(gStart, gStart + each * 0.95, ms.col, graces[gi].midi, vel * 0.86);
          }
        }
      }

      const dur = Math.max(0.025, endSec - startSec);
      const fifths = getActiveKeyFifths(ast, workIdx, ms.col);
      const upperSemi = computeDiatonicNeighborSemi(ms.midi, ms.step, fifths, 1, ms.trillAlter);
      const lowerSemi = computeDiatonicNeighborSemi(ms.midi, ms.step, fifths, -1);

      // 2. Melodic ornaments (trill / mordent / turn / glissando) — always preserve lyric & ruby on first sub-note!
      if (!isPerc && orns.includes('trill') && dur >= 0.14) {
        const stepSec = Math.max(0.055, Math.min(0.085, dur / 4));
        let t = startSec;
        let toggle = 0;
        while (t < endSec - 0.02) {
          const nxt = Math.min(endSec, t + stepSec);
          pushNote(
            t,
            nxt - 0.005,
            ms.col,
            toggle % 2 === 0 ? ms.midi : ms.midi + upperSemi,
            vel * (toggle === 0 ? 1 : 0.9),
            toggle === 0 ? ms.lyric : undefined,
            toggle === 0 ? ms.lyricRuby : undefined
          );
          t = nxt;
          toggle++;
        }
      } else if (!isPerc && (orns.includes('mordent') || orns.includes('inverted-mordent')) && dur >= 0.12) {
        const snap = Math.min(0.06, dur * 0.2);
        const neighbor = orns.includes('inverted-mordent') ? ms.midi - lowerSemi : ms.midi + upperSemi;
        pushNote(startSec, startSec + snap, ms.col, ms.midi, vel, ms.lyric, ms.lyricRuby);
        pushNote(startSec + snap, startSec + snap * 2, ms.col, neighbor, vel * 0.9);
        pushNote(startSec + snap * 2, endSec, ms.col, ms.midi, vel * 0.95);
      } else if (!isPerc && (orns.includes('turn') || orns.includes('inverted-turn')) && dur >= 0.16) {
        const inv = orns.includes('inverted-turn');
        const seq = inv
          ? [ms.midi - lowerSemi, ms.midi, ms.midi + upperSemi, ms.midi]
          : [ms.midi + upperSemi, ms.midi, ms.midi - lowerSemi, ms.midi];
        const segDur = Math.min(0.085, dur / 4);
        for (let k = 0; k < 4; k++) {
          const s0 = startSec + k * segDur;
          const e0 = k === 3 ? endSec : s0 + segDur * 0.95;
          pushNote(
            s0,
            e0,
            ms.col,
            seq[k],
            vel * (k === 0 ? 0.95 : 0.9),
            k === 0 ? ms.lyric : undefined,
            k === 0 ? ms.lyricRuby : undefined
          );
        }
      } else if (!isPerc && orns.includes('glissando') && dur >= 0.16) {
        let nextTarget: MergedSpan | null = null;
        for (let j = mi + 1; j < merged.length; j++) {
          if (merged[j].startTick60 > ms.startTick60 + 0.25) {
            nextTarget = merged[j];
            break;
          }
        }
        const diff = nextTarget ? nextTarget.midi - ms.midi : 0;
        if (nextTarget && Math.abs(diff) >= 2) {
          const dir = diff > 0 ? 1 : -1;
          const totalSemi = Math.abs(diff);
          const steps = Math.min(12, Math.max(2, totalSemi - 1));
          const holdEnd = startSec + dur * 0.45;
          pushNote(startSec, holdEnd, ms.col, ms.midi, vel, ms.lyric, ms.lyricRuby);
          const glideDur = Math.max(0.06, endSec - holdEnd);
          const stepDur = glideDur / steps;
          for (let k = 1; k <= steps; k++) {
            const pMidi = ms.midi + Math.round((dir * totalSemi * k) / (steps + 1));
            const s0 = holdEnd + (k - 1) * stepDur;
            const e0 = k === steps ? endSec : s0 + stepDur * 0.96;
            pushNote(s0, e0, ms.col, pMidi, vel * 0.86);
          }
        } else {
          pushNote(startSec, endSec, ms.col, ms.midi, vel, ms.lyric, ms.lyricRuby);
        }
      } else {
        pushNote(startSec, endSec, ms.col, ms.midi, vel, ms.lyric, ms.lyricRuby);
      }
    }
  }
  out.sort((a, b) => a.startSec - b.startSec || a.voiceIdx - b.voiceIdx || a.midi - b.midi);
  return out;
}

class TympAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private sfSynth: {
    noteOn: (ch: number, midi: number, vel: number) => void;
    noteOff: (ch: number, midi: number) => void;
    programChange: (ch: number, prog: number) => void;
    controllerChange: (ch: number, cc: number, val: number) => void;
    stopAll: (force?: boolean) => void;
  } | null = null;

  private backend: SynthBackend = 'webaudio';
  private sfTier: SoundFontTier = 'synth';
  private sfProgress = 0;
  private sfError = '';
  private sfLoadingPromise: Promise<void> | null = null;
  private unlocked = false;
  private mediaHandlersBound = false;
  private mediaControls: { onToggle?: () => void; onStop?: () => void; onSeekDelta?: (dCol: number) => void } = {};
  private statusListeners = new Set<() => void>();

  // Playback transport state
  private playing = false;
  private rafId: number | null = null;
  private schedTimer: number | null = null;
  private notes: ScheduledNote[] = [];
  private nextIdx = 0;
  private scoreStartSec = 0;
  private ctxStartTime = 0;
  private tempoScale = 1.0;
  private loopEnabled = false;
  private loopStartCol = 0;
  private loopEndCol = 32;
  private metronome = false;
  private lastMetroCol = -1;
  private timeline: ReturnType<typeof buildTimeline> | null = null;
  private activeAst: AstResponse | null = null;
  private activeWorkIdx = 0;
  private mixer: Record<string, MixerChannel> = {};
  private vocalEngines: Record<string, 'instrument' | 'diffsinger' | 'formant'> = {};
  private vocalSingers: Record<string, string> = {};
  private vocalLangs: Record<string, SvsLanguage> = {};
  private vocalExpression: SvsExpressionParams = {};
  private reverbPreset: ReverbPreset = 'off';
  private chordAccompMode: ChordAccompMode = 'off';
  private countIn = false;
  private reverbNode: ConvolverNode | null = null;
  private reverbWetGain: GainNode | null = null;
  private cachedSf3Bytes: ArrayBuffer | null = null;
  private lyricPronunciations: LyricPronunciation[] = [];
  private svsFetcher: ((req: {
    voicebankId: string;
    lang?: string;
    notes: SvsPhraseNote[];
    expression?: SvsExpressionParams;
  }) => Promise<{ wav: ArrayBuffer }>) | null = null;
  private svsBufferCache = new Map<string, AudioBuffer>();
  private svsInflight = new Set<string>();
  private svsScheduledRanges = new Map<number, Array<{ startSec: number; endSec: number }>>();
  private svsVocalNodes = new Set<ActiveVoiceNode>();
  private playbackGen = 0;
  private onTickCb: ((col: number, sec: number, playing: boolean) => void) | null = null;
  private activeWebNodes = new Set<ActiveVoiceNode>();
  private pendingOffTimers: number[] = [];
  private noiseBuf: AudioBuffer | null = null;
  private lastProgramByCh = new Map<number, number>();

  // Inaudible keep-alive dither node (routed straight to destination, bypassing masterGain/compressor)
  private keepAliveEnabled = true;
  private keepAliveBuf: AudioBuffer | null = null;
  private keepAliveSrc: AudioBufferSourceNode | null = null;
  private keepAliveGain: GainNode | null = null;
  private keepAliveIdleTimer: number | null = null;
  private keepAliveActive = false;

  public getStatus(): { backend: SynthBackend; tier: SoundFontTier; progress: number; error: string } {
    return { backend: this.backend, tier: this.sfTier, progress: this.sfProgress, error: this.sfError };
  }

  /** Synchronously unlocks iOS WebKit / Android Chromium AudioContext on first user gesture. */
  public unlockFromGesture(): void {
    if (this.unlocked && this.ctx && this.ctx.state === 'running') return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    try {
      if (ctx.state === 'suspended') {
        void ctx.resume();
      }
      const silent = ctx.createBuffer(1, 1, Math.max(8000, ctx.sampleRate || 44100));
      const src = ctx.createBufferSource();
      src.buffer = silent;
      src.connect(ctx.destination);
      src.start(0);
      this.unlocked = true;
    } catch {
      // ignore if still awaiting gesture
    }
  }

  public bindMediaSessionControls(ctrls: {
    onToggle?: () => void;
    onStop?: () => void;
    onSeekDelta?: (dCol: number) => void;
  }): void {
    this.mediaControls = ctrls;
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || this.mediaHandlersBound) return;
    this.mediaHandlersBound = true;
    const ms = navigator.mediaSession;
    const safe = (action: MediaSessionAction, fn: () => void) => {
      try { ms.setActionHandler(action, fn); } catch { /* unsupported action */ }
    };
    safe('play', () => { if (!this.playing) this.mediaControls.onToggle?.(); });
    safe('pause', () => { if (this.playing) this.mediaControls.onToggle?.(); });
    safe('stop', () => { this.mediaControls.onStop?.(); });
    safe('seekbackward', () => { this.mediaControls.onSeekDelta?.(-16); });
    safe('seekforward', () => { this.mediaControls.onSeekDelta?.(16); });
  }

  private updateMediaSession(state: 'playing' | 'paused' | 'none', title?: string): void {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = state;
      if (title && typeof MediaMetadata !== 'undefined') {
        navigator.mediaSession.metadata = new MediaMetadata({
          title,
          artist: 'Tymp Studio',
          album: this.sfTier === 'full' ? 'MS Basic SF3' : this.sfTier === 'lite' ? 'Lite GM SF3' : 'WebAudio Synth',
        });
      }
    } catch { /* ignore */ }
  }

  /** Switch back to zero-memory built-in WebAudio synth (useful on low-RAM mobile devices). */
  public switchToWebAudio(): void {
    this.silenceAllVoices();
    this.sfSynth = null;
    this.backend = 'webaudio';
    this.sfTier = 'synth';
    this.sfProgress = 0;
    this.sfError = '';
    this.lastProgramByCh.clear();
    this.emitStatus();
  }

  public onStatus(cb: () => void): () => void {
    this.statusListeners.add(cb);
    return () => this.statusListeners.delete(cb);
  }

  private emitStatus() {
    this.statusListeners.forEach((cb) => cb());
  }

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    if (!this.ctx) {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AC) return null;
      this.ctx = new AC({ latencyHint: 'interactive' });
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = 0.72;
      const comp = this.ctx.createDynamicsCompressor();
      comp.threshold.value = -10;
      comp.ratio.value = 4;
      this.masterGain.connect(comp);
      comp.connect(this.ctx.destination);
      try {
        this.reverbNode = this.ctx.createConvolver();
        this.reverbWetGain = this.ctx.createGain();
        this.reverbWetGain.gain.value = 0;
        this.masterGain.connect(this.reverbNode);
        this.reverbNode.connect(this.reverbWetGain);
        this.reverbWetGain.connect(comp);
        this.rebuildReverbImpulse(this.ctx);
      } catch {
        this.reverbNode = null;
        this.reverbWetGain = null;
      }
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  private rebuildReverbImpulse(ctx: AudioContext): void {
    if (!this.reverbNode || !this.reverbWetGain) return;
    if (this.reverbPreset === 'off') {
      this.reverbWetGain.gain.setTargetAtTime(0, ctx.currentTime, 0.03);
      return;
    }
    const dur = this.reverbPreset === 'hall' ? 2.0 : 0.85;
    const decay = this.reverbPreset === 'hall' ? 2.4 : 3.8;
    const wet = this.reverbPreset === 'hall' ? 0.28 : 0.14;
    const sr = ctx.sampleRate;
    const len = Math.max(128, Math.floor(sr * dur));
    const ir = ctx.createBuffer(2, len, sr);
    let seed = 0x51a7c3d1;
    for (let ch = 0; ch < 2; ch++) {
      const data = ir.getChannelData(ch);
      for (let i = 0; i < len; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const white = ((seed & 0xffff) / 32768) - 1;
        data[i] = white * Math.pow(1 - i / len, decay);
      }
    }
    this.reverbNode.buffer = ir;
    this.reverbWetGain.gain.setTargetAtTime(wet, ctx.currentTime, 0.04);
  }

  public getCachedSf3Bytes(): ArrayBuffer | null {
    return this.cachedSf3Bytes;
  }

  public setMixExtras(opts: {
    reverbPreset?: ReverbPreset;
    chordAccompMode?: ChordAccompMode;
    countIn?: boolean;
  }): void {
    if (opts.reverbPreset !== undefined && opts.reverbPreset !== this.reverbPreset) {
      this.reverbPreset = opts.reverbPreset;
      if (this.ctx) this.rebuildReverbImpulse(this.ctx);
    }
    if (opts.chordAccompMode !== undefined) {
      this.chordAccompMode = opts.chordAccompMode;
    }
    if (opts.countIn !== undefined) {
      this.countIn = opts.countIn;
    }
  }

  /** Lazily fetches SF3/SF2 (persisted via OPFS / IndexedDB / CacheStorage) and initializes spessasynth_lib v4 WorkletSynthesizer. */
  public async loadSoundFont(
    url = '/api/v1/audio/soundfont',
    headers?: Record<string, string>,
    tier: 'lite' | 'full' = 'full'
  ): Promise<void> {
    if (this.sfSynth && this.sfTier === tier) return;
    if (this.sfLoadingPromise) return this.sfLoadingPromise;
    this.sfLoadingPromise = this._doLoadSoundFont(url, headers, tier).finally(() => {
      this.sfLoadingPromise = null;
    });
    return this.sfLoadingPromise;
  }

  private async _doLoadSoundFont(url: string, headers: Record<string, string> | undefined, tier: 'lite' | 'full'): Promise<void> {
    const ctx = this.ensureContext();
    if (!ctx || !ctx.audioWorklet) {
      this.sfError = '当前环境不支持 AudioWorklet（HTTP 明文或旧内核），已平滑回退内置 WebAudio 合成器';
      this.emitStatus();
      return;
    }
    this.backend = 'loading-sf3';
    this.sfProgress = 5;
    this.sfError = '';
    this.emitStatus();

    try {
      const cacheKey = `${tier}:${url}`;
      let buf: ArrayBuffer | null = await readPersistentSf(cacheKey);
      if (buf) {
        this.sfProgress = 68;
        this.emitStatus();
      }
      const cacheName = 'tymp-studio-sf-v1';
      if (!buf && 'caches' in window) {
        try {
          const cache = await caches.open(cacheName);
          const cached = await cache.match(url);
          if (cached && cached.ok) {
            this.sfProgress = 65;
            this.emitStatus();
            buf = await cached.arrayBuffer();
            void writePersistentSf(cacheKey, new Uint8Array(buf.slice(0)));
          }
        } catch {
          // CacheStorage unavailable (e.g. opaque desktop webview origin)
        }
      }

      if (!buf) {
        const res = await fetch(url, { credentials: 'include', headers });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const total = parseInt(res.headers.get('content-length') || '0', 10);
        if (res.body && total > 0) {
          const reader = res.body.getReader();
          const chunks: Uint8Array[] = [];
          let received = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              chunks.push(value);
              received += value.byteLength;
              this.sfProgress = Math.min(82, Math.round((received / total) * 80));
              this.emitStatus();
            }
          }
          const merged = new Uint8Array(received);
          let off = 0;
          for (const c of chunks) {
            merged.set(c, off);
            off += c.byteLength;
          }
          buf = merged.buffer;
          void writePersistentSf(cacheKey, merged);
          if ('caches' in window) {
            try {
              const cache = await caches.open(cacheName);
              await cache.put(url, new Response(merged, { headers: { 'Content-Type': 'application/octet-stream' } }));
            } catch { /* ignore */ }
          }
        } else {
          buf = await res.arrayBuffer();
          void writePersistentSf(cacheKey, new Uint8Array(buf.slice(0)));
        }
      }

      this.sfProgress = 88;
      this.emitStatus();
      await ctx.audioWorklet.addModule('/spessasynth_processor.min.js');
      const mod = await import('spessasynth_lib');
      const synth = new mod.WorkletSynthesizer(ctx);
      synth.connect(this.masterGain ?? ctx.destination);
      await synth.isReady;
      this.cachedSf3Bytes = buf.slice(0);
      await synth.soundBankManager.addSoundBank(buf, tier === 'lite' ? 'tymp-lite' : 'ms-basic');
      this.sfSynth = synth as unknown as TympAudioEngine['sfSynth'];
      this.backend = 'spessasynth';
      this.sfTier = tier;
      this.sfProgress = 100;
      this.emitStatus();
    } catch (e) {
      this.backend = 'webaudio';
      this.sfTier = 'synth';
      this.sfProgress = 0;
      this.sfError = e instanceof Error ? e.message : String(e);
      this.emitStatus();
    }
  }

  public setMixer(mixer: Record<string, MixerChannel>) {
    this.mixer = mixer;
  }

  public setOptions(opts: {
    tempoScale?: number;
    loopEnabled?: boolean;
    loopRange?: [number, number];
    metronome?: boolean;
    keepAliveDither?: boolean;
  }) {
    let needReprimeSvs = false;
    if (opts.tempoScale !== undefined && opts.tempoScale !== this.tempoScale) {
      if (this.playing && this.ctx) {
        const curScoreSec = this.getCurrentScoreSec();
        this.scoreStartSec = curScoreSec;
        this.ctxStartTime = this.ctx.currentTime;
        needReprimeSvs = true;
      }
      this.tempoScale = Math.max(0.4, Math.min(2.0, opts.tempoScale));
    }
    if (opts.loopEnabled !== undefined && opts.loopEnabled !== this.loopEnabled) {
      this.loopEnabled = opts.loopEnabled;
      if (this.playing && this.svsVocalNodes.size > 0) needReprimeSvs = true;
    }
    if (opts.loopRange) {
      const nextStart = Math.min(opts.loopRange[0], opts.loopRange[1]);
      const nextEnd = Math.max(opts.loopRange[0] + 4, opts.loopRange[1]);
      if (nextStart !== this.loopStartCol || nextEnd !== this.loopEndCol) {
        this.loopStartCol = nextStart;
        this.loopEndCol = nextEnd;
        if (this.playing && this.loopEnabled && this.svsVocalNodes.size > 0) needReprimeSvs = true;
      }
    }
    if (needReprimeSvs && this.playing && this.ctx) {
      this.playbackGen++;
      this.primeDiffSingerPhrases(this.ctx);
    }
    if (opts.metronome !== undefined) this.metronome = opts.metronome;
    if (opts.keepAliveDither !== undefined) {
      this.keepAliveEnabled = opts.keepAliveDither;
      if (!opts.keepAliveDither) {
        this.stopKeepAlive();
      } else if (this.playing && this.ctx) {
        this.startKeepAlive(this.ctx);
      }
    }
  }

  public isKeepAliveActive(): boolean {
    return this.keepAliveActive;
  }

  private getKeepAliveBuffer(ctx: AudioContext): AudioBuffer {
    if (this.keepAliveBuf) return this.keepAliveBuf;
    const sr = Math.max(8000, ctx.sampleRate || 44100);
    const len = Math.max(4096, Math.floor(sr * 2));
    const buf = ctx.createBuffer(1, len, sr);
    const data = buf.getChannelData(0);
    // Zero-mean TPDF (triangular dither) noise in [-0.5, 0.5]
    for (let i = 0; i < len; i++) {
      data[i] = (Math.random() - Math.random()) * 0.5;
    }
    this.keepAliveBuf = buf;
    return buf;
  }

  /**
   * Starts or refreshes the inaudible keep-alive stream directly into `ctx.destination`.
   * Returns `true` when waking from a cold/idle state so callers can add a tiny onset pre-roll.
   */
  private startKeepAlive(ctx: AudioContext, holdMs?: number): boolean {
    if (this.keepAliveIdleTimer !== null) {
      clearTimeout(this.keepAliveIdleTimer);
      this.keepAliveIdleTimer = null;
    }
    if (!this.keepAliveEnabled) {
      this.stopKeepAlive();
      return false;
    }
    if (this.keepAliveActive && this.keepAliveSrc && this.keepAliveGain) {
      if (holdMs && !this.playing) {
        this.keepAliveIdleTimer = window.setTimeout(() => {
          this.keepAliveIdleTimer = null;
          if (!this.playing) this.stopKeepAlive();
        }, holdMs);
      }
      return false;
    }
    try {
      const src = ctx.createBufferSource();
      src.buffer = this.getKeepAliveBuffer(ctx);
      src.loop = true;
      const g = ctx.createGain();
      const now = ctx.currentTime;
      g.gain.setValueAtTime(0, now);
      g.gain.linearRampToValueAtTime(KEEP_ALIVE_GAIN, now + KEEP_ALIVE_FADE_SEC);
      // Route directly to ctx.destination so it bypasses masterGain and DynamicsCompressor.
      src.connect(g);
      g.connect(ctx.destination);
      src.start(now);
      this.keepAliveSrc = src;
      this.keepAliveGain = g;
      this.keepAliveActive = true;
      if (holdMs && !this.playing) {
        this.keepAliveIdleTimer = window.setTimeout(() => {
          this.keepAliveIdleTimer = null;
          if (!this.playing) this.stopKeepAlive();
        }, holdMs);
      }
      return true;
    } catch {
      return false;
    }
  }

  private stopKeepAlive(immediate = false): void {
    if (this.keepAliveIdleTimer !== null) {
      clearTimeout(this.keepAliveIdleTimer);
      this.keepAliveIdleTimer = null;
    }
    const src = this.keepAliveSrc;
    const g = this.keepAliveGain;
    this.keepAliveSrc = null;
    this.keepAliveGain = null;
    this.keepAliveActive = false;
    if (!src && !g) return;
    const ctx = this.ctx;
    if (ctx && g && src && !immediate) {
      try {
        const now = ctx.currentTime;
        g.gain.cancelScheduledValues(now);
        g.gain.setValueAtTime(Math.min(KEEP_ALIVE_GAIN, Math.max(0, g.gain.value || KEEP_ALIVE_GAIN)), now);
        g.gain.linearRampToValueAtTime(0, now + KEEP_ALIVE_FADE_SEC);
        src.onended = () => {
          try { src.disconnect(); } catch { /* ignore */ }
          try { g.disconnect(); } catch { /* ignore */ }
        };
        src.stop(now + KEEP_ALIVE_FADE_SEC + 0.005);
        return;
      } catch {
        // fall through to hard stop
      }
    }
    try { src?.stop(); } catch { /* ignore */ }
    try { src?.disconnect(); } catch { /* ignore */ }
    try { g?.disconnect(); } catch { /* ignore */ }
  }

  private getVoiceMix(voiceIdx: number): { gain: number; pan: number; audible: boolean } {
    if (voiceIdx === -10) {
      return { gain: 0.55, pan: 0, audible: true };
    }
    const entries = Object.values(this.mixer);
    const anySolo = entries.some((c) => c.solo);
    const ch = this.mixer[String(voiceIdx)];
    if (!ch) {
      return { gain: anySolo ? 0 : 0.85, pan: 0, audible: !anySolo };
    }
    const audible = anySolo ? ch.solo && !ch.mute : !ch.mute;
    return { gain: audible ? ch.volume : 0, pan: ch.pan, audible };
  }

  /** Instant single-note audition (used for typing, AUX-INS octave shifts, click feedback). */
  public auditionNote(midi: number, program = 0, durationSec = 0.34, vel = 86, isPerc = false) {
    const ctx = this.ensureContext();
    if (!ctx) return;
    const wasCold = this.startKeepAlive(ctx, KEEP_ALIVE_AUDITION_HOLD_MS);
    if (this.sfSynth) {
      const ch = isPerc ? 9 : 14;
      if (!isPerc && this.lastProgramByCh.get(ch) !== program) {
        this.sfSynth.programChange(ch, program);
        this.lastProgramByCh.set(ch, program);
      }
      this.sfSynth.controllerChange(ch, 7, 108);
      this.sfSynth.noteOn(ch, midi, vel);
      const t = window.setTimeout(() => {
        try { this.sfSynth?.noteOff(ch, midi); } catch { /* ignore */ }
      }, Math.round(durationSec * 1000));
      this.pendingOffTimers.push(t);
      return;
    }
    this.triggerWebNote(ctx, ctx.currentTime + (wasCold ? 0.015 : 0), durationSec, midi, vel / 127, program, 0, isPerc);
  }

  /** Instant chord audition (used in autocomplete Alt+P & chord browser). */
  public auditionChord(midis: number[], program = 0) {
    midis.forEach((m, i) => {
      window.setTimeout(() => this.auditionNote(m, program, 0.72, 74), i * 18);
    });
  }

  private triggerClick(accent: boolean, when: number) {
    const ctx = this.ctx;
    if (!ctx || !this.masterGain) return;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(accent ? 1320 : 880, when);
    g.gain.setValueAtTime(accent ? 0.22 : 0.12, when);
    g.gain.exponentialRampToValueAtTime(0.0008, when + 0.045);
    osc.connect(g);
    g.connect(this.masterGain);
    osc.start(when);
    osc.stop(when + 0.05);
  }

  private getNoiseBuffer(ctx: AudioContext): AudioBuffer {
    if (this.noiseBuf) return this.noiseBuf;
    const len = Math.floor(ctx.sampleRate * 0.25);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    this.noiseBuf = buf;
    return buf;
  }

  private triggerWebNote(
    ctx: AudioContext,
    startAt: number,
    durSec: number,
    midi: number,
    amp: number,
    program: number,
    pan: number,
    isPerc: boolean
  ) {
    if (!this.masterGain || amp <= 0.002) return;
    const safeStart = Math.max(ctx.currentTime, startAt);
    const panner = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    if (panner) {
      panner.pan.setValueAtTime(Math.max(-1, Math.min(1, pan)), safeStart);
      panner.connect(this.masterGain);
    }
    const dest = panner ?? this.masterGain;

    if (isPerc) {
      if (midi === 35 || midi === 36) {
        // Kick drum
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(140, safeStart);
        osc.frequency.exponentialRampToValueAtTime(42, safeStart + 0.14);
        g.gain.setValueAtTime(amp * 0.65, safeStart);
        g.gain.exponentialRampToValueAtTime(0.001, safeStart + 0.22);
        osc.connect(g); g.connect(dest);
        osc.start(safeStart); osc.stop(safeStart + 0.23);
        return;
      }
      // Snare / Hi-hat noise burst
      const src = ctx.createBufferSource();
      src.buffer = this.getNoiseBuffer(ctx);
      const flt = ctx.createBiquadFilter();
      flt.type = midi >= 42 && midi <= 46 ? 'highpass' : 'bandpass';
      flt.frequency.setValueAtTime(midi >= 42 && midi <= 46 ? 6200 : 1800, safeStart);
      const g = ctx.createGain();
      const d = midi === 46 || midi === 49 ? 0.24 : 0.09;
      g.gain.setValueAtTime(amp * 0.34, safeStart);
      g.gain.exponentialRampToValueAtTime(0.001, safeStart + d);
      src.connect(flt); flt.connect(g); g.connect(dest);
      src.start(safeStart); src.stop(safeStart + d + 0.01);
      return;
    }

    // GM-aware lightweight timbre approximation
    const freq = midiToFreq(midi);
    const isStrings = program >= 40 && program <= 55;
    const isBrass = program >= 56 && program <= 63;
    const isWind = program >= 64 && program <= 79;
    const isGuitar = program >= 24 && program <= 39;
    const isOrgan = program >= 16 && program <= 23;

    const osc = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const flt = ctx.createBiquadFilter();
    const env = ctx.createGain();

    osc.frequency.setValueAtTime(freq, safeStart);
    osc2.frequency.setValueAtTime(freq * (isStrings || isBrass ? 1.003 : 2), safeStart);

    if (isStrings) {
      osc.type = 'sawtooth'; osc2.type = 'triangle';
      flt.frequency.setValueAtTime(Math.min(4200, freq * 4.5), safeStart);
    } else if (isBrass) {
      osc.type = 'sawtooth'; osc2.type = 'sawtooth';
      flt.frequency.setValueAtTime(Math.min(3600, freq * 5), safeStart);
    } else if (isWind) {
      osc.type = 'triangle'; osc2.type = 'sine';
      flt.frequency.setValueAtTime(Math.min(3800, freq * 3.5), safeStart);
    } else if (isGuitar) {
      osc.type = 'triangle'; osc2.type = 'sawtooth';
      flt.frequency.setValueAtTime(Math.min(5000, freq * 6), safeStart);
      flt.frequency.exponentialRampToValueAtTime(Math.max(400, freq * 1.6), safeStart + Math.min(durSec, 0.5));
    } else if (isOrgan) {
      osc.type = 'sine'; osc2.type = 'triangle';
      flt.frequency.setValueAtTime(4800, safeStart);
    } else {
      // Piano / vocal lead: warm bright pluck-sustain
      osc.type = 'triangle'; osc2.type = 'sine';
      flt.frequency.setValueAtTime(Math.min(6200, freq * 7), safeStart);
      flt.frequency.exponentialRampToValueAtTime(Math.max(520, freq * 2.2), safeStart + Math.min(durSec, 0.7));
    }
    flt.type = 'lowpass';

    const g2 = ctx.createGain();
    g2.gain.value = isStrings || isBrass ? 0.45 : isGuitar ? 0.22 : 0.18;

    const peak = amp * 0.28;
    const attack = isStrings ? 0.055 : isWind ? 0.032 : isBrass ? 0.025 : 0.008;
    const release = isStrings ? 0.16 : isGuitar ? 0.12 : 0.09;
    const endAt = safeStart + Math.max(0.05, durSec);

    env.gain.setValueAtTime(0.0001, safeStart);
    env.gain.linearRampToValueAtTime(peak, safeStart + attack);
    if (isGuitar || (!isStrings && !isWind && !isOrgan && !isBrass)) {
      env.gain.exponentialRampToValueAtTime(Math.max(0.0008, peak * 0.42), Math.min(endAt, safeStart + 0.35));
    } else {
      env.gain.setValueAtTime(peak * 0.85, Math.max(safeStart + attack, endAt - 0.02));
    }
    env.gain.setValueAtTime(Math.max(0.0008, peak * 0.38), endAt);
    env.gain.exponentialRampToValueAtTime(0.0001, endAt + release);

    osc.connect(flt);
    osc2.connect(g2); g2.connect(flt);
    flt.connect(env);
    env.connect(dest);

    osc.start(safeStart);
    osc2.start(safeStart);
    osc.stop(endAt + release + 0.02);
    osc2.stop(endAt + release + 0.02);

    const handle: ActiveVoiceNode = {
      stop: () => {
        try {
          const now = ctx.currentTime;
          env.gain.cancelScheduledValues(now);
          env.gain.setTargetAtTime(0.0001, now, 0.015);
          osc.stop(now + 0.06);
          osc2.stop(now + 0.06);
        } catch { /* ignore */ }
      },
    };
    this.activeWebNodes.add(handle);
    osc.onended = () => {
      this.activeWebNodes.delete(handle);
    };
  }

  public setVocalConfig(
    engines?: Record<string, 'instrument' | 'diffsinger' | 'formant'>,
    singers?: Record<string, string>,
    pronunciations?: LyricPronunciation[],
    langs?: Record<string, SvsLanguage>,
    expression?: SvsExpressionParams
  ): void {
    this.vocalEngines = { ...(engines ?? {}) };
    this.vocalSingers = { ...(singers ?? {}) };
    if (pronunciations !== undefined) {
      this.lyricPronunciations = [...pronunciations];
    }
    if (langs !== undefined) {
      this.vocalLangs = { ...langs };
    }
    if (expression !== undefined) {
      this.vocalExpression = { ...expression };
    }
  }

  public clearSvsCache(): void {
    this.svsBufferCache.clear();
    this.svsInflight.clear();
    this.svsScheduledRanges.clear();
  }

  public setSvsFetcher(
    fn: ((req: {
      voicebankId: string;
      lang?: string;
      notes: SvsPhraseNote[];
      expression?: SvsExpressionParams;
    }) => Promise<{ wav: ArrayBuffer }>) | null
  ): void {
    this.svsFetcher = fn;
  }

  private getVocalEngineForVoice(voiceIdx: number): 'instrument' | 'diffsinger' | 'formant' {
    return this.vocalEngines[String(voiceIdx)] ?? 'instrument';
  }

  private stopSvsVocalNodes(): void {
    this.svsVocalNodes.forEach((n) => {
      n.stop();
      this.activeWebNodes.delete(n);
    });
    this.svsVocalNodes.clear();
    this.svsScheduledRanges.clear();
  }

  private isCoveredBySvs(voiceIdx: number, startSec: number): boolean {
    const ranges = this.svsScheduledRanges.get(voiceIdx);
    if (!ranges || ranges.length === 0) return false;
    for (const r of ranges) {
      if (startSec >= r.startSec - 0.02 && startSec <= r.endSec + 0.02) return true;
    }
    return false;
  }

  private addSvsCoveredRange(voiceIdx: number, startSec: number, endSec: number): void {
    const arr = this.svsScheduledRanges.get(voiceIdx);
    if (arr) arr.push({ startSec, endSec });
    else this.svsScheduledRanges.set(voiceIdx, [{ startSec, endSec }]);
  }

  private collectDiffSingerPhraseJobs(
    notes: ScheduledNote[],
    curScoreSec: number,
    loopEndSec: number
  ): Array<{
    voiceIdx: number;
    mix: { gain: number; pan: number };
    singerId: string;
    lang: SvsLanguage;
    phStart: number;
    phEnd: number;
    payload: SvsPhraseNote[];
    key: string;
  }> {
    const notesByVoice = new Map<number, ScheduledNote[]>();
    for (const n of notes) {
      if (this.getVocalEngineForVoice(n.voiceIdx) !== 'diffsinger') continue;
      if (n.endSec <= curScoreSec || n.startSec >= loopEndSec) continue;
      const arr = notesByVoice.get(n.voiceIdx);
      if (arr) arr.push(n);
      else notesByVoice.set(n.voiceIdx, [n]);
    }
    const jobs: Array<{
      voiceIdx: number;
      mix: { gain: number; pan: number };
      singerId: string;
      lang: SvsLanguage;
      phStart: number;
      phEnd: number;
      payload: SvsPhraseNote[];
      key: string;
    }> = [];
    const exprSig = JSON.stringify(this.vocalExpression);
    for (const [voiceIdx, vNotes] of notesByVoice.entries()) {
      const mix = this.getVoiceMix(voiceIdx);
      if (!mix.audible) continue;
      const singerId = this.vocalSingers[String(voiceIdx)] || '';
      const lang: SvsLanguage = this.vocalLangs[String(voiceIdx)] || 'auto';
      const phrases: ScheduledNote[][] = [];
      let cur: ScheduledNote[] = [];
      for (const nt of vNotes) {
        if (cur.length > 0 && (nt.startSec - cur[cur.length - 1].endSec > 0.75 || cur.length >= 20)) {
          phrases.push(cur);
          cur = [];
        }
        cur.push(nt);
      }
      if (cur.length > 0) phrases.push(cur);

      for (const ph of phrases) {
        const phStart = ph[0].startSec;
        const phEnd = ph[ph.length - 1].endSec;
        const payload: SvsPhraseNote[] = ph.map((x, xi) => ({
          midi: x.midi,
          startSec: Math.round((x.startSec - phStart) * 1000) / 1000,
          durSec: Math.max(0.06, Math.round((x.endSec - x.startSec) * 1000) / 1000),
          lyric: x.lyric ?? (xi === 0 && !x.lyricRuby ? 'a' : ''),
          ruby: x.lyricRuby || undefined,
          velocity: Math.round(x.vel),
          breathBefore: xi === 0,
        }));
        const key = `${singerId}|${lang}|${exprSig}|${JSON.stringify(payload)}`;
        jobs.push({ voiceIdx, mix, singerId, lang, phStart, phEnd, payload, key });
      }
    }
    jobs.sort((a, b) => a.phStart - b.phStart || a.voiceIdx - b.voiceIdx);
    return jobs;
  }

  /**
   * Pre-renders all DiffSinger vocal phrases for the current score into local cache & AudioBuffer memory,
   * allowing instant, glitch-free neural vocal playback from beat 1 even offline on mobile.
   */
  public async preRenderDiffSingerPhrases(
    ast: AstResponse,
    workIdx = 0,
    onProgress?: (done: number, total: number) => void,
    signal?: AbortSignal
  ): Promise<{ rendered: number; total: number }> {
    if (!this.svsFetcher) throw new Error('歌声合成渲染器尚未初始化');
    const ctx = this.ensureContext();
    const tl = buildTimeline(ast, workIdx);
    const notes = extractNotes(ast, tl.colToSec, workIdx, this.lyricPronunciations);
    const jobs = this.collectDiffSingerPhraseJobs(notes, -1, Infinity);
    const total = jobs.length;
    onProgress?.(0, total);
    let done = 0;
    for (const job of jobs) {
      if (signal?.aborted) break;
      if (!this.svsBufferCache.has(job.key)) {
        const { wav } = await this.svsFetcher({
          voicebankId: job.singerId,
          lang: job.lang,
          notes: job.payload,
          expression: this.vocalExpression,
        });
        if (signal?.aborted) break;
        if (ctx) {
          const decoded = await ctx.decodeAudioData(wav.slice(0));
          if (this.svsBufferCache.size >= 60) {
            const oldest = this.svsBufferCache.keys().next().value;
            if (oldest) this.svsBufferCache.delete(oldest);
          }
          this.svsBufferCache.set(job.key, decoded);
        }
      }
      done++;
      onProgress?.(done, total);
    }
    return { rendered: done, total };
  }

  private primeDiffSingerPhrases(ctx: AudioContext) {
    this.stopSvsVocalNodes();
    if (!this.svsFetcher || !this.activeAst || !this.timeline) return;
    const gen = this.playbackGen;
    const curScoreSec = Math.max(this.scoreStartSec, this.getCurrentScoreSec());
    const loopEndSec =
      this.loopEnabled && this.loopEndCol > this.loopStartCol
        ? this.timeline.colToSec(this.loopEndCol)
        : Infinity;
    const jobs = this.collectDiffSingerPhraseJobs(this.notes, curScoreSec, loopEndSec);
    const pending: typeof jobs = [];

    for (const job of jobs) {
      const cached = this.svsBufferCache.get(job.key);
      if (cached) {
        this.addSvsCoveredRange(job.voiceIdx, job.phStart, job.phEnd);
        this.scheduleVocalAudioBuffer(ctx, cached, job.phStart - 0.06, job.mix, loopEndSec);
      } else if (!this.svsInflight.has(job.key)) {
        pending.push(job);
      }
    }

    if (pending.length === 0) return;

    // Sequential, generation-checked queue so Stop/Seek immediately drops unstarted phrases on mobile
    void (async () => {
      for (const job of pending) {
        if (!this.playing || this.playbackGen !== gen || this.ctx !== ctx || !this.svsFetcher) break;
        // Skip phrases whose start has already passed the playhead
        if (job.phStart < this.getCurrentScoreSec() - 0.05) continue;
        if (this.svsBufferCache.has(job.key) || this.svsInflight.has(job.key)) continue;
        this.svsInflight.add(job.key);
        try {
          const { wav } = await this.svsFetcher({
            voicebankId: job.singerId,
            lang: job.lang,
            notes: job.payload,
            expression: this.vocalExpression,
          });
          const decoded = await ctx.decodeAudioData(wav.slice(0));
          if (this.svsBufferCache.size >= 60) {
            const oldest = this.svsBufferCache.keys().next().value;
            if (oldest) this.svsBufferCache.delete(oldest);
          }
          this.svsBufferCache.set(job.key, decoded);
          if (
            this.playing &&
            this.playbackGen === gen &&
            this.ctx === ctx &&
            job.phStart > this.getCurrentScoreSec() + 0.16 &&
            job.phStart < loopEndSec &&
            !this.isCoveredBySvs(job.voiceIdx, job.phStart)
          ) {
            this.addSvsCoveredRange(job.voiceIdx, job.phStart, job.phEnd);
            this.scheduleVocalAudioBuffer(ctx, decoded, job.phStart - 0.06, job.mix, loopEndSec);
          }
        } catch {
          /* silently fall back per-phrase to Formant synth */
        } finally {
          this.svsInflight.delete(job.key);
        }
      }
    })();
  }

  private scheduleVocalAudioBuffer(
    ctx: AudioContext,
    buf: AudioBuffer,
    phraseStartScoreSec: number,
    mix: { gain: number; pan: number },
    loopEndSec = Infinity
  ) {
    if (!this.masterGain) return;
    const nowCtx = ctx.currentTime;
    const curScoreSec = this.getCurrentScoreSec();
    const deltaReal = (phraseStartScoreSec - curScoreSec) / this.tempoScale;
    let when = nowCtx + deltaReal;
    let offset = 0;
    if (when < nowCtx) {
      offset = (nowCtx - when) * this.tempoScale;
      when = nowCtx;
    }
    if (offset >= buf.duration) return;

    let maxScoreDur = buf.duration - offset;
    if (Number.isFinite(loopEndSec)) {
      const scoreStartAtPlay = phraseStartScoreSec + offset;
      if (scoreStartAtPlay >= loopEndSec) return;
      maxScoreDur = Math.min(maxScoreDur, loopEndSec - scoreStartAtPlay);
      if (maxScoreDur <= 0.01) return;
    }

    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = this.tempoScale;
    const gn = ctx.createGain();
    gn.gain.value = Math.min(1.4, mix.gain * 1.05);
    src.connect(gn);
    if (typeof ctx.createStereoPanner === 'function' && mix.pan) {
      const panner = ctx.createStereoPanner();
      panner.pan.value = mix.pan;
      gn.connect(panner);
      panner.connect(this.masterGain);
    } else {
      gn.connect(this.masterGain);
    }
    if (Number.isFinite(loopEndSec)) {
      src.start(when, offset, maxScoreDur);
    } else {
      src.start(when, offset);
    }
    const handle: ActiveVoiceNode = {
      stop: () => {
        try { src.stop(); } catch { /* ignore */ }
      },
    };
    this.activeWebNodes.add(handle);
    this.svsVocalNodes.add(handle);
    src.onended = () => {
      this.activeWebNodes.delete(handle);
      this.svsVocalNodes.delete(handle);
    };
  }

  public getCurrentScoreSec(): number {
    if (!this.playing || !this.ctx) return this.scoreStartSec;
    return this.scoreStartSec + (this.ctx.currentTime - this.ctxStartTime) * this.tempoScale;
  }

  public play(
    ast: AstResponse,
    startCol: number,
    onTick: (col: number, sec: number, playing: boolean) => void,
    workIdx = 0
  ) {
    this.stop(false, false, true);
    const ctx = this.ensureContext();
    if (!ctx) return;
    const wasCold = this.startKeepAlive(ctx);

    this.activeAst = ast;
    this.activeWorkIdx = workIdx;
    this.timeline = buildTimeline(ast, workIdx);
    this.notes = extractNotes(ast, this.timeline.colToSec, workIdx, this.lyricPronunciations);
    if (this.chordAccompMode !== 'off') {
      const workChords = [...(ast.chords ?? [])]
        .filter((c) => {
          const grp = ast.groups?.find((g) => g.headLine <= c.line && c.line <= g.tailLine);
          return !grp || grp.work === workIdx;
        })
        .sort((a, b) => a.col - b.col);
      for (let ci = 0; ci < workChords.length; ci++) {
        const ch = workChords[ci];
        if (ch.isNone || !ch.raw) continue;
        const s0 = this.timeline.colToSec(ch.col);
        const nxtCol = ci + 1 < workChords.length ? workChords[ci + 1].col : ch.col + 16;
        const s1 = Math.min(this.timeline.totalSec, Math.max(s0 + 0.35, this.timeline.colToSec(nxtCol)));
        const midis = parseChordToMidi(ch.raw, 48);
        if (!midis?.length) continue;
        if (this.chordAccompMode === 'block') {
          for (const m of midis) {
            this.notes.push({ voiceIdx: -10, program: 0, isPerc: false, midi: m, vel: 58, startSec: s0, endSec: Math.max(s0 + 0.2, s1 - 0.03), col: ch.col });
          }
        } else {
          const step = Math.max(0.14, Math.min(0.28, (s1 - s0) / Math.max(4, midis.length)));
          let t = s0;
          let k = 0;
          while (t < s1 - 0.05) {
            this.notes.push({ voiceIdx: -10, program: 24, isPerc: false, midi: midis[k % midis.length], vel: k === 0 ? 64 : 52, startSec: t, endSec: Math.min(s1, t + step * 1.4), col: ch.col });
            t += step;
            k++;
          }
        }
      }
      this.notes.sort((a, b) => a.startSec - b.startSec || a.voiceIdx - b.voiceIdx);
    }
    this.onTickCb = onTick;

    const clampedCol = Math.max(0, Math.min(startCol, this.timeline.totalCols));
    this.scoreStartSec = this.timeline.colToSec(clampedCol);
    let preRoll = wasCold ? FRESH_WAKE_PREROLL_SEC : 0.025;
    if (this.countIn) {
      const tInfo = getTempoInfoAtCol(ast, workIdx, clampedCol);
      const bm = getBeatMetrics(ast, workIdx, clampedCol);
      const isCompound = bm.beatType === 8 && bm.beats >= 3 && bm.beats % 3 === 0;
      const clickCols = isCompound ? bm.beatCols * 3 : bm.beatCols;
      const clickCount = Math.max(1, Math.min(8, Math.round(bm.measureCols / Math.max(1, clickCols))));
      const beatSec = ((60 / Math.max(30, tInfo.quarterBpm)) * (clickCols / 4)) / this.tempoScale;
      for (let b = 0; b < clickCount; b++) {
        this.triggerClick(b === 0, ctx.currentTime + preRoll + b * beatSec);
      }
      preRoll += clickCount * beatSec;
    }
    this.ctxStartTime = ctx.currentTime + preRoll;
    this.lastMetroCol = -1;

    // Binary search first note >= scoreStartSec
    let lo = 0;
    let hi = this.notes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.notes[mid].startSec < this.scoreStartSec - 0.005) lo = mid + 1;
      else hi = mid;
    }
    this.nextIdx = lo;
    this.playbackGen++;
    this.playing = true;
    this.primeDiffSingerPhrases(ctx);
    const workTitle = ast.works?.find((w) => w.index === workIdx)?.title || 'Tymp Score';
    this.updateMediaSession('playing', workTitle);

    this.schedTimer = window.setInterval(() => this.scheduleAhead(), 25);
    this.scheduleAhead();

    const loopRaf = () => {
      if (!this.playing || !this.timeline) return;
      if (this.ctx && this.ctx.currentTime < this.ctxStartTime) {
        this.onTickCb?.(clampedCol, this.scoreStartSec, true);
        this.rafId = requestAnimationFrame(loopRaf);
        return;
      }
      const s = this.getCurrentScoreSec();
      const c = this.timeline.secToCol(s);
      if (this.loopEnabled && this.loopEndCol > this.loopStartCol && c >= this.loopEndCol) {
        this.seekToCol(this.loopStartCol);
      } else if (s > this.timeline.totalSec + 0.45) {
        this.stop(true);
        return;
      } else {
        this.onTickCb?.(c, s, true);
      }
      this.rafId = requestAnimationFrame(loopRaf);
    };
    this.rafId = requestAnimationFrame(loopRaf);
  }

  public seekToCol(col: number) {
    if (!this.timeline || !this.ctx) return;
    this.playbackGen++;
    this.silenceAllVoices();
    this.scoreStartSec = this.timeline.colToSec(Math.max(0, col));
    this.ctxStartTime = this.ctx.currentTime + 0.015;
    this.lastMetroCol = -1;
    let lo = 0;
    let hi = this.notes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.notes[mid].startSec < this.scoreStartSec - 0.005) lo = mid + 1;
      else hi = mid;
    }
    this.nextIdx = lo;
    if (this.playing) {
      this.primeDiffSingerPhrases(this.ctx);
    }
    this.onTickCb?.(col, this.scoreStartSec, this.playing);
  }

  private scheduleAhead() {
    if (!this.playing || !this.ctx || !this.timeline) return;
    const lookAheadReal = 0.14;
    const nowCtx = this.ctx.currentTime;
    const curScoreSec = this.getCurrentScoreSec();
    const horizonScoreSec = curScoreSec + lookAheadReal * this.tempoScale;
    const loopEndSec =
      this.loopEnabled && this.loopEndCol > this.loopStartCol
        ? this.timeline.colToSec(this.loopEndCol)
        : Infinity;

    while (this.nextIdx < this.notes.length) {
      const n = this.notes[this.nextIdx];
      if (n.startSec > horizonScoreSec || n.startSec >= loopEndSec) break;
      this.nextIdx++;

      const mix = this.getVoiceMix(n.voiceIdx);
      if (!mix.audible) continue;

      const deltaReal = (n.startSec - curScoreSec) / this.tempoScale;
      const when = Math.max(nowCtx, nowCtx + deltaReal);
      const durReal = Math.max(0.04, (n.endSec - n.startSec) / this.tempoScale);

      const vocalEng = !n.isPerc ? this.getVocalEngineForVoice(n.voiceIdx) : 'instrument';
      if (vocalEng === 'diffsinger' && this.isCoveredBySvs(n.voiceIdx, n.startSec)) {
        // Cached DiffSinger WAV AudioBuffer is already playing cleanly for this phrase!
        continue;
      }
      if ((vocalEng === 'formant' || vocalEng === 'diffsinger') && this.masterGain) {
        const handle = scheduleFormantVocalNote(this.ctx, this.masterGain, {
          midi: n.midi,
          startTime: when,
          durationSec: durReal,
          velocity: n.vel,
          gainScale: mix.gain,
          pan: mix.pan,
          lyric: n.lyric,
          ruby: n.lyricRuby,
          lang: this.vocalLangs[String(n.voiceIdx)] || 'auto',
          vibratoDepth: this.vocalExpression.vibratoDepth,
        });
        this.activeWebNodes.add(handle);
        const cleanupT = window.setTimeout(() => this.activeWebNodes.delete(handle), Math.round((when - nowCtx + durReal + 0.15) * 1000));
        this.pendingOffTimers.push(cleanupT);
        continue;
      }

      if (this.sfSynth) {
        const ch = voiceColorChannel(n.voiceIdx, n.isPerc);
        const delayMs = Math.max(0, Math.round((when - nowCtx) * 1000));
        const offMs = delayMs + Math.round(durReal * 1000);
        const volCC = Math.max(0, Math.min(127, Math.round(mix.gain * 127)));
        const panCC = Math.max(0, Math.min(127, Math.round((mix.pan + 1) * 63.5)));

        const onT = window.setTimeout(() => {
          if (!this.playing || !this.sfSynth) return;
          if (!n.isPerc && this.lastProgramByCh.get(ch) !== n.program) {
            this.sfSynth.programChange(ch, n.program);
            this.lastProgramByCh.set(ch, n.program);
          }
          this.sfSynth.controllerChange(ch, 7, volCC);
          this.sfSynth.controllerChange(ch, 10, panCC);
          this.sfSynth.noteOn(ch, n.midi, n.vel);
        }, delayMs);
        const offT = window.setTimeout(() => {
          try { this.sfSynth?.noteOff(ch, n.midi); } catch { /* ignore */ }
        }, offMs);
        this.pendingOffTimers.push(onT, offT);
      } else {
        this.triggerWebNote(
          this.ctx,
          when,
          durReal,
          n.midi,
          (n.vel / 127) * mix.gain,
          n.program,
          mix.pan,
          n.isPerc
        );
      }
    }

    // Metronome scheduling (gated until count-in completes so clicks never double up)
    if (this.metronome && this.activeAst && nowCtx >= this.ctxStartTime - 0.01) {
      const metroScoreSec = Math.max(this.scoreStartSec, curScoreSec);
      const curCol = this.timeline.secToCol(metroScoreSec);
      const bm = getBeatMetrics(this.activeAst, this.activeWorkIdx, curCol);
      const rel = Math.max(0, curCol - bm.segStart);
      const stepIdx = Math.ceil(rel / bm.beatCols - 1e-6);
      let nextBeatCol = bm.segStart + stepIdx * bm.beatCols;
      if (bm.nextSegStart !== null && nextBeatCol > bm.nextSegStart && curCol <= bm.nextSegStart) {
        nextBeatCol = bm.nextSegStart;
      }
      if (nextBeatCol !== this.lastMetroCol) {
        const bSec = this.timeline.colToSec(nextBeatCol);
        if (bSec <= horizonScoreSec && bSec < loopEndSec) {
          this.lastMetroCol = nextBeatCol;
          const bBm = getBeatMetrics(this.activeAst, this.activeWorkIdx, nextBeatCol);
          const isDownbeat = (nextBeatCol - bBm.segStart) % bBm.measureCols === 0;
          const when = nowCtx + Math.max(0, (bSec - curScoreSec) / this.tempoScale);
          this.triggerClick(isDownbeat, when);
        }
      }
    }
  }

  private silenceAllVoices() {
    for (const id of this.pendingOffTimers) clearTimeout(id);
    this.pendingOffTimers = [];
    this.activeWebNodes.forEach((n) => n.stop());
    this.activeWebNodes.clear();
    this.svsVocalNodes.clear();
    this.svsScheduledRanges.clear();
    try { this.sfSynth?.stopAll(true); } catch { /* ignore */ }
  }

  public stop(
    notify = true,
    keepPosition = false,
    preserveKeepAlive = false
  ): { col: number; sec: number } {
    this.playbackGen++;
    const wasPlaying = this.playing;
    const rawSec = wasPlaying ? this.getCurrentScoreSec() : this.scoreStartSec;
    const maxSec = this.timeline ? this.timeline.totalSec : rawSec;
    const stoppedSec = Math.max(0, Math.min(rawSec, maxSec));
    const stoppedCol = this.timeline
      ? Math.max(0, Math.min(this.timeline.secToCol(stoppedSec), this.timeline.totalCols))
      : 0;

    this.playing = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.schedTimer !== null) {
      clearInterval(this.schedTimer);
      this.schedTimer = null;
    }
    this.silenceAllVoices();
    if (!preserveKeepAlive) {
      this.stopKeepAlive();
    }
    this.updateMediaSession(notify ? 'paused' : 'none');

    if (keepPosition) {
      this.scoreStartSec = stoppedSec;
      if (notify && this.onTickCb) {
        this.onTickCb(stoppedCol, stoppedSec, false);
      }
      return { col: stoppedCol, sec: stoppedSec };
    }

    const startCol = this.timeline ? this.timeline.secToCol(this.scoreStartSec) : 0;
    if (notify && this.onTickCb && this.timeline) {
      this.onTickCb(startCol, this.scoreStartSec, false);
    }
    return { col: startCol, sec: this.scoreStartSec };
  }

  public isPlaying(): boolean {
    return this.playing;
  }
}

export const audioEngine = new TympAudioEngine();
