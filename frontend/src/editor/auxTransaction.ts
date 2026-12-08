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
    for (const r of ranges) {
      if (n.col >= r.colStart && n.col < r.colEnd) {
        noteCols.add(n.col);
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
