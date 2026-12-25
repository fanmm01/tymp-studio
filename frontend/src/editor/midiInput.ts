/**
 * WebMIDI hardware keyboard & Virtual Piano step-input engine.
 * Converts MIDI note-on events (single notes OR 60ms multi-key chord clusters) into
 * movable-do `.tymp` digits + progressive §11 octave/accidental aux marks relative to the active key signature.
 */
import type { AstResponse, AstVoice } from '../api/types';
import { getActiveKeyAtCol } from '../audio/tempoMap';
import {
  canVoiceHaveBareBelowAux,
  isBareBelowAuxLine,
  isInsidePipeSpan,
  noteSourceCol,
} from './auxTransaction';
import {
  applyTransactionText,
  buildLineRefShiftOps,
  detectHeadWidth,
  musicCharAt,
  splitDocLines,
  type Caret,
  type DocOp,
  type Transaction,
} from './documentModel';
import { midiToTympPitchInKey, solveTympOctaveSyms, type TympOctaveAnchor } from './transposeTransaction';

export interface MidiDeviceInfo {
  id: string;
  name: string;
  manufacturer: string;
  state: string;
}

export interface MidiNoteSpelling {
  digit: string;        // '1'..'7'
  acc: '+' | '-' | '';
  octShift: number;     // -2..+2
}

/** Maps a MIDI note (0..127) to movable-do digit + accidental + octave shift relative to key tonic & voice base. */
export function midiToMovableDo(
  midi: number,
  keyFifths: number,
  voiceOctaveBase = 4
): MidiNoteSpelling {
  const preferFlat = keyFifths < 0;
  const p = midiToTympPitchInKey(midi, keyFifths, preferFlat);
  const octShift = Math.max(-2, Math.min(2, p.octave - voiceOctaveBase));
  return { digit: String(p.degree), acc: p.acc, octShift };
}

function findPrecedingAnchor(voice: AstVoice, beforeCol: number): TympOctaveAnchor | null {
  let best: TympOctaveAnchor | null = null;
  let bestCol = -1;
  for (const n of voice.notes ?? []) {
    if (n.isRest || n.midi <= 0 || n.degree < 1 || n.degree > 7) continue;
    const sc = noteSourceCol(n);
    if (sc >= 0 && sc < beforeCol && sc >= bestCol) {
      bestCol = sc;
      best = { step: n.step, octave: n.octave };
    }
  }
  return best;
}

/**
 * Builds a step-input Transaction inserting one note (or a simultaneous multi-key chord cluster)
 * at `caret` and advancing `caret.col` by `stepCols`.
 * Processes multi-voice chords bottom-to-top and tracks dynamic aux-row insertions so
 * sibling voice line indices and `nextCaret.line` never drift.
 */
export function buildMidiStepInputTransaction(
  text: string,
  ast: AstResponse | null,
  caret: Caret,
  midiNotes: readonly number[],
  stepCols: number
): Transaction | null {
  if (!ast || midiNotes.length === 0) return null;
  const voice = ast.voices.find((v) => v.line === caret.line);
  if (!voice) return null;

  const keyInfo = getActiveKeyAtCol(ast, voice.workIdx, caret.col);
  const sorted = [...new Set(midiNotes)].sort((a, b) => a - b);
  const headWidth = detectHeadWidth(splitDocLines(text).lines, ast.headWidth || 64);

  // Target voices for multi-key chord capture: primary voice + subsequent voices in same group if available
  const groupVoices = ast.voices
    .filter((v) => v.groupIdx === voice.groupIdx && v.kind === 0 && v.line >= voice.line)
    .sort((a, b) => a.line - b.line);

  // Pair high-to-low pitches with top-to-bottom voices, then apply bottom-to-top (descending line)
  // so inserting aux rows for lower voices never shifts upper voices' original line numbers!
  const count = Math.min(sorted.length, Math.max(1, groupVoices.length));
  const assignments: Array<{ voice: AstVoice; midi: number }> = [];
  if (count === 1) {
    assignments.push({ voice, midi: sorted[sorted.length - 1] });
  } else {
    const descending = [...sorted].reverse();
    for (let i = 0; i < count; i++) {
      assignments.push({ voice: groupVoices[i], midi: descending[i] });
    }
  }
  assignments.sort((a, b) => b.voice.line - a.voice.line);

  let workingText = text;
  const allOps: DocOp[] = [];
  let caretLine = caret.line;

  for (const { voice: targetVoice, midi } of assignments) {
    const preferFlat = keyInfo.fifths < 0;
    const pitched = midiToTympPitchInKey(midi, keyInfo.fifths, preferFlat);
    const anchor = findPrecedingAnchor(targetVoice, caret.col);
    const octSyms = solveTympOctaveSyms(
      pitched.degree,
      pitched.octave,
      keyInfo.fifths,
      targetVoice.octaveBase || 4,
      anchor
    );

    let vLine = targetVoice.line;
    const aboveLines = [...targetVoice.auxAboveLines];
    const bareBelowLines = targetVoice.auxBelowLines.filter((ln) => isBareBelowAuxLine(ast, targetVoice, ln));
    const canCreateBelow = canVoiceHaveBareBelowAux(ast, targetVoice);

    // 1. Write the note digit on the voice row
    const digitOp: DocOp = {
      kind: 'set_music_char',
      line: vLine,
      col: caret.col,
      char: String(pitched.degree),
      headWidth,
    };
    allOps.push(digitOp);
    workingText = applyTransactionText(workingText, [digitOp]);

    // 2. Place each required octave (`'`/`.`) and accidental (`+`/`-`) mark, updating local line tracking on any insert
    const placeSym = (sym: "'" | '.' | '+' | '-', preferBelow: boolean) => {
      const { lines } = splitDocLines(workingText);
      const candidates = preferBelow ? [...bareBelowLines, ...aboveLines] : [...aboveLines, ...bareBelowLines];
      for (const ln of candidates) {
        if (isInsidePipeSpan(ast, ln, caret.col)) continue;
        const ch = musicCharAt(lines, ln, caret.col);
        if (ch === '' || ch === ' ') {
          const op: DocOp = { kind: 'set_music_char', line: ln, col: caret.col, char: sym, headWidth };
          allOps.push(op);
          workingText = applyTransactionText(workingText, [op]);
          return;
        }
      }

      // Need a new aux row
      const hasBars = lines.some((l) => l.includes('||'));
      const blankRow = hasBars ? ' '.repeat(headWidth) + '||' : '';
      const insertBelow = preferBelow && canCreateBelow && bareBelowLines.length === 0;
      const insertedAt = insertBelow
        ? vLine + 1
        : aboveLines.length > 0
          ? Math.min(...aboveLines)
          : vLine;

      const insOps: DocOp[] = [
        ...buildLineRefShiftOps(lines, insertedAt, +1),
        { kind: 'insert_line', line: insertedAt, text: blankRow },
        { kind: 'set_music_char', line: insertedAt, col: caret.col, char: sym, headWidth },
      ];
      allOps.push(...insOps);
      workingText = applyTransactionText(workingText, insOps);

      // Shift local line indices for subsequent symbols on this same voice & caret
      if (insertedAt <= vLine) vLine++;
      if (insertedAt <= caretLine) caretLine++;
      for (let i = 0; i < aboveLines.length; i++) {
        if (aboveLines[i] >= insertedAt) aboveLines[i]++;
      }
      for (let i = 0; i < bareBelowLines.length; i++) {
        if (bareBelowLines[i] >= insertedAt) bareBelowLines[i]++;
      }
      if (insertBelow) bareBelowLines.push(insertedAt);
      else aboveLines.unshift(insertedAt);
    };

    for (const sym of octSyms) placeSym(sym, false);
    if (pitched.acc) placeSym(pitched.acc, true);
  }

  return {
    label: sorted.length > 1 ? `MIDI 和弦录入 (${sorted.length} 音)` : 'MIDI 步进录入',
    ops: allOps,
    prevCaret: caret,
    nextCaret: { line: caretLine, col: caret.col + Math.max(1, stepCols) },
  };
}

