import type { AstNote, AstResponse } from '../api/types';
import {
  buildLineRefShiftOps,
  detectHeadWidth,
  musicCharAt,
  splitDocLines,
  splitHeadMusic,
  type DocOp,
  type Transaction,
} from './documentModel';

export type AuxSym = '.' | "'" | '*' | '+' | '-' | '~';

export function isAuxSym(ch: string): ch is AuxSym {
  return ch === '.' || ch === "'" || ch === '*' || ch === '+' || ch === '-' || ch === '~';
}

const SHARP_ORDER = ['F', 'C', 'G', 'D', 'A', 'E', 'B'] as const;
const FLAT_ORDER = ['B', 'E', 'A', 'D', 'G', 'C', 'F'] as const;

/**
 * Returns the 0-based source column of a note in the `.tymp` text line.
 * - Normal notes: `srcCol === col`
 * - Tuplet / subdivision members (`%`, `%%`, `[...]`): exact source column of the digit
 * - Synthetic tie-continuation pieces (`extn`): `-1` (never steals caret / aux targeting)
 */
export function noteSourceCol(n: Pick<AstNote, 'col' | 'srcCol'>): number {
  return typeof n.srcCol === 'number' ? n.srcCol : n.col;
}

/**
 * Diatonic accidental (`+1`, `-1`, or `0`) implied by key signature `fifths` for pitch letter `step`.
 */
export function keyRootAlter(fifths: number, step: string): number {
  const s = (step || '').toUpperCase();
  if (fifths > 0) {
    const idx = SHARP_ORDER.indexOf(s as (typeof SHARP_ORDER)[number]);
    return idx >= 0 && idx < fifths ? 1 : 0;
  }
  if (fifths < 0) {
    const idx = FLAT_ORDER.indexOf(s as (typeof FLAT_ORDER)[number]);
    return idx >= 0 && idx < -fifths ? -1 : 0;
  }
  return 0;
}

/**
 * Movable-do Jianpu accidental symbol relative to active key signature `fifths`.
 * For scale degrees `1..8`, computes `delta = note.alter - keyRootAlter(fifths, note.step)`
 * so e.g. `6-` in A major (`F♮`, alter=0, keyRootAlter=+1) displays `♭` (`♭6`),
 * and `6-` in D♭ major (`B𝄫`, alter=-2, keyRootAlter=-1) displays `♭` (`♭6`).
 * For absolute pitch letters (`degree === 0`), preserves absolute `note.alter`.
 */
export function formatJianpuAccidental(
  note: Pick<AstNote, 'degree' | 'step' | 'alter'>,
  fifths: number
): string {
  const delta =
    note.degree >= 1 && note.degree <= 8
      ? note.alter - keyRootAlter(fifths, note.step)
      : note.alter;
  if (delta >= 2) return '𝄪';
  if (delta === 1) return '♯';
  if (delta === -1) return '♭';
  if (delta <= -2) return '𝄫';
  return '';
}

function isEventDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '1' && ch <= '8';
}

/**
 * Returns true when typing a suffix character at `col` inside `voiceMusic` is inside a
 * syntactic context that MUST remain inline (unclosed `{...}` / `[...]` / `(...)` / `"..."`,
 * immediately after `^` / `|` / `\` / `>` / `[`, or inside an inline `|...` / `\...` / `@lN` / `*l` token).
 */
