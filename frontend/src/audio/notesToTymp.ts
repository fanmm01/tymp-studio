/**
 * Quantizes detected MIDI note events (from Vocal / Piano / Basic Pitch transcription)
 * into 100% spec-compliant `.tymp` movable-do note groups using the authoritative
 * C99 §11 progressive octave inverse (`midiToTympPitchInKey` + `solveTympOctaveSyms`)
 * and strict above-aux stacking (never placing suffixes to the right of note digits).
 *
 * Also provides atomic, undoable `Transaction` builders for:
 *   - Inserting transcribed note groups into the active `.tymp` score
 *   - Applying detected/tapped BPM (`|vb` / `|vbr`), Time Signature (`|num/den`), and Key (`|=Key`)
 *   - Inserting diatonic chord progressions into `chords:` rows
 */
import type { AstResponse } from '../api/types';
import {
  buildLineRefShiftOps,
  detectHeadWidth,
  splitDocLines,
  splitHeadMusic,
  type Caret,
  type DocOp,
  type Transaction,
} from '../editor/documentModel';
import {
  midiToTympPitchInKey,
  solveTympOctaveSyms,
  type TympOctaveAnchor,
} from '../editor/transposeTransaction';
import type { DetectedChordEvent, TranscribedNote } from './pitchTranscription';

export type NotesToTympMode = 'melody' | 'melody-bass' | 'melody-chords';

export interface NotesToTympOptions {
  bpm: number;
  beats: number;
  beatType: number;
  fifths: number;
  keyName: string; // e.g. "C", "G", "bA", "Am"
  grid: 8 | 16;    // 8 = 1/8 note (2 cols), 16 = 1/16 note (1 col)
  offsetSec?: number;
  preferFlat?: boolean;
  mode: NotesToTympMode;
  chords?: DetectedChordEvent[];
  octaveShift?: number;
  headWidth?: number;
  /** When true, emit a standalone header (`title by author` + `instruments:`) for copy/export. */
  standaloneDocument?: boolean;
  /** When true, use `|vbr` (dotted-quarter tempo) for compound /8 meters (6/8, 9/8, 12/8). */
  useDottedQuarterTempo?: boolean;
}

export interface GeneratedTympResult {
  groupText: string;
  fullDocumentText: string;
  measureCount: number;
  totalCols: number;
  melodyNoteCount: number;
  bassNoteCount: number;
  chordCount: number;
}

function measureColsFor(beats: number, beatType: number): number {
  const b = Math.max(1, Math.min(64, Math.round(beats) || 4));
  const bt = [1, 2, 4, 8, 16, 32].includes(beatType) ? beatType : 4;
  return Math.max(1, Math.round((16 * b) / bt));
}

function buildRulerString(totalMeasures: number, mcols: number, beats: number, beatType: number): string {
  const beatCols =
    beatType === 8 && beats >= 3 && beats % 3 === 0
      ? 6
      : mcols % beats === 0
      ? Math.max(1, Math.round(mcols / beats))
      : 4;
  let r = '';
  for (let m = 0; m < totalMeasures; m++) {
    for (let c = 0; c < mcols; c++) {
      r += c === 0 ? '|' : c % beatCols === 0 ? '.' : ' ';
    }
  }
  return r;
}

interface QuantizedVoiceEvent {
  col: number;
  endCol: number;
  midi: number;
}

/**
 * Projects potentially polyphonic notes onto a clean monophonic voice track
 * (either 'top' for lead melody or 'bottom' for left-hand bass), quantized to `gridStep` columns.
 */
