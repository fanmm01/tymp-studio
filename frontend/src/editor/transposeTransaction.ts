/**
 * Atomic, lossless transposition transaction engine for `.tymp` scores.
 * Supports selection, single-voice, or whole-work transposition by semitones or target key,
 * preserving column alignment, progressive `.tymp` §11 octave anchors, tuplets, lyrics, and directives,
 * with optional `|=Key` (both `sp.head` & `sp.music`) & `chords:` sync.
 */
import type { AstResponse, AstVoice } from '../api/types';
import {
  canVoiceHaveBareBelowAux,
  isAccidentalAuxSym,
  isBareBelowAuxLine,
  isInsidePipeSpan,
  isOctaveAuxSym,
  keyRootAlter,
  noteSourceCol,
} from './auxTransaction';
import {
  buildLineRefShiftOps,
  detectHeadWidth,
  splitDocLines,
  splitHeadMusic,
  type Caret,
  type DocOp,
  type Transaction,
} from './documentModel';
import type { SelectionRange } from './selectionModel';

export type TransposeScope = 'selection' | 'voice' | 'work';

export interface TransposeOptions {
  scope: TransposeScope;
  semitones: number;
  /** When true on whole-work transpose, shifts `|=Key` directives & chords while keeping written Jianpu digits intact. */
  shiftKeySignature?: boolean;
  /** Also transpose `chords:` symbols in the affected groups/columns. */
  transposeChords?: boolean;
  /** Prefer flat spellings (`b2/b3/b5/b6/b7`) over sharp spellings (`#1/#2/#4/#5/#6`). */
  preferFlat?: boolean;
}

export interface TransposeResult {
  transaction: Transaction | null;
  changedNotes: number;
  changedChords: number;
  changedKeys: number;
  reason?: string;
}

const STEP_NAMES = ['C', 'D', 'E', 'F', 'G', 'A', 'B'] as const;
const STEP_SEMI: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const FIFTHS_TO_ROOT_IDX: Record<number, number> = {
  '-7': 0, '-6': 4, '-5': 1, '-4': 5, '-3': 2, '-2': 6, '-1': 3,
  0: 0, 1: 4, 2: 1, 3: 5, 4: 2, 5: 6, 6: 3, 7: 0,
};

/** Exact C99 `core/tympUtils.c` §11 progressive octave table (kOctDeg). */
const OCT_DEG_TABLE: ReadonlyArray<{ plain: number; dot: number; star: number }> = [
  { plain: 0, dot: 0, star: 0 },
  { plain: 0, dot: -8, star: +8 },
  { plain: +2, dot: -7, star: +9 },
  { plain: +3, dot: -6, star: +3 },
  { plain: +4, dot: -5, star: +4 },
  { plain: +5, dot: -4, star: +5 },
  { plain: -3, dot: -3, star: +6 },
  { plain: -2, dot: -9, star: +7 },
];

function octDegValue(N: number, prevSolm: number, sym: 0 | 1 | 2): number {
  if (N === 4 && prevSolm >= 6) return sym === 1 ? -5 : sym === 2 ? +4 : -5;
  if (N === 5 && !(prevSolm >= 2 && prevSolm <= 4)) return sym === 1 ? -4 : sym === 2 ? +5 : -4;
  const r = OCT_DEG_TABLE[N] ?? OCT_DEG_TABLE[0];
  return sym === 1 ? r.dot : sym === 2 ? r.star : r.plain;
}

function stepToIndex(step: string): number {
  const idx = STEP_NAMES.indexOf((step || 'C').toUpperCase() as (typeof STEP_NAMES)[number]);
  return idx >= 0 ? idx : 0;
}

export interface TympOctaveAnchor {
  step: string;
  octave: number;
}

/**
 * Maps an absolute MIDI pitch to exact `.tymp` movable-do `(degree, acc, step, alter, octave)`
 * under key signature `fifths`.
 */
