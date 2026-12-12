import type { AstResponse, SparseLyricDraft } from '../api/types';
import { isAuxSym, noteSourceCol, orderedCandidateAuxLines } from './auxTransaction';
import { smartBackspaceTarget } from './beatNavigation';
import { buildGridDeleteTx } from './deleteTransaction';
import { musicOfLine, splitDocLines, type AppliedUndo, type Caret, type Transaction } from './documentModel';
import { normalizeSelections, type SelectionRange } from './selectionModel';
import { buildSpaceTransaction } from './spaceTransaction';

export const keyNames = { space: 'Space', shiftSpace: 'Shift+Space', backspace: 'Backspace', shiftBackspace: 'Shift+Backspace' };
export type EditKey = keyof typeof keyNames;
export type KeyAction = 'move' | 'clear' | 'ripple';
export const scopes = { line: '当前行', voice: '当前声部', group: '整组' };
export const defaults = {
  space: 'move', shiftSpace: 'ripple', backspace: 'clear', shiftBackspace: 'ripple',
  scope: 'group', smart: true, confirm: true,
} satisfies GridKeys;
export type GridKeys = Record<EditKey, KeyAction> & { scope: keyof typeof scopes; smart: boolean; confirm: boolean };
export const keyLabels = (key: EditKey) => key === 'space' || key === 'shiftSpace'
  ? { move: '仅前进', clear: '清空后前进', ripple: '插列' }
  : { move: '仅后退', clear: '清空并后退', ripple: '删列' };
export function describeKey(keys: GridKeys, key: EditKey) {
  return (keys[key] === 'ripple' ? scopes[keys.scope] : '') + keyLabels(key)[keys[key]];
}
export function readKeys(): GridKeys {
  try {
    const k = JSON.parse(localStorage.getItem('tymp-grid-keys-v1') || '{}');
    if (Object.keys(keyNames).every(x => ['move', 'clear', 'ripple'].includes(k[x])) &&
        Object.hasOwn(scopes, k.scope) && typeof k.smart === 'boolean' && typeof k.confirm === 'boolean') return k;
  } catch { /* private storage */ }
  return { ...defaults };
}

export function isPlayKey(e: Pick<KeyboardEvent, 'code'|'key'|'shiftKey'|'altKey'|'metaKey'>) {
  return e.key === 'F5' || (e.code === 'Space' && e.altKey && !e.shiftKey && !e.metaKey);
}

type Input = {
  content: string; ast: AstResponse; caret: Caret; selections: SelectionRange[];
  previous?: AppliedUndo;
  keys: GridKeys; key: EditKey | 'delete'; drafts: SparseLyricDraft[]; cascade: boolean;
};
type Result = { tx?: Transaction; warning?: string; confirm?: string };
const blocked = { warning: '操作会截断指令、和弦或组合记号，请先调整光标或选区' };

