/**
 * Measure navigation (`Ctrl+G`) and batch measure insert / duplicate / delete transactions.
 */
import type { AstResponse } from '../api/types';
import { getWorkTimeSegs } from './beatNavigation';
import {
  detectHeadWidth,
  splitDocLines,
  splitHeadMusic,
  type Caret,
  type DocOp,
  type Transaction,
} from './documentModel';
import { tokenizeLyricLine } from './lyricTokenizer';

export interface MeasureColumnRange {
  measure: number; // 1-based measure number
  startCol: number;
  endCol: number;  // exclusive
  mcols: number;
}

/** Converts a 1-based measure number to its exact 0-based `[startCol, endCol)` column span. */
export function measureToColRange(
  ast: AstResponse | null,
  workIdx: number,
  measure1Based: number
): MeasureColumnRange | null {
  const mIdx = Math.max(1, Math.floor(measure1Based)) - 1;
  const segs = getWorkTimeSegs(ast, workIdx);
  if (segs.length === 0) {
    const mcols = 16;
    return { measure: mIdx + 1, startCol: mIdx * mcols, endCol: (mIdx + 1) * mcols, mcols };
  }
  let chosen = segs[0];
  for (const s of segs) {
    if (s.measureBase <= mIdx) chosen = s;
    else break;
  }
  const mcols = chosen.mcols > 0 ? chosen.mcols : 16;
  const startCol = chosen.startCol + (mIdx - chosen.measureBase) * mcols;
  return { measure: mIdx + 1, startCol, endCol: startCol + mcols, mcols };
}

export type MeasureBatchAction = 'insert-empty' | 'duplicate' | 'delete';

function isAsciiTok(t: string): boolean {
  return t.length > 0 && (t.codePointAt(0) ?? 0) < 0x80;
}

function rebuildLyricTokens(tokens: string[]): string {
  let out = '';
  for (const tok of tokens) {
    if (!tok) continue;
    if (!out) {
      out = tok;
    } else {
      const last = out[out.length - 1];
      if (tok === '-' || out.endsWith('-') || isAsciiTok(tok) || (last.codePointAt(0) ?? 0) < 0x80) {
        out += ' ' + tok;
      } else {
        out += tok;
      }
    }
  }
  return out;
}

/** Detects whether a `group_head` music zone holds mark definitions (`&...` / `"..."`) that must never be sliced. */
function hasGroupHeadMarkDef(music: string): boolean {
  return /(?:^|\s)&[A-Za-z0-9_]+/.test(music) || music.includes('"');
}

/** Finds end index of col-0 initial group directives (`|4/4 |=C |vb120 ...`) so measure-1 edits don't delete them. */
function leadingDirectiveEnd(music: string): number {
  let i = 0;
  while (i < music.length && music[i] === ' ') i++;
  if (i >= music.length || music[i] !== '|') return 0;
  let end = 0;
  const re = /\s*(\|[^\s]+)/g;
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(music)) !== null) {
    if (m.index !== end && music.slice(end, m.index).trim() !== '') break;
    end = m.index + m[0].length;
  }
  return end;
}

/**
 * Performs an atomic measure-aligned column splice across all grid rows (numeric, aux, chord, group_head)
 * in the target work, protecting group-head mark definitions & col-0 directives and syncing owning `/*lyrics* /` slots.
 */