export function isProtectedInlineSuffixContext(voiceMusic: string, col: number): boolean {
  if (col < 0) return true;
  const limit = Math.min(col, voiceMusic.length);
  let inQuote = false;
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  for (let i = 0; i < limit; i++) {
    const c = voiceMusic[i];
    if (c === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (inQuote) continue;
    if (c === '{') braceDepth++;
    else if (c === '}' && braceDepth > 0) braceDepth--;
    else if (c === '[') bracketDepth++;
    else if (c === ']' && bracketDepth > 0) bracketDepth--;
    else if (c === '(') parenDepth++;
    else if (c === ')' && parenDepth > 0) parenDepth--;
  }
  if (inQuote || braceDepth > 0 || bracketDepth > 0 || parenDepth > 0) return true;

  const prev = col > 0 ? (voiceMusic[col - 1] ?? '') : '';
  if (prev === '^' || prev === '|' || prev === '\\' || prev === '>' || prev === '[') {
    return true;
  }

  // Check start of contiguous non-whitespace token immediately before or containing `col`
  const scanFrom =
    col < voiceMusic.length && voiceMusic[col] !== ' ' && voiceMusic[col] !== '\t'
      ? col
      : col - 1;
  if (scanFrom >= 0 && scanFrom < voiceMusic.length && voiceMusic[scanFrom] !== ' ' && voiceMusic[scanFrom] !== '\t') {
    let tokStart = scanFrom;
    while (tokStart > 0 && voiceMusic[tokStart - 1] !== ' ' && voiceMusic[tokStart - 1] !== '\t') {
      tokStart--;
    }
    const lead = voiceMusic[tokStart];
    if (lead === '|' || lead === '\\' || lead === '@' || lead === '*') {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the target note column for EDIT-mode default aux-row suffix routing:
 * 1. Protected inline syntax context -> `-1` (fallback to inline write)
 * 2. Just typed a digit `1..8` at `caretCol - 1` -> `lastTypedNoteCol`
 * 3. Caret currently sits directly on a digit `1..8` -> `caretCol`
 * 4. Caret sits on an empty slot right after a digit `1..8` -> `caretCol - 1`
 * 5. Otherwise (e.g. `-` after space/mark as §4.8 stop mark) -> `-1`
 */
export function resolveEditSuffixTargetCol(
  voiceMusic: string,
  caretCol: number,
  lastTypedNoteCol: number | null
): number {
  if (isProtectedInlineSuffixContext(voiceMusic, caretCol)) return -1;
  if (
    lastTypedNoteCol !== null &&
    lastTypedNoteCol >= 0 &&
    lastTypedNoteCol === caretCol - 1 &&
    isEventDigit(voiceMusic[lastTypedNoteCol])
  ) {
    return lastTypedNoteCol;
  }
  if (isEventDigit(voiceMusic[caretCol])) {
    return caretCol;
  }
  if (
    caretCol > 0 &&
    isEventDigit(voiceMusic[caretCol - 1]) &&
    (voiceMusic[caretCol] === undefined || voiceMusic[caretCol] === ' ')
  ) {
    return caretCol - 1;
  }
  return -1;
}

/**
 * EDIT-mode default suffix routing:
 * Searches ONLY existing above-aux rows (`voice.auxAboveLines`, nearest first) for a free cell
 * at `targetCol` (empty/space and outside `pipeSpans`). If found, writes `sym` into that existing
 * aux row without creating a new line, shifting `@lN`, or advancing `caretCol`.
 * Returns `null` when no existing above-aux row has a free cell at `targetCol` (caller falls back to inline write).
 */
export function buildPreferAuxSuffixTx(
  text: string,
  voiceLine: number,
  caretCol: number,
  targetCol: number,
  sym: AuxSym,
  ast: AstResponse
): Transaction | null {
  if (targetCol < 0) return null;
  const voice = ast.voices.find((v) => v.line === voiceLine);
  const aboveLines = voice?.auxAboveLines ?? [];
  if (aboveLines.length === 0) return null;

  const { lines } = splitDocLines(text);
  const headWidth = ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);

  let targetLine = -1;
  for (const al of aboveLines) {
    if (isInsidePipeSpan(ast, al, targetCol)) continue;
    const ch = musicCharAt(lines, al, targetCol);
    if (ch === '' || ch === ' ') {
      targetLine = al;
      break;
    }
  }
  if (targetLine < 0) return null;

  return {
    label: `Suffix '${sym}' -> aux L${targetLine}:${targetCol}`,
    ops: [{ kind: 'set_music_char', line: targetLine, col: targetCol, char: sym, headWidth }],
    prevCaret: { line: voiceLine, col: caretCol },
    nextCaret: { line: voiceLine, col: caretCol },
  };
}

function isInsidePipeSpan(ast: AstResponse, lineNo: number, col: number): boolean {
  const row = ast.rows.find((r) => r.line === lineNo);
  if (!row || !row.pipeSpans.length) return false;
  return row.pipeSpans.some(([s, e]) => col >= s && col < e);
}

/**
 * Insert (AUX-INS) mode transaction:
 * Writes an auxiliary symbol (., ', *, +, -, ~) directly into the nearest available
 * above-aux row at `col` without overwriting the numeric note at `(voiceLine, col)`.
 * When all existing aux rows at `col` are occupied (or inside a `|...` segment),
 * atomically inserts a new blank `||`-aligned aux row above and shifts all `@lN` / `@lN^±M`
 * references with N >= insertedAt by +1 inside the same Undo transaction.
 */
export function buildAuxInsertTx(
  text: string,
  voiceLine: number,
  col: number,
  sym: AuxSym,
  ast: AstResponse
): Transaction {
  const { lines } = splitDocLines(text);
  const headWidth = ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);
  const voice = ast.voices.find((v) => v.line === voiceLine);
  const aboveLines = voice?.auxAboveLines ?? [];

  let targetLine = -1;
  for (const al of aboveLines) {
    if (isInsidePipeSpan(ast, al, col)) continue;
    const ch = musicCharAt(lines, al, col);
    if (ch === '' || ch === ' ') {
      targetLine = al;
      break;
    }
  }

  const ops: DocOp[] = [];
  let insertedAt = -1;

  if (targetLine < 0) {
    insertedAt = aboveLines.length > 0 ? Math.min(...aboveLines) : voiceLine;
    // Shift @lN references BEFORE inserting so op line numbers match pre-insert indices
    const shiftOps = buildLineRefShiftOps(lines, insertedAt, +1);
    ops.push(...shiftOps);
    const hasBars = lines.some((l) => l.includes('||'));
    const blankRow = hasBars ? ' '.repeat(headWidth) + '||' : '';
    ops.push({ kind: 'insert_line', line: insertedAt, text: blankRow });
    targetLine = insertedAt;
  }

  ops.push({ kind: 'set_music_char', line: targetLine, col, char: sym, headWidth });

  return {
    label: `Aux '${sym}' at L${voiceLine}:${col}`,
    ops,
    prevCaret: { line: voiceLine, col },
    nextCaret: { line: insertedAt > 0 ? voiceLine + 1 : voiceLine, col },
    autoCreatedAuxLine: insertedAt > 0 ? insertedAt : undefined,
  };
}

/**
 * In AUX-INS mode, Backspace/Delete pops the topmost (farthest above) auxiliary symbol
 * at `col` without touching the underlying numeric note digit.
 */
export function buildAuxPopTx(
  text: string,
  voiceLine: number,
  col: number,
  ast: AstResponse,
  autoCreatedLines?: Set<number>
): Transaction | null {
  const { lines } = splitDocLines(text);
  const headWidth = ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);
  const voice = ast.voices.find((v) => v.line === voiceLine);
  const aboveLines = voice?.auxAboveLines ?? [];
  if (!aboveLines.length) return null;

  // Farthest above row first so stacked marks pop LIFO
  for (let i = aboveLines.length - 1; i >= 0; i--) {
    const al = aboveLines[i];
    if (isInsidePipeSpan(ast, al, col)) continue;
    const ch = musicCharAt(lines, al, col);
    if (isAuxSym(ch)) {
      const ops: DocOp[] = [
        { kind: 'set_music_char', line: al, col, char: ' ', headWidth },
      ];
      let caretLine = voiceLine;
      // Optional auto-collapse if this aux row was auto-created and is now completely blank
      if (autoCreatedLines?.has(al)) {
        const { head, music } = splitHeadMusic(lines[al - 1]);
        const nextM = music.slice(0, col) + ' ' + music.slice(col + 1);
        if (head.trim() === '' && nextM.trim() === '') {
          ops.push({ kind: 'delete_line', line: al });
          // Shift @lN references pointing strictly after deleted line down by -1
          const afterDel = [...lines];
          afterDel.splice(al - 1, 1);
          ops.push(...buildLineRefShiftOps(afterDel, al + 1, -1));
          if (al < voiceLine) caretLine = voiceLine - 1;
        }
      }
      return {
        label: `Pop aux '${ch}' at L${voiceLine}:${col}`,
        ops,
        prevCaret: { line: voiceLine, col },
        nextCaret: { line: caretLine, col },
        toast: `已移除机动符号 '${ch}'`,
      };
    }
  }
  return null;
}

/**
 * Inserts a pipe/backslash directive segment (e.g. `|@[3-6-]`, `|>5|`, `|__1234`) into
 * an above-aux row at `col`, auto-inserting a fresh row if occupied.
 */
export function buildAuxSegmentTx(
  text: string,
  voiceLine: number,
  col: number,
  segment: string,
  ast: AstResponse
): Transaction {
  const { lines } = splitDocLines(text);
  const headWidth = ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);
  const voice = ast.voices.find((v) => v.line === voiceLine);
  const aboveLines = voice?.auxAboveLines ?? [];
  const segLen = segment.length;

  let targetLine = -1;
  for (const al of aboveLines) {
    let free = true;
    for (let c = col; c < col + segLen; c++) {
      const ch = musicCharAt(lines, al, c);
      if (ch !== '' && ch !== ' ') {
        free = false;
        break;
      }
    }
    if (free) {
      targetLine = al;
      break;
    }
  }

  const ops: DocOp[] = [];
  let insertedAt = -1;
  if (targetLine < 0) {
    insertedAt = aboveLines.length > 0 ? Math.min(...aboveLines) : voiceLine;
    ops.push(...buildLineRefShiftOps(lines, insertedAt, +1));
    const hasBars = lines.some((l) => l.includes('||'));
    ops.push({ kind: 'insert_line', line: insertedAt, text: hasBars ? ' '.repeat(headWidth) + '||' : '' });
    targetLine = insertedAt;
  }
  ops.push({
    kind: 'splice_music',
    line: targetLine,
    start: col,
    deleteCount: segLen,
    insert: segment,
    headWidth,
  });
  return {
    label: `Insert aux segment '${segment}'`,
    ops,
    prevCaret: { line: voiceLine, col },
    nextCaret: { line: insertedAt > 0 ? voiceLine + 1 : voiceLine, col },
    autoCreatedAuxLine: insertedAt > 0 ? insertedAt : undefined,
  };
}