export function midiToTympPitchInKey(
  midi: number,
  fifths: number,
  preferFlat: boolean
): { degree: number; acc: '+' | '-' | ''; step: string; alter: number; octave: number } {
  const clamped = Math.max(12, Math.min(119, Math.round(midi)));
  const clampedFifths = Math.max(-7, Math.min(7, Math.trunc(fifths)));
  const tonicPc = ((clampedFifths * 7) % 12 + 12) % 12;
  const pcInKey = ((clamped - tonicPc) % 12 + 12) % 12;
  const { degree, acc } = pitchClassToDegreeAcc(pcInKey, preferFlat);
  const rootIdx = FIFTHS_TO_ROOT_IDX[clampedFifths] ?? 0;
  const stepIdx = (rootIdx + degree - 1) % 7;
  const step = STEP_NAMES[stepIdx];
  const alter = keyRootAlter(clampedFifths, step) + (acc === '+' ? 1 : acc === '-' ? -1 : 0);
  const octave = Math.round((clamped - STEP_SEMI[step] - alter) / 12) - 1;
  return { degree, acc, step, alter, octave: Math.max(0, Math.min(9, octave)) };
}

/**
 * Exact inverse of `core/tympUtils.c` `octave_lookup` + `tymp2musicXML.c` aux mark stacking.
 * Returns the minimal sequence of `'` or `.` marks (never `*`, which C99 parses as +1)
 * that resolves `degree` to `targetOctave` from `anchor` (or `voiceOctaveBase` on the first note).
 */
export function solveTympOctaveSyms(
  degree: number,
  targetOctave: number,
  fifths: number,
  voiceOctaveBase: number,
  anchor: TympOctaveAnchor | null
): Array<"'" | '.'> {
  if (!anchor) {
    const diff = targetOctave - (voiceOctaveBase || 4);
    if (diff > 0) return Array(Math.min(4, diff)).fill("'");
    if (diff < 0) return Array(Math.min(4, -diff)).fill('.');
    return [];
  }

  const clampedFifths = Math.max(-7, Math.min(7, Math.trunc(fifths)));
  const rootIdx = FIFTHS_TO_ROOT_IDX[clampedFifths] ?? 0;
  const prevIdx = stepToIndex(anchor.step);
  const prevSolm = ((prevIdx - rootIdx + 7) % 7) + 1;
  const prevSci = 7 * anchor.octave + prevIdx;
  const d = ((degree - 1) % 7 + 7) % 7 + 1;
  const N = ((d - prevSolm + 7) % 7) + 1;

  const baseOctFor = (sym: 0 | 1 | 2): number => {
    const val = octDegValue(N, prevSolm, sym);
    const steps = val > 0 ? val - 1 : val < 0 ? val + 1 : 0;
    const pos = prevSci + steps;
    return pos >= 0 ? Math.floor(pos / 7) : -Math.floor((-pos + 6) / 7);
  };

  const oct0 = baseOctFor(0);
  if (targetOctave === oct0) return [];

  const oct2 = baseOctFor(2); // single `'` (src_sym = 2)
  const oct1 = baseOctFor(1); // single `.` (src_sym = 1)

  const candidates: Array<Array<"'" | '.'>> = [];
  if (targetOctave >= oct2) {
    const count = Math.min(4, 1 + (targetOctave - oct2));
    candidates.push(Array(count).fill("'"));
  }
  if (targetOctave <= oct1) {
    const count = Math.min(4, 1 + (oct1 - targetOctave));
    candidates.push(Array(count).fill('.'));
  }
  if (candidates.length === 0) {
    // Fallback if targetOctave lies strictly between oct1 and oct2 (rare): pick closest signed shift
    const diff = targetOctave - oct0;
    if (diff > 0) return Array(Math.min(4, diff)).fill("'");
    if (diff < 0) return Array(Math.min(4, -diff)).fill('.');
    return [];
  }
  candidates.sort((a, b) => a.length - b.length);
  return candidates[0];
}

const SHARP_KEY_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLAT_KEY_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

const KEY_TO_PC: Record<string, number> = {
  C: 0, 'B#': 0, '#B': 0,
  'C#': 1, '#C': 1, Db: 1, bD: 1,
  D: 2,
  'D#': 3, '#D': 3, Eb: 3, bE: 3,
  E: 4, Fb: 4, bF: 4,
  F: 5, 'E#': 5, '#E': 5,
  'F#': 6, '#F': 6, Gb: 6, bG: 6,
  G: 7,
  'G#': 8, '#G': 8, Ab: 8, bA: 8,
  A: 9,
  'A#': 10, '#A': 10, Bb: 10, bB: 10,
  B: 11, Cb: 11, bC: 11,
};