/**
 * Browser WebMIDI controller with 60ms chord-cluster window.
 */
export class WebMidiStepController {
  private access: MIDIAccess | null = null;
  private listeners = new Set<(notes: number[], velocity: number) => void>();
  private deviceListeners = new Set<(devices: MidiDeviceInfo[]) => void>();
  private clusterBuf: number[] = [];
  private clusterVel = 90;
  private clusterTimer: ReturnType<typeof setTimeout> | null = null;
  private chordWindowMs = 60;

  isSupported(): boolean {
    return typeof navigator !== 'undefined' && typeof navigator.requestMIDIAccess === 'function';
  }

  async connect(): Promise<MidiDeviceInfo[]> {
    if (!this.isSupported()) return [];
    if (!this.access) {
      this.access = await navigator.requestMIDIAccess({ sysex: false });
      this.access.onstatechange = () => {
        this.bindInputs();
        this.emitDevices();
      };
    }
    this.bindInputs();
    const devs = this.listDevices();
    this.emitDevices();
    return devs;
  }

  disconnect(): void {
    if (this.clusterTimer) {
      clearTimeout(this.clusterTimer);
      this.clusterTimer = null;
    }
    if (this.access) {
      for (const input of this.access.inputs.values()) {
        input.onmidimessage = null;
      }
      this.access.onstatechange = null;
      this.access = null;
    }
    this.emitDevices();
  }

  listDevices(): MidiDeviceInfo[] {
    if (!this.access) return [];
    const out: MidiDeviceInfo[] = [];
    for (const input of this.access.inputs.values()) {
      out.push({
        id: input.id,
        name: input.name || 'MIDI Keyboard',
        manufacturer: input.manufacturer || '',
        state: input.state,
      });
    }
    return out;
  }

  onNoteCluster(cb: (notes: number[], velocity: number) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  onDevicesChange(cb: (devices: MidiDeviceInfo[]) => void): () => void {
    this.deviceListeners.add(cb);
    return () => this.deviceListeners.delete(cb);
  }

  private emitDevices(): void {
    const devs = this.listDevices();
    this.deviceListeners.forEach((fn) => fn(devs));
  }

  private bindInputs(): void {
    if (!this.access) return;
    for (const input of this.access.inputs.values()) {
      input.onmidimessage = (ev: MIDIMessageEvent) => {
        const data = ev.data;
        if (!data || data.length < 3) return;
        const status = data[0] & 0xf0;
        const midi = data[1];
        const vel = data[2];
        // Note On with vel > 0
        if (status === 0x90 && vel > 0) {
          this.clusterBuf.push(midi);
          this.clusterVel = vel;
          if (this.clusterTimer) clearTimeout(this.clusterTimer);
          this.clusterTimer = setTimeout(() => {
            const notes = [...this.clusterBuf];
            const v = this.clusterVel;
            this.clusterBuf = [];
            this.clusterTimer = null;
            if (notes.length > 0) {
              this.listeners.forEach((fn) => fn(notes, v));
            }
          }, this.chordWindowMs);
        }
      };
    }
  }
}

export const webMidiController = new WebMidiStepController();
