import type { LyricPronunciation, SparseLyricDraft } from '../api/types';
export interface Caret {
  line: number; // 1-based physical document line number
  col: number;  // 0-based column inside music zone (after '||')
}

export type DocOp =
  | { kind: 'set_line'; line: number; text: string }
  | { kind: 'insert_line'; line: number; text: string }
  | { kind: 'delete_line'; line: number }
  | { kind: 'set_music_char'; line: number; col: number; char: string; headWidth: number }
  | { kind: 'splice_music'; line: number; start: number; deleteCount: number; insert: string; headWidth: number };

// Only carried by the active document's undo entries. A slot is relative to the
// original lyric text, even when several empty cells are filled out of order.
export interface LyricRepair {
  line: number;
  gaps: { col: number; slot: number }[];
  rows: { line: number; text: string }[];
  originalDrafts: SparseLyricDraft[];
  expectedDrafts: SparseLyricDraft[];
}

export interface Transaction {
  lyricRepair?: LyricRepair;
  label: string;
  ops: DocOp[];
  nextCaret?: Caret;
  prevCaret?: Caret;
  autoCreatedAuxLine?: number;
  toast?: string;
  nextDrafts?: SparseLyricDraft[];
}

export interface AppliedUndo {
  lyricRepair?: LyricRepair;
  label: string;
  beforeDrafts?: SparseLyricDraft[];
  afterDrafts?: SparseLyricDraft[];
  beforePronunciations?: LyricPronunciation[];
  afterPronunciations?: LyricPronunciation[];
  beforeText: string;
  afterText: string;
  prevCaret: Caret;
  nextCaret: Caret;
}

export interface ParsedLines {
  lines: string[];
  eol: '\r\n' | '\n';
  trailingNewline: boolean;
}

export function splitDocLines(text: string): ParsedLines {
  const eol: '\r\n' | '\n' = text.includes('\r\n') ? '\r\n' : '\n';
  const trailingNewline = text.endsWith('\n');
  const raw = text.replace(/\r\n/g, '\n');
  const lines = trailingNewline ? raw.slice(0, -1).split('\n') : raw.split('\n');
  return { lines, eol, trailingNewline };
}

export function joinDocLines(p: ParsedLines): string {
  const body = p.lines.join(p.eol);
  return p.trailingNewline ? body + p.eol : body;
}

/**
 * Finds the first `||` bar separator on `line` outside `//` line/trailing comments and
 * `/* ... *\/` block comments (preserving legacy `/*lyrics*\/` before `||`).
 */
export function findUncommentedDoubleBar(line: string): number {
  let i = 0;
  const n = line.length;
  while (i < n) {
    if (line[i] === '/' && line[i + 1] === '/') {
      return -1; // rest of line is a line/trailing comment
    }
    if (line[i] === '/' && line[i + 1] === '*') {
      const close = line.indexOf('*/', i + 2);
      if (close < 0) return -1;
      i = close + 2;
      continue;
    }
    if (line[i] === '|' && line[i + 1] === '|') {
      return i;
    }
    i++;
  }
  return -1;
}

export function isCommentLineText(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('//')) return true;
  if (trimmed.startsWith('/*') && trimmed.endsWith('*/') && !trimmed.includes('||')) {
    return true;
  }
  return false;
}

export function detectHeadWidth(lines: string[], fallback = 64): number {
  let maxW = -1;
  for (const ln of lines) {
    const idx = findUncommentedDoubleBar(ln);
    if (idx >= 0 && idx > maxW) maxW = idx;
  }
  return maxW >= 0 ? maxW : fallback;
}

export function splitHeadMusic(line: string): { head: string; hasBar: boolean; music: string } {
  const idx = findUncommentedDoubleBar(line);
  if (idx >= 0) {
    return { head: line.slice(0, idx), hasBar: true, music: line.slice(idx + 2) };
  }
  return { head: '', hasBar: false, music: line };
}