export const TARGET_KEY_OPTIONS = [
  'C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B',
] as const;

export function keyNameToPitchClass(keyName: string): number | null {
  const clean = (keyName || '').trim().replace(/m(in)?$/i, '');
  if (clean in KEY_TO_PC) return KEY_TO_PC[clean];
  return null;
}

export function transposePitchName(
  root: string,
  semitones: number,
  preferFlat = false,
  tympPrefixStyle = false
): string {
  const pc = keyNameToPitchClass(root);
  if (pc === null) return root;
  const nextPc = ((pc + semitones) % 12 + 12) % 12;
  const name = preferFlat ? FLAT_KEY_NAMES[nextPc] : SHARP_KEY_NAMES[nextPc];
  if (tympPrefixStyle && name.length === 2) {
    return name[1] === '#' ? `#${name[0]}` : name;
  }
  return name;
}

function transposeChordPitch(root: string, semitones: number, preferFlat: boolean): string {
  const pc = keyNameToPitchClass(root);
  if (pc === null) return root;
  const nextPc = ((pc + semitones) % 12 + 12) % 12;
  const name = preferFlat ? FLAT_KEY_NAMES[nextPc] : SHARP_KEY_NAMES[nextPc];
  const usedPrefix = /^[#b][A-G]$/.test(root);
  if (usedPrefix && name.length === 2) {
    return `${name[1]}${name[0]}`;
  }
  return name;
}

/** Transposes a single chord symbol token (e.g. `F#m7b5/C#`, `BbMaj9`, `bAmaj_46`, `#Fmin/C#`, `N.C.`) by `semitones`. */
export function transposeChordSymbol(symbol: string, semitones: number, preferFlat = false): string {
  const s = symbol.trim();
  if (!s || /^(N\.?C\.?|NC|-|\/)$/i.test(s)) return symbol;
  const m = /^([#b]?[A-G][#b]?)([^/]*)(?:\/([#b]?[A-G][#b]?))?$/.exec(s);
  if (!m) return symbol;
  // Avoid matching invalid double accidentals like `#A#`
  if (m[1].length > 2 || (m[3] && m[3].length > 2)) return symbol;
  const nextRoot = transposeChordPitch(m[1], semitones, preferFlat);
  const suffix = m[2] || '';
  const nextBass = m[3] ? `/${transposeChordPitch(m[3], semitones, preferFlat)}` : '';
  return `${nextRoot}${suffix}${nextBass}`;
}

/** Transposes all chord symbols on a `chords:` line while preserving starting column alignment. */
export function transposeChordsMusicRow(
  music: string,
  semitones: number,
  preferFlat: boolean,
  minCol = 0,
  maxCol = Number.POSITIVE_INFINITY
): { music: string; count: number } {
  const tokens: Array<{ start: number; end: number; text: string }> = [];
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(music)) !== null) {
    tokens.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
  }
  if (tokens.length === 0) return { music, count: 0 };

  let count = 0;
  let out = '';
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const inRange = tok.start >= minCol && tok.start <= maxCol;
    const replaced = inRange ? transposeChordSymbol(tok.text, semitones, preferFlat) : tok.text;
    if (replaced !== tok.text) count++;
    if (out.length < tok.start) {
      out += ' '.repeat(tok.start - out.length);
    } else if (out.length > tok.start && i > 0) {
      out += ' ';
    }
    out += replaced;
  }
  return { music: out, count };
}

function pitchClassToDegreeAcc(pc: number, preferFlat: boolean): { degree: number; acc: '+' | '-' | '' } {
  switch (((pc % 12) + 12) % 12) {
    case 0: return { degree: 1, acc: '' };
    case 1: return preferFlat ? { degree: 2, acc: '-' } : { degree: 1, acc: '+' };
    case 2: return { degree: 2, acc: '' };
    case 3: return preferFlat ? { degree: 3, acc: '-' } : { degree: 2, acc: '+' };
    case 4: return { degree: 3, acc: '' };
    case 5: return { degree: 4, acc: '' };
    case 6: return preferFlat ? { degree: 5, acc: '-' } : { degree: 4, acc: '+' };
    case 7: return { degree: 5, acc: '' };
    case 8: return preferFlat ? { degree: 6, acc: '-' } : { degree: 5, acc: '+' };
    case 9: return { degree: 6, acc: '' };
    case 10: return preferFlat ? { degree: 7, acc: '-' } : { degree: 6, acc: '+' };
    case 11: return { degree: 7, acc: '' };
    default: return { degree: 1, acc: '' };
  }
}