export interface VoiceClipboardBundle {
  kind: 'tymp-voice-bundle';
  width: number;
  numericSlice: string;
  auxAboveSlices: string[]; // nearest-to-voice first
  /** Optional multi-row / disjoint rectangular copy rows relative to top-left `(baseLineIdx, baseCol)`. */
  multiRows?: {
    rowOffset: number;
    colOffset: number;
    bundle: VoiceClipboardBundle;
  }[];
}

/**
 * Resolves target columns for batch AUX-INS operations across a voice's selections:
 * prefers pitched note onset columns inside the selected ranges; if none fall inside
 * (e.g. empty slot or resting area), falls back to every selected column.
 */
function pickAuxTargetCols(
  voice: AstResponse['voices'][number],
  ranges: { colStart: number; colEnd: number }[]
): number[] {
  const noteCols = new Set<number>();
  for (const n of voice.notes) {
    if (n.isRest || n.isChord) continue;
    const sc = noteSourceCol(n);
    if (sc < 0) continue;
    for (const r of ranges) {
      if (sc >= r.colStart && sc < r.colEnd) {
        noteCols.add(sc);
        break;
      }
    }
  }
  if (noteCols.size > 0) return [...noteCols].sort((a, b) => a - b);
  const allCols = new Set<number>();
  for (const r of ranges) {
    for (let c = r.colStart; c < r.colEnd; c++) allCols.add(c);
  }
  return [...allCols].sort((a, b) => a - b);
}

