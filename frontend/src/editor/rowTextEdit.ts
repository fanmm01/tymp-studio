/**
 * Pure token-span detection & column-preserving splice builder for inline/mobile
 * custom text & directive editing on any row (aux, group_head, group_tail, chord, numeric).
 */
import { splitDocLines, splitHeadMusic, type DocOp, type Transaction } from './documentModel';

export interface TokenSpan {
  start: number;
  end: number;
  text: string;
}

/**
 * Finds the directive or whitespace-delimited token occupying `col` inside `music`.
 * Handles contiguous pipe chains like `|4/4|vs6-4` by isolating the single `|...` segment under `col`.
 */
export function findTokenSpanAtCol(music: string, col: number): TokenSpan | null {
  if (!music || col < 0 || col >= music.length) return null;
  if (music[col] === ' ' || music[col] === '\t') return null;

  let start = col;
  while (start > 0 && music[start - 1] !== ' ' && music[start - 1] !== '\t') {
    if (music[start] === '|' || music[start] === '\\') break;
    start--;
    if (music[start] === '|' || music[start] === '\\') break;
  }

  let end = col + 1;
  while (end < music.length && music[end] !== ' ' && music[end] !== '\t') {
    if (music[end] === '|' || music[end] === '\\') break;
    end++;
  }

  if (end <= start) return null;
  return { start, end, text: music.slice(start, end) };
}

export interface RowTextEditResult {
  tx: Transaction;
  nextCol: number;
}

/**
 * Builds an atomic column-preserving splice transaction for editing or inserting text
 * at `(line, col)` in a row's music zone (preserving `headWidth` and later tokens' columns).
 */
export function buildRowTextEditTx(
  doc: string,
  line: number,
  col: number,
  rawText: string,
  opts: {
    replaceSpan?: [number, number] | null;
    headWidth: number;
    prevCaret?: { line: number; col: number };
  }
): RowTextEditResult {
  const { lines } = splitDocLines(doc);
  const targetIdx = Math.max(0, Math.min(lines.length - 1, line - 1));
  const split = splitHeadMusic(lines[targetIdx] ?? '');
  const music = split.music;
  const safeCol = Math.max(0, col);
  const text = rawText.replace(/[\r\n]+/g, ' ');
  const prevCaret = opts.prevCaret ?? { line, col: safeCol };

  if (opts.replaceSpan) {
    const [spanStart, spanEnd] = opts.replaceSpan;
    const origLen = Math.max(0, spanEnd - spanStart);
    const trimmed = text.trim();
    if (!trimmed) {
      // Clearing an existing token overwrites it with equal-width spaces to keep all later columns aligned
      const spaces = ' '.repeat(origLen);
      const op: DocOp = {
        kind: 'splice_music',
        line,
        start: spanStart,
        deleteCount: origLen,
        insert: spaces,
        headWidth: opts.headWidth,
      };
      return {
        tx: {
          label: `清除 L${line}:C${spanStart} 记号`,
          ops: [op],
          prevCaret,
          nextCaret: { line, col: spanStart },
        },
        nextCol: spanStart,
      };
    }

    if (trimmed.length <= origLen) {
      const padded = trimmed + ' '.repeat(origLen - trimmed.length);
      const op: DocOp = {
        kind: 'splice_music',
        line,
        start: spanStart,
        deleteCount: origLen,
        insert: padded,
        headWidth: opts.headWidth,
      };
      const nextCol = spanStart + trimmed.length;
      return {
        tx: {
          label: `修改记号 ${trimmed}`,
          ops: [op],
          prevCaret,
          nextCaret: { line, col: nextCol },
        },
        nextCol,
      };
    }

    // Replacement is longer than original span: absorb immediately following blank spaces so later columns stay aligned,
    // while always keeping >=1 separator space before an immediately following non-whitespace token (except contiguous |/\ pipes).
    let availEnd = spanEnd;
    const desiredEnd = spanStart + trimmed.length;
    while (availEnd < desiredEnd && availEnd < music.length && music[availEnd] === ' ') {
      availEnd++;
    }
    let insertPayload = trimmed;
    if (availEnd < music.length && music[availEnd] !== ' ' && music[availEnd] !== '\t') {
      const nextCh = music[availEnd];
      const contiguousPipeOk =
        (nextCh === '|' || nextCh === '\\') && (trimmed.startsWith('|') || trimmed.startsWith('\\'));
      if (!contiguousPipeOk) {
        if (availEnd > spanEnd && music[availEnd - 1] === ' ') {
          availEnd--;
        } else {
          insertPayload = trimmed + ' ';
        }
      }
    }
    const delCount = availEnd >= music.length ? Math.max(origLen, music.length - spanStart) : availEnd - spanStart;
    const op: DocOp = {
      kind: 'splice_music',
      line,
      start: spanStart,
      deleteCount: Math.min(delCount, Math.max(0, music.length - spanStart)),
      insert: insertPayload,
      headWidth: opts.headWidth,
    };
    const nextCol = spanStart + trimmed.length;
    return {
      tx: {
        label: `修改记号 ${trimmed}`,
        ops: [op],
        prevCaret,
        nextCaret: { line, col: nextCol },
      },
      nextCol,
    };
  }

  // Fresh insertion at `safeCol`: overwrite blank padding columns without clobbering non-space text,
  // preserving >=1 separator space before an immediately following non-whitespace token (except contiguous |/\ pipes).
  const insertStr = text.trim();
  let blankRun = 0;
  while (
    blankRun < insertStr.length &&
    safeCol + blankRun < music.length &&
    music[safeCol + blankRun] === ' '
  ) {
    blankRun++;
  }
  let insertPayload = insertStr;
  const endPos = safeCol + blankRun;
  if (insertStr.length > 0 && endPos < music.length && music[endPos] !== ' ' && music[endPos] !== '\t') {
    const nextCh = music[endPos];
    const contiguousPipeOk =
      (nextCh === '|' || nextCh === '\\') && (insertStr.startsWith('|') || insertStr.startsWith('\\'));
    if (!contiguousPipeOk) {
      if (blankRun > 0 && music[endPos - 1] === ' ') {
        blankRun--;
      } else {
        insertPayload = insertStr + ' ';
      }
    }
  }
  const atOrPastEnd = safeCol >= music.length;
  const deleteCount = atOrPastEnd ? 0 : blankRun;

  const op: DocOp = {
    kind: 'splice_music',
    line,
    start: safeCol,
    deleteCount,
    insert: insertPayload,
    headWidth: opts.headWidth,
  };
  const nextCol = safeCol + insertStr.length;
  return {
    tx: {
      label: `写入 ${insertStr || '文本'}`,
      ops: [op],
      prevCaret,
      nextCaret: { line, col: nextCol },
    },
    nextCol,
  };
}