export function gridEdit({ content, ast, caret, keys, key, selections, drafts, cascade, previous }: Input): Result {
  const forward = key === 'space' || key === 'shiftSpace';
  const action = key === 'delete' ? 'clear' : keys[key];
  const advance = { ...caret, col: Math.max(0, caret.col + (forward ? 1 : key === 'delete' ? 0 : -1)) };
  const move = (nextCaret: Caret): Result => ({ tx: { label: '移动光标', ops: [], prevCaret: caret, nextCaret } });
  if (action === 'move') return move(advance);
  const lines = splitDocLines(content).lines;
  const music = (line: number) => musicOfLine(lines, line);
  const voice = ast.voices.find(v => v.line === caret.line);
  const rows = new Map(ast.rows.map(r => [r.line, r]));
  const spans = (line: number): [number, number][] => {
    const row = rows.get(line);
    const result = [...(row?.pipeSpans ?? [])];
    const re = row?.role === 'chord' || row?.role === 'group_head' || row?.role === 'group_tail'
      ? /\S+/g : /[|\\][^\s|\\]+|@l\d+(?:\^[+-]?\d+)?|\{[^}]*\}|\[[^\]]*\]|[1-8][+~*'.-]+/g;
    for (const m of music(line).matchAll(re)) result.push([m.index!, m.index! + m[0].length]);
    return result;
  };
  const ripple = action === 'ripple';
  if (forward && ripple) {
    // Union rectangles by group before generating right-to-left splices.
    const selected = selections.length ? selections : [{ line: caret.line, colStart: caret.col, colEnd: caret.col + 1 }];
    const groupLines = new Map<number, number>();
    const inserts = normalizeSelections(selected.map(r => {
      const g = keys.scope === 'group' && ast.groups.find(x => x.headLine <= r.line && r.line <= x.tailLine);
      if (!g) return r;
      if (!groupLines.has(g.headLine)) groupLines.set(g.headLine,
        g.headLine <= caret.line && caret.line <= g.tailLine ? caret.line : r.line);
      return { ...r, line: groupLines.get(g.headLine)! };
    }));
    if (!inserts.length) return {};
    const first = inserts[0];
    const tx: Transaction = { label: describeKey(keys, key), ops: [], prevCaret: caret,
      nextCaret: { line: selections[0]?.line ?? caret.line, col: first.colEnd } };
    for (const r of inserts.slice().reverse()) {
      const pos = { line: r.line, col: r.colStart };
      if (spans(pos.line).some(([a,b]) => a < pos.col && pos.col < b)) return blocked;
      const part = buildSpaceTransaction(content, ast, pos,
        keys.scope === 'group' ? 'shift-group-all' : 'insert-space', ast.headWidth);
      for (const op of part.ops) {
        if (op.kind !== 'splice_music') continue;
        op.insert = ' '.repeat(r.colEnd - r.colStart);
        const token = spans(op.line).find(([a,b]) => a < op.start && op.start < b);
        if (token) op.start = token[0];
        tx.ops.push(op);
      }
    }
    if (keys.scope === 'voice') {
      for (const v of ast.voices) {
        const own = inserts.filter(r => r.line === v.line);
        if (!own.length) continue;
        for (const { line } of orderedCandidateAuxLines(ast, v, '+')) {
          const raw = music(line), fixed = spans(line);
          for (let col = raw.length - 1; col >= own[0].colStart; col--) {
            if (!isAuxSym(raw[col]) || fixed.some(([a,b]) => col >= a && col < b)) continue;
            const dest = own.reduce((c,r) => col >= r.colStart ? c + r.colEnd - r.colStart : c, col);
            if (fixed.some(([a,b]) => dest >= a && dest < b) ||
                (raw[dest]?.trim() && !isAuxSym(raw[dest]))) return blocked;
            const op = { kind: 'set_music_char' as const, line, headWidth: ast.headWidth };
            tx.ops.push({ ...op, col, char: ' ' }, { ...op, col: dest, char: raw[col] });
          }
        }
      }
    }
    if (drafts.length) tx.nextDrafts = drafts.map(d => ({ ...d, col: tx.ops.reduce((col,op) =>
      op.line === d.voiceLine && op.kind === 'splice_music' && op.start <= d.col ? col + op.insert.length : col, d.col) }));
    return { tx };
  }

  const back = !forward && key !== 'delete';
  const target = back && !ripple && keys.smart && key === 'backspace'
    ? smartBackspaceTarget(music(caret.line), ast, voice?.workIdx ?? 0, caret.col)
    : back ? advance.col : caret.col;
  const ranges = normalizeSelections(selections.length ? selections :
    [{ line: caret.line, colStart: target, colEnd: back ? caret.col : target + 1 }]);
  if (!ranges.length) return {};
  const first = ranges[0];
  const nextCaret = selections.length ? { line: first.line, col: forward ? first.colEnd : first.colStart }
    : back ? { ...caret, col: target } : advance;
  const group = ripple && keys.scope === 'group';
  const expanded = group ? normalizeSelections(ranges.flatMap(r => {
    const g = ast.groups.find(x => x.headLine <= r.line && x.tailLine >= r.line);
    if (!g) return [r];
    const out = [];
    for (let line = g.headLine; line <= g.tailLine; line++) {
      const row = rows.get(line);
      if (row?.role === 'lyric' || row?.role === 'timestamp' || ast.voices.some(v => v.lyricLines.includes(line)) ||
          !lines[line-1]?.includes('||') || /^\s*(#timestamp:|\/\*lyrics)/i.test(lines[line-1])) continue;
      out.push({ ...r, line });
    }
    return out;
  })) : ranges;
  for (const r of expanded) {
    if (spans(r.line).some(([a,b]) => a < r.colEnd && b > r.colStart && (a < r.colStart || b > r.colEnd))) return blocked;
  }
  if (!ripple && expanded.every(r => !music(r.line).slice(r.colStart,r.colEnd).trim())) return move(nextCaret);
  const res = buildGridDeleteTx(content, ast, {
    kind: ripple ? 'ripple-backspace' : back ? 'backspace' : 'delete',
    ranges: expanded, prevCaret: caret, nextCaret, cascadeDelete: cascade, currentDrafts: drafts, previous,
    shiftOwnedAux: keys.scope === 'voice',
  });
  if (res.preservedPipeCollision) return blocked;
  if (ripple && res.nextDrafts.length) res.tx.nextDrafts = res.nextDrafts.map(d => ({
    ...d, col: expanded.reduce((col, r) => r.line === d.voiceLine && r.colStart < d.col
      ? col - (Math.min(d.col, r.colEnd) - r.colStart) : col, d.col),
  }));
  const affected: string[] = [];
  if (group && keys.confirm) {
    for (const v of ast.voices) {
      if (v.line === caret.line) continue;
      const count = v.notes.filter(n => !n.isRest && !n.tieStop && expanded.some(r =>
        r.line === v.line && r.colStart <= noteSourceCol(n) && noteSourceCol(n) < r.colEnd)).length;
      if (count) affected.push('L' + v.line + ' ' + (v.nameZh || v.id) + '（' + count + ' 音）');
    }
  }
  return { tx: res.tx, confirm: affected.length ? '整组删列还会删除以下声部的音符，是否继续？\n' + affected.join('\n') : undefined };
}