function quantizeVoiceTrack(
  notes: readonly TranscribedNote[],
  opts: {
    bpm: number;
    offsetSec: number;
    gridStep: number;
    maxSustainCols: number;
    octaveShift: number;
    pick: 'top' | 'bottom';
    minMidi?: number;
    maxMidi?: number;
  }
): QuantizedVoiceEvent[] {
  const colDurSec = 60 / (Math.max(20, opts.bpm) * 4); // 1 col = 1/16 note (1/4 quarter)
  const slotMap = new Map<number, { midi: number; endCol: number; conf: number }>();

  for (const nt of notes) {
    const shiftedMidi = Math.round(nt.midi + opts.octaveShift * 12);
    if (opts.minMidi !== undefined && shiftedMidi < opts.minMidi) continue;
    if (opts.maxMidi !== undefined && shiftedMidi > opts.maxMidi) continue;
    const relStart = nt.startSec - opts.offsetSec;
    const relEnd = nt.endSec - opts.offsetSec;
    if (relEnd <= 0.01) continue;
    const rawCol = Math.max(0, relStart / colDurSec);
    const col = Math.round(rawCol / opts.gridStep) * opts.gridStep;
    const durCols = Math.max(
      opts.gridStep,
      Math.min(opts.maxSustainCols, Math.round(Math.max(0.02, relEnd - Math.max(0, relStart)) / colDurSec / opts.gridStep) * opts.gridStep)
    );
    const endCol = col + durCols;
    const cur = slotMap.get(col);
    if (!cur) {
      slotMap.set(col, { midi: shiftedMidi, endCol, conf: nt.confidence });
    } else if (opts.pick === 'top' ? shiftedMidi > cur.midi : shiftedMidi < cur.midi) {
      slotMap.set(col, { midi: shiftedMidi, endCol, conf: nt.confidence });
    }
  }

  const sorted = [...slotMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([col, v]) => ({ col, endCol: v.endCol, midi: v.midi }));

  // Ensure non-overlapping monophonic events
  for (let i = 0; i + 1 < sorted.length; i++) {
    if (sorted[i].endCol > sorted[i + 1].col) {
      sorted[i].endCol = sorted[i + 1].col;
    }
    if (sorted[i].endCol <= sorted[i].col) {
      sorted[i].endCol = sorted[i].col + opts.gridStep;
    }
  }
  return sorted;
}

/**
 * Encodes a quantized monophonic voice into aligned above-aux rows + music row
 * using exact §11 progressive octave solving (`solveTympOctaveSyms`).
 */
function encodeVoiceToTympLines(
  events: readonly QuantizedVoiceEvent[],
  totalCols: number,
  fifths: number,
  preferFlat: boolean,
  defaultOctaveBase: number,
  maxSustainCols: number
): { octaveBase: number; aboveRows: string[]; musicRow: string } {
  // Determine ideal initial octave base from the first note so the opening note needs zero octave dots
  let octaveBase = defaultOctaveBase;
  if (events.length > 0) {
    const first = midiToTympPitchInKey(events[0].midi, fifths, preferFlat);
    octaveBase = Math.max(1, Math.min(7, first.octave));
  }

  const musicChars = new Array<string>(totalCols).fill(' ');
  // Each column holds stacked aux marks (closest to note at index 0, rising upwards)
  const colAux: string[][] = Array.from({ length: totalCols }, () => []);

  let anchor: TympOctaveAnchor | null = null;
  let lastEndCol = 0;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.col >= totalCols) break;
    // Place leading rest at column 0 if melody starts later, or rest when a gap exists after previous note
    if (i === 0 && ev.col > 0) {
      musicChars[0] = '0';
    } else if (i > 0 && ev.col > lastEndCol && lastEndCol < totalCols && musicChars[lastEndCol] === ' ') {
      musicChars[lastEndCol] = '0';
    }

    const mapped = midiToTympPitchInKey(ev.midi, fifths, preferFlat);
    const octSyms = solveTympOctaveSyms(mapped.degree, mapped.octave, fifths, octaveBase, anchor);
    musicChars[ev.col] = String(mapped.degree);

    const marks: string[] = [];
    if (mapped.acc) marks.push(mapped.acc);
    for (const s of octSyms) marks.push(s);
    colAux[ev.col] = marks;

    anchor = { step: mapped.step, octave: mapped.octave };
    lastEndCol = Math.min(totalCols, ev.col + Math.min(maxSustainCols, Math.max(1, ev.endCol - ev.col)));
  }

  // Close trailing sustain with a rest if the final note ends well before the end of the last bar
  if (events.length > 0 && lastEndCol < totalCols && musicChars[lastEndCol] === ' ') {
    musicChars[lastEndCol] = '0';
  }

  let maxAuxDepth = 1;
  for (let c = 0; c < totalCols; c++) {
    if (colAux[c].length > maxAuxDepth) maxAuxDepth = colAux[c].length;
  }

  // Build above-aux rows from top (furthest from note) down to bottom (closest to note)
  const aboveRows: string[] = [];
  for (let level = maxAuxDepth - 1; level >= 0; level--) {
    const row = new Array<string>(totalCols).fill(' ');
    for (let c = 0; c < totalCols; c++) {
      if (level < colAux[c].length) {
        row[c] = colAux[c][level];
      }
    }
    aboveRows.push(row.join('').replace(/\s+$/, ''));
  }

  return {
    octaveBase,
    aboveRows,
    musicRow: musicChars.join('').replace(/\s+$/, ''),
  };
}