function activeFifthsAtCol(ast: AstResponse, workIdx: number, col: number): number {
  const segs = (ast.timeSegs ?? [])
    .filter((s) => s.work === workIdx)
    .sort((a, b) => a.startCol - b.startCol);
  let fifths = segs[0]?.fifths ?? 0;
  for (const s of segs) {
    if (s.startCol <= col) fifths = s.fifths;
    else break;
  }
  return fifths;
}

function setCharAt(chars: string[], col: number, ch: string): void {
  while (chars.length <= col) chars.push(' ');
  chars[col] = ch;
}

/** Replaces `|=Key` tokens in a music zone while preserving downstream column alignment by absorbing/padding spaces. */
function replaceKeysPreservingCols(
  music: string,
  semitones: number,
  preferFlat: boolean
): { text: string; count: number } {
  const keyRe = /\|=([#b]?[A-Ga-g][#b]?)(m?)/g;
  const matches: Array<{ index: number; len: number; replacement: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = keyRe.exec(music)) !== null) {
    const kRaw = m[1];
    const minorFlag = m[2] || '';
    const up = kRaw.replace(/^([#b])([A-Ga-g])$/, (_, a, l) => `${l.toUpperCase()}${a}`);
    const normKey = up.length >= 1 ? up[0].toUpperCase() + up.slice(1) : kRaw;
    const shifted = transposePitchName(normKey, semitones, preferFlat, true);
    matches.push({ index: m.index, len: m[0].length, replacement: `|=${shifted}${minorFlag}` });
  }
  if (matches.length === 0) return { text: music, count: 0 };

  let out = music;
  for (let i = matches.length - 1; i >= 0; i--) {
    const item = matches[i];
    const end = item.index + item.len;
    const delta = item.replacement.length - item.len;
    if (delta > 0) {
      let availSpaces = 0;
      while (availSpaces < delta && end + availSpaces < out.length && out[end + availSpaces] === ' ') {
        availSpaces++;
      }
      out = out.slice(0, item.index) + item.replacement + out.slice(end + availSpaces);
    } else if (delta < 0) {
      out = out.slice(0, item.index) + item.replacement + ' '.repeat(-delta) + out.slice(end);
    } else {
      out = out.slice(0, item.index) + item.replacement + out.slice(end);
    }
  }
  return { text: out, count: matches.length };
}

interface PendingAuxRow {
  insertBeforeLine: number; // 1-based original line index where new row is inserted
  chars: string[];
}

/**
 * Computes an atomic lossless transposition `Transaction`.
 */
export function buildTransposeTransaction(
  text: string,
  ast: AstResponse | null,
  caret: Caret,
  selection: SelectionRange | null,
  opts: TransposeOptions
): TransposeResult {
  const semitones = Math.trunc(opts.semitones);
  if (!ast || semitones === 0) {
    return { transaction: null, changedNotes: 0, changedChords: 0, changedKeys: 0, reason: '移调半音数为 0' };
  }

  const parsed = splitDocLines(text);
  const lines = parsed.lines;
  const headWidth = detectHeadWidth(lines, ast.headWidth || 64);

  const curRow = ast.rows.find((r) => r.line === caret.line);
  const curVoice =
    ast.voices.find((v) => v.line === caret.line) ??
    (curRow && curRow.ownerVoiceIdx >= 0 ? ast.voices[curRow.ownerVoiceIdx] : undefined);
  const curGrp = curRow ? ast.groups.find((g) => g.index === curRow.groupIdx) : undefined;
  const workIdx = curVoice?.workIdx ?? curGrp?.work ?? 0;

  const normSel =
    opts.scope === 'selection' && selection
      ? {
          minLine: selection.line,
          maxLine: selection.line,
          minCol: Math.min(selection.colStart, selection.colEnd),
          maxCol: Math.max(selection.colStart, selection.colEnd) - 1,
        }
      : null;
  if (opts.scope === 'selection' && !normSel) {
    return { transaction: null, changedNotes: 0, changedChords: 0, changedKeys: 0, reason: '当前没有活动选区' };
  }

  const targetVoices: AstVoice[] = ast.voices.filter((v) => {
    if (v.kind !== 0 || v.workIdx !== workIdx) return false;
    if (opts.scope === 'voice') return curVoice ? v.line === curVoice.line : false;
    if (opts.scope === 'selection' && normSel) {
      return v.line >= normSel.minLine && v.line <= normSel.maxLine;
    }
    return true;
  });

  const minCol = normSel ? normSel.minCol : 0;
  const maxCol = normSel ? normSel.maxCol : Number.POSITIVE_INFINITY;
  const firstFifths = activeFifthsAtCol(ast, workIdx, minCol);
  const preferFlat = opts.preferFlat ?? (firstFifths < 0 || semitones < 0);

  // Mutable working copy per original 1-based line
  const lineMeta = new Map<number, { head: string; hasBar: boolean; chars: string[]; dirty: boolean }>();
  const getMutableLine = (lineNo: number) => {
    let entry = lineMeta.get(lineNo);
    if (!entry) {
      const raw = lines[lineNo - 1] ?? '';
      const sp = splitHeadMusic(raw);
      entry = { head: sp.head, hasBar: sp.hasBar, chars: sp.music.split(''), dirty: false };
      lineMeta.set(lineNo, entry);
    }
    return entry;
  };
  const pendingAuxRows: PendingAuxRow[] = [];

  let changedNotes = 0;
  let changedChords = 0;
  let changedKeys = 0;

  // Mode A: Whole-work key-signature shift (keeps Jianpu movable-do digits readable!)
  if (opts.scope === 'work' && opts.shiftKeySignature) {
    const workGroups = ast.groups.filter((g) => g.work === workIdx);
    const workLineSet = new Set<number>();
    for (const g of workGroups) {
      for (let ln = g.headLine; ln <= g.tailLine; ln++) workLineSet.add(ln);
    }
    const keyReHead = /\|=([#b]?[A-Ga-g][#b]?)(m?)/g;
    for (const ln of workLineSet) {
      const raw = lines[ln - 1] ?? '';
      if (!raw.includes('|=')) continue;
      const sp = splitHeadMusic(raw);

      // 1. Rewrite `|=Key` in `sp.head` (standard `.tymp` `{ |4/4 |=C |vb120 ... }||` header!)
      if (sp.hasBar && sp.head.includes('|=')) {
        const nextHeadRaw = sp.head.replace(keyReHead, (_all, kRaw: string, minorFlag: string) => {
          const up = kRaw.replace(/^([#b])([A-Ga-g])$/, (_, a, l) => `${l.toUpperCase()}${a}`);
          const normKey = up.length >= 1 ? up[0].toUpperCase() + up.slice(1) : kRaw;
          const shifted = transposePitchName(normKey, semitones, preferFlat, true);
          changedKeys++;
          return `|=${shifted}${minorFlag || ''}`;
        });
        if (nextHeadRaw !== sp.head) {
          const entry = getMutableLine(ln);
          // Re-align head padding to headWidth when possible without clipping `{...}`
          const trimmedHead = nextHeadRaw.trimEnd();
          entry.head = trimmedHead.length < headWidth ? trimmedHead + ' '.repeat(headWidth - trimmedHead.length) : trimmedHead;
          entry.dirty = true;
        }
      }

      // 2. Rewrite mid-piece `|=Key` in `sp.music` while preserving downstream column positions
      if (sp.music.includes('|=')) {
        const res = replaceKeysPreservingCols(sp.music, semitones, preferFlat);
        if (res.count > 0) {
          const entry = getMutableLine(ln);
          entry.chars = res.text.split('');
          entry.dirty = true;
          changedKeys += res.count;
        }
      }
    }

    // If no `|=` existed anywhere in the work, inject `|=<NewKey>` inside `{ ... }` in `sp.head`
    if (changedKeys === 0 && workGroups.length > 0) {
      const baseKey =
        firstFifths === 0
          ? 'C'
          : transposePitchName('C', ((firstFifths * 7) % 12 + 12) % 12, firstFifths < 0);
      const newKey = transposePitchName(baseKey, semitones, preferFlat, true);
      const headLn = workGroups[0].headLine;
      const entry = getMutableLine(headLn);
      const closeBrace = entry.head.lastIndexOf('}');
      if (entry.hasBar && closeBrace >= 0) {
        const injected = entry.head.slice(0, closeBrace).trimEnd() + ` |=${newKey}}`;
        entry.head = injected.length < headWidth ? injected + ' '.repeat(headWidth - injected.length) : injected;
        entry.dirty = true;
        changedKeys = 1;
      } else {
        // Fallback: insert at col 0 of music without shifting downstream directives (only consume leading spaces)
        const token = `|=${newKey}`;
        const curMusic = entry.chars.join('');
        let leadSpaces = 0;
        while (leadSpaces < curMusic.length && curMusic[leadSpaces] === ' ') leadSpaces++;
        const consume = Math.min(leadSpaces, token.length + 1);
        const sep = consume === token.length ? ' ' : '';
        entry.chars = (token + sep + curMusic.slice(consume)).split('');
        entry.dirty = true;
        changedKeys = 1;
      }
    }

    // If pure octave component exists (e.g., ±12 or ±14), shift written octaves if |semitones| >= 12
    const extraOctShift = semitones >= 0 ? Math.floor(semitones / 12) : Math.ceil(semitones / 12);
    if (extraOctShift !== 0) {
      for (const v of targetVoices) {
        changedNotes += shiftVoiceWrittenNotes(
          ast,
          v,
          extraOctShift * 12,
          minCol,
          maxCol,
          preferFlat,
          getMutableLine,
          pendingAuxRows
        );
      }
    }
  } else {
    // Mode B: Written-note lossless pitch shift (selection / voice / work without key-sig shift)
    for (const v of targetVoices) {
      changedNotes += shiftVoiceWrittenNotes(
        ast,
        v,
        semitones,
        minCol,
        maxCol,
        preferFlat,
        getMutableLine,
        pendingAuxRows
      );
    }
  }

  // Optional chord track transposition
  if (opts.transposeChords) {
    const targetGroups = new Set<number>(targetVoices.map((v) => v.groupIdx));
    if (opts.scope === 'work') {
      for (const g of ast.groups) {
        if (g.work === workIdx) targetGroups.add(g.index);
      }
    }
    for (const row of ast.rows) {
      if (row.role !== 'chord') continue;
      if (!targetGroups.has(row.groupIdx)) continue;
      const entry = getMutableLine(row.line);
      const res = transposeChordsMusicRow(entry.chars.join(''), semitones, preferFlat, minCol, maxCol);
      if (res.count > 0) {
        entry.chars = res.music.split('');
        entry.dirty = true;
        changedChords += res.count;
      }
    }
  }

  const ops: DocOp[] = [];
  for (const [lineNo, entry] of lineMeta.entries()) {
    if (!entry.dirty) continue;
    const trimmedMusic = entry.chars.join('').replace(/\s+$/, '');
    const fullLine = entry.hasBar
      ? (entry.head.length < headWidth ? entry.head + ' '.repeat(headWidth - entry.head.length) : entry.head) + '||' + trimmedMusic
      : trimmedMusic;
    ops.push({ kind: 'set_line', line: lineNo, text: fullLine });
  }

  // Append dynamically-created aux rows bottom-to-top so earlier line numbers stay invariant & `@lN` refs shift accurately
  let caretLineShift = 0;
  if (pendingAuxRows.length > 0) {
    const hasBars = lines.some((l) => l.includes('||'));
    const sortedRows = [...pendingAuxRows].sort((a, b) => b.insertBeforeLine - a.insertBeforeLine);
    // Simulate working lines for accurate `@lN` shift op computation
    const simLines = [...lines];
    for (const op of ops) {
      if (op.kind === 'set_line') simLines[op.line - 1] = op.text;
    }
    for (const row of sortedRows) {
      const music = row.chars.join('').replace(/\s+$/, '');
      const fullLine = hasBars ? ' '.repeat(headWidth) + '||' + music : music;
      const shiftOps = buildLineRefShiftOps(simLines, row.insertBeforeLine, +1);
      ops.push(...shiftOps);
      ops.push({ kind: 'insert_line', line: row.insertBeforeLine, text: fullLine });
      // Update simLines mirror
      for (const sop of shiftOps) {
        if (sop.kind === 'set_line') simLines[sop.line - 1] = sop.text;
      }
      simLines.splice(row.insertBeforeLine - 1, 0, fullLine);
      if (row.insertBeforeLine <= caret.line) caretLineShift++;
    }
  }

  if (ops.length === 0) {
    return { transaction: null, changedNotes: 0, changedChords: 0, changedKeys: 0, reason: '选定范围内没有可移调的音符、调号或和弦' };
  }

  const dirLabel = semitones > 0 ? `+${semitones}` : `${semitones}`;
  const scopeLabel = opts.scope === 'selection' ? '选区' : opts.scope === 'voice' ? '当前声部' : '全曲';
  return {
    changedNotes,
    changedChords,
    changedKeys,
    transaction: {
      label: `移调 (${scopeLabel} ${dirLabel} 半音)`,
      ops,
      prevCaret: caret,
      nextCaret: { line: caret.line + caretLineShift, col: caret.col },
      toast: `已移调 ${dirLabel} 半音（音符 ${changedNotes} · 调号 ${changedKeys} · 和弦 ${changedChords}）`,
    },
  };
}

function isInlineNoteSuffix(ch: string): boolean {
  return ch === '+' || ch === '-' || ch === '~' || ch === "'" || ch === '*' || ch === '.';
}

function shiftVoiceWrittenNotes(
  ast: AstResponse,
  voice: AstVoice,
  semitones: number,
  minCol: number,
  maxCol: number,
  preferFlat: boolean,
  getMutableLine: (lineNo: number) => { head: string; hasBar: boolean; chars: string[]; dirty: boolean },
  pendingAuxRows: PendingAuxRow[]
): number {
  const voiceEntry = getMutableLine(voice.line);
  const aboveLines = [...voice.auxAboveLines];
  const bareBelowLines = voice.auxBelowLines.filter((ln) => isBareBelowAuxLine(ast, voice, ln));
  const allAuxLines = [...aboveLines, ...bareBelowLines];

  // Dynamically created extra aux rows scoped to THIS voice so stacked marks (`'`, `'`, `+`) never overwrite each other
  const extraAboveRows: PendingAuxRow[] = [];
  const extraBelowRows: PendingAuxRow[] = [];
  const canCreateBelow = canVoiceHaveBareBelowAux(ast, voice) && bareBelowLines.length === 0;
  const aboveInsertLine = aboveLines.length > 0 ? Math.min(...aboveLines) : voice.line;
  const belowInsertLine = voice.line + 1;

  const placeSymbol = (sc: number, sym: string, preferBelow: boolean) => {
    const existingOrder = preferBelow ? [...bareBelowLines, ...aboveLines] : [...aboveLines, ...bareBelowLines];
    for (const ln of existingOrder) {
      if (isInsidePipeSpan(ast, ln, sc)) continue;
      const aEntry = getMutableLine(ln);
      const cur = sc < aEntry.chars.length ? aEntry.chars[sc] : ' ';
      if (cur === ' ' || cur === '') {
        setCharAt(aEntry.chars, sc, sym);
        aEntry.dirty = true;
        return;
      }
    }
    const extraOrder = preferBelow ? [...extraBelowRows, ...extraAboveRows] : [...extraAboveRows, ...extraBelowRows];
    for (const row of extraOrder) {
      const cur = sc < row.chars.length ? row.chars[sc] : ' ';
      if (cur === ' ' || cur === '') {
        setCharAt(row.chars, sc, sym);
        return;
      }
    }
    // Allocate a brand-new aux row rather than overwriting an existing symbol or corrupting inline spacing
    const newRow: PendingAuxRow = {
      insertBeforeLine: preferBelow && canCreateBelow && extraBelowRows.length === 0 ? belowInsertLine : aboveInsertLine,
      chars: [],
    };
    setCharAt(newRow.chars, sc, sym);
    if (newRow.insertBeforeLine === belowInsertLine) {
      extraBelowRows.push(newRow);
    } else {
      extraAboveRows.push(newRow);
    }
    pendingAuxRows.push(newRow);
  };

  const clearNoteMarksAt = (sc: number) => {
    // Clear existing octave & accidental aux marks at `sc` (skipping `|...` pipe spans)
    for (const auxLn of allAuxLines) {
      if (isInsidePipeSpan(ast, auxLn, sc)) continue;
      const aEntry = getMutableLine(auxLn);
      if (sc < aEntry.chars.length) {
        const ch = aEntry.chars[sc];
        if (isOctaveAuxSym(ch as never) || isAccidentalAuxSym(ch as never)) {
          aEntry.chars[sc] = ' ';
          aEntry.dirty = true;
        }
      }
    }
    // Clear any inline suffixes (`+`, `-`, `~`, `'`, `*`, `.`) immediately after the digit on the voice row
    let k = sc + 1;
    while (k < voiceEntry.chars.length && isInlineNoteSuffix(voiceEntry.chars[k])) {
      if (isInsidePipeSpan(ast, voice.line, k)) break;
      voiceEntry.chars[k] = ' ';
      voiceEntry.dirty = true;
      k++;
    }
  };

  const sortedNotes = [...voice.notes].sort((a, b) => {
    const ca = noteSourceCol(a);
    const cb = noteSourceCol(b);
    return ca !== cb ? ca - cb : a.col - b.col;
  });

  let changed = 0;
  let anchor: TympOctaveAnchor | null = null;
  let anchorShifted = false;
  const visitedCols = new Set<number>();

  for (const n of sortedNotes) {
    if (n.isRest || n.midi <= 0 || n.degree < 1 || n.degree > 8) continue;
    const sc = noteSourceCol(n);
    if (sc < 0 || visitedCols.has(sc)) continue;

    const existingCh = sc < voiceEntry.chars.length ? voiceEntry.chars[sc] : '';
    const isDirectDigit = existingCh >= '1' && existingCh <= '8' && !isInsidePipeSpan(ast, voice.line, sc);
    const inRange = sc >= minCol && sc <= maxCol;

    if (!inRange) {
      // If a selection transposition shifted the preceding anchor, re-anchor the very first
      // post-selection note so the rest of the score outside the selection keeps its exact pitch!
      if (anchorShifted && isDirectDigit && anchor) {
        visitedCols.add(sc);
        const fifths = activeFifthsAtCol(ast, voice.workIdx, n.col);
        const existingDelta = n.alter - keyRootAlter(fifths, n.step);
        clearNoteMarksAt(sc);
        if (existingCh === '8') setCharAt(voiceEntry.chars, sc, '1');
        const effDeg = n.degree === 8 ? 1 : n.degree;
        const octSyms = solveTympOctaveSyms(effDeg, n.octave, fifths, voice.octaveBase || 4, anchor);
        for (const sym of octSyms) placeSymbol(sc, sym, false);
        if (existingDelta > 0) {
          for (let i = 0; i < Math.min(2, existingDelta); i++) placeSymbol(sc, '+', true);
        } else if (existingDelta < 0) {
          for (let i = 0; i < Math.min(2, -existingDelta); i++) placeSymbol(sc, '-', true);
        }
        anchorShifted = false;
      }
      anchor = { step: n.step, octave: n.octave };
      continue;
    }

    if (!isDirectDigit) {
      anchor = { step: n.step, octave: n.octave };
      continue;
    }
    visitedCols.add(sc);

    const fifths = activeFifthsAtCol(ast, voice.workIdx, n.col);
    const targetMidi = Math.max(21, Math.min(108, n.midi + semitones));
    const pitched = midiToTympPitchInKey(targetMidi, fifths, preferFlat);

    // 1. Update digit on voice row
    setCharAt(voiceEntry.chars, sc, String(pitched.degree));
    voiceEntry.dirty = true;

    // 2. Clear previous aux & inline marks safely
    clearNoteMarksAt(sc);

    // 3. Solve exact progressive `.tymp` octave symbols relative to `anchor`
    const octSyms = solveTympOctaveSyms(pitched.degree, pitched.octave, fifths, voice.octaveBase || 4, anchor);
    for (const sym of octSyms) {
      placeSymbol(sc, sym, false);
    }

    // 4. Place new accidental symbol (`+` or `-`) on aux rows (bareBelow preferred, then above)
    if (pitched.acc) {
      placeSymbol(sc, pitched.acc, true);
    }

    anchor = { step: pitched.step, octave: pitched.octave };
    anchorShifted = true;
    changed++;
  }

  return changed;
}