/**
 * Batch AUX-INS symbol insertion across multiple selections (potentially spanning multiple voices)
 * inside ONE atomic Undo transaction. Processes bottom-to-top by `voiceLine` so any auto-inserted
 * blank above-aux row never shifts line numbers of voices still waiting to be processed!
 */
export function buildBatchAuxInsertTx(
  text: string,
  selections: readonly { line: number; colStart: number; colEnd: number }[],
  sym: AuxSym,
  ast: AstResponse,
  prevCaret: { line: number; col: number }
): { tx: Transaction | null; count: number } {
  const byVoice = new Map<number, { colStart: number; colEnd: number }[]>();
  for (const s of selections) {
    const v = ast.voices.find((x) => x.line === s.line);
    if (!v || s.colEnd <= s.colStart) continue;
    const arr = byVoice.get(v.line) ?? [];
    arr.push({ colStart: s.colStart, colEnd: s.colEnd });
    byVoice.set(v.line, arr);
  }
  if (byVoice.size === 0) return { tx: null, count: 0 };

  const { lines } = splitDocLines(text);
  const headWidth = ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);
  const hasBars = lines.some((l) => l.includes('||'));
  const workLines = [...lines];
  const ops: DocOp[] = [];
  let totalCount = 0;
  let caretLineShift = 0;

  // Descending voiceLine order keeps earlier (smaller) line numbers valid across inserts
  const voiceLines = [...byVoice.keys()].sort((a, b) => b - a);
  for (const vLine of voiceLines) {
    const voice = ast.voices.find((x) => x.line === vLine)!;
    const cols = pickAuxTargetCols(voice, byVoice.get(vLine)!);
    if (!cols.length) continue;

    // Virtual occupancy for existing above-aux rows (original indices, all <= vLine so still valid!)
    const above = [...voice.auxAboveLines];
    const occupied = new Map<number, Set<number>>();
    for (const al of above) {
      occupied.set(al, new Set());
    }

    const needNewCols: number[] = [];
    const directWrites: { line: number; col: number }[] = [];

    for (const col of cols) {
      let chosen = -1;
      for (const al of above) {
        if (isInsidePipeSpan(ast, al, col)) continue;
        if (occupied.get(al)?.has(col)) continue;
        const ch = musicCharAt(workLines, al, col);
        if (ch === '' || ch === ' ') {
          chosen = al;
          break;
        }
      }
      if (chosen >= 0) {
        occupied.get(chosen)!.add(col);
        directWrites.push({ line: chosen, col });
      } else {
        needNewCols.push(col);
      }
    }

    let insertedAt = -1;
    if (needNewCols.length > 0) {
      insertedAt = above.length > 0 ? Math.min(...above) : vLine;
      const shiftOps = buildLineRefShiftOps(workLines, insertedAt, +1);
      ops.push(...shiftOps);
      const blankRow = hasBars ? ' '.repeat(headWidth) + '||' : '';
      ops.push({ kind: 'insert_line', line: insertedAt, text: blankRow });
      workLines.splice(insertedAt - 1, 0, blankRow);
      if (insertedAt <= prevCaret.line) caretLineShift += 1;
    }

    for (const dw of directWrites) {
      const targetLn = insertedAt > 0 && dw.line >= insertedAt ? dw.line + 1 : dw.line;
      ops.push({ kind: 'set_music_char', line: targetLn, col: dw.col, char: sym, headWidth });
      totalCount++;
    }
    for (const col of needNewCols) {
      ops.push({ kind: 'set_music_char', line: insertedAt, col, char: sym, headWidth });
      totalCount++;
    }
  }

  if (totalCount === 0) return { tx: null, count: 0 };
  return {
    count: totalCount,
    tx: {
      label: `批量写入 '${sym}' (${totalCount} 处)`,
      ops,
      prevCaret,
      nextCaret: { line: prevCaret.line + caretLineShift, col: prevCaret.col },
    },
  };
}