export function buildMeasureBatchTransaction(
  text: string,
  ast: AstResponse | null,
  workIdx: number,
  startMeasure: number,
  endMeasure: number,
  action: MeasureBatchAction,
  caret: Caret
): Transaction | null {
  if (!ast) return null;
  const m1 = Math.max(1, Math.min(startMeasure, endMeasure));
  const m2 = Math.max(m1, Math.max(startMeasure, endMeasure));
  const rStart = measureToColRange(ast, workIdx, m1);
  const rEnd = measureToColRange(ast, workIdx, m2);
  if (!rStart || !rEnd) return null;

  const colStart = rStart.startCol;
  const colSpan = Math.max(1, rEnd.endCol - rStart.startCol);

  const { lines } = splitDocLines(text);
  const headWidth = detectHeadWidth(lines, ast.headWidth || 64);
  const workGroups = new Set(ast.groups.filter((g) => g.work === workIdx).map((g) => g.index));

  const ops: DocOp[] = [];
  for (const row of ast.rows) {
    if (!workGroups.has(row.groupIdx)) continue;
    if (row.role !== 'numeric' && row.role !== 'aux' && row.role !== 'chord' && row.role !== 'group_head') {
      continue;
    }
    const raw = lines[row.line - 1] ?? '';
    const sp = splitHeadMusic(raw);
    if (!sp.hasBar) continue;

    if (row.role === 'group_head') {
      // Never shred `&mark` / `"..."` macro definitions on group_head
      if (hasGroupHeadMarkDef(sp.music)) continue;
      // Preserve col-0 legacy directives (`|4/4 |=C |vb...`) when editing measure 1
      const leadDirEnd = colStart === 0 ? leadingDirectiveEnd(sp.music) : 0;
      if (leadDirEnd > 0) {
        if (action === 'delete') {
          const safeStart = Math.min(colStart + colSpan, leadDirEnd);
          const safeDel = Math.max(0, colStart + colSpan - safeStart);
          if (safeDel > 0) {
            ops.push({
              kind: 'splice_music',
              line: row.line,
              start: safeStart,
              deleteCount: safeDel,
              insert: '',
              headWidth,
            });
          }
        } else if (action === 'insert-empty') {
          ops.push({
            kind: 'splice_music',
            line: row.line,
            start: leadDirEnd,
            deleteCount: 0,
            insert: ' '.repeat(colSpan),
            headWidth,
          });
        }
        // For duplicate on col-0 directives, don't duplicate initial tempo/key declarations
        continue;
      }
    }

    if (action === 'insert-empty') {
      ops.push({
        kind: 'splice_music',
        line: row.line,
        start: colStart,
        deleteCount: 0,
        insert: ' '.repeat(colSpan),
        headWidth,
      });
    } else if (action === 'duplicate') {
      const padded =
        sp.music.length < colStart + colSpan
          ? sp.music + ' '.repeat(colStart + colSpan - sp.music.length)
          : sp.music;
      const slice = padded.slice(colStart, colStart + colSpan);
      ops.push({
        kind: 'splice_music',
        line: row.line,
        start: colStart + colSpan,
        deleteCount: 0,
        insert: slice,
        headWidth,
      });
    } else if (action === 'delete') {
      ops.push({
        kind: 'splice_music',
        line: row.line,
        start: colStart,
        deleteCount: colSpan,
        insert: '',
        headWidth,
      });
    }
  }

  // Synchronize owning voice `/*lyrics*/` syllable slots on `duplicate` and `delete`
  if (action === 'duplicate' || action === 'delete') {
    for (const v of ast.voices ?? []) {
      if (!workGroups.has(v.groupIdx) || v.isAccomp || !v.lyricLines?.length) continue;
      const affectedSlots = (v.notes ?? [])
        .filter((n) => n.lyricSlot >= 0 && n.col >= colStart && n.col < colStart + colSpan)
        .map((n) => n.lyricSlot)
        .sort((a, b) => a - b);
      if (affectedSlots.length === 0) continue;

      const lyricLn = v.lyricLines[0];
      const rawLyric = lines[lyricLn - 1];
      if (rawLyric === undefined) continue;
      const sp = splitHeadMusic(rawLyric);
      if (!sp.hasBar) continue;

      const tokLine = tokenizeLyricLine(sp.music);
      if (tokLine.tokens.length === 0) continue;

      const minSlot = affectedSlots[0];
      const maxSlot = affectedSlots[affectedSlots.length - 1];
      const slotSet = new Set(affectedSlots);
      const textTokens = tokLine.tokens.map((t) => t.rawText ?? t.text);

      let nextTokens: string[] | null = null;
      if (action === 'delete') {
        if (minSlot < textTokens.length) {
          nextTokens = textTokens.filter((_, idx) => !slotSet.has(idx));
        }
      } else if (action === 'duplicate') {
        if (minSlot < textTokens.length) {
          const dupSlice: string[] = [];
          for (let s = minSlot; s <= maxSlot; s++) {
            dupSlice.push(s < textTokens.length ? textTokens[s] : '-');
          }
          const insertAt = Math.min(textTokens.length, maxSlot + 1);
          nextTokens = [...textTokens.slice(0, insertAt), ...dupSlice, ...textTokens.slice(insertAt)];
        }
      }

      if (nextTokens) {
        const rebuilt = rebuildLyricTokens(nextTokens);
        const nextMusic = tokLine.mode === 'control' ? `*l|"${rebuilt}"` : rebuilt;
        const paddedHead =
          sp.head.length < headWidth ? sp.head + ' '.repeat(headWidth - sp.head.length) : sp.head;
        ops.push({ kind: 'set_line', line: lyricLn, text: `${paddedHead}||${nextMusic}` });
      }
    }
  }

  if (ops.length === 0) return null;
  const labelMap: Record<MeasureBatchAction, string> = {
    'insert-empty': `在第 ${m1} 小节前插入 ${m2 - m1 + 1} 空小节`,
    duplicate: `复制第 ${m1}–${m2} 小节`,
    delete: `删除第 ${m1}–${m2} 小节`,
  };
  return {
    label: labelMap[action],
    ops,
    prevCaret: caret,
    nextCaret: { line: caret.line, col: action === 'duplicate' ? colStart + colSpan : colStart },
    toast: labelMap[action],
  };
}