function encodeChordsLine(
  chords: readonly DetectedChordEvent[],
  totalCols: number,
  bpm: number,
  offsetSec: number,
  gridStep: number
): { line: string; count: number } {
  if (!chords || chords.length === 0) return { line: '', count: 0 };
  const colDurSec = 60 / (Math.max(20, bpm) * 4);
  const chars = new Array<string>(totalCols + 16).fill(' ');
  let lastWrittenEnd = -1;
  let count = 0;

  for (const ch of chords) {
    const sym = ch.symbol.trim();
    if (!sym) continue;
    const rel = ch.startSec - offsetSec;
    if (rel < -0.1) continue;
    const col = Math.max(0, Math.round(Math.max(0, rel) / colDurSec / gridStep) * gridStep);
    if (col >= totalCols) break;
    if (col <= lastWrittenEnd) continue; // avoid overwriting previous chord symbol
    for (let i = 0; i < sym.length && col + i < chars.length; i++) {
      chars[col + i] = sym[i];
    }
    lastWrittenEnd = col + sym.length;
    count++;
  }
  return { line: chars.join('').replace(/\s+$/, ''), count };
}

/**
 * Converts transcribed MIDI notes (and optional detected chords) into a valid `.tymp` group.
 */
export function generateTympFromNotes(
  notes: readonly TranscribedNote[],
  opts: NotesToTympOptions
): GeneratedTympResult {
  const bpm = Math.max(20, Math.min(360, Number.isFinite(opts.bpm) ? opts.bpm : 120));
  const beats = Math.max(1, Math.min(64, Math.round(opts.beats) || 4));
  const beatType = [1, 2, 4, 8, 16, 32].includes(opts.beatType) ? opts.beatType : 4;
  const mcols = measureColsFor(beats, beatType);
  const maxSustainCols = mcols * 2; // v1.1 rule: max 2 full measures sustain
  const gridStep = opts.grid === 16 ? 1 : 2;
  const offsetSec = opts.offsetSec ?? 0;
  const octaveShift = opts.octaveShift ?? 0;
  const preferFlat = Boolean(opts.preferFlat);

  const melodyEvents = quantizeVoiceTrack(notes, {
    bpm,
    offsetSec,
    gridStep,
    maxSustainCols,
    octaveShift,
    pick: 'top',
  });

  // For melody-bass mode, extract distinct lower notes (< MIDI 60 or strictly below melody)
  let bassEvents: QuantizedVoiceEvent[] = [];
  if (opts.mode === 'melody-bass') {
    const melByCol = new Map<number, number>(melodyEvents.map((e) => [e.col, e.midi]));
    const rawBass = quantizeVoiceTrack(notes, {
      bpm,
      offsetSec,
      gridStep,
      maxSustainCols,
      octaveShift,
      pick: 'bottom',
      maxMidi: 64,
    });
    bassEvents = rawBass.filter((b) => {
      const top = melByCol.get(b.col);
      return top === undefined || b.midi <= top - 5;
    });
  }

  let maxEndCol = mcols * 4;
  for (const ev of melodyEvents) if (ev.endCol > maxEndCol) maxEndCol = ev.endCol;
  for (const ev of bassEvents) if (ev.endCol > maxEndCol) maxEndCol = ev.endCol;
  const measureCount = Math.max(1, Math.ceil(maxEndCol / mcols));
  const totalCols = measureCount * mcols;

  const headWidth = Math.max(48, opts.headWidth ?? 64);
  const pad = (h: string, m: string) =>
    `${h.length < headWidth ? h + ' '.repeat(headWidth - h.length) : h}||${m}`;

  const isCompoundEighth = beatType === 8 && beats >= 3 && beats % 3 === 0;
  // C99 `|vbrX` sets dotted-quarter BPM (= 1.5x quarter BPM), so divide quarter BPM by 1.5 to preserve exact playback speed!
  const vbrVal = Number((bpm / 1.5).toFixed(1));
  const tempoCmd = opts.useDottedQuarterTempo && isCompoundEighth ? `|vbr${vbrVal}` : `|vb${bpm}`;
  let keyClean = (opts.keyName || 'C').trim();
  // When emitting concert-pitch chords under a non-C key, append `~` (chord_follow=0) so C99 does not double-transpose chords!
  if (opts.mode === 'melody-chords' && opts.fifths !== 0 && !keyClean.endsWith('~')) {
    keyClean = `${keyClean}~`;
  }
  const groupOpenHead = `{ |${beats}/${beatType} |=${keyClean} ${tempoCmd} }`;
  const ruler = buildRulerString(measureCount, mcols, beats, beatType);

  const melEnc = encodeVoiceToTympLines(melodyEvents, totalCols, opts.fifths, preferFlat, 4, maxSustainCols);
  const lines: string[] = [
    pad('#timestamp:', ruler),
    pad(groupOpenHead, ''),
  ];

  let chordCount = 0;
  if (opts.mode === 'melody-chords' && opts.chords && opts.chords.length > 0) {
    const chEnc = encodeChordsLine(opts.chords, totalCols, bpm, offsetSec, gridStep);
    chordCount = chEnc.count;
    lines.push(pad('chords,eg.C,Am,Bmin7:', chEnc.line));
  }

  for (const aux of melEnc.aboveRows) {
    lines.push(pad('', aux));
  }
  lines.push(pad(`/*LV.pitch range of 1st note:*/ >${melEnc.octaveBase}`, melEnc.musicRow));
  lines.push(pad('', ''));
  lines.push(pad('/*lyrics*/', ''));

  if (opts.mode === 'melody-bass' && bassEvents.length > 0) {
    const bassEnc = encodeVoiceToTympLines(bassEvents, totalCols, opts.fifths, preferFlat, 3, maxSustainCols);
    lines.push(pad('#timestamp:', ruler));
    for (const aux of bassEnc.aboveRows) {
      lines.push(pad('', aux));
    }
    lines.push(pad(`(Accomponiment#0:PNO<Acoustic Grand Piano; >${bassEnc.octaveBase}`, bassEnc.musicRow));
    lines.push(pad('', ''));
  }

  lines.push(pad('}', ''));

  const groupText = lines.join('\n');
  const fullDocumentText = `Audio Transcription by Tymp Studio\ninstruments: PNO\n${groupText}\n`;

  return {
    groupText,
    fullDocumentText,
    measureCount,
    totalCols,
    melodyNoteCount: melodyEvents.length,
    bassNoteCount: bassEvents.length,
    chordCount,
  };
}