/** Batch AUX-INS pop (Backspace/Delete) removing the topmost aux symbol on every selected column. */
export function buildBatchAuxPopTx(
  text: string,
  selections: readonly { line: number; colStart: number; colEnd: number }[],
  ast: AstResponse,
  prevCaret: { line: number; col: number }
): { tx: Transaction | null; count: number } {
  const { lines } = splitDocLines(text);
  const headWidth = ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);
  const ops: DocOp[] = [];
  const popped = new Set<string>();

  for (const s of selections) {
    const voice = ast.voices.find((x) => x.line === s.line);
    if (!voice || !voice.auxAboveLines.length) continue;
    for (let col = s.colStart; col < s.colEnd; col++) {
      for (let i = voice.auxAboveLines.length - 1; i >= 0; i--) {
        const al = voice.auxAboveLines[i];
        if (isInsidePipeSpan(ast, al, col)) continue;
        const key = `${al}:${col}`;
        if (popped.has(key)) continue;
        const ch = musicCharAt(lines, al, col);
        if (isAuxSym(ch)) {
          popped.add(key);
          ops.push({ kind: 'set_music_char', line: al, col, char: ' ', headWidth });
          break;
        }
      }
    }
  }
  if (!ops.length) return { tx: null, count: 0 };
  return {
    count: ops.length,
    tx: {
      label: `批量移除机动符号 (${ops.length} 处)`,
      ops,
      prevCaret,
      nextCaret: prevCaret,
    },
  };
}