export function formatHeadMusic(head: string, music: string, hasBar: boolean, headWidth: number): string {
  if (!hasBar && head === '') {
    return music;
  }
  const padded = head.length < headWidth ? head + ' '.repeat(headWidth - head.length) : head;
  return padded + '||' + music;
}

export function musicCharAt(lines: string[], lineNo: number, col: number): string {
  if (lineNo < 1 || lineNo > lines.length || col < 0) return '';
  const { music } = splitHeadMusic(lines[lineNo - 1]);
  return col < music.length ? music[col] : '';
}

export function musicOfLine(lines: string[], lineNo: number): string {
  if (lineNo < 1 || lineNo > lines.length) return '';
  return splitHeadMusic(lines[lineNo - 1]).music;
}

export function padToCol(s: string, col: number): string {
  if (s.length >= col) return s;
  return s + ' '.repeat(col - s.length);
}

/**
 * Generates exact DocOps to shift every @lN / @lN^±M reference pointing to N >= atLine
 * by `delta` (identical invariant to core/tympTools.c shift_line_refs).
 */
export function buildLineRefShiftOps(lines: string[], atLine: number, delta: number): DocOp[] {
  if (delta === 0) return [];
  const ops: DocOp[] = [];
  const re = /@l(\d+)/g;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (!ln.includes('@l')) continue;
    let changed = false;
    const next = ln.replace(re, (full, numStr) => {
      const ref = parseInt(numStr, 10);
      if (ref >= atLine) {
        changed = true;
        return `@l${Math.max(1, ref + delta)}`;
      }
      return full;
    });
    if (changed) {
      ops.push({ kind: 'set_line', line: i + 1, text: next });
    }
  }
  return ops;
}

/**
 * Applies a sequence of DocOps deterministically onto a `.tymp` document string.
 * Note: callers inserting a line AND shifting `@lN` refs should put `buildLineRefShiftOps`
 * BEFORE `insert_line` (or compute after) — here we execute ops strictly in array order!
 */
export function applyTransactionText(text: string, ops: DocOp[]): string {
  const parsed = splitDocLines(text);
  const lines = [...parsed.lines];

  for (const op of ops) {
    switch (op.kind) {
      case 'set_line': {
        const idx = op.line - 1;
        if (idx >= 0 && idx < lines.length) lines[idx] = op.text;
        break;
      }
      case 'insert_line': {
        const idx = Math.max(0, Math.min(lines.length, op.line - 1));
        lines.splice(idx, 0, op.text);
        break;
      }
      case 'delete_line': {
        const idx = op.line - 1;
        if (idx >= 0 && idx < lines.length) lines.splice(idx, 1);
        break;
      }
      case 'set_music_char': {
        const idx = op.line - 1;
        if (idx < 0 || idx >= lines.length) break;
        const { head, hasBar, music } = splitHeadMusic(lines[idx]);
        const padded = padToCol(music, op.col + 1);
        const nextMusic = padded.slice(0, op.col) + op.char + padded.slice(op.col + 1);
        lines[idx] = formatHeadMusic(head, nextMusic, hasBar, op.headWidth);
        break;
      }
      case 'splice_music': {
        const idx = op.line - 1;
        if (idx < 0 || idx >= lines.length) break;
        const { head, hasBar, music } = splitHeadMusic(lines[idx]);
        const padded = padToCol(music, op.start);
        const nextMusic =
          padded.slice(0, op.start) + op.insert + padded.slice(op.start + op.deleteCount);
        lines[idx] = formatHeadMusic(head, nextMusic, hasBar, op.headWidth);
        break;
      }
    }
  }
  return joinDocLines({ ...parsed, lines });
}

export function trimTrailingSpacesPerLine(text: string): string {
  const parsed = splitDocLines(text);
  const lines = parsed.lines.map((ln) => ln.replace(/[ \t]+$/, ''));
  return joinDocLines({ ...parsed, lines });
}
