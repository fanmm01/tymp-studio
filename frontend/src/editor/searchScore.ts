/**
 * Score-aware Find & Replace across lyrics, chords, directives (both `sp.head` & `sp.music`),
 * notes, or full text, preserving column alignment on fixed-grid rows during replacement.
 */
import type { AstResponse, RowRole } from '../api/types';
import {
  detectHeadWidth,
  splitDocLines,
  splitHeadMusic,
  type Caret,
  type DocOp,
  type Transaction,
} from './documentModel';

export type ScoreSearchScope = 'all' | 'lyrics' | 'chords' | 'directives' | 'notes';

export interface ScoreSearchMatch {
  id: string;
  line: number; // 1-based physical line
  col: number;  // 0-based col inside music zone (0 when in `sp.head`)
  rawStart: number; // 0-based index in full physical line
  length: number;
  role: RowRole | 'other';
  inHead?: boolean;
  matchText: string;
  preview: string;
}

function rowMatchesScope(role: RowRole | 'other', scope: ScoreSearchScope): boolean {
  if (scope === 'all') return true;
  if (scope === 'lyrics') return role === 'lyric';
  if (scope === 'chords') return role === 'chord';
  if (scope === 'notes') return role === 'numeric' || role === 'aux';
  if (scope === 'directives') return role === 'group_head' || role === 'numeric' || role === 'meta';
  return true;
}

/** Returns true when `idx` inside `zone` belongs to a `|...` directive token. */
function isInsidePipeDirectiveToken(zone: string, idx: number, matchLen: number): boolean {
  const matchText = zone.slice(idx, idx + matchLen);
  if (matchText.includes('|')) return true;
  let tokStart = idx;
  while (tokStart > 0 && zone[tokStart - 1] !== ' ' && zone[tokStart - 1] !== '\t' && zone[tokStart - 1] !== '{' && zone[tokStart - 1] !== '}') {
    tokStart--;
  }
  return zone[tokStart] === '|';
}

export function searchScore(
  text: string,
  ast: AstResponse | null,
  query: string,
  scope: ScoreSearchScope = 'all',
  caseSensitive = false
): ScoreSearchMatch[] {
  const q = query;
  if (!q) return [];
  const needle = caseSensitive ? q : q.toLowerCase();
  const { lines } = splitDocLines(text);
  const roleByLine = new Map<number, RowRole>();
  for (const r of ast?.rows ?? []) {
    roleByLine.set(r.line, r.role);
  }

  const out: ScoreSearchMatch[] = [];
  const scanZone = (
    zone: string,
    baseOffset: number,
    lineNo: number,
    role: RowRole | 'other',
    inHead: boolean
  ) => {
    const hay = caseSensitive ? zone : zone.toLowerCase();
    let pos = 0;
    while (pos <= hay.length - needle.length) {
      const idx = hay.indexOf(needle, pos);
      if (idx < 0) break;
      const matchText = zone.slice(idx, idx + q.length);
      if (scope === 'directives' && !isInsidePipeDirectiveToken(zone, idx, q.length)) {
        pos = idx + 1;
        continue;
      }
      const pStart = Math.max(0, idx - 14);
      const pEnd = Math.min(zone.length, idx + q.length + 18);
      out.push({
        id: `${lineNo}:${inHead ? 'h' : 'm'}:${idx}`,
        line: lineNo,
        col: inHead ? 0 : idx,
        rawStart: baseOffset + idx,
        length: q.length,
        role,
        inHead,
        matchText,
        preview: zone.slice(pStart, pEnd).trim(),
      });
      pos = idx + Math.max(1, q.length);
      if (out.length >= 500) return;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    if (out.length >= 500) break;
    const lineNo = i + 1;
    const role: RowRole | 'other' = roleByLine.get(lineNo) ?? 'other';
    if (!rowMatchesScope(role, scope)) continue;

    const raw = lines[i];
    const sp = splitHeadMusic(raw);
    if (sp.hasBar) {
      // Also search `sp.head` on group_head / meta rows so `{ |4/4 |=C |vb120 }||` is searchable!
      if ((scope === 'all' || scope === 'directives') && (role === 'group_head' || role === 'meta' || role === 'other')) {
        scanZone(sp.head, 0, lineNo, role, true);
        if (out.length >= 500) break;
      }
      scanZone(sp.music, sp.head.length + 2, lineNo, role, false);
    } else {
      scanZone(raw, 0, lineNo, role, false);
    }
  }
  return out;
}

function isGridAlignedRole(role: RowRole | 'other'): boolean {
  return role === 'chord' || role === 'numeric' || role === 'aux' || role === 'group_head';
}

/** Builds an atomic Transaction replacing one or all `ScoreSearchMatch` entries while preserving grid column widths. */
export function buildReplaceMatchesTransaction(
  text: string,
  matches: readonly ScoreSearchMatch[],
  replacement: string,
  caret: Caret
): Transaction | null {
  if (matches.length === 0) return null;
  const { lines } = splitDocLines(text);
  const headWidth = detectHeadWidth(lines);

  const byLine = new Map<number, ScoreSearchMatch[]>();
  for (const m of matches) {
    const arr = byLine.get(m.line) ?? [];
    arr.push(m);
    byLine.set(m.line, arr);
  }

  const ops: DocOp[] = [];
  for (const [lineNo, list] of byLine.entries()) {
    const orig = lines[lineNo - 1];
    if (orig === undefined) continue;
    // Apply from right to left so offsets stay valid
    const sorted = [...list].sort((a, b) => b.rawStart - a.rawStart);
    let next = orig;
    let touchedHead = false;
    for (const m of sorted) {
      const end = m.rawStart + m.length;
      if (m.inHead) {
        touchedHead = true;
        next = next.slice(0, m.rawStart) + replacement + next.slice(end);
      } else if (isGridAlignedRole(m.role)) {
        const delta = replacement.length - m.length;
        if (delta > 0) {
          let availSpaces = 0;
          while (availSpaces < delta && end + availSpaces < next.length && next[end + availSpaces] === ' ') {
            availSpaces++;
          }
          next = next.slice(0, m.rawStart) + replacement + next.slice(end + availSpaces);
        } else if (delta < 0) {
          next = next.slice(0, m.rawStart) + replacement + ' '.repeat(-delta) + next.slice(end);
        } else {
          next = next.slice(0, m.rawStart) + replacement + next.slice(end);
        }
      } else {
        next = next.slice(0, m.rawStart) + replacement + next.slice(end);
      }
    }
    if (touchedHead) {
      const sp = splitHeadMusic(next);
      if (sp.hasBar) {
        const trimH = sp.head.trimEnd();
        const alignedH = trimH.length < headWidth ? trimH + ' '.repeat(headWidth - trimH.length) : trimH;
        next = `${alignedH}||${sp.music}`;
      }
    }
    if (next !== orig) {
      ops.push({ kind: 'set_line', line: lineNo, text: next });
    }
  }
  if (ops.length === 0) return null;
  const first = matches[0];
  return {
    label: `替换 ${matches.length} 处匹配`,
    ops,
    prevCaret: caret,
    nextCaret: { line: first.line, col: first.col },
    toast: `已替换 ${matches.length} 处`,
  };
}