export function copyVoiceBundle(
  text: string,
  voiceLine: number,
  colStart: number,
  colEnd: number,
  ast: AstResponse | null
): VoiceClipboardBundle {
  const lo = Math.max(0, Math.min(colStart, colEnd));
  const hi = Math.max(lo + 1, Math.max(colStart, colEnd));
  const width = hi - lo;
  const { lines } = splitDocLines(text);
  const sliceOf = (ln: number) => {
    const m = splitHeadMusic(lines[ln - 1] ?? '').music;
    return m.slice(lo, hi).padEnd(width, ' ');
  };
  const voice = ast?.voices.find((v) => v.line === voiceLine);
  const auxAboveSlices = (voice?.auxAboveLines ?? [])
    .map(sliceOf)
    .filter((s) => s.trim().length > 0);
  return {
    kind: 'tymp-voice-bundle',
    width,
    numericSlice: sliceOf(voiceLine),
    auxAboveSlices,
  };
}

export function buildPasteVoiceBundleTx(
  text: string,
  voiceLine: number,
  col: number,
  bundle: VoiceClipboardBundle,
  includeAux: boolean,
  ast: AstResponse | null
): Transaction {
  const { lines } = splitDocLines(text);
  const headWidth = ast && ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);
  const ops: DocOp[] = [];
  let curVoiceLine = voiceLine;

  const auxCount = includeAux ? bundle.auxAboveSlices.length : 0;
  const existingAbove = ast?.voices.find((v) => v.line === voiceLine)?.auxAboveLines ?? [];
  const needInsert = Math.max(0, auxCount - existingAbove.length);
  const targetAbove = [...existingAbove];

  if (needInsert > 0) {
    const insertAt = existingAbove.length > 0 ? Math.min(...existingAbove) : voiceLine;
    ops.push(...buildLineRefShiftOps(lines, insertAt, needInsert));
    const hasBars = lines.some((l) => l.includes('||'));
    const blank = hasBars ? ' '.repeat(headWidth) + '||' : '';
    for (let k = 0; k < needInsert; k++) {
      ops.push({ kind: 'insert_line', line: insertAt + k, text: blank });
    }
    // Re-map line numbers after insertion
    for (let i = 0; i < targetAbove.length; i++) targetAbove[i] += needInsert;
    for (let k = needInsert - 1; k >= 0; k--) targetAbove.push(insertAt + k);
    curVoiceLine += needInsert;
  }

  ops.push({
    kind: 'splice_music',
    line: curVoiceLine,
    start: col,
    deleteCount: bundle.width,
    insert: bundle.numericSlice,
    headWidth,
  });

  if (includeAux) {
    for (let i = 0; i < auxCount; i++) {
      ops.push({
        kind: 'splice_music',
        line: targetAbove[i],
        start: col,
        deleteCount: bundle.width,
        insert: bundle.auxAboveSlices[i],
        headWidth,
      });
    }
  }

  return {
    label: `Paste ${bundle.width} cols at L${voiceLine}:${col}`,
    ops,
    prevCaret: { line: voiceLine, col },
    nextCaret: { line: curVoiceLine, col: col + bundle.width },
  };
}
