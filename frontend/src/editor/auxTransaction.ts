import type { AstResponse } from '../api/types';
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