/* ── Atomic Score Integration Transaction Builders ─────────────────────────── */

/**
 * Builds an undoable Transaction inserting a generated `.tymp` group at the end of the active score
 * (preserving existing document headWidth and trailing newline).
 */
export function buildInsertNotesGroupTransaction(
  docText: string,
  ast: AstResponse | null,
  groupText: string
): Transaction {
  const { lines } = splitDocLines(docText);
  const hw = detectHeadWidth(lines, ast?.headWidth);
  // Re-pad group lines to match active document headWidth cleanly
  const rePadded = groupText.split('\n').map((ln) => {
    const sp = splitHeadMusic(ln);
    if (!sp.hasBar) return ln;
    const hTrim = sp.head.trimEnd();
    const h = hTrim.length < hw ? hTrim + ' '.repeat(hw - hTrim.length) : hTrim;
    return `${h}||${sp.music}`;
  });
  // `insert_line` uses 1-based line numbers
  let nextLine = lines.length + 1;
  const ops: DocOp[] = [];
  if (lines.length > 0 && lines[lines.length - 1].trim() !== '') {
    ops.push({ kind: 'insert_line', line: nextLine++, text: '' });
  }
  const groupStartLine = nextLine;
  rePadded.forEach((txt) => {
    ops.push({ kind: 'insert_line', line: nextLine++, text: txt });
  });
  return {
    label: '插入音频转录音符组',
    ops,
    nextCaret: { line: Math.max(1, groupStartLine + 2), col: 0 },
  };
}

