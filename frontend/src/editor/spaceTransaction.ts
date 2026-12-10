import type { AstResponse, AstRow } from '../api/types';
import {
  splitDocLines,
  splitHeadMusic,
  type Caret,
  type DocOp,
  type Transaction,
} from './documentModel';

export type SpacebarBehavior = 'insert-space' | 'shift-group-all' | 'play-pause';

export const SPACEBAR_BEHAVIOR_META: Record<
  SpacebarBehavior,
  { label: string; shortLabel: string; desc: string }
> = {
  'insert-space': {
    label: '现有行为（仅当前行插入空格并右推）',
    shortLabel: '插空（当前行）',
    desc: 'EDIT 模式下按空格在当前行插入 1 空格并将该行右侧字符右移 1 列；Shift+Space 播放/暂停。',
  },
  'shift-group-all': {
    label: '整组同步右移（连同组头、和弦、所有声部及速度/力度等指示右移 1 列）',
    shortLabel: '整组含指示右移',
    desc: 'EDIT 模式下按空格时，当前行及同组所有行目（组头、和弦、全声部与附加行中的速度/力度/换拍等）同步右移 1 列（自动保护 |...| 指令与和弦词不被劈开，忽略歌词行与自动对齐的 #timestamp:）。',
  },
  'play-pause': {
    label: '控制播放 / 暂停（Shift+Space 改为插入空格）',
    shortLabel: '控制播放',
    desc: '在画布编辑区按空格直接播放 / 暂停试听（在歌词/弹窗输入框内仍正常输入空格）；按 Shift+Space 可在当前行插入空格。',
  },
};

function isTimestampHead(head: string): boolean {
  return head.trim().toLowerCase().startsWith('#timestamp:');
}

function isLyricHeadHeuristic(head: string): boolean {
  const t = head.trim().toLowerCase();
  return t.startsWith('/*lyrics') || t === '*l' || t.startsWith('*l ') || t.startsWith('l:');
}

function safeSiblingInsertCol(music: string, col: number, row?: AstRow): number {
  let insertCol = Math.max(0, col);
  // Protect pipe directives (`|vb90`, `|4/4`, `|s6`, `|@[3-]`, `\...\`) from being split mid-token.
  if (row?.pipeSpans?.length) {
    for (const [ps, pe] of row.pipeSpans) {
      if (ps < insertCol && insertCol < pe) {
        insertCol = ps;
        break;
      }
    }
  } else if (insertCol > 0 && insertCol < music.length && !/\s/.test(music[insertCol]) && !/\s/.test(music[insertCol - 1])) {
    // Fallback heuristic if AST row lacks pipeSpans: step back to leading '|' of a directive token.
    let k = insertCol - 1;
    while (k > 0 && !/\s/.test(music[k]) && music[k] !== '|') k--;
    if (music[k] === '|') insertCol = k;
  }
  // Protect chord tokens (`Cmaj7`, `D/F#`) and group_head tokens (`RT&r"..."`, `|4/4`) from mid-token splitting.
  if (row?.role === 'chord' || row?.role === 'group_head') {
    while (
      insertCol > 0 &&
      insertCol < music.length &&
      !/\s/.test(music[insertCol]) &&
      !/\s/.test(music[insertCol - 1])
    ) {
      insertCol--;
    }
  }
  return insertCol;
}

/**
 * Builds an atomic Space-insert transaction for EDIT mode.
 * - `'insert-space'`: inserts 1 ASCII space on `caret.line` at `caret.col` only.
 * - `'shift-group-all'`: inserts 1 ASCII space across the ENTIRE active group
 *   (`group_head`, `chord`, all `numeric` voices, all `aux` rows including `|vb`/`|sN`/`|7/8`
 *   directives, and `group_tail`), skipping `#timestamp:` (auto-synced separately) and `lyric` rows
 *   (syllable-slot aligned, not 1/16 column grid aligned), and never polluting trailing blank rows.
 */
export function buildSpaceTransaction(
  content: string,
  ast: AstResponse | null,
  caret: Caret,
  behavior: 'insert-space' | 'shift-group-all',
  headWidth: number
): Transaction {
  const singleOp: DocOp = {
    kind: 'splice_music',
    line: caret.line,
    start: caret.col,
    deleteCount: 0,
    insert: ' ',
    headWidth,
  };
  if (behavior !== 'shift-group-all' || !ast || !ast.groups?.length) {
    return {
      label: '插入空格',
      ops: [singleOp],
      prevCaret: caret,
      nextCaret: { line: caret.line, col: caret.col + 1 },
    };
  }

  const group = ast.groups.find((g) => caret.line >= g.headLine && caret.line <= g.tailLine);
  if (!group) {
    return {
      label: '插入空格',
      ops: [singleOp],
      prevCaret: caret,
      nextCaret: { line: caret.line, col: caret.col + 1 },
    };
  }

  const lines = splitDocLines(content).lines;
  const rowByLine = new Map<number, AstRow>();
  const lyricLines = new Set<number>();
  for (const r of ast.rows ?? []) {
    rowByLine.set(r.line, r);
    if (r.role === 'lyric') lyricLines.add(r.line);
  }
  for (const v of ast.voices ?? []) {
    for (const ln of v.lyricLines ?? []) {
      if (ln > 0) lyricLines.add(ln);
    }
  }

  const ops: DocOp[] = [];
  const startLn = Math.max(1, group.headLine);
  const endLn = Math.min(lines.length, group.tailLine);

  for (let ln = startLn; ln <= endLn; ln++) {
    if (ln === caret.line) {
      ops.push(singleOp);
      continue;
    }
    const row = rowByLine.get(ln);
    if (row?.role === 'timestamp' || row?.role === 'lyric' || lyricLines.has(ln)) {
      continue;
    }
    const rawLine = lines[ln - 1] ?? '';
    if (!rawLine.includes('||')) continue;
    const { head, music } = splitHeadMusic(rawLine);
    if (isTimestampHead(head) || isLyricHeadHeuristic(head)) continue;

    // Only shift sibling rows that actually have non-space content at or after caret.col
    const trimmedLen = music.replace(/\s+$/, '').length;
    if (trimmedLen <= caret.col) continue;

    const insertCol = safeSiblingInsertCol(music, caret.col, row);
    ops.push({
      kind: 'splice_music',
      line: ln,
      start: insertCol,
      deleteCount: 0,
      insert: ' ',
      headWidth,
    });
  }

  return {
    label: ops.length > 1 ? `整组顺移插空 (${ops.length} 行)` : '插入空格',
    ops,
    prevCaret: caret,
    nextCaret: { line: caret.line, col: caret.col + 1 },
  };
}