export interface ApplyTempoMeterKeyOptions {
  bpm?: number;
  useDottedQuarterTempo?: boolean;
  beats?: number;
  beatType?: number;
  tympKey?: string;
  target: 'score-start' | 'caret';
}

/**
 * Builds an atomic Transaction applying detected/tapped BPM (`|vb` / `|vbr`),
 * Meter (`|beats/beatType`), and/or Key (`|=Key`) to the opening group header or caret column.
 */
export function buildApplyTempoMeterKeyTransaction(
  docText: string,
  ast: AstResponse | null,
  caret: Caret,
  opts: ApplyTempoMeterKeyOptions
): Transaction | null {
  const { lines } = splitDocLines(docText);
  if (lines.length === 0) return null;

  const isCompoundEighth =
    opts.beatType === 8 && (opts.beats ?? 0) >= 3 && (opts.beats ?? 0) % 3 === 0;
  const fmtNum = (n: number) => (Number.isInteger(n) ? String(n) : String(Number(n.toFixed(1))));
  const tempoTag =
    opts.bpm && opts.bpm > 0
      ? opts.useDottedQuarterTempo && isCompoundEighth
        ? `|vbr${fmtNum(opts.bpm / 1.5)}`
        : `|vb${fmtNum(opts.bpm)}`
      : '';
  const meterTag =
    opts.beats && opts.beatType && (16 * opts.beats) % opts.beatType === 0
      ? `|${opts.beats}/${opts.beatType}`
      : '';
  const keyTag = opts.tympKey && opts.tympKey.trim() ? `|=${opts.tympKey.trim()}` : '';
  if (!tempoTag && !meterTag && !keyTag) return null;

  // Locate target group head line (`{ ... }||...`)
  let targetLineIdx = -1;
  if (opts.target === 'caret' && ast?.groups?.length) {
    const curRow = ast.rows?.find((r) => r.line === caret.line);
    const curGrp = curRow ? ast.groups.find((g) => g.index === curRow.groupIdx) : undefined;
    if (curGrp && curGrp.headLine >= 1 && curGrp.headLine <= lines.length) {
      targetLineIdx = curGrp.headLine - 1;
    }
  }
  if (targetLineIdx < 0) {
    targetLineIdx = lines.findIndex((ln) => {
      const sp = splitHeadMusic(ln);
      return sp.hasBar && sp.head.trimStart().startsWith('{');
    });
  }
  if (targetLineIdx < 0) return null;

  const orig = lines[targetLineIdx];
  const sp = splitHeadMusic(orig);

  if (opts.target === 'caret' && caret.col > 0) {
    // Place inline directives without overwriting existing mark definitions or pipe directives
    const combined = [meterTag, keyTag, tempoTag].filter(Boolean).join('');
    let music = sp.music;
    if (music.length < caret.col) {
      music += ' '.repeat(caret.col - music.length);
    }
    const end = caret.col + combined.length;
    const occupied = music.slice(caret.col, Math.min(music.length, end)).trim().length > 0;
    let nextMusic: string;
    if (occupied) {
      // Splice non-destructively with a trailing space separator instead of overwriting mark/directive text
      nextMusic = `${music.slice(0, caret.col)}${combined} ${music.slice(caret.col).trimStart()}`;
    } else {
      const after = end < music.length ? music.slice(end) : '';
      const sep = after.length > 0 && after[0] !== ' ' ? ' ' : '';
      nextMusic = music.slice(0, caret.col) + combined + sep + after;
    }
    return {
      label: `在光标处写入 ${combined}`,
      ops: [{ kind: 'set_line', line: targetLineIdx + 1, text: `${sp.head}||${nextMusic}` }],
      nextCaret: caret,
    };
  }

  // Update directives inside `{ ... }` header in place (full C99 key-token regex including suffix -/+, |1=G, unicode ♯/♭, ~)
  let head = sp.head;
  const upsertInBrace = (rawHead: string, pattern: RegExp, replacement: string): string => {
    if (!replacement) return rawHead;
    if (pattern.test(rawHead)) {
      return rawHead.replace(pattern, replacement);
    }
    const closeIdx = rawHead.lastIndexOf('}');
    if (closeIdx > 0) {
      const before = rawHead.slice(0, closeIdx).trimEnd();
      return `${before} ${replacement} ${rawHead.slice(closeIdx)}`;
    }
    return `${rawHead.trimEnd()} ${replacement}`;
  };

  if (meterTag) head = upsertInBrace(head, /\|\d+\/\d+/, meterTag);
  if (keyTag) head = upsertInBrace(head, /\|(?:1)?=(?:[#b+-]|♯|♭)?[A-Ga-g](?:[#b+-]|♯|♭)?[mM]?~?/, keyTag);
  if (tempoTag) head = upsertInBrace(head, /\|vb[r]?\d+(?:\.\d+)?/, tempoTag);

  const hw = detectHeadWidth(lines, ast?.headWidth);
  const trimmedHead = head.trimEnd();
  const paddedHead =
    trimmedHead.length < hw ? trimmedHead + ' '.repeat(hw - trimmedHead.length) : trimmedHead;

  return {
    label: `应用曲速/拍号/调号 (${[meterTag, keyTag, tempoTag].filter(Boolean).join(' ')})`,
    ops: [{ kind: 'set_line', line: targetLineIdx + 1, text: `${paddedHead}||${sp.music}` }],
    nextCaret: caret,
  };
}

/**
 * Writes a chord progression cleanly into the active group's `chords:` row starting at caret column
 * (or inserts a `chords:` row right after the group head if none exists).
 */
export function buildInsertChordProgressionTransaction(
  docText: string,
  ast: AstResponse | null,
  caret: Caret,
  chords: readonly string[],
  colsPerChord: number
): Transaction | null {
  if (chords.length === 0) return null;
  const { lines } = splitDocLines(docText);
  if (lines.length === 0) return null;

  const step = Math.max(4, Math.round(colsPerChord));
  const curRow = ast?.rows?.find((r) => r.line === caret.line);
  const curGrp =
    (curRow ? ast?.groups?.find((g) => g.index === curRow.groupIdx) : undefined) ??
    ast?.groups?.[0];

  let startLineIdx = curGrp ? Math.max(0, curGrp.headLine - 1) : -1;
  if (startLineIdx < 0) {
    startLineIdx = lines.findIndex((ln) => {
      const sp = splitHeadMusic(ln);
      return sp.hasBar && sp.head.trimStart().startsWith('{');
    });
    if (startLineIdx < 0) startLineIdx = 0;
  }
  const endLineIdx = curGrp ? Math.min(lines.length - 1, curGrp.tailLine - 1) : lines.length - 1;

  let chordLineIdx = -1;
  for (let i = startLineIdx; i <= endLineIdx; i++) {
    const sp = splitHeadMusic(lines[i]);
    if (sp.hasBar && sp.head.trimStart().toLowerCase().startsWith('chords')) {
      chordLineIdx = i;
      break;
    }
  }

  const startCol = Math.max(0, caret.col);
  const totalLen = startCol + chords.length * step + 8;

  const writeIntoMusic = (baseMusic: string): string => {
    // Collect existing `|...` directive token spans (e.g. `|3/4`, `|=G`, `|vb120`) so they are never overwritten
    const pipeSpans: Array<[number, number]> = [];
    const pipeRe = /\|[^\s]*/g;
    let pm: RegExpExecArray | null;
    while ((pm = pipeRe.exec(baseMusic)) !== null) {
      pipeSpans.push([pm.index, pm.index + pm[0].length]);
    }
    const isPipeCol = (c: number): boolean =>
      pipeSpans.some(([s, e]) => c >= s && c < e);
    const spanHitsPipe = (c: number, len: number): number => {
      for (const [s, e] of pipeSpans) {
        if (c < e && c + len > s) return e;
      }
      return -1;
    };

    const minNeeded =
      startCol +
      chords.reduce((acc, s) => acc + Math.max(step, s.length + 1), 0) +
      pipeSpans.reduce((acc, [s, e]) => acc + (e - s) + 2, 0) +
      16;
    const chars = Array.from(baseMusic.padEnd(Math.max(totalLen, minNeeded), ' '));
    // Clear target span EXCEPT existing `|...` pipe directives (never erase mid-score meter/key markers!)
    const clearEnd = startCol + chords.length * step;
    for (let i = startCol; i < clearEnd && i < chars.length; i++) {
      if (!isPipeCol(i)) {
        chars[i] = ' ';
      }
    }
    let cursorCol = startCol;
    chords.forEach((sym, idx) => {
      let col = Math.max(cursorCol, startCol + idx * step);
      let guard = 0;
      while (guard++ < 32) {
        const hitEnd = spanHitsPipe(col, sym.length);
        if (hitEnd < 0) break;
        col = hitEnd + 1;
      }
      if (col > 0 && chars[col - 1] !== ' ') col++;
      while (col + sym.length > chars.length) chars.push(' ');
      for (let k = 0; k < sym.length; k++) {
        chars[col + k] = sym[k];
      }
      cursorCol = col + sym.length + 1;
    });
    return chars.join('').replace(/\s+$/, '');
  };

  if (chordLineIdx >= 0) {
    const sp = splitHeadMusic(lines[chordLineIdx]);
    const nextMusic = writeIntoMusic(sp.music);
    return {
      label: `写入和弦进行 (${chords.join(' - ')})`,
      ops: [{ kind: 'set_line', line: chordLineIdx + 1, text: `${sp.head}||${nextMusic}` }],
      nextCaret: { line: chordLineIdx + 1, col: startCol },
    };
  }

  const hw = detectHeadWidth(lines, ast?.headWidth);
  const headLbl = 'chords,eg.C,Am,Bmin7:';
  const paddedHead = headLbl.length < hw ? headLbl + ' '.repeat(hw - headLbl.length) : headLbl;
  const insertLine1Based = Math.min(lines.length + 1, startLineIdx + 2);
  // Shift downstream @lN / @lN^±M parallel harmony line references atomically before inserting!
  const shiftOps = buildLineRefShiftOps(lines, insertLine1Based, +1);
  return {
    label: `新增和弦进行 (${chords.join(' - ')})`,
    ops: [
      ...shiftOps,
      { kind: 'insert_line', line: insertLine1Based, text: `${paddedHead}||${writeIntoMusic('')}` },
    ],
    nextCaret: { line: insertLine1Based, col: startCol },
  };
}
